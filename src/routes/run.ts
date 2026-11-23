import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, lt } from 'drizzle-orm'
import { z } from 'zod'
import type { AppConfig } from '../config.js'
import type { Db } from '../db/index.js'
import { schema } from '../db/index.js'
import type { SessionDriver } from '../session-driver/port.js'
import { activeRunCount, runAgent, runningRunId } from '../runner.js'
import { SSE_HEADERS, SSE_PING, safeWrite, sseFrame } from '../sse.js'

const runBody = z.object({
  prompt: z.string().min(1, 'a prompt is required').max(20_000),
})

/**
 * Debt E9: money fields on the API surface renamed to a uniform MicroUsd -- the old code passed the usage
 * row's bare column names (cost/peakCost, no unit suffix) straight through, drifting from the site-wide costMicroUsd convention.
 */
const usageApi = (u: (typeof schema.usageRecord.$inferSelect) | null | undefined) => {
  if (u === undefined || u === null) return null
  return {
    runId: u.runId,
    provider: u.provider,
    model: u.model,
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    cacheReadTokens: u.cacheRead,
    cacheWriteTokens: u.cacheWrite,
    reasoningTokens: u.reasoningTokens,
    costMicroUsd: u.cost,
    peakCostMicroUsd: u.peakCost,
    at: u.at,
  }
}

export const registerRunRoutes = (
  app: FastifyInstance,
  config: AppConfig,
  db: Db,
  requireUser: preHandlerHookHandler,
  upstreamClients: Map<string, SessionDriver>,
): void => {
  app.post<{ Params: { id: string }; Body: unknown }>(
    '/api/agents/:id/run',
    {
      preHandler: requireUser,
      // A run costs money and holds the agent. Rate limited even for an
      // authenticated user, so a stuck browser tab cannot spend all day.
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const agent = config.agents[request.params.id]
      if (agent === undefined) return reply.code(404).send({ error: 'unknown_agent' })

      const parsed = runBody.safeParse(request.body)
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_body', detail: parsed.error.issues.map((i) => i.message) })
      }

      const upstream = upstreamClients.get(agent.endpoint)
      if (upstream === undefined) return reply.code(500).send({ error: 'endpoint_not_configured' })

      try {
        const outcome = await runAgent(
          {
            db,
            pricing: config.pricing,
            log: {
              info: (m) => app.log.info(m),
              warn: (m) => app.log.warn(m),
              error: (m) => app.log.error(m),
            },
          },
          {
            agent,
            upstream,
            prompt: parsed.data.prompt,
            trigger: 'manual',
            timeoutMs: config.runner.timeoutMs,
            silenceMs: config.runner.silenceMs,
          },
        )
        // A failed turn is a valid outcome that the caller must see, not a 500.
        return reply.code(200).send(outcome)
      } catch (error) {
        app.log.error(`run failed for ${agent.id}: ${(error as Error).message}`)
        return reply.code(500).send({ error: 'run_failed', detail: (error as Error).message })
      }
    },
  )

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    '/api/agents/:id/runs',
    { preHandler: requireUser },
    async (request, reply) => {
      const agent = config.agents[request.params.id]
      if (agent === undefined) return reply.code(404).send({ error: 'unknown_agent' })

      const limit = Math.min(Math.max(Number(request.query.limit ?? 20) || 20, 1), 100)
      const rows = db
        .select()
        .from(schema.run)
        .where(eq(schema.run.agentId, agent.id))
        .orderBy(desc(schema.run.startedAt))
        .limit(limit)
        .all()

      const usage = db
        .select()
        .from(schema.usageRecord)
        .orderBy(desc(schema.usageRecord.at))
        .limit(limit * 2)
        .all()
      const byRun = new Map(usage.map((u) => [u.runId, u]))

      return reply.send({
        busy: runningRunId(agent.id),
        activeRuns: activeRunCount(agent.id),
        runs: rows.map((r) => ({
          ...r,
          usage: usageApi(byRun.get(r.id)),
        })),
      })
    },
  )

  // Hive Q4: the global recent-task feed, across all agents. Used by the second column of the /nodes page:
  // the brain cannot see the global picture from inside itself, so the nodes page is its rear-view mirror.
  // Fleet UI wrap-up A: upgraded to filtered pagination (the data source for the tasks page) -- agent_id/state/before
  // cursor + next (before = the startedAt of the last row on the previous page).
  /**
   * Fleet R11: live frames of a background run.
   *
   * The run is executing on the node, so the stream subscribes to that node session directly and
   * forwards frames as they arrive; a small poll on the run row sends the terminal state and closes.
   * Read-only like the transcript: no prompt is sent through this route.
   */
  app.get<{ Params: { id: string } }>(
    '/api/runs/:id/stream',
    { preHandler: requireUser },
    async (request, reply) => {
      const row = db.select().from(schema.run).where(eq(schema.run.id, request.params.id)).all()[0]
      if (row === undefined) return reply.code(404).send({ error: 'unknown_run' })
      if (row.dshSessionId === null) {
        return reply.code(404).send({ error: 'no_session', detail: 'this run never reached a node session' })
      }
      const agent = config.agents[row.agentId]
      if (agent === undefined) return reply.code(404).send({ error: 'unknown_agent' })
      const upstream = upstreamClients.get(agent.endpoint)
      if (upstream === undefined) return reply.code(503).send({ error: 'endpoint_not_connected' })

      reply.hijack()
      reply.raw.writeHead(200, SSE_HEADERS)
      const sessionId = row.dshSessionId
      const write = (payload: unknown): boolean => safeWrite(reply.raw, sseFrame(payload))

      write({ kind: 'hello', runId: row.id, agentId: row.agentId, sessionId, state: row.state, at: Date.now() })

      // Subscribe before the first poll: frames that arrive during the handshake must not be lost.
      const unsubscribe = upstream.subscribe(sessionId, (_sid, frame) => {
        write(frame)
      })

      let closed = false
      const finish = (state: string): void => {
        if (closed) return
        closed = true
        write({ kind: 'done', state })
        clearInterval(heartbeat)
        clearInterval(poll)
        try {
          unsubscribe()
        } catch {
          // The node may already be gone; nothing to release.
        }
        try {
          reply.raw.end()
        } catch {
          // Already closed by the peer.
        }
      }

      // Phones and proxies reap idle sockets; a comment line keeps it alive without polluting the log.
      const heartbeat = setInterval(() => {
        if (!safeWrite(reply.raw, SSE_PING)) finish('closed')
      }, 25_000)

      // The run row is the authority on "is it still running": the node does not tell us it ended.
      const poll = setInterval(() => {
        const current = db.select().from(schema.run).where(eq(schema.run.id, row.id)).all()[0]
        const state = current?.state ?? 'unknown'
        if (state !== 'running' && state !== 'pending') finish(state)
      }, 3000)

      request.raw.on('close', () => finish('client_closed'))
    },
  )

  /**
   * Fleet R11: the AI interaction behind one background run.
   *
   * Dispatch, cron and hook runs carry a DSH session id but no chat row, so until now the only
   * trace of "what the agent actually did" was a one-line summary. This reads the node's own
   * history for that session and hands it back verbatim -- read-only, no scheduling involved.
   */
  app.get<{ Params: { id: string } }>(
    '/api/runs/:id/transcript',
    { preHandler: requireUser },
    async (request, reply) => {
      const row = db.select().from(schema.run).where(eq(schema.run.id, request.params.id)).all()[0]
      if (row === undefined) return reply.code(404).send({ error: 'unknown_run' })
      if (row.dshSessionId === null) {
        return reply.code(404).send({ error: 'no_session', detail: 'this run never reached a node session' })
      }
      const agent = config.agents[row.agentId]
      if (agent === undefined) return reply.code(404).send({ error: 'unknown_agent' })
      const upstream = upstreamClients.get(agent.endpoint)
      if (upstream === undefined) return reply.code(503).send({ error: 'endpoint_not_connected' })

      try {
        const history = await upstream.history(row.dshSessionId)
        return reply.header('cache-control', 'no-store').send({
          runId: row.id,
          agentId: row.agentId,
          agentName: agent.name,
          trigger: row.trigger,
          state: row.state,
          startedAt: row.startedAt,
          endedAt: row.endedAt,
          sessionId: history.sessionId,
          sessionState: history.sessionState,
          title: history.title,
          events: history.events,
          goal: history.goal,
        })
      } catch (error) {
        // A node restart or session eviction is normal wear, not a bug: say so instead of 500.
        return reply.code(410).send({
          error: 'session_unavailable',
          detail: error instanceof Error ? error.message : String(error),
        })
      }
    },
  )

  app.get<{ Querystring: { limit?: string; agent_id?: string; state?: string; before?: string } }>(
    '/api/runs',
    { preHandler: requireUser },
    async (request, reply) => {
      const limit = Math.min(Math.max(Number(request.query.limit ?? 50) || 50, 1), 200)
      const agentId = typeof request.query.agent_id === 'string' && request.query.agent_id !== '' ? request.query.agent_id : null
      const state = typeof request.query.state === 'string' && request.query.state !== '' ? request.query.state : null
      const before = Number(request.query.before)
      const conditions = []
      if (agentId !== null) conditions.push(eq(schema.run.agentId, agentId))
      if (state !== null) conditions.push(eq(schema.run.state, state))
      if (Number.isFinite(before) && before > 0) conditions.push(lt(schema.run.startedAt, before))
      const rows = db.select().from(schema.run)
        .where(conditions.length === 0 ? undefined : and(...conditions))
        .orderBy(desc(schema.run.startedAt))
        .limit(limit + 1)
        .all()
      const hasMore = rows.length > limit
      const page = hasMore ? rows.slice(0, limit) : rows
      // The cursor is the startedAt of this page's last row (no last row = no next page); read it with at(-1)
      // to avoid a non-null assertion (no-non-null-assertion is an error in lint).
      const last = page.at(-1) ?? null
      return reply.header('cache-control', 'no-store').send({
        next: hasMore && last !== null ? last.startedAt : null,
        runs: page.map((r) => ({
          id: r.id,
          agentId: r.agentId,
          agentName: config.agents[r.agentId]?.name ?? r.agentId,
          trigger: r.trigger,
          state: r.state,
          summary: r.resultSummary,
          error: r.error,
          sourceChatId: r.sourceChatId,
          conflict: r.conflict,
          /** Fleet R11: the run reached a node session, so its transcript can be opened. */
          hasTranscript: r.dshSessionId !== null,
          startedAt: r.startedAt,
          endedAt: r.endedAt,
        })),
      })
    },
  )

  app.get<{ Params: { id: string; runId: string } }>(
    '/api/agents/:id/runs/:runId',
    { preHandler: requireUser },
    async (request, reply) => {
      const agent = config.agents[request.params.id]
      if (agent === undefined) return reply.code(404).send({ error: 'unknown_agent' })
      const rows = db
        .select()
        .from(schema.run)
        .where(and(eq(schema.run.agentId, agent.id), eq(schema.run.id, request.params.runId)))
        .all()
      const run = rows[0]
      if (run === undefined) return reply.code(404).send({ error: 'unknown_run' })
      const usage = db.select().from(schema.usageRecord).where(eq(schema.usageRecord.runId, run.id)).all()
      return reply.send({ ...run, usage: usageApi(usage[0]) })
    },
  )
}

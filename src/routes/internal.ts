import { randomUUID } from 'node:crypto'
import { timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, preHandlerAsyncHookHandler } from 'fastify'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { brainBudgetForProject, reviewers, type AppConfig } from '../config.js'
import { auditAgentRoles } from '../roles-guard.js'
import { planReuse } from '../session-reuse.js'
import { worktreePath } from '../nodes/lifecycle.js'
import { NOOP_LIFECYCLE, type AgentLifecycle } from '../nodes/agent-lifecycle.js'
import { evaluateSkills, gateRoleSkills } from '../skills.js'
import { isTargetFailure, resolveDispatchTarget } from '../dispatch-target.js'
import type { Db } from '../db/index.js'
import { schema } from '../db/index.js'
import type { SessionDriver } from '../session-driver/port.js'
import { listChats, getChat, bindSession, touchChat } from '../chat/store.js'
import { publish } from './chat.js'
import { readBoard } from '../board/store.js'
import { notify } from '../notify.js'
import { activeRunCount, runAgent, runningRunId } from '../runner.js'
import { USD_TO_MICRO, monthTotals, monthByAgent, monthByModel, currentMonth } from '../usage/store.js'
import { scheduleProblem, type Scheduler } from '../cron/schedule.js'
import { decidePendingApproval } from '../approval.js'
import { recordAudit } from '../audit.js'
import { buildHostOp, hostOpAuditDetail, isHostOpName, opsExecEnabled, runCommand } from '../services/host-ops.js'
import { runUpgradeChain, upgradeChainAuditDetail } from '../services/upgrade-chain.js'

/**
 * Hive P2: the brain-side internal REST API.
 *
 * The brain (a skill plus curl inside DSH) consumes this side; third parties go through the northbound /api/v1.
 * Both doors are required, and without both this side does not exist (fail closed):
 *
 * 1. Private-network sources only (bare metal = loopback; container form = the brain is on the hive's internal
 *    network, source 172.x/10.x -- even a token carried out cannot get in from the public internet);
 * 2. `X-Brain-Token` compared in constant time, with the value coming from `BRAIN_TOKEN` in `.env`.
 *
 * The semantics align with BRAINSTORM §3.2's three groups: look (read-only) and do (decided on the manager side);
 * the red lines (writing files / sending mail / management operations) have no routes on this side at all.
 */

export const tokenOk = (candidate: string | null): boolean => {
  const token = process.env.BRAIN_TOKEN ?? ''
  if (token === '' || candidate === null) return false
  const a = Buffer.from(candidate, 'utf8')
  const b = Buffer.from(token, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** Loopback plus RFC1918 private ranges (docker internal sources; the public internet never passes). */
const isPrivateSource = (ip: string): boolean => {
  const raw = ip.replace(/^::ffff:/, '')
  if (raw === '127.0.0.1' || raw === '::1') return true
  const parts = raw.split('.').map(Number)
  if (parts.length !== 4 || !parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return false
  const a = parts[0] ?? -1
  const b = parts[1] ?? -1
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
}

// An async hook uses fastify's async-specific type: preHandlerHookHandler is signed as returning void (it is for
// callback-style hooks), and marking an async function with it hides "a promise returned to someone who does not await it" from the linter.
export const brainGate: preHandlerAsyncHookHandler = async (request, reply) => {
  // Hive plan 2 P6: trust the "directly connected peer" rather than forwarded headers -- behind a reverse proxy
  // (nginx/Cloudflare) request.ip is the public client IP and would misjudge loopback/internal sources as public (smoke measured a 403).
  const peerIp = request.socket.remoteAddress ?? request.ip
  if (!isPrivateSource(peerIp)) {
    await reply.code(403).send({ error: 'private_network_only', hint: 'the brain API accepts private-network connections only' })
    return
  }
  if ((process.env.BRAIN_TOKEN ?? '') === '') {
    await reply.code(503).send({ error: 'brain_disabled', hint: 'BRAIN_TOKEN is not set in .env' })
    return
  }
  const candidate = typeof request.headers['x-brain-token'] === 'string' ? request.headers['x-brain-token'] : null
  if (!tokenOk(candidate)) {
    await reply.code(401).send({ error: 'unauthorized' })
    return
  }
}

const dispatchBody = z
  .object({
    // Fleet R3: name an agent directly (legacy) or a role (+ optional project) and let the manager
    // resolve it against the live config at dispatch time.
    agentId: z.string().min(1).optional(),
    role: z.string().min(1).max(40).optional(),
    project: z.string().min(1).max(120).nullable().optional(),
    prompt: z.string().min(1).max(20_000),
    /** Fleet R11-C: the board card this dispatch works on. */
    cardId: z.string().min(1).max(120).optional(),
    /** Fleet R11-C: continue the previous attempt's session for the same card + agent. */
    continueSession: z.boolean().optional(),
    chatId: z.string().optional(),
    /** Hive P2: the chat this dispatch was started from (the delegation frame's origin). */
    sourceChatId: z.string().optional(),
  })
  .refine((b) => (b.agentId === undefined) !== (b.role === undefined), {
    message: 'give exactly one of agentId or role',
  })

const cronBody = z
  .object({
    agentId: z.string().min(1).optional(),
    role: z.string().min(1).max(40).optional(),
    project: z.string().min(1).max(120).nullable().optional(),
    name: z.string().min(1).max(80),
    schedule: z.string().min(1).max(120),
    timezone: z.string().min(1).max(60).default('Asia/Shanghai'),
    prompt: z.string().min(1).max(20_000),
  })
  .refine((b) => (b.agentId === undefined) !== (b.role === undefined), {
    message: 'give exactly one of agentId or role',
  })

// Fleet P5-13: the host-ops body. `args` must be a plain object (its per-op shape is validated
// against the whitelist table), and the op name is checked against the whitelist in the handler.
const hostOpsBody = z.object({
  op: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
})

// Fleet P5-14: the upgrade chain body. `image` is the production tag to deploy; the old tag and the
// staging port / DSH version are optional (the chain reads the old tag from `.env` when omitted).
const upgradeBody = z.object({
  image: z.string().min(1),
  stagingPort: z.number().int().min(1).max(65535).optional(),
  rollbackTag: z.string().optional(),
  dshVersion: z.string().optional(),
})

export const registerInternalRoutes = (
  app: FastifyInstance,
  config: AppConfig,
  db: Db,
  upstreamClients: Map<string, SessionDriver>,
  scheduler: Scheduler,
  // Default = a manager that does not own node lifecycle (tests, read-only deployments): ensureLive
  // reports the node as unmanaged and the turn proceeds as before.
  lifecycle: AgentLifecycle = NOOP_LIFECYCLE,
): void => {
  const gated = { preHandler: brainGate }

  // ---- look ----

  // Fleet R2: the resolved role registry (built-ins + validated custom roles). The UI and the
  // doctor read this to explain what an agent of a given role may do.
  // Fleet R2: the audit result for the live deployment. `warn` entries are surfaced here (and in the
  // boot log) instead of aborting the fleet; `fatal` entries would have stopped startup already.
  app.get('/api/internal/roles-audit', gated, async () => ({
    violations: auditAgentRoles(config.agents, config.roles ?? {}),
  }))

  // Fleet R5: the skill registry with its expiry state, so the fleet can file an upgrade card
  // instead of letting a dependency age silently.
  app.get('/api/internal/skills', gated, async () => ({
    skills: evaluateSkills(config.skills ?? {}, config.roles ?? {}),
  }))

  app.get('/api/internal/roles', gated, async () => ({
    roles: Object.values(config.roles ?? {}).map((role) => ({
      id: role.id,
      label: role.label,
      builtin: role.builtin,
      base: role.base ?? null,
      capabilities: role.permissions.capabilities,
      accepts: role.accepts,
      sandbox: role.sandbox.mode,
      skills: role.skills,
      escalatesTo: role.escalatesTo,
    })),
  }))

  app.get('/api/internal/agents', gated, async () => {
    const month = currentMonth()
    const byAgent = new Map(monthByAgent(db, month).map((s) => [s.agentId, s]))
    // Fleet P5-7: one forecast per project (plus a '*' bucket for fleet-level agents, projectId null).
    // A project's cap is its own brain_daily_budget_usd, falling back to the global brain.daily_budget_usd.
    const forecast = (projectId: string | null): { capMicroUsd: number | null; spentMicroUsd: number; remainingMicroUsd: number | null } => {
      const cap = brainBudgetForProject(config, projectId)
      if (cap === null) return { capMicroUsd: null, spentMicroUsd: 0, remainingMicroUsd: null }
      const spent = brainSpendToday(projectId)
      return { capMicroUsd: cap, spentMicroUsd: spent, remainingMicroUsd: Math.max(0, cap - spent) }
    }
    const projectIds = new Set<string>()
    for (const pid of Object.keys(config.projects ?? {})) projectIds.add(pid)
    for (const agent of Object.values(config.agents)) if (agent.projectId) projectIds.add(agent.projectId)
    const brainBudget: Record<string, { capMicroUsd: number | null; spentMicroUsd: number; remainingMicroUsd: number | null }> = {
      '*': forecast(null),
    }
    for (const pid of projectIds) brainBudget[pid] = forecast(pid)
    return {
      // Hive P5.1 / Fleet P5-7: the budget forecast before a brain dispatch, per project -- when what is
      // left is below the task estimate the brain must say so honestly. Keys are project ids, plus '*'
      // for fleet-level agents (no project).
      brainBudget,
      agents: Object.values(config.agents).map((agent) => {
        const chats = listChats(db, agent.id, 1_000)
        const running = runningRunId(agent.id)
        return {
          id: agent.id,
          name: agent.name,
          public: agent.public,
          preset: agent.preset,
          sandboxMode: agent.sandboxMode,
          // Fleet P5-9: expose the team role and project binding so the brain's duty-call can route
          // a "testing" card to its reviewer (project reviewer first, fleet reviewer fallback).
          role: agent.role ?? null,
          projectId: agent.projectId ?? null,
          busy: running !== null,
          runningRunId: running,
          activeRuns: activeRunCount(agent.id),
          chatCount: chats.length,
          spendMicroUsd: byAgent.get(agent.id)?.costMicroUsd ?? 0,
        }
      }),
    }
  })

  // Fleet P5-9: the duty-call extension for review dispatch. The brain reads this when a card lands
  // in "testing" to pick the reviewer: a project reviewer (projectId = the card's project) when one
  // exists, otherwise the fleet-level reviewer (projectId null). Read-only, gated like the rest.
  app.get('/api/internal/reviewers', gated, async () => {
    return {
      reviewers: reviewers(config).map((agent) => ({
        id: agent.id,
        name: agent.name,
        projectId: agent.projectId ?? null,
        fleet: (agent.projectId ?? null) === null,
        busy: runningRunId(agent.id) !== null,
      })),
    }
  })

  app.get<{ Params: { id: string } }>('/api/internal/agents/:id', gated, async (request, reply) => {
    const agent = config.agents[request.params.id]
    if (agent === undefined) return reply.code(404).send({ error: 'unknown_agent' })
    const endpoint = config.endpoints[agent.endpoint]
    const runs = db
      .select()
      .from(schema.run)
      .where(eq(schema.run.agentId, agent.id))
      .orderBy(desc(schema.run.startedAt))
      .limit(5)
      .all()
    return {
      ...agent,
      endpoint: {
        id: agent.endpoint,
        driver: endpoint?.driver ?? null,
        url: endpoint?.url ?? null,
      },
      runningRunId: runningRunId(agent.id),
      activeRuns: activeRunCount(agent.id),
      recentRuns: runs.map((r) => ({
        id: r.id,
        state: r.state,
        trigger: r.trigger,
        summary: r.resultSummary,
        startedAt: r.startedAt,
      })),
    }
  })

  app.get<{ Params: { id: string } }>('/api/internal/agents/:id/board', gated, async (request, reply) => {
    const agent = config.agents[request.params.id]
    if (agent === undefined) return reply.code(404).send({ error: 'unknown_agent' })
    return readBoard(agent.workspacePath, agent.name)
  })

  app.get('/api/internal/usage', gated, async () => {
    const month = currentMonth()
    return { month, totals: monthTotals(db, month), byAgent: monthByAgent(db, month), byModel: monthByModel(db, month) }
  })

  app.get<{ Params: { id: string } }>('/api/internal/agents/:id/chats', gated, async (request, reply) => {
    const agent = config.agents[request.params.id]
    if (agent === undefined) return reply.code(404).send({ error: 'unknown_agent' })
    return {
      chats: listChats(db, agent.id).map((chat) => ({
        id: chat.id,
        title: chat.title,
        turns: chat.turns,
        lastActiveAt: chat.lastActiveAt,
      })),
    }
  })

  app.get<{ Params: { id: string } }>('/api/internal/chats/:id/summary', gated, async (request, reply) => {
    const chat = getChat(db, request.params.id)
    if (chat === null) return reply.code(404).send({ error: 'unknown_chat' })
    const lastRun = db
      .select()
      .from(schema.run)
      .where(eq(schema.run.chatId, chat.id))
      .orderBy(desc(schema.run.startedAt))
      .limit(1)
      .all()[0]
    return {
      id: chat.id,
      agentId: chat.agentId,
      title: chat.title,
      state: chat.removedAt === null ? 'active' : 'archived',
      turns: listChats(db, chat.agentId).find((c) => c.id === chat.id)?.turns ?? 0,
      lastRun: lastRun === undefined
        ? null
        : { state: lastRun.state, summary: lastRun.resultSummary, startedAt: lastRun.startedAt },
    }
  })

  // ---- do (decided on the manager side) ----

  /**
   * Hive P5.1: the daily budget breaker for brain dispatches (trigger=brain). It only stops brain dispatches;
   * manual human actions are not stopped -- §8.3 borrows rule 2 (runaway cost is the number one killer of enterprise projects).
   */
  const brainSpendToday = (projectId: string | null): number => {
    const start = new Date()
    start.setHours(0, 0, 0, 0)
    // Debt B5: the sum is pushed down into SQL (rows are no longer pulled into a JS reduce), and the range filter
    // hits the usage_at + run_trigger_started indexes. Fleet P5-7: scoped to one project (or fleet-level) through
    // run -> agent.project_id, so a project budget is measured against that project's spend alone.
    const rows = db.all<{ total: number | null }>(sql`
      SELECT COALESCE(SUM(usage_record.cost), 0) AS total
      FROM usage_record
      JOIN run ON run.id = usage_record.run_id
      JOIN agent ON agent.id = run.agent_id
      WHERE run.trigger = 'brain'
        AND usage_record.at >= ${start.getTime()}
        AND (
          (${projectId} IS NULL AND agent.project_id IS NULL)
          OR agent.project_id = ${projectId}
        )
    `)
    return rows[0]?.total ?? 0
  }

  const promptBody = z.object({ text: z.string().min(1, 'a prompt is required').max(20_000) })

  /**
   * Hive P5.3 chat reuse: the brain continues an existing chat with one more prompt (ask_worker).
   *
   * The outcome comes back synchronously (the skill reads the JSON directly); with a turn already running in the
   * same chat it is a 409 -- the server-side gate for "serial within a chat"; the brain budget breaker applies here
   * too. The continued frames are pushed live to that chat page's relay, so a present user can see the brain writing on.
   */
  app.post<{ Params: { id: string }; Body: unknown }>('/api/internal/chats/:id/prompt', { ...gated, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
    const parsed = promptBody.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_body', detail: parsed.error.issues.map((i) => i.message) })
    }
    const chat = getChat(db, request.params.id)
    if (chat === null || chat.removedAt !== null) return reply.code(404).send({ error: 'unknown_chat' })
    const agent = config.agents[chat.agentId]
    if (agent === undefined) {
      return reply
        .code(409)
        .send({ error: 'agent_gone', detail: `this session belongs to agent "${chat.agentId}", which is no longer in the config` })
    }

    const cap = brainBudgetForProject(config, agent.projectId ?? null)
    if (cap !== null) {
      const spent = brainSpendToday(agent.projectId ?? null)
      if (spent >= cap) {
        const detail = `the brain's dispatch budget for today is used up (${(spent / USD_TO_MICRO).toFixed(2)} / ${(cap / USD_TO_MICRO).toFixed(2)} USD); try again tomorrow or act by hand.`
        notify(db, { kind: 'brain_budget', title: "the brain's dispatch budget for today is used up", body: detail, link: '/spend' })
        return reply.code(409).send({ error: 'brain_budget_exhausted', detail })
      }
    }

    const live = db
      .select({ id: schema.run.id })
      .from(schema.run)
      .where(and(eq(schema.run.chatId, chat.id), inArray(schema.run.state, ['pending', 'running'])))
      .limit(1)
      .all()
    if (live.length > 0) {
      return reply.code(409).send({ error: 'chat_busy', detail: 'this session is running a turn — continue it once that finishes.' })
    }

    const upstream = upstreamClients.get(agent.endpoint)
    if (upstream === undefined) return reply.code(500).send({ error: 'endpoint_not_configured' })

    try {
      const outcome = await runAgent(
        {
          db,
          pricing: config.pricing,
          log: { info: (m) => app.log.info(m), warn: (m) => app.log.warn(m), error: (m) => app.log.error(m) },
        },
        {
          agent,
          upstream,
          prompt: parsed.data.text,
          trigger: 'brain',
          chatId: chat.id,
          sessionId: chat.dshSessionId,
          onSession: (sessionId) => {
            if (getChat(db, chat.id)?.dshSessionId === null) bindSession(db, chat.id, sessionId)
          },
          timeoutMs: config.runner.timeoutMs,
          silenceMs: config.runner.silenceMs,
          onFrame: (frame) => {
            if (frame.kind === 'user') return
            publish(chat.id, frame)
          },
        },
      )
      if (outcome.sessionId !== null && chat.dshSessionId === null) bindSession(db, chat.id, outcome.sessionId)
      else touchChat(db, chat.id)
      publish(chat.id, { kind: 'turn_done', runId: outcome.runId, state: outcome.state, error: outcome.error })
      return reply.code(200).send(outcome)
    } catch (error) {
      app.log.error(`internal prompt failed for ${chat.id}: ${(error as Error).message}`)
      return reply.code(500).send({ error: 'prompt_failed', detail: (error as Error).message })
    }
  })

  app.post<{ Body: unknown }>('/api/internal/dispatch', { ...gated, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
    const parsed = dispatchBody.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_body', detail: parsed.error.issues.map((i) => i.message) })
    }
    const body = parsed.data
    const target = resolveDispatchTarget(
      { agentId: body.agentId, role: body.role, project: body.project },
      config.agents,
      config.roles ?? {},
    )
    if (isTargetFailure(target)) {
      const code = target.error === 'ambiguous_selector' ? 400 : 404
      return reply.code(code).send({ error: target.error, detail: target.detail })
    }
    const agent = config.agents[target.agentId]
    if (agent === undefined) return reply.code(404).send({ error: 'unknown_agent' })

    // Fleet R11-C: a rework of the same card continues the previous session instead of re-explaining
    // the card from zero. Scoped to (card, agent); anything else stays a fresh run.
    let prompt = body.prompt
    let reuseSession: string | null = null
    let reuseOf: string | null = null
    if (body.continueSession === true && body.cardId !== undefined) {
      const previous = db
        .select()
        .from(schema.run)
        .where(and(eq(schema.run.cardId, body.cardId), eq(schema.run.agentId, agent.id)))
        .orderBy(desc(schema.run.startedAt))
        .limit(1)
        .all()[0]
      const plan = planReuse(
        previous === undefined
          ? null
          : {
              id: previous.id,
              sessionId: previous.dshSessionId,
              state: previous.state,
              summary: previous.resultSummary,
              error: previous.error,
              startedAt: previous.startedAt,
            },
      )
      // P2: a session whose accumulated context is close to the window must not be continued --
      // rotate to a fresh session and let the capsule carry the state. 85% is the soft line,
      // 92% would be too late (measured by summing the usage of every run in that session).
      const windowTokens = Math.max(Number(process.env.FLEET_CTX_TOKENS ?? 120_000) || 120_000, 1_000)
      let reuseTokens = 0
      if (previous?.dshSessionId) {
        const usage = db
          .select()
          .from(schema.usageRecord)
          .where(eq(schema.usageRecord.runId, previous.id))
          .all()
        if (usage.length === 0) {
          const sameSession = db
            .select()
            .from(schema.run)
            .where(eq(schema.run.dshSessionId, previous.dshSessionId))
            .all()
          for (const row of sameSession) {
            const u = db.select().from(schema.usageRecord).where(eq(schema.usageRecord.runId, row.id)).all()
            for (const one of u) {
              reuseTokens += (one.inputTokens ?? 0) + (one.outputTokens ?? 0) + (one.cacheRead ?? 0) + (one.cacheWrite ?? 0)
            }
          }
        } else {
          for (const one of usage) {
            reuseTokens += (one.inputTokens ?? 0) + (one.outputTokens ?? 0) + (one.cacheRead ?? 0) + (one.cacheWrite ?? 0)
          }
        }
      }
      const mustRotate = reuseTokens >= windowTokens * 0.85
      if (plan !== null && !mustRotate) {
        reuseSession = plan.sessionId
        reuseOf = plan.reuseOf
        prompt = `${plan.handoff}

${body.prompt}`
      } else if (plan !== null && mustRotate) {
        prompt = `[上下文轮换] 上一条会话已用约 ${reuseTokens} tokens（窗口 ${windowTokens} 的 85%）。不要续用它：先读这张卡的 capsule 恢复现场（任务/状态/决定/改动/环境/下一步/坑/未决），再继续。\n\n${body.prompt}`
      }
    }

    // Fleet R5: a role may not run while a skill it carries is expired (strict roles) or past grace.
    const skillGate = gateRoleSkills(target.role, config.skills ?? {}, config.roles ?? {})
    if (skillGate.blocked) return reply.code(409).send({ error: 'skill_blocked', detail: skillGate.reason })

    const cap = brainBudgetForProject(config, agent.projectId ?? null)
    if (cap !== null) {
      const spent = brainSpendToday(agent.projectId ?? null)
      if (spent >= cap) {
        const detail = `the brain's dispatch budget for today is used up (${(spent / USD_TO_MICRO).toFixed(2)} / ${(cap / USD_TO_MICRO).toFixed(2)} USD); try again tomorrow or act by hand.`
        notify(db, { kind: 'brain_budget', title: "the brain's dispatch budget for today is used up", body: detail, link: '/spend' })
        return reply.code(409).send({
          error: 'brain_budget_exhausted',
          detail,
        })
      }
    }

    const upstream = upstreamClients.get(agent.endpoint)
    if (upstream === undefined) return reply.code(500).send({ error: 'endpoint_not_configured' })

    // P1: concurrency is bounded per agent by its session slots (default 3). A pulse that arrives
    // while every slot is busy is turned away rather than queued.
    const slots = Math.min(Math.max(Number(process.env.FLEET_SLOTS ?? 3) || 3, 1), 10)
    const busy = activeRunCount(agent.id)
    if (busy >= slots) {
      return reply.code(429).send({
        error: 'slots_exhausted',
        detail: `agent ${agent.id} already has ${busy}/${slots} sessions busy; try again on the next pulse`,
      })
    }

    // P4: a worker stopped after 60 idle minutes is started again the moment a pulse needs it (measured
    // cold start ≈12s, and the runner retries once if the first turn still misses).
    const live = await lifecycle.ensureLive(agent.id)
    if (live === 'timeout') app.log.warn(`dispatch to ${agent.id}: node did not become live within its ready timeout`)

    // P3: once a card has run before, its worktree should exist (the first turn creates it), so the
    // session is created inside that directory -- two cards on one agent never share a tree.
    let cwd: string | null = null
    if (body.cardId !== undefined) {
      const prior = db
        .select()
        .from(schema.run)
        .where(and(eq(schema.run.cardId, body.cardId), eq(schema.run.agentId, agent.id)))
        .limit(1)
        .all()[0]
      if (prior !== undefined) cwd = worktreePath(agent.workspacePath, body.cardId)
    }

    const runDeps = {
      db,
      pricing: config.pricing,
      log: {
        info: (m: string) => app.log.info(m),
        warn: (m: string) => app.log.warn(m),
        error: (m: string) => app.log.error(m),
      },
    }
    const runInput = {
      agent,
      upstream,
      prompt,
      trigger: 'brain' as const,
      cardId: body.cardId ?? null,
      reuseOf,
      sessionId: reuseSession,
      sourceChatId: body.sourceChatId ?? null,
      timeoutMs: config.runner.timeoutMs,
      silenceMs: config.runner.silenceMs,
      cwd,
    }

    // P1: a scaled-to-zero node needs ~12s before it serves its first turn (measured); retry exactly
    // once instead of reporting a failure the operator would have to re-dispatch by hand.
    const COLD_START = /fetch failed|ECONNREFUSED|ECONNRESET|socket hang up|connection refused/i

    try {
      let outcome = await runAgent(runDeps, runInput)
      if (outcome.state === 'failed' && COLD_START.test(String(outcome.error ?? ''))) {
        app.log.warn(`dispatch to ${agent.id}: cold-start miss (${String(outcome.error).slice(0, 80)}), retrying in 12s`)
        await new Promise((resolve) => setTimeout(resolve, 12_000))
        outcome = await runAgent(runDeps, runInput)
      }
      // Hive P2: the live state of the delegation frame on the brain chat page -- one frame is pushed when a dispatch
      // ends, and the page refreshes that chat's dispatch list from it.
      if (body.sourceChatId !== undefined && body.sourceChatId !== '') {
        publish(body.sourceChatId, {
          kind: 'delegation_done',
          runId: outcome.runId,
          agentId: agent.id,
          agentName: agent.name,
          state: outcome.state,
          summary: outcome.summary,
          error: outcome.error ?? null,
        })
        notify(db, {
          kind: 'brain_done',
          title: `brain dispatch finished: ${agent.name}`,
          body: outcome.summary ?? '(no output text)',
          link: `/chat/${encodeURIComponent(body.sourceChatId)}`,
        })
      }
      return reply.code(200).send(outcome)
    } catch (error) {
      app.log.error(`internal dispatch failed for ${agent.id}: ${(error as Error).message}`)
      return reply.code(500).send({ error: 'dispatch_failed', detail: (error as Error).message })
    }
  })

  app.post<{ Body: unknown }>('/api/internal/crons', { ...gated, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
    const parsed = cronBody.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_body', detail: parsed.error.issues.map((i) => i.message) })
    }
    const body = parsed.data
    const cronTarget = resolveDispatchTarget(
      { agentId: body.agentId, role: body.role, project: body.project },
      config.agents,
      config.roles ?? {},
    )
    if (isTargetFailure(cronTarget)) {
      const code = cronTarget.error === 'ambiguous_selector' ? 400 : 404
      return reply.code(code).send({ error: cronTarget.error, detail: cronTarget.detail })
    }
    const problem = scheduleProblem(body.schedule, body.timezone)
    if (problem !== null) return reply.code(400).send({ error: 'invalid_schedule', detail: problem })

    const id = randomUUID()
    try {
      db.insert(schema.cron)
        .values({
          id,
          agentId: cronTarget.agentId,
          targetRole: body.role ?? null,
          targetProject: body.project === undefined ? null : body.project,
          name: body.name,
          schedule: body.schedule,
          timezone: body.timezone,
          prompt: body.prompt,
          // The brain may draft a scheduled task, but the switch must be human (BRAINSTORM §3.2): disabled by
          // default, enabled only after the user confirms on the crons page.
          enabled: 0,
          consecutiveFailures: 0,
          createdAt: Date.now(),
        })
        .run()
    } catch (error) {
      if (String(error).includes('UNIQUE')) {
        return reply.code(409).send({ error: 'duplicate_name', detail: 'this agent already has a schedule by that name' })
      }
      throw error
    }
    scheduler.reload()
    return reply.code(201).send({ id, enabled: false, note: 'drafted — enable it once you have confirmed it' })
  })

  // ---- headless approvals (design doc hive/topics/headless-approval-p1.md) ----------------------
  // A headless run has no chat to hang the permission card on; the queue rows recorded by the runner
  // are listed and decided here, through the same upstream.decideApproval port the chat endpoint uses.
  app.get('/api/internal/approvals', gated, async (request, reply) => {
    // Fleet P5-7: `?project=` scopes the queue to one project (a project reviewer's own queue); without
    // it the whole fleet is listed.
    const project = (request.query as { project?: string } | undefined)?.project
    const rows =
      project === undefined
        ? db.select().from(schema.approvalQueue).all()
        : db.select().from(schema.approvalQueue).where(eq(schema.approvalQueue.projectId, project)).all()
    return reply.send({ ok: true, approvals: rows })
  })

  app.post<{ Params: { decisionId: string }; Body: { outcome?: unknown } }>(
    '/api/internal/approvals/:decisionId',
    gated,
    async (request, reply) => {
      // The decide path is shared with the user-facing web endpoint (src/approval.ts) so the two
      // doors can never drift; the actor differs, everything else is the same function.
      const result = await decidePendingApproval(
        db,
        config,
        upstreamClients,
        request.params.decisionId,
        request.body?.outcome,
        'internal',
      )
      return reply.code(result.status).send(result.body)
    },
  )

  // ---- controlled ops channel (Fleet P5-13) -----------------------------------------------
  // The host operations whitelist the brain may trigger. It reuses the same token gate semantics as
  // brainGate (tokenOk + isPrivateSource + BRAIN_TOKEN), but unlike the read-side gate it must also
  // leave a trail for every refusal -- a missing/wrong token is a denied op, not just a 401.

  const deniedAudit = (op: string | null, args: Record<string, unknown> | null, reason: string): void => {
    recordAudit(db, {
      actor: 'brain',
      kind: 'host_op_denied',
      detail: hostOpAuditDetail({ op, args, result: 'denied', reason }),
    })
  }

  const hostOpsGate: preHandlerAsyncHookHandler = async (request, reply) => {
    const peerIp = request.socket.remoteAddress ?? request.ip
    if (!isPrivateSource(peerIp)) {
      deniedAudit(null, null, 'private_network_only')
      await reply.code(403).send({ error: 'private_network_only', hint: 'the brain API accepts private-network connections only' })
      return
    }
    if ((process.env.BRAIN_TOKEN ?? '') === '') {
      await reply.code(503).send({ error: 'brain_disabled', hint: 'BRAIN_TOKEN is not set in .env' })
      return
    }
    const candidate = typeof request.headers['x-brain-token'] === 'string' ? request.headers['x-brain-token'] : null
    if (!tokenOk(candidate)) {
      deniedAudit(null, null, candidate === null ? 'missing_token' : 'invalid_token')
      await reply.code(401).send({ error: 'unauthorized' })
      return
    }
  }

  app.post<{ Body: unknown }>(
    '/api/internal/host-ops',
    { preHandler: hostOpsGate, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const parsed = hostOpsBody.safeParse(request.body)
      if (!parsed.success) {
        deniedAudit(null, null, 'invalid_body')
        return reply.code(400).send({ error: 'invalid_body', detail: parsed.error.issues.map((i) => i.message) })
      }
      const op = parsed.data.op
      const args = parsed.data.args

      if (!isHostOpName(op)) {
        deniedAudit(op, args, 'not_whitelisted')
        return reply.code(403).send({ error: 'forbidden_op', detail: `op "${op}" is not in the host-ops whitelist` })
      }

      const built = buildHostOp(op, args)
      if (!built.ok) {
        deniedAudit(op, args, built.reason)
        return reply.code(403).send({ error: 'invalid_args', detail: built.reason })
      }

      if (!opsExecEnabled()) {
        recordAudit(db, {
          actor: 'brain',
          kind: 'host_op_dry_run',
          detail: hostOpAuditDetail({ op, args: built.args, result: 'dry-run', reason: null }),
        })
        return reply.code(200).send({ ok: true, op, args: built.args, dryRun: true, result: 'dry-run', command: built.spec })
      }

      // OPS_EXEC=1: actually run the fixed argv (no shell). The agent container has no docker, so a
      // real, working execution lands with P5-14's host-side runner; this is the honest spawn shape.
      const outcome = await runCommand(built.spec)
      recordAudit(db, {
        actor: 'brain',
        kind: 'host_op_allowed',
        detail: hostOpAuditDetail({ op, args: built.args, result: 'allowed', reason: null }),
      })
      return reply.code(200).send({
        ok: true,
        op,
        args: built.args,
        dryRun: false,
        result: 'allowed',
        command: built.spec,
        exitCode: outcome.exitCode,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        timedOut: outcome.timedOut,
      })
    },
  )

  // ---- online upgrade chain (Fleet P5-14) ------------------------------------------------
  // Same token gate as brainGate: private-network source + constant-time X-Brain-Token. The chain
  // itself reuses the host-ops whitelist; OPS_EXEC unset / "0" returns the plan only (dry-run).
  app.post<{ Body: unknown }>(
    '/api/internal/upgrade',
    { ...gated, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const parsed = upgradeBody.safeParse(request.body)
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_body', detail: parsed.error.issues.map((i) => i.message) })
      }
      // exactOptionalPropertyTypes: only pass the fields the caller actually set.
      const input: Parameters<typeof runUpgradeChain>[0] = { image: parsed.data.image }
      if (parsed.data.stagingPort !== undefined) input.stagingPort = parsed.data.stagingPort
      if (parsed.data.rollbackTag !== undefined) input.rollbackTag = parsed.data.rollbackTag
      if (parsed.data.dshVersion !== undefined) input.dshVersion = parsed.data.dshVersion
      const result = await runUpgradeChain(input)
      // One audit row per accepted call; the detail carries every field a replay/review needs.
      recordAudit(db, { actor: 'brain', kind: 'upgrade_chain', detail: upgradeChainAuditDetail(result) })
      return reply.code(200).send(result)
    },
  )
}

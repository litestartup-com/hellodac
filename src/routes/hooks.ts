import type { FastifyInstance } from 'fastify'
import type { AppConfig } from '../config.js'
import type { Db } from '../db/index.js'
import { schema } from '../db/index.js'
import { isTargetFailure, resolveDispatchTarget } from '../dispatch-target.js'
import { contextOf, deliveryOf, eventMatches, eventOf, renderHookPrompt, verifySignature } from '../hooks.js'
import { runAgent, type RunInput, type RunOutcome, type RunnerDeps } from '../runner.js'
import type { SessionDriver } from '../session-driver/port.js'
import { notify } from '../notify.js'
import { gateRoleSkills } from '../skills.js'

export interface HookRouteDeps {
  config: AppConfig
  db: Db
  upstreamClients: Map<string, SessionDriver>
  /** Swapped in tests. */
  runTurn?: (deps: RunnerDeps, input: RunInput) => Promise<RunOutcome>
  env?: NodeJS.ProcessEnv | undefined
  now?: (() => number) | undefined
}

/** Hooks arrive from the git host on the private network; a public caller is refused outright. */
const isPrivateAddress = (ip: string | undefined): boolean => {
  if (!ip) return false
  const v = ip.startsWith('::ffff:') ? ip.slice(7) : ip
  if (v === '::1' || v === '127.0.0.1') return true
  const m = v.match(/^(\d{1,3})\.(\d{1,3})\./)
  if (!m) return false
  const a = Number(m[1])
  const b = Number(m[2])
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
}

/**
 * Fleet R4: `POST /api/hooks/:id`.
 *
 * The body is read raw (the signature covers the bytes), verified with the hook's own secret, then
 * de-duplicated by delivery id before anything runs. Every rejection is explicit: unknown hook,
 * public source, bad signature, unknown event, duplicate delivery, unresolvable role target.
 */
export const registerHookRoutes = (app: FastifyInstance, deps: HookRouteDeps): void => {
  const run = deps.runTurn ?? runAgent
  const env = () => deps.env ?? process.env

  app.register(async (scope) => {
    // Keep the raw bytes for HMAC: register a scoped JSON parser that hands over the string.
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
      done(null, body)
    })

    scope.post<{ Params: { id: string } }>('/api/hooks/:id', async (request, reply) => {
      const hook = (deps.config.hooks ?? {})[request.params.id]
      if (!hook) return reply.code(404).send({ error: 'unknown_hook' })

      const peer = request.socket.remoteAddress ?? request.ip
      if (!isPrivateAddress(peer)) return reply.code(403).send({ error: 'private_network_only', peer: peer ?? null })

      const raw = typeof request.body === 'string' ? request.body : ''
      const secret = env()[hook.secretEnv] ?? ''
      const signature = request.headers['x-hub-signature-256'] ?? request.headers['x-gitea-signature'] ?? request.headers['x-hub-signature']
      if (!verifySignature(secret, raw, Array.isArray(signature) ? signature[0] : signature)) {
        app.log.warn(`hook ${hook.id}: bad signature from ${peer}`)
        return reply.code(401).send({ error: 'bad_signature' })
      }

      let payload: Record<string, unknown>
      try {
        payload = JSON.parse(raw) as Record<string, unknown>
      } catch {
        return reply.code(400).send({ error: 'invalid_json' })
      }

      const event = eventOf(request.headers as Record<string, string | string[] | undefined>, payload)
      if (!eventMatches(hook.events, event)) return reply.code(202).send({ ignored: true, event })

      const delivery = deliveryOf(request.headers as Record<string, string | string[] | undefined>)
      if (delivery) {
        try {
          deps.db.insert(schema.hookDelivery).values({ hookId: hook.id, delivery, receivedAt: (deps.now ?? Date.now)() }).run()
        } catch (error) {
          if (String(error).includes('UNIQUE')) return reply.code(200).send({ duplicate: true, delivery })
          throw error
        }
      }

      const target = resolveDispatchTarget(
        { agentId: hook.agentId, role: hook.role, project: hook.project },
        deps.config.agents,
        deps.config.roles ?? {},
      )
      if (isTargetFailure(target)) return reply.code(409).send({ error: target.error, detail: target.detail })

      const agent = deps.config.agents[target.agentId]
      if (agent === undefined) return reply.code(409).send({ error: 'unknown_agent' })
      const upstream = deps.upstreamClients.get(agent.endpoint)
      if (upstream === undefined) return reply.code(500).send({ error: 'endpoint_not_configured' })

      // Fleet R5: the same skill gate as dispatch — a stale review skill must not review.
      const skillGate = gateRoleSkills(target.role, deps.config.skills ?? {}, deps.config.roles ?? {})
      if (skillGate.blocked) return reply.code(409).send({ error: 'skill_blocked', detail: skillGate.reason })

      const prompt = renderHookPrompt(hook.prompt, contextOf(payload, event))
      try {
        const outcome = await run(
          { db: deps.db, pricing: deps.config.pricing, log: { info: (m) => app.log.info(m), warn: (m) => app.log.warn(m), error: (m) => app.log.error(m) } },
          {
            agent,
            upstream,
            prompt,
            trigger: 'api',
            sourceChatId: null,
            timeoutMs: deps.config.runner.timeoutMs,
            silenceMs: deps.config.runner.silenceMs,
          },
        )
        if (outcome.state !== 'done') {
          notify(deps.db, {
            kind: 'hook_failed',
            title: `hook ${hook.id}: run ${outcome.state}`,
            body: String(outcome.error ?? outcome.summary ?? '').slice(0, 400),
            link: '/runs',
          })
        }
        return reply.code(202).send({ accepted: true, event, agentId: agent.id, runId: outcome.runId, state: outcome.state })
      } catch (error) {
        return reply.code(500).send({ error: 'dispatch_failed', detail: (error as Error).message })
      }
    })
  })
}

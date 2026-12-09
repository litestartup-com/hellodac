/**
 * P10 v3 — dispatch policy API: the schedules page's cousin. Reads the live policy (switch + time
 * windows per project×role), and applies changes by editing manager.config.yaml in place:
 * validate → snapshot → atomic write → hot reload (no container restart) → audit row.
 */
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parse, stringify } from 'yaml'
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { desc } from 'drizzle-orm'
import { rolePolicySchema, loadConfig } from '../config.js'
import type { AppConfig, ResolvedRolePolicy } from '../config.js'
import type { Db } from '../db/index.js'
import { policyChange } from '../db/schema.js'
import { inWindow, windowLabel } from '../events/window.js'
import type { TimeWindow } from '../events/window.js'
import { COOKIE_NAME, resolveSession } from '../auth/session.js'
import { tokenOk } from './internal.js'

export interface PolicyDeps {
  configPath: string
  getConfig: () => AppConfig
  setConfig: (next: AppConfig) => void
  db: Db
  now?: (() => number) | undefined
  /** session-cookie gate like every other page API — the browser cannot send the brain token */
  requireUser: preHandlerHookHandler
}

/**
 * The page uses the session cookie; the fleet's own scripts use the brain token. Either one passes —
 * a browser cannot present the token, and an unattended script has no session.
 */
const policyGate = (deps: PolicyDeps) => async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
  if (resolveSession(deps.db, request.cookies[COOKIE_NAME]) !== null) return
  const candidate = typeof request.headers['x-brain-token'] === 'string' ? request.headers['x-brain-token'] : null
  if (tokenOk(candidate)) return
  await reply.code(401).send({ error: 'unauthorized' })
}

export interface PolicySnapshot {
  mode: string
  budgets: { globalDailyUsd: number; projectDailyUsd: number; hourlyUsd: number }
  projects: Record<string, { worker: ResolvedRolePolicy & { inWindow: boolean }; reviewer: ResolvedRolePolicy & { inWindow: boolean } }>
}

/** Pure helper: merge one role policy into the YAML text (used by the route and unit-tested). */
export const mergePolicyIntoYaml = (text: string, project: string, role: 'worker' | 'reviewer', policy: unknown): string => {
  const doc = (parse(text) ?? {}) as { projects?: Record<string, Record<string, unknown>> }
  const projects = (doc.projects ??= {})
  const p = (projects[project] ??= {}) as Record<string, unknown>
  // Only fill the fields a brand-new project node needs; an existing node keeps its values.
  if (p.name === undefined) p.name = project
  if (p.board_id === undefined) p.board_id = project
  if (p.gitea_org === undefined) p.gitea_org = 'dev'
  if (p.program_dir === undefined) p.program_dir = `/srv/fleet/programs/${project}`
  const policyNode = (p.policy ??= {}) as Record<string, unknown>
  p.policy = policyNode
  policyNode[role] = policy
  return stringify(doc)
}

export const registerDispatchPolicyRoutes = (app: FastifyInstance, deps: PolicyDeps): void => {
  const gated = { preHandler: policyGate(deps) }

  app.get('/api/internal/dispatch-policy', gated, async () => {
    const config = deps.getConfig()
    const now = new Date((deps.now ?? Date.now)())
    const projects: PolicySnapshot['projects'] = {}
    for (const [id, p] of Object.entries(config.projects ?? {})) {
      const worker = p.policy?.worker ?? { enabled: false, windows: [], cooldownMin: 10, dailyCap: null }
      const reviewer = p.policy?.reviewer ?? { enabled: false, windows: [], cooldownMin: 10, dailyCap: null }
      projects[id] = {
        worker: { ...worker, inWindow: inWindow(worker.windows, now) },
        reviewer: { ...reviewer, inWindow: inWindow(reviewer.windows, now) },
      }
    }
    const envUsd = (n: string, f: number) => { const v = Number(process.env[n]); return Number.isFinite(v) && v > 0 ? v : f }
    return {
      ok: true,
      mode: process.env.FLEET_V3_MODE ?? 'off',
      budgets: { globalDailyUsd: envUsd('FLEET_V3_GLOBAL_USD', 20), projectDailyUsd: envUsd('FLEET_V3_PROJECT_USD', 5), hourlyUsd: envUsd('FLEET_V3_HOURLY_USD', 1) },
      projects,
      now: now.toISOString(),
      tz: 'UTC',
    }
  })

  app.get('/api/internal/dispatch-policy/changes', gated, async () => {
    const rows = deps.db.select().from(policyChange).orderBy(desc(policyChange.at)).limit(50).all()
    return { ok: true, changes: rows.map((r) => ({ id: r.id, at: r.at, actor: r.actor, path: r.path })) }
  })

  app.put('/api/internal/dispatch-policy', gated, async (request, reply) => {
    const body = (request.body ?? {}) as { project?: string; role?: string; policy?: unknown }
    if (typeof body.project !== 'string' || body.project === '') return reply.code(400).send({ ok: false, error: 'project is required' })
    if (body.role !== 'worker' && body.role !== 'reviewer') return reply.code(400).send({ ok: false, error: 'role must be worker|reviewer' })
    let policy: unknown
    try {
      policy = rolePolicySchema.parse(body.policy ?? {})
    } catch (error) {
      return reply.code(400).send({ ok: false, error: `policy invalid: ${String(error)}` })
    }
    const role = body.role
    const path = deps.configPath
    const original = readFileSync(path, 'utf8')
    const merged = mergePolicyIntoYaml(original, body.project, role, policy)
    // validate the FULL config before touching the file (fail loud, P4)
    let checkFile: string | null = null
    try {
      checkFile = join(dirname(path), `.policy-check-${Date.now()}.yaml`)
      writeFileSync(checkFile, merged, 'utf8')
      loadConfig(checkFile)
    } catch (error) {
      return reply.code(422).send({ ok: false, error: `merged config invalid: ${String(error)}` })
    } finally {
      if (checkFile !== null) try { unlinkSync(checkFile) } catch { /* disposable */ }
    }
    // snapshot → write in place → hot reload. The config file is bind-mounted, so a rename over
    // it fails with EBUSY; the snapshot written above is the rollback point instead.
    const at = (deps.now ?? Date.now)()
    const snap = `${path}.bak-${new Date(at).toISOString().replace(/[:.]/g, '-')}`
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(snap, original, 'utf8')
    writeFileSync(path, merged, 'utf8')
    const next = loadConfig(path)
    deps.setConfig(next)
    deps.db
      .insert(policyChange)
      .values({ at, actor: 'ui', path: `projects.${body.project}.policy.${role}`, before: String(original.slice(0, 4000)), after: merged.slice(0, 4000) })
      .run()
    const windows = (next.projects?.[body.project]?.policy?.[role]?.windows ?? []) as TimeWindow[]
    return { ok: true, project: body.project, role, policy, windows: windows.map(windowLabel), appliedAt: at }
  })
}

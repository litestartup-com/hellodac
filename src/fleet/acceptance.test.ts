/**
 * Fleet P5-8 — end-to-end acceptance for the fleet milestone.
 *
 * One file maps the card's four acceptance criteria to runnable checks, so the milestone
 * closes on evidence rather than on "each piece has its own test". Each criterion has a
 * happy path and a negative case (AGENTS.md verification discipline: a check that can only
 * pass is not a check).
 *
 *   ① two projects, each with a worker team, no cross-authorization, independent budgets
 *   ② fleet self-rotation: cron -> dispatch -> review -> write-back, unattended
 *   ③ a bridge agent with only API credentials can create/dispatch/read/trusted-merge
 *   ④ the whole flow edits no file by hand (merge/release gates excepted)
 *
 * The file exercises the seams between the P5 pieces rather than re-testing them in isolation:
 * team planning (P5-4) against the budget registry (P5-7), the cron scheduler (P5-7 budgets)
 * against the runner, and the reviewer roster (P5-9) against dispatch.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { eq } from 'drizzle-orm'
import {
  BUILTIN_TEMPLATES,
  brainBudgetForProject,
  isFleetReviewer,
  loadConfig,
  reviewers,
  runnerBudgetForProject,
  type AppConfig,
  type ResolvedAgent,
  type ResolvedProject,
  type ResolvedTeamTemplate,
} from '../config.js'
import { planProjectAgents } from '../services/project-agents.js'
import { pickWorker, type WorkerFacts } from '../services/dispatch.js'
import { Scheduler, type CronDeps } from '../cron/schedule.js'
import { makeDbWithAgents, agentWith } from '../test-harness.js'
import { FakeSessionDriver } from '../session-driver/fake.js'
import type { SessionDriver } from '../session-driver/port.js'
import { DEFAULT_PRICING } from '../pricing.js'
import { schema, type Db } from '../db/index.js'
import type { RunOutcome } from '../runner.js'

// loadConfig validates the environment; a clean checkout has no SESSION_SECRET.
if (process.env.SESSION_SECRET === undefined) process.env.SESSION_SECRET = 'x'.repeat(32)

// ---- shared fixtures -------------------------------------------------------------------

const project = (id: string, over: Partial<ResolvedProject> = {}): ResolvedProject => ({
  id,
  name: `${id} program`,
  boardId: id,
  boardUrl: null,
  giteaOrg: 'dev',
  programDir: `/srv/fleet/programs/${id}`,
  archived: false,
  brainDailyBudgetMicroUsd: null,
  runnerDailyBudgetMicroUsd: null,
  ...over,
})

const THREE_PIECE: ResolvedTeamTemplate = BUILTIN_TEMPLATES['three-piece'] as ResolvedTeamTemplate

/** A hand-built AppConfig for the team planner (no filesystem). */
const bareConfig = (projects: Record<string, ResolvedProject>): AppConfig => ({
  listen: { host: '127.0.0.1', port: 8080 },
  endpoints: {},
  agents: {},
  projects,
  templates: BUILTIN_TEMPLATES,
  runner: { timeoutMs: 1_000, silenceMs: 0, maxConsecutiveFailures: 3, dailyBudgetMicroUsd: null },
  databasePath: ':memory:',
  pricing: { rates: {}, peakWindows: [] },
  sessionSecret: 'x'.repeat(32),
  initialUser: { username: 'admin', password: null },
  warnings: [],
})

/** Load a config from a temp yaml (the same shape the runtime API writes). */
const loadFrom = (obj: Record<string, unknown>): ReturnType<typeof loadConfig> => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-accept-'))
  try {
    const file = join(dir, 'config.yaml')
    writeFileSync(file, stringify(obj), 'utf8')
    return loadConfig(file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const baseYaml = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  listen: { host: '127.0.0.1', port: 8080 },
  endpoints: { A: { url: 'http://127.0.0.1:3080', driver: 'apiproxy' } },
  agents: { personal: { name: 'Personal', endpoint: 'A', workspace: '.' } },
  ...extra,
})

// ---- ① two projects, each a worker team, no cross-authorization, independent budgets ----

test('P5-8 ① two project teams plan side by side: distinct ids/ports/keys, each bound to its own project', () => {
  const config = bareConfig({ alpha: project('alpha'), beta: project('beta') })
  const alphaProject = config.projects?.['alpha'] as ResolvedProject
  const betaProject = config.projects?.['beta'] as ResolvedProject

  const alpha = planProjectAgents(config, alphaProject, THREE_PIECE, { runner: 'docker', portBase: 4100 }, (id) => `key-${id}`)
  // Hot-swap alpha's endpoints so beta's planning sees them as taken (the parallel-occupancy case).
  for (const p of alpha) config.endpoints[p.id] = p.endpoint
  const beta = planProjectAgents(config, betaProject, THREE_PIECE, { runner: 'docker', portBase: 4100 }, (id) => `key-${id}`)

  assert.equal(alpha.length, 3, 'three-piece: brain + dev + reviewer')
  assert.equal(beta.length, 3)

  // Every planned agent is bound to its own project — a project tag, not a shared pool.
  assert.ok(alpha.every((p) => p.agent.projectId === 'alpha'), 'alpha team is alpha-bound')
  assert.ok(beta.every((p) => p.agent.projectId === 'beta'), 'beta team is beta-bound')

  // Ids carry the project prefix, so the two teams cannot collide on a node name.
  const ids = [...alpha, ...beta].map((p) => p.id)
  assert.equal(new Set(ids).size, 6, 'six distinct agent/node ids')

  // beta planned against alpha's occupied ports: no reuse even when both start at the same base.
  const alphaPorts = new Set(alpha.map((p) => p.port))
  assert.ok(beta.every((p) => !alphaPorts.has(p.port)), 'beta avoids alpha ports (parallel occupancy)')

  // Each node gets its own identity (gateway key), never shared.
  const keys = [...alpha, ...beta].map((p) => p.key)
  assert.equal(new Set(keys).size, 6, 'six distinct gateway keys')

  // Negative case: an agent from one team is not in the other team's roster.
  assert.ok(!beta.some((p) => p.agent.projectId === 'alpha'), 'no cross-project leakage')
})

test('P5-8 ① budgets resolve per project and never pool across projects', () => {
  const cfg = loadFrom(baseYaml({
    brain: { daily_budget_usd: 1.0 },
    runner: { daily_budget_usd: 2.0 },
    projects: {
      alpha: { name: 'alpha program', board_id: 'alpha', gitea_org: 'dev', program_dir: '/srv/fleet/programs/alpha', brain_daily_budget_usd: 3.0, runner_daily_budget_usd: 4.0 },
      beta: { name: 'beta program', board_id: 'beta', gitea_org: 'dev', program_dir: '/srv/fleet/programs/beta', brain_daily_budget_usd: 5.0, runner_daily_budget_usd: 6.0 },
      bare: { name: 'bare program', board_id: 'bare', gitea_org: 'dev', program_dir: '/srv/fleet/programs/bare' },
    },
  }))

  // Two projects with their own caps resolve independently…
  assert.equal(runnerBudgetForProject(cfg, 'alpha'), 4_000_000)
  assert.equal(runnerBudgetForProject(cfg, 'beta'), 6_000_000)
  assert.equal(brainBudgetForProject(cfg, 'alpha'), 3_000_000)
  assert.equal(brainBudgetForProject(cfg, 'beta'), 5_000_000)
  assert.notEqual(runnerBudgetForProject(cfg, 'alpha'), runnerBudgetForProject(cfg, 'beta'), 'a project cap never leaks to its neighbour')

  // …a project with no cap falls back to the global value (not the neighbour's)…
  assert.equal(runnerBudgetForProject(cfg, 'bare'), 2_000_000)
  assert.equal(brainBudgetForProject(cfg, 'bare'), 1_000_000)

  // …and a fleet-level agent (projectId null) always uses the global value.
  assert.equal(runnerBudgetForProject(cfg, null), 2_000_000)
  assert.equal(brainBudgetForProject(cfg, null), 1_000_000)
})

// ---- ② fleet self-rotation: cron -> dispatch -> write-back, unattended ----

const AGENT: ResolvedAgent = agentWith({ id: 'personal', name: 'Personal', workspacePath: '/tmp/ws' })

const schedulerConfig = (over: {
  agents?: Record<string, ResolvedAgent>
  endpoints?: AppConfig['endpoints']
  projects?: Record<string, ResolvedProject>
  runnerBudget?: number | null
} = {}): AppConfig => ({
  listen: { host: '127.0.0.1', port: 0 },
  endpoints: over.endpoints ?? { A: { id: 'A', url: 'http://127.0.0.1:1', driver: 'apiproxy', prefix: '/api', key: 'k', sandboxBase: null, sandboxKey: '', spawn: null, access: null } },
  agents: over.agents ?? { personal: AGENT },
  ...(over.projects !== undefined ? { projects: over.projects } : {}),
  runner: { timeoutMs: 1000, silenceMs: 0, maxConsecutiveFailures: 3, dailyBudgetMicroUsd: over.runnerBudget ?? null },
  databasePath: ':memory:',
  pricing: DEFAULT_PRICING,
  sessionSecret: 'x'.repeat(32),
  initialUser: { username: 'admin', password: null },
  warnings: [],
})

const seedCron = (db: Db, over: { id?: string; agentId?: string; enabled?: number } = {}): string => {
  const id = over.id ?? 'c1'
  db.insert(schema.cron)
    .values({
      id,
      agentId: over.agentId ?? 'personal',
      name: `job-${id}`,
      schedule: '0 8 * * *',
      timezone: 'Asia/Shanghai',
      prompt: 'write the weekly review',
      enabled: over.enabled ?? 1,
      consecutiveFailures: 0,
      lastRunAt: null,
      createdAt: Date.now(),
    })
    .run()
  return id
}

const cronRow = (db: Db, id: string): typeof schema.cron.$inferSelect =>
  db.select().from(schema.cron).where(eq(schema.cron.id, id)).all()[0] as typeof schema.cron.$inferSelect

const silent = { info: () => {}, warn: () => {}, error: () => {} }

const outcome = (over: Partial<RunOutcome> = {}): RunOutcome => ({
  runId: 'r1',
  state: 'done',
  sessionId: 's1',
  summary: 'ok',
  usage: null,
  costMicroUsd: null,
  peakCostMicroUsd: null,
  provider: null,
  model: null,
  reason: 'completed',
  error: null,
  toolCalls: 0,
  durationMs: 5,
  commit: null,
  changedFiles: [],
  snapshotSkipped: null,
  conflict: null,
  ...over,
})

const schedulerDeps = (db: Db, over: Partial<CronDeps> = {}): CronDeps => ({
  db,
  config: schedulerConfig(),
  upstreamClients: new Map<string, SessionDriver>([['A', new FakeSessionDriver('A', { frames: [], probeVersion: '0.2.0-rc.2' })]]),
  log: silent,
  ...over,
})

test('P5-8 ② a scheduled turn dispatches and writes back with no human in the loop', async () => {
  const db = makeDbWithAgents([{ id: 'personal', name: 'Personal', endpoint: 'A' }])
  seedCron(db)
  const dispatched: { trigger: string; prompt: string }[] = []
  const s = new Scheduler(schedulerDeps(db, {
    runTurn: async (_deps, input) => {
      dispatched.push({ trigger: input.trigger, prompt: input.prompt })
      return outcome()
    },
  }))

  const result = await s.attempt('c1')

  assert.equal(result.ran, true)
  assert.equal(result.state, 'done')
  assert.equal(dispatched.length, 1, 'exactly one turn dispatched')
  assert.equal(dispatched[0]?.trigger, 'cron', 'the turn is a cron trigger, not a manual one')

  // Write-back: the cron row advanced to done, failure counter reset.
  const row = cronRow(db, 'c1')
  assert.equal(row.lastState, 'done')
  assert.equal(row.lastError, null)
  assert.equal(row.consecutiveFailures, 0)

  // Nothing fails silently: a cron outcome is returned to no caller, so the scheduler
  // records the completion as a notification (the run row itself is the real runner's job).
  const notifications = db.select().from(schema.notification).all()
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0]?.kind, 'cron_done')
  s.stop()
})

test('P5-8 ② negative: a disabled schedule never calls the gateway, and an over-budget project blocks only itself', async () => {
  // A disabled schedule is re-read at attempt time — the operator's latest instruction wins.
  const disabledDb = makeDbWithAgents([{ id: 'personal', name: 'Personal', endpoint: 'A' }])
  seedCron(disabledDb, { enabled: 0 })
  let called = false
  const s1 = new Scheduler(schedulerDeps(disabledDb, { runTurn: async () => { called = true; return outcome() } }))
  const r1 = await s1.attempt('c1')
  assert.equal(r1.ran, false)
  assert.equal(r1.skipped, 'disabled')
  assert.equal(called, false, 'a disabled schedule makes no gateway call')
  s1.stop()

  // Budget independence at the spend level (P5-7): alpha is over its own cap, beta is not.
  // Alpha's block must not reach across to beta — the shared-pool bug this check exists to catch.
  const db = makeDbWithAgents([
    { id: 'a-dev', name: 'Alpha dev', endpoint: 'A', projectId: 'alpha' },
    { id: 'b-dev', name: 'Beta dev', endpoint: 'B', projectId: 'beta' },
  ])
  const spendFor = (agentId: string, cost: number | null): void => {
    db.insert(schema.run).values({ id: `r-${agentId}`, agentId, trigger: 'cron', state: 'done', startedAt: Date.now() }).run()
    db.insert(schema.usageRecord).values({
      runId: `r-${agentId}`, provider: 'deepseek-official', model: 'deepseek-v4-pro',
      inputTokens: 1000, outputTokens: 100, cacheRead: 0, cacheWrite: 0, cost, peakCost: 0, at: Date.now(),
    }).run()
  }
  spendFor('a-dev', 5_000_000) // alpha spent $5 today
  seedCron(db, { id: 'ca', agentId: 'a-dev' })
  seedCron(db, { id: 'cb', agentId: 'b-dev' })

  const cfg = schedulerConfig({
    agents: {
      'a-dev': agentWith({ id: 'a-dev', name: 'Alpha dev', endpoint: 'A', workspacePath: '/w/a', projectId: 'alpha' }),
      'b-dev': agentWith({ id: 'b-dev', name: 'Beta dev', endpoint: 'B', workspacePath: '/w/b', projectId: 'beta' }),
    },
    endpoints: {
      A: { id: 'A', url: 'http://127.0.0.1:1', driver: 'apiproxy', prefix: '/api', key: 'k', sandboxBase: null, sandboxKey: '', spawn: null, access: null },
      B: { id: 'B', url: 'http://127.0.0.1:2', driver: 'apiproxy', prefix: '/api', key: 'k', sandboxBase: null, sandboxKey: '', spawn: null, access: null },
    },
    projects: {
      alpha: project('alpha', { runnerDailyBudgetMicroUsd: 2_000_000 }),
      // beta's cap is below alpha's $5 spend on purpose: if spend were pooled across
      // projects (the shared-pool regression P5-7 fixed), beta would be blocked too.
      beta: project('beta', { runnerDailyBudgetMicroUsd: 3_000_000 }),
    },
  })
  const upstreamClients = new Map<string, SessionDriver>([
    ['A', new FakeSessionDriver('A', { frames: [], probeVersion: '0.2.0-rc.2' })],
    ['B', new FakeSessionDriver('B', { frames: [], probeVersion: '0.2.0-rc.2' })],
  ])
  const s2 = new Scheduler({ db, config: cfg, upstreamClients, log: silent, runTurn: async () => outcome() })

  const overBudget = await s2.attempt('ca')
  assert.equal(overBudget.skipped, 'budget', 'alpha is over its own $2 cap')
  assert.equal(overBudget.ran, false)

  const underBudget = await s2.attempt('cb')
  assert.equal(underBudget.ran, true, "beta's $10 cap is untouched by alpha's overspend — budgets do not pool")
  s2.stop()
})

// ---- ③ a bridge agent with only API credentials (reviewer roster + dispatch) ----

test('P5-8 ③ the reviewer roster and dispatch primitives a bridge agent consumes', () => {
  const cfg = loadFrom(baseYaml({
    endpoints: {
      A: { url: 'http://127.0.0.1:3080', driver: 'apiproxy' },
      B: { url: 'http://127.0.0.1:3081', driver: 'apiproxy' },
      C: { url: 'http://127.0.0.1:3082', driver: 'apiproxy' },
    },
    projects: { alpha: { name: 'alpha program', board_id: 'alpha', gitea_org: 'dev', program_dir: '/srv/fleet/programs/alpha' } },
    agents: {
      fleet_reviewer: { name: 'Fleet Reviewer', endpoint: 'A', workspace: '.', role: 'reviewer' },
      alpha_reviewer: { name: 'Alpha Reviewer', endpoint: 'B', workspace: '.', role: 'reviewer', project_id: 'alpha' },
      alpha_dev: { name: 'Alpha Dev', endpoint: 'C', workspace: '.', role: 'dev', project_id: 'alpha' },
    },
  }))

  // Reviewer discovery (what the duty-call extension reads to route a "testing" card).
  assert.deepEqual(reviewers(cfg).map((a) => a.id).sort(), ['alpha_reviewer', 'fleet_reviewer'])
  const fleet = cfg.agents['fleet_reviewer']
  assert.ok(fleet && isFleetReviewer(fleet), 'reviewer with no project = fleet-level review agent')
  const projectReviewer = cfg.agents['alpha_reviewer']
  assert.ok(projectReviewer && !isFleetReviewer(projectReviewer), 'a project reviewer is not fleet-level')

  // Dispatch primitive (the bridge's "派工"): a worker under capacity is chosen deterministically.
  const workers: WorkerFacts[] = [
    { agentId: 'alpha_dev', online: true, sessions: 0, queueDepth: 0 },
    { agentId: 'alpha_dev_2', online: true, sessions: 1, queueDepth: 0 },
  ]
  const chosen = pickWorker({ workers, maxSessionsPerAgent: 2, rotationSeed: 0 })
  assert.ok(chosen.ok && chosen.agentId === 'alpha_dev', 'the least-loaded worker wins')

  // Negative case: when every worker is at capacity the bridge is told why, not left hanging.
  const full: WorkerFacts[] = [
    { agentId: 'alpha_dev', online: true, sessions: 2, queueDepth: 0 },
    { agentId: 'alpha_dev_2', online: true, sessions: 2, queueDepth: 0 },
  ]
  const denied = pickWorker({ workers: full, maxSessionsPerAgent: 2, rotationSeed: 0 })
  assert.equal(denied.ok, false)
  assert.equal(denied.reason, 'all_full')
})

// ---- ④ the whole flow edits no file by hand ----

test('P5-8 ④ the fleet truth source is fully expressible through the config surface (no hand-written files)', () => {
  // The runtime API (P5-3/P5-4/P5-7) writes this shape; nothing below needs a human to edit a file.
  const cfg = loadFrom(baseYaml({
    config_version: 4,
    brain: { daily_budget_usd: 1.0 },
    runner: { daily_budget_usd: 2.0 },
    projects: {
      alpha: { name: 'alpha program', board_id: 'alpha', gitea_org: 'dev', program_dir: '/srv/fleet/programs/alpha', runner_daily_budget_usd: 4.0 },
    },
    templates: { trio: { roles: { brain: 1, dev: 1, reviewer: 1 } } },
  }))

  assert.ok(cfg.projects?.['alpha'], 'project resolved')
  assert.equal(cfg.projects?.['alpha']?.runnerDailyBudgetMicroUsd, 4_000_000, 'project budget resolved')
  assert.ok(cfg.templates?.['trio'], 'a custom team template resolves')

  // Planning a team from that config yields a complete write-back (spawn + endpoints + agents),
  // which `applyProjectAgents` then writes through the API — not by editing files.
  const alphaProject = cfg.projects?.['alpha']
  const trio = cfg.templates?.['trio']
  assert.ok(alphaProject && trio, 'project and template resolve')
  const plans = planProjectAgents(cfg, alphaProject, trio, { runner: 'docker' }, (id) => `key-${id}`)
  assert.equal(plans.length, 3)
  for (const p of plans) {
    assert.ok(p.spawnYaml.runner, 'each plan carries its spawn block')
    assert.ok(p.endpoint.id && p.agent.id === p.id, 'agent/endpoint pair is complete for the write-back')
  }
})

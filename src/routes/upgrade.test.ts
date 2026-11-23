import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify, { type FastifyInstance } from 'fastify'
import { schema, type Db } from '../db/index.js'
import type { AppConfig } from '../config.js'
import { DEFAULT_PRICING } from '../pricing.js'
import { registerInternalRoutes } from './internal.js'
import { makeDbWithAgents } from '../test-harness.js'
import type { Scheduler } from '../cron/schedule.js'

// The upgrade route reuses the brainGate token gate (private-network source + constant-time X-Brain-Token);
// under OPS_EXEC=0 it returns the plan only (dry-run). Denied requests are not audited (same as brainGate).
const BRAIN_TOKEN = 'brain-token-upgrade'
process.env.BRAIN_TOKEN = BRAIN_TOKEN
process.env.OPS_EXEC = '0'

const boot = (): { app: FastifyInstance; db: Db } => {
  const db = makeDbWithAgents([])
  const config: AppConfig = {
    listen: { host: '127.0.0.1', port: 0 },
    endpoints: {},
    agents: {},
    runner: { timeoutMs: 10_000, silenceMs: 0, maxConsecutiveFailures: 3, dailyBudgetMicroUsd: null },
    databasePath: ':memory:',
    pricing: DEFAULT_PRICING,
    sessionSecret: 'x'.repeat(32),
    initialUser: { username: 'admin', password: null },
    warnings: [],
  }
  const app = Fastify({ trustProxy: true })
  const schedulerStub = { reload: () => {}, nextRunAt: () => null, problemFor: () => null } as unknown as Scheduler
  registerInternalRoutes(app, config, db, new Map(), schedulerStub)
  return { app, db }
}

const post = (app: FastifyInstance, payload: unknown, headers: Record<string, string> = { 'x-brain-token': BRAIN_TOKEN }) =>
  app.inject({ method: 'POST', url: '/api/internal/upgrade', headers, payload: payload as Record<string, unknown> })

test('upgrade route: a valid call dry-runs the plan and audits one upgrade_chain row', async () => {
  const { app, db } = boot()
  const res = await post(app, { image: '1.3.0' })
  assert.equal(res.statusCode, 200, res.body)
  const body = res.json()
  assert.equal(body.ok, true)
  assert.equal(body.dryRun, true)
  assert.equal(body.newTag, '1.3.0')
  assert.equal(body.rolledBack, false)
  assert.deepEqual(
    body.steps.map((s: { name: string }) => s.name),
    ['build', 'staging-up', 'staging-smoke', 'deploy-swap', 'upgrade-dsh'],
  )

  const rows = db.select().from(schema.auditLog).all()
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.kind, 'upgrade_chain')
  assert.equal(rows[0]?.actor, 'brain')
  const detail = JSON.parse(rows[0]?.detail ?? '{}') as Record<string, unknown>
  assert.equal(detail.newTag, '1.3.0')
  assert.equal(detail.dryRun, true)
})

test('upgrade route: a missing token is a 401 and leaves no audit row (brainGate semantics)', async () => {
  const { app, db } = boot()
  const res = await post(app, { image: '1.3.0' }, {})
  assert.equal(res.statusCode, 401)
  assert.equal(db.select().from(schema.auditLog).all().length, 0)
})

test('upgrade route: an invalid body is a 400', async () => {
  const { app } = boot()
  const res = await post(app, {})
  assert.equal(res.statusCode, 400)
  assert.equal(res.json().error, 'invalid_body')
})

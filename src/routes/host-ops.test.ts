import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify, { type FastifyInstance } from 'fastify'
import { schema, type Db } from '../db/index.js'
import type { AppConfig } from '../config.js'
import { DEFAULT_PRICING } from '../pricing.js'
import { NOOP_LIFECYCLE } from '../nodes/agent-lifecycle.js'
import { registerInternalRoutes } from './internal.js'
import { makeDbWithAgents } from '../test-harness.js'
import type { Scheduler } from '../cron/schedule.js'

const BRAIN_TOKEN = 'brain-token-42'

// The gate reads process.env per request; pin both switches for the whole file.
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
  registerInternalRoutes(app, config, db, new Map(), schedulerStub, NOOP_LIFECYCLE)
  return { app, db }
}

const authed = (headers: Record<string, string> = {}): Record<string, string> => ({
  'x-brain-token': BRAIN_TOKEN,
  ...headers,
})

const post = (app: FastifyInstance, payload: unknown, headers: Record<string, string> = authed()) =>
  app.inject({ method: 'POST', url: '/api/internal/host-ops', headers, payload: payload as Record<string, unknown> })

const auditRows = (db: Db) => db.select().from(schema.auditLog).all()

// ① A whitelisted op with valid args dry-runs and returns the exact argv (no execution under OPS_EXEC=0).
test('host-ops: whitelisted op + valid args -> 200 dry-run with the exact command', async () => {
  const { app, db } = boot()

  const built = await post(app, { op: 'build-manager', args: { tag: '1.2.3' } })
  assert.equal(built.statusCode, 200, built.body)
  const body = built.json()
  assert.equal(body.dryRun, true)
  assert.equal(body.result, 'dry-run')
  assert.equal(body.op, 'build-manager')
  assert.deepEqual(body.args, { tag: '1.2.3' })
  assert.deepEqual(body.command.argv, ['docker', 'build', '--pull', '-t', '1.2.3', '.'])

  // A no-args op resolves to its own fixed argv too.
  const doctor = await post(app, { op: 'doctor', args: {} })
  assert.equal(doctor.statusCode, 200, doctor.body)
  assert.deepEqual((doctor.json()).command.argv, ['docker', 'compose', 'ps'])

  // deploy-swap carries the validated tag as the compose env slot, not as a shell string.
  const swap = await post(app, { op: 'deploy-swap', args: { tag: '1.3.0' } })
  assert.equal(swap.statusCode, 200, swap.body)
  assert.deepEqual((swap.json()).command, {
    argv: ['docker', 'compose', 'up', '-d', '--no-deps', 'manager'],
    env: { MANAGER_VERSION: '1.3.0' },
  })

  // Every dry-run leaves a host_op_dry_run audit row.
  const rows = auditRows(db)
  assert.equal(rows.length, 3)
  assert.ok(rows.every((r) => r.kind === 'host_op_dry_run'))
})

// ② An op outside the whitelist is 403 and lands a denied audit.
test('host-ops: non-whitelisted op -> 403 + denied audit', async () => {
  const { app, db } = boot()
  const res = await post(app, { op: 'rm-rf', args: {} })
  assert.equal(res.statusCode, 403)
  assert.equal((res.json()).error, 'forbidden_op')

  const rows = auditRows(db)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.kind, 'host_op_denied')
  const detail = JSON.parse(rows[0]?.detail ?? '{}')
  assert.equal(detail.result, 'denied')
  assert.equal(detail.op, 'rm-rf')
  assert.equal(detail.reason, 'not_whitelisted')
})

// ③ Invalid args (bad field value, or an unknown/extra field) are 403 and land a denied audit.
test('host-ops: invalid args -> 403 + denied audit', async () => {
  const { app, db } = boot()

  // tag breaks the fixed charset rule (uppercase + slash).
  const badTag = await post(app, { op: 'build-manager', args: { tag: 'Bad/Tag!' } })
  assert.equal(badTag.statusCode, 403, badTag.body)
  assert.equal((badTag.json()).error, 'invalid_args')

  // Only the restricted fields are allowed: an extra key is rejected (strict).
  const extra = await post(app, { op: 'doctor', args: { tag: '1.2.3' } })
  assert.equal(extra.statusCode, 403, extra.body)
  assert.equal((extra.json()).error, 'invalid_args')

  const rows = auditRows(db)
  assert.equal(rows.length, 2)
  assert.ok(rows.every((r) => r.kind === 'host_op_denied'))
})

// ④ No token -> 401, and the refusal is itself audited as a denied op.
test('host-ops: missing token -> 401 + denied audit', async () => {
  const { app, db } = boot()
  const res = await post(app, { op: 'doctor', args: {} }, {})
  assert.equal(res.statusCode, 401)

  const rows = auditRows(db)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.kind, 'host_op_denied')
  const detail = JSON.parse(rows[0]?.detail ?? '{}')
  assert.equal(detail.result, 'denied')
  assert.equal(detail.reason, 'missing_token')
})

// ⑤ Wrong brain token -> 401 + denied audit.
test('host-ops: wrong token -> 401 + denied audit', async () => {
  const { app, db } = boot()
  const res = await post(app, { op: 'doctor', args: {} }, { 'x-brain-token': 'nope' })
  assert.equal(res.statusCode, 401)

  const rows = auditRows(db)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.kind, 'host_op_denied')
  const detail = JSON.parse(rows[0]?.detail ?? '{}')
  assert.equal(detail.result, 'denied')
  assert.equal(detail.reason, 'invalid_token')
})

// ⑥ Every audit row carries the complete set of fields (caller identity, timestamp, kind, and a
// detail JSON with op / args / result / reason).
test('host-ops: audit rows record caller, op, args, result and reason', async () => {
  const { app, db } = boot()
  await post(app, { op: 'upgrade-dsh', args: { version: '9.9.9' } })
  await post(app, { op: 'explode', args: { tag: '1.2.3' } })

  const rows = auditRows(db)
  assert.equal(rows.length, 2)

  for (const row of rows) {
    assert.equal(row.actor, 'brain')
    assert.ok(typeof row.at === 'number' && row.at > 0)
    assert.ok(row.kind.length > 0)
    const detail = JSON.parse(row.detail) as Record<string, unknown>
    assert.deepEqual(Object.keys(detail).sort(), ['args', 'op', 'reason', 'result'])
    assert.ok(['allowed', 'denied', 'dry-run'].includes(detail.result as string))
  }
})

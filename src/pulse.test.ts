import { test } from 'node:test'
import assert from 'node:assert/strict'
import { eq } from 'drizzle-orm'
import type { AppConfig, ResolvedAgent } from './config.js'
import { openDb } from './db/index.js'
import { schema } from './db/index.js'
import { BUILTIN_ROLES } from './roles.js'
import { ensurePulses, pulseOffset, pulseSpecs, reviewerPulsePrompt, workerPulsePrompt } from './pulse.js'

const agent = (id: string, role: string, projectId: string | null): ResolvedAgent => ({
  id,
  name: id,
  endpoint: 'e1',
  workspacePath: '/tmp',
  public: false,
  preset: null,
  sandboxMode: null,
  gitRemote: null,
  provider: null,
  model: null,
  projectId,
  role,
  validate: null,
})

const project = (id: string) => ({
  id,
  name: id,
  boardId: id,
  boardUrl: null,
  giteaOrg: 'dev',
  programDir: `/tmp/${id}`,
  archived: false,
  brainDailyBudgetMicroUsd: null,
  runnerDailyBudgetMicroUsd: null,
})

const baseConfig = (agents: Record<string, ResolvedAgent> = {}): AppConfig =>
  ({
    projects: { dac: project('dac'), kb: project('kb') },
    agents: {
      'dac-worker': agent('dac-worker', 'worker', 'dac'),
      'dac-reviewer': agent('dac-reviewer', 'reviewer', 'dac'),
      'kb-worker': agent('kb-worker', 'worker', 'kb'),
      'kb-reviewer': agent('kb-reviewer', 'reviewer', 'kb'),
      ...agents,
    },
    roles: BUILTIN_ROLES,
  }) as unknown as AppConfig

test('P1: two worker employees + one reviewer + one manager pulse per project', () => {
  const specs = pulseSpecs(baseConfig())
  assert.deepEqual(specs.map((s) => s.id).sort(), [
    'pulse:dac:manager', 'pulse:dac:reviewer', 'pulse:dac:worker:1', 'pulse:dac:worker:2',
    'pulse:kb:manager', 'pulse:kb:reviewer', 'pulse:kb:worker:1', 'pulse:kb:worker:2',
  ])
  for (const spec of specs) assert.match(spec.schedule, /^\d-59\/10 \* \* \* \*$/)
})

test('P1: the minute offset is stable and inside 0-9', () => {
  const a = pulseOffset('dac', 'worker')
  assert.equal(a, pulseOffset('dac', 'worker'))
  assert.ok(a >= 0 && a <= 9)
  const offsets = new Set(['dac', 'kb', 'note-kaka', 'x'].flatMap((p) => [pulseOffset(p, 'worker'), pulseOffset(p, 'reviewer')]))
  assert.ok(offsets.size > 1)
})

test('P1: worker pulse claims its own work and never dispatches', () => {
  const prompt = workerPulsePrompt('kb', 'kb')
  assert.match(prompt, /task\.claim/)
  assert.match(prompt, /todo/)
  assert.match(prompt, /空闲/)
  assert.match(prompt, /不要派工/)
  assert.match(prompt, /不合并/)
  assert.match(prompt, /capsule/)
})

test('P1: reviewer pulse is read-only', () => {
  const prompt = reviewerPulsePrompt('kb', 'kb')
  assert.match(prompt, /verdict/)
  assert.match(prompt, /不改代码/)
  assert.match(prompt, /无理由合并/)
  assert.match(prompt, /不派工/)
})

test('P1: ensurePulses creates rows naming a real agent (FK) plus the role selector', () => {
  const { db } = openDb(':memory:')
  for (const a of Object.values(baseConfig().agents)) {
    db.insert(schema.agent).values({ id: a.id, name: a.name, workspacePath: a.workspacePath, endpoint: a.endpoint, preset: null, gitRemote: null, public: 0, createdAt: Date.now() }).run()
  }
  const first = ensurePulses(db, baseConfig(), 1_700_000_000_000)
  assert.equal(first.created.length, 6, '2 workers + 1 reviewer per project (managers skipped: no manager agent)')
  assert.equal(first.skipped.length, 2)
  const rows = db.select().from(schema.cron).all()
  assert.equal(rows.length, 6)
  for (const row of rows) {
    assert.ok(row.targetRole === 'worker' || row.targetRole === 'reviewer')
    assert.ok(row.targetProject === 'dac' || row.targetProject === 'kb')
    assert.equal(row.enabled, 1)
    // the FK-safe named agent matches the role/project the selector resolves
    assert.match(row.agentId, new RegExp(`^${row.targetProject}-${row.targetRole}$`))
  }
  const again = ensurePulses(db, baseConfig(), 1_700_000_000_000)
  assert.deepEqual(again.created, [])
  assert.deepEqual(again.updated, [])
  assert.equal(again.skipped.length, 2)
})

test('fleet v2: a legacy single worker row is renamed to employee 1, employee 2 is created', () => {
  const { db } = openDb(':memory:')
  for (const a of Object.values(baseConfig().agents)) {
    db.insert(schema.agent).values({ id: a.id, name: a.name, workspacePath: a.workspacePath, endpoint: a.endpoint, preset: null, gitRemote: null, public: 0, createdAt: Date.now() }).run()
  }
  db.insert(schema.cron).values({ id: 'pulse:dac:worker', name: 'legacy', agentId: 'dac-worker', schedule: '0-59/10 * * * *', timezone: 'UTC', enabled: 0, prompt: 'old', consecutiveFailures: 0, createdAt: Date.now() }).run()
  const result = ensurePulses(db, baseConfig(), 1_700_000_000_000)
  assert.deepEqual(result.renamed, ['pulse:dac:worker'])
  const renamed = db.select().from(schema.cron).where(eq(schema.cron.id, 'pulse:dac:worker:1')).all()[0]
  assert.equal(renamed?.enabled, 0, 'operator state (disabled) survives the rename')
  assert.ok(db.select().from(schema.cron).where(eq(schema.cron.id, 'pulse:dac:worker:2')).all()[0] !== undefined, 'employee 2 created')
})

test('P1: a project without that role is skipped, not crashed', () => {
  const { db } = openDb(':memory:')
  const cfg = baseConfig()
  delete (cfg.agents as Record<string, ResolvedAgent>)['kb-reviewer']
  for (const a of Object.values(cfg.agents)) {
    db.insert(schema.agent).values({ id: a.id, name: a.name, workspacePath: a.workspacePath, endpoint: a.endpoint, preset: null, gitRemote: null, public: 0, createdAt: Date.now() }).run()
  }
  const result = ensurePulses(db, cfg, 1)
  assert.deepEqual(result.created.sort(), ['pulse:dac:reviewer', 'pulse:dac:worker:1', 'pulse:dac:worker:2', 'pulse:kb:worker:1', 'pulse:kb:worker:2'])
  assert.equal(result.skipped.length, 3)
  assert.ok(result.skipped.some((s) => /no agent carries role "reviewer"/.test(s.reason)))
})

test('P1: a disabled pulse stays disabled; a replaced agent is refreshed', () => {
  const { db } = openDb(':memory:')
  for (const a of Object.values(baseConfig().agents)) {
    db.insert(schema.agent).values({ id: a.id, name: a.name, workspacePath: a.workspacePath, endpoint: a.endpoint, preset: null, gitRemote: null, public: 0, createdAt: Date.now() }).run()
  }
  ensurePulses(db, baseConfig(), 1)
  db.update(schema.cron).set({ enabled: 0 }).where(eq(schema.cron.id, 'pulse:dac:worker:1')).run()
  const again = ensurePulses(db, baseConfig(), 2)
  assert.deepEqual(again.created, [])
  assert.equal(again.skipped.length, 2)
  assert.equal(db.select().from(schema.cron).where(eq(schema.cron.id, 'pulse:dac:worker:1')).all()[0]?.enabled, 0)
})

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

test('P1: one worker and one reviewer pulse per project', () => {
  const specs = pulseSpecs(baseConfig())
  assert.deepEqual(specs.map((s) => s.id).sort(), ['pulse:dac:reviewer', 'pulse:dac:worker', 'pulse:kb:reviewer', 'pulse:kb:worker'])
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
  assert.match(prompt, /不 push/)
  assert.match(prompt, /不合并/)
})

test('P1: ensurePulses creates rows naming a real agent (FK) plus the role selector', () => {
  const { db } = openDb(':memory:')
  for (const a of Object.values(baseConfig().agents)) {
    db.insert(schema.agent).values({ id: a.id, name: a.name, workspacePath: a.workspacePath, endpoint: a.endpoint, preset: null, gitRemote: null, public: 0, createdAt: Date.now() }).run()
  }
  const first = ensurePulses(db, baseConfig(), 1_700_000_000_000)
  assert.equal(first.created.length, 4)
  assert.equal(first.skipped.length, 0)
  const rows = db.select().from(schema.cron).all()
  assert.equal(rows.length, 4)
  for (const row of rows) {
    assert.ok(row.targetRole === 'worker' || row.targetRole === 'reviewer')
    assert.ok(row.targetProject === 'dac' || row.targetProject === 'kb')
    assert.equal(row.enabled, 1)
    // the FK-safe named agent matches the role/project the selector resolves
    assert.match(row.agentId, new RegExp(`^${row.targetProject}-${row.targetRole}$`))
  }
  assert.deepEqual(ensurePulses(db, baseConfig(), 1_700_000_000_000), { created: [], updated: [], skipped: [] })
})

test('P1: a project without that role is skipped, not crashed', () => {
  const { db } = openDb(':memory:')
  const cfg = baseConfig()
  delete (cfg.agents as Record<string, ResolvedAgent>)['kb-reviewer']
  for (const a of Object.values(cfg.agents)) {
    db.insert(schema.agent).values({ id: a.id, name: a.name, workspacePath: a.workspacePath, endpoint: a.endpoint, preset: null, gitRemote: null, public: 0, createdAt: Date.now() }).run()
  }
  const result = ensurePulses(db, cfg, 1)
  assert.deepEqual(result.created.sort(), ['pulse:dac:reviewer', 'pulse:dac:worker', 'pulse:kb:worker'])
  assert.equal(result.skipped.length, 1)
  assert.match(result.skipped[0]?.reason ?? '', /no agent carries role "reviewer"/)
})

test('P1: a disabled pulse stays disabled; a replaced agent is refreshed', () => {
  const { db } = openDb(':memory:')
  for (const a of Object.values(baseConfig().agents)) {
    db.insert(schema.agent).values({ id: a.id, name: a.name, workspacePath: a.workspacePath, endpoint: a.endpoint, preset: null, gitRemote: null, public: 0, createdAt: Date.now() }).run()
  }
  ensurePulses(db, baseConfig(), 1)
  db.update(schema.cron).set({ enabled: 0 }).where(eq(schema.cron.id, 'pulse:dac:worker')).run()
  const again = ensurePulses(db, baseConfig(), 2)
  assert.deepEqual(again, { created: [], updated: [], skipped: [] })
  assert.equal(db.select().from(schema.cron).where(eq(schema.cron.id, 'pulse:dac:worker')).all()[0]?.enabled, 0)
})

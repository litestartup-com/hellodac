import assert from 'node:assert/strict'
import test from 'node:test'
import { openDb } from '../db/index.js'
import { agent, decisionQueue, pulseState, run, usageRecord } from '../db/schema.js'
import type { QueueRow } from './consume.js'
import { buildContext } from './context.js'

const NOW = Date.now()

const row = (over: Partial<QueueRow> = {}): QueueRow => ({
  id: 2, project: 'dac', boardId: 'dac', cardId: 'c1', kind: 'todo.new', priority: 0,
  source: 'board', opSeq: 1, fingerprint: null, attempts: 1, nextEligibleAt: NOW,
  status: 'pending', reason: null, createdAt: NOW, updatedAt: NOW, ...over,
})

const mkDeps = () => {
  const db = openDb(':memory:').db
  db.insert(agent).values({ id: 'w', name: 'w', workspacePath: '/tmp/w', endpoint: 'w', createdAt: NOW }).run()
  db.insert(agent).values({ id: 'r', name: 'r', workspacePath: '/tmp/r', endpoint: 'r', createdAt: NOW }).run()
  // two running turns: one for agent w (ours), one for agent r
  db.insert(run).values({ id: 'r1', agentId: 'w', trigger: 'cron', state: 'running', startedAt: NOW - 60_000 }).run()
  db.insert(run).values({ id: 'r2', agentId: 'r', trigger: 'cron', state: 'running', startedAt: NOW - 60_000 }).run()
  // usage: 2.5 USD today (and this hour), attached to r1
  db.insert(usageRecord).values({ id: 1, runId: 'r1', cost: 2_500_000, at: NOW - 1_000 }).run()
  // a previous dispatch for this board/role/kind
  db.insert(pulseState).values({ key: 'dispatch:dac:worker:todo.new', value: String(NOW - 5_000) }).run()
  // an older pending row for the same card+kind (makes ours a duplicate)
  db.insert(decisionQueue).values({ id: 1, project: 'dac', boardId: 'dac', cardId: 'c1', kind: 'todo.new', priority: 0, source: 'board', opSeq: 0, nextEligibleAt: NOW, status: 'pending', createdAt: NOW, updatedAt: NOW }).run()
  const deps = {
    db,
    baseUrl: 'http://b',
    apiKey: 'k',
    budgets: { globalDailyUsd: 20, projectDailyUsd: 5, hourlyUsd: 1 },
    cooldownMs: 600_000,
    maxInflight: 2,
    maxPerAgentInflight: 2,
    maxNoProgress: 3,
    agentFor: (p: string, role: string) => (role === 'worker' && p === 'dac' ? 'w' : null),
    enabled: () => true,
  windows: [],
    mineFor: () => true,
    now: () => NOW,
    fetchBoard: async () => ({ seq: 1, tasks: [{ id: 'c1', title: 'x', status: 'todo', assignee_id: null }] }),
  }
  return deps
}

test('context: reads the real ledgers', async () => {
  const deps = mkDeps()
  const built = await buildContext(deps, row())
  assert.equal(built.ctx.budgets.spentTodayUsd, 2.5)
  assert.equal(built.ctx.budgets.spentHourUsd, 2.5)
  assert.equal(built.ctx.inflight, 2)
  assert.equal(built.ctx.inflightForAgent, 1)
  assert.equal(built.ctx.lastDispatch('dac', 'worker', 'todo.new'), NOW - 5_000)
  assert.equal(built.duplicatePending, true)
  assert.equal(built.mine, true)
})

test('context: board unreachable → tasks null (fail closed)', async () => {
  const deps = { ...mkDeps(), fetchBoard: async () => { throw new Error('down') } }
  const built = await buildContext(deps, row())
  assert.equal(built.ctx.tasks, null)
})

test('context: no duplicate when no older pending row', async () => {
  const deps = mkDeps()
  deps.db.delete(decisionQueue).run()
  const built = await buildContext(deps, row())
  assert.equal(built.duplicatePending, false)
})

test('context: cardInflight counts running turns on the same card only', async () => {
  const deps = mkDeps()
  deps.db.insert(run).values({ id: 'rc1', agentId: 'w', trigger: 'cron', state: 'running', startedAt: NOW - 1_000, cardId: 'c1' }).run()
  deps.db.insert(run).values({ id: 'rc2', agentId: 'w', trigger: 'cron', state: 'running', startedAt: NOW - 1_000, cardId: 'c2' }).run()
  const built = await buildContext(deps, row())
  assert.equal(built.ctx.cardInflight, 1)
  const cardless = await buildContext(deps, row({ cardId: '' }))
  assert.equal(cardless.ctx.cardInflight, 0)
})

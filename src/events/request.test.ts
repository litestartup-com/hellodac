import assert from 'node:assert/strict'
import test from 'node:test'
import { openDb } from '../db/index.js'
import { agent, cron, decisionQueue } from '../db/schema.js'
import type { AdmissionContext } from './admission.js'
import type { QueueRow } from './consume.js'
import { cronIdFor, requestAiTurn } from './request.js'

const row = (over: Partial<QueueRow> = {}): QueueRow => ({
  id: 1, project: 'dac', boardId: 'dac', cardId: 'c1', kind: 'todo.new', priority: 0,
  source: 'board', opSeq: 1, fingerprint: null, attempts: 0, nextEligibleAt: 0,
  status: 'pending', reason: null, createdAt: 0, updatedAt: 0, ...over,
})

const ctx = (over: Partial<AdmissionContext> = {}): AdmissionContext => ({
  now: 1_000_000,
  tasks: [{ id: 'c1', title: 'x', status: 'todo', assignee_id: null }],
  enabled: () => true,
  windows: [],
  lastDispatch: () => 0,
  cooldownMs: 600_000,
  budgets: { globalDailyUsd: 20, projectDailyUsd: 5, hourlyUsd: 1, spentTodayUsd: 0, spentHourUsd: 0 },
  inflight: 0, maxInflight: 2, maxPerAgentInflight: 2, inflightForAgent: 0,
  attempts: 0, maxNoProgress: 3,
  ...over,
})

const mkDeps = (over: Partial<Parameters<typeof requestAiTurn>[0]> & { scheduler?: unknown } = {}) => {
  const prompts: Array<{ cronId: string; cardId?: string }> = []
  const db = openDb(':memory:').db
  db.insert(decisionQueue).values(row()).run()
  const deps = {
    db,
    scheduler: {
      attempt: async (cronId: string, _force: boolean, opts: { cardId?: string }) => {
        prompts.push({ cronId, ...(opts.cardId !== undefined ? { cardId: opts.cardId } : {}) })
        return { ran: true, skipped: null, runId: 'r1', state: 'done', message: null }
      },
    },
    buildContext: async () => ({ ctx: ctx(), duplicatePending: false, mine: true }),
    log: () => {},
    ...over,
  }
  return { deps, prompts }
}

test('requestAiTurn: admits, points the card, dispatches to an employee pulse cron', async () => {
  const { deps, prompts } = mkDeps()
  const out = await requestAiTurn(deps, row())
  assert.equal(out.ok, true)
  assert.equal(out.runId, 'r1')
  assert.equal(prompts[0]!.cronId, 'pulse:dac:worker:1', 'fleet v2: the worker dispatches to an employee row')
  assert.equal(prompts[0]!.cardId, 'c1')
})

test('requestAiTurn: double gate refuses budget breaches', async () => {
  let calls = 0
  const { deps, prompts } = mkDeps({
    buildContext: async () => {
      calls += 1
      return { ctx: ctx({ budgets: { ...ctx().budgets, spentTodayUsd: 21 } }), duplicatePending: false, mine: true }
    },
  })
  const out = await requestAiTurn(deps, row())
  assert.equal(out.ok, false)
  assert.match(out.reason, /budget: global-daily/)
  assert.equal(prompts.length, 0)
  assert.equal(calls, 1, 'the first gate already refused; the double gate never ran')
})

test('cronIdFor: pulse ids per board and role', () => {
  assert.equal(cronIdFor('dac', 'worker'), 'pulse:dac:worker')
  assert.equal(cronIdFor('kb', 'reviewer'), 'pulse:kb:reviewer')
  assert.equal(cronIdFor('ls', 'manager'), 'pulse:ls:manager')
})


test('requestAiTurn: mirrors the outcome onto the switch row for the schedules page', async () => {
  const db = openDb(':memory:').db
  db.insert(agent).values({ id: 'kanban-dev-1', name: 'kanban-dev-1', workspacePath: '/tmp/w', endpoint: 'w', createdAt: 0 }).run()
  db.insert(cron).values({ id: 'pulse:dac:worker:1', name: 'pulse worker 1 · dac', agentId: 'kanban-dev-1', schedule: '*/10 * * * *', timezone: 'UTC', enabled: 1, prompt: 'p', consecutiveFailures: 0, createdAt: 0 }).run()
  db.insert(decisionQueue).values(row()).run()
  const deps = {
    db,
    scheduler: { attempt: async () => ({ ran: true, skipped: null, runId: 'r1', state: 'done', message: null }) },
    buildContext: async () => ({ ctx: ctx(), duplicatePending: false, mine: true }),
    now: () => 1_000_000,
  }
  await requestAiTurn(deps, row())
  const c = db.select().from(cron).all()[0]
  assert.equal(c?.lastState, 'done')
  assert.equal(c?.lastRunAt, 1_000_000)
})

test('requestAiTurn: all employees busy → patient defer, the dispatch never runs', async () => {
  const db = openDb(':memory:').db
  const { run } = await import('../db/schema.js')
  db.insert(agent).values({ id: 'kanban-dev-1', name: 'kanban-dev-1', workspacePath: '/tmp/w', endpoint: 'w', createdAt: 0 }).run()
  db.insert(decisionQueue).values(row()).run()
  for (const cronId of ['pulse:dac:worker:1', 'pulse:dac:worker:2']) {
    db.insert(cron).values({ id: cronId, name: cronId, agentId: 'kanban-dev-1', schedule: '*/10 * * * *', timezone: 'UTC', enabled: 1, prompt: 'p', consecutiveFailures: 0, createdAt: 0 }).run()
    db.insert(run).values({ id: `r-${cronId}`, agentId: 'kanban-dev-1', cronId, trigger: 'cron', state: 'running', startedAt: 1 }).run()
  }
  let attempts = 0
  const deps = {
    db,
    scheduler: { attempt: async () => { attempts += 1; return { ran: true, skipped: null, runId: 'r1', state: 'done', message: null } } },
    buildContext: async () => ({ ctx: ctx(), duplicatePending: false, mine: true }),
    now: () => 1_000_000,
  }
  const out = await requestAiTurn(deps, row())
  assert.equal(out.ok, false)
  assert.match(out.reason, /busy/)
  assert.equal(out.deferMs, 30_000)
  assert.equal(out.patient, true)
  assert.equal(attempts, 0, 'no employee slot → the scheduler is never called')
})
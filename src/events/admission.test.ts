import assert from 'node:assert/strict'
import test from 'node:test'
import { admit, roleForKind } from './admission.js'
import type { Verdict } from './admission.js'
import type { AdmissionContext } from './admission.js'
import type { KanbanTask } from '../board/kanban.js'

const task = (over: Partial<KanbanTask>): KanbanTask => ({ id: 'c1', title: 'x', status: 'todo', ...over })

const ctx = (over: Partial<AdmissionContext> = {}): AdmissionContext => ({
  now: 1_000_000,
  tasks: [task({ status: 'todo', assignee_id: null })],
  enabled: () => true,
  windows: [],
  lastDispatch: () => 0,
  cooldownMs: 600_000,
  budgets: { globalDailyUsd: 20, projectDailyUsd: 5, hourlyUsd: 1, spentTodayUsd: 0, spentHourUsd: 0 },
  inflight: 0,
  maxInflight: 2,
  maxPerAgentInflight: 2,
  inflightForAgent: 0,
  attempts: 0,
  maxNoProgress: 3,
  ...over,
})

const reasonOf = (v: Verdict): string | null => (v.ok ? null : v.reason)

const row = (over: Partial<{ kind: string; fingerprint: string | null; attempts: number }> = {}) => ({
  project: 'dac', boardId: 'dac', cardId: 'c1', kind: over.kind ?? 'todo.new',
  fingerprint: over.fingerprint ?? null, attempts: over.attempts ?? 0,
})

test('admit: happy path passes', () => {
  assert.deepEqual(admit(row(), ctx(), { duplicatePending: false, mine: true }), { ok: true })
})

test('gates 1-3: disabled, duplicate, cooldown', () => {
  assert.equal(reasonOf(admit(row(), ctx({ enabled: () => false }), { duplicatePending: false, mine: true })), 'disabled')
  assert.equal(reasonOf(admit(row(), ctx(), { duplicatePending: true, mine: true })), 'duplicate')
  const v = admit(row(), ctx({ lastDispatch: () => 700_000 }), { duplicatePending: false, mine: true })
  assert.equal(v.ok, false)
  if (!v.ok) { assert.equal(v.reason, 'cooldown'); assert.equal(v.deferMs, 300_000) }
})

test('gate 4: ownership by kind', () => {
  assert.equal(reasonOf(admit(row({ kind: 'todo.new' }), ctx({ tasks: [task({ status: 'doing', assignee_id: 'w' })] }), { duplicatePending: false, mine: true })), 'not-mine: already taken')
  assert.equal(reasonOf(admit(row({ kind: 'sla:blocked' }), ctx(), { duplicatePending: false, mine: true })), 'latch: handled by the S4 code path, no AI')
  assert.equal(admit(row({ kind: 'blocked' }), ctx({ tasks: [task({ status: 'blocked' })] }), { duplicatePending: false, mine: true }).ok, true)
  assert.equal(reasonOf(admit(row({ kind: 'verdict' }), ctx({ tasks: [task({ status: 'testing', verdict: 'fail' })] }), { duplicatePending: false, mine: true })), 'not-mine: verdict is content, rework arrives as doing.return')
})

test('gate 4b: card mutex — a turn in flight on the same card queues the dispatch', () => {
  const v = admit(row(), ctx({ cardInflight: 1 }), { duplicatePending: false, mine: true })
  assert.equal(v.ok, false)
  if (!v.ok) {
    assert.equal(v.reason, 'card-busy')
    assert.equal(v.patient, true)
    assert.equal(v.deferMs, 30_000)
  }
  // no turn in flight → passes; card-less rows (patrol/instruct) are never blocked by the mutex
  assert.equal(admit(row(), ctx({ cardInflight: 0 }), { duplicatePending: false, mine: true }).ok, true)
  const cardless = { project: 'dac', boardId: 'dac', cardId: '', kind: 'instruct', fingerprint: null, attempts: 0 }
  assert.equal(admit(cardless, ctx({ cardInflight: 1, tasks: [] }), { duplicatePending: false, mine: true }).ok, true)
})

test('gate 5: same fingerprint with attempts → no-progress at the cap', () => {
  const fp = 'todo|||2026-01-01T00:00:00Z'
  const c = ctx({ tasks: [task({ status: 'todo', assignee_id: null, updated: '2026-01-01T00:00:00Z' })] })
  // attempts 1: allowed to retry
  assert.equal(admit(row({ fingerprint: fp, attempts: 1 }), c, { duplicatePending: false, mine: true }).ok, true)
  // attempts 3 (cap): latched
  const v = admit(row({ fingerprint: fp, attempts: 3 }), c, { duplicatePending: false, mine: true })
  assert.equal(v.ok, false)
  if (!v.ok) assert.equal(v.reason, 'no-progress(3)')
})

test('gate 6: budget, no exemption', () => {
  assert.equal(reasonOf(admit(row(), ctx({ budgets: { ...ctx().budgets, spentTodayUsd: 20 } }), { duplicatePending: false, mine: true })), 'budget: global-daily')
  assert.equal(reasonOf(admit(row(), ctx({ budgets: { ...ctx().budgets, spentTodayUsd: 5 } }), { duplicatePending: false, mine: true })), 'budget: project-daily')
  assert.equal(reasonOf(admit(row(), ctx({ budgets: { ...ctx().budgets, spentHourUsd: 1 } }), { duplicatePending: false, mine: true })), 'budget: hourly')
})

test('gate 7: board unreachable → fail closed with a bounded defer', () => {
  const v = admit(row(), ctx({ tasks: null }), { duplicatePending: false, mine: true })
  assert.equal(v.ok, false)
  if (!v.ok) { assert.equal(v.reason, 'truth-unavailable'); assert.equal(v.deferMs, 120_000) }
})

test('gate 8: concurrency', () => {
  assert.equal(reasonOf(admit(row(), ctx({ inflight: 2 }), { duplicatePending: false, mine: true })), 'concurrency: global')
  assert.equal(reasonOf(admit(row(), ctx({ inflightForAgent: 2 }), { duplicatePending: false, mine: true })), 'concurrency: agent')
})

test('roleForKind: routing', () => {
  assert.equal(roleForKind('todo.new'), 'worker')
  assert.equal(roleForKind('doing.return'), 'worker')
  assert.equal(roleForKind('sla:todo-unclaimed'), 'worker')
  assert.equal(roleForKind('testing.new'), 'reviewer')
  assert.equal(roleForKind('sla:testing-no-verdict'), 'reviewer')
  assert.equal(roleForKind('blocked'), 'manager')
})


test('gate 1b: outside the dispatch window → skip:window (nothing dispatched)', () => {
  // windows are UTC: the stored night band is 10:00–01:00; 09:00Z is the closed daytime band
  const v = admit(row(), ctx({ now: Date.UTC(2026, 10, 23, 9, 0), windows: [{ from: '10:00', to: '01:00' }] }), { duplicatePending: false, mine: true })
  assert.equal(v.ok, false)
  if (!v.ok) assert.equal(v.reason, 'window')
  // 12:00Z is inside the stored band
  const v2 = admit(row(), ctx({ now: Date.UTC(2026, 10, 23, 12, 0), windows: [{ from: '10:00', to: '01:00' }] }), { duplicatePending: false, mine: true })
  assert.equal(v2.ok, true)
})
import assert from 'node:assert/strict'
import test from 'node:test'
import { openDb } from '../db/index.js'
import { deadline, decisionQueue } from '../db/schema.js'
import type { KanbanTask } from '../board/kanban.js'
import { conditionOf, fireDue, refreshDeadlines } from './deadlines.js'

const task = (over: Partial<KanbanTask>): KanbanTask => ({ id: 'c1', title: 'x', status: 'todo', ...over })

const boardOf = (tasks: KanbanTask[]) => ({ seq: 1, tasks })
const mkDeps = (db: ReturnType<typeof openDb>['db'], tasks: KanbanTask[]) => ({
  db,
  baseUrl: 'http://b',
  apiKey: 'k',
  boards: { dac: 'dac' },
  now: () => 1_000_000,
  fetchBoard: async () => boardOf(tasks),
})

test('conditionOf: mapping', () => {
  assert.equal(conditionOf(task({ status: 'todo', assignee_id: null })), 'todo-unclaimed')
  assert.equal(conditionOf(task({ status: 'todo', assignee_id: 'w' })), null)
  assert.equal(conditionOf(task({ status: 'testing', verdict: '' })), 'testing-no-verdict')
  assert.equal(conditionOf(task({ status: 'testing', verdict: 'pass' })), null)
  assert.equal(conditionOf(task({ status: 'doing', assignee_id: 'w', updated: '2026-01-01T00:00:00Z' })), 'doing-stale')
  assert.equal(conditionOf(task({ id: 'fleet-status-dac', status: 'doing', assignee_id: 'w' })), null)
})

test('refresh: seeds a window, re-arms on change, clears when the condition is gone', async () => {
  const db = openDb(':memory:').db
  let tasks = [task({ status: 'todo', assignee_id: null })]
  const deps = mkDeps(db, tasks)
  const first = await refreshDeadlines(deps, 'dac', 'dac')
  assert.equal(first.seeded, 1)
  const row = db.select().from(deadline).all()[0]
  assert.equal(row?.level, 1)
  assert.equal(row?.dueAt, 1_000_000 + 5 * 60_000)

  // same state again → re-armed, still one row
  await refreshDeadlines(deps, 'dac', 'dac')
  assert.equal(db.select().from(deadline).all().length, 1)

  // claimed → condition cleared
  tasks = [task({ status: 'todo', assignee_id: 'w' })]
  const third = await refreshDeadlines(mkDeps(db, tasks), 'dac', 'dac')
  assert.equal(third.cleared, 1)
  assert.equal(db.select().from(deadline).all().length, 0)
})

test('fire: unchanged at due → one SLA row + level up; level 3 → sla:blocked and stop', async () => {
  const db = openDb(':memory:').db
  const t = task({ status: 'todo', assignee_id: null })
  const base = mkDeps(db, [t])
  await refreshDeadlines(base, 'dac', 'dac')

  // jump the clock: fire level 1
  const fire1 = await fireDue({ ...base, now: () => 1_000_000 + 6 * 60_000 })
  assert.equal(fire1.fired, 1)
  let rows = db.select().from(decisionQueue).all()
  assert.equal(rows[0]?.kind, 'sla:todo-unclaimed')
  assert.equal(db.select().from(deadline).all()[0]?.level, 2)

  // level 2 (re-armed to +1h)
  const fire2 = await fireDue({ ...base, now: () => 1_000_000 + 66 * 60_000 })
  assert.equal(fire2.fired, 1)
  assert.equal(db.select().from(deadline).all()[0]?.level, 3)

  // level 3 → sla:blocked, deadline removed
  const fire3 = await fireDue({ ...base, now: () => 1_000_000 + 246 * 60_000 })
  assert.equal(fire3.blocked, 1)
  assert.equal(db.select().from(deadline).all().length, 0)
  rows = db.select().from(decisionQueue).all()
  assert.ok(rows.some((r) => r.kind === 'sla:blocked'))
})

test('fire: a changed card clears the row without emitting anything', async () => {
  const db = openDb(':memory:').db
  const deps = mkDeps(db, [task({ status: 'todo', assignee_id: null })])
  await refreshDeadlines(deps, 'dac', 'dac')
  // card was claimed after registration (fingerprint differs)
  const changed = mkDeps(db, [task({ status: 'doing', assignee_id: 'w', updated: '2026-01-01T00:00:00Z' })])
  const res = await fireDue({ ...changed, now: () => 1_000_000 + 6 * 60_000 })
  assert.equal(res.cleared, 1)
  assert.equal(db.select().from(decisionQueue).all().length, 0)
})


test('fire: window closed → no emit, level kept, re-armed +15m (the card waits for the window)', async () => {
  const db = openDb(':memory:').db
  const t = task({ status: 'todo', assignee_id: null })
  await refreshDeadlines(mkDeps(db, [t]), 'dac', 'dac')
  const due = await fireDue({ ...mkDeps(db, [t]), now: () => 1_000_000 + 6 * 60_000, windowOpen: () => false })
  assert.equal(due.fired, 0)
  const row = db.select().from(deadline).all()[0]
  assert.equal(row?.level, 1)
  assert.equal(row?.dueAt, 1_000_000 + 6 * 60_000 + 15 * 60_000)
  assert.equal(db.select().from(decisionQueue).all().length, 0)
})
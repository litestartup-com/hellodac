import assert from 'node:assert/strict'
import test from 'node:test'
import { openDb } from '../db/index.js'
import { decisionQueue } from '../db/schema.js'
import { runConsumer } from './consume.js'

const seed = (db: ReturnType<typeof openDb>['db'], rows: Array<{ kind?: string; priority?: number; nextEligibleAt?: number; attempts?: number; opSeq?: number }>) => {
  for (const [i, r] of rows.entries()) {
    db.insert(decisionQueue).values({
      project: 'p', boardId: 'b', cardId: `c${i}`, kind: r.kind ?? 'todo.new',
      priority: r.priority ?? 0, source: 'board', opSeq: i + 1,
      nextEligibleAt: r.nextEligibleAt ?? 0, attempts: r.attempts ?? 0,
      createdAt: 0, updatedAt: 0,
    }).run()
  }
}

test('consumer: orders by priority then eligibility', async () => {
  const db = openDb(':memory:').db
  seed(db, [
    { kind: 'sla:x', priority: 1, nextEligibleAt: 0 },
    { kind: 'todo.new', priority: 0, nextEligibleAt: 10 },
    { kind: 'todo.new', priority: 0, nextEligibleAt: 0 },
  ])
  const seen: string[] = []
  const r = await runConsumer({
    db, now: () => 100, maxRows: 10,
    admit: async (row) => { seen.push(row.kind); return { ok: false, reason: 't' } },
  })
  assert.equal(r.processed, 3)
  assert.deepEqual(seen, ['todo.new', 'todo.new', 'sla:x'])
})

test('consumer: defer moves nextEligibleAt and drops after max attempts', async () => {
  const db = openDb(':memory:').db
  seed(db, [{ nextEligibleAt: 0 }])
  const r1 = await runConsumer({ db, now: () => 0, admit: async () => ({ ok: false, reason: 'cooldown', deferMs: 5000 }) })
  assert.equal(r1.deferred, 1)
  const row = db.select().from(decisionQueue).all()[0]
  assert.equal(row?.nextEligibleAt, 5000)
  assert.equal(row?.attempts, 1)
  assert.equal(row?.status, 'pending')

  // second + third defer hit the cap → dropped
  await runConsumer({ db, now: () => 5000, admit: async () => ({ ok: false, reason: 'cooldown', deferMs: 5000 }) })
  await runConsumer({ db, now: () => 10000, admit: async () => ({ ok: false, reason: 'cooldown', deferMs: 5000 }) })
  const after = db.select().from(decisionQueue).all()[0]
  assert.equal(after?.status, 'dropped')
  assert.equal(after?.attempts, 3)
})

test('consumer: skip consumes with reason; admit consumes with admitted', async () => {
  const db = openDb(':memory:').db
  seed(db, [{ kind: 'todo.new' }, { kind: 'todo.new', opSeq: 2 }])
  let n = 0
  const r = await runConsumer({
    db, now: () => 0, maxRows: 10,
    admit: async () => { n += 1; return n === 1 ? { ok: true, reason: '' } : { ok: false, reason: 'budget' } },
  })
  assert.equal(r.admitted, 1)
  assert.equal(r.skipped, 1)
  const rows = db.select().from(decisionQueue).all()
  assert.deepEqual(rows.map((x) => x.status).sort(), ['consumed', 'consumed'])
  assert.ok(rows.some((x) => x.reason === 'budget'))
})

test('consumer: not-yet-eligible rows are left alone', async () => {
  const db = openDb(':memory:').db
  seed(db, [{ nextEligibleAt: 9999 }])
  const r = await runConsumer({ db, now: () => 0 })
  assert.equal(r.processed, 0)
  assert.equal(db.select().from(decisionQueue).all()[0]?.status, 'pending')
})

test('consumer: atomic claim — a second consumer never dispatches the same row twice', async () => {
  const db = openDb(':memory:').db
  seed(db, [{ nextEligibleAt: 0 }])
  let calls = 0
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  const admit = async () => { calls += 1; await gate; return { ok: true, reason: '' } }
  const first = runConsumer({ db, now: () => 0, admit })
  await new Promise((resolve) => setTimeout(resolve, 10)) // let the first consumer claim + await admit
  const second = await runConsumer({ db, now: () => 0, admit })
  assert.equal(second.processed, 0, 'the row is leased by the first consumer (dispatching), not pending any more')
  release()
  const r1 = await first
  assert.equal(r1.admitted, 1)
  assert.equal(calls, 1)
  assert.equal(db.select().from(decisionQueue).all()[0]?.status, 'consumed')
})

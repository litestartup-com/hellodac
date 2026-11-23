import assert from 'node:assert/strict'
import test from 'node:test'
import { eq } from 'drizzle-orm'
import { openDb } from '../db/index.js'
import { decisionQueue, pulseState } from '../db/schema.js'
import { opToKind, runIntake } from './intake.js'

const mkDb = () => openDb(':memory:').db

const ops = (rows: Array<{ seq: number; op: string; ref_id?: string; payload?: Record<string, unknown> }>) =>
  ({ ops: rows, seq: rows.length })

test('intake: transition ops become queue rows, content ops do not', async () => {
  const db = mkDb()
  const results = await runIntake({
    db,
    baseUrl: 'http://b',
    apiKey: 'k',
    boards: { dac: 'dac' },
    fetchOps: async (_b, _k, _id, since) =>
      since === 0
        ? ops([
            { seq: 1, op: 'task.add', ref_id: 'c1' },
            { seq: 2, op: 'task.set_capsule', ref_id: 'c1', payload: { capsule: 'hi' } },
            { seq: 3, op: 'task.move', ref_id: 'c1', payload: { status: 'testing' } },
            { seq: 4, op: 'task.move', ref_id: 'c1', payload: { status: 'done' } },
          ])
        : { ops: [], seq: 4 },
  })
  assert.deepEqual(results[0], { project: 'dac', boardId: 'dac', pulled: 4, queued: 2, cursor: 4 })
  const rows = db.select().from(decisionQueue).all()
  assert.deepEqual(rows.map((r) => r.kind).sort(), ['testing.new', 'todo.new'])

  // second run from cursor 4 → nothing new, no duplicates
  const again = await runIntake({ db, baseUrl: 'http://b', apiKey: 'k', boards: { dac: 'dac' }, fetchOps: async () => ({ ops: [], seq: 4 }) })
  assert.equal(again[0]?.queued, 0)
  assert.equal(db.select().from(decisionQueue).all().length, 2)
})

test('intake: duplicate op seq is idempotent (unique index)', async () => {
  const db = mkDb()
  const fake = async (_b: string, _k: string, _id: string, _since: number) =>
    ops([
      { seq: 1, op: 'task.add', ref_id: 'c1' },
      { seq: 1, op: 'task.add', ref_id: 'c1' },
    ])
  const r = await runIntake({ db, baseUrl: 'http://b', apiKey: 'k', boards: { dac: 'dac' }, fetchOps: fake })
  assert.equal(r[0]?.queued, 2) // insert attempted twice, one row survives
  assert.equal(db.select().from(decisionQueue).all().length, 1)
})

test('intake: cursor is persisted in pulse_state', async () => {
  const db = mkDb()
  await runIntake({
    db, baseUrl: 'http://b', apiKey: 'k', boards: { dac: 'dac' },
    fetchOps: async () => ops([{ seq: 7, op: 'task.add', ref_id: 'c1' }]),
  })
  const row = db.select().from(pulseState).where(eq(pulseState.key, 'cursor:dac')).get()
  assert.equal(row?.value, '1')
})

test('opToKind: mapping', () => {
  assert.equal(opToKind('task.add', {}), 'todo.new')
  assert.equal(opToKind('task.claim', {}), 'claimed')
  assert.equal(opToKind('task.set_verdict', {}), 'verdict')
  assert.equal(opToKind('task.move', { status: 'testing' }), 'testing.new')
  assert.equal(opToKind('task.move', { status: 'doing' }), 'doing.return')
  assert.equal(opToKind('task.move', { status: 'blocked' }), 'blocked')
  assert.equal(opToKind('task.move', { status: 'done' }), null)
  assert.equal(opToKind('task.set_capsule', {}), null)
})


test('intake: telemetry cards never become queue rows (I10)', async () => {
  const db = mkDb()
  const r = await runIntake({
    db, baseUrl: 'http://b', apiKey: 'k', boards: { dac: 'dac' },
    fetchOps: async () => ops([
      { seq: 1, op: 'task.add', ref_id: 'fleet-status-dac' },
      { seq: 2, op: 'task.add', ref_id: 'backup-heartbeat' },
      { seq: 3, op: 'task.add', ref_id: 'real-card' },
    ]),
  })
  assert.equal(r[0]?.queued, 1)
  const rows = db.select().from(decisionQueue).all()
  assert.deepEqual(rows.map((x) => x.cardId), ['real-card'])
})
import assert from 'node:assert/strict'
import test from 'node:test'
import { latchBlocked } from './latch.js'

test('latch: moves the card to blocked with the human-gated capsule', async () => {
  let board = {
    seq: 10,
    tasks: [{ id: 'c1', status: 'doing', capsule: 'old note' }],
  }
  const ops: Array<{ op: string; ref: string; fields: Record<string, unknown>; base_seq: number }> = []
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url)
    if (u.endsWith('/ops')) {
      const body = JSON.parse(String(init?.body)) as { op: string; ref: string; fields: Record<string, unknown>; base_seq: number }
      ops.push(body)
      if (body.op === 'task.move') board = { seq: board.seq + 1, tasks: [{ id: 'c1', status: 'blocked', capsule: 'old note' }] }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    return new Response(JSON.stringify(board), { status: 200 })
  }) as typeof fetch

  const result = await latchBlocked(
    { baseUrl: 'http://b', apiKey: 'k', fetchImpl },
    { boardId: 'dac', cardId: 'c1', kind: 'sla:doing-stale', attempts: 3 },
  )
  assert.equal(result.moved, true)
  assert.equal(ops.length, 2)
  assert.equal(ops[0]?.op, 'task.set_capsule')
  assert.match(String(ops[0]?.fields.capsule), /human-gated:1/)
  assert.match(String(ops[0]?.fields.capsule), /old note/)
  assert.equal(ops[1]?.op, 'task.move')
  assert.deepEqual(ops[1]?.fields, { status: 'blocked', blocked_kind: 'env', reason: '自动拉闸：sla:doing-stale 经 3 级 SLA 催办无进展' })
  assert.equal(ops[1]?.base_seq, 10) // the capsule op advanced the board's seq, so the move re-reads
})

test('latch: already blocked or gone → no write', async () => {
  const ops: unknown[] = []
  const make = (tasks: Array<{ id: string; status: string }>) => ({
    baseUrl: 'http://b',
    apiKey: 'k',
    fetchImpl: (async (url: string | URL | Request) => {
      const u = String(url)
      if (u.endsWith('/ops')) { ops.push(1); return new Response('{}', { status: 200 }) }
      return new Response(JSON.stringify({ seq: 1, tasks }), { status: 200 })
    }) as typeof fetch,
  })
  assert.equal((await latchBlocked(make([{ id: 'c1', status: 'blocked' }]), { boardId: 'd', cardId: 'c1', kind: 'sla:x', attempts: 3 })).moved, false)
  assert.equal((await latchBlocked(make([]), { boardId: 'd', cardId: 'c1', kind: 'sla:x', attempts: 3 })).moved, false)
  assert.equal(ops.length, 0)
})

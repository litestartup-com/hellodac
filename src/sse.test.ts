import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SSE_HEADERS, SSE_PING, safeWrite, sseFrame } from './sse.js'

test('R11: a data frame is one JSON line plus a blank line', () => {
  const frame = sseFrame({ kind: 'hello', runId: 'r1' })
  assert.equal(frame, 'data: {"kind":"hello","runId":"r1"}\n\n')
})

test('R11: a named event prefixes an event line', () => {
  assert.equal(sseFrame({ ok: true }, 'done'), 'event: done\ndata: {"ok":true}\n\n')
})

test('R11: the stream headers turn proxy buffering off', () => {
  assert.equal(SSE_HEADERS['content-type'], 'text/event-stream; charset=utf-8')
  assert.equal(SSE_HEADERS['cache-control'], 'no-store')
  assert.equal(SSE_HEADERS['x-accel-buffering'], 'no')
})

test('R11: the heartbeat is a comment line, not a fake event', () => {
  assert.equal(SSE_PING, ': ping\n\n')
  assert.match(SSE_PING, /^:/)
})

test('R11: writing to a dead socket is reported, not thrown', () => {
  const written: string[] = []
  const alive = { destroyed: false, writableEnded: false, write: (chunk: string) => written.push(chunk) }
  assert.equal(safeWrite(alive, 'x'), true)
  assert.deepEqual(written, ['x'])
  const dead = { destroyed: true, writableEnded: false, write: () => {} }
  assert.equal(safeWrite(dead, 'y'), false)
  const ended = { destroyed: false, writableEnded: true, write: () => {} }
  assert.equal(safeWrite(ended, 'z'), false)
})

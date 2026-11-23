import assert from 'node:assert/strict'
import test from 'node:test'
import { sweepCards, findingsLine, failedVerdict } from './safety-net.js'

const board = (tasks: unknown[]) => new Response(JSON.stringify({ seq: 10, tasks }), { status: 200 })

const makeFetch = (tasks: unknown[]) => {
  const calls: { url: string; body?: string | undefined }[] = []
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url)
    const entry: { url: string; body?: string | undefined } = { url: u }
    if (init?.body !== undefined && init?.body !== null) entry.body = String(init.body)
    calls.push(entry)
    if (u.endsWith('/ops')) return new Response(JSON.stringify({ ok: true, seq: 11 }), { status: 200 })
    return board(tasks)
  }) as unknown as typeof fetch
  return { impl, calls }
}

test('safety net: a failed verdict in testing goes back to doing', async () => {
  const { impl, calls } = makeFetch([
    { id: 'c1', title: 'x', status: 'testing', verdict: 'fail: out-of-scope file', assignee_id: 'w' },
  ])
  const findings = await sweepCards({ baseUrl: 'http://b', apiKey: 'k', boards: { p: 'p' }, fetchImpl: impl })
  const op = calls.find((c) => c.url.endsWith('/ops'))
  assert.ok(op?.body?.includes('"task.move"'))
  assert.ok(op?.body?.includes('"doing"'))
  assert.equal(findings.find((f) => f.kind === 'returned')?.cardIds[0], 'c1')
})

test('safety net: stale testing and stuck doing are reported, not moved', async () => {
  const old = new Date(Date.now() - 30 * 3600_000).toISOString()
  const { impl, calls } = makeFetch([
    { id: 't1', title: 'waiting', status: 'testing', verdict: '', updated: old },
    { id: 'd1', title: 'stuck', status: 'doing', assignee_id: 'w', updated: old },
  ])
  const findings = await sweepCards({ baseUrl: 'http://b', apiKey: 'k', boards: { p: 'p' }, fetchImpl: impl })
  assert.equal(calls.filter((c) => c.url.endsWith('/ops')).length, 0)
  assert.equal(findings.find((f) => f.kind === 'stale_testing')?.cardIds[0], 't1')
  assert.equal(findings.find((f) => f.kind === 'stuck_doing')?.cardIds[0], 'd1')
  assert.match(findingsLine(findings) ?? '', /stale_testing:1/)
})

test('safety net: verdict parsing accepts fail/failed and rejects pass/empty', () => {
  assert.equal(failedVerdict({ id: 'a', title: '', status: 'testing', verdict: 'fail: x' }), true)
  assert.equal(failedVerdict({ id: 'a', title: '', status: 'testing', verdict: 'FAILED badly' }), true)
  assert.equal(failedVerdict({ id: 'a', title: '', status: 'testing', verdict: 'pass' }), false)
  assert.equal(failedVerdict({ id: 'a', title: '', status: 'testing', verdict: '' }), false)
})

test('safety net: a card returned three times in 24h is parked in debug', async () => {
  const tasks = [{ id: 'loop', title: 'x', status: 'testing', verdict: 'fail: again', assignee_id: 'w' }]
  const bodies: string[] = []
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url)
    if (u.endsWith('/ops')) {
      if (init?.body !== undefined) bodies.push(String(init.body))
      return new Response(JSON.stringify({ ok: true, seq: 11 }), { status: 200 })
    }
    return new Response(JSON.stringify({ seq: 10, tasks }), { status: 200 })
  }) as unknown as typeof fetch
  const deps = { baseUrl: 'http://b', apiKey: 'k', boards: { p: 'p' }, fetchImpl: impl }
  await sweepCards(deps)
  await sweepCards(deps)
  const third = await sweepCards(deps)
  assert.ok(bodies[0]?.includes('"doing"'))
  assert.ok(bodies[2]?.includes('"debug"'))
  assert.equal(third.find((f) => f.kind === 'escalated')?.cardIds[0], 'loop')
})

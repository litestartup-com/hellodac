import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planReuse, type PreviousAttempt } from './session-reuse.js'

const now = Date.parse('2026-11-10T06:00:00Z')
const base: PreviousAttempt = {
  id: 'run-prev',
  sessionId: 'session-abc',
  state: 'done',
  summary: '写好测试并开了 PR #19',
  error: null,
  startedAt: now - 3_600_000,
}

test('R11-C: a previous attempt with a session is reused and gets a handoff', () => {
  const plan = planReuse(base, now)
  assert.ok(plan)
  assert.equal(plan.sessionId, 'session-abc')
  assert.equal(plan.reuseOf, 'run-prev')
  assert.match(plan.handoff, /续作/)
  assert.match(plan.handoff, /写好测试并开了 PR #19/)
  assert.match(plan.handoff, /1 小时前/)
})

test('R11-C: no previous attempt means a fresh run, not a broken one', () => {
  assert.equal(planReuse(null, now), null)
})

test('R11-C: an attempt that never reached a session cannot be continued', () => {
  assert.equal(planReuse({ ...base, sessionId: null }, now), null)
  assert.equal(planReuse({ ...base, sessionId: '' }, now), null)
})

test('R11-C: a failure is reported as the handoff, not hidden', () => {
  const plan = planReuse({ ...base, state: 'failed', error: 'tests failed: 2 red' }, now)
  assert.equal(plan?.handoff.includes('tests failed: 2 red'), true)
})

test('R11-C: the handoff is one bounded line even when the summary is huge', () => {
  const plan = planReuse({ ...base, summary: 'x'.repeat(5000) }, now)
  assert.ok(plan)
  const line = plan.handoff.split('\n')[1] ?? ''
  assert.ok(line.length < 1300, `handoff line was ${line.length} chars`)
})

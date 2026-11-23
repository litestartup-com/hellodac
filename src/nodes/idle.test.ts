import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_IDLE_POLICY, shouldRemove, shouldSleep, sweepIdle, type IdleCandidate } from './idle.js'

const now = Date.parse('2026-11-18T02:00:00Z')
const MIN = 60_000

const candidate = (over: Partial<IdleCandidate> = {}): IdleCandidate => ({
  agentId: 'kb-dev-1',
  role: 'worker',
  activeRuns: 0,
  lastRunEndedAt: now - 61 * MIN,
  state: 'live',
  stateSince: now - 61 * MIN,
  minutesUntilNext: 9,
  ...over,
})

const policy = DEFAULT_IDLE_POLICY

test('P10: a live worker idle past the window with no imminent pulse is put to sleep', () => {
  assert.equal(shouldSleep(candidate(), now, policy), true)
})

test('P10: a pulse inside the one-minute guard keeps the node awake', () => {
  assert.equal(shouldSleep(candidate({ minutesUntilNext: 1 }), now, policy), false)
})

test('P10: a pulse a few minutes away no longer blocks sleep (the guard is 1 minute)', () => {
  assert.equal(shouldSleep(candidate({ minutesUntilNext: 3 }), now, policy), true)
})

test('P10: a worker still working is never slept', () => {
  assert.equal(shouldSleep(candidate({ activeRuns: 1 }), now, policy), false)
})

test('P10: manager and reviewer are never slept', () => {
  assert.equal(shouldSleep(candidate({ role: 'reviewer' }), now, policy), false)
  assert.equal(shouldSleep(candidate({ role: 'manager' }), now, policy), false)
})

test('P10: an already-asleep node is not slept twice', () => {
  assert.equal(shouldSleep(candidate({ state: 'asleep' }), now, policy), false)
})

test('P10: a node asleep for 24 hours is removed', () => {
  assert.equal(shouldRemove(candidate({ state: 'asleep', stateSince: now - 25 * 3_600_000 }), now, policy), true)
})

test('P10: a node asleep for an hour is kept', () => {
  assert.equal(shouldRemove(candidate({ state: 'asleep', stateSince: now - 3_600_000 }), now, policy), false)
})

test('P10: a sweep sleeps the eligible and removes the expired, reporting both', async () => {
  const slept: string[] = []
  const removed: string[] = []
  const result = await sweepIdle({
    now: () => now,
    policy,
    listCandidates: () => [
      candidate({ agentId: 'is-idle' }),
      candidate({ agentId: 'is-busy', activeRuns: 2 }),
      candidate({ agentId: 'is-asleep', state: 'asleep', stateSince: now - 25 * 3_600_000 }),
      candidate({ agentId: 'is-fresh', lastRunEndedAt: now - 5 * MIN }),
    ],
    sleep: async (agentId) => {
      slept.push(agentId)
    },
    remove: async (agentId) => {
      removed.push(agentId)
    },
  })
  assert.deepEqual(slept, ['is-idle'])
  assert.deepEqual(removed, ['is-asleep'])
  assert.deepEqual(result, { slept: ['is-idle'], removed: ['is-asleep'] })
})

test('P10: a failing sleep does not abort the sweep', async () => {
  const result = await sweepIdle({
    now: () => now,
    policy,
    listCandidates: () => [candidate({ agentId: 'bad' }), candidate({ agentId: 'good' })],
    sleep: async (agentId) => {
      if (agentId === 'bad') throw new Error('docker hiccup')
    },
  })
  assert.deepEqual(result.slept, ['good'])
})

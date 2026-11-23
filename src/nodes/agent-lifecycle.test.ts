import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AppConfig } from '../config.js'
import type { NodeSupervisor } from './supervisor.js'
import { makeAgentLifecycle } from './agent-lifecycle.js'

interface FakeSupervisor {
  current: { state: string }
  started: number
  stopped: number
  start: (spec: unknown) => void
  stop: () => void
}

const fakeSupervisor = (state: string, states: string[] = []): FakeSupervisor => {
  const sup: FakeSupervisor = {
    current: { state },
    started: 0,
    stopped: 0,
    start: () => {
      sup.started++
      // Each queued state is consumed on a poll: simulates starting → live.
      if (states.length > 0) sup.current.state = states.shift() as string
    },
    stop: () => {
      sup.stopped++
      sup.current.state = 'down'
    },
  }
  return sup
}

const config = (endpoints: Record<string, unknown>): AppConfig => ({ endpoints } as unknown as AppConfig)

const spawn = { readyTimeoutMs: 5_000, managed: true } as unknown as AppConfig['endpoints'][string]['spawn']

test('P4: a live node is not restarted', async () => {
  const sup = fakeSupervisor('live')
  const lifecycle = makeAgentLifecycle(new Map([['kb-dev-1', sup as unknown as NodeSupervisor]]), config({ 'kb-dev-1': { spawn } }), { sleep: async () => {} })
  assert.equal(await lifecycle.ensureLive('kb-dev-1'), 'live')
  assert.equal(sup.started, 0)
})

test('P4: a down node is started through the supervisor and polled until live', async () => {
  let polls = 0
  const sup = fakeSupervisor('down', ['starting', 'starting', 'live'])
  const lifecycle = makeAgentLifecycle(new Map([['kb-dev-1', sup as unknown as NodeSupervisor]]), config({ 'kb-dev-1': { spawn } }), {
    sleep: async () => {
      polls++
      sup.current.state = polls >= 3 ? 'live' : 'starting'
    },
  })
  assert.equal(await lifecycle.ensureLive('kb-dev-1'), 'live')
  assert.equal(sup.started, 1)
  assert.ok(polls >= 1)
})

test('P4: the wait is bounded by the node ready timeout', async () => {
  let t = 0
  const sup = fakeSupervisor('down')
  const lifecycle = makeAgentLifecycle(new Map([['kb-dev-1', sup as unknown as NodeSupervisor]]), config({ 'kb-dev-1': { spawn } }), {
    sleep: async () => {
      t += 1_000
    },
    now: () => t,
    pollMs: 1_000,
  })
  assert.equal(await lifecycle.ensureLive('kb-dev-1'), 'timeout')
})

test('P4: an unmanaged node is reported, never started', async () => {
  const lifecycle = makeAgentLifecycle(new Map(), config({ 'kb-dev-1': { spawn: undefined } }), { sleep: async () => {} })
  assert.equal(await lifecycle.ensureLive('kb-dev-1'), 'unmanaged')
})

test('P4: stop goes through the supervisor (it owns stop/remove)', () => {
  const sup = fakeSupervisor('live')
  const lifecycle = makeAgentLifecycle(new Map([['kb-dev-1', sup as unknown as NodeSupervisor]]), config({ 'kb-dev-1': { spawn } }))
  lifecycle.stop('kb-dev-1')
  assert.equal(sup.stopped, 1)
  // an unknown agent is a no-op, not a crash
  lifecycle.stop('ghost')
})

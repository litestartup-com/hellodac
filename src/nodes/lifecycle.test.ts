import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ensureNodeRunning, stopNode, worktreePath } from './lifecycle.js'

interface FakeState {
  running: boolean
  exists: boolean
  starts: number
  stops: number
}

const fakeDeps = (state: FakeState, log?: string[]) => ({
  docker: {
    getContainer: () => ({
      inspect: async () => {
        if (!state.exists) throw new Error('no such container')
        return { State: { Running: state.running } }
      },
      start: async () => {
        state.starts++
        state.running = true
      },
      stop: async () => {
        state.stops++
        state.running = false
      },
    }),
  },
  sleep: async () => {},
  bootWaitMs: 0,
  log: (m: string) => {
    log?.push(m)
  },
})

test('P4: a stopped node is started and given time to become ready', async () => {
  const state: FakeState = { running: false, exists: true, starts: 0, stops: 0 }
  const result = await ensureNodeRunning('kb-dev-1', fakeDeps(state))
  assert.deepEqual(result, { started: true, exists: true })
  assert.equal(state.starts, 1)
  assert.equal(state.running, true)
})

test('P4: a running node is left untouched', async () => {
  const state: FakeState = { running: true, exists: true, starts: 0, stops: 0 }
  const result = await ensureNodeRunning('kb-dev-1', fakeDeps(state))
  assert.deepEqual(result, { started: false, exists: true })
  assert.equal(state.starts, 0)
})

test('P4: a missing container is reported, never created here', async () => {
  const state: FakeState = { running: false, exists: false, starts: 0, stops: 0 }
  const result = await ensureNodeRunning('ghost', fakeDeps(state))
  assert.deepEqual(result, { started: false, exists: false })
  assert.equal(state.starts, 0)
})

test('P4: stopping an idle node keeps its volume (only the process stops)', async () => {
  const state: FakeState = { running: true, exists: true, starts: 0, stops: 0 }
  assert.equal(await stopNode('kb-dev-1', fakeDeps(state)), true)
  assert.equal(state.stops, 1)
  assert.equal(await stopNode('kb-dev-1', fakeDeps(state)), false)
})

test('P3: each card gets its own worktree path, and ids are sanitised', () => {
  assert.equal(worktreePath('/work/repo', 'k2-P5-1'), '/work/repo/.worktrees/k2-P5-1')
  assert.equal(worktreePath('/work/repo/', 'task/a b'), '/work/repo/.worktrees/task-a-b')
  const a = worktreePath('/work/repo', 'card-a')
  const b = worktreePath('/work/repo', 'card-b')
  assert.notEqual(a, b)
})

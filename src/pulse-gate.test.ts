import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { KanbanTask } from './board/kanban.js'
import { makePulseGate } from './pulse-gate.js'

const gateWith = (tasks: KanbanTask[], opts: { fail?: boolean } = {}) => {
  const calls: string[] = []
  const gate = makePulseGate({
    baseUrl: 'https://board.test',
    apiKey: 'k',
    readBoard: async (_b, _k, boardId) => {
      calls.push(boardId)
      if (opts.fail === true) throw new Error('board down')
      return { tasks }
    },
  })
  return { gate, calls }
}

const task = (over: Partial<KanbanTask>): KanbanTask => ({ id: 'x', title: 'x', status: 'todo', ...over })

test('P10: a worker with nothing to do is skipped without a model call', async () => {
  const { gate } = gateWith([task({ id: 'a', status: 'done' }), task({ id: 'b', status: 'testing', assignee_id: 'someone-else' })])
  assert.deepEqual(await gate({ role: 'worker', projectId: 'dac', boardId: 'dac', agentId: 'kanban-dev-1' }), {
    skip: true,
    reason: 'no todo card and no doing card of mine',
  })
})

test('P10: an unclaimed todo card wakes the worker', async () => {
  const { gate } = gateWith([task({ id: 'a', status: 'todo' })])
  assert.deepEqual(await gate({ role: 'worker', projectId: 'dac', boardId: 'dac', agentId: 'kanban-dev-1' }), { skip: false })
})

test('P10: a doing card assigned to the worker wakes it even without todo', async () => {
  const { gate } = gateWith([task({ id: 'a', status: 'doing', assignee_id: 'kanban-dev-1' })])
  assert.deepEqual(await gate({ role: 'worker', projectId: 'dac', boardId: 'dac', agentId: 'kanban-dev-1' }), { skip: false })
})

test('P10: a doing card assigned to someone else does not wake this worker', async () => {
  const { gate } = gateWith([task({ id: 'a', status: 'doing', assignee_id: 'other' })])
  assert.equal((await gate({ role: 'worker', projectId: 'dac', boardId: 'dac', agentId: 'kanban-dev-1' })).skip, true)
})

test('P10: a reviewer with every verdict written is skipped', async () => {
  const { gate } = gateWith([task({ id: 'a', status: 'testing', verdict: 'pass' })])
  assert.equal((await gate({ role: 'reviewer', projectId: 'dac', boardId: 'dac', agentId: 'kanban-reviewer' })).skip, true)
})

test('P10: a reviewer with one verdict missing runs', async () => {
  const { gate } = gateWith([task({ id: 'a', status: 'testing', verdict: '' })])
  assert.deepEqual(await gate({ role: 'reviewer', projectId: 'dac', boardId: 'dac', agentId: 'kanban-reviewer' }), { skip: false })
})

test('P10: the manager always runs (it writes the situation card)', async () => {
  const { gate } = gateWith([])
  assert.deepEqual(await gate({ role: 'manager', projectId: 'dac', boardId: 'dac', agentId: 'kanban-brain' }), { skip: false })
})

test('P10: an unreachable board fails open (work is never starved)', async () => {
  const { gate } = gateWith([], { fail: true })
  assert.deepEqual(await gate({ role: 'worker', projectId: 'dac', boardId: 'dac', agentId: 'kanban-dev-1' }), { skip: false })
})

test('P10: an unconfigured board fails open', async () => {
  const gate = makePulseGate({ baseUrl: '', apiKey: '' })
  assert.deepEqual(await gate({ role: 'worker', projectId: 'dac', boardId: 'dac', agentId: 'kanban-dev-1' }), { skip: false })
})

test('v3: a plain backlog always wakes the worker (no heuristic)', async () => {
  const tasks = [{ id: 'a', title: 'work', status: 'todo', assignee_id: null, verdict: null, updated: null }]
  const gate = makePulseGate({ baseUrl: 'http://b', apiKey: 'k', readBoard: async () => ({ seq: 1, tasks }) })
  const input = { role: 'worker' as const, projectId: 'p', boardId: 'b', agentId: 'w' }
  for (let i = 0; i < 5; i += 1) assert.equal((await gate(input)).skip, false)
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { KanbanTask } from './board/kanban.js'
import { statusCardText, statusCardId, summarizeBoard } from './status-card.js'
const task = (over: Partial<KanbanTask>): KanbanTask => ({ id: 'x', title: 'x', status: 'todo', updated: '2026-11-18T01:00:00Z', ...over })

test('P10: the situation card counts in-flight, waiting and today output', () => {
  const counts = summarizeBoard(
    [
      task({ id: 'a', status: 'doing' }),
      task({ id: 'b', status: 'doing' }),
      task({ id: 'c', status: 'testing' }),
      task({ id: 'd', status: 'done', updated: '2026-11-18T02:00:00Z' }),
      task({ id: 'e', status: 'done', updated: '2026-11-17T02:00:00Z' }),
    ],
    '2026-11-18',
  )
  assert.deepEqual(counts, { doing: ['a', 'b'], testing: 1, doneToday: 1 })
})

test('P10: the card text is exactly three lines', () => {
  const text = statusCardText({ doing: ['a', 'b'], testing: 3, doneToday: 2 })
  assert.deepEqual(text.split('\n'), ['在飞：2 张（a、b）', '待评审：3 张', '今日产出：2 张'])
})

test('P10: an empty board still reads cleanly', () => {
  const text = statusCardText({ doing: [], testing: 0, doneToday: 0 })
  assert.deepEqual(text.split('\n'), ['在飞：0 张', '待评审：0 张', '今日产出：0 张'])
})

test('P10: the card id is per project', () => {
  assert.equal(statusCardId('dac'), 'fleet-status-dac')
  assert.equal(statusCardId('kb'), 'fleet-status-kb')
})


test('statusCardText: spend line only when provided', () => {
  const base = statusCardText({ doing: ['a'], testing: 1, doneToday: 1 })
  assert.ok(!base.includes('花费'))
  const withSpend = statusCardText({ doing: ['a'], testing: 1, doneToday: 1 }, null, { todayUsd: 2.5, hourUsd: 0.75 })
  assert.match(withSpend, /花费：今日 \$2\.50 ｜ 近 1h \$0\.75/)
})
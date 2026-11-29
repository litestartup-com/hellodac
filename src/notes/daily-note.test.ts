import assert from 'node:assert/strict'
import test from 'node:test'
import type { KanbanTask } from '../board/kanban.js'
import { composeMorning, composeNight, composeWeekly, composeMonthly, shanghaiParts, fmtDate } from './daily-note.js'

const task = (over: Partial<KanbanTask>): KanbanTask => ({ id: 'c1', title: 'x', status: 'todo', ...over })

test('composeMorning: pure data projection of the board', () => {
  const tasks = [
    task({ id: 'a', status: 'done', updated: '2026-11-29T10:00:00Z' }),
    task({ id: 'b', status: 'done', updated: '2026-11-28T10:00:00Z' }),
    task({ id: 'c', status: 'todo' }),
    task({ id: 'd', status: 'blocked' }),
  ]
  const text = composeMorning(tasks, '2026-11-29', '2026-11-28')
  assert.ok(text.includes('昨天完成：b'), text)
  assert.ok(text.includes('今天计划：c'), text)
  assert.ok(text.includes('阻塞：d'), text)
})

test('composeNight: done today / doing / next todo', () => {
  const tasks = [task({ id: 'a', status: 'done', updated: '2026-11-29T09:00:00Z' }), task({ id: 'w', status: 'doing', assignee_id: 'x' }), task({ id: 'n', status: 'todo' })]
  const text = composeNight(tasks, '2026-11-29')
  assert.ok(text.includes('今天完成：a'), text)
  assert.ok(text.includes('进行中 w'), text)
  assert.ok(text.includes('明天第一件事：n'), text)
})

test('composeWeekly/Monthly: counts and blocked list', () => {
  const tasks = [task({ id: 'a', status: 'done', updated: '2026-11-24T00:00:00Z' }), task({ id: 'x', status: 'blocked' })]
  assert.ok(composeWeekly(tasks, '2026-11-23').includes('本周完成：1 张卡'), composeWeekly(tasks, '2026-11-23'))
  assert.ok(composeMonthly(tasks, '2026-11-01').includes('上月完成：1 张卡'), composeMonthly(tasks, '2026-11-01'))
  assert.ok(composeMonthly(tasks, '2026-11-01').includes('不生成主观建议'))
})

test('shanghaiParts: wall-clock conversion is deterministic', () => {
  const p = shanghaiParts(Date.parse('2026-11-29T00:00:00Z')) // 08:00 +08 Sunday
  assert.equal(fmtDate(p), '2026-11-29')
  assert.equal(p.hh, 8)
  assert.equal(p.dow, 0)
})

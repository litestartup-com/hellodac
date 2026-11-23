import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { summarizeProjectStatus, type StatusTask } from './project-status.js'
import { registerProjectStatusRoutes } from './routes/project-status.js'
import type { AppConfig } from './config.js'

const MIN = 60_000
const now = Date.parse('2026-11-10T12:00:00Z')
const ago = (minutes: number) => new Date(now - minutes * MIN).toISOString()

const tasks: StatusTask[] = [
  { id: 'kb-1', title: '索引生成器', status: 'doing', assignee_id: 'kb-dev-1', updated: ago(30) },
  { id: 'kb-2', title: '数据站', status: 'testing', assignee_id: 'kb-dev-1', updated: ago(300) },
  { id: 'kb-3', title: '凭据清洗', status: 'done', assignee_id: 'kb-dev-1', updated: ago(60) },
  { id: 'kb-4', title: '下一个', status: 'todo', updated: ago(5000) },
  { id: 'block-kb-2', title: '阻塞：kb-2', status: 'todo', updated: ago(200) },
]

test('R9: counts split in-flight, blocked, done-today and stalled', () => {
  const s = summarizeProjectStatus('kb', tasks, { now })
  assert.equal(s.counts.total, 5)
  assert.equal(s.counts.doing, 1)
  assert.equal(s.counts.testing, 1)
  assert.equal(s.counts.inFlight, 2)
  assert.equal(s.counts.blocked, 1)
  assert.equal(s.counts.todayDone, 1)
  // kb-2 has not moved for 300 minutes (> 240) -> stalled; kb-1 at 30 minutes is not
  assert.equal(s.counts.stalled, 1)
  assert.equal(s.stalled[0]?.id, 'kb-2')
  assert.deepEqual(s.blocked.map((c: { id: string }) => c.id), ['block-kb-2'])
  assert.equal(s.idle, false)
})

test('R9: an empty project is idle, not healthy', () => {
  const s = summarizeProjectStatus('kb', [], { now })
  assert.equal(s.idle, true)
  assert.equal(s.counts.inFlight, 0)
})

test('R9: a stall threshold can be tightened per call', () => {
  const s = summarizeProjectStatus('kb', tasks, { now, stallMinutes: 10 })
  assert.equal(s.counts.stalled, 2)
})

test('R9: cards without a timestamp are not counted as stalled', () => {
  const s = summarizeProjectStatus('kb', [{ id: 'x', title: 'x', status: 'doing' }], { now })
  assert.equal(s.counts.stalled, 0)
  assert.equal(s.inFlight[0]?.ageMinutes, null)
})

const config = {
  projects: { kb: { id: 'kb', name: 'kb', boardId: 'kb', boardUrl: 'https://board.local', giteaOrg: 'dev', programDir: '/tmp/kb', archived: false } },
} as unknown as AppConfig

type FetchBoard = NonNullable<Parameters<typeof registerProjectStatusRoutes>[1]['fetchBoard']>
const buildApp = (fetchBoard: FetchBoard) => {
  const app = Fastify()
  registerProjectStatusRoutes(app, {
    config,
    requireUser: async () => {},
    fetchBoard,
    env: { KANBAN_BASE_URL: 'https://board.local', KANBAN_API_KEY: 'key' } as NodeJS.ProcessEnv,
    now: () => now,
  })
  return app
}

test('R9: the route returns the summary for a known project', async () => {
  const app = buildApp(async () => ({ seq: 42, tasks }))
  const res = await app.inject({ method: 'GET', url: '/api/projects/kb/status' })
  assert.equal(res.statusCode, 200)
  const body = res.json<{ counts: { inFlight: number }; boardId: string; seq: number }>()
  assert.equal(body.counts.inFlight, 2)
  assert.equal(body.boardId, 'kb')
  assert.equal(body.seq, 42)
})

test('R9: an unknown project is a 404 and a broken board degrades to 502', async () => {
  const app = buildApp(async () => {
    throw new Error('boom')
  })
  const missing = await app.inject({ method: 'GET', url: '/api/projects/nope/status' })
  assert.equal(missing.statusCode, 404)
  const broken = await app.inject({ method: 'GET', url: '/api/projects/kb/status' })
  assert.equal(broken.statusCode, 502)
  assert.equal(broken.json<{ error: string }>().error, 'kanban_unreachable')
})

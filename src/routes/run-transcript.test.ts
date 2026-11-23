import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify, { type FastifyInstance } from 'fastify'
import { schema, type Db } from '../db/index.js'
import type { AppConfig } from '../config.js'
import { DEFAULT_PRICING } from '../pricing.js'
import type { SessionDriver } from '../session-driver/port.js'
import { makeDbWithAgents } from '../test-harness.js'
import { registerRunRoutes } from './run.js'

const HISTORY = {
  sessionId: 'sess-1',
  sessionState: 'cold' as const,
  title: 'kb index',
  events: [
    { event: 'user', view: { kind: 'text', text: '开工令' } },
    { event: 'assistant', view: { kind: 'text', text: '读板中' } },
  ],
  composer: { model: null, accessMode: null },
  goal: null,
}

interface BootOptions {
  history?: () => Promise<typeof HISTORY>
  sessionId?: string | null
}

const boot = (options: BootOptions = {}): { app: FastifyInstance; db: Db; runId: string } => {
  const db = makeDbWithAgents([])
  db.insert(schema.agent)
    .values({ id: 'kb-dev-1', name: 'kb dev', workspacePath: '/tmp', endpoint: 'e1', preset: null, gitRemote: null, public: 0, createdAt: Date.now() })
    .run()
  const runId = 'run-1'
  db.insert(schema.run)
    .values({
      id: runId,
      agentId: 'kb-dev-1',
      cronId: null,
      dshSessionId: options.sessionId === undefined ? 'sess-1' : options.sessionId,
      trigger: 'brain',
      idempotencyKey: null,
      state: 'done',
      resultSummary: 'ok',
      startedAt: Date.now() - 1000,
      endedAt: Date.now(),
      error: null,
      chatId: null,
      commitHash: null,
      sourceChatId: null,
      conflict: null,
      apiKeyId: null,
    })
    .run()

  const config = {
    listen: { host: '127.0.0.1', port: 0 },
    endpoints: {},
    agents: {
      'kb-dev-1': {
        id: 'kb-dev-1', name: 'kb dev', endpoint: 'e1', workspacePath: '/tmp', public: false,
        preset: null, sandboxMode: null, gitRemote: null, provider: null, model: null,
        projectId: 'kb', role: 'worker', validate: null,
      },
    },
    runner: { timeoutMs: 10_000, silenceMs: 0, maxConsecutiveFailures: 3, dailyBudgetMicroUsd: null },
    databasePath: ':memory:',
    pricing: DEFAULT_PRICING,
    sessionSecret: 'x'.repeat(32),
    initialUser: { username: 'admin', password: null },
    warnings: [],
  } as unknown as AppConfig

  const driver = {
    id: 'e1',
    history: options.history ?? (async () => HISTORY),
  } as unknown as SessionDriver

  const app = Fastify()
  registerRunRoutes(app, config, db, async () => {}, new Map([['e1', driver]]))
  return { app, db, runId }
}

test('R11: a run with a session returns its transcript', async () => {
  const { app, runId } = boot()
  const res = await app.inject({ method: 'GET', url: `/api/runs/${runId}/transcript` })
  assert.equal(res.statusCode, 200)
  const body = res.json<{ sessionId: string; events: unknown[]; agentName: string; hasTranscript?: boolean }>()
  assert.equal(body.sessionId, 'sess-1')
  assert.equal(body.agentName, 'kb dev')
  assert.equal(body.events.length, 2)
})

test('R11: a run that never reached a node has no transcript', async () => {
  const { app, runId } = boot({ sessionId: null })
  const res = await app.inject({ method: 'GET', url: `/api/runs/${runId}/transcript` })
  assert.equal(res.statusCode, 404)
  assert.equal(res.json<{ error: string }>().error, 'no_session')
})

test('R11: an unknown run is a 404, not an empty transcript', async () => {
  const { app } = boot()
  const res = await app.inject({ method: 'GET', url: '/api/runs/ghost/transcript' })
  assert.equal(res.statusCode, 404)
})

test('R11: an evicted session degrades to 410 instead of a 500', async () => {
  const { app, runId } = boot({
    history: async () => {
      throw new Error('session not found')
    },
  })
  const res = await app.inject({ method: 'GET', url: `/api/runs/${runId}/transcript` })
  assert.equal(res.statusCode, 410)
  const body = res.json<{ error: string; detail: string }>()
  assert.equal(body.error, 'session_unavailable')
  assert.match(body.detail, /session not found/)
})

test('R11: the run list flags runs whose transcript can be opened', async () => {
  const { app } = boot()
  const res = await app.inject({ method: 'GET', url: '/api/runs' })
  const body = res.json<{ runs: Array<{ id: string; hasTranscript: boolean }> }>()
  assert.equal(body.runs[0]?.hasTranscript, true)
})

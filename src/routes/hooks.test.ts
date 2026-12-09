import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import { openDb, type Db } from '../db/index.js'
import type { AppConfig } from '../config.js'
import { DEFAULT_PRICING } from '../pricing.js'
import type { RunOutcome } from '../runner.js'
import type { HookDefinition } from '../hooks.js'
import { contextOf, deliveryOf, eventMatches, eventOf, renderHookPrompt, verifySignature } from '../hooks.js'
import { registerHookRoutes } from './hooks.js'

const SECRET = 'hook-secret-42'
process.env.TEST_HOOK_SECRET = SECRET

const sign = (body: string, secret = SECRET): string =>
  'sha256=' + createHmac('sha256', secret).update(body, 'utf8').digest('hex')

const hook: HookDefinition = {
  id: 'pr-opened',
  events: ['pull_request.opened', 'pull_request.merged'],
  secretEnv: 'TEST_HOOK_SECRET',
  role: 'reviewer',
  project: 'dac',
  prompt: '评审 {{repo}} 的 PR #{{number}}：{{title}}（{{event}}）',
}

const body = JSON.stringify({
  action: 'opened',
  repository: { full_name: 'dev/kanban' },
  pull_request: { number: 24, title: 'docs(duty-call): v2', html_url: 'https://gitea.local/dev/kanban/pulls/24' },
})

const boot = (over: Partial<AppConfig> = {}, runTurn?: () => Promise<RunOutcome>): { app: FastifyInstance; db: Db } => {
  const { db } = openDb(':memory:')
  const config = {
    listen: { host: '127.0.0.1', port: 0 },
    endpoints: {},
    agents: { 'dac-reviewer': { id: 'dac-reviewer', name: 'R', endpoint: 'e1', workspacePath: '/tmp', public: false, preset: null, sandboxMode: null, gitRemote: null, provider: null, model: null, projectId: 'dac', role: 'reviewer', validate: null } },
    runner: { timeoutMs: 10_000, silenceMs: 0, maxConsecutiveFailures: 3, dailyBudgetMicroUsd: null },
    databasePath: ':memory:',
    pricing: DEFAULT_PRICING,
    sessionSecret: 'x'.repeat(32),
    initialUser: { username: 'admin', password: null },
    warnings: [],
    hooks: { 'pr-opened': hook },
    roles: { reviewer: { id: 'reviewer', label: '评审', builtin: true, duties: [], permissions: { board: { read: true, claim: false, move: false, verdict: true, admin: false }, git: { read: true, push: false, merge: false }, dispatch: { allow: false }, hostOps: [], capabilities: ['repo-read'] }, accepts: ['dispatch'], skills: [], budget: {}, sandbox: { mode: 'read-only', max: 'read-only' }, outputs: { verdict: true, pr: false }, escalatesTo: 'manager' } },
    ...over,
  } as unknown as AppConfig
  const app = Fastify({ trustProxy: true })
  registerHookRoutes(app, {
    config,
    db,
    upstreamClients: new Map([['e1', {} as never]]),
    runTurn: runTurn
      ? (async () => runTurn())
      : (async () => ({ runId: 'run-1', state: 'done', summary: 'ok', error: null, costMicroUsd: 0, inputTokens: 1, outputTokens: 1, toolCalls: 0, durationMs: 1 } as unknown as RunOutcome)),
    env: { TEST_HOOK_SECRET: SECRET } as NodeJS.ProcessEnv,
    now: () => 1_700_000_000_000,
  })
  return { app, db }
}

const post = (app: FastifyInstance, headers: Record<string, string>, payload = body) =>
  app.inject({ method: 'POST', url: '/api/hooks/pr-opened', headers, payload })

test('R4: signature helpers accept only the right HMAC', () => {
  assert.equal(verifySignature(SECRET, body, sign(body)), true)
  assert.equal(verifySignature(SECRET, body, sign(body, 'other')), false)
  assert.equal(verifySignature(SECRET, body, undefined), false)
  assert.equal(verifySignature('', body, sign(body, '')), false)
})

test('R4: event normalisation understands gitea headers and merged PRs', () => {
  const opened = eventOf({ 'x-gitea-event': 'pull_request' } as Record<string, string>, { action: 'opened' })
  assert.equal(opened, 'pull_request.opened')
  assert.equal(eventMatches(['pull_request.opened'], opened), true)
  assert.equal(eventMatches(['pull_request.merged'], opened), false)
  const merged = eventOf({ 'x-gitea-event': 'pull_request' } as Record<string, string>, { action: 'closed', pull_request: { merged: true } })
  assert.equal(merged, 'pull_request.merged')
  assert.equal(eventMatches(['pull_request.closed'], merged), true)
})

test('R4: prompt placeholders are substituted, unknown ones left alone', () => {
  const ctx = contextOf(JSON.parse(body) as Record<string, unknown>, 'pull_request.opened')
  assert.equal(renderHookPrompt(hook.prompt, ctx), '评审 dev/kanban 的 PR #24：docs(duty-call): v2（pull_request.opened）')
  assert.equal(renderHookPrompt('{{nope}} x', ctx), '{{nope}} x')
})

test('R4: delivery ids come from the provider headers', () => {
  assert.equal(deliveryOf({ 'x-gitea-delivery': 'abc' }), 'abc')
  assert.equal(deliveryOf({ 'x-github-delivery': 'def' }), 'def')
  assert.equal(deliveryOf({}), null)
})

test('R4: a signed PR-opened hook dispatches to the role target', async () => {
  const { app } = boot()
  const res = await post(app, { 'content-type': 'application/json', 'x-gitea-event': 'pull_request', 'x-hub-signature-256': sign(body), 'x-gitea-delivery': 'd-1' })
  assert.equal(res.statusCode, 202)
  const json = res.json<{ accepted: boolean; agentId: string; runId: string }>()
  assert.equal(json.accepted, true)
  assert.equal(json.agentId, 'dac-reviewer')
  assert.equal(json.runId, 'run-1')
})

test('R4: a bad signature is refused before anything runs', async () => {
  const { app } = boot()
  const res = await post(app, { 'content-type': 'application/json', 'x-hub-signature-256': sign(body, 'wrong'), 'x-gitea-delivery': 'd-2' })
  assert.equal(res.statusCode, 401)
  assert.equal(res.json<{ error: string }>().error, 'bad_signature')
})

test('R4: the same delivery only runs once', async () => {
  const { app } = boot()
  const headers = { 'content-type': 'application/json', 'x-gitea-event': 'pull_request', 'x-hub-signature-256': sign(body), 'x-gitea-delivery': 'dup' }
  const first = await post(app, headers)
  const second = await post(app, headers)
  assert.equal(first.statusCode, 202)
  assert.equal(second.statusCode, 200)
  assert.equal(second.json<{ duplicate: boolean }>().duplicate, true)
})

test('R4: an unsubscribed event is acknowledged and ignored', async () => {
  const { app } = boot()
  const payload = JSON.stringify({ action: 'created', repository: { full_name: 'dev/kanban' } })
  const res = await app.inject({
    method: 'POST',
    url: '/api/hooks/pr-opened',
    headers: { 'content-type': 'application/json', 'x-gitea-event': 'issues', 'x-hub-signature-256': sign(payload), 'x-gitea-delivery': 'd-3' },
    payload,
  })
  assert.equal(res.statusCode, 202)
  assert.equal(res.json<{ ignored: boolean }>().ignored, true)
})

test('R4: an unknown hook and an unresolvable role are both explicit', async () => {
  const { app } = boot({ hooks: { other: { ...hook, id: 'other', role: 'nobody' } } })
  const unknown = await app.inject({ method: 'POST', url: '/api/hooks/missing', headers: { 'content-type': 'application/json' }, payload: body })
  assert.equal(unknown.statusCode, 404)
  const badRole = await app.inject({ method: 'POST', url: '/api/hooks/other', headers: { 'content-type': 'application/json', 'x-gitea-event': 'pull_request', 'x-hub-signature-256': sign(body), 'x-gitea-delivery': 'd-4' }, payload: body })
  assert.equal(badRole.statusCode, 409)
  assert.equal(badRole.json<{ error: string }>().error, 'unknown_role')
})

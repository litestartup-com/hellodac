import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import cookie from '@fastify/cookie'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { recordAudit } from '../audit.js'
import { makeRequireUser } from '../auth/hooks.js'
import type { AppConfig } from '../config.js'
import { openDb, schema, type Db } from '../db/index.js'
import { registerProjectRoutes } from './projects.js'

/** The auth gate shape the route takes (the same as makeRequireUser's return). */
type Gate = (request: FastifyRequest, reply: FastifyReply) => Promise<void>

/**
 * POST /api/projects (acceptance k2-P5-3): session auth + validated write of the source of truth +
 * reconcile convergence + the audit trail (create and denied both leave a row). The board/org linkage
 * stays a placeholder -- the response carries `linkage.status = 'deferred'`.
 */

// loadConfig validates the environment: SESSION_SECRET is required (a clean CI checkout has none).
if (process.env.SESSION_SECRET === undefined) process.env.SESSION_SECRET = 'x'.repeat(32)

/** A valid truth source on disk (applyProject reloads it with the real loader). */
const configFile = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'dac-proj-route-'))
  const path = join(dir, 'manager.config.yaml')
  writeFileSync(
    path,
    stringify({
      config_version: 4,
      listen: { host: '127.0.0.1', port: 8080 },
      endpoints: { A: { url: 'http://127.0.0.1:3090' } },
      agents: { personal: { name: 'Personal', endpoint: 'A', workspace: '/srv/ws' } },
      projects: {},
    }),
    'utf8',
  )
  return path
}

const appConfig = (configPath: string): AppConfig => ({
  listen: { host: '127.0.0.1', port: 8080 },
  endpoints: {},
  agents: {},
  projects: {},
  runner: { timeoutMs: 1000, silenceMs: 0, maxConsecutiveFailures: 3, dailyBudgetMicroUsd: null },
  databasePath: ':memory:',
  pricing: { rates: {}, peakWindows: [] },
  sessionSecret: 'x'.repeat(32),
  initialUser: { username: 'admin', password: null },
  warnings: [],
  configPath,
})

/** An authorized fake gate (the happy path): the real gate would set currentUser from the session. */
const authUser: Gate = async (request) => {
  request.currentUser = { id: 1, username: 'admin', mustChangePassword: false }
}

/** The production gate for this route: it audits the denial before sending the 401/403. */
const auditedGate = (db: Db): Gate =>
  makeRequireUser(db, (reason, user) =>
    recordAudit(db, {
      actor: user?.username ?? 'unauthorized',
      kind: 'project_create_denied',
      detail:
        reason === 'unauthorized'
          ? 'POST /api/projects without a valid session'
          : 'POST /api/projects blocked: password change required',
    }),
  )

const build = async (db: Db, config: AppConfig, requireUser: Gate = authUser) => {
  const app = Fastify()
  // makeRequireUser reads request.cookies[COOKIE_NAME], so the cookie plugin must be registered.
  await app.register(cookie, { secret: 'x'.repeat(32) })
  registerProjectRoutes(app, {
    config,
    db,
    requireUser,
    reconcile: { db, config, supervisors: new Map(), docker: null, log: () => {} },
  })
  return app
}

const body = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'demo',
  name: 'Demo program',
  board_id: 'demo',
  gitea_org: 'dev',
  program_dir: '/srv/fleet/programs/demo',
  ...over,
})

test('POST /api/projects: an unauthorized call is rejected 401 and the rejection is audited (越权拒绝留痕)', async () => {
  const { db } = openDb(':memory:')
  const config = appConfig(configFile())
  const app = await build(db, config, auditedGate(db))

  const res = await app.inject({ method: 'POST', url: '/api/projects', payload: body() })

  assert.equal(res.statusCode, 401)
  const audits = db.select().from(schema.auditLog).all()
  assert.equal(audits.length, 1)
  assert.equal(audits[0]?.kind, 'project_create_denied')
  assert.equal(config.projects?.['demo'], undefined, 'nothing was written')
})

test('POST /api/projects: creates the project, converges the mirror, hot-swaps memory, and audits', async () => {
  const { db } = openDb(':memory:')
  const config = appConfig(configFile())
  const app = await build(db, config)

  const res = await app.inject({ method: 'POST', url: '/api/projects', payload: body() })

  assert.equal(res.statusCode, 201, res.body)
  const json = res.json<{ ok: boolean; project: { id: string; boardId: string }; linkage: { status: string }; restartRequired: boolean }>()
  assert.equal(json.ok, true)
  assert.equal(json.project.id, 'demo')
  assert.equal(json.linkage.status, 'deferred')
  assert.equal(json.restartRequired, false)
  assert.equal(config.projects?.['demo']?.name, 'Demo program', 'live without a restart')

  const rows = db.select().from(schema.project).all()
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.id, 'demo')
  assert.equal(rows[0]?.boardId, 'demo')
  assert.equal(rows[0]?.giteaOrg, 'dev')

  const audits = db.select().from(schema.auditLog).all()
  assert.ok(audits.some((a) => a.kind === 'project_created' && a.actor === 'admin'))
})

test('POST /api/projects: a duplicate id is refused 409, not silently replaced', async () => {
  const { db } = openDb(':memory:')
  const config = appConfig(configFile())
  const app = await build(db, config)

  const first = await app.inject({ method: 'POST', url: '/api/projects', payload: body() })
  assert.equal(first.statusCode, 201)

  const dup = await app.inject({ method: 'POST', url: '/api/projects', payload: body({ name: 'Other' }) })
  assert.equal(dup.statusCode, 409)
  assert.equal(dup.json<{ error: string }>().error, 'duplicate_project')
  assert.equal(config.projects?.['demo']?.name, 'Demo program', 'the first declaration is untouched')
})

test('POST /api/projects: an invalid body (bad id / missing board_id) is refused 400', async () => {
  const { db } = openDb(':memory:')
  const config = appConfig(configFile())
  const app = await build(db, config)

  const badId = await app.inject({ method: 'POST', url: '/api/projects', payload: body({ id: 'Not-A-Slug!' }) })
  assert.equal(badId.statusCode, 400)
  assert.equal(badId.json<{ error: string }>().error, 'invalid_body')

  const missingBoard = await app.inject({ method: 'POST', url: '/api/projects', payload: body({ board_id: undefined }) })
  assert.equal(missingBoard.statusCode, 400)
})

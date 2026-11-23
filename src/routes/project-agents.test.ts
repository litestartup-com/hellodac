import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import cookie from '@fastify/cookie'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { recordAudit } from '../audit.js'
import { makeRequireUser } from '../auth/hooks.js'
import { loadConfig, type AppConfig } from '../config.js'
import { openDb, schema, type Db } from '../db/index.js'
import type { NodeSupervisor } from '../nodes/supervisor.js'
import type { SessionDriver } from '../session-driver/port.js'
import { registerProjectAgentsRoutes } from './project-agents.js'

/**
 * POST /api/projects/:id/agents (acceptance k2-P5-4): session auth + validated batch spawn from a
 * team template + reconcile convergence + the audit trail (spawn and denied both leave a row).
 * Identity (the gateway key) is issued per node into .env; the team roles and project binding land
 * in the DB mirror.
 */

// loadConfig validates the environment: SESSION_SECRET is required (a clean CI checkout has none).
if (process.env.SESSION_SECRET === undefined) process.env.SESSION_SECRET = 'x'.repeat(32)

type Gate = (request: FastifyRequest, reply: FastifyReply) => Promise<void>

const fixture = (): { dir: string; programDir: string; configPath: string; envPath: string } => {
  const dir = mkdtempSync(join(tmpdir(), 'dac-pa-route-'))
  const programDir = join(dir, 'programs', 'demo')
  const configPath = join(dir, 'manager.config.yaml')
  const envPath = join(dir, '.env')
  writeFileSync(
    configPath,
    stringify({
      config_version: 3,
      listen: { host: '127.0.0.1', port: 8080 },
      endpoints: { A: { url: 'http://127.0.0.1:3090' } },
      agents: { personal: { name: 'Personal', endpoint: 'A', workspace: '/srv/ws' } },
      projects: {
        demo: { name: 'Demo program', board_id: 'demo', gitea_org: 'dev', program_dir: programDir },
      },
    }),
    'utf8',
  )
  return { dir, programDir, configPath, envPath }
}

const build = (db: Db, config: AppConfig, requireUser: Gate, configPath: string, envPath: string) => {
  const app = Fastify()
  const supervisors = new Map<string, NodeSupervisor>()
  registerProjectAgentsRoutes(app, {
    config,
    db,
    requireUser,
    reconcile: { db, config, supervisors, docker: null, log: () => {} },
    supervisors,
    upstreamClients: new Map<string, SessionDriver>(),
    configPath,
    envPath,
  })
  return app
}

const authUser: Gate = async (request) => {
  request.currentUser = { id: 1, username: 'admin', mustChangePassword: false }
}

const auditedGate = (db: Db): Gate =>
  makeRequireUser(db, (reason, user) =>
    recordAudit(db, {
      actor: user?.username ?? 'unauthorized',
      kind: 'project_agents_denied',
      detail:
        reason === 'unauthorized'
          ? 'POST /api/projects/:id/agents without a valid session'
          : 'POST /api/projects/:id/agents blocked: password change required',
    }),
  )

test('POST /api/projects/:id/agents: an unauthorized call is rejected 401 and audited (越权拒绝留痕)', async () => {
  const { db } = openDb(':memory:')
  const { configPath, envPath } = fixture()
  const config = loadConfig(configPath)
  const app = Fastify()
  await app.register(cookie, { secret: 'x'.repeat(32) })
  registerProjectAgentsRoutes(app, {
    config,
    db,
    requireUser: auditedGate(db),
    reconcile: { db, config, supervisors: new Map(), docker: null, log: () => {} },
    supervisors: new Map(),
    upstreamClients: new Map(),
    configPath,
    envPath,
  })

  const res = await app.inject({ method: 'POST', url: '/api/projects/demo/agents', payload: { template: 'three-piece' } })

  assert.equal(res.statusCode, 401)
  const audits = db.select().from(schema.auditLog).all()
  assert.equal(audits.length, 1)
  assert.equal(audits[0]?.kind, 'project_agents_denied')
  assert.equal(config.agents['demo-brain-1'], undefined, 'nothing was written')
})

test('POST /api/projects/:id/agents: spawns the team per template, converges the mirror + fleet.md, and audits', async () => {
  const { db } = openDb(':memory:')
  const { programDir, configPath, envPath } = fixture()
  const config = loadConfig(configPath)
  const app = await build(db, config, authUser, configPath, envPath)

  const res = await app.inject({ method: 'POST', url: '/api/projects/demo/agents', payload: { template: 'three-piece' } })

  assert.equal(res.statusCode, 201, res.body)
  const json = res.json<{ ok: boolean; agents: Array<{ id: string; role: string }> }>()
  assert.equal(json.ok, true)
  assert.deepEqual(json.agents.map((a) => a.id), ['demo-brain-1', 'demo-dev-1', 'demo-reviewer-1'])
  assert.deepEqual(json.agents.map((a) => a.role), ['brain', 'dev', 'reviewer'])

  // In-memory hot-swap: every spawned agent carries its role + project binding.
  assert.equal(config.agents['demo-brain-1']?.role, 'brain')
  assert.equal(config.agents['demo-dev-1']?.role, 'dev')
  assert.equal(config.agents['demo-reviewer-1']?.role, 'reviewer')
  assert.equal(config.agents['demo-dev-1']?.projectId, 'demo')
  assert.ok(config.endpoints['demo-brain-1']?.spawn, 'each node has a spawn spec')

  // DB mirror converged (role + project_id land in the registry).
  const rows = db.select().from(schema.agent).all()
  assert.equal(rows.length, 4, 'personal + brain + dev + reviewer')
  const brain = rows.find((r) => r.id === 'demo-brain-1')
  assert.equal(brain?.role, 'brain')
  assert.equal(brain?.projectId, 'demo')
  const dev = rows.find((r) => r.id === 'demo-dev-1')
  assert.equal(dev?.role, 'dev')

  // Identity issued into .env, and fleet.md derived into the (temp) workspace.
  assert.match(readFileSync(envPath, 'utf8'), /GW_KEY_DEMO_BRAIN_1=/)
  assert.match(readFileSync(join(programDir, 'agents', 'demo-brain-1', 'fleet.md'), 'utf8'), /demo-brain-1/)

  const audits = db.select().from(schema.auditLog).all()
  assert.ok(audits.some((a) => a.kind === 'project_agents_spawned' && a.actor === 'admin'))
})

test('POST /api/projects/:id/agents: unknown project / template / duplicate are refused loudly', async () => {
  const { db } = openDb(':memory:')
  const { configPath, envPath } = fixture()
  const config = loadConfig(configPath)
  const app = await build(db, config, authUser, configPath, envPath)

  const missing = await app.inject({ method: 'POST', url: '/api/projects/nope/agents', payload: { template: 'three-piece' } })
  assert.equal(missing.statusCode, 404)
  assert.equal(missing.json<{ error: string }>().error, 'unknown_project')

  const badTemplate = await app.inject({ method: 'POST', url: '/api/projects/demo/agents', payload: { template: 'nope' } })
  assert.equal(badTemplate.statusCode, 400)
  assert.equal(badTemplate.json<{ error: string }>().error, 'unknown_template')

  const first = await app.inject({ method: 'POST', url: '/api/projects/demo/agents', payload: { template: 'three-piece' } })
  assert.equal(first.statusCode, 201)
  const dup = await app.inject({ method: 'POST', url: '/api/projects/demo/agents', payload: { template: 'three-piece' } })
  assert.equal(dup.statusCode, 409)
  assert.equal(dup.json<{ error: string }>().error, 'duplicate_agent')
})

test('POST /api/projects/:id/agents: inline roles spawn a team without a stored template (Fleet P5-5)', async () => {
  const { db } = openDb(':memory:')
  const { programDir, configPath, envPath } = fixture()
  const config = loadConfig(configPath)
  const app = await build(db, config, authUser, configPath, envPath)

  // "worker × 2" from the projects UI: one brain + two devs, no reviewer.
  const res = await app.inject({
    method: 'POST',
    url: '/api/projects/demo/agents',
    payload: { roles: { brain: 1, dev: 2, reviewer: 0 } },
  })

  assert.equal(res.statusCode, 201, res.body)
  const json = res.json<{ template: string; agents: Array<{ id: string; role: string }> }>()
  assert.equal(json.template, 'inline')
  assert.deepEqual(json.agents.map((a) => a.id), ['demo-brain-1', 'demo-dev-1', 'demo-dev-2'])
  assert.deepEqual(json.agents.map((a) => a.role), ['brain', 'dev', 'dev'])
  assert.equal(config.agents['demo-reviewer-1'], undefined, 'a zero role spawns nothing')
  assert.equal(config.agents['demo-dev-2']?.projectId, 'demo')
  assert.match(readFileSync(join(programDir, 'agents', 'demo-dev-2', 'fleet.md'), 'utf8'), /demo-dev-2/)
})

test('POST /api/projects/:id/agents: template and inline roles are mutually exclusive; neither is refused', async () => {
  const { db } = openDb(':memory:')
  const { configPath, envPath } = fixture()
  const config = loadConfig(configPath)
  const app = await build(db, config, authUser, configPath, envPath)

  const both = await app.inject({ method: 'POST', url: '/api/projects/demo/agents', payload: { template: 'three-piece', roles: { dev: 1 } } })
  assert.equal(both.statusCode, 400)

  const neither = await app.inject({ method: 'POST', url: '/api/projects/demo/agents', payload: {} })
  assert.equal(neither.statusCode, 400)
})

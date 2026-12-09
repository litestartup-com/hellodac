import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { BUILTIN_TEMPLATES } from '../config.js'
import {
  applyProjectNew,
  boardRoleFor,
  buildClients,
  parseProjectNewArgs,
  planProjectNew,
  resolveTemplate,
  type ProjectNewClients,
  type ProjectNewEnv,
  type ProjectNewPlan,
} from './project.js'

/**
 * Fleet P5-6 (kit CLI `dacfleet project new`) coverage:
 * arg parsing (positive + negative, acceptance ④), the board-role mapping, the plan expansion,
 * template resolution, and the idempotent apply (acceptance ③). The live HTTP clients and `main`
 * (a process.exit shell) stay outside unit-test scope, the same as `cli/node`.
 */

const newArgs = (over: Partial<Parameters<typeof planProjectNew>[0]> = {}): Parameters<typeof planProjectNew>[0] => ({
  id: 'demo',
  name: 'Demo program',
  boardId: 'demo',
  giteaOrg: 'dev',
  programDir: '/srv/fleet/programs/demo',
  template: 'three-piece',
  ...over,
})

/** The built-in three-piece (the canonical team), non-optional for the plan tests. */
const THREE_PIECE = BUILTIN_TEMPLATES['three-piece'] ?? { id: 'three-piece', roles: { brain: 1, dev: 1, reviewer: 1 } }

// ---- arg parsing ------------------------------------------------------------------------------

test('P5-6 args: a full invocation parses to every field', () => {
  const parsed = parseProjectNewArgs([
    'new',
    'demo',
    '--name',
    'Demo program',
    '--org',
    'dev',
    '--dir',
    '/srv/fleet/programs/demo',
    '--board',
    'demo-board',
    '--template',
    'three-piece',
  ])
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.args, {
    id: 'demo',
    name: 'Demo program',
    boardId: 'demo-board',
    giteaOrg: 'dev',
    programDir: '/srv/fleet/programs/demo',
    template: 'three-piece',
  })
})

test('P5-6 args: --board and --template default to the id and "three-piece"', () => {
  const parsed = parseProjectNewArgs(['new', 'demo', '--name', 'Demo', '--org', 'dev', '--dir', '/srv/demo'])
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.args.boardId, 'demo')
  assert.equal(parsed.args.template, 'three-piece')
})

test('P5-6 args: missing the subcommand is a readable error (acceptance ④)', () => {
  const parsed = parseProjectNewArgs([])
  assert.equal(parsed.ok, false)
  if (parsed.ok) return
  assert.match(parsed.error, /first argument must be "new"/)
})

test('P5-6 args: a missing id is a readable error', () => {
  const parsed = parseProjectNewArgs(['new', '--name', 'Demo'])
  assert.equal(parsed.ok, false)
  if (parsed.ok) return
  assert.match(parsed.error, /missing <id>/)
})

test('P5-6 args: each required flag is reported when absent', () => {
  assert.match((parseProjectNewArgs(['new', 'demo', '--org', 'dev', '--dir', '/x']) as { error: string }).error, /--name/)
  assert.match((parseProjectNewArgs(['new', 'demo', '--name', 'D', '--dir', '/x']) as { error: string }).error, /--org/)
  assert.match((parseProjectNewArgs(['new', 'demo', '--name', 'D', '--org', 'dev']) as { error: string }).error, /--dir/)
})

test('P5-6 args: an unknown flag and a flag without a value are rejected', () => {
  const unknown = parseProjectNewArgs(['new', 'demo', '--name', 'D', '--org', 'dev', '--dir', '/x', '--nope', '1'])
  assert.equal(unknown.ok, false)
  if (unknown.ok) return
  assert.match(unknown.error, /unknown flag --nope/)

  const missingValue = parseProjectNewArgs(['new', 'demo', '--name', 'D', '--org', 'dev', '--dir'])
  assert.equal(missingValue.ok, false)
  if (missingValue.ok) return
  assert.match(missingValue.error, /flag --dir needs a value/)
})

// ---- role mapping -----------------------------------------------------------------------------

test('P5-6 roles: brain/reviewer map to member, dev to worker', () => {
  assert.equal(boardRoleFor('brain'), 'member')
  assert.equal(boardRoleFor('reviewer'), 'member')
  assert.equal(boardRoleFor('dev'), 'worker')
})

// ---- plan -------------------------------------------------------------------------------------

test('P5-6 plan: the built-in three-piece expands to brain-1/dev-1/reviewer-1', () => {
  const plan = planProjectNew(newArgs(), THREE_PIECE)
  assert.equal(plan.boardId, 'demo')
  assert.equal(plan.giteaOrg, 'dev')
  assert.deepEqual(
    plan.identities,
    [
      { id: 'demo-brain-1', teamRole: 'brain', boardRole: 'member' },
      { id: 'demo-dev-1', teamRole: 'dev', boardRole: 'worker' },
      { id: 'demo-reviewer-1', teamRole: 'reviewer', boardRole: 'member' },
    ],
  )
})

test('P5-6 plan: a dev-only template spawns two workers and no brain/reviewer', () => {
  const plan = planProjectNew(newArgs(), { id: 'devs', roles: { brain: 0, dev: 2, reviewer: 0 } })
  assert.deepEqual(
    plan.identities.map((i) => ({ id: i.id, boardRole: i.boardRole })),
    [
      { id: 'demo-dev-1', boardRole: 'worker' },
      { id: 'demo-dev-2', boardRole: 'worker' },
    ],
  )
})

test('P5-6 template resolution: built-in, custom, and unknown', () => {
  assert.equal(resolveTemplate('three-piece', undefined)?.id, 'three-piece')
  const custom = { duo: { id: 'duo', roles: { brain: 1, dev: 1, reviewer: 0 } } }
  assert.equal(resolveTemplate('duo', custom)?.id, 'duo')
  assert.equal(resolveTemplate('nope', custom), null)
})

// ---- apply (idempotent) ------------------------------------------------------------------------

/** A mock client that records every create and can be told which resources pre-exist. */
const mockClients = (existing: { board?: boolean; org?: boolean; identities?: Set<string>; project?: boolean; team?: boolean } = {}) => {
  const created = { boards: [] as string[], orgs: [] as string[], identities: [] as string[], projects: [] as string[], teams: [] as string[] }
  const clients: ProjectNewClients = {
    boardExists: async (id) => existing.board === true || created.boards.includes(id),
    createBoard: async (id) => {
      created.boards.push(id)
    },
    orgExists: async (org) => existing.org === true || created.orgs.includes(org),
    createOrg: async (org) => {
      created.orgs.push(org)
    },
    identityExists: async (id) => existing.identities?.has(id) === true || created.identities.includes(id),
    createIdentity: async (id) => {
      created.identities.push(id)
    },
    projectExists: async (id) => existing.project === true || created.projects.includes(id),
    createProject: async (project) => {
      created.projects.push(project.id)
    },
    teamExists: async (id) => existing.team === true || created.teams.includes(id),
    spawnTeam: async (id) => {
      created.teams.push(id)
    },
  }
  return { clients, created }
}

const plan = (): ProjectNewPlan => planProjectNew(newArgs(), THREE_PIECE)

test('P5-6 apply: a fresh run creates everything once', async () => {
  const { clients, created } = mockClients()
  const report = await applyProjectNew(clients, plan())
  assert.deepEqual(report, {
    board: 'created',
    org: 'created',
    identities: [
      { id: 'demo-brain-1', action: 'created' },
      { id: 'demo-dev-1', action: 'created' },
      { id: 'demo-reviewer-1', action: 'created' },
    ],
    project: 'created',
    team: 'spawned',
  })
  assert.deepEqual(created.boards, ['demo'])
  assert.deepEqual(created.orgs, ['dev'])
  assert.deepEqual(created.identities, ['demo-brain-1', 'demo-dev-1', 'demo-reviewer-1'])
  assert.deepEqual(created.projects, ['demo'])
  assert.deepEqual(created.teams, ['demo'])
})

test('P5-6 apply: a re-run over an existing program reports "exists" and creates nothing (acceptance ③)', async () => {
  const { clients, created } = mockClients({
    board: true,
    org: true,
    identities: new Set(['demo-brain-1', 'demo-dev-1', 'demo-reviewer-1']),
    project: true,
    team: true,
  })
  const report = await applyProjectNew(clients, plan())
  assert.deepEqual(report, {
    board: 'exists',
    org: 'exists',
    identities: [
      { id: 'demo-brain-1', action: 'exists' },
      { id: 'demo-dev-1', action: 'exists' },
      { id: 'demo-reviewer-1', action: 'exists' },
    ],
    project: 'exists',
    team: 'exists',
  })
  assert.deepEqual(created, { boards: [], orgs: [], identities: [], projects: [], teams: [] })
})

test('P5-6 apply: a partial run resumes the missing steps only', async () => {
  const { clients, created } = mockClients({ board: true, org: true })
  const report = await applyProjectNew(clients, plan())
  assert.equal(report.board, 'exists')
  assert.equal(report.org, 'exists')
  assert.equal(report.project, 'created')
  assert.equal(report.team, 'spawned')
  assert.deepEqual(created.boards, [])
  assert.deepEqual(created.orgs, [])
  assert.deepEqual(created.identities, ['demo-brain-1', 'demo-dev-1', 'demo-reviewer-1'])
  assert.deepEqual(created.projects, ['demo'])
  assert.deepEqual(created.teams, ['demo'])
})

// ---- live HTTP clients: the CSRF double-submit round-trip --------------------------------------

/** Parse a `Cookie:` request header back into a name -> value map (for the mock gate below). */
const parseCookies = (header: string | undefined): Record<string, string> =>
  Object.fromEntries(
    (header ?? '')
      .split(';')
      .map((p) => p.trim())
      .filter((p) => p !== '')
      .map((p) => {
        const i = p.indexOf('=')
        return i < 0 ? [p, ''] : [p.slice(0, i), p.slice(i + 1)]
      }),
  )

/**
 * A manager-shaped HTTP server that enforces the REAL gate: `POST /api/login` issues `mgr_sid` + `dac_csrf`,
 * and every non-GET business route 403s (`csrf_token_missing_or_mismatch`) unless the request carries both the
 * `dac_csrf` cookie and a matching `X-CSRF-Token` header — the same contract as `makeCsrfHook` (src/routes/auth.ts).
 */
const csrfManager = (): { server: Server; url: () => string; hits: () => Record<string, number> } => {
  const hits: Record<string, number> = {}
  const csrf = 'csrf-live-test'
  const server = createServer((req, res) => {
    const url = (req.url ?? '').split('?')[0] ?? ''
    const method = req.method ?? 'GET'
    const cookies = parseCookies(req.headers.cookie)
    const headerToken = req.headers['x-csrf-token']
    const csrfToken = Array.isArray(headerToken) ? headerToken[0] : headerToken

    if (method === 'POST' && url === '/api/login') {
      hits.login = (hits.login ?? 0) + 1
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': [`dac_csrf=${csrf}; Path=/; SameSite=Lax`, `mgr_sid=sid-live-test; Path=/; HttpOnly; SameSite=Lax`],
      })
      res.end(JSON.stringify({ ok: true, username: 'admin', mustChangePassword: false }))
      return
    }

    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      if (cookies['dac_csrf'] !== csrf || csrfToken !== csrf) {
        hits.csrf_403 = (hits.csrf_403 ?? 0) + 1
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'csrf_token_missing_or_mismatch' }))
        return
      }
    }

    if (method === 'POST' && url === '/api/projects') {
      hits.create_project = (hits.create_project ?? 0) + 1
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'demo' }))
      return
    }
    if (method === 'POST' && /^\/api\/projects\/[^/]+\/agents$/.test(url)) {
      hits.spawn_team = (hits.spawn_team ?? 0) + 1
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not_found' }))
  })
  return {
    server,
    url: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hits: () => hits,
  }
}

const start = async (server: Server): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })

const stop = async (server: Server): Promise<void> =>
  new Promise((resolve) => server.close(() => resolve()))

const liveEnv = (over: Partial<ProjectNewEnv> = {}): ProjectNewEnv => ({
  // board/gitea endpoints are never called by the manager-side tests below; placeholders are enough.
  kanbanServer: 'http://127.0.0.1:1',
  kanbanAdminKey: 'unused',
  kanbanInsecure: true,
  giteaUrl: 'http://127.0.0.1:1',
  giteaToken: 'unused',
  giteaInsecure: true,
  managerUrl: 'http://127.0.0.1:1',
  managerUser: 'admin',
  managerPass: 'pw',
  managerInsecure: true,
  ...over,
})

test('P5-6 live clients: manager login captures dac_csrf and the non-GET writes carry it back (no 403)', async () => {
  const { server, url, hits } = csrfManager()
  await start(server)
  try {
    const clients = buildClients(liveEnv({ managerUrl: url() }))
    // POST /api/projects and POST /api/projects/:id/agents both go through the CSRF gate and succeed.
    await clients.createProject({ id: 'demo', name: 'Demo', boardId: 'demo', giteaOrg: 'dev', programDir: '/x' })
    await clients.spawnTeam('demo', 'three-piece')
    assert.equal(hits().login, 1, 'login runs once and is cached')
    assert.equal(hits().create_project, 1)
    assert.equal(hits().spawn_team, 1)
    assert.equal(hits().csrf_403 ?? 0, 0, 'no write was rejected by the CSRF gate')
  } finally {
    await stop(server)
  }
})

test('P5-6 live clients (negative): a session cookie alone still 403s — dac_csrf + X-CSRF-Token are mandatory', async () => {
  const { server, url, hits } = csrfManager()
  await start(server)
  try {
    // The old defect: mgr_sid only, no dac_csrf cookie, no X-CSRF-Token header. The gate must refuse it.
    const onlySid = await fetch(`${url()}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'mgr_sid=sid-live-test' },
      body: JSON.stringify({ id: 'demo' }),
    })
    assert.equal(onlySid.status, 403)
    assert.equal(((await onlySid.json()) as { error?: string }).error, 'csrf_token_missing_or_mismatch')

    // No credentials at all — also refused (proves the gate is real, not just a cookie-presence check).
    const bare = await fetch(`${url()}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'demo' }),
    })
    assert.equal(bare.status, 403)
    assert.equal(hits().csrf_403, 2)
  } finally {
    await stop(server)
  }
})

/**
 * A board-v2-shaped server enforcing the identity duplicate contract: `POST /api/identities` 200s on the
 * first write, then 403s `{error:"rejected", detail:"identity 'x' already exists"}` on a repeat — exactly
 * the shape `create_identity` produces in the kanban engine (`src/../kanban/server.py`).
 */
const boardIdentityServer = (): { server: Server; url: () => string } => {
  const created = new Set<string>()
  const server = createServer((req, res) => {
    if (req.method === 'POST' && (req.url ?? '').split('?')[0] === '/api/identities') {
      let raw = ''
      req.on('data', (chunk: Buffer) => {
        raw += chunk.toString('utf8')
      })
      req.on('end', () => {
        const body = JSON.parse(raw === '' ? '{}' : raw) as { name?: string }
        const name = body.name ?? ''
        if (created.has(name)) {
          res.writeHead(403, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'rejected', detail: `identity '${name}' already exists` }))
          return
        }
        created.add(name)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, id: name, type: 'agent', key: 'kk_plain_once' }))
      })
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not_found' }))
  })
  return { server, url: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

test('P5-6 live clients: identity re-run swallows the board 403 already-exists (idempotent, acceptance ③)', async () => {
  const { server, url } = boardIdentityServer()
  await start(server)
  try {
    const clients = buildClients(liveEnv({ kanbanServer: url() }))
    // First write creates; the repeat hits the 403 duplicate and must be swallowed, not thrown.
    await clients.createIdentity('demo-brain-1', 'demo', 'member')
    await clients.createIdentity('demo-brain-1', 'demo', 'member')

    // Negative control: the board really does refuse the duplicate (so the swallow above is not vacuous).
    const dup = await fetch(`${url()}/api/identities`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'demo-brain-1' }),
    })
    assert.equal(dup.status, 403)
    const dupBody = (await dup.json()) as { error?: string; detail?: string }
    assert.equal(dupBody.error, 'rejected')
    assert.match(dupBody.detail ?? '', /already exists/)
  } finally {
    await stop(server)
  }
})

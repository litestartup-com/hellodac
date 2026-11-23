/**
 * Fleet P5-6: the kit CLI — `dacfleet project new`.
 *
 * One command turns "create a program" from a hand-edited YAML + board + Gitea dance into a single
 * idempotent pass. P5-3 (`POST /api/projects`) deliberately left the external side effects to the
 * kit: the manager owns the declaration, the kit owns the creation. This command performs them in
 * order (acceptance ①):
 *
 *   1. board.add       — create the kanban board (one board = one program, GLOSSARY §1)
 *   2. Gitea org       — create the organisation that hosts this program's repositories
 *   3. identity + key  — sign the team: one board identity (and its api key) per spawned agent,
 *                        authorised into the board with the team role's board role
 *   4. project + team  — `POST /api/projects` (P5-3) then `POST /api/projects/:id/agents` (P5-4)
 *
 * Idempotent (acceptance ③): every step is an "ensure" — it checks whether the resource already
 * exists and skips the write when it does, so re-running never errors and never double-creates.
 * Missing or unknown arguments fail with a readable message and exit code 2 (acceptance ④).
 *
 * Credentials come from the environment (never argv, never written to disk):
 *   KANBAN_SERVER / KANBAN_ADMIN_KEY        board API + a global-admin key (board.add / identity)
 *   GITEA_URL / GITEA_TOKEN                 Gitea API + an admin token (org creation)
 *   MANAGER_URL / MANAGER_USER / MANAGER_PASS   manager API (POST /api/projects, :id/agents)
 *   KANBAN_INSECURE=1 / GITEA_INSECURE=1 / MANAGER_INSECURE=1   allow self-signed TLS (the pilot)
 *
 * Pure functions are exported for tests; `main` runs only when executed directly (the same pattern
 * as `node.ts` / `setup.ts`).
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { pathToFileURL } from 'node:url'
import { BUILTIN_TEMPLATES, loadConfig, type ResolvedTeamTemplate, type TeamRole } from '../config.js'
import { scaffoldProject, type SkeletonFile } from '../scaffold.js'

// ---- arguments -------------------------------------------------------------------------------

export interface ProjectNewArgs {
  /** The project id. It is also the kanban board id and the Gitea org's program key (GLOSSARY §1). */
  id: string
  name: string
  boardId: string
  giteaOrg: string
  programDir: string
  template: string
}

export type ParsedArgs = { ok: true; args: ProjectNewArgs } | { ok: false; error: string }

export const USAGE =
  'usage: dacfleet project new <id> --name <name> --org <gitea-org> --dir <program-dir> [--board <board-id>] [--template <template-id>]'

const FLAGS = ['name', 'org', 'dir', 'board', 'template'] as const

/**
 * Parse `argv` for the `new` subcommand (argv[0] is the subcommand name). Required: the id plus
 * `--name`, `--org`, `--dir`; `--board` defaults to the id (1:1:1:1), `--template` to "three-piece".
 * A missing/unknown argument yields a readable `error` (acceptance ④), not a throw.
 */
export const parseProjectNewArgs = (argv: string[]): ParsedArgs => {
  const sub = argv[0]
  if (sub !== 'new') {
    return { ok: false, error: `the first argument must be "new" (got ${sub === undefined ? 'nothing' : JSON.stringify(sub)})` }
  }
  const rest = argv.slice(1)
  const id = rest[0]
  if (id === undefined || id === '' || id.startsWith('--')) {
    return { ok: false, error: 'missing <id> (the project id; it is also the board id)' }
  }

  const flags: Record<string, string> = {}
  for (let i = 1; i < rest.length; i += 1) {
    const token = rest[i]
    if (token === undefined || !token.startsWith('--')) {
      return { ok: false, error: `unexpected argument ${JSON.stringify(token)} (flags are --${FLAGS.join('/--')})` }
    }
    const key = token.slice(2)
    const value = rest[i + 1]
    if (value === undefined || value.startsWith('--')) {
      return { ok: false, error: `flag --${key} needs a value` }
    }
    flags[key] = value
    i += 1
  }

  for (const key of Object.keys(flags)) {
    if (!(FLAGS as readonly string[]).includes(key)) {
      return { ok: false, error: `unknown flag --${key}` }
    }
  }

  const name = flags.name ?? ''
  const giteaOrg = flags.org ?? ''
  const programDir = flags.dir ?? ''
  if (name === '') return { ok: false, error: 'missing required flag --name <display name>' }
  if (giteaOrg === '') return { ok: false, error: 'missing required flag --org <gitea-org>' }
  if (programDir === '') return { ok: false, error: 'missing required flag --dir <program-dir>' }

  return {
    ok: true,
    args: { id, name, boardId: flags.board ?? id, giteaOrg, programDir, template: flags.template ?? 'three-piece' },
  }
}

// ---- planning (pure) --------------------------------------------------------------------------

/** The team roles a template may declare, in the stable spawn order (brain first) — matches P5-4. */
export const ROLE_ORDER: readonly TeamRole[] = ['brain', 'dev', 'reviewer']

/** The board role each team role is authorised with (brain/reviewer = member, dev = worker). */
export const boardRoleFor = (teamRole: TeamRole): 'member' | 'worker' =>
  teamRole === 'dev' ? 'worker' : 'member'

export interface PlannedIdentity {
  id: string
  teamRole: TeamRole
  boardRole: 'member' | 'worker'
}

export interface ProjectNewPlan {
  boardId: string
  boardName: string
  giteaOrg: string
  identities: PlannedIdentity[]
  project: { id: string; name: string; boardId: string; giteaOrg: string; programDir: string }
  template: string
}

/**
 * Expand a team template into the full creation plan. The identity ids are exactly the agent ids
 * P5-4 will spawn (`<id>-<role>-<n>`), so the board identities line up with the spawned nodes.
 */
export const planProjectNew = (args: ProjectNewArgs, template: ResolvedTeamTemplate): ProjectNewPlan => {
  const identities: PlannedIdentity[] = []
  for (const role of ROLE_ORDER) {
    const count = template.roles[role] ?? 0
    for (let n = 1; n <= count; n += 1) {
      identities.push({ id: `${args.id}-${role}-${n}`, teamRole: role, boardRole: boardRoleFor(role) })
    }
  }
  return {
    boardId: args.boardId,
    boardName: args.name,
    giteaOrg: args.giteaOrg,
    identities,
    project: {
      id: args.id,
      name: args.name,
      boardId: args.boardId,
      giteaOrg: args.giteaOrg,
      programDir: args.programDir,
    },
    template: args.template,
  }
}

/** Resolve a template id against the built-ins plus a `templates:` map (the manager config's). */
export const resolveTemplate = (
  templateId: string,
  custom: Record<string, ResolvedTeamTemplate> | undefined,
): ResolvedTeamTemplate | null => ({ ...BUILTIN_TEMPLATES, ...(custom ?? {}) })[templateId] ?? null

// ---- apply (idempotent orchestration) ---------------------------------------------------------

export interface ProjectNewClients {
  boardExists: (boardId: string) => Promise<boolean>
  createBoard: (boardId: string, name: string) => Promise<void>
  orgExists: (org: string) => Promise<boolean>
  createOrg: (org: string) => Promise<void>
  identityExists: (identityId: string) => Promise<boolean>
  createIdentity: (identityId: string, boardId: string, boardRole: string) => Promise<void>
  projectExists: (projectId: string) => Promise<boolean>
  createProject: (project: ProjectNewPlan['project']) => Promise<void>
  teamExists: (projectId: string) => Promise<boolean>
  spawnTeam: (projectId: string, template: string) => Promise<void>
}

export interface ProjectNewReport {
  board: 'created' | 'exists'
  org: 'created' | 'exists'
  identities: Array<{ id: string; action: 'created' | 'exists' }>
  project: 'created' | 'exists'
  team: 'spawned' | 'exists'
}

const ensure = async <C extends string>(exists: boolean, create: () => Promise<void>, created: C): Promise<C | 'exists'> => {
  if (exists) return 'exists'
  await create()
  return created
}

/**
 * Run the plan against the clients, one ensure-step at a time. Every write is guarded by its own
 * existence check, so a re-run skips everything it already did and never double-creates.
 */
export const applyProjectNew = async (clients: ProjectNewClients, plan: ProjectNewPlan): Promise<ProjectNewReport> => {
  const board = await ensure(await clients.boardExists(plan.boardId), () => clients.createBoard(plan.boardId, plan.boardName), 'created')
  const org = await ensure(await clients.orgExists(plan.giteaOrg), () => clients.createOrg(plan.giteaOrg), 'created')

  const identities: ProjectNewReport['identities'] = []
  for (const identity of plan.identities) {
    const action = await ensure(await clients.identityExists(identity.id), () => clients.createIdentity(identity.id, plan.boardId, identity.boardRole), 'created')
    identities.push({ id: identity.id, action })
  }

  const project = await ensure(await clients.projectExists(plan.project.id), () => clients.createProject(plan.project), 'created')
  const team = await ensure(await clients.teamExists(plan.project.id), () => clients.spawnTeam(plan.project.id, plan.template), 'spawned')

  return { board, org, identities, project, team }
}

// ---- live HTTP clients ------------------------------------------------------------------------

export interface ProjectNewEnv {
  kanbanServer: string
  kanbanAdminKey: string
  kanbanInsecure: boolean
  giteaUrl: string
  giteaToken: string
  giteaInsecure: boolean
  managerUrl: string
  managerUser: string
  managerPass: string
  managerInsecure: boolean
}

interface HttpResult {
  status: number
  body: unknown
  setCookies: string[]
}

/** A minimal JSON HTTP client over the stdlib request modules (so self-signed TLS is controllable). */
const httpJson =
  (base: string, insecure: boolean, headers: Record<string, string>) =>
  (method: string, path: string, body?: unknown): Promise<HttpResult> =>
    new Promise<HttpResult>((resolve, reject) => {
      const url = new URL(path, base)
      const payload = body === undefined ? null : JSON.stringify(body)
      const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
        url,
        {
          method,
          headers: { ...headers, ...(payload === null ? {} : { 'content-type': 'application/json' }) },
          rejectUnauthorized: !insecure,
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let parsed: unknown = text
            if (text !== '') {
              try {
                parsed = JSON.parse(text)
              } catch {
                parsed = text
              }
            }
            resolve({ status: res.statusCode ?? 0, body: parsed, setCookies: res.headers['set-cookie'] ?? [] })
          })
        },
      )
      req.on('error', reject)
      if (payload !== null) req.write(payload)
      req.end()
    })

const errorOf = (body: unknown): string =>
  typeof body === 'object' && body !== null ? String((body as { error?: string }).error ?? '') : ''

/** The board v2 rejection shape keeps the meaningful message in `detail` — `POST /api/identities`
 * answers a duplicate with `{error:"rejected", detail:"identity 'x' already exists"}`, so `error`
 * alone is just "rejected" and hides the duplicate signal. */
const detailOf = (body: unknown): string =>
  typeof body === 'object' && body !== null ? String((body as { detail?: string }).detail ?? '') : ''

/** Build the live clients from the environment. The "already exists" rejections are swallowed so a
 * re-run stays idempotent even where no cheap read endpoint exists (board identities / project). */
export const buildClients = (env: ProjectNewEnv): ProjectNewClients => {
  const board = httpJson(env.kanbanServer, env.kanbanInsecure, { 'x-api-key': env.kanbanAdminKey })
  const gitea = httpJson(env.giteaUrl, env.giteaInsecure, { authorization: `token ${env.giteaToken}` })

  let cookieHeader: string | null = null
  let csrfToken: string | null = null
  const managerLogin = async (): Promise<void> => {
    if (cookieHeader !== null && csrfToken !== null) return
    const res = await httpJson(env.managerUrl, env.managerInsecure, {})('POST', '/api/login', {
      username: env.managerUser,
      password: env.managerPass,
    })
    if (res.status !== 200) throw new Error(`manager login failed: HTTP ${res.status} ${JSON.stringify(res.body)}`)
    const sid = res.setCookies.find((c) => c.startsWith('mgr_sid='))
    if (sid === undefined) throw new Error('manager login returned no session cookie')
    // Keep every login cookie (mgr_sid AND dac_csrf), not just the session: the manager's site-wide
    // makeCsrfHook rejects any non-GET request unless it carries a `dac_csrf` cookie whose value equals
    // the `X-CSRF-Token` header (double submit). Capturing only mgr_sid made POST /api/projects and
    // POST /api/projects/:id/agents fail with 403 csrf_token_missing_or_mismatch.
    const cookie = res.setCookies.map((c) => c.split(';')[0]).join('; ')
    if (cookie === '') throw new Error('manager login returned an empty session cookie')
    const csrfLine = res.setCookies.find((c) => c.startsWith('dac_csrf='))
    const csrf = csrfLine === undefined ? '' : (csrfLine.split(';')[0] ?? '').slice('dac_csrf='.length)
    if (csrf === '') throw new Error('manager login returned no CSRF cookie (dac_csrf)')
    cookieHeader = cookie
    csrfToken = csrf
  }
  const manager = async (method: string, path: string, body?: unknown): Promise<HttpResult> => {
    await managerLogin()
    const headers: Record<string, string> = cookieHeader === null ? {} : { cookie: cookieHeader }
    // The CSRF hook only gates non-GET; echo the token back there (GET/HEAD/OPTIONS stay untouched).
    if (csrfToken !== null && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      headers['x-csrf-token'] = csrfToken
    }
    return httpJson(env.managerUrl, env.managerInsecure, headers)(method, path, body)
  }

  return {
    boardExists: async (boardId) => {
      const res = await board('GET', '/api/boards')
      if (res.status !== 200) return false
      const boards = (res.body as { boards?: Array<{ id: string }> }).boards ?? []
      return boards.some((b) => b.id === boardId)
    },
    createBoard: async (boardId, name) => {
      const res = await board('POST', `/api/boards/${boardId}/ops`, {
        op: 'board.add',
        ref: boardId,
        fields: { id: boardId, name },
        base_seq: 0,
      })
      if (res.status !== 200) throw new Error(`board.add failed: HTTP ${res.status} ${JSON.stringify(res.body)}`)
    },
    orgExists: async (org) => {
      const res = await gitea('GET', `/api/v1/orgs/${org}`)
      return res.status === 200
    },
    createOrg: async (org) => {
      const res = await gitea('POST', '/api/v1/orgs', { username: org })
      // 201 created / 422 already exists (Gitea returns 422 for a taken org name).
      if (res.status !== 201 && res.status !== 422) {
        throw new Error(`gitea org creation failed: HTTP ${res.status} ${JSON.stringify(res.body)}`)
      }
    },
    identityExists: async () => false,
    createIdentity: async (identityId, boardId, boardRole) => {
      const res = await board('POST', '/api/identities', {
        name: identityId,
        type: 'agent',
        role: boardRole,
        board: boardId,
      })
      if (res.status === 200) return
      // Re-run idempotency (acceptance ③): a duplicate identity is a 403 whose `detail` (not `error`)
      // carries "already exists" — swallow exactly that so a re-run never throws at the identity step.
      if (res.status === 403 && detailOf(res.body).includes('already exists')) return
      throw new Error(`identity creation failed: HTTP ${res.status} ${JSON.stringify(res.body)}`)
    },
    projectExists: async () => false,
    createProject: async (project) => {
      const res = await manager('POST', '/api/projects', {
        id: project.id,
        name: project.name,
        board_id: project.boardId,
        gitea_org: project.giteaOrg,
        program_dir: project.programDir,
      })
      if (res.status === 201) return
      if (res.status === 409 && errorOf(res.body) === 'duplicate_project') return
      throw new Error(`project creation failed: HTTP ${res.status} ${JSON.stringify(res.body)}`)
    },
    teamExists: async () => false,
    spawnTeam: async (projectId, template) => {
      const res = await manager('POST', `/api/projects/${projectId}/agents`, { template })
      if (res.status === 201) return
      if (res.status === 409 && errorOf(res.body) === 'duplicate_agent') return
      throw new Error(`team spawn failed: HTTP ${res.status} ${JSON.stringify(res.body)}`)
    },
  }
}

const envFromProcess = (): ProjectNewEnv => ({
  kanbanServer: process.env.KANBAN_SERVER ?? 'https://board.fleet.local:8443',
  kanbanAdminKey: process.env.KANBAN_ADMIN_KEY ?? '',
  kanbanInsecure: process.env.KANBAN_INSECURE === '1',
  giteaUrl: process.env.GITEA_URL ?? 'https://gitea.fleet.local:8443',
  giteaToken: process.env.GITEA_TOKEN ?? '',
  giteaInsecure: process.env.GITEA_INSECURE === '1',
  managerUrl: process.env.MANAGER_URL ?? 'http://127.0.0.1:8080',
  managerUser: process.env.MANAGER_USER ?? '',
  managerPass: process.env.MANAGER_PASS ?? '',
  managerInsecure: process.env.MANAGER_INSECURE === '1',
})

// ---- main -------------------------------------------------------------------------------------

const printReport = (report: ProjectNewReport): void => {
  console.log(`board:      ${report.board}`)
  console.log(`gitea org: ${report.org}`)
  for (const identity of report.identities) {
    console.log(`identity:   ${identity.id} (${identity.action})`)
  }
  console.log(`project:    ${report.project}`)
  console.log(`team:       ${report.team}`)

}

const main = async (): Promise<void> => {
  const parsed = parseProjectNewArgs(process.argv.slice(2))
  if (!parsed.ok) {
    console.error(`${parsed.error}\n\n${USAGE}`)
    process.exit(2)
  }
  const args = parsed.args

  let custom: Record<string, ResolvedTeamTemplate> | undefined
  try {
    custom = loadConfig().templates
  } catch {
    custom = undefined // the built-in "three-piece" still works without a readable config
  }
  const template = resolveTemplate(args.template, custom)
  if (template === null) {
    console.error(`unknown template "${args.template}" (built-ins: ${Object.keys(BUILTIN_TEMPLATES).join(', ')})`)
    process.exit(2)
  }

  const env = envFromProcess()
  if (env.kanbanAdminKey === '') {
    console.error('missing KANBAN_ADMIN_KEY (a global-admin board key, needed for board.add and identity signing)')
    process.exit(2)
  }
  if (env.giteaToken === '') {
    console.error('missing GITEA_TOKEN (an admin token, needed for the Gitea org creation)')
    process.exit(2)
  }
  if (env.managerUser === '' || env.managerPass === '') {
    console.error('missing MANAGER_USER / MANAGER_PASS (the manager login for POST /api/projects)')
    process.exit(2)
  }

  const plan = planProjectNew(args, template)
  const report = await applyProjectNew(buildClients(env), plan)
  printReport(report)

  // Fleet R6: give the new project its governance skeleton (context, rules, role runbooks, skills
  // pins, card template, duty-call rules). create-if-missing, so a re-run never clobbers content.
  const skeleton = writeSkeleton(
    args.programDir,
    scaffoldProject({
      id: args.id,
      name: args.name,
      giteaOrg: args.giteaOrg,
      boardId: args.boardId,
      boardUrl: null,
      template: args.template,
    }),
  )
  console.log(`skeleton:   ${skeleton.written.length} file(s) written into ${args.programDir}` +
    (skeleton.skipped.length > 0 ? ` (${skeleton.skipped.length} kept)` : ''))
}

/**
 * Fleet R6: write the project skeleton into the program directory. Every file is create-if-missing,
 * so re-running `project new` on an existing project never clobbers what the team wrote.
 */
export const writeSkeleton = (
  programDir: string,
  files: SkeletonFile[],
  deps: { mkdir: (path: string) => void; write: (path: string, content: string) => void; exists: (path: string) => boolean } = {
    mkdir: (path) => mkdirSync(path, { recursive: true }),
    write: (path, content) => writeFileSync(path, content, 'utf8'),
    exists: (path) => existsSync(path),
  },
): { written: string[]; skipped: string[] } => {
  const written: string[] = []
  const skipped: string[] = []
  for (const file of files) {
    const target = join(programDir, file.path)
    if (file.mode === 'create-if-missing' && deps.exists(target)) {
      skipped.push(file.path)
      continue
    }
    deps.mkdir(dirname(target))
    deps.write(target, file.content)
    written.push(file.path)
  }
  return { written, skipped }
}

const isDirect = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isDirect) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}

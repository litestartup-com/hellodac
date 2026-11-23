/**
 * Fleet P5-4: spawning a project team from a team template -- the manager-side half of
 * `POST /api/projects/:id/agents`.
 *
 * A team template (P5-2) declares how many agents of each role a project needs. This module turns
 * that declaration into a batch of concrete agents: one node (an endpoint + spawn spec) and one
 * agent (workspace + team role + project binding) per role instance, all written into the source of
 * truth (`manager.config.yaml` + `.env`) in one atomic pass, then hot-swapped into the in-memory
 * config. The derived state (DB mirror, fleet.md, node start) is the caller's job through the one
 * reconcile entry -- the same split as `applyProject` (P5-3) and the services editor.
 *
 * Identity (acceptance ① "身份自动签发") is the node's gateway key: generated here, written into
 * `.env` as `GW_KEY_<NODE>`, and wired into the endpoint as `key_ref` / `sandbox_key_ref` -- the same
 * `apigw-…` secret `POST /api/nodes` issues for a container/remote node.
 *
 * Scope: the spawn targets the fleet's container (docker) and remote (agent) node forms -- the two
 * "start a node somewhere" shapes the team spawn exists for ("节点容器" in acceptance ②). The bare-
 * metal same-host `process` form stays with `POST /api/nodes`: it needs the manager's local DSH
 * profile + node home (a single-host concern), and a team spawn does not run there.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type {
  AppConfig,
  ResolvedAgent,
  ResolvedEndpoint,
  ResolvedProject,
  ResolvedSpawnSpec,
  ResolvedTeamTemplate,
  TeamRole,
} from '../config.js'
import { mutateYamlFile, withConfigLock, writeFileAtomic } from '../config-store.js'
import { defaultDshVersion, GATEWAY_REF } from '../dsh-matrix.js'
import { mergeEnv } from '../cli/setup.js'

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type SpawnRunner = 'docker' | 'agent'

/** The runtime knobs of a spawn (the batched `POST /api/nodes` runtime surface, container/remote forms). */
export interface ProjectAgentsRuntime {
  runner: SpawnRunner
  /** runner=agent only: the node-agent id that hosts the node. */
  host?: string
  /** runner=agent only: the remote facade url (e.g. http://10.0.0.7:3081). */
  url?: string
  /** Optional DSH version pin; an unknown version is refused by resolvePair in the route. */
  dshVersion?: string
  /** First port to allocate from (tests pin it; default 3090 like `POST /api/nodes`). */
  portBase?: number
}

/** One planned agent: the complete contract of what a spawn writes, before any IO happens. */
export interface PlannedAgent {
  id: string
  name: string
  role: TeamRole
  workspace: string
  preset: string
  sandboxMode: SandboxMode
  keyRef: string
  key: string
  url: string
  sandboxBase: string
  port: number
  /** The snake_case spawn block written into yaml (matches `spawnSchema`). */
  spawnYaml: Record<string, unknown>
  /** The in-memory resolved endpoint, hot-swapped into `config.endpoints`. */
  endpoint: ResolvedEndpoint
  /** The in-memory resolved agent, hot-swapped into `config.agents`. */
  agent: ResolvedAgent
}

/** The team roles a template may declare, in a stable order (brain first). */
const ROLE_ORDER: readonly TeamRole[] = ['brain', 'dev', 'reviewer']

/** A node/agent id must be a valid node name (the same rule as `POST /api/nodes`). */
const NODE_NAME = /^[a-z0-9][a-z0-9_-]{0,30}$/

/** The ports already taken by the manager listener and every configured endpoint (same as provision). */
const usedPorts = (config: AppConfig): Set<number> => {
  const ports = new Set<number>([config.listen.port])
  for (const ep of Object.values(config.endpoints)) {
    try {
      ports.add(Number(new URL(ep.url).port))
    } catch {
      // a url that does not parse takes no part in the port-taken check
    }
  }
  return ports
}

/** A valid display name for a spawned agent: "<project name> <role> <n>". */
const displayName = (project: ResolvedProject, role: TeamRole, n: number): string =>
  `${project.name} ${role} ${n}`

/** The team role's workspace preset: a brain gets the brain template, everyone else the default. */
const presetFor = (role: TeamRole): string => (role === 'brain' ? 'brain' : 'standard')

/**
 * Fleet P5-9: the reviewer's sandbox is pinned read-only -- a review is a read of the repos plus a
 * verdict written back through the board API, never a code change, so the spawned node cannot push.
 * Brain/dev keep `workspace-write` (they author the code the reviewer only reads).
 */
const sandboxFor = (role: TeamRole): SandboxMode => (role === 'reviewer' ? 'read-only' : 'workspace-write')

/**
 * Plan the batch: expand the template's role → count map into one PlannedAgent per role instance,
 * allocating distinct ports and issuing each node its identity (gateway key). Pure apart from the
 * random key source (`makeKey`, injectable in tests) -- no filesystem or DB.
 */
export const planProjectAgents = (
  config: AppConfig,
  project: ResolvedProject,
  template: ResolvedTeamTemplate,
  runtime: ProjectAgentsRuntime,
  makeKey: (id: string) => string = () => `apigw-${randomBytes(24).toString('hex')}`,
): PlannedAgent[] => {
  const used = usedPorts(config)
  let cursor = runtime.portBase ?? 3090
  while (used.has(cursor)) cursor += 1
  const nextPort = (): number => {
    const port = cursor
    used.add(port)
    while (used.has(cursor)) cursor += 1
    return port
  }

  const dshVersion = runtime.dshVersion ?? defaultDshVersion()
  const gatewayRef = GATEWAY_REF

  const plans: PlannedAgent[] = []
  for (const role of ROLE_ORDER) {
    const count = template.roles[role] ?? 0
    for (let n = 1; n <= count; n += 1) {
      const id = `${project.id}-${role}-${n}`
      if (!NODE_NAME.test(id)) {
        throw new Error(`agent id "${id}" is not a valid node name (lowercase letters/digits/_/-, ≤ 31 chars)`)
      }
      const port = nextPort()
      const keyRef = `GW_KEY_${id.toUpperCase().replace(/-/g, '_')}`
      const key = makeKey(id)
      const workspace = join(project.programDir, 'agents', id)

      let url: string
      let sandboxBase: string
      let spawnYaml: Record<string, unknown>
      let spawn: ResolvedSpawnSpec
      if (runtime.runner === 'docker') {
        url = `http://node-${id}:${port}`
        sandboxBase = `http://node-${id}:${port}/api-gw/v1`
        // `memory_limit_mb` is omitted (not null): dockerSpawnSchema only accepts a positive int or
        // absence, so an uncapped node writes nothing rather than a null that would fail the next boot.
        const dockerSpec = {
          image: runtime.dshVersion === undefined ? (process.env.DSH_NODE_IMAGE ?? `hellodac/dac-node:${defaultDshVersion()}`) : `hellodac/dac-node:${dshVersion}`,
          network: 'dac-hive',
          port,
          host_volumes: { [deriveHostWorkspace(config, id, workspace)]: workspace },
          named_volumes: { [`dac-${id}`]: '/data' },
        }
        spawnYaml = {
          managed: true,
          runner: 'docker',
          ready_timeout_ms: 30_000,
          docker: dockerSpec,
          ...(runtime.dshVersion === undefined ? {} : { dsh_version: dshVersion, gateway_ref: gatewayRef }),
        }
        spawn = {
          managed: true,
          command: '',
          args: [],
          cwd: null,
          readyTimeoutMs: 30_000,
          detached: false,
          logFile: null,
          env: {},
          restart: { maxAttempts: 3, baseDelayMs: 1_000, maxDelayMs: 30_000 },
          runner: 'docker',
          host: null,
          docker: {
            image: dockerSpec.image,
            containerName: null,
            network: dockerSpec.network,
            port,
            hostVolumes: dockerSpec.host_volumes,
            namedVolumes: dockerSpec.named_volumes,
            memoryLimitMb: null,
          },
          ...(runtime.dshVersion === undefined ? {} : { dshVersion, gatewayRef }),
        }
      } else {
        const agentUrl = (runtime.url ?? '').replace(/\/+$/, '')
        url = agentUrl
        sandboxBase = `${agentUrl}/api-gw/v1`
        spawnYaml = {
          managed: true,
          runner: 'agent',
          host: runtime.host,
          args: ['--profile', id, '--port', String(port), '--no-open'],
          ready_timeout_ms: 120_000,
          ...(runtime.dshVersion === undefined ? {} : { dsh_version: dshVersion, gateway_ref: gatewayRef }),
        }
        spawn = {
          managed: true,
          command: '',
          args: ['--profile', id, '--port', String(port), '--no-open'],
          cwd: null,
          readyTimeoutMs: 120_000,
          detached: false,
          logFile: null,
          env: {},
          restart: { maxAttempts: 3, baseDelayMs: 1_000, maxDelayMs: 30_000 },
          runner: 'agent',
          host: runtime.host ?? null,
          docker: null,
          ...(runtime.dshVersion === undefined ? {} : { dshVersion, gatewayRef }),
        }
      }

      const endpoint: ResolvedEndpoint = {
        id,
        url,
        driver: 'apiproxy',
        prefix: '/api-gw/v1/proxy',
        key,
        sandboxBase,
        sandboxKey: key,
        spawn,
        access: null,
      }
      const agent: ResolvedAgent = {
        id,
        name: displayName(project, role, n),
        endpoint: id,
        // A remote agent's path stays verbatim (the same cross-machine pitfall provision guards).
        workspacePath: runtime.runner === 'agent' ? workspace : resolve(workspace),
        public: false,
        preset: presetFor(role),
        sandboxMode: sandboxFor(role),
        gitRemote: null,
        provider: null,
        model: null,
        projectId: project.id,
        role,
        validate: null,
      }
      plans.push({
        id,
        name: agent.name,
        role,
        workspace,
        preset: agent.preset ?? 'standard',
        sandboxMode: sandboxFor(role),
        keyRef,
        key,
        url,
        sandboxBase,
        port,
        spawnYaml,
        endpoint,
        agent,
      })
    }
  }
  return plans
}

/** Derive the host-side workspace prefix from an existing docker endpoint (the same fallback as provision). */
const deriveHostWorkspace = (config: AppConfig, nodeId: string, workspacePath: string): string => {
  const containerPath = workspacePath
  for (const ep of Object.values(config.endpoints)) {
    if (ep.spawn?.runner !== 'docker' || ep.spawn.docker === null) continue
    for (const [host, mounted] of Object.entries(ep.spawn.docker.hostVolumes)) {
      if (mounted.startsWith('/opt/dac/workspaces/')) {
        const tail = mounted.slice(mounted.lastIndexOf('/'))
        if (host.endsWith(tail)) return host.slice(0, -tail.length) + '/' + nodeId
        return host
      }
    }
  }
  return containerPath
}

/** The `endpoints.<id>` / `agents.<id>` entries a plan becomes (the file's own snake_case spelling). */
const mergePlanInto = (doc: import('yaml').Document, plans: PlannedAgent[]): void => {
  if (!doc.has('endpoints')) doc.set('endpoints', {})
  if (!doc.has('agents')) doc.set('agents', {})
  for (const p of plans) {
    doc.setIn(['endpoints', p.id], {
      url: p.url,
      driver: 'apiproxy',
      prefix: '/api-gw/v1/proxy',
      key_ref: p.keyRef,
      sandbox_base: p.sandboxBase,
      sandbox_key_ref: p.keyRef,
      spawn: p.spawnYaml,
    })
    doc.setIn(['agents', p.id], {
      name: p.name,
      endpoint: p.id,
      workspace: p.workspace,
      public: false,
      preset: p.preset,
      sandbox_mode: p.sandboxMode,
      project_id: p.agent.projectId,
      role: p.role,
    })
  }
}

export interface ApplyProjectAgentsDeps {
  config: AppConfig
  configPath: string
  envPath: string
  plans: PlannedAgent[]
}

export interface ApplyProjectAgentsResult {
  ok: boolean
  errors: string[]
  changed: boolean
}

/**
 * Write the planned batch into the truth source and hot-swap the in-memory config. The write is one
 * atomic `mutateYamlFile` (endpoints + agents together), the `.env` keys are merged first, and both
 * are rolled back on a failure -- `mutateYamlFile` restores the yaml itself, and the `.env` snapshot
 * restores the keys, so a rejected batch never stays half-written (acceptance ④).
 */
export const applyProjectAgents = async (deps: ApplyProjectAgentsDeps): Promise<ApplyProjectAgentsResult> => {
  const { config, configPath, envPath, plans } = deps
  return await withConfigLock(async () => {
    const yamlBefore = readFileSync(configPath, 'utf8')
    const envBefore = existsSync(envPath) ? readFileSync(envPath, 'utf8') : null
    const appliedEnv: string[] = []
    try {
      const envValues: Record<string, string> = {}
      const forceKeys: string[] = []
      for (const p of plans) {
        envValues[p.keyRef] = p.key
        forceKeys.push(p.keyRef)
        // The fresh key must be visible to the loader's key_ref check (validate:'full' re-runs
        // loadConfig, which reads the key from process.env -- the same env the boot dotenv fills).
        // It also makes the key live in the running process, matching "密钥自动跟上".
        process.env[p.keyRef] = p.key
        appliedEnv.push(p.keyRef)
      }
      if (forceKeys.length > 0) mergeEnv(envPath, envValues, forceKeys)

      mutateYamlFile(
        configPath,
        (doc) => { mergePlanInto(doc, plans) },
        { validate: 'full' },
      )

      // Hot swap: memory last (the same shape the services editor and applyProject use).
      for (const p of plans) {
        config.endpoints[p.id] = p.endpoint
        config.agents[p.id] = p.agent
      }
      return { ok: true, errors: [], changed: readFileSync(configPath, 'utf8') !== yamlBefore }
    } catch (error) {
      // Rollback in reverse: memory, .env, then the yaml (mutateYamlFile already restored it, but a
      // failure between the .env write and the yaml write needs the .env restored explicitly).
      for (const p of plans) {
        delete config.endpoints[p.id]
        delete config.agents[p.id]
      }
      for (const keyRef of appliedEnv) {
        delete process.env[keyRef]
      }
      if (envBefore === null) {
        try { writeFileAtomic(envPath, '', 0o600) } catch { /* housekeeping only */ }
      } else if (existsSync(envPath) && readFileSync(envPath, 'utf8') !== envBefore) {
        try { writeFileAtomic(envPath, envBefore, 0o600) } catch { /* housekeeping only */ }
      }
      try { writeFileAtomic(configPath, yamlBefore) } catch { /* mutateYamlFile already restored it */ }
      return { ok: false, errors: [error instanceof Error ? error.message : String(error)], changed: false }
    }
  })
}

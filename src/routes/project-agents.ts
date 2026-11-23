/**
 * Fleet P5-4: the runtime project-team API -- `POST /api/projects/:id/agents` (admin port 8080,
 * behind `requireUser`).
 *
 * "Spin up a project's team" becomes one call: the route resolves the project and a team template
 * (built-in "three-piece" or a custom one), plans the batch (one node + one agent per role instance),
 * writes the truth source (`manager.config.yaml` + `.env`) through the atomic writer, and converges
 * the derived state (DB mirror, fleet.md, node start) through the one reconcile entry every config
 * change uses. The running process sees the team without a restart.
 *
 * Identity is issued automatically (acceptance ①): each node gets its own `apigw-…` gateway key,
 * written into `.env` and wired into the endpoint's `key_ref`/`sandbox_key_ref`. A failure anywhere
 * rolls the whole batch back (acceptance ④) -- the truth source, the in-memory config and the
 * supervisor/upstream registrations all return to their pre-call state.
 *
 * 越权拒绝留痕 (acceptance ④): the caller hands in a `requireUser` gate built with `makeRequireUser`'s
 * `onDeny` callback, which records the rejection in the audit trail before the 401/403 is sent.
 */
import { existsSync, readFileSync } from 'node:fs'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { recordAudit } from '../audit.js'
import { BUILTIN_TEMPLATES, type AppConfig, type ResolvedTeamTemplate } from '../config.js'
import { writeFileAtomic } from '../config-store.js'
import { resolvePair, SUPPORTED_DSH } from '../dsh-matrix.js'
import type { Db } from '../db/index.js'
import { reconcileAll, type ReconcileContext } from '../reconcile/index.js'
import type { DockerRunner } from '../nodes/docker-runner.js'
import type { NodeSupervisor } from '../nodes/supervisor.js'
import type { SessionDriver } from '../session-driver/port.js'
import { makeSupervisor } from '../nodes/registry.js'
import { buildUpstreamClients } from '../upstream/client.js'
import { applyProjectAgents, planProjectAgents, type PlannedAgent, type SpawnRunner } from '../services/project-agents.js'

/** Inline role → count map (Fleet P5-5: the projects UI's "worker × N" form needs no stored template). */
const inlineRolesSchema = z
  .object({
    brain: z.number().int().min(0).optional(),
    dev: z.number().int().min(0).optional(),
    reviewer: z.number().int().min(0).optional(),
  })
  .refine((roles) => (roles.brain ?? 0) + (roles.dev ?? 0) + (roles.reviewer ?? 0) > 0, {
    message: 'inline roles need at least one role',
  })

const bodySchema = z
  .object({
    /** The team template id -- a built-in (e.g. "three-piece") or a `templates:` entry. */
    template: z.string().min(1).optional(),
    /** Alternative to `template`: an inline role → count map (e.g. { brain: 1, dev: 2, reviewer: 1 }). */
    roles: inlineRolesSchema.optional(),
    /** Container form (default when the deployment has a docker endpoint) or remote node-agent form. */
    runner: z.enum(['docker', 'agent']).optional(),
    /** runner=agent only: the node-agent id that hosts the node. */
    host: z.string().min(1).optional(),
    /** runner=agent only: the remote facade address (e.g. http://10.0.0.7:3081). */
    url: z.string().url().optional(),
    /** Pin the DSH version per node (must be in the SUPPORTED_DSH matrix). */
    dsh_version: z.string().min(1).optional(),
  })
  .refine((b) => b.template !== undefined || b.roles !== undefined, {
    message: 'template or inline roles is required',
  })
  .refine((b) => !(b.template !== undefined && b.roles !== undefined), {
    message: 'give template or inline roles, not both',
  })

export interface ProjectAgentsRoutesDeps {
  config: AppConfig
  db: Db
  /** The (audited) auth gate: `makeRequireUser(db, onDeny)` in production, a fake in tests. */
  requireUser: (request: FastifyRequest, reply: FastifyReply) => Promise<void>
  /** The reconcile context, so a spawn converges the registry/fleet/nodes like any other config change. */
  reconcile: ReconcileContext
  /** Where the new nodes are registered so reconcile's convergeNodes can start them. */
  supervisors: Map<string, NodeSupervisor>
  upstreamClients: Map<string, SessionDriver>
  /** The docker runner (needed to actually pull/start a container node). */
  docker?: DockerRunner
  /** runner=agent trio (the remote node-agent command/result/log + fleet.md payload). */
  agentCommand?: (agentId: string, type: string, payload: unknown) => number
  agentResult?: (commandId: number, cb: (ok: boolean) => void) => () => void
  agentLog?: (agentId: string, nodeId: string) => string
  fleetDoc?: () => string
  configPath?: string
  envPath?: string
}

/** All templates the route may resolve: the built-ins plus any custom `templates:` entries. */
const allTemplates = (config: AppConfig): Record<string, ResolvedTeamTemplate> => ({
  ...BUILTIN_TEMPLATES,
  ...(config.templates ?? {}),
})

export const registerProjectAgentsRoutes = (app: FastifyInstance, deps: ProjectAgentsRoutesDeps): void => {
  const { config, db } = deps
  const configPath = deps.configPath ?? config.configPath ?? 'manager.config.yaml'
  const envPath = deps.envPath ?? config.envPath ?? '.env'

  app.post<{ Params: { id: string }; Body: unknown }>(
    '/api/projects/:id/agents',
    { preHandler: deps.requireUser, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const projectId = request.params.id
      const project = config.projects?.[projectId]
      if (project === undefined) {
        return reply.code(404).send({ error: 'unknown_project', detail: `project ${projectId} does not exist` })
      }

      const parsed = bodySchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_body', detail: parsed.error.issues.map((i) => i.message) })
      }
      const body = parsed.data

      // Resolve the team: a named template (built-in or `templates:`) or an inline role → count map
      // (Fleet P5-5, the projects UI's "worker × N" create form). A missing named template fails loud.
      let template: ResolvedTeamTemplate | undefined
      if (body.template !== undefined) {
        template = allTemplates(config)[body.template]
        if (template === undefined) {
          return reply.code(400).send({
            error: 'unknown_template',
            detail: `team template "${body.template}" does not exist (built-ins: ${Object.keys(BUILTIN_TEMPLATES).join(', ')})`,
          })
        }
      } else {
        const roles = body.roles
        template = {
          id: 'inline',
          roles: { brain: roles?.brain ?? 0, dev: roles?.dev ?? 0, reviewer: roles?.reviewer ?? 0 },
        }
      }

      // Runner decision: the container form is the default (the team spawn targets "节点容器", acceptance
      // ②); `runner: agent` opts into the remote node-agent form, which then requires host + url.
      const runner: SpawnRunner = body.runner ?? 'docker'
      if (runner === 'docker' && body.host !== undefined) {
        return reply.code(400).send({ error: 'host_conflict', detail: 'runner=docker cannot take host (an agent id)' })
      }
      if (runner === 'agent' && body.url === undefined) {
        return reply.code(400).send({ error: 'agent_url_required', detail: 'runner=agent needs url (a facade address the manager can reach, e.g. http://10.0.0.7:3081)' })
      }
      if (runner === 'agent' && body.host === undefined) {
        return reply.code(400).send({ error: 'agent_host_required', detail: 'runner=agent needs host (the node-agent id hosting the node)' })
      }

      // Pin the DSH version (same matrix check as `POST /api/nodes`).
      if (body.dsh_version !== undefined && resolvePair(body.dsh_version) === null) {
        return reply.code(400).send({
          error: 'unknown_dsh_version',
          detail: `DSH version ${body.dsh_version} is not in SUPPORTED_DSH (supported: ${SUPPORTED_DSH.map((p) => p.dsh).join(' / ')})`,
        })
      }

      // Plan the batch (pure); a name that is not a valid node name throws a readable error.
      let plans: PlannedAgent[]
      try {
        plans = planProjectAgents(config, project, template, {
          runner,
          ...(body.host === undefined ? {} : { host: body.host }),
          ...(body.url === undefined ? {} : { url: body.url }),
          ...(body.dsh_version === undefined ? {} : { dshVersion: body.dsh_version }),
        })
      } catch (error) {
        return reply.code(400).send({ error: 'invalid_plan', detail: error instanceof Error ? error.message : String(error) })
      }

      // Fail loud on any collision: re-spawning over an existing agent/node would silently replace it.
      for (const p of plans) {
        if (config.agents[p.id] !== undefined || config.endpoints[p.id] !== undefined) {
          return reply.code(409).send({ error: 'duplicate_agent', detail: `agent "${p.id}" already exists` })
        }
      }

      // Snapshots for the rollback ledger (acceptance ④): if anything after the write fails, restore
      // the truth source, the in-memory config and the registrations in reverse order.
      const yamlBefore = readFileSync(configPath, 'utf8')
      const envBefore = existsSync(envPath) ? readFileSync(envPath, 'utf8') : null

      const actor = request.currentUser?.username ?? 'unknown'
      const result = await applyProjectAgents({ config, configPath, envPath, plans })
      if (!result.ok) {
        return reply.code(409).send({ error: 'rejected', detail: result.errors.join('\n') })
      }

      // Derived state: register the new nodes and converge through the one reconcile entry.
      const started: string[] = []
      const rollback = (): void => {
        for (const id of started) {
          try { deps.supervisors.get(id)?.stop() } catch { /* a failed stop does not block the rest */ }
          deps.supervisors.delete(id)
          deps.upstreamClients.delete(id)
        }
        for (const p of plans) {
          delete config.endpoints[p.id]
          delete config.agents[p.id]
        }
        try { writeFileAtomic(configPath, yamlBefore) } catch { /* restore is best-effort */ }
        if (envBefore === null) {
          try { writeFileAtomic(envPath, '', 0o600) } catch { /* housekeeping only */ }
        } else {
          try { writeFileAtomic(envPath, envBefore, 0o600) } catch { /* housekeeping only */ }
        }
      }

      try {
        for (const p of plans) {
          const fresh = buildUpstreamClients({ [p.id]: p.endpoint })
          const upstream = fresh.get(p.id)
          if (upstream !== undefined) deps.upstreamClients.set(p.id, upstream)
          const supervisor = makeSupervisor(p.endpoint, {
            upstream: (id) => deps.upstreamClients.get(id),
            log: (line) => app.log.info(line),
            ...(deps.docker === undefined ? {} : { docker: deps.docker }),
            ...(deps.agentCommand === undefined ? {} : { agentCommand: deps.agentCommand }),
            ...(deps.agentResult === undefined ? {} : { agentResult: deps.agentResult }),
            ...(deps.agentLog === undefined ? {} : { agentLog: deps.agentLog }),
            ...(deps.fleetDoc === undefined ? {} : { fleetDoc: deps.fleetDoc }),
          })
          deps.supervisors.set(p.id, supervisor)
          started.push(p.id)
        }
        await reconcileAll(deps.reconcile, {
          onlyNodes: new Set(started),
          removeStaleAgents: false,
          sweepIdle: false,
        })
      } catch (error) {
        rollback()
        return reply.code(500).send({ error: 'spawn_failed', detail: error instanceof Error ? error.message : String(error) })
      }

      recordAudit(db, {
        actor,
        kind: 'project_agents_spawned',
        detail: `project ${projectId}: spawned ${plans.map((p) => `${p.role}:${p.id}`).join(', ')} from ${body.template !== undefined ? `template ${body.template}` : 'inline roles'} (runner=${runner})`,
      })

      return reply.code(201).send({
        ok: true,
        project: projectId,
        template: body.template ?? 'inline',
        agents: plans.map((p) => ({ id: p.id, name: p.name, role: p.role, endpoint: p.id, port: p.port, workspace: p.workspace })),
        restartRequired: false,
      })
    },
  )
}

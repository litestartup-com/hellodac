/**
 * Fleet P5-3: the runtime project API -- `POST /api/projects` (admin port 8080, behind `requireUser`).
 *
 * "Create a project" stops being "SSH in and edit manager.config.yaml": the route validates the
 * declaration with the same rules the loader enforces at boot, writes it into the `projects:` source
 * of truth through the atomic writer, and converges the derived state (the `project` table mirror,
 * fleet.md) through the one reconcile entry every config change uses. The running process sees the
 * project without a restart.
 *
 * Board / org linkage is a placeholder (acceptance ①): the manager records `board_id` + `gitea_org`
 * but does not create the kanban board or the Gitea organisation -- the kit CLI completes that in
 * P5-6. The response carries a `linkage` marker so the caller knows the external side effect is
 * still owed.
 *
 * 越权拒绝留痕 (acceptance ④): the caller hands in a `requireUser` gate built with `makeRequireUser`'s
 * `onDeny` callback, which records the rejection in the audit trail before the 401/403 is sent.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { recordAudit } from '../audit.js'
import type { AppConfig } from '../config.js'
import type { Db } from '../db/index.js'
import { reconcileAll, type ReconcileContext } from '../reconcile/index.js'
import { applyProject, type ProjectDraft } from '../services/config-projects.js'

/** The POST body (snake_case = the file's own spelling, like the services editor). */
const projectBodySchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/, 'the project id must be a lowercase slug (a-z, 0-9, -)'),
  name: z.string().min(1).max(80),
  board_id: z.string().min(1),
  /** Fleet P5-5: optional kanban board web base URL (the sidebar's per-project board link). */
  board_url: z.string().url().optional(),
  gitea_org: z.string().min(1),
  program_dir: z.string().min(1),
  archived: z.boolean().optional(),
  brain_daily_budget_usd: z.number().positive().optional(),
  runner_daily_budget_usd: z.number().positive().optional(),
})

export interface ProjectRoutesDeps {
  config: AppConfig
  db: Db
  /** The (audited) auth gate: `makeRequireUser(db, onDeny)` in production, a fake in tests. */
  requireUser: (request: FastifyRequest, reply: FastifyReply) => Promise<void>
  /** The reconcile context, so a project creation converges the registry/fleet like any other config change. */
  reconcile: ReconcileContext
  configPath?: string
}

export const registerProjectRoutes = (app: FastifyInstance, deps: ProjectRoutesDeps): void => {
  const configPath = deps.configPath ?? deps.config.configPath ?? 'manager.config.yaml'
  const { config, db } = deps

  app.post<{ Body: unknown }>(
    '/api/projects',
    { preHandler: deps.requireUser, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const parsed = projectBodySchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_body', detail: parsed.error.issues.map((i) => i.message) })
      }
      const body = parsed.data

      // The id is the config key: a duplicate would silently replace the existing declaration, so
      // refuse it loudly (the same fail-loud rule as a duplicate node/service).
      if (config.projects?.[body.id] !== undefined) {
        return reply.code(409).send({ error: 'duplicate_project', detail: `project ${body.id} already exists` })
      }

      const actor = request.currentUser?.username ?? 'unknown'
      const draft: ProjectDraft = {
        id: body.id,
        name: body.name,
        boardId: body.board_id,
        boardUrl: body.board_url ?? null,
        giteaOrg: body.gitea_org,
        programDir: body.program_dir,
        archived: body.archived ?? false,
        brainDailyBudgetUsd: body.brain_daily_budget_usd ?? null,
        runnerDailyBudgetUsd: body.runner_daily_budget_usd ?? null,
      }
      try {
        const result = await applyProject({ config, configPath, draft })
        if (!result.ok) return reply.code(409).send({ error: 'rejected', detail: result.errors.join('\n') })

        // The registry/fleet are derived from the config: converge through the same single entry every
        // other config change uses (no second path). onlyNodes=empty (a project touches no node),
        // removeStaleAgents=false and sweepIdle=false (a project creation has no business deleting
        // agent rows or archiving conversations).
        await reconcileAll(deps.reconcile, { onlyNodes: new Set(), removeStaleAgents: false, sweepIdle: false })

        recordAudit(db, {
          actor,
          kind: 'project_created',
          detail: `project ${body.id} (${body.name}) board=${body.board_id} org=${body.gitea_org} dir=${body.program_dir} archived=${String(body.archived ?? false)}`,
        })

        // restartRequired=false is honest: the write + hot-swap + reconcile make it live immediately.
        return reply.code(201).send({
          ok: true,
          project: result.resolved,
          linkage: result.linkage,
          changed: result.changed,
          restartRequired: false,
        })
      } catch (error) {
        // mutateYamlFile restores the previous version before throwing, so this is 'nothing was written'.
        return reply.code(400).send({ error: 'write_rejected', detail: error instanceof Error ? error.message : String(error) })
      }
    },
  )
}

import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import type { AppConfig } from '../config.js'
import { KanbanError, fetchKanbanBoard } from '../board/kanban.js'
import { summarizeProjectStatus } from '../project-status.js'

export interface ProjectStatusDeps {
  config: AppConfig
  requireUser: preHandlerHookHandler
  /** Inject a board reader in tests; production uses the real kanban client. */
  fetchBoard?: typeof fetchKanbanBoard | undefined
  env?: NodeJS.ProcessEnv | undefined
  now?: (() => number) | undefined
}

/**
 * Fleet R9: one project's live status.
 *
 * The board stays the source of truth; this route only reduces it. When the board is unreachable it
 * answers 502 with a reason instead of failing the projects page, and the UI shows "状态不可用".
 */
export const registerProjectStatusRoutes = (app: FastifyInstance, deps: ProjectStatusDeps): void => {
  const readBoard = deps.fetchBoard ?? fetchKanbanBoard
  const env = () => deps.env ?? process.env

  app.get<{ Params: { id: string } }>(
    '/api/projects/:id/status',
    { preHandler: deps.requireUser },
    async (request, reply) => {
      const project = deps.config.projects?.[request.params.id]
      if (!project) return reply.code(404).send({ error: 'unknown_project' })

      const base = env().KANBAN_BASE_URL ?? project.boardUrl ?? ''
      const key = env().KANBAN_API_KEY ?? ''
      if (!base || !key) {
        return reply
          .code(503)
          .send({ error: 'kanban_not_configured', hint: 'set KANBAN_BASE_URL and KANBAN_API_KEY to read the board' })
      }

      try {
        const board = await readBoard(base, key, project.boardId)
        const status = summarizeProjectStatus(project.id, board.tasks, { now: (deps.now ?? Date.now)() })
        return { ...status, boardId: project.boardId, seq: board.seq }
      } catch (error) {
        const code = error instanceof KanbanError && error.code === 'not_configured' ? 503 : 502
        return reply.code(code).send({
          error: 'kanban_unreachable',
          detail: error instanceof Error ? error.message : String(error),
        })
      }
    },
  )
}

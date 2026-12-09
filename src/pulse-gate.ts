/**
 * Fleet P10 — the zero-token pulse gate.
 *
 * Waking an agent costs tokens: it has to read the board and think. So before a pulse starts a turn,
 * the manager does a cheap board read (HTTP, no model) and answers "is there anything to do?".
 *
 * Fail-open by design: an unreachable board must not starve work, so a read error means "run".
 */
import { fetchKanbanBoard, type KanbanTask } from './board/kanban.js'

export type PulseRole = 'worker' | 'reviewer' | 'manager'

export interface PulseGateInput {
  role: PulseRole
  projectId: string
  boardId: string
  agentId: string
}

export type PulseDecision = { skip: false } | { skip: true; reason: string }

export interface PulseGateDeps {
  baseUrl?: string | undefined
  apiKey?: string | undefined
  readBoard?: ((baseUrl: string, apiKey: string, boardId: string) => Promise<{ tasks: KanbanTask[] }>) | undefined
}

export type PulseGate = (input: PulseGateInput) => Promise<PulseDecision>


export const makePulseGate = (deps: PulseGateDeps = {}): PulseGate => {
  const readBoard = deps.readBoard ?? ((baseUrl: string, apiKey: string, boardId: string) => fetchKanbanBoard(baseUrl, apiKey, boardId))
  return async (input: PulseGateInput): Promise<PulseDecision> => {
    const baseUrl = deps.baseUrl ?? process.env.KANBAN_BASE_URL ?? ''
    const apiKey = deps.apiKey ?? process.env.KANBAN_API_KEY ?? ''
    if (baseUrl === '' || apiKey === '') return { skip: false }
    try {
      const board = await readBoard(baseUrl, apiKey, input.boardId)
      const tasks = board.tasks
      if (input.role === 'worker') {
        const todo = tasks.filter((t) => t.status === 'todo' && (t.assignee_id ?? '') === '')
        const mine = tasks.filter((t) => t.status === 'doing' && t.assignee_id === input.agentId)
        if (todo.length === 0 && mine.length === 0) return { skip: true, reason: 'no todo card and no doing card of mine' }
        return { skip: false }
      }
      if (input.role === 'reviewer') {
        const waiting = tasks.filter((t) => t.status === 'testing' && (t.verdict ?? '').trim() === '')
        // fleet v2: a fail verdict left in testing is also the reviewer's work (rule 1b: return it to doing)
        const stuckFail = tasks.filter((t) => t.status === 'testing' && (t.verdict ?? '').trim().startsWith('fail'))
        if (waiting.length === 0 && stuckFail.length === 0) return { skip: true, reason: 'no card waiting for a verdict' }
        return { skip: false }
      }
      return { skip: false }
    } catch {
      return { skip: false }
    }
  }
}

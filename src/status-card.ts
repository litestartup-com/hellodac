/**
 * Fleet P10 — the deterministic situation card.
 *
 * The first attempt let the manager's model write `fleet-status-<project>` every round. That turn kept
 * stalling (no output for 5 minutes, cancelled) and burned tokens for a number the service already
 * knows. This module computes the three lines from the board and writes the card over HTTP: zero
 * tokens, seconds to finish, stable content.
 */
import type { KanbanTask } from './board/kanban.js'

export interface StatusCounts {
  doing: string[]
  testing: number
  doneToday: number
}

export const statusCardId = (project: string): string => `fleet-status-${project}`

export const summarizeBoard = (tasks: KanbanTask[], today: string): StatusCounts => ({
  doing: tasks.filter((t) => t.status === 'doing').map((t) => t.id),
  testing: tasks.filter((t) => t.status === 'testing').length,
  doneToday: tasks.filter((t) => t.status === 'done' && (t.updated ?? '').slice(0, 10) === today).length,
})

export const statusCardText = (counts: StatusCounts, note?: string | null, spend?: { todayUsd: number; hourUsd: number } | null): string =>
  [
    `在飞：${counts.doing.length} 张${counts.doing.length > 0 ? `（${counts.doing.slice(0, 6).join('、')}）` : ''}`,
    `待评审：${counts.testing} 张`,
    `今日产出：${counts.doneToday} 张`,
    ...(spend === undefined || spend === null ? [] : [`花费：今日 $${spend.todayUsd.toFixed(2)} ｜ 近 1h $${spend.hourUsd.toFixed(2)}`]),
    ...(note === undefined || note === null || note === '' ? [] : [note]),
  ].join('\n')

export interface StatusCardDeps {
  baseUrl: string
  apiKey: string
  /** `project id -> board id` (usually the same value). */
  boards: Record<string, string>
  now?: (() => number) | undefined
  fetchImpl?: typeof fetch | undefined
  noteFor?: ((boardId: string) => string | null) | undefined
}

export interface StatusCardResult {
  project: string
  cardId: string
  created: boolean
}

const readBoard = async (fetchImpl: typeof fetch, baseUrl: string, apiKey: string, boardId: string): Promise<{ seq: number; tasks: KanbanTask[] }> => {
  const res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/api/boards/${encodeURIComponent(boardId)}`, {
    headers: { 'x-api-key': apiKey, accept: 'application/json' },
  })
  if (!res.ok) throw new Error(`board ${boardId}: HTTP ${res.status}`)
  return (await res.json()) as { seq: number; tasks: KanbanTask[] }
}

/**
 * Upsert one situation card per project. Errors are per-project and reported, never thrown at the
 * caller: a board hiccup must not take the scheduler down.
 */
export const writeStatusCards = async (deps: StatusCardDeps): Promise<StatusCardResult[]> => {
  const fetchImpl = deps.fetchImpl ?? fetch
  const now = (deps.now ?? Date.now)()
  const today = new Date(now).toISOString().slice(0, 10)
  const results: StatusCardResult[] = []
  for (const [project, boardId] of Object.entries(deps.boards)) {
    const cardId = statusCardId(project)
    const board = await readBoard(fetchImpl, deps.baseUrl, deps.apiKey, boardId)
    const text = statusCardText(summarizeBoard(board.tasks, today), deps.noteFor?.(boardId) ?? null)
    const exists = board.tasks.some((t) => t.id === cardId)
    const body = exists
      ? { op: 'task.edit', ref: cardId, fields: { desc: text }, base_seq: board.seq }
      : { op: 'task.add', ref: cardId, fields: { id: cardId, title: `态势 · ${project}`, status: 'doing', projects: [project], desc: text }, base_seq: board.seq }
    const res = await fetchImpl(`${deps.baseUrl.replace(/\/+$/, '')}/api/boards/${encodeURIComponent(boardId)}/ops`, {
      method: 'POST',
      headers: { 'x-api-key': deps.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!res.ok) throw new Error(`status card ${cardId}: HTTP ${res.status}`)
    results.push({ project, cardId, created: !exists })
  }
  return results
}

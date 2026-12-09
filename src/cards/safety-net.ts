import type { KanbanTask } from '../board/kanban.js'

/**
 * P10 card safety net (2026-11-20).
 *
 * The fleet had a card that sat in `testing` with a `fail:` verdict: the reviewer wrote the verdict
 * but did not move the card back, the worker only looks at `todo`/its own `doing`, and the reviewer
 * only looks at `testing` without a verdict. Nobody would ever touch it again. The manager owns the
 * board, so the manager is the right place for a deterministic sweep: return failed reviews, and
 * report cards that are going stale.
 */

export type FindingKind = 'returned' | 'escalated' | 'stale_testing' | 'stuck_doing' | 'debug'

export interface Finding {
  project: string
  boardId: string
  kind: FindingKind
  cardIds: string[]
}

export interface SafetyNetDeps {
  baseUrl: string
  apiKey: string
  /** project id -> board id */
  boards: Record<string, string>
  now?: (() => number) | undefined
  fetchImpl?: typeof fetch | undefined
  log?: ((message: string) => void) | undefined
}

const HOUR = 3_600_000
/** board:card -> timestamps of automatic returns (in-memory; a restart resets the count). */
const returnHistory = new Map<string, number[]>()
/** A card returned three times within 24h is not a review problem, it is a stuck card: park it. */
const ESCALATE_AFTER = 3
const ESCALATE_WINDOW_MS = 24 * HOUR

const readBoard = async (
  fetchImpl: typeof fetch,
  baseUrl: string,
  apiKey: string,
  boardId: string,
): Promise<{ seq: number; tasks: KanbanTask[] }> => {
  const res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/api/boards/${encodeURIComponent(boardId)}`, {
    headers: { 'x-api-key': apiKey, accept: 'application/json' },
  })
  if (!res.ok) throw new Error(`board ${boardId}: HTTP ${res.status}`)
  return (await res.json()) as { seq: number; tasks: KanbanTask[] }
}

const ageHours = (task: KanbanTask, now: number): number | null => {
  const raw = (task as KanbanTask & { updated?: string | null }).updated
  if (raw === undefined || raw === null || raw === '') return null
  const t = Date.parse(raw)
  return Number.isNaN(t) ? null : (now - t) / HOUR
}

export const failedVerdict = (task: KanbanTask): boolean => {
  const v = (task.verdict ?? '').trim().toLowerCase()
  return v.startsWith('fail') || v.startsWith('failed')
}

/**
 * Sweep every board. Only one action is taken automatically (a failed review goes back to `doing`);
 * everything else is reported so a human decides. Errors are per-board and swallowed with a log line.
 */
export const sweepCards = async (deps: SafetyNetDeps): Promise<Finding[]> => {
  const fetchImpl = deps.fetchImpl ?? fetch
  const now = (deps.now ?? Date.now)()
  const findings: Finding[] = []
  const returned: string[] = []
  const escalated: string[] = []
  const staleTesting: string[] = []
  const stuckDoing: string[] = []
  const debug: string[] = []

  for (const [project, boardId] of Object.entries(deps.boards)) {
    let board: { seq: number; tasks: KanbanTask[] }
    try {
      board = await readBoard(fetchImpl, deps.baseUrl, deps.apiKey, boardId)
    } catch (error) {
      deps.log?.(`safety net ${project}: ${String(error)}`)
      continue
    }
    for (const task of board.tasks) {
      const age = ageHours(task, now)
      if (task.status === 'testing' && failedVerdict(task)) {
        const key = `${boardId}:${task.id}`
        const history = (returnHistory.get(key) ?? []).filter((t) => now - t < ESCALATE_WINDOW_MS)
        history.push(now)
        returnHistory.set(key, history)
        const escalate = history.length >= ESCALATE_AFTER
        const target = escalate ? 'debug' : 'doing'
        try {
          const res = await fetchImpl(`${deps.baseUrl.replace(/\/+$/, '')}/api/boards/${encodeURIComponent(boardId)}/ops`, {
            method: 'POST',
            headers: { 'x-api-key': deps.apiKey, 'content-type': 'application/json' },
            body: JSON.stringify({ op: 'task.move', ref: task.id, fields: { status: target }, base_seq: board.seq }),
          })
          if (!res.ok) {
            deps.log?.(`safety net ${project}: return ${task.id} failed HTTP ${res.status}`)
            continue
          }
          if (escalate) {
            escalated.push(task.id)
            deps.log?.(`safety net ${project}: ${task.id} returned ${history.length} times in 24h -> debug`)
          } else returned.push(task.id)
          board = await readBoard(fetchImpl, deps.baseUrl, deps.apiKey, boardId)
        } catch (error) {
          deps.log?.(`safety net ${project}: return ${task.id} error ${String(error)}`)
        }
        continue
      }
      if (task.status === 'testing' && (task.verdict ?? '').trim() === '' && age !== null && age >= 24) staleTesting.push(task.id)
      if (task.status === 'doing' && (task.assignee_id ?? '') !== '' && age !== null && age >= 6) stuckDoing.push(task.id)
      if (task.status === 'debug') debug.push(task.id)
    }
  }

  if (returned.length > 0) findings.push({ project: '*', boardId: '*', kind: 'returned', cardIds: returned })
  if (escalated.length > 0) findings.push({ project: '*', boardId: '*', kind: 'escalated', cardIds: escalated })
  if (staleTesting.length > 0) findings.push({ project: '*', boardId: '*', kind: 'stale_testing', cardIds: staleTesting })
  if (stuckDoing.length > 0) findings.push({ project: '*', boardId: '*', kind: 'stuck_doing', cardIds: stuckDoing })
  if (debug.length > 0) findings.push({ project: '*', boardId: '*', kind: 'debug', cardIds: debug })
  return findings
}

/** One compact line for the situation card, or null when there is nothing to report. */
export const findingsLine = (findings: Finding[]): string | null => {
  const counts = findings.map((f) => `${f.kind}:${f.cardIds.length}`).join(' ')
  return counts === '' ? null : `异常：${counts}`
}

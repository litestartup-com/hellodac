/**
 * Fleet R9 — the kanban client used by the status panel.
 *
 * The manager does not own the board; the board service does. This is a deliberately small client:
 * one board read, a short timeout, and a typed error so the route can degrade instead of hanging the
 * projects page when the board is unreachable.
 */

export interface KanbanTask {
  id: string
  title: string
  status: string
  assignee_id?: string | null
  verdict?: string | null
  updated?: string | null
  projects?: string[]
  /** Present on the board payload; used by the pulse gate's no-progress signature. */
  acceptance?: string | null
  desc?: string | null
  capsule?: string | null
  /** Set by task.claim; the claim-timeout takeover (pulse v3 §5) reads it. */
  claimed_at?: string | null
  pr_url?: string | null
  /** Blocked-column semantics (kanban 2.4x): kind/reason/owner of a blocked card. */
  blocked_kind?: string | null
  blocked_reason?: string | null
  blocked_owner?: string | null
  /** Reviewer claim marker; the stuck-fail wake reads it for staleness. */
  reviewed_at?: string | null
  /** Fleet v2: priority (P0–P3) and module lanes. */
  priority?: string | null
  module?: string | null
}

export interface KanbanBoard {
  seq: number
  tasks: KanbanTask[]
}

export class KanbanError extends Error {
  constructor(
    readonly code: 'not_configured' | 'unreachable' | 'bad_response',
    message: string,
  ) {
    super(message)
  }
}

const DEFAULT_TIMEOUT_MS = 5000

/** Read one board. `baseUrl` is the kanban service root (e.g. https://board.ohdsh.com). */
export const fetchKanbanBoard = async (
  baseUrl: string,
  apiKey: string,
  boardId: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<KanbanBoard> => {
  if (!baseUrl || !apiKey) {
    throw new KanbanError('not_configured', 'KANBAN_BASE_URL and KANBAN_API_KEY must be set to read the board')
  }
  const url = `${baseUrl.replace(/\/+$/, '')}/api/boards/${encodeURIComponent(boardId)}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      headers: { 'x-api-key': apiKey, accept: 'application/json' },
      signal: controller.signal,
    })
    if (!res.ok) throw new KanbanError('unreachable', `board ${boardId}: HTTP ${res.status}`)
    const body = (await res.json()) as { seq?: unknown; tasks?: unknown }
    if (typeof body.seq !== 'number' || !Array.isArray(body.tasks)) {
      throw new KanbanError('bad_response', `board ${boardId}: response is not a board`)
    }
    return { seq: body.seq, tasks: body.tasks as KanbanTask[] }
  } catch (error) {
    if (error instanceof KanbanError) throw error
    const message = error instanceof Error ? error.message : String(error)
    throw new KanbanError('unreachable', `board ${boardId}: ${message}`)
  } finally {
    clearTimeout(timer)
  }
}


export interface KanbanOp {
  seq: number
  time?: string
  actor_id?: string
  op: string
  ref_id?: string
  payload?: Record<string, unknown>
  result?: string
}

/** Pulse v3: incremental op stream (`since` = last consumed seq). */
export const fetchBoardOps = async (
  baseUrl: string,
  apiKey: string,
  boardId: string,
  since: number,
): Promise<{ ops: KanbanOp[]; seq: number }> => {
  const root = baseUrl.replace(/\/+$/, '')
  const response = await fetch(`${root}/api/boards/${encodeURIComponent(boardId)}/ops?since=${since}`, {
    headers: { 'x-api-key': apiKey }, signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`ops ${response.status}`)
  const body = (await response.json()) as { ops?: KanbanOp[]; seq?: number }
  return { ops: Array.isArray(body.ops) ? body.ops : [], seq: Number(body.seq ?? since) }
}

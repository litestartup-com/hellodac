/**
 * P10 v3 S4 — the no-progress latch: when a card burns three attempts without moving the board,
 * CODE moves it to `blocked`, writes the 需人工 capsule and stamps `human-gated:1` (I5). After this,
 * no AI event is produced for the card until a human touches it. Zero tokens.
 */
import type { QueueRow } from './consume.js'

export interface LatchDeps {
  baseUrl: string
  apiKey: string
  fetchImpl?: typeof fetch | undefined
  now?: (() => number) | undefined
}

export interface LatchResult { moved: boolean; reason: string }

interface BoardPayload { seq: number; tasks: Array<{ id: string; status: string; capsule?: string | null }> }

const readBoard = async (deps: LatchDeps, boardId: string): Promise<BoardPayload> => {
  const f = deps.fetchImpl ?? fetch
  const res = await f(`${deps.baseUrl.replace(/\/+$/, '')}/api/boards/${encodeURIComponent(boardId)}`, {
    headers: { 'x-api-key': deps.apiKey },
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`board ${res.status}`)
  return (await res.json()) as BoardPayload
}

const writeOp = async (deps: LatchDeps, boardId: string, baseSeq: number, op: string, ref: string, fields: Record<string, unknown>): Promise<void> => {
  const f = deps.fetchImpl ?? fetch
  const res = await f(`${deps.baseUrl.replace(/\/+$/, '')}/api/boards/${encodeURIComponent(boardId)}/ops`, {
    method: 'POST',
    headers: { 'x-api-key': deps.apiKey, 'content-type': 'application/json' },
    body: JSON.stringify({ op, ref, fields, base_seq: baseSeq }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`op ${res.status}`)
}

export const latchBlocked = async (deps: LatchDeps, row: Pick<QueueRow, 'boardId' | 'cardId' | 'kind' | 'attempts'>): Promise<LatchResult> => {
  const board = await readBoard(deps, row.boardId)
  const task = board.tasks.find((t) => t.id === row.cardId)
  if (task === undefined) return { moved: false, reason: 'card gone' }
  if (task.status === 'blocked') return { moved: false, reason: 'already blocked' }

  const note = [
    `需人工：自动拉闸（human-gated:1）。`,
    `目标卡 ${row.cardId} 的 ${row.kind} 连续 ${row.attempts} 次尝试无进展，已停止自动处理。`,
    `最后状态：${task.status}。人工修改本卡（改验收/改派/移出 blocked）后系统才会重新接管。`,
    ``,
    task.capsule ?? '',
  ].join('\n')

  try {
    await writeOp(deps, row.boardId, board.seq, 'task.set_capsule', row.cardId, { capsule: note })
    const fresh = await readBoard(deps, row.boardId)
    // kanban 2.42+ validates the move: blocked_kind (and reason) are required fields.
    await writeOp(deps, row.boardId, fresh.seq, 'task.move', row.cardId, {
      status: 'blocked',
      blocked_kind: 'env',
      reason: `自动拉闸：${row.kind} 连续 ${row.attempts} 次无进展`,
    })
  } catch (err) {
    // A board-side refusal must not loop forever: the row is terminalised by the consumer.
    return { moved: false, reason: `write denied: ${String((err as Error).message ?? err).slice(0, 120)}` }
  }
  void deps.now
  return { moved: true, reason: 'latched' }
}

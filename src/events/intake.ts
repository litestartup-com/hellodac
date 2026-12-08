/**
 * P10 v3 event-driven scheduling — intake: pull the board's op stream by cursor and translate
 * transition events into decision-queue rows. Content-only ops update nothing (they cannot trigger
 * AI; I9). Pure code, zero tokens.
 */
import { eq } from 'drizzle-orm'
import { fetchBoardOps } from '../board/kanban.js'
import type { Db } from '../db/index.js'
import { decisionQueue, pulseState } from '../db/schema.js'

export interface IntakeDeps {
  db: Db
  baseUrl: string
  apiKey: string
  /** project id -> board id */
  boards: Record<string, string>
  now?: (() => number) | undefined
  fetchOps?: typeof fetchBoardOps | undefined
}

/** Ops that change card state. Everything else (task.edit, task.set_capsule, ...) is content. */
const TRANSITION_OPS = new Set(['task.add', 'task.claim', 'task.move', 'task.set_verdict', 'task.assign', 'task.rm'])

/** I10: telemetry/status cards never become work — they exist for humans, not for agents. */
export const isTelemetryCard = (cardId: string): boolean =>
  cardId.startsWith('fleet-status-') || cardId === 'backup-heartbeat'

/** Fleet v2: PO-assistant instruction cards wake the manager; other ops cards do not. */
export const isInstructionCard = (title: unknown): boolean =>
  typeof title === 'string' && title.trim().startsWith('[指令]')

export const opToKind = (op: string, payload: Record<string, unknown> | undefined): string | null => {
  if (op === 'task.add') {
    if (payload?.status === 'ops') return isInstructionCard(payload?.title) ? 'instruct' : null
    return 'todo.new'
  }
  if (op === 'task.claim') return 'claimed'
  if (op === 'task.set_verdict') return 'verdict'
  if (op === 'task.move') {
    const status = payload?.status
    if (status === 'testing') return 'testing.new'
    if (status === 'doing') return 'doing.return'
    if (status === 'blocked') return 'blocked'
    return null // done / debug: bookkeeping only
  }
  return null // content / unknown ops never trigger AI
}

export interface IntakeResult {
  project: string
  boardId: string
  pulled: number
  queued: number
  cursor: number
}

export const runIntake = async (deps: IntakeDeps): Promise<IntakeResult[]> => {
  const now = (deps.now ?? Date.now)()
  const fetchOps = deps.fetchOps ?? fetchBoardOps
  const results: IntakeResult[] = []

  for (const [project, boardId] of Object.entries(deps.boards)) {
    const key = `cursor:${boardId}`
    const cursorRow = deps.db.select().from(pulseState).where(eq(pulseState.key, key)).get()
    const since = cursorRow === undefined ? 0 : Number(cursorRow.value) || 0
    const { ops, seq } = await fetchOps(deps.baseUrl, deps.apiKey, boardId, since)

    let queued = 0
    for (const op of ops) {
      const cardId = op.ref_id ?? ''
      if (cardId !== '' && isTelemetryCard(cardId)) continue
      const kind = TRANSITION_OPS.has(op.op) ? opToKind(op.op, op.payload) : null
      if (kind === null) continue
      const isNewWork = kind === 'todo.new' || kind === 'testing.new' || kind === 'doing.return' || kind === 'verdict'
      deps.db
        .insert(decisionQueue)
        .values({
          project,
          boardId,
          cardId: op.ref_id ?? '',
          kind,
          priority: isNewWork ? 0 : 1,
          source: 'board',
          opSeq: op.seq,
          fingerprint: JSON.stringify(op.payload ?? {}),
          nextEligibleAt: now,
          status: 'pending',
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .run()
      queued += 1
    }

    if (cursorRow === undefined) {
      deps.db.insert(pulseState).values({ key, value: String(seq) }).onConflictDoNothing().run()
    } else {
      deps.db.update(pulseState).set({ value: String(seq) }).where(eq(pulseState.key, key)).run()
    }
    results.push({ project, boardId, pulled: ops.length, queued, cursor: seq })
  }
  return results
}

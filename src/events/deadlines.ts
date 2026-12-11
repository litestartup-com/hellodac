/**
 * P10 v3 event-driven scheduling — deadline ledger (闹钟账本).
 * Time-based rules ("todo 5m unclaimed", "testing 15m no verdict", "doing 2h no movement") are the
 * only conditions events cannot see, because they describe the *absence* of change. This module is
 * the persisted, restart-safe timer: it registers windows from board state, fires one-shot SLA rows
 * into the decision queue (levels 1→2→3), and never calls a model itself.
 */
import { and, eq } from 'drizzle-orm'
import { fetchKanbanBoard } from '../board/kanban.js'
import type { KanbanTask } from '../board/kanban.js'
import type { Db } from '../db/index.js'
import { deadline, decisionQueue, pulseState } from '../db/schema.js'
import { isInstructionCard } from './intake.js'

/** A card the manager gave up on: its capsule carries the [SKIP] marker (3 visits, no resolution). */
export const isSkipped = (t: KanbanTask): boolean => ((t.capsule ?? '') as string).includes('[SKIP]')
import { isTelemetryCard } from './intake.js'

export interface DeadlineDeps {
  db: Db
  baseUrl: string
  apiKey: string
  /** project id -> board id */
  boards: Record<string, string>
  now?: (() => number) | undefined
  fetchBoard?: typeof fetchKanbanBoard | undefined
  log?: ((message: string) => void) | undefined
  /** whether the target role's dispatch window is open right now; absent = always open */
  windowOpen?: ((project: string, kind: string) => boolean) | undefined
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** base window (level 1) per condition kind */
const WINDOW_MS: Record<string, number> = {
  'todo-unclaimed': 5 * MINUTE,
  'testing-no-verdict': 15 * MINUTE,
  'doing-claimed-stale': 30 * MINUTE, // pulse v3 §5: claim 超时 30 分钟 → 经理接管
  'doing-stale': 2 * HOUR,
}
/** windows for re-armed levels */
const LEVEL_WINDOW: Record<number, number> = { 2: HOUR, 3: 3 * HOUR }

export const fingerprintOf = (t: KanbanTask): string =>
  `${t.status}|${t.assignee_id ?? ''}|${t.verdict ?? ''}|${t.updated ?? ''}`

/** The condition a card currently violates, or null when it is healthy. I10: telemetry cards never apply. */
export const conditionOf = (t: KanbanTask): string | null => {
  if (isTelemetryCard(t.id)) return null
  if (t.status === 'todo' && (t.assignee_id ?? '') === '') return 'todo-unclaimed'
  if (t.status === 'testing' && (t.verdict ?? '').trim() === '') return 'testing-no-verdict'
  // fleet v2: a fail verdict left in testing (the reviewer wrote fail but didn't return the card) must
  // not sit forever — wake the reviewer to complete the return-to-doing rework loop.
  if (t.status === 'testing' && (t.verdict ?? '').trim().startsWith('fail')) return 'testing-fail-unreturned'
  if (t.status === 'doing' && (t.assignee_id ?? '') !== '') {
    // pulse v3 §5: a claimed card with no ops for 30 minutes → the manager takes over
    const claimed = Date.parse(t.claimed_at ?? '')
    if (!Number.isNaN(claimed)) return 'doing-claimed-stale'
    const updated = Date.parse(t.updated ?? '')
    if (!Number.isNaN(updated)) return 'doing-stale' // fallback: age checked at fire time
  }
  return null
}

/** (Re)seed deadline rows from one board snapshot. Clears rows whose condition disappeared. */
export const refreshDeadlines = async (deps: DeadlineDeps, project: string, boardId: string): Promise<{ seeded: number; cleared: number }> => {
  const now = (deps.now ?? Date.now)()
  const board = await (deps.fetchBoard ?? fetchKanbanBoard)(deps.baseUrl, deps.apiKey, boardId)
  let seeded = 0
  let cleared = 0

  for (const task of board.tasks) {
    const kind = conditionOf(task)
    if (kind === null) continue
    const row = deps.db
      .select()
      .from(deadline)
      .where(and(eq(deadline.boardId, boardId), eq(deadline.cardId, task.id), eq(deadline.kind, kind)))
      .get()
    const fingerprint = fingerprintOf(task)
    if (row === undefined) {
      deps.db
        .insert(deadline)
        .values({ project, boardId, cardId: task.id, kind, level: 1, dueAt: now + (WINDOW_MS[kind] ?? 5 * MINUTE), fingerprint, createdAt: now })
        .run()
      seeded += 1
    } else {
      // Only a CHANGE re-arms the ladder from level 1. An unchanged card keeps its level and
      // dueAt so the 5m → 30m → 60m ladder actually progresses to termination instead of being
      // reset every refresh (which used to fire the SLA row every ~10 minutes forever).
      if (row.fingerprint !== fingerprint) {
        deps.db
          .update(deadline)
          .set({ fingerprint, level: 1, dueAt: now + (WINDOW_MS[kind] ?? 5 * MINUTE) })
          .where(and(eq(deadline.boardId, boardId), eq(deadline.cardId, task.id), eq(deadline.kind, kind)))
          .run()
      } else {
        deps.db
          .update(deadline)
          .set({ fingerprint })
          .where(and(eq(deadline.boardId, boardId), eq(deadline.cardId, task.id), eq(deadline.kind, kind)))
          .run()
      }
    }
  }

  // clear rows whose condition no longer applies (the card moved on)
  const rows = deps.db.select().from(deadline).where(eq(deadline.boardId, boardId)).all()
  const alive = new Set(board.tasks.map((t) => t.id))
  for (const row of rows) {
    const task = board.tasks.find((t) => t.id === row.cardId)
    if (task === undefined || conditionOf(task) !== row.kind) {
      deps.db.delete(deadline).where(and(eq(deadline.boardId, boardId), eq(deadline.cardId, row.cardId), eq(deadline.kind, row.kind))).run()
      cleared += 1
      continue
    }
    void alive
  }

  // Fleet v2 manager patrol: zero-token sentry. Wake the manager ONLY when the actionable set
  // (blocked / [指令] cards / daily report) has CHANGED since the last scan. Cards marked
  // [SKIP] in their capsule are excluded — the AI never pays for them again (a card edit or an
  // instruction card revives them).
  const actionable = board.tasks.filter(
    (t) => (t.status === 'blocked' || (t.status === 'ops' && isInstructionCard(t.title))) && !isSkipped(t),
  )
  const d8 = new Date(now + 8 * 3_600_000).toISOString().slice(0, 10)
  const reportKey = `report:${boardId}:${d8}`
  const reportDue = new Date(now).getUTCHours() >= 1 && deps.db.select().from(pulseState).where(eq(pulseState.key, reportKey)).get() === undefined
  const fp = JSON.stringify({
    b: actionable.filter((t) => t.status === 'blocked').map((t) => `${t.id}:${(t.blocked_reason ?? '').slice(0, 40)}`).sort(),
    i: actionable.filter((t) => t.status === 'ops').map((t) => t.id).sort(),
    r: reportDue ? 1 : 0,
  })
  const fpKey = `patrol:${boardId}:fingerprint`
  const prev = deps.db.select().from(pulseState).where(eq(pulseState.key, fpKey)).get()
  if (fp !== (prev?.value ?? '') && (actionable.length > 0 || reportDue)) {
    const pending = deps.db
      .select()
      .from(decisionQueue)
      .where(and(eq(decisionQueue.boardId, boardId), eq(decisionQueue.kind, 'patrol'), eq(decisionQueue.status, 'pending')))
      .all()
    if (pending.length === 0) {
      deps.db
        .insert(decisionQueue)
        .values({
          project, boardId, cardId: '', kind: 'patrol',
          priority: 1, source: 'sla', fingerprint: fp, nextEligibleAt: now,
          status: 'pending', createdAt: now, updatedAt: now,
        })
        .run()
      deps.db.insert(pulseState).values({ key: fpKey, value: fp })
        .onConflictDoUpdate({ target: pulseState.key, set: { value: fp } })
        .run()
      if (reportDue) {
        deps.db.insert(pulseState).values({ key: reportKey, value: String(now) })
          .onConflictDoUpdate({ target: pulseState.key, set: { value: String(now) } })
          .run()
      }
    }
  }
  return { seeded, cleared }
}

export interface FireResult { fired: number; blocked: number; cleared: number }

/**
 * Fire due rows: read the card, compare fingerprints. Unchanged → emit one SLA row and re-arm the
 * next level; level 3 → emit `sla:blocked` (S4 moves the card) and stop tracking. Changed → clear.
 */
export const fireDue = async (deps: DeadlineDeps): Promise<FireResult> => {
  const now = (deps.now ?? Date.now)()
  const due = deps.db.select().from(deadline).all().filter((r) => r.dueAt <= now)
  const result: FireResult = { fired: 0, blocked: 0, cleared: 0 }
  const boardCache = new Map<string, KanbanTask[]>()

  const tasksOf = async (boardId: string): Promise<KanbanTask[]> => {
    let tasks = boardCache.get(boardId)
    if (tasks === undefined) {
      const board = await (deps.fetchBoard ?? fetchKanbanBoard)(deps.baseUrl, deps.apiKey, boardId)
      tasks = board.tasks
      boardCache.set(boardId, tasks)
    }
    return tasks
  }

  for (const row of due) {
    const tasks = await tasksOf(row.boardId)
    const task = tasks.find((t) => t.id === row.cardId)
    if (task === undefined || conditionOf(task) !== row.kind || fingerprintOf(task) !== row.fingerprint) {
      deps.db.delete(deadline).where(and(eq(deadline.boardId, row.boardId), eq(deadline.cardId, row.cardId), eq(deadline.kind, row.kind))).run()
      result.cleared += 1
      continue
    }

    const nextLevel = row.level + 1
    const window = LEVEL_WINDOW[nextLevel]
    if (window === undefined) {
      // level 3 → hand to the S4 latch: one last row, no re-arm. A human must move the card.
      // Never stack duplicates for one card: a pending sla:blocked row already covers it.
      const already = deps.db
        .select()
        .from(decisionQueue)
        .where(and(eq(decisionQueue.cardId, row.cardId), eq(decisionQueue.kind, 'sla:blocked'), eq(decisionQueue.status, 'pending')))
        .all()
      if (already.length === 0) {
        deps.db
          .insert(decisionQueue)
          .values({
            project: row.project, boardId: row.boardId, cardId: row.cardId, kind: 'sla:blocked',
            priority: 1, source: 'sla', fingerprint: row.fingerprint, nextEligibleAt: now,
            status: 'pending', createdAt: now, updatedAt: now,
          })
          .run()
      }
      deps.db.delete(deadline).where(and(eq(deadline.boardId, row.boardId), eq(deadline.cardId, row.cardId), eq(deadline.kind, row.kind))).run()
      result.blocked += 1
      deps.log?.(`deadline ${row.boardId}:${row.cardId} ${row.kind} level ${row.level} -> sla:blocked`)
      continue
    }

    // The role's dispatch window is closed (e.g. the worker only works at night): do not escalate
    // while it cannot act — re-arm and let the window opening bring the work back. The level stays,
    // so "N 次无进展" only counts attempts the role was actually able to make.
    if (deps.windowOpen !== undefined && !deps.windowOpen(row.project, row.kind)) {
      deps.db
        .update(deadline)
        .set({ dueAt: now + 15 * MINUTE })
        .where(and(eq(deadline.boardId, row.boardId), eq(deadline.cardId, row.cardId), eq(deadline.kind, row.kind)))
        .run()
      deps.log?.(`deadline ${row.boardId}:${row.cardId} ${row.kind} level ${row.level}: window closed, re-armed +15m`)
      continue
    }

    deps.db
      .insert(decisionQueue)
      .values({
        project: row.project, boardId: row.boardId, cardId: row.cardId, kind: `sla:${row.kind}`,
        priority: 1, source: 'sla', fingerprint: row.fingerprint, nextEligibleAt: now,
        status: 'pending', createdAt: now, updatedAt: now,
      })
      .run()
    deps.db
      .update(deadline)
      .set({ level: nextLevel, dueAt: now + window })
      .where(and(eq(deadline.boardId, row.boardId), eq(deadline.cardId, row.cardId), eq(deadline.kind, row.kind)))
      .run()
    result.fired += 1
    deps.log?.(`deadline ${row.boardId}:${row.cardId} ${row.kind} level ${row.level} -> sla event (next in ${window / MINUTE}m)`)
  }
  return result
}


/**
 * Pulse v3 collector: board op stream -> pulse_event, the event queue that replaces the timer-only
 * pulse (PLAN-20261121-01). Only ops that need action become events; status-card writes do not.
 */
import { eq } from 'drizzle-orm'
import type { AppConfig } from '../config.js'
import type { Db } from '../db/index.js'
import { schema } from '../db/index.js'
import { fetchBoardOps, fetchKanbanBoard } from '../board/kanban.js'

export interface CollectorDeps {
  db: Db
  config: AppConfig
  log: { info: (m: string) => void; warn: (m: string) => void }
}

const wanted = (op: string, fields: Record<string, unknown>): string | null => {
  const status = typeof fields.status === 'string' ? fields.status : ''
  if (op === 'task.add' && status === 'todo') return 'card.todo'
  if (op === 'task.add' && status === 'blocked') return 'card.blocked'
  if (op === 'task.move' && status === 'todo') return 'card.todo'
  if (op === 'task.move' && status === 'testing') return 'card.testing'
  if (op === 'task.move' && status === 'blocked') return 'card.blocked'
  if (op === 'task.set_verdict') return 'card.verdict'
  // A human rewriting acceptance is new information: wake the worker and reset the card's backoff.
  if (op === 'task.edit' && typeof fields.acceptance === 'string') return 'card.edit'
  return null
}

export const startEventCollector = (deps: CollectorDeps): (() => void) => {
  const lastSeq = new Map<string, number>()
  const readSeq = (boardId: string): number => {
    const cached = lastSeq.get(boardId)
    if (cached !== undefined) return cached
    const row = deps.db.select().from(schema.pulseState).where(eq(schema.pulseState.key, `board:${boardId}`)).all()[0]
    const n = row === undefined ? 0 : Number(row.value) || 0
    lastSeq.set(boardId, n)
    return n
  }
  const writeSeq = (boardId: string, seq: number): void => {
    lastSeq.set(boardId, seq)
    deps.db
      .insert(schema.pulseState)
      .values({ key: `board:${boardId}`, value: String(seq) })
      .onConflictDoUpdate({ target: schema.pulseState.key, set: { value: String(seq) } })
      .run()
  }

  const tick = async (): Promise<void> => {
    const baseUrl = process.env.KANBAN_BASE_URL ?? ''
    const apiKey = process.env.KANBAN_API_KEY ?? ''
    if (baseUrl === '' || apiKey === '') return
    for (const project of Object.values(deps.config.projects ?? {})) {
      try {
        let cursor = readSeq(project.boardId)
        // Advance by the seq of the last op actually consumed, never by the board's latest seq:
        // a page capped at 500 ops would otherwise skip the tail (P4 finding 2026-11-21).
        for (let page = 0; page < 20; page += 1) {
          const { ops, seq } = await fetchBoardOps(baseUrl, apiKey, project.boardId, cursor)
          if (ops.length === 0) {
            if (seq > cursor) writeSeq(project.boardId, seq)
            break
          }
          let last = cursor
          for (const op of ops) {
            last = op.seq
            const kind = wanted(op.op, op.payload ?? {})
            if (kind === null) continue
            deps.db
              .insert(schema.pulseEvent)
              .values({ project: project.id, boardId: project.boardId, kind, ref: op.ref_id ?? '', opSeq: op.seq, createdAt: Date.now() })
              .run()
            deps.log.info(`pulse event: ${kind} ${op.ref_id ?? ''} (${project.id})`)
          }
          if (last > cursor) writeSeq(project.boardId, last)
          cursor = last
          if (ops.length < 500) break
        }
        try {
          const board = await fetchKanbanBoard(baseUrl, apiKey, project.boardId)
            const nowSla = Date.now()
          const seen = (key: string): number | null => {
            const row = deps.db.select().from(schema.pulseState).where(eq(schema.pulseState.key, key)).all()[0]
            if (row !== undefined) return Number(row.value)
            deps.db.insert(schema.pulseState).values({ key, value: String(nowSla) }).onConflictDoNothing().run()
            return null
          }
          const pending = deps.db.select().from(schema.pulseEvent).all()
          const emit = (taskId: string, kind: string, minutes: number): void => {
            if (pending.some((e) => e.consumedAt === null && e.kind === 'card.sla' && e.ref === taskId)) return
            deps.db.insert(schema.pulseEvent).values({ project: project.id, boardId: project.boardId, kind: 'card.sla', ref: taskId, opSeq: 0, createdAt: nowSla }).run()
            deps.log.info(`pulse event: card.sla ${taskId} ${kind}(${Math.round(minutes)}m) (${project.id})`)
          }
          for (const task of board.tasks as Array<{ id: string; status: string; assignee_id?: string | null; verdict?: string | null; claimed_at?: string | null }>) {
            if (task.status === 'todo' && (task.assignee_id ?? '') === '') {
              const first = seen(`card_seen:${task.id}`)
              if (first !== null && nowSla - first > 5 * 60_000) emit(task.id, 'todo-unclaimed', (nowSla - first) / 60_000)
            } else if (task.status === 'testing' && (task.verdict ?? '') === '') {
              const first = seen(`testing_seen:${task.id}`)
              if (first !== null && nowSla - first > 15 * 60_000) emit(task.id, 'testing-no-verdict', (nowSla - first) / 60_000)
            } else if (task.status === 'doing' && task.claimed_at) {
              const claimed = Date.parse(task.claimed_at)
              if (!Number.isNaN(claimed) && nowSla - claimed > 120 * 60_000) emit(task.id, 'doing-stale', (nowSla - claimed) / 60_000)
            }
          }
        } catch (error) {
          deps.log.warn(`pulse collector sla: ${String(error)}`)
        }
      } catch (error) {
        deps.log.warn(`pulse collector ${project.boardId}: ${String(error)}`)
      }
    }
  }

  deps.log.info('pulse collector: started (15s)')
  const timer = setInterval(() => void tick(), 15_000)
  void tick()
  return () => clearInterval(timer)
}

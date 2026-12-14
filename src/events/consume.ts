/**
 * P10 v3 — consumer: process eligible decision-queue rows. In S2 it runs record-only (never admits,
 * so nothing is dispatched); S3 plugs in the eight-gate admission. Deferral is a timestamp update,
 * never a blocking re-insert; rows that keep deferring are dropped with a reason.
 */
import { and, asc, eq, lte } from 'drizzle-orm'
import type { Db } from '../db/index.js'
import { decisionQueue } from '../db/schema.js'
import type { decisionQueue as DecisionQueueRow } from '../db/schema.js'

export type QueueRow = typeof DecisionQueueRow.$inferSelect

export interface AdmissionVerdict {
  ok: boolean
  reason: string
  /** set to postpone; the row stays pending and becomes eligible again at now + deferMs */
  deferMs?: number | undefined
  /** patient deferrals (e.g. every employee busy) retry indefinitely without burning attempts */
  patient?: boolean | undefined
}

export type Admit = (row: QueueRow) => Promise<AdmissionVerdict>

export interface ConsumeDeps {
  db: Db
  now?: (() => number) | undefined
  maxRows?: number | undefined
  maxAttempts?: number | undefined
  admit?: Admit | undefined
  log?: ((message: string) => void) | undefined
}

export interface ConsumeResult { processed: number; admitted: number; skipped: number; deferred: number; dropped: number; failed: number }

export const recordOnlyAdmit: Admit = async () => ({ ok: false, reason: 'record-only: dispatch not wired (S2)' })

export const runConsumer = async (deps: ConsumeDeps): Promise<ConsumeResult> => {
  const now = (deps.now ?? Date.now)()
  const maxAttempts = deps.maxAttempts ?? 3
  const admit = deps.admit ?? recordOnlyAdmit
  const rows = deps.db
    .select()
    .from(decisionQueue)
    .where(and(eq(decisionQueue.status, 'pending'), lte(decisionQueue.nextEligibleAt, now)))
    .orderBy(asc(decisionQueue.priority), asc(decisionQueue.nextEligibleAt))
    .limit(deps.maxRows ?? 50)
    .all()

  const result: ConsumeResult = { processed: 0, admitted: 0, skipped: 0, deferred: 0, dropped: 0, failed: 0 }
  for (const row of rows) {
    // Lease semantics: claim the row atomically before doing any work. Only the consumer that
    // flips pending → dispatching may dispatch it; a crashed process leaves dispatching rows
    // that the pipeline start resets back to pending.
    const claimed = deps.db
      .update(decisionQueue)
      .set({ status: 'dispatching', updatedAt: now })
      .where(and(eq(decisionQueue.id, row.id), eq(decisionQueue.status, 'pending')))
      .run()
    if (claimed.changes !== 1) continue
    result.processed += 1
    // Row isolation: one bad row (e.g. a board-side 403) must never stall the whole tick again.
    let verdict: AdmissionVerdict
    try {
      verdict = await admit(row)
    } catch (err) {
      const reason = `error: ${String((err as Error).message ?? err).replace(/\s+/g, ' ').slice(0, 160)}`
      deps.db
        .update(decisionQueue)
        .set({ status: 'failed', reason, attempts: row.attempts + 1, updatedAt: now })
        .where(eq(decisionQueue.id, row.id))
        .run()
      result.failed += 1
      deps.log?.(`consumer: row ${row.boardId}:${row.cardId} ${row.kind} failed — ${reason}`)
      continue
    }
    if (verdict.ok) {
      deps.db
        .update(decisionQueue)
        .set({ status: 'consumed', reason: 'admitted', attempts: row.attempts + 1, updatedAt: now })
        .where(eq(decisionQueue.id, row.id))
        .run()
      result.admitted += 1
      continue
    }
    if (verdict.deferMs !== undefined && (verdict.patient === true || row.attempts + 1 < maxAttempts)) {
      deps.db
        .update(decisionQueue)
        .set({
          status: 'pending',
          nextEligibleAt: now + verdict.deferMs,
          attempts: verdict.patient === true ? row.attempts : row.attempts + 1,
          reason: verdict.reason,
          updatedAt: now,
        })
        .where(eq(decisionQueue.id, row.id))
        .run()
      result.deferred += 1
      continue
    }
    const dropping = verdict.deferMs !== undefined // kept deferring past the cap
    deps.db
      .update(decisionQueue)
      .set({ status: dropping ? 'dropped' : 'consumed', reason: verdict.reason, attempts: row.attempts + 1, updatedAt: now })
      .where(eq(decisionQueue.id, row.id))
      .run()
    if (dropping) result.dropped += 1
    else result.skipped += 1
  }
  deps.log?.(`consumer: processed=${result.processed} admitted=${result.admitted} skipped=${result.skipped} deferred=${result.deferred} dropped=${result.dropped} failed=${result.failed}`)
  return result
}

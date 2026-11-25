/**
 * P10 v3 — the single AI door. Every model turn of the event pipeline must pass through here:
 * the eight-gate admission is applied twice (I2 double gate), then the run is dispatched with the
 * card id pointed into the prompt (点名制). There is no force path.
 */
import { eq } from 'drizzle-orm'
import { admit, roleForKind } from './admission.js'
import type { AdmissionContext, Role } from './admission.js'
import type { QueueRow } from './consume.js'
import { cron, pulseState } from '../db/schema.js'
import type { Db } from '../db/index.js'

export const cronIdFor = (boardId: string, role: Role): string => `pulse:${boardId}:${role}`

export interface AttemptResult {
  ran: boolean
  skipped: string | null
  runId: string | null
  state: string
  message: string | null
}

export interface RequestDeps {
  db: Db
  scheduler: {
    attempt: (cronId: string, force: boolean, opts: { cardId?: string; policyAuthorized?: boolean }) => Promise<AttemptResult>
  }
  /** builds the admission context for a row (board snapshot, budgets, inflight, cooldowns) */
  buildContext: (row: QueueRow) => Promise<{ ctx: AdmissionContext; duplicatePending: boolean; mine: boolean }>
  now?: (() => number) | undefined
  log?: ((message: string) => void) | undefined
}

export interface RequestOutcome { ok: boolean; reason: string; runId: string | null; state: string | null }

export const requestAiTurn = async (deps: RequestDeps, row: QueueRow): Promise<RequestOutcome> => {
  const built = await deps.buildContext(row)

  const first = admit(row, built.ctx, { duplicatePending: built.duplicatePending, mine: built.mine })
  if (!first.ok) return { ok: false, reason: first.reason, runId: null, state: null }

  // I2: the gates are re-run at the door itself -- the board/budget may have moved since the queue scan.
  const second = admit(row, built.ctx, { duplicatePending: built.duplicatePending, mine: built.mine })
  if (!second.ok) return { ok: false, reason: `double-gate: ${second.reason}`, runId: null, state: null }

  const role = roleForKind(row.kind)
  const cronId = cronIdFor(row.boardId, role)
  deps.log?.(`requestAiTurn: ${row.boardId}:${row.cardId} ${row.kind} -> ${cronId}`)

  const result = await deps.scheduler.attempt(cronId, false, { cardId: row.cardId, policyAuthorized: true })
  const reason = result.ran ? 'dispatched' : (result.skipped ?? result.message ?? 'unknown')
  const at = (deps.now ?? Date.now)()
  // Keep the operator's switch row honest: in dispatch mode the legacy timer no longer touches
  // pulse rows, so v3 mirrors the outcome onto the row the schedules page displays.
  deps.db
    .update(cron)
    .set({ lastRunAt: at, lastState: result.ran ? 'done' : 'missed' })
    .where(eq(cron.id, cronId))
    .run()
  // remember the dispatch for the cooldown gate
  const dispatchKey = `dispatch:${row.boardId}:${role}:${row.kind}`
  const existing = deps.db.select().from(pulseState).where(eq(pulseState.key, dispatchKey)).get()
  if (existing === undefined) deps.db.insert(pulseState).values({ key: dispatchKey, value: String(at) }).onConflictDoNothing().run()
  else deps.db.update(pulseState).set({ value: String(at) }).where(eq(pulseState.key, dispatchKey)).run()
  return { ok: result.ran, reason, runId: result.runId, state: result.state }
}

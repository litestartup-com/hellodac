/**
 * P10 v3 event-driven pipeline (PLAN-20261123-02): intake + deadline ledger + consumer on one
 * low-frequency timer. Pure code, zero tokens. `record` mode runs alongside the legacy pulse layer
 * and only records decisions; `dispatch` mode is wired in S3.
 */
import { and, eq, lt } from 'drizzle-orm'
import { admit, roleForKind } from './admission.js'
import { buildContext } from './context.js'
import type { ContextDeps } from './context.js'
import { runConsumer, type Admit } from './consume.js'
import { fireDue, refreshDeadlines } from './deadlines.js'
import { runIntake } from './intake.js'
import { latchBlocked } from './latch.js'
import { requestAiTurn } from './request.js'
import type { RequestDeps } from './request.js'
import { inWindow } from './window.js'
import type { Db } from '../db/index.js'
import { decisionQueue, run } from '../db/schema.js'

/** A run still 'running' after this long has no live turn behind it (the runner's own timeout is shorter). */
const STALE_RUN_MS = 45 * 60_000

export interface V3PipelineDeps {
  db: Db
  baseUrl: string
  apiKey: string
  /** project id -> board id */
  boards: Record<string, string>
  mode: 'record' | 'dispatch'
  log?: ((message: string) => void) | undefined
  now?: (() => number) | undefined
  intakeMs?: number | undefined
  /** dispatch mode: the scheduler behind the single AI door */
  scheduler?: RequestDeps['scheduler'] | undefined
  /** dispatch mode: admission context source (budgets, enabled, concurrency, cooldown) */
  context?: Omit<ContextDeps, 'db' | 'baseUrl' | 'apiKey'> | undefined
}

export const startV3Pipeline = (deps: V3PipelineDeps): (() => void) => {
  const intervalMs = deps.intakeMs ?? 20_000
  let tick = 0
  // Single-flight flags: one in-flight tick per stage, so a slow turn never overlaps the next tick.
  let consumerRunning = false
  let intakeRunning = false
  let fireRunning = false
  let refreshRunning = false
  // Boot recovery: rows a dead process left in 'dispatching' go back to pending (re-tried shortly).
  deps.db
    .update(decisionQueue)
    .set({ status: 'pending', nextEligibleAt: (deps.now ?? Date.now)() + 30_000 })
    .where(eq(decisionQueue.status, 'dispatching'))
    .run()
  const scheduler = deps.scheduler
  const context = deps.context
  const decide: Admit | undefined =
    deps.mode === 'dispatch' && scheduler !== undefined && context !== undefined
      ? async (row) => {
          // S4: no-progress latch — code moves the card, never a model.
          if (row.kind === 'sla:blocked') {
            const latch = await latchBlocked({ baseUrl: deps.baseUrl, apiKey: deps.apiKey, now: deps.now }, row)
            return { ok: false, reason: latch.moved ? 'latched' : `latch skipped: ${latch.reason}` }
          }
          const ctxDeps: ContextDeps = { db: deps.db, baseUrl: deps.baseUrl, apiKey: deps.apiKey, ...context }
          const built = await buildContext(ctxDeps, row)
          const first = admit(row, built.ctx, { duplicatePending: built.duplicatePending, mine: built.mine })
          if (!first.ok) return first
          const out = await requestAiTurn(
            { db: deps.db, scheduler, buildContext: async () => built, now: deps.now, log: deps.log },
            row,
          )
          return { ok: out.ok, reason: out.reason, deferMs: out.deferMs, patient: out.patient }
        }
      : undefined
  const timer = setInterval(() => {
    tick += 1
    const nowMs = (deps.now ?? Date.now)()
    // Single-flight: a turn can take minutes, so the 20s timer would otherwise start overlapping
    // consumers that race for the same pending rows (the duplicate-dispatch incident).
    if (!intakeRunning) {
      intakeRunning = true
      void runIntake({ db: deps.db, baseUrl: deps.baseUrl, apiKey: deps.apiKey, boards: deps.boards, now: deps.now })
        .then((rs) => deps.log?.(`intake: ${rs.map((r) => `${r.boardId} pulled=${r.pulled} queued=${r.queued} cursor=${r.cursor}`).join('; ') || 'no boards'}`))
        .catch((error) => deps.log?.(`intake error: ${String(error)}`))
        .finally(() => { intakeRunning = false })
    }
    if (tick % 2 === 0 && !fireRunning) {
      fireRunning = true
      void fireDue({
        db: deps.db, baseUrl: deps.baseUrl, apiKey: deps.apiKey, boards: deps.boards, now: deps.now, log: deps.log,
        windowOpen:
          context === undefined
            ? undefined
            : (project: string, kind: string) => inWindow(context.windowsFor?.(project, roleForKind(kind)) ?? [], new Date(nowMs)),
      })
        .then((r) => deps.log?.(`deadlines: fired=${r.fired} blocked=${r.blocked} cleared=${r.cleared}`))
        .catch((error) => deps.log?.(`deadline error: ${String(error)}`))
        .finally(() => { fireRunning = false })
    }
    if (tick % 30 === 0 && !refreshRunning) {
      refreshRunning = true
      void Promise.all(Object.entries(deps.boards).map(([project, boardId]) =>
        refreshDeadlines({ db: deps.db, baseUrl: deps.baseUrl, apiKey: deps.apiKey, boards: deps.boards, now: deps.now, log: deps.log }, project, boardId)
          .then((r) => deps.log?.(`deadline refresh ${boardId}: seeded=${r.seeded} cleared=${r.cleared}`))
          .catch((error) => deps.log?.(`deadline refresh error ${boardId}: ${String(error)}`)),
      )).finally(() => { refreshRunning = false })
    }
    // Periodic stale-run sweep: the boot reconcile only covers restarts; a turn that died while the
    // manager stayed up would hold a concurrency slot forever (the zombie run).
    if (tick % 15 === 0) {
      const swept = deps.db
        .update(run)
        .set({ state: 'failed', endedAt: nowMs, error: 'stale running run converged (periodic sweep)' })
        .where(and(eq(run.state, 'running'), lt(run.startedAt, nowMs - STALE_RUN_MS)))
        .run()
      if (swept.changes > 0) deps.log?.(`stale runs converged: ${swept.changes}`)
    }
    if (!consumerRunning) {
      consumerRunning = true
      void runConsumer({ db: deps.db, now: deps.now, admit: decide, log: deps.log })
        .catch((error) => deps.log?.(`consumer error: ${String(error)}`))
        .finally(() => { consumerRunning = false })
    }
  }, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

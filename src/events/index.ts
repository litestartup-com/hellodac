/**
 * P10 v3 event-driven pipeline (PLAN-20261123-02): intake + deadline ledger + consumer on one
 * low-frequency timer. Pure code, zero tokens. `record` mode runs alongside the legacy pulse layer
 * and only records decisions; `dispatch` mode is wired in S3.
 */
import { runConsumer, type Admit } from './consume.js'
import { fireDue, refreshDeadlines } from './deadlines.js'
import { runIntake } from './intake.js'
import type { Db } from '../db/index.js'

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
  /** S3: the eight-gate admission used when mode === 'dispatch'. */
  admit?: Admit | undefined
}

export const startV3Pipeline = (deps: V3PipelineDeps): (() => void) => {
  const intervalMs = deps.intakeMs ?? 20_000
  let tick = 0
  const timer = setInterval(() => {
    tick += 1
    void runIntake({ db: deps.db, baseUrl: deps.baseUrl, apiKey: deps.apiKey, boards: deps.boards, now: deps.now })
      .then((rs) => deps.log?.(`intake: ${rs.map((r) => `${r.boardId} pulled=${r.pulled} queued=${r.queued} cursor=${r.cursor}`).join('; ') || 'no boards'}`))
      .catch((error) => deps.log?.(`intake error: ${String(error)}`))
    if (tick % 2 === 0) {
      void fireDue({ db: deps.db, baseUrl: deps.baseUrl, apiKey: deps.apiKey, boards: deps.boards, now: deps.now, log: deps.log })
        .then((r) => deps.log?.(`deadlines: fired=${r.fired} blocked=${r.blocked} cleared=${r.cleared}`))
        .catch((error) => deps.log?.(`deadline error: ${String(error)}`))
    }
    if (tick % 30 === 0) {
      for (const [project, boardId] of Object.entries(deps.boards)) {
        void refreshDeadlines({ db: deps.db, baseUrl: deps.baseUrl, apiKey: deps.apiKey, boards: deps.boards, now: deps.now, log: deps.log }, project, boardId)
          .then((r) => deps.log?.(`deadline refresh ${boardId}: seeded=${r.seeded} cleared=${r.cleared}`))
          .catch((error) => deps.log?.(`deadline refresh error ${boardId}: ${String(error)}`))
      }
    }
    void runConsumer({ db: deps.db, now: deps.now, admit: deps.mode === 'dispatch' ? deps.admit : undefined, log: deps.log })
      .catch((error) => deps.log?.(`consumer error: ${String(error)}`))
  }, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

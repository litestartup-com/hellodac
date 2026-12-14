/**
 * P10 v3 — the eight-gate admission. Pure decision logic: it never calls a model and never writes
 * the board. I2: requestAiTurn runs it twice (double gate); there is no force path.
 */
import type { KanbanTask } from '../board/kanban.js'
import { inWindow } from './window.js'
import type { TimeWindow } from './window.js'

export type Role = 'worker' | 'reviewer' | 'manager'

export interface AdmissionContext {
  now: number
  /** board snapshot for the row's board (null = board unreachable → fail closed, I8) */
  tasks: KanbanTask[] | null
  enabled: (project: string, role: Role) => boolean
  /** the role's dispatch time windows (Asia/Shanghai); empty = always allowed */
  windows: readonly TimeWindow[]
  /** last dispatch time for (project, role, kind); 0 = never */
  lastDispatch: (project: string, role: Role, kind: string) => number
  cooldownMs: number
  budgets: {
    globalDailyUsd: number
    projectDailyUsd: number
    hourlyUsd: number
    spentTodayUsd: number
    spentHourUsd: number
  }
  /** currently running AI turns (all agents) */
  inflight: number
  maxInflight: number
  maxPerAgentInflight: number
  inflightForAgent: number
  /** the row's own attempts so far (progress counter) */
  attempts: number
  maxNoProgress: number
  /** running AI turns on the row's card (card mutex; 0 for card-less rows) */
  cardInflight?: number | undefined
}

export type Verdict =
  | { ok: true }
  | { ok: false; reason: string; deferMs?: number | undefined; patient?: boolean | undefined }

export const roleForKind = (kind: string): Role => {
  if (kind === 'testing.new') return 'reviewer'
  if (kind === 'sla:todo-unclaimed') return 'worker'
  if (kind === 'sla:testing-no-verdict' || kind === 'sla:testing-fail-unreturned') return 'reviewer' // verdict-less / stuck-fail testing cards wake the reviewer, not the manager
  if (kind === 'blocked' || kind.startsWith('sla:')) return 'manager'
  if (kind === 'instruct' || kind === 'patrol') return 'manager'
  return 'worker'
}

/** G4 ownership: does the current card state still match what this event claims? */
export const ownershipCheck = (kind: string, task: KanbanTask | undefined, _mine: boolean): string | null => {
  // manager patrol/instruct rows carry no card-state claim: the manager decides on the board itself
  if (kind === 'patrol' || kind === 'instruct') return null
  if (task === undefined) return 'not-mine: card gone'
  if (kind === 'todo.new') return task.status === 'todo' && (task.assignee_id ?? '') === '' ? null : 'not-mine: already taken'
  if (kind === 'testing.new') return task.status === 'testing' && (task.verdict ?? '').trim() === '' ? null : 'not-mine: verdict already written'
  // fleet v2: both employee rows share one agent id, and the rework card belongs to the project
  // regardless of which session claims it — the doing state is the claim, not the assignee string.
  if (kind === 'doing.return') return task.status === 'doing' ? null : 'not-mine: moved meanwhile'
  if (kind === 'verdict') return 'not-mine: verdict is content, rework arrives as doing.return'
  if (kind === 'blocked') return task.status === 'blocked' ? null : 'not-mine: no longer blocked'
  if (kind === 'sla:todo-unclaimed') return task.status === 'todo' && (task.assignee_id ?? '') === '' ? null : 'not-mine: taken meanwhile'
  if (kind === 'sla:testing-no-verdict') return task.status === 'testing' && (task.verdict ?? '').trim() === '' ? null : 'not-mine: resolved meanwhile'
  if (kind === 'sla:testing-fail-unreturned') return task.status === 'testing' && (task.verdict ?? '').trim().startsWith('fail') ? null : 'not-mine: resolved meanwhile'
  if (kind === 'sla:doing-stale' || kind === 'sla:doing-claimed-stale') return task.status === 'doing' ? null : 'not-mine: moved meanwhile'
  if (kind === 'sla:blocked') return 'latch: handled by the S4 code path, no AI'
  return 'not-mine: unknown kind'
}

export const fingerprintOf = (t: KanbanTask): string =>
  `${t.status}|${t.assignee_id ?? ''}|${t.verdict ?? ''}|${t.updated ?? ''}`

/**
 * The eight gates, in order. Verdict ok = one AI turn is allowed; otherwise a reason (and optional
 * defer, which only moves the row's eligibility time — never blocks other rows).
 */
export const admit = (
  row: { project: string; boardId: string; cardId: string; kind: string; fingerprint: string | null; attempts: number },
  ctx: AdmissionContext,
  opts: { duplicatePending: boolean; mine: boolean },
): Verdict => {
  const role = roleForKind(row.kind)

  // 1. switch
  if (!ctx.enabled(row.project, role)) return { ok: false, reason: 'disabled' }
  // 1b. dispatch time window (Asia/Shanghai). Events are still consumed; the deadline ledger
  // brings the work back when the window opens — nothing is lost, nothing is dispatched outside it.
  if (!inWindow(ctx.windows, new Date(ctx.now))) return { ok: false, reason: 'window' }
  // 2. idempotency (another pending row already covers this card+kind)
  if (opts.duplicatePending) return { ok: false, reason: 'duplicate' }
  // 3. cooldown
  const last = ctx.lastDispatch(row.project, role, row.kind)
  const cooldownLeft = last + ctx.cooldownMs - ctx.now
  if (cooldownLeft > 0) return { ok: false, reason: 'cooldown', deferMs: cooldownLeft }
  // 7. truth freshness (fail closed) — must precede ownership/progress, which need the board
  if (ctx.tasks === null) return { ok: false, reason: 'truth-unavailable', deferMs: 120_000 }
  // 4. ownership
  const task = ctx.tasks?.find((t) => t.id === row.cardId)
  const mineReason = ownershipCheck(row.kind, task, opts.mine)
  if (mineReason !== null) return { ok: false, reason: mineReason }
  // 4b. card mutex: one card, one AI turn. A card that already has a running turn queues the
  // new dispatch instead of letting a second session touch the same card (other cards stay parallel).
  if (row.cardId !== '' && (ctx.cardInflight ?? 0) > 0) return { ok: false, reason: 'card-busy', deferMs: 30_000, patient: true }
  // 5. progress
  if (task !== undefined && row.fingerprint !== null && row.fingerprint === fingerprintOf(task) && row.attempts > 0) {
    if (row.attempts >= ctx.maxNoProgress) return { ok: false, reason: `no-progress(${row.attempts})` }
  }
  // 6. budget (no exemption, manual included)
  const b = ctx.budgets
  if (b.spentTodayUsd >= b.globalDailyUsd) return { ok: false, reason: 'budget: global-daily' }
  if (b.spentTodayUsd >= b.projectDailyUsd) return { ok: false, reason: 'budget: project-daily' }
  if (b.spentHourUsd >= b.hourlyUsd) return { ok: false, reason: 'budget: hourly' }
  // 8. concurrency — a busy fleet queues the work instead of dropping it (patient: retry forever until a slot frees)
  if (ctx.inflight >= ctx.maxInflight) return { ok: false, reason: 'concurrency: global', deferMs: 30_000, patient: true }
  if (ctx.inflightForAgent >= ctx.maxPerAgentInflight) return { ok: false, reason: 'concurrency: agent', deferMs: 30_000, patient: true }
  return { ok: true }
}

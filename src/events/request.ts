/**
 * P10 v3 — the single AI door. Every model turn of the event pipeline must pass through here:
 * the eight-gate admission is applied twice (I2 double gate), then the run is dispatched with the
 * card id pointed into the prompt (点名制). There is no force path.
 */
import { and, count, eq } from 'drizzle-orm'
import { admit, roleForKind } from './admission.js'
import type { AdmissionContext, Role } from './admission.js'
import type { QueueRow } from './consume.js'
import { cron, pulseState, run } from '../db/schema.js'
import type { Db } from '../db/index.js'
import { isInstructionCard } from './intake.js'

export const cronIdFor = (boardId: string, role: Role): string => `pulse:${boardId}:${role}`

/** Fleet v2: worker employees are `pulse:<board>:worker:1/2`; each row holds its own session. */
export const workerCronIds = (boardId: string): string[] => [`pulse:${boardId}:worker:1`, `pulse:${boardId}:worker:2`]

/** Pick the idle employee (no running turn on its row); null = every employee busy. */
export const pickWorkerCronId = (db: Db, boardId: string): string | null => {
  for (const id of workerCronIds(boardId)) {
    const n = db
      .select({ n: count() })
      .from(run)
      .where(and(eq(run.cronId, id), eq(run.state, 'running')))
      .all()[0]?.n ?? 0
    if (n === 0) return id
  }
  return null
}

/** 开工包: the card itself + the project's freshest capsules, so the employee starts warm. */
export const buildCardBrief = (ctx: AdmissionContext, cardId: string): string => {
  const tasks = ctx.tasks ?? []
  const card = tasks.find((t) => t.id === cardId)
  if (card === undefined) return ''
  const line = (s: string | null | undefined, cap: number): string => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, cap)
  const parts = [
    `卡单：${line(card.title, 200)}`,
    `验收标准：${line(card.acceptance, 400) || '（卡上未写）'}`,
    `描述：${line(card.desc, 400) || '（无）'}`,
    `本卡胶囊：${line(card.capsule, 800) || '（无）'}`,
  ]
  const others = tasks
    .filter((t) => t.id !== cardId && (t.capsule ?? '').trim() !== '')
    .slice(0, 5)
    .map((t) => `- [${t.status}] ${line(t.id, 40)}: ${line(t.capsule, 160)}`)
  if (others.length > 0) parts.push(`同项目最近便签：\n${others.join('\n')}`)
  parts.push('开工先读项目仓库里的 CONTEXT/INDEX/RULE 再动手。')
  return parts.join('\n')
}

/**
 * 经理巡逻的增量待办清单（token 零浪费）：只列出本次变化涉及的 actionable 卡，每卡 ≤200 字，
 * 由服务端从板快照生成——AI 不再读全板。SKIP 卡与无关卡一律不进清单。
 */
export const patrolDelta = (ctx: AdmissionContext): string => {
  const tasks = ctx.tasks ?? []
  const line = (s: string | null | undefined, cap: number): string => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, cap)
  const lines: string[] = []
  for (const t of tasks) {
    if ((t.capsule ?? '').includes('[SKIP]')) continue
    if (t.status === 'blocked') {
      lines.push(`[blocked] ${t.id} | ${line(t.title, 60)} | 原因:${line(t.blocked_reason, 80)} | 胶囊尾:${line(t.capsule, 120)}`)
    } else if (t.status === 'ops' && isInstructionCard(t.title)) {
      lines.push(`[指令] ${t.id} | ${line(t.title, 60)} | 内容:${line(t.desc, 150)}`)
    }
  }
  const stale = tasks.filter(
    (t) =>
      (t.status === 'doing' && Date.now() - (Date.parse(t.claimed_at ?? '') || 0) > 30 * 60_000) ||
      (t.status === 'testing' && (t.verdict ?? '').trim() === '' && Date.now() - (Date.parse(t.reviewed_at ?? '') || 0) > 15 * 60_000),
  )
  for (const t of stale.slice(0, 5)) lines.push(`[停滞] ${t.id} | ${line(t.title, 60)} | status=${t.status}`)
  return lines.slice(0, 12).join('\n') || '（本次无待办变化）'
}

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
    attempt: (cronId: string, force: boolean, opts: { cardId?: string; policyAuthorized?: boolean; cardBrief?: string | null }) => Promise<AttemptResult>
  }
  /** builds the admission context for a row (board snapshot, budgets, inflight, cooldowns) */
  buildContext: (row: QueueRow) => Promise<{ ctx: AdmissionContext; duplicatePending: boolean; mine: boolean }>
  now?: (() => number) | undefined
  log?: ((message: string) => void) | undefined
}

export interface RequestOutcome { ok: boolean; reason: string; runId: string | null; state: string | null; deferMs?: number; patient?: boolean }

export const requestAiTurn = async (deps: RequestDeps, row: QueueRow): Promise<RequestOutcome> => {
  const built = await deps.buildContext(row)

  const first = admit(row, built.ctx, { duplicatePending: built.duplicatePending, mine: built.mine })
  if (!first.ok) return { ok: false, reason: first.reason, runId: null, state: null }

  // I2: the gates are re-run at the door itself -- the board/budget may have moved since the queue scan.
  const second = admit(row, built.ctx, { duplicatePending: built.duplicatePending, mine: built.mine })
  if (!second.ok) return { ok: false, reason: `double-gate: ${second.reason}`, runId: null, state: null }

  const role = roleForKind(row.kind)
  const cronId = role === 'worker' ? pickWorkerCronId(deps.db, row.boardId) : cronIdFor(row.boardId, role)
  if (cronId === null) {
    // Fleet v2: every employee busy → 排队重试，不丢单。patient 让该行无限 30s 重试，直到有员工腾出来。
    return { ok: false, reason: 'busy: all employees have a running turn', runId: null, state: null, deferMs: 30_000, patient: true }
  }
  deps.log?.(`requestAiTurn: ${row.boardId}:${row.cardId} ${row.kind} -> ${cronId}`)

  const brief = row.kind === 'patrol' ? patrolDelta(built.ctx) : buildCardBrief(built.ctx, row.cardId)
  const opts: { cardId?: string; policyAuthorized: true; cardBrief: string } = { policyAuthorized: true, cardBrief: brief }
  if (row.cardId !== '') opts.cardId = row.cardId
  const result = await deps.scheduler.attempt(cronId, false, opts)
  const reason = result.ran ? 'dispatched' : (result.skipped ?? result.message ?? 'unknown')
  const at = (deps.now ?? Date.now)()
  if (!result.ran && result.skipped === 'busy') {
    // Fleet v2: scheduler-level slot busy → 排队重试（patient），不记录派发（冷却不因此计时）。
    deps.db
      .update(cron)
      .set({ lastRunAt: at, lastState: 'missed' })
      .where(eq(cron.id, cronId))
      .run()
    return { ok: false, reason: `busy: ${result.message ?? 'no session slot'}`, runId: null, state: null, deferMs: 30_000, patient: true }
  }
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

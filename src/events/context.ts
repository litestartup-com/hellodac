/**
 * P10 v3 — admission context builder: reads the real ledgers (usage_record, run, pulse_state,
 * decision_queue) and the live board so the eight gates judge the truth, not a cache.
 */
import { and, count, eq, lt, sql } from 'drizzle-orm'
import { fetchKanbanBoard } from '../board/kanban.js'
import type { KanbanTask } from '../board/kanban.js'
import type { Db } from '../db/index.js'
import { decisionQueue, pulseState, run, usageRecord } from '../db/schema.js'
import { currentDay, daySpend } from '../usage/store.js'
import { roleForKind } from './admission.js'
import type { AdmissionContext, Role } from './admission.js'
import type { TimeWindow } from './window.js'
import type { QueueRow } from './consume.js'

const USD_TO_MICRO = 1_000_000

export interface ContextDeps {
  db: Db
  baseUrl: string
  apiKey: string
  budgets: { globalDailyUsd: number; projectDailyUsd: number; hourlyUsd: number }
  cooldownMs: number
  maxInflight: number
  maxPerAgentInflight: number
  maxNoProgress: number
  agentFor: (project: string, role: Role) => string | null
  enabled: (project: string, role: Role) => boolean
  /** dispatch time windows for the role; empty = always */
  windowsFor?: ((project: string, role: Role) => readonly TimeWindow[]) | undefined
  /** which board identity counts as "mine" for worker ownership (doing.return) */
  mineFor?: ((row: QueueRow, task: KanbanTask) => boolean) | undefined
  fetchBoard?: typeof fetchKanbanBoard | undefined
  now?: (() => number) | undefined
}

export interface BuiltContext { ctx: AdmissionContext; duplicatePending: boolean; mine: boolean }

export const buildContext = async (deps: ContextDeps, row: QueueRow): Promise<BuiltContext> => {
  const now = (deps.now ?? Date.now)()
  const role = roleForKind(row.kind)

  const tasks = await (deps.fetchBoard ?? fetchKanbanBoard)(deps.baseUrl, deps.apiKey, row.boardId)
    .then((b) => b.tasks)
    .catch(() => null)

  const day = currentDay(now)
  const fleet = daySpend(deps.db, day, undefined)
  const project = daySpend(deps.db, day, row.project)
  const hourly = deps.db
    .all<{ c: number }>(sql`select coalesce(sum(${usageRecord.cost}), 0) as c from usage_record where at >= ${now - 3_600_000} and at < ${now + 60_000}`)

  const inflightRows = deps.db.select({ n: count() }).from(run).where(eq(run.state, 'running')).all()
  const agentId = deps.agentFor(row.project, role)
  const inflightForAgent =
    agentId === null
      ? 0
      : (deps.db
          .select({ n: count() })
          .from(run)
          .where(and(eq(run.state, 'running'), eq(run.agentId, agentId)))
          .all()[0]?.n ?? 0)

  // Card mutex: a card that already has a running turn must not get a second one.
  const cardInflight =
    row.cardId === ''
      ? 0
      : (deps.db
          .select({ n: count() })
          .from(run)
          .where(and(eq(run.state, 'running'), eq(run.cardId, row.cardId)))
          .all()[0]?.n ?? 0)

  const dispatchKey = `dispatch:${row.boardId}:${role}:${row.kind}`
  const lastRow = deps.db.select().from(pulseState).where(eq(pulseState.key, dispatchKey)).get()
  const lastDispatch = lastRow === undefined ? 0 : Number(lastRow.value) || 0

  const dupRow = deps.db
    .select({ n: count() })
    .from(decisionQueue)
    .where(
      and(
        eq(decisionQueue.boardId, row.boardId),
        eq(decisionQueue.cardId, row.cardId),
        eq(decisionQueue.kind, row.kind),
        eq(decisionQueue.status, 'pending'),
        lt(decisionQueue.id, row.id),
      ),
    )
    .all()[0]
  const duplicatePending = (dupRow?.n ?? 0) > 0

  const task = tasks?.find((t) => t.id === row.cardId)
  const mine = task === undefined ? false : (deps.mineFor?.(row, task) ?? true)

  const ctx: AdmissionContext = {
    now,
    tasks,
    enabled: (p: string, r: Role) => deps.enabled(p, r),
    windows: deps.windowsFor?.(row.project, role) ?? [],
    lastDispatch: (_p: string, _r: Role, _k: string) => lastDispatch,
    cooldownMs: deps.cooldownMs,
    budgets: {
      globalDailyUsd: deps.budgets.globalDailyUsd,
      projectDailyUsd: deps.budgets.projectDailyUsd,
      hourlyUsd: deps.budgets.hourlyUsd,
      spentTodayUsd: fleet.costMicroUsd / USD_TO_MICRO,
      spentHourUsd: (hourly[0]?.c ?? 0) / USD_TO_MICRO,
    },
    inflight: inflightRows[0]?.n ?? 0,
    maxInflight: deps.maxInflight,
    maxPerAgentInflight: deps.maxPerAgentInflight,
    inflightForAgent,
    attempts: row.attempts,
    maxNoProgress: deps.maxNoProgress,
    cardInflight,
  }
  void project
  return { ctx, duplicatePending, mine }
}

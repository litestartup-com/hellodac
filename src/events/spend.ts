/**
 * P10 v3 S4 — cost observability: fleet spend today / this hour / per role, straight from the
 * usage ledger. Pure code; feeds the situation-card spend line and the fleet-cost card.
 */
import { and, eq, gte, lt, sql } from 'drizzle-orm'
import type { Db } from '../db/index.js'
import { agent, run, usageRecord } from '../db/schema.js'
import { currentDay, daySpend } from '../usage/store.js'

const USD_TO_MICRO = 1_000_000

export interface SpendSummary {
  todayUsd: number
  hourUsd: number
  /** role (worker/reviewer/manager/null) -> USD spent today */
  byRole: Record<string, number>
}

export const fleetSpend = (db: Db, now: number = Date.now()): SpendSummary => {
  const { costMicroUsd } = daySpend(db, currentDay(now), undefined)
  const hourRow = db
    .all<{ c: number }>(sql`select coalesce(sum(${usageRecord.cost}), 0) as c from usage_record where at >= ${now - 3_600_000} and at < ${now + 60_000}`)
  const range = dayRange(now)
  const byRoleRows = db
    .select({ role: agent.role, c: sql<number>`COALESCE(SUM(${usageRecord.cost}), 0)`.as('c') })
    .from(usageRecord)
    .innerJoin(run, eq(run.id, usageRecord.runId))
    .innerJoin(agent, eq(agent.id, run.agentId))
    .where(and(gte(usageRecord.at, range.start), lt(usageRecord.at, range.end)))
    .groupBy(agent.role)
    .all()
  const byRole: Record<string, number> = {}
  for (const row of byRoleRows) byRole[row.role ?? 'fleet'] = (row.c ?? 0) / USD_TO_MICRO
  return { todayUsd: costMicroUsd / USD_TO_MICRO, hourUsd: (hourRow[0]?.c ?? 0) / USD_TO_MICRO, byRole }
}

/** today's [start, end) in ms (UTC, same buckets as currentDay/daySpend). */
const dayRange = (now: number): { start: number; end: number } => {
  const day = currentDay(now)
  const start = Date.parse(`${day}T00:00:00Z`)
  const end = Date.parse(`${day}T00:00:00Z`) + 86_400_000
  void now
  return { start, end }
}

export interface SpendAlertThresholds { hourlyUsd?: number | undefined; dailyUsd?: number | undefined }

export const spendAlerts = (spend: SpendSummary, thresholds: SpendAlertThresholds): string[] => {
  const alerts: string[] = []
  if (thresholds.hourlyUsd !== undefined && spend.hourUsd >= thresholds.hourlyUsd) {
    alerts.push(`hourly spend $${spend.hourUsd.toFixed(2)} >= $${thresholds.hourlyUsd.toFixed(2)}`)
  }
  if (thresholds.dailyUsd !== undefined && spend.todayUsd >= thresholds.dailyUsd) {
    alerts.push(`today spend $${spend.todayUsd.toFixed(2)} >= $${thresholds.dailyUsd.toFixed(2)}`)
  }
  return alerts
}

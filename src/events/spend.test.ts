import assert from 'node:assert/strict'
import test from 'node:test'
import { openDb } from '../db/index.js'
import { agent, run, usageRecord } from '../db/schema.js'
import { fleetSpend, spendAlerts } from './spend.js'

// Fixed midday anchor: the -4h seed must stay inside the same UTC day (the test used to flake
// between 00:00 and 04:00 UTC, when Date.now() - 4h landed on the previous day).
const NOW = Date.UTC(2026, 0, 15, 12, 0)

test('fleetSpend: today, hour and per-role split', () => {
  const db = openDb(':memory:').db
  for (const [id, role] of [['w', 'worker'], ['r', 'reviewer'], ['m', 'manager']] as const) {
    db.insert(agent).values({ id, name: id, workspacePath: `/tmp/${id}`, endpoint: id, role, createdAt: NOW }).run()
  }
  const seed = (rid: string, a: string, cost: number, at: number) => {
    db.insert(run).values({ id: rid, agentId: a, trigger: 'cron', state: 'done', startedAt: at, endedAt: at }).run()
    db.insert(usageRecord).values({ runId: rid, cost, at }).run()
  }
  seed('r1', 'w', 1_000_000, NOW - 60_000) // worker, this hour
  seed('r2', 'r', 500_000, NOW - 60_000) // reviewer, this hour
  seed('r3', 'm', 1_500_000, NOW - 4 * 3_600_000) // manager, today but not this hour
  const s = fleetSpend(db, NOW)
  assert.equal(s.todayUsd, 3)
  assert.equal(s.hourUsd, 1.5)
  assert.equal(s.byRole.worker, 1)
  assert.equal(s.byRole.reviewer, 0.5)
  assert.equal(s.byRole.manager, 1.5)
})

test('spendAlerts: thresholds', () => {
  const s = { todayUsd: 16, hourUsd: 1.2, byRole: {} }
  assert.deepEqual(spendAlerts(s, { hourlyUsd: 1 }), ['hourly spend $1.20 >= $1.00'])
  assert.deepEqual(spendAlerts(s, { dailyUsd: 20 }), [])
  assert.deepEqual(spendAlerts(s, { hourlyUsd: 2, dailyUsd: 10 }), ['today spend $16.00 >= $10.00'])
  assert.deepEqual(spendAlerts(s, {}), [])
})

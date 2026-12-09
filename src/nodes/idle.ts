/**
 * Fleet P10 — the idle reaper, two-stage.
 *
 * Stage 1 (60 idle minutes, and no pulse within the next 5 minutes): put the node to *sleep* — the
 * container is stopped but kept, so the next wake is a `container.start()` (~1-2s).
 * Stage 2 (24 hours asleep): remove the container; the volume keeps the sessions, and a later wake
 * recreates it (~7-12s). The decision is pure so the policy is testable without docker.
 *
 * Only worker-role agents are reaped: the manager and the reviewer are needed every few minutes, so
 * sleeping them would only add latency.
 */
import { and, desc, eq, ne } from 'drizzle-orm'
import type { AppConfig } from '../config.js'
import type { Db } from '../db/index.js'
import { schema } from '../db/index.js'
import { activeRunCount } from '../runner.js'

export interface IdleCandidate {
  agentId: string
  role: string | null
  activeRuns: number
  lastRunEndedAt: number | null
  /** Supervisor state: live | asleep | cold | starting | ... */
  state: string | null
  /** When the current state began (used for the 24h cleanup). */
  stateSince: number | null
  /** Minutes until this agent's next scheduled pulse; null = no schedule. */
  minutesUntilNext: number | null
}

export interface IdlePolicy {
  idleMinutes: number
  /** Do not sleep when the next pulse is this close (avoids stop-then-immediately-wake). */
  wakeGuardMinutes: number
  removeAfterHours: number
}

export const DEFAULT_IDLE_POLICY: IdlePolicy = { idleMinutes: 60, wakeGuardMinutes: 1, removeAfterHours: 24 }

export const shouldSleep = (candidate: IdleCandidate, now: number, policy: IdlePolicy): boolean => {
  if (candidate.role !== 'worker') return false
  if (candidate.state !== 'live') return false
  if (candidate.activeRuns > 0) return false
  if (candidate.lastRunEndedAt === null) return false
  if (now - candidate.lastRunEndedAt < policy.idleMinutes * 60_000) return false
  if (candidate.minutesUntilNext !== null && candidate.minutesUntilNext <= policy.wakeGuardMinutes) return false
  return true
}

export const shouldRemove = (candidate: IdleCandidate, now: number, policy: IdlePolicy): boolean => {
  if (candidate.role !== 'worker') return false
  if (candidate.state !== 'asleep') return false
  if (candidate.stateSince === null) return false
  return now - candidate.stateSince >= policy.removeAfterHours * 3_600_000
}

export interface IdleReaperDeps {
  listCandidates: () => IdleCandidate[]
  sleep?: ((agentId: string) => Promise<unknown> | unknown) | undefined
  remove?: ((agentId: string) => Promise<unknown> | unknown) | undefined
  now?: (() => number) | undefined
  policy?: IdlePolicy | undefined
  log?: ((message: string) => void) | undefined
}

/** One sweep. Returns what it did, for logs and tests. */
export const sweepIdle = async (deps: IdleReaperDeps): Promise<{ slept: string[]; removed: string[] }> => {
  const now = (deps.now ?? Date.now)()
  const policy = deps.policy ?? DEFAULT_IDLE_POLICY
  const slept: string[] = []
  const removed: string[] = []
  for (const candidate of deps.listCandidates()) {
    if (shouldRemove(candidate, now, policy)) {
      try {
        await deps.remove?.(candidate.agentId)
        removed.push(candidate.agentId)
        deps.log?.(`idle reaper: removed ${candidate.agentId} after ${policy.removeAfterHours}h asleep`)
      } catch (error) {
        deps.log?.(`idle reaper: ${candidate.agentId} remove failed (${String(error)})`)
      }
      continue
    }
    if (shouldSleep(candidate, now, policy)) {
      try {
        await deps.sleep?.(candidate.agentId)
        slept.push(candidate.agentId)
        deps.log?.(`idle reaper: ${candidate.agentId} asleep after ${policy.idleMinutes} idle minutes`)
      } catch (error) {
        deps.log?.(`idle reaper: ${candidate.agentId} sleep failed (${String(error)})`)
      }
    }
  }
  return { slept, removed }
}

export interface ReaperWiring {
  db: Db
  config: AppConfig
  stateOf: (agentId: string) => { state: string; stateSince: number } | null
  nextRunAt: (agentId: string) => number | null
  sleep: (agentId: string) => Promise<unknown> | unknown
  remove: (agentId: string) => Promise<unknown> | unknown
  log?: ((message: string) => void) | undefined
  intervalMs?: number | undefined
  policy?: IdlePolicy | undefined
}

/**
 * Wire the reaper into a running manager. Every five minutes it recomputes from the database and the
 * supervisor state; a missed sweep costs nothing.
 */
export const startIdleReaper = (deps: ReaperWiring): (() => void) => {
  const policy = deps.policy ?? {
    idleMinutes: Math.max(Number(process.env.FLEET_IDLE_MINUTES ?? DEFAULT_IDLE_POLICY.idleMinutes) || DEFAULT_IDLE_POLICY.idleMinutes, 1),
    wakeGuardMinutes: Math.max(Number(process.env.FLEET_WAKE_GUARD_MINUTES ?? DEFAULT_IDLE_POLICY.wakeGuardMinutes) || DEFAULT_IDLE_POLICY.wakeGuardMinutes, 0),
    removeAfterHours: Math.max(Number(process.env.FLEET_REMOVE_AFTER_HOURS ?? DEFAULT_IDLE_POLICY.removeAfterHours) || DEFAULT_IDLE_POLICY.removeAfterHours, 1),
  }
  const listCandidates = (): IdleCandidate[] =>
    Object.values(deps.config.agents)
      .filter((agent) => agent.role === 'worker')
      .map((agent) => {
        // Only real turns count as activity. A pulse that the zero-token gate skipped writes a run row
        // too; counting it would reset the idle clock every ten minutes and the worker would never sleep
        // (observed in production: nodes stayed up for ten hours with a 60-minute idle window).
        const last = deps.db
          .select()
          .from(schema.run)
          .where(and(eq(schema.run.agentId, agent.id), ne(schema.run.state, 'skipped'), ne(schema.run.state, 'missed')))
          .orderBy(desc(schema.run.startedAt))
          .limit(1)
          .all()[0]
        const supervisorState = deps.stateOf(agent.id)
        const next = deps.nextRunAt(agent.id)
        return {
          agentId: agent.id,
          role: agent.role ?? null,
          activeRuns: activeRunCount(agent.id),
          lastRunEndedAt: last?.endedAt ?? null,
          state: supervisorState?.state ?? null,
          stateSince: supervisorState?.stateSince ?? null,
          minutesUntilNext: next === null ? null : Math.max(0, Math.round((next - Date.now()) / 60_000)),
        }
      })

  // Jitter the first sweep (and every sweep) so a fixed 5-minute timer cannot phase-lock with the
  // 10-minute pulses: that is exactly why a 60-minute-idle worker never slept in production.
  let timer: ReturnType<typeof setTimeout> | null = null
  const schedule = (): void => {
    const jitter = Math.floor(Math.random() * 90_000)
    timer = setTimeout(() => {
      sweep()
      schedule()
    }, (deps.intervalMs ?? 5 * 60_000) + jitter)
  }
  const sweep = (): void => {
    // P10 debug: when FLEET_REAPER_DEBUG=1, print why each worker is or is not sleeping. This is what
    // turns "it never sleeps" into a one-line diagnosis (state / idle minutes / next pulse / active).
    if ((process.env.FLEET_REAPER_DEBUG ?? '') === '1') {
      for (const c of listCandidates()) {
        const idleMin = c.lastRunEndedAt === null ? null : Math.round((Date.now() - c.lastRunEndedAt) / 60000)
        deps.log?.(
          `idle reaper debug: ${c.agentId} state=${c.state ?? 'null'} idle=${idleMin ?? 'never'}min active=${c.activeRuns} nextPulse=${c.minutesUntilNext ?? 'none'}min shouldSleep=${shouldSleep(c, Date.now(), policy)}`,
        )
      }
    }
    void sweepIdle({ listCandidates, sleep: deps.sleep, remove: deps.remove, policy, log: deps.log }).catch((error: unknown) => {
      deps.log?.(`idle reaper sweep failed: ${String(error)}`)
    })
  }
  schedule()
  ;(timer as unknown as { unref?: () => void } | null)?.unref?.()
  deps.log?.(
    `idle reaper: started (sleep after ${policy.idleMinutes}min, wake guard ${policy.wakeGuardMinutes}min, remove after ${policy.removeAfterHours}h)`,
  )
  return () => {
    if (timer !== null) clearTimeout(timer)
  }
}

/**
 * Fleet P4 (corrected) — agent lifecycle through the supervisor.
 *
 * The first attempt talked to docker directly (`dac-node-<id>` start/stop). That fights the supervisor,
 * whose `stop()` is *stop and remove* ("all the state is in the volumes"): stopping a node behind its
 * back left the fleet with no containers and no way to recreate them. Production proved it on
 * 2026-11-18 — this module is the fix: every lifecycle action goes through the supervisor, and readiness
 * is polled up to the node's own `ready_timeout_ms` instead of a fixed sleep.
 */
import type { AppConfig } from '../config.js'
import { connect } from 'node:net'
import type { NodeSupervisor } from './supervisor.js'

export type EnsureLiveResult = 'live' | 'unmanaged' | 'timeout'

export interface AgentLifecycle {
  /** Start the agent's node if it is not live and wait until it is (or the ready timeout expires). */
  ensureLive(agentId: string): Promise<EnsureLiveResult>
  /** Stop the node. The supervisor owns stop/remove; the volume keeps the sessions. */
  stop(agentId: string): void
  /** Stop but keep the container (the 60-minute sleep); wake is then ~1-2s. */
  sleep(agentId: string): void
  /** Remove the container of a node that has slept past the cleanup window. */
  removeSleeping(agentId: string): Promise<void>
  /** Current supervisor state for the node ('live' | 'asleep' | 'cold' | ...), or null when unmanaged. */
  stateOf(agentId: string): { state: string; stateSince: number } | null
}

export interface LifecycleRuntime {
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  pollMs?: number
  /** True when the node's HTTP port accepts a connection. A supervisor that says "live" is not
   *  enough: after a manager restart it can hold a stale live state while the process is dead. */
  reachable?: (agentId: string) => Promise<boolean>
}

/** TCP probe against the agent's endpoint host:port (from `http://host:port`). */
const tcpProbe = (url: string | undefined): ((agentId: string) => Promise<boolean>) | undefined => {
  if (url === undefined) return undefined
  let host = ''
  let port = 0
  try {
    const parsed = new URL(url)
    host = parsed.hostname
    port = Number(parsed.port)
  } catch {
    return undefined
  }
  if (host === '' || port === 0) return undefined
  return () =>
    new Promise<boolean>((resolve) => {
      const socket = connect({ host, port })
      const done = (ok: boolean) => {
        socket.destroy()
        resolve(ok)
      }
      socket.setTimeout(2_000)
      socket.once('connect', () => done(true))
      socket.once('timeout', () => done(false))
      socket.once('error', () => done(false))
    })
}

export const makeAgentLifecycle = (
  supervisors: Map<string, NodeSupervisor>,
  config: AppConfig,
  runtime: LifecycleRuntime = {},
): AgentLifecycle => {
  const sleep = runtime.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const now = runtime.now ?? Date.now
  const pollMs = runtime.pollMs ?? 1_000

  const inFlight = new Map<string, Promise<EnsureLiveResult>>()
  const lastStartAt = new Map<string, number>()
  const cooldownMs = 30_000

  return {
    async ensureLive(agentId: string): Promise<EnsureLiveResult> {
      // Single-flight: four pulses can fire in the same minute; two overlapping starts make the
      // supervisor treat the first container as an orphan and remove it -- that was the "nodes keep
      // disappearing" loop. One start per node at a time, plus a cooldown, is the fix.
      const running = inFlight.get(agentId)
      if (running !== undefined) return await running
      const task = (async (): Promise<EnsureLiveResult> => {
        const supervisor = supervisors.get(agentId)
        const spawn = config.endpoints[agentId]?.spawn
        if (supervisor === undefined || spawn === undefined || spawn === null) return 'unmanaged'
        const stateNow = (): string => supervisor.current.state as string
        const reachable = runtime.reachable ?? tcpProbe(config.endpoints[agentId]?.url)
        const isUp = async (): Promise<boolean> => {
          if (stateNow() !== 'live') return false
          if (reachable === undefined) return true
          return await reachable(agentId)
        }

        if (await isUp()) return 'live'

        const last = lastStartAt.get(agentId) ?? 0
        const cooling = now() - last < cooldownMs
        if (stateNow() === 'live') {
          await supervisor.reconcile().catch(() => false)
        } else if (stateNow() === 'asleep') {
          supervisor.wake()
          lastStartAt.set(agentId, now())
        } else if (!cooling) {
          supervisor.start(spawn)
          lastStartAt.set(agentId, now())
        }

        const deadline = now() + spawn.readyTimeoutMs
        while (now() < deadline) {
          if (await isUp()) return 'live'
          await sleep(pollMs)
        }
        return 'timeout'
      })()
      inFlight.set(agentId, task)
      try {
        return await task
      } finally {
        inFlight.delete(agentId)
      }
    },

    stop(agentId: string): void {
      supervisors.get(agentId)?.stop()
    },

    sleep(agentId: string): void {
      supervisors.get(agentId)?.sleep()
    },

    async removeSleeping(agentId: string): Promise<void> {
      await supervisors.get(agentId)?.removeSleeping()
    },

    stateOf(agentId: string) {
      const supervisor = supervisors.get(agentId)
      if (supervisor === undefined) return null
      return { state: supervisor.current.state as string, stateSince: supervisor.current.stateSince }
    },
  }
}

/** A lifecycle for managers that do not own nodes (read-only deployments, route tests). */
export const NOOP_LIFECYCLE: AgentLifecycle = {
  ensureLive: async () => 'unmanaged',
  stop: () => {},
  sleep: () => {},
  removeSleeping: async () => {},
  stateOf: () => null,
}

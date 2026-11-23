/**
 * Fleet P3/P4 — node lifecycle for the worker-session architecture.
 *
 * Workers are scaled to zero when idle and started again when a pulse arrives; a card's session gets its
 * own working directory (a git worktree) so two cards on one agent never share a tree.
 *
 * The docker access is injected so this stays unit-testable: the real caller passes a Dockerode client,
 * tests pass a fake with one container.
 */
import Dockerode from 'dockerode'

export interface LifecycleDeps {
  /** Structural on purpose: production passes Dockerode, tests pass a one-container fake. */
  docker?: { getContainer: (name: string) => unknown } | undefined
  log?: (message: string) => void
  /** Measured on 2026-11-10: a stopped node serves its first turn after ~12s. */
  bootWaitMs?: number
  sleep?: (ms: number) => Promise<void>
}

export interface NodeContainer {
  inspect(): Promise<{ State?: { Running?: boolean } }>
  start(): Promise<unknown>
  stop(options?: { t?: number }): Promise<unknown>
}

const containerName = (agentId: string): string => `dac-node-${agentId}`

const get = (deps: LifecycleDeps, agentId: string): NodeContainer => {
  const docker = deps.docker ?? new Dockerode()
  return docker.getContainer(containerName(agentId)) as unknown as NodeContainer
}

export interface EnsureResult {
  /** True when this call started a stopped container. */
  started: boolean
  /** True when the container exists at all (false = the manager never spawned it). */
  exists: boolean
}

/**
 * Make sure the agent's node container is running. A missing container is reported, not created: node
 * creation belongs to the supervisor (it owns the spec and the volume), and silently creating one here
 * would resurrect an agent the operator removed from the config.
 */
export const ensureNodeRunning = async (agentId: string, deps: LifecycleDeps = {}): Promise<EnsureResult> => {
  const container = get(deps, agentId)
  let running = false
  try {
    const info = await container.inspect()
    running = info.State?.Running === true
  } catch {
    return { started: false, exists: false }
  }
  if (running) return { started: false, exists: true }

  try {
    await container.start()
  } catch (error) {
    deps.log?.(`node ${agentId}: start failed (${error instanceof Error ? error.message : String(error)})`)
    return { started: false, exists: true }
  }

  const wait = deps.bootWaitMs ?? 11_000
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  if (wait > 0) await sleep(wait)
  deps.log?.(`node ${agentId}: started after idle stop, waited ${wait}ms for readiness`)
  return { started: true, exists: true }
}

/** Stop an idle node; the volume stays, so its sessions survive for the next start. */
export const stopNode = async (agentId: string, deps: LifecycleDeps = {}): Promise<boolean> => {
  const container = get(deps, agentId)
  try {
    const info = await container.inspect()
    if (info.State?.Running !== true) return false
    await container.stop({ t: 5 })
    deps.log?.(`node ${agentId}: stopped (idle)`)
    return true
  } catch {
    return false
  }
}

/** A card's private worktree path: `<workspace>/.worktrees/<safe card id>`. */
export const worktreePath = (workspacePath: string, cardId: string): string => {
  const safe = cardId.replace(/[^A-Za-z0-9._-]/g, '-')
  return `${workspacePath.replace(/\/+$/, '')}/.worktrees/${safe}`
}

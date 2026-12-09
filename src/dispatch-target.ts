/**
 * Fleet R3 — trigger targets.
 *
 * A cron, a webhook or a dispatch may name an agent directly (the old shape) or name a **role**
 * (plus an optional project) and let the manager resolve it. Resolving at fire time is what lets an
 * operator add or replace a node without editing every schedule: the role stays the same, the
 * instance behind it may change.
 */
import { resolveRoleId, type ResolvedRole } from './roles.js'

export interface DispatchSelector {
  /** Direct agent id (legacy shape). Mutually exclusive with `role`. */
  agentId?: string | undefined
  /** Role id (built-in, legacy alias, or a custom role from `roles:`). */
  role?: string | undefined
  /** Restrict role resolution to one project; `null` means the fleet-level agent. */
  project?: string | null | undefined
}

export interface DispatchTarget {
  agentId: string
  role: string | null
  projectId: string | null
}

export type TargetFailureCode = 'ambiguous_selector' | 'unknown_agent' | 'unknown_role' | 'no_matching_agent'

export interface TargetFailure {
  error: TargetFailureCode
  detail: string
}

export interface TargetableAgent {
  id: string
  role?: string | null
  projectId?: string | null
}

export const isTargetFailure = (value: DispatchTarget | TargetFailure): value is TargetFailure =>
  (value as TargetFailure).error !== undefined

/** Normalise an agent's role spelling: custom ids stay as-is, legacy brain/dev fold into manager/worker. */
const canonicalRole = (raw: string | null | undefined): string | null => {
  if (!raw) return null
  return resolveRoleId(raw) ?? raw
}

const cursorKey = (role: string, project: string | null | undefined): string =>
  `${role}|${project === undefined ? '*' : project ?? '<fleet>'}`

/**
 * Resolve a selector into a concrete agent.
 *
 * - `agentId` wins when present and must exist.
 * - `role` resolves against the live agent list; when several agents match, the pick rotates
 *   round-robin per (role, project) so cron ticks spread across instances.
 * - `project: null` selects the fleet-level agent (no project); `project: undefined` means "any".
 */
export const resolveDispatchTarget = (
  selector: DispatchSelector,
  agents: Record<string, TargetableAgent>,
  roles: Record<string, ResolvedRole>,
  cursor?: Map<string, number>,
): DispatchTarget | TargetFailure => {
  const hasAgent = typeof selector.agentId === 'string' && selector.agentId.length > 0
  const hasRole = typeof selector.role === 'string' && selector.role.length > 0
  if (hasAgent && hasRole) {
    return { error: 'ambiguous_selector', detail: 'give either agentId or role, not both' }
  }
  if (!hasAgent && !hasRole) {
    return { error: 'ambiguous_selector', detail: 'give agentId or role' }
  }

  if (hasAgent) {
    const agent = agents[selector.agentId!]
    if (!agent) return { error: 'unknown_agent', detail: `agent "${selector.agentId}" is not in manager.config.yaml` }
    return { agentId: agent.id, role: canonicalRole(agent.role), projectId: agent.projectId ?? null }
  }

  const wanted = canonicalRole(selector.role)
  const known = wanted ? roles[wanted] : undefined
  if (!wanted || !known) {
    return {
      error: 'unknown_role',
      detail: `role "${selector.role}" is not defined (built-ins: manager/worker/reviewer/ops, plus roles: entries)`,
    }
  }

  const matching = (project: string | null | undefined): TargetableAgent[] =>
    Object.values(agents)
      .filter((a) => canonicalRole(a.role) === wanted)
      .filter((a) => {
        if (project === undefined) return true
        if (project === null) return (a.projectId ?? null) === null
        return a.projectId === project
      })
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  // Fleet P5-9 / P10: a project-scoped role (worker, project reviewer) falls back to the fleet-level
  // agent of that role when the project has none. This is what lets one reviewer serve every board:
  // the pulse names (role=reviewer, project=kb) and resolves to the single fleet-level reviewer.
  let candidates = matching(selector.project)
  let resolvedProject: string | null | undefined = selector.project
  if (candidates.length === 0 && typeof selector.project === 'string') {
    candidates = matching(null)
    resolvedProject = null
  }

  if (candidates.length === 0) {
    const scope = selector.project === undefined ? 'any project' : selector.project === null ? 'the fleet level' : `project "${selector.project}" and the fleet level`
    return {
      error: 'no_matching_agent',
      detail: `no agent carries role "${wanted}" for ${scope} in manager.config.yaml`,
    }
  }

  const key = cursorKey(wanted, resolvedProject)
  const index = cursor ? (cursor.get(key) ?? 0) % candidates.length : 0
  if (cursor) cursor.set(key, index + 1)
  const picked = candidates[index]!
  return { agentId: picked.id, role: wanted, projectId: picked.projectId ?? null }
}

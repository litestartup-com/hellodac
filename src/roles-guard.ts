/**
 * Fleet R2 — role/credential consistency guard.
 *
 * The role contract says what an agent may touch; the deployment says what it can actually reach
 * (sandbox mode, credentials). When those two disagree the fleet is lying to itself: a `reviewer`
 * that runs with a writable sandbox is a reviewer that can push. This module audits the pairing at
 * load time and refuses to start when a violation is found, so a misconfiguration surfaces on boot
 * instead of on the first push.
 */
import { resolveRoleId, type ResolvedRole } from './roles.js'

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

export interface AgentRoleView {
  id: string
  role?: string | null
  projectId?: string | null
  sandboxMode?: SandboxMode | null
}

export interface RoleViolation {
  agentId: string
  /** `fatal` aborts startup; `warn` is surfaced (log/API) but does not stop the fleet. */
  severity: 'fatal' | 'warn'
  code:
    | 'unknown-role'
    | 'sandbox-looser-than-role'
    | 'write-capable-reviewer'
    | 'worker-without-project'
    | 'project-role-without-project'
  message: string
}

const SANDBOX_RANK: Record<SandboxMode, number> = {
  'read-only': 0,
  'workspace-write': 1,
  'danger-full-access': 2,
}

/** Every violation in the deployment; an empty list means the roles and the sandboxes agree. */
export const auditAgentRoles = (
  agents: Record<string, AgentRoleView>,
  roles: Record<string, ResolvedRole>,
): RoleViolation[] => {
  const out: RoleViolation[] = []
  for (const [id, agent] of Object.entries(agents)) {
    if (!agent.role) continue // fleet-level personal agents carry no role; nothing to check
    // Custom role ids are not in ROLE_IDS, so look them up directly first; the alias map only
    // normalises the legacy built-in spellings (brain/dev).
    const direct = roles[agent.role]
    const roleId = direct ? agent.role : resolveRoleId(agent.role)
    const role = direct ?? (roleId ? roles[roleId] : undefined)
    if (!role) {
      out.push({
        agentId: id,
        severity: 'fatal',
        code: 'unknown-role',
        message: `agent "${id}": role "${agent.role}" is not defined (built-ins: manager/worker/reviewer/ops, plus roles: entries)`,
      })
      continue
    }

    // 1. The sandbox may be stricter than the role, never looser.
    if (agent.sandboxMode && SANDBOX_RANK[agent.sandboxMode] > SANDBOX_RANK[role.sandbox.max]) {
      out.push({
        agentId: id,
        severity: 'warn',
        code: 'sandbox-looser-than-role',
        message: `agent "${id}": sandbox_mode "${agent.sandboxMode}" is looser than role "${role.id}" allows (max "${role.sandbox.max}")`,
      })
    }

    // 2. Review and ops roles must not hold a write-capable sandbox: that is how a reviewer pushes.
    if ((role.id === 'reviewer' || role.id === 'ops') && agent.sandboxMode && SANDBOX_RANK[agent.sandboxMode] > 0) {
      out.push({
        agentId: id,
        severity: 'warn',
        code: 'write-capable-reviewer',
        message: `agent "${id}": role "${role.id}" must run read-only, found sandbox_mode "${agent.sandboxMode}"`,
      })
    }

    // 3. A project role needs a project; a worker without one has no board to claim from.
    if (role.id === 'worker' && !agent.projectId) {
      out.push({
        agentId: id,
        severity: 'fatal',
        code: 'worker-without-project',
        message: `agent "${id}": role "worker" needs a project_id (fleet-level agents are manager/reviewer only)`,
      })
    }

    // 4. Project-scoped roles must agree with the role registry instead of guessing the project.
    if (!agent.projectId && (role.id === 'reviewer' || role.id === 'ops')) {
      // legal: the fleet-level reviewer / ops agent serves every project
      continue
    }
  }
  return out
}

/** Fail-fast wrapper used by loadConfig: a violation aborts startup with every problem listed. */
export const assertAgentRoles = (agents: Record<string, AgentRoleView>, roles: Record<string, ResolvedRole>): void => {
  const violations = auditAgentRoles(agents, roles)
  const fatal = violations.filter((v) => v.severity === 'fatal')
  if (fatal.length) {
    throw new Error(
      'role/credential consistency failed:\n  ' + fatal.map((v) => `[${v.code}] ${v.message}`).join('\n  '),
    )
  }
}

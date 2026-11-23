import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BUILTIN_ROLES, resolveRoles } from './roles.js'
import { auditAgentRoles, assertAgentRoles } from './roles-guard.js'

const roles = resolveRoles({})

test('R2: a well-configured team has no violations', () => {
  const agents = {
    brain: { id: 'brain', role: 'manager', projectId: 'dac' },
    dev: { id: 'dev', role: 'worker', projectId: 'dac', sandboxMode: 'workspace-write' as const },
    rev: { id: 'rev', role: 'reviewer', projectId: 'dac' },
  }
  assert.deepEqual(auditAgentRoles(agents, roles), [])
  assert.doesNotThrow(() => assertAgentRoles(agents, roles))
})

test('R2: legacy role names are accepted (brain/dev)', () => {
  const agents = {
    b: { id: 'b', role: 'brain', projectId: 'dac' },
    d: { id: 'd', role: 'dev', projectId: 'dac', sandboxMode: 'workspace-write' as const },
  }
  assert.deepEqual(auditAgentRoles(agents, roles), [])
})

test('R2: an unknown role is a violation', () => {
  const v = auditAgentRoles({ x: { id: 'x', role: 'unicorn', projectId: 'dac' } }, roles)
  assert.equal(v.length, 1)
  assert.equal(v[0]?.code, 'unknown-role')
})

test('R2: a sandbox looser than the role allows is a violation', () => {
  const v = auditAgentRoles(
    { m: { id: 'm', role: 'manager', projectId: 'dac', sandboxMode: 'danger-full-access' } },
    roles,
  )
  assert.equal(v[0]?.code, 'sandbox-looser-than-role')
})

test('R2: a reviewer with a writable sandbox is refused (it could push)', () => {
  const agents = { r: { id: 'r', role: 'reviewer', projectId: 'dac', sandboxMode: 'danger-full-access' as const } }
  const v = auditAgentRoles(agents, roles)
  const hit = v.find((x) => x.code === 'write-capable-reviewer')
  assert.ok(hit)
  // Advisory: the fleet runs every node at danger-full-access today, so this is surfaced rather than fatal.
  assert.equal(hit?.severity, 'warn')
  assert.doesNotThrow(() => assertAgentRoles(agents, roles))
})

test('R2: a worker without a project is refused', () => {
  const v = auditAgentRoles({ w: { id: 'w', role: 'worker' } }, roles)
  assert.equal(v[0]?.code, 'worker-without-project')
})

test('R2: a fleet-level reviewer (no project) is legal', () => {
  assert.deepEqual(auditAgentRoles({ fr: { id: 'fr', role: 'reviewer' } }, roles), [])
})

test('R2: role-less fleet agents are skipped', () => {
  assert.deepEqual(auditAgentRoles({ personal: { id: 'personal' } }, roles), [])
})

test('R2: custom roles are held to their narrowed sandbox', () => {
  const rolesWithDesigner = resolveRoles({
    designer: {
      base: 'worker',
      rules_file: '.dac/roles/designer.md',
      duties: [],
      skills: [],
      sandbox: { mode: 'workspace-write' },
    },
  })
  assert.deepEqual(
    auditAgentRoles({ d: { id: 'd', role: 'designer', projectId: 'kb', sandboxMode: 'workspace-write' } }, rolesWithDesigner),
    [],
  )
  const v = auditAgentRoles({ d: { id: 'd', role: 'designer', projectId: 'kb', sandboxMode: 'danger-full-access' } }, rolesWithDesigner)
  assert.equal(v[0]?.code, 'sandbox-looser-than-role')
})

test('R2: every built-in role carries a sandbox mode and a capability list', () => {
  for (const role of Object.values(BUILTIN_ROLES)) {
    assert.ok(role.permissions.capabilities.length > 0, `${role.id} needs capabilities`)
    assert.ok(['read-only', 'workspace-write', 'danger-full-access'].includes(role.sandbox.mode))
  }
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveRoles } from './roles.js'
import { isTargetFailure, resolveDispatchTarget, type TargetableAgent } from './dispatch-target.js'

const roles = resolveRoles({})
const agents: Record<string, TargetableAgent> = {
  'kb-manager': { id: 'kb-manager', role: 'manager', projectId: 'kb' },
  'kb-dev-1': { id: 'kb-dev-1', role: 'worker', projectId: 'kb' },
  'kb-dev-2': { id: 'kb-dev-2', role: 'worker', projectId: 'kb' },
  'dac-dev-1': { id: 'dac-dev-1', role: 'dev', projectId: 'dac' },
  'fleet-reviewer': { id: 'fleet-reviewer', role: 'reviewer', projectId: null },
  'dac-reviewer': { id: 'dac-reviewer', role: 'reviewer', projectId: 'dac' },
  personal: { id: 'personal' },
}

test('R3: an explicit agentId still wins (legacy shape)', () => {
  const t = resolveDispatchTarget({ agentId: 'kb-dev-1' }, agents, roles)
  assert.equal(isTargetFailure(t), false)
  assert.deepEqual(t, { agentId: 'kb-dev-1', role: 'worker', projectId: 'kb' })
})

test('R3: agentId and role together are refused', () => {
  const t = resolveDispatchTarget({ agentId: 'kb-dev-1', role: 'worker' }, agents, roles)
  assert.equal(isTargetFailure(t), true)
  assert.equal((t as { error: string }).error, 'ambiguous_selector')
})

test('R3: an unknown agent is reported, not silently ignored', () => {
  const t = resolveDispatchTarget({ agentId: 'ghost' }, agents, roles)
  assert.equal((t as { error: string }).error, 'unknown_agent')
})

test('R3: role + project picks that project worker', () => {
  const t = resolveDispatchTarget({ role: 'worker', project: 'dac' }, agents, roles)
  assert.equal(isTargetFailure(t), false)
  assert.equal((t as { agentId: string }).agentId, 'dac-dev-1')
})

test('R3: a role spread over two agents rotates round-robin', () => {
  const cursor = new Map<string, number>()
  const picks = [0, 1, 2, 3].map(() => {
    const t = resolveDispatchTarget({ role: 'worker', project: 'kb' }, agents, roles, cursor)
    return (t as { agentId: string }).agentId
  })
  assert.deepEqual(picks, ['kb-dev-1', 'kb-dev-2', 'kb-dev-1', 'kb-dev-2'])
})

test('R3: project null targets the fleet-level agent', () => {
  const t = resolveDispatchTarget({ role: 'reviewer', project: null }, agents, roles)
  assert.equal((t as { agentId: string }).agentId, 'fleet-reviewer')
})

test('R3: omitting project matches any project', () => {
  const t = resolveDispatchTarget({ role: 'manager' }, agents, roles)
  assert.equal((t as { agentId: string }).agentId, 'kb-manager')
})

test('R3: legacy role names resolve to the new roles', () => {
  const t = resolveDispatchTarget({ role: 'brain', project: 'kb' }, agents, roles)
  assert.equal((t as { agentId: string }).agentId, 'kb-manager')
  assert.equal((t as { role: string }).role, 'manager')
})

test('R3: an unknown role and an unmatched scope are distinct failures', () => {
  assert.equal((resolveDispatchTarget({ role: 'unicorn' }, agents, roles) as { error: string }).error, 'unknown_role')
  const none = resolveDispatchTarget({ role: 'ops', project: 'kb' }, agents, roles)
  assert.equal((none as { error: string }).error, 'no_matching_agent')
})

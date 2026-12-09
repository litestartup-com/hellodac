import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  BUILTIN_ROLES,
  ROLE_IDS,
  customRoleSchema,
  normaliseRoleCounts,
  resolveCustomRole,
  resolveRoleId,
  resolveRoles,
  roleAcceptsTrigger,
  roleHasCapability,
} from './roles.js'

const parseRole = (raw: unknown) => customRoleSchema.parse(raw)

test('R1: the four built-in roles are complete contracts', () => {
  for (const id of ROLE_IDS) {
    const role = BUILTIN_ROLES[id]
    assert.equal(role.id, id)
    assert.equal(role.builtin, true)
    assert.ok(role.duties.length > 0, `${id} needs duties`)
    assert.ok(role.accepts.length > 0, `${id} needs at least one trigger`)
    assert.ok(typeof role.sandbox.mode === 'string')
  }
  // The coordinator is the only role that may dispatch work to others.
  assert.equal(roleHasCapability(BUILTIN_ROLES.manager, 'dispatch'), true)
  assert.equal(roleHasCapability(BUILTIN_ROLES.worker, 'dispatch'), false)
  assert.equal(roleHasCapability(BUILTIN_ROLES.reviewer, 'repo-write'), false)
  assert.equal(roleAcceptsTrigger(BUILTIN_ROLES.worker, 'cron'), false)
})

test('R1: legacy names normalise to the new role ids', () => {
  assert.equal(resolveRoleId('brain'), 'manager')
  assert.equal(resolveRoleId('dev'), 'worker')
  assert.equal(resolveRoleId('REVIEWER'), 'reviewer')
  assert.equal(resolveRoleId('nope'), undefined)
  assert.equal(resolveRoleId(undefined), undefined)
})

test('R1: a custom role may narrow its base (designer on top of worker)', () => {
  const input = parseRole({
    label: '设计',
    base: 'worker',
    rules_file: '.dac/roles/designer.md',
    duties: ['产出视觉稿'],
    permissions: { capabilities: ['repo-read', 'repo-write', 'board-read'] },
    skills: ['design-tokens'],
  })
  const role = resolveCustomRole('designer', input)
  assert.equal(role.builtin, false)
  assert.equal(role.base, 'worker')
  assert.equal(role.rulesFile, '.dac/roles/designer.md')
  assert.deepEqual(role.permissions.capabilities, ['repo-read', 'repo-write', 'board-read'])
  assert.ok(role.skills.includes('design-tokens'), 'custom skills are added on top of the base')
  assert.ok(role.skills.includes('git-flow'), 'base skills are inherited')
})

test('R1: widening a board permission is rejected', () => {
  const input = parseRole({
    base: 'worker',
    rules_file: '.dac/roles/designer.md',
    permissions: { board: { verdict: true } },
  })
  assert.throws(() => resolveCustomRole('designer', input), /board\.verdict widens base worker/)
})

test('R1: widening git access is rejected', () => {
  const reviewer = parseRole({
    base: 'reviewer',
    rules_file: '.dac/roles/peer.md',
    permissions: { git: { push: true } },
  })
  assert.throws(() => resolveCustomRole('peer', reviewer), /git\.push widens base reviewer/)
})

test('R1: widening capabilities is rejected', () => {
  const input = parseRole({
    base: 'reviewer',
    rules_file: '.dac/roles/sneaky.md',
    permissions: { capabilities: ['repo-read', 'repo-write'] },
  })
  assert.throws(() => resolveCustomRole('sneaky', input), /capabilities not within base reviewer/)
})

test('R1: accepting a trigger the base refuses is rejected', () => {
  const input = parseRole({
    base: 'worker',
    rules_file: '.dac/roles/cron-dev.md',
    triggers: { accepts: ['cron'] },
  })
  assert.throws(() => resolveCustomRole('cron-dev', input), /triggers\.accepts not within base worker/)
})

test('R1: loosening the sandbox is rejected', () => {
  const input = parseRole({
    base: 'reviewer',
    rules_file: '.dac/roles/loose.md',
    sandbox: { mode: 'workspace-write' },
  })
  assert.throws(() => resolveCustomRole('loose', input), /sandbox\.mode workspace-write is looser than base reviewer/)
})

test('R1: a custom role cannot shadow a built-in id, and roles resolve as built-ins plus customs', () => {
  const designer = parseRole({ base: 'worker', rules_file: '.dac/roles/designer.md' })
  const roles = resolveRoles({ designer })
  assert.equal(roles.designer?.base, 'worker')
  assert.equal(roles.manager?.builtin, true)
  assert.throws(() => resolveRoles({ manager: designer as never }), /cannot shadow a built-in role/)
})

test('R1: team-template role counts normalise legacy names and reject unknown roles', () => {
  const known = new Set(Object.keys(resolveRoles({})))
  assert.deepEqual(normaliseRoleCounts({ brain: 1, dev: 2 }, known), { manager: 1, worker: 2 })
  assert.deepEqual(normaliseRoleCounts({ brain: 1, manager: 1 }, known), { manager: 2 })
  assert.throws(() => normaliseRoleCounts({ unicorn: 1 }, known), /unknown team role "unicorn"/)
})

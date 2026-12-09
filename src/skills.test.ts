import { test } from 'node:test'
import assert from 'node:assert/strict'
import { evaluateSkills, gateRoleSkills, rolesForSkill, type SkillSpec } from './skills.js'

const roles = {
  manager: { id: 'manager', skills: ['board-api', 'dispatch'] },
  worker: { id: 'worker', skills: ['board-api', 'git-flow'] },
  reviewer: { id: 'reviewer', skills: ['board-api', 'git-flow'] },
  ops: { id: 'ops', skills: ['board-api', 'host-ops'] },
}

const now = Date.parse('2026-11-10T00:00:00Z')
const day = 86_400_000
const iso = (ms: number) => new Date(ms).toISOString()

const baseSpecs = (over: Partial<Record<string, Partial<SkillSpec>>> = {}): Record<string, SkillSpec> => {
  const make = (name: string, extra: Partial<SkillSpec> = {}): SkillSpec => ({
    name,
    source: `gitea://fleet/fleet-skills/${name}`,
    version: 'v1.0.0',
    checksum: 'sha256:' + 'a'.repeat(64),
    ...extra,
  })
  return {
    'board-api': make('board-api', { expiresAt: iso(now + 30 * day), ...over['board-api'] }),
    dispatch: make('dispatch', { expiresAt: iso(now + 30 * day), ...over['dispatch'] }),
    'git-flow': make('git-flow', { expiresAt: iso(now + 30 * day), ...over['git-flow'] }),
    'host-ops': make('host-ops'),
  }
}

test('R5: a fresh registry is ok and lists the roles that carry each skill', () => {
  const specs = baseSpecs()
  const all = evaluateSkills(specs, roles, { now })
  assert.equal(all.every((s) => s.state === 'ok' || s.state === 'expiring'), true)
  assert.deepEqual(rolesForSkill('board-api', roles), ['manager', 'ops', 'reviewer', 'worker'])
  assert.equal(all.find((s) => s.name === 'host-ops')?.daysLeft, null)
})

test('R5: inside the grace window a skill is expiring, not blocking', () => {
  const specs = baseSpecs({ 'board-api': { expiresAt: iso(now + 3 * day) } })
  const status = evaluateSkills(specs, roles, { now }).find((s) => s.name === 'board-api')!
  assert.equal(status.state, 'expiring')
  assert.equal(status.blocksDispatch, false)
})

test('R5: an expired skill carried by a strict role blocks immediately', () => {
  const specs = baseSpecs({ 'git-flow': { expiresAt: iso(now - day) } })
  const status = evaluateSkills(specs, roles, { now }).find((s) => s.name === 'git-flow')!
  assert.equal(status.state, 'expired')
  assert.equal(status.blocksDispatch, true)
  const gate = gateRoleSkills('reviewer', specs, roles, { now })
  assert.equal(gate.blocked, true)
  assert.match(gate.reason ?? '', /git-flow/)
})

test('R5: an expired skill on a non-strict role keeps a grace window then blocks', () => {
  const rolesNoStrict = { worker: { id: 'worker', skills: ['git-flow'] } }
  const fresh = baseSpecs({ 'git-flow': { expiresAt: iso(now - 2 * day) } })
  assert.equal(gateRoleSkills('worker', fresh, rolesNoStrict, { now }).blocked, false)
  const stale = baseSpecs({ 'git-flow': { expiresAt: iso(now - 9 * day) } })
  const gate = gateRoleSkills('worker', stale, rolesNoStrict, { now })
  assert.equal(gate.blocked, true)
  assert.match(gate.reason ?? '', /grace/)
})

test('R5: a role referencing a skill with no spec is a configuration error', () => {
  const specs = baseSpecs()
  delete (specs as Record<string, SkillSpec>)['dispatch']
  const gate = gateRoleSkills('manager', specs, roles, { now })
  assert.equal(gate.blocked, true)
  assert.match(gate.reason ?? '', /dispatch/)
})

test('R5: an agent without a role is not gated', () => {
  assert.deepEqual(gateRoleSkills(null, {}, {}, { now }), { blocked: false, reason: null, relevant: [] })
})

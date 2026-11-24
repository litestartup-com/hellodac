import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AppConfig } from '../config.js'
import { formatDoctor, runDoctor } from './doctor.js'

const now = Date.parse('2026-11-10T00:00:00Z')
const day = 86_400_000
const iso = (ms: number) => new Date(ms).toISOString()

const baseConfig = (over: Partial<AppConfig> = {}): AppConfig =>
  ({
    configVersion: 4,
    agents: {},
    projects: {},
    roles: {
      reviewer: { id: 'reviewer', label: '评审', builtin: true, duties: [], permissions: { board: { read: true, claim: false, move: false, verdict: true, admin: false }, git: { read: true, push: false, merge: false }, dispatch: { allow: false }, hostOps: [], capabilities: ['repo-read'] }, accepts: ['dispatch'], skills: ['board-api'], budget: {}, sandbox: { mode: 'read-only', max: 'read-only' }, outputs: { verdict: true, pr: false }, escalatesTo: 'manager' },
    },
    skills: { 'board-api': { name: 'board-api', source: 'gitea://fleet/fleet-skills/board-api', version: 'v1.0.0', checksum: 'sha256:' + 'a'.repeat(64), expiresAt: iso(now + 90 * day) } },
    hooks: { 'pr-opened': { id: 'pr-opened', events: ['pull_request.opened'], secretEnv: 'HOOK_SECRET', role: 'reviewer', prompt: 'x' } },
    ...over,
  }) as unknown as AppConfig

const byId = (checks: ReturnType<typeof runDoctor>) => new Map(checks.map((c) => [c.id, c]))

test('R7: a healthy fleet passes every check', () => {
  const checks = runDoctor(baseConfig(), { env: { HOOK_SECRET: 's' } as NodeJS.ProcessEnv, exists: () => true, now: () => now })
  const map = byId(checks)
  assert.equal(map.get('config-version')?.status, 'pass')
  assert.equal(map.get('roles')?.status, 'pass')
  assert.equal(map.get('skills')?.status, 'pass')
  assert.equal(map.get('hooks')?.status, 'pass')
  assert.equal(map.get('hook-targets')?.status, 'pass')
  assert.equal(checks.every((c) => c.status !== 'fail'), true)
})

test('R7: a hook without its secret is a failure, not a warning', () => {
  const checks = runDoctor(baseConfig(), { env: {} as NodeJS.ProcessEnv, exists: () => true, now: () => now })
  const hooks = byId(checks).get('hooks')!
  assert.equal(hooks.status, 'fail')
  assert.match(hooks.detail, /HOOK_SECRET/)
})

test('R7: an expired skill carried by a strict role fails the check', () => {
  const cfg = baseConfig({
    skills: { 'board-api': { name: 'board-api', source: 's', version: 'v1', checksum: 'sha256:' + 'a'.repeat(64), expiresAt: iso(now - 30 * day) } },
  })
  const skills = byId(runDoctor(cfg, { env: { HOOK_SECRET: 's' } as NodeJS.ProcessEnv, exists: () => true, now: () => now })).get('skills')!
  assert.equal(skills.status, 'fail')
  assert.match(skills.detail, /board-api/)
})

test('R7: an unknown hook role and a missing project dir are reported', () => {
  const cfg = baseConfig({
    hooks: { h: { id: 'h', events: ['x'], secretEnv: 'HOOK_SECRET', role: 'ghost', prompt: 'x' } },
    projects: { kb: { id: 'kb', name: 'kb', boardId: 'kb', boardUrl: null, giteaOrg: 'dev', programDir: '/nonexistent/kb', archived: false, brainDailyBudgetMicroUsd: null, runnerDailyBudgetMicroUsd: null, policy: null } },
  })
  const checks = runDoctor(cfg, { env: { HOOK_SECRET: 's' } as NodeJS.ProcessEnv, exists: () => false, now: () => now })
  const map = byId(checks)
  assert.equal(map.get('hook-targets')?.status, 'fail')
  assert.equal(map.get('projects')?.status, 'warn')
})

test('R7: a worker without a project is fatal in the roles check', () => {
  const cfg = baseConfig({
    agents: { w: { id: 'w', name: 'w', endpoint: 'e', workspacePath: '/tmp', public: false, preset: null, sandboxMode: null, gitRemote: null, provider: null, model: null, projectId: null, role: 'worker', validate: null } },
    roles: {
      worker: { id: 'worker', label: '执行', builtin: true, duties: [], permissions: { board: { read: true, claim: true, move: true, verdict: false, admin: false }, git: { read: true, push: true, merge: false }, dispatch: { allow: false }, hostOps: [], capabilities: ['repo-write'] }, accepts: ['dispatch'], skills: [], budget: {}, sandbox: { mode: 'workspace-write', max: 'danger-full-access' }, outputs: { verdict: false, pr: true }, escalatesTo: 'manager' },
    },
  })
  const roles = byId(runDoctor(cfg, { env: { HOOK_SECRET: 's' } as NodeJS.ProcessEnv, exists: () => true, now: () => now })).get('roles')!
  assert.equal(roles.status, 'fail')
  assert.match(roles.detail, /worker/)
})

test('R7: the formatter aligns every check', () => {
  const text = formatDoctor(runDoctor(baseConfig(), { env: { HOOK_SECRET: 's' } as NodeJS.ProcessEnv, exists: () => true, now: () => now }))
  assert.match(text, /^PASS\s+config-version/m)
})

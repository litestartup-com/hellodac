import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { BUILTIN_TEMPLATES, loadConfig, type AppConfig, type ResolvedProject, type ResolvedTeamTemplate } from '../config.js'
import { applyProjectAgents, planProjectAgents } from './project-agents.js'

/**
 * Fleet P5-4: the batch spawn behind `POST /api/projects/:id/agents`. Planning expands a template's
 * role → count map into one node + one agent per role instance (acceptance ①/③); applying writes the
 * truth source + hot-swaps memory (②) and rolls back on a rejected write (④).
 */

// loadConfig validates the environment: SESSION_SECRET is required (a clean CI checkout has none).
if (process.env.SESSION_SECRET === undefined) process.env.SESSION_SECRET = 'x'.repeat(32)

const project: ResolvedProject = {
  id: 'demo',
  name: 'Demo program',
  boardId: 'demo',
  boardUrl: null,
  giteaOrg: 'dev',
  programDir: '/srv/fleet/programs/demo',
  archived: false,
  brainDailyBudgetMicroUsd: null,
  runnerDailyBudgetMicroUsd: null,
}

const team: ResolvedTeamTemplate = { id: 'big', roles: { brain: 1, dev: 2, reviewer: 1 } }

const bareConfig = (): AppConfig => ({
  listen: { host: '127.0.0.1', port: 8080 },
  endpoints: {},
  agents: {},
  projects: { demo: project },
  templates: BUILTIN_TEMPLATES,
  runner: { timeoutMs: 1_000, silenceMs: 0, maxConsecutiveFailures: 3, dailyBudgetMicroUsd: null },
  databasePath: ':memory:',
  pricing: { rates: {}, peakWindows: [] },
  sessionSecret: 'x'.repeat(32),
  initialUser: { username: 'admin', password: null },
  warnings: [],
})

test('plan: a template expands to one node + one agent per role instance, with distinct ports and issued keys', () => {
  const config = bareConfig()
  const plans = planProjectAgents(config, project, team, { runner: 'docker', portBase: 3100 }, (id) => `key-${id}`)

  assert.equal(plans.length, 4, '1 brain + 2 devs + 1 reviewer')

  const [brain, dev1, dev2, reviewer] = plans
  assert.equal(brain?.id, 'demo-brain-1')
  assert.equal(brain?.role, 'brain')
  assert.equal(brain?.preset, 'brain', 'a brain agent gets the brain workspace preset')
  assert.equal(brain?.key, 'key-demo-brain-1', 'identity is issued per node')
  assert.equal(brain?.keyRef, 'GW_KEY_DEMO_BRAIN_1')
  assert.equal(brain?.port, 3100)
  assert.equal(brain?.workspace, '/srv/fleet/programs/demo/agents/demo-brain-1')

  assert.equal(dev1?.id, 'demo-dev-1')
  assert.equal(dev1?.role, 'dev')
  assert.equal(dev1?.preset, 'standard')
  assert.equal(dev1?.port, 3101)
  assert.equal(dev2?.id, 'demo-dev-2')
  assert.equal(dev2?.port, 3102)

  assert.equal(reviewer?.id, 'demo-reviewer-1')
  assert.equal(reviewer?.role, 'reviewer')
  assert.equal(reviewer?.port, 3103)
  // Fleet P5-9: the reviewer is read-only -- it reads repos and writes verdicts back to the board,
  // never code, so its sandbox is pinned read-only (credential isolation: cannot push).
  assert.equal(reviewer?.sandboxMode, 'read-only')
  assert.equal(reviewer?.agent.sandboxMode, 'read-only')
  assert.equal(brain?.sandboxMode, 'workspace-write', 'brain keeps write access')
  assert.equal(dev1?.sandboxMode, 'workspace-write', 'dev keeps write access')

  // Every planned agent binds to its project and carries its team role into the resolved shape.
  for (const p of plans) {
    assert.equal(p.agent.projectId, 'demo')
    assert.equal(p.agent.role, p.role)
    assert.equal(p.endpoint.spawn?.runner, 'docker')
    assert.equal(p.agent.endpoint, p.id, 'agent and endpoint share the node id')
  }
})

test('plan: a role left out of the template spawns zero agents of that role', () => {
  const config = bareConfig()
  const devOnly = planProjectAgents(config, project, { id: 'dev-only', roles: { brain: 0, dev: 3, reviewer: 0 } }, { runner: 'docker' })

  assert.equal(devOnly.length, 3)
  assert.ok(devOnly.every((p) => p.role === 'dev'))
  assert.deepEqual(devOnly.map((p) => p.id), ['demo-dev-1', 'demo-dev-2', 'demo-dev-3'])
})

const configFile = (extra: Record<string, unknown> = {}): { dir: string; configPath: string; envPath: string } => {
  const dir = mkdtempSync(join(tmpdir(), 'dac-pa-'))
  const configPath = join(dir, 'manager.config.yaml')
  const envPath = join(dir, '.env')
  writeFileSync(
    configPath,
    stringify({
      config_version: 3,
      listen: { host: '127.0.0.1', port: 8080 },
      endpoints: { A: { url: 'http://127.0.0.1:3090' } },
      agents: { personal: { name: 'Personal', endpoint: 'A', workspace: '/srv/ws' } },
      projects: {
        demo: { name: 'Demo program', board_id: 'demo', gitea_org: 'dev', program_dir: '/srv/fleet/programs/demo' },
      },
      ...extra,
    }),
    'utf8',
  )
  return { dir, configPath, envPath }
}

test('apply: writes the batch into the truth source, issues .env keys, and hot-swaps memory', async () => {
  const { configPath, envPath } = configFile()
  const config = loadConfig(configPath)
  const plans = planProjectAgents(config, config.projects?.['demo'] as ResolvedProject, team, { runner: 'docker', portBase: 3200 }, (id) => `key-${id}`)

  const result = await applyProjectAgents({ config, configPath, envPath, plans })

  assert.equal(result.ok, true, result.errors.join('\n'))
  assert.equal(result.changed, true)
  for (const p of plans) {
    assert.ok(config.endpoints[p.id], `endpoint ${p.id} hot-swapped`)
    assert.equal(config.agents[p.id]?.role, p.role)
    assert.equal(config.agents[p.id]?.projectId, 'demo')
  }

  const onDisk = readFileSync(configPath, 'utf8')
  assert.ok(onDisk.includes('demo-brain-1'))
  assert.ok(onDisk.includes('role: brain'), 'the team role is written to the source of truth')
  assert.ok(onDisk.includes('project_id: demo'))
  const env = readFileSync(envPath, 'utf8')
  assert.ok(env.includes('GW_KEY_DEMO_BRAIN_1=key-demo-brain-1'), 'the gateway key is issued into .env')
  assert.ok(loadConfig(configPath).agents['demo-brain-1'], 'the file itself boots')
})

test('apply: a rejected write rolls the truth source and memory back (no half-written team)', async () => {
  const { configPath, envPath } = configFile({ projects: {} })
  const config = loadConfig(configPath)
  const before = readFileSync(configPath, 'utf8')

  // The project is not in the file's projects:, so the written agents reference an unknown project
  // and loadConfig refuses the batch -- the rollback path (acceptance ④).
  const plans = planProjectAgents(config, project, team, { runner: 'docker' })
  const result = await applyProjectAgents({ config, configPath, envPath, plans })

  assert.equal(result.ok, false)
  assert.equal(readFileSync(configPath, 'utf8'), before, 'the truth source is restored')
  assert.equal(config.endpoints['demo-brain-1'], undefined, 'nothing was hot-swapped into memory')
  assert.equal(config.agents['demo-brain-1'], undefined)
  const env = readFileSync(envPath, 'utf8')
  assert.ok(!env.includes('GW_KEY_DEMO_BRAIN_1'), 'the issued key was rolled back too')
})

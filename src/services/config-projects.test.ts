import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { loadConfig } from '../config.js'
import { applyProject, projectsOnDisk, type ProjectDraft } from './config-projects.js'

/**
 * The runtime project API (the operator flow this exists for): applying must write the truth source,
 * hot-swap the running config, and never leave a config the manager would refuse to boot. The fixtures
 * go through the real `loadConfig`, so these tests pin the same rules the manager enforces at boot.
 */
const fileFor = (extra: Record<string, unknown> = {}): string => {
  const dir = mkdtempSync(join(tmpdir(), 'dac-cfg-proj-'))
  const path = join(dir, 'manager.config.yaml')
  writeFileSync(
    path,
    stringify({
      config_version: 4,
      listen: { host: '127.0.0.1', port: 8080 },
      endpoints: { A: { url: 'http://127.0.0.1:3090' } },
      agents: { personal: { name: 'Personal', endpoint: 'A', workspace: '/srv/ws' } },
      projects: {},
      ...extra,
    }),
    'utf8',
  )
  return path
}

// loadConfig validates the environment: SESSION_SECRET is required (a clean CI checkout has none).
if (process.env.SESSION_SECRET === undefined) process.env.SESSION_SECRET = 'x'.repeat(32)

const draft = (over: Partial<ProjectDraft> = {}): ProjectDraft => ({
  id: 'demo',
  name: 'Demo program',
  boardId: 'demo',
  giteaOrg: 'dev',
  programDir: '/srv/fleet/programs/demo',
  archived: false,
  ...over,
  // `boardUrl` goes after the spread so an `over` without it still yields a required (non-optional) field.
  boardUrl: over.boardUrl ?? null,
})

test('project create: applying writes the file, keeps comments, and hot-swaps the in-memory config', async () => {
  const configPath = fileFor()
  // A hand-written comment is the config's own documentation; the writer must not eat it.
  writeFileSync(configPath, `# my hand-written note\n${readFileSync(configPath, 'utf8')}`, 'utf8')
  const config = loadConfig(configPath)

  const result = await applyProject({ config, configPath, draft: draft() })

  assert.equal(result.ok, true, result.errors.join('\n'))
  assert.equal(result.changed, true)
  assert.equal(result.resolved?.id, 'demo')
  assert.equal(result.resolved?.boardId, 'demo')
  assert.equal(result.linkage?.status, 'deferred', 'the board/org linkage is a placeholder on the manager side')
  assert.equal(result.linkage?.boardId, 'demo')
  const onDisk = readFileSync(configPath, 'utf8')
  assert.ok(onDisk.includes('# my hand-written note'), 'comments survive the write')
  assert.ok(onDisk.includes('board_id: demo'))
  assert.equal(config.projects?.['demo']?.name, 'Demo program', 'the running process sees the new project without a restart')
  assert.ok(loadConfig(configPath).projects?.['demo'], 'the file itself boots')
})

test('project create: a declaration the loader refuses is rolled back, not left half-written', async () => {
  const configPath = fileFor()
  const config = loadConfig(configPath)
  const before = readFileSync(configPath, 'utf8')

  // projectSchema.name is min(1), so an empty name is the boot answer's rejection.
  await assert.rejects(applyProject({ config, configPath, draft: draft({ name: '' }) }), /config write rejected/)

  assert.equal(readFileSync(configPath, 'utf8'), before, 'the truth source is restored')
  assert.equal(config.projects?.['demo'], undefined, 'nothing was hot-swapped into memory')
})

test('project create: editing an existing declaration replaces it in place, not appending a second one', async () => {
  const configPath = fileFor()
  const config = loadConfig(configPath)
  await applyProject({ config, configPath, draft: draft() })

  const renamed = await applyProject({ config, configPath, draft: draft({ name: 'Demo (renamed)' }) })

  assert.equal(renamed.ok, true, renamed.errors.join('\n'))
  assert.equal(Object.keys(config.projects ?? {}).length, 1, 'one project, not two')
  assert.equal(config.projects?.['demo']?.name, 'Demo (renamed)')
})

test('projectsOnDisk: reads the declarations back out of the source of truth', async () => {
  const configPath = fileFor()
  const config = loadConfig(configPath)
  await applyProject({ config, configPath, draft: draft() })

  const onDisk = projectsOnDisk(configPath)

  assert.equal(onDisk.length, 1)
  assert.equal(onDisk[0]?.id, 'demo')
  assert.equal(onDisk[0]?.boardId, 'demo')
  assert.equal(onDisk[0]?.giteaOrg, 'dev')
})

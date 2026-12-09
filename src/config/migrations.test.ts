import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { CONFIG_MIGRATIONS, CURRENT_CONFIG_VERSION, migrateConfigIfNeeded } from './migrations.js'

test('P0 regression: the migration chain covers 0..CURRENT and steps +1 at each level (the same assertion as check-docs)', () => {
  for (let v = 0; v < CURRENT_CONFIG_VERSION; v += 1) {
    assert.ok(CONFIG_MIGRATIONS.some((m) => m.from === v), `missing the migration ${v} -> ${v + 1}`)
  }
  for (const m of CONFIG_MIGRATIONS) {
    assert.equal(m.to, m.from + 1, `migration {from:${m.from},to:${m.to}} must be a +1 ascending link`)
  }
})

test('P0 regression: an old config (no config_version) gets a version stamp after migration and its original fields stay put', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mig-'))
  const file = join(dir, 'c.yaml')
  const doc = { listen: { host: '127.0.0.1', port: 8080 }, endpoints: { A: { url: 'http://x' } } }
  writeFileSync(file, stringify(doc), 'utf8')
  const result = migrateConfigIfNeeded(file, doc)
  assert.equal(result.doc.config_version, CURRENT_CONFIG_VERSION)
  assert.deepEqual((result.doc as { listen: unknown }).listen, { host: '127.0.0.1', port: 8080 }, 'the original fields stay put')
})

test('Fleet P2: migration 1→2 seeds the dac project and moves the three pilot agents into it (idempotent)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mig-p2-'))
  const file = join(dir, 'c.yaml')
  const doc = {
    config_version: 1,
    agents: {
      'kanban-brain': { name: 'Brain', endpoint: 'A', workspace: '.' },
      'kanban-dev-1': { name: 'Dev 1', endpoint: 'A', workspace: '.' },
      'kanban-reviewer': { name: 'Reviewer', endpoint: 'A', workspace: '.' },
      personal: { name: 'Personal', endpoint: 'A', workspace: '.' },
    },
  }
  writeFileSync(file, stringify(doc), 'utf8')
  const result = migrateConfigIfNeeded(file, doc)
  assert.equal(result.doc.config_version, CURRENT_CONFIG_VERSION)
  const projects = (result.doc as { projects: Record<string, Record<string, unknown>> }).projects
  assert.deepEqual(projects['dac'], {
    name: 'dac-workspace',
    board_id: 'dac',
    gitea_org: 'dev',
    program_dir: '/srv/fleet/programs/dac-workspace',
    archived: false,
  })
  const agents = (result.doc as { agents: Record<string, Record<string, unknown>> }).agents
  assert.equal(agents['kanban-brain']?.project_id, 'dac')
  assert.equal(agents['kanban-dev-1']?.project_id, 'dac')
  assert.equal(agents['kanban-reviewer']?.project_id, 'dac')
  assert.equal(agents['personal']?.project_id, undefined, 'non-pilot agents are left alone')

  // Idempotent: an already-migrated agent keeps its project_id; re-running does not change it.
  const again = migrateConfigIfNeeded(file, result.doc)
  assert.equal((again.doc as { agents: Record<string, Record<string, unknown>> }).agents['kanban-dev-1']?.project_id, 'dac')
})

test('Fleet P5-2/P5-7: the 2→3 and 3→4 steps are pure stamps -- they bump the version and leave the document untouched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mig-p52-'))
  const file = join(dir, 'c.yaml')
  const doc = {
    config_version: 2,
    projects: { dac: { name: 'dac-workspace', board_id: 'dac', gitea_org: 'dev', program_dir: '/p' } },
    templates: { 'three-piece': { roles: { brain: 1, dev: 1, reviewer: 1 } } },
  }
  writeFileSync(file, stringify(doc), 'utf8')
  const result = migrateConfigIfNeeded(file, doc)
  assert.equal(result.doc.config_version, CURRENT_CONFIG_VERSION)
  assert.deepEqual(
    (result.doc as { projects: Record<string, unknown> }).projects,
    doc.projects,
    'the 2→3 and 3→4 steps only stamp the version; the projects section is untouched',
  )
  assert.deepEqual(
    (result.doc as { templates: Record<string, unknown> }).templates,
    doc.templates,
    'the templates section is untouched (the built-in three-piece lives in code, not in the config file)',
  )
})

test('P0 regression: migrateConfigIfNeeded writes back + backs up the original file + explains with a warning + is idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mig-file-'))
  const file = join(dir, 'config.yaml')
  writeFileSync(file, 'listen:\n  host: 127.0.0.1\n  port: 8080\nendpoints:\n  A:\n    url: http://x\n', 'utf8')
  const parsed = { listen: { host: '127.0.0.1', port: 8080 }, endpoints: { A: { url: 'http://x' } } }
  const result = migrateConfigIfNeeded(file, parsed)
  assert.match(result.warnings[0] ?? '', /migrated from version 0 to 4/)
  assert.match(readFileSync(file, 'utf8'), /config_version: 4/, 'the written-back file carries the version stamp')
  assert.ok(existsSync(`${file}.pre-mig.bak`), 'the backup of the original file exists')
  assert.match(readFileSync(`${file}.pre-mig.bak`, 'utf8'), /listen:/, 'the backup is the original file')

  // Idempotent: running it again has no side effects (no rewrite, no backup overwrite, no warning)
  const again = migrateConfigIfNeeded(file, { config_version: 4, ...parsed })
  assert.deepEqual(again.warnings, [])
})

test('P0 regression: a version equal to CURRENT = zero side effects; a version ahead = fail-loud', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mig-cur-'))
  const file = join(dir, 'c.yaml')
  writeFileSync(file, 'config_version: 1\n', 'utf8')
  assert.deepEqual(migrateConfigIfNeeded(file, { config_version: CURRENT_CONFIG_VERSION }).warnings, [], 'CURRENT is not migrated')

  assert.throws(
    () => migrateConfigIfNeeded(file, { config_version: CURRENT_CONFIG_VERSION + 1 }),
    /newer than the supported/,
    'a config from the future is refused loudly',
  )
})

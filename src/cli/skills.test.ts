import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AppConfig } from '../config.js'
import { buildLockDocument, formatStatus, readLockFile, writeLockFile } from './skills.js'
import { evaluateSkills } from '../skills.js'

const now = Date.parse('2026-11-10T00:00:00Z')
const day = 86_400_000
const iso = (ms: number) => new Date(ms).toISOString()

const config = {
  skills: {
    'board-api': { name: 'board-api', source: 'gitea://fleet/fleet-skills/board-api', version: 'v1.0.0', checksum: 'sha256:' + 'a'.repeat(64), expiresAt: iso(now + 90 * day), updatePolicy: 'pinned' },
    'git-flow': { name: 'git-flow', source: 'gitea://fleet/fleet-skills/git-flow', version: 'v1.0.0', checksum: 'sha256:' + 'b'.repeat(64) },
  },
  roles: {
    worker: { id: 'worker', skills: ['board-api', 'git-flow'] },
  },
} as unknown as AppConfig

test('R5 CLI: the lock document pins source/version/checksum and records the time', () => {
  const doc = buildLockDocument(config, now)
  assert.equal(doc.version, 1)
  assert.equal(doc.lockedAt, new Date(now).toISOString())
  assert.equal(doc.skills['board-api']?.version, 'v1.0.0')
  assert.equal(doc.skills['git-flow']?.expiresAt, null)
  assert.equal(doc.skills['board-api']?.updatePolicy, 'pinned')
})

test('R5 CLI: locking an expired registry is refused', () => {
  const stale = {
    ...config,
    skills: {
      ...config.skills,
      'board-api': { ...(config.skills?.['board-api'] as { name: string; source: string; version: string; checksum: string; expiresAt?: string }), expiresAt: iso(now - 30 * day) },
    },
  } as unknown as AppConfig
  assert.throws(() => buildLockDocument(stale, now), /refusing to lock/)
})

test('R5 CLI: the lock file round-trips through a project directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'skills-'))
  const doc = buildLockDocument(config, now)
  const path = writeLockFile(dir, doc)
  assert.ok(path.endsWith('.dac/skills.lock'))
  const back = readLockFile(dir)
  assert.deepEqual(back, doc)
  assert.match(readFileSync(path, 'utf8'), /board-api/)
})

test('R5 CLI: status lines carry the state and the roles', () => {
  const statuses = evaluateSkills(config.skills ?? {}, config.roles ?? {}, { now })
  const text = formatStatus(statuses)
  assert.match(text, /board-api/)
  assert.match(text, /worker/)
  assert.equal(formatStatus([]), 'no skills configured')
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildHostOp, type CommandOutcome, type CommandSpec } from './host-ops.js'
import {
  buildUpgradePlan,
  runUpgradeChain,
  upgradeChainAuditDetail,
  type UpgradeChainDeps,
  type UpgradeChainResult,
} from './upgrade-chain.js'

const okOutcome = (): CommandOutcome => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false })
const failOutcome = (msg = 'boom'): CommandOutcome => ({ exitCode: 1, stdout: '', stderr: msg, timedOut: false })

const isSmoke = (spec: CommandSpec): boolean => spec.argv[0] === 'curl'
// deploy-swap and rollback share the same argv (`docker compose up ... manager`) and differ only by the
// MANAGER_VERSION env slot: the swap targets the new tag, the rollback targets the old tag.
const swapTo = (spec: CommandSpec, tag: string): boolean =>
  spec.argv[0] === 'docker' && spec.argv[2] === 'up' && spec.env?.MANAGER_VERSION === tag

interface Harness {
  ran: CommandSpec[]
  deps: UpgradeChainDeps
}

const harness = (run: (spec: CommandSpec) => CommandOutcome): Harness => {
  const ran: CommandSpec[] = []
  let t = 1000
  return {
    ran,
    deps: {
      buildOp: buildHostOp,
      readCurrentTag: () => '1.2.0',
      execEnabled: () => true,
      now: () => (t += 1),
      runCommand: async (spec) => {
        ran.push(spec)
        return run(spec)
      },
    },
  }
}

// ① Success path: every step goes green and production is switched to the new tag (no rollback).
test('upgrade chain: success path runs build → staging → smoke → swap and switches production', async () => {
  const h = harness(() => okOutcome())
  const result = await runUpgradeChain({ image: '1.3.0' }, h.deps)

  assert.equal(result.ok, true)
  assert.equal(result.dryRun, false)
  assert.equal(result.rolledBack, false)
  assert.equal(result.newTag, '1.3.0')
  assert.equal(result.oldTag, '1.2.0')
  assert.equal(result.reason, null)

  const byName = (n: string) => result.steps.find((s) => s.name === n)
  assert.equal(byName('build')?.status, 'ok')
  assert.equal(byName('staging-up')?.status, 'ok')
  assert.equal(byName('staging-smoke')?.status, 'ok')
  assert.equal(byName('deploy-swap')?.status, 'ok')
  // The reserved node/DSH step stays skipped when no dshVersion is requested.
  assert.equal(byName('upgrade-dsh')?.status, 'skipped')

  // The deploy-swap actually ran (production switched to the new tag).
  assert.ok(h.ran.some((s) => swapTo(s, '1.3.0')), 'deploy-swap must have been executed')
})

// ② Staging smoke failure rolls back to the old tag and never switches production.
test('upgrade chain: staging smoke failure rolls back and never switches production', async () => {
  const h = harness((spec) => (isSmoke(spec) ? failOutcome('smoke: unhealthy') : okOutcome()))
  const result = await runUpgradeChain({ image: '1.3.0' }, h.deps)

  assert.equal(result.ok, false)
  assert.equal(result.rolledBack, true)
  assert.match(result.reason ?? '', /staging-smoke/)
  assert.match(result.reason ?? '', /smoke: unhealthy/)

  const byName = (n: string) => result.steps.find((s) => s.name === n)
  assert.equal(byName('staging-smoke')?.status, 'failed')
  assert.equal(byName('deploy-swap')?.status, 'planned', 'production must not be switched after a smoke failure')
  assert.equal(byName('deploy-swap')?.startedAt, null, 'the swap step never started')
  assert.equal(byName('rollback')?.status, 'ok')

  // No swap to the new tag was spawned; the only production compose `up` is the rollback to the old tag.
  assert.ok(!h.ran.some((s) => swapTo(s, '1.3.0')), 'deploy-swap to the new tag must NOT have been executed')
  assert.deepEqual(byName('rollback')?.command?.env, { MANAGER_VERSION: '1.2.0' }, 'rollback goes back to the old tag')
})

// ③ A production-swap failure rolls back (the switch itself went out, then the old tag is restored).
test('upgrade chain: a deploy-swap failure rolls back to the old tag', async () => {
  const h = harness((spec) => (swapTo(spec, '1.3.0') ? failOutcome('compose up failed') : okOutcome()))
  const result = await runUpgradeChain({ image: '1.3.0' }, h.deps)

  assert.equal(result.ok, false)
  assert.equal(result.rolledBack, true)
  assert.equal(result.steps.find((s) => s.name === 'deploy-swap')?.status, 'failed')
  assert.equal(result.steps.find((s) => s.name === 'rollback')?.status, 'ok')
  assert.match(result.reason ?? '', /deploy-swap/)
})

// ④ Dry-run (exec disabled) lays out the full plan and spawns nothing.
test('upgrade chain: dry-run returns the plan and executes no command', async () => {
  const h = harness(() => okOutcome())
  h.deps.execEnabled = () => false
  const result = await runUpgradeChain({ image: '1.3.0', stagingPort: 8123 }, h.deps)

  assert.equal(result.ok, true)
  assert.equal(result.dryRun, true)
  assert.equal(result.rolledBack, false)
  assert.equal(h.ran.length, 0, 'dry-run must not spawn anything')
  assert.deepEqual(
    result.steps.map((s) => s.name),
    ['build', 'staging-up', 'staging-smoke', 'deploy-swap', 'upgrade-dsh'],
  )
  // Every planned step carries its auditable argv.
  assert.ok(result.steps.every((s) => s.status === 'planned' || s.status === 'skipped'))
  assert.ok(result.steps.every((s) => s.command !== null || s.status === 'skipped'))
  assert.deepEqual(result.steps.find((s) => s.name === 'staging-up')?.command?.env, {
    MANAGER_VERSION: '1.3.0',
    STAGING_PORT: '8123',
  })
})

// ⑤ The audit/log fields are complete: tags, dry-run/rollback facts, reason, and per-step outcome.
test('upgrade chain: audit detail carries every field a replay needs', async () => {
  const h = harness((spec) => (isSmoke(spec) ? failOutcome('unhealthy') : okOutcome()))
  const result: UpgradeChainResult = await runUpgradeChain({ image: '1.3.0' }, h.deps)

  const detail = JSON.parse(upgradeChainAuditDetail(result)) as Record<string, unknown>
  assert.deepEqual(
    Object.keys(detail).sort(),
    ['dryRun', 'newTag', 'ok', 'oldTag', 'reason', 'rolledBack', 'stagingPort', 'steps'],
  )
  assert.equal(detail.newTag, '1.3.0')
  assert.equal(detail.oldTag, '1.2.0')
  assert.equal(detail.dryRun, false)
  assert.equal(detail.rolledBack, true)
  assert.equal(detail.ok, false)
  assert.equal(typeof detail.reason, 'string')

  const steps = detail.steps as Array<Record<string, unknown>>
  for (const s of steps) {
    assert.deepEqual(Object.keys(s).sort(), ['detail', 'exitCode', 'name', 'status'])
    assert.ok(['build', 'staging-up', 'staging-smoke', 'deploy-swap', 'upgrade-dsh', 'rollback'].includes(s.name as string))
  }
})

// A bad image tag fails before anything runs (validation through the host-ops charset rule).
test('upgrade chain: an invalid image tag is rejected up front', async () => {
  const plan = buildUpgradePlan({ image: 'Bad/Tag!' }, { buildOp: buildHostOp, readCurrentTag: () => '1.2.0' })
  assert.ok('error' in plan)
  assert.match(plan.error, /invalid image/)
})

// The reserved upgrade-dsh step runs when a DSH version is requested.
test('upgrade chain: upgrade-dsh is reserved but runs when dshVersion is supplied', async () => {
  const h = harness(() => okOutcome())
  const result = await runUpgradeChain({ image: '1.3.0', dshVersion: '0.2.0-rc.2' }, h.deps)
  const dsh = result.steps.find((s) => s.name === 'upgrade-dsh')
  assert.equal(dsh?.status, 'ok')
  assert.deepEqual(dsh?.command?.argv, ['npm', 'install', '-g', '@deepseek-ai/dsh@0.2.0-rc.2'])
})

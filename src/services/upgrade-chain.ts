/**
 * Fleet P5-14: the online upgrade chain -- staging smoke, one-command swap, automatic rollback.
 *
 * The chain is the state machine half of the card. It reuses the P5-13 host-ops whitelist for every step
 * that already has an op (build-manager, deploy-swap, rollback, upgrade-dsh) and builds the two
 * staging-only steps (staging-up, staging-smoke) as fixed argv in exactly the same no-shell discipline --
 * a validated value is slotted into a fixed position, never interpolated into a shell string.
 *
 * Every step carries its resolved argv as its auditable "product": a dry-run returns the whole plan with
 * each command spelled out, and a real run stamps startedAt / finishedAt / exitCode per step so a failed
 * upgrade can be replayed from the returned object alone.
 *
 * Failure semantics (acceptance ①④): the old production tag is read once up front (from `.env`
 * MANAGER_VERSION, or overridden by `rollbackTag`). If any step fails the chain immediately rolls back to
 * that old tag and returns `rolledBack: true` -- a failed upgrade never leaves production half-swapped.
 *
 * Execution is gated by the same OPS_EXEC switch as host-ops: unset / "0" = dry-run (plan only),
 * "1" = actually spawn each argv. The agent container has no docker, so the real, working execution and
 * the rag1 staging drill are the PO's job (docs/.dac/notes/k2-P5-14-kanban-dev-1.md); the honest spawn
 * shape below is what the host-side executor runs.
 */
import {
  buildHostOp,
  opsExecEnabled,
  runCommand,
  type CommandOutcome,
  type CommandSpec,
  type HostOpResult,
} from './host-ops.js'

export const STAGING_COMPOSE_PROJECT = 'fleet-staging'
export const STAGING_COMPOSE_FILE = 'docker-compose.staging.yml'
export const DEFAULT_STAGING_PORT = 8090
/** The production image is `${MANAGER_IMAGE_REPO}:${MANAGER_VERSION}` (docker-compose.yml interpolates the tag). */
export const MANAGER_IMAGE_REPO = 'hellodac/dac-manager'

export type UpgradeStepName = 'build' | 'staging-up' | 'staging-smoke' | 'deploy-swap' | 'upgrade-dsh' | 'rollback'
export type UpgradeStepStatus = 'planned' | 'running' | 'ok' | 'failed' | 'skipped'

/** One chain step. `command` is the resolved argv that will (or would) run -- the auditable product. */
export interface UpgradeStep {
  name: UpgradeStepName
  /** The host-op this step reuses, or null for the staging-only steps. */
  op: string | null
  command: CommandSpec | null
  status: UpgradeStepStatus
  detail: string | null
  startedAt: number | null
  finishedAt: number | null
  exitCode: number | null
}

export interface UpgradeChainInput {
  /** The production tag to deploy (e.g. "1.3.0"); the full image is `${MANAGER_IMAGE_REPO}:${image}`. */
  image: string
  /** The host port the staging instance binds (default 8090). */
  stagingPort?: number
  /** The old production tag to roll back to; when omitted it is read from `.env` MANAGER_VERSION. */
  rollbackTag?: string
  /** When set, the reserved upgrade-dsh step rebuilds the node/DSH layer at this version. */
  dshVersion?: string
}

export interface UpgradeChainResult {
  ok: boolean
  dryRun: boolean
  rolledBack: boolean
  oldTag: string | null
  newTag: string
  stagingPort: number
  steps: UpgradeStep[]
  reason: string | null
}

/** Test seams; defaults are the real host-ops functions. */
export interface UpgradeChainDeps {
  buildOp?: (op: string, args: unknown) => HostOpResult
  runCommand?: (spec: CommandSpec, timeoutMs?: number) => Promise<CommandOutcome>
  readCurrentTag?: () => string | null
  execEnabled?: () => boolean
  now?: () => number
}

/** The old production tag, read from the same MANAGER_VERSION `.env` slot compose interpolates. */
export const readCurrentTagFromEnv = (): string | null => {
  const v = process.env.MANAGER_VERSION
  return v === undefined || v === '' ? null : v
}

/** The fixed argv that starts the staging stack (compose project `fleet-staging`, its own port + data volume). */
const stagingUpSpec = (image: string, port: number): CommandSpec => ({
  argv: ['docker', 'compose', '-p', STAGING_COMPOSE_PROJECT, '-f', STAGING_COMPOSE_FILE, 'up', '-d', '--no-deps', 'manager'],
  env: { MANAGER_VERSION: image, STAGING_PORT: String(port) },
})

/** The fixed argv that smoke-checks the staging instance's health endpoint (doctor/smoke must be green). */
const stagingSmokeSpec = (port: number): CommandSpec => ({
  argv: ['curl', '-fsS', '--max-time', '10', `http://127.0.0.1:${port}/healthz`],
})

interface PlanOutcome {
  steps: UpgradeStep[]
  oldTag: string | null
}

const newStep = (
  name: UpgradeStepName,
  op: string | null,
  command: CommandSpec | null,
  status: UpgradeStepStatus = 'planned',
  detail: string | null = null,
): UpgradeStep => ({
  name,
  op,
  command,
  status,
  detail,
  startedAt: null,
  finishedAt: null,
  exitCode: null,
})

/**
 * Validate the input and lay out the plan. The two host-op-backed steps double as the image-tag
 * validation (buildHostOp rejects a tag outside the charset), so a bad `image` fails before anything runs.
 */
export const buildUpgradePlan = (input: UpgradeChainInput, deps: UpgradeChainDeps = {}): PlanOutcome | { error: string } => {
  const buildOp = deps.buildOp ?? buildHostOp
  const readTag = deps.readCurrentTag ?? readCurrentTagFromEnv

  const port = input.stagingPort ?? DEFAULT_STAGING_PORT
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { error: 'stagingPort must be an integer in 1..65535' }
  }

  const built = buildOp('build-manager', { tag: input.image })
  if (!built.ok) return { error: `invalid image: ${built.reason}` }

  const oldTag = input.rollbackTag ?? readTag()

  const swap = buildOp('deploy-swap', { tag: input.image })
  const steps: UpgradeStep[] = [
    newStep('build', 'build-manager', built.spec),
    newStep('staging-up', null, stagingUpSpec(input.image, port)),
    newStep('staging-smoke', null, stagingSmokeSpec(port)),
    // deploy-swap always resolves for the same validated tag as build; guarded defensively.
    newStep('deploy-swap', 'deploy-swap', swap.ok ? swap.spec : null, swap.ok ? 'planned' : 'failed', swap.ok ? null : swap.reason),
  ]

  // The reserved node/DSH rebuild: present in the chain (acceptance ②), skipped unless a DSH version is requested.
  if (input.dshVersion !== undefined && input.dshVersion !== '') {
    const dsh = buildOp('upgrade-dsh', { version: input.dshVersion })
    steps.push(
      newStep('upgrade-dsh', 'upgrade-dsh', dsh.ok ? dsh.spec : null, dsh.ok ? 'planned' : 'failed', dsh.ok ? null : dsh.reason),
    )
  } else {
    steps.push(newStep('upgrade-dsh', 'upgrade-dsh', null, 'skipped', 'reserved — pass dshVersion to rebuild the node/DSH layer'))
  }

  return { steps, oldTag }
}

const failedResult = (input: UpgradeChainInput, port: number, reason: string): UpgradeChainResult => ({
  ok: false,
  dryRun: false,
  rolledBack: false,
  oldTag: null,
  newTag: input.image,
  stagingPort: port,
  steps: [],
  reason,
})

/**
 * Run the chain. Dry-run (OPS_EXEC unset / "0") lays out the plan and returns it without spawning anything;
 * a real run executes each step in order and rolls back to the old tag on the first failure.
 */
export const runUpgradeChain = async (input: UpgradeChainInput, deps: UpgradeChainDeps = {}): Promise<UpgradeChainResult> => {
  const buildOp = deps.buildOp ?? buildHostOp
  const run = deps.runCommand ?? runCommand
  const execEnabled = deps.execEnabled ?? opsExecEnabled
  const now = deps.now ?? Date.now

  const port = input.stagingPort ?? DEFAULT_STAGING_PORT
  const plan = buildUpgradePlan(input, deps)
  if ('error' in plan) return failedResult(input, port, plan.error)

  const steps = plan.steps
  const oldTag = plan.oldTag

  if (!execEnabled()) {
    return { ok: true, dryRun: true, rolledBack: false, oldTag, newTag: input.image, stagingPort: port, steps, reason: null }
  }

  const execute = async (s: UpgradeStep): Promise<void> => {
    if (s.command === null) return // skipped / pre-failed steps have nothing to run
    s.status = 'running'
    s.startedAt = now()
    const outcome = await run(s.command)
    s.finishedAt = now()
    s.exitCode = outcome.exitCode
    if (outcome.exitCode === 0 && !outcome.timedOut) {
      s.status = 'ok'
      s.detail = null
    } else {
      s.status = 'failed'
      s.detail = outcome.timedOut ? 'timed out' : outcome.stderr || `exited ${outcome.exitCode}`
    }
  }

  for (const s of steps) {
    await execute(s)
    if (s.status === 'failed') {
      // Any forward-step failure -> roll back to the old tag (acceptance ①④).
      if (oldTag === null) {
        return {
          ok: false,
          dryRun: false,
          rolledBack: false,
          oldTag,
          newTag: input.image,
          stagingPort: port,
          steps,
          reason: `step "${s.name}" failed (${s.detail ?? 'unknown'}) and no old tag is known to roll back to`,
        }
      }
      const rb = buildOp('rollback', { tag: oldTag })
      const rollbackStep: UpgradeStep = rb.ok
        ? newStep('rollback', 'rollback', rb.spec, 'running', `auto rollback after "${s.name}" failed`)
        : newStep('rollback', 'rollback', null, 'failed', rb.reason)
      if (rb.ok && rollbackStep.command !== null) {
        rollbackStep.startedAt = now()
        const outcome = await run(rollbackStep.command)
        rollbackStep.finishedAt = now()
        rollbackStep.exitCode = outcome.exitCode
        rollbackStep.status = outcome.exitCode === 0 && !outcome.timedOut ? 'ok' : 'failed'
        if (rollbackStep.status === 'failed') {
          rollbackStep.detail = outcome.timedOut ? 'timed out' : outcome.stderr || `exited ${outcome.exitCode}`
        }
      }
      steps.push(rollbackStep)
      return {
        ok: false,
        dryRun: false,
        rolledBack: rollbackStep.status === 'ok',
        oldTag,
        newTag: input.image,
        stagingPort: port,
        steps,
        reason: `step "${s.name}" failed (${s.detail ?? 'unknown'})`,
      }
    }
  }

  return { ok: true, dryRun: false, rolledBack: false, oldTag, newTag: input.image, stagingPort: port, steps, reason: null }
}

/**
 * The compact audit detail for one chain run: the version/tag facts plus the per-step outcome, so the
 * trail carries every field a later replay or review needs (acceptance ⑤).
 */
export const upgradeChainAuditDetail = (r: UpgradeChainResult): string =>
  JSON.stringify({
    newTag: r.newTag,
    oldTag: r.oldTag,
    dryRun: r.dryRun,
    rolledBack: r.rolledBack,
    ok: r.ok,
    reason: r.reason,
    stagingPort: r.stagingPort,
    steps: r.steps.map((s) => ({ name: s.name, status: s.status, exitCode: s.exitCode, detail: s.detail })),
  })

/**
 * Fleet R7 — `dacfleet doctor`.
 *
 * One command answers "is this fleet internally consistent?" without a browser: roles vs the
 * deployment (R2), skill expiry (R5), hook secrets (R4), project directories (R6), config version.
 * Checks are pure functions of the config (plus an optional directory probe), so the same list can
 * run in CI, in the CLI, and later on a schedule.
 */
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { loadConfig } from '../config.js'
import { auditAgentRoles } from '../roles-guard.js'
import { evaluateSkills } from '../skills.js'

export type CheckStatus = 'pass' | 'warn' | 'fail'

export interface DoctorCheck {
  id: string
  status: CheckStatus
  detail: string
}

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv | undefined
  /** Probe a project's program directory; defaults to the real filesystem. */
  exists?: ((path: string) => boolean) | undefined
  now?: (() => number) | undefined
}

/** Run every consistency check against a resolved config. */
export const runDoctor = (
  config: ReturnType<typeof loadConfig>,
  options: DoctorOptions = {},
): DoctorCheck[] => {
  const env = options.env ?? process.env
  const exists = options.exists ?? existsSync
  const now = (options.now ?? Date.now)()
  const checks: DoctorCheck[] = []

  // 1. config version (the resolved config may omit it; absent means the loader already migrated it)
  const version = (config as unknown as { configVersion?: number }).configVersion ?? 4
  checks.push(
    version >= 4
      ? { id: 'config-version', status: 'pass', detail: `config_version=${version}` }
      : { id: 'config-version', status: 'warn', detail: `config_version=${version} is older than 4` },
  )

  // 2. roles vs deployment
  const violations = auditAgentRoles(config.agents, config.roles ?? {})
  const fatal = violations.filter((v) => v.severity === 'fatal')
  const warn = violations.filter((v) => v.severity === 'warn')
  checks.push(
    fatal.length > 0
      ? { id: 'roles', status: 'fail', detail: fatal.map((v) => v.message).join('; ') }
      : warn.length > 0
        ? { id: 'roles', status: 'warn', detail: `${warn.length} advisory violation(s): ${warn.map((v) => v.message).join('; ')}` }
        : { id: 'roles', status: 'pass', detail: `${Object.keys(config.agents).length} agent(s) consistent with their roles` },
  )

  // 3. skills
  const skills = evaluateSkills(config.skills ?? {}, config.roles ?? {},
    { now })
  const blockedSkills = skills.filter((s) => s.blocksDispatch)
  const expiring = skills.filter((s) => s.state === 'expiring')
  checks.push(
    blockedSkills.length > 0
      ? { id: 'skills', status: 'fail', detail: blockedSkills.map((s) => `${s.name}: ${s.reason}`).join('; ') }
      : expiring.length > 0
        ? { id: 'skills', status: 'warn', detail: expiring.map((s) => `${s.name}: ${s.reason}`).join('; ') }
        : { id: 'skills', status: 'pass', detail: `${skills.length} skill(s), none blocking` },
  )

  // 4. hook secrets
  const hooks = Object.values(config.hooks ?? {})
  const missingSecrets = hooks.filter((h) => (env[h.secretEnv] ?? '') === '')
  checks.push(
    hooks.length === 0
      ? { id: 'hooks', status: 'pass', detail: 'no hooks configured' }
      : missingSecrets.length > 0
        ? { id: 'hooks', status: 'fail', detail: `missing secret env: ${missingSecrets.map((h) => `${h.id}→${h.secretEnv}`).join(', ')}` }
        : { id: 'hooks', status: 'pass', detail: `${hooks.length} hook(s) signed with per-hook secrets` },
  )

  // 5. agent roles required by hooks and crons must be resolvable
  const unresolved = hooks
    .filter((h) => h.role !== undefined && (config.roles ?? {})[h.role] === undefined)
    .map((h) => `${h.id}→${h.role}`)
  checks.push(
    unresolved.length === 0
      ? { id: 'hook-targets', status: 'pass', detail: 'every hook target names a known role' }
      : { id: 'hook-targets', status: 'fail', detail: `unknown role: ${unresolved.join(', ')}` },
  )

  // 6. project directories
  const projects = Object.values(config.projects ?? {})
  const missingDirs = projects.filter((p) => !exists(p.programDir))
  checks.push(
    projects.length === 0
      ? { id: 'projects', status: 'pass', detail: 'no projects configured' }
      : missingDirs.length > 0
        ? { id: 'projects', status: 'warn', detail: `program_dir missing: ${missingDirs.map((p) => p.id).join(', ')}` }
        : { id: 'projects', status: 'pass', detail: `${projects.length} project(s) with a program directory` },
  )

  return checks
}

/** One aligned line per check. */
export const formatDoctor = (checks: DoctorCheck[]): string => {
  const width = Math.max(...checks.map((c) => c.id.length), 4)
  return checks
    .map((c) => `${c.status.toUpperCase().padEnd(4)}  ${c.id.padEnd(width)}  ${c.detail}`)
    .join('\n')
}

const main = async (): Promise<number> => {
  const [configPath] = process.argv.slice(2).filter((a) => !a.startsWith('--'))
  const config = loadConfig(configPath ?? 'manager.config.yaml')
  const checks = runDoctor(config)
  console.log(formatDoctor(checks))
  return checks.some((c) => c.status === 'fail') ? 1 : 0
}

const isDirect = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isDirect) {
  main()
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error))
      process.exit(1)
    })
}

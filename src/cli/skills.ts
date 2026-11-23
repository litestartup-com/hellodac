/**
 * Fleet R5 — `dacfleet skills status|lock`.
 *
 * `status` prints the registry with its expiry state (the same table the internal API serves).
 * `lock` writes `.dac/skills.lock` into a project's program directory so the exact dependency set a
 * running fleet believes in is reviewable in the project repo (pinned source + version + checksum).
 *
 * No network here on purpose: fetching skill bytes is the job of the release pipeline; this command
 * only records what the config declares and refuses to lock a registry that is already stale.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadConfig } from '../config.js'
import { evaluateSkills, type SkillStatus } from '../skills.js'

export interface LockDocument {
  version: 1
  lockedAt: string
  skills: Record<string, { source: string; version: string; checksum: string; expiresAt: string | null; updatePolicy: string }>
}

/** Build the lock document from the resolved registry; throws when a skill is expired. */
export const buildLockDocument = (
  config: Parameters<typeof evaluateSkills>[0] extends never ? never : ReturnType<typeof loadConfig>,
  now: number = Date.now(),
): LockDocument => {
  const specs = config.skills ?? {}
  const roles = config.roles ?? {}
  const statuses = evaluateSkills(specs, roles, { now })
  const expired = statuses.filter((s) => s.state === 'expired')
  if (expired.length > 0) {
    throw new Error(
      `refusing to lock: ${expired.map((s) => `${s.name} ${s.reason}`).join('; ')}. Upgrade the skill first.`,
    )
  }
  const skills: LockDocument['skills'] = {}
  for (const name of Object.keys(specs).sort()) {
    const spec = specs[name]!
    skills[name] = {
      source: spec.source,
      version: spec.version,
      checksum: spec.checksum,
      expiresAt: spec.expiresAt ?? null,
      updatePolicy: spec.updatePolicy ?? 'pinned',
    }
  }
  return { version: 1, lockedAt: new Date(now).toISOString(), skills }
}

/** One aligned line per skill, for `dacfleet skills status`. */
export const formatStatus = (statuses: SkillStatus[]): string => {
  if (statuses.length === 0) return 'no skills configured'
  const width = Math.max(...statuses.map((s) => s.name.length))
  return statuses
    .map((s) => {
      const left = s.daysLeft === null ? 'never' : s.daysLeft >= 0 ? `${s.daysLeft}d` : `${-s.daysLeft}d ago`
      const flag = s.blocksDispatch ? 'BLOCKED' : s.state === 'expiring' ? 'expiring' : s.state
      return `${s.name.padEnd(width)}  ${left.padStart(9)}  ${flag.padEnd(8)}  ${s.roles.join(',') || '-'}`
    })
    .join('\n')
}

/** Write the lock into `<programDir>/.dac/skills.lock` (created when missing). */
export const writeLockFile = (programDir: string, doc: LockDocument): string => {
  const target = join(programDir, '.dac', 'skills.lock')
  if (!existsSync(dirname(target))) mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify(doc, null, 2) + '\n', 'utf8')
  return target
}

export const readLockFile = (programDir: string): LockDocument | null => {
  const target = join(programDir, '.dac', 'skills.lock')
  if (!existsSync(target)) return null
  return JSON.parse(readFileSync(target, 'utf8')) as LockDocument
}

const printUsage = (): void => {
  console.log('usage: dacfleet skills <status|lock> [--project <id>] [--config <path>]')
}

const main = async (): Promise<number> => {
  const [command, ...rest] = process.argv.slice(2)
  const flag = (name: string): string | undefined => {
    const i = rest.indexOf(`--${name}`)
    return i >= 0 ? rest[i + 1] : undefined
  }
  if (command !== 'status' && command !== 'lock') {
    printUsage()
    return 2
  }
  const config = loadConfig(flag('config') ?? 'manager.config.yaml')
  const statuses = evaluateSkills(config.skills ?? {}, config.roles ?? {})

  if (command === 'status') {
    console.log(formatStatus(statuses))
    const blocked = statuses.filter((s) => s.blocksDispatch)
    return blocked.length > 0 ? 1 : 0
  }

  const projectId = flag('project')
  if (!projectId) {
    console.error('lock needs --project <id>')
    return 2
  }
  const project = config.projects?.[projectId]
  if (!project) {
    console.error(`unknown project "${projectId}"`)
    return 2
  }
  const doc = buildLockDocument(config)
  const path = writeLockFile(project.programDir, doc)
  console.log(`locked ${Object.keys(doc.skills).length} skill(s) into ${path}`)
  return 0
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

/**
 * P0 (hive/plan-config-version-switch): versioned config migration -- upgrades with no hand edits.
 *
 * The discipline: whenever a release changes the structure of manager.config.yaml (a new field, a
 * rename, a meaning change), bump CURRENT_CONFIG_VERSION and hang a `from -> to` chain migration in
 * CONFIG_MIGRATIONS; boot (loadConfig) translates an old config into the new structure automatically.
 *
 * - an old config (no config_version) = version 0;
 * - a version > CURRENT = a config from a newer manager, refused fail-loud (telling the user to upgrade);
 * - a broken chain (a missing step) = refuse to start fail-loud, never run a half-migrated config;
 * - before writing back, the original is backed up as `<config>.pre-mig.bak` (once only, never over an older one);
 * - writing back = re-serialising the YAML, so comments in the file are lost (migrations are rare; the backup covers it).
 *
 * check-docs.mjs permanently asserts that the chain covers 0..CURRENT, one step at a time (breaking it turns CI red).
 */
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { stringify as stringifyYaml } from 'yaml'

export const CURRENT_CONFIG_VERSION = 4

export interface ConfigMigration {
  from: number
  to: number
  up: (doc: Record<string, unknown>) => Record<string, unknown>
}

/** Fleet P2: the three pilot agents that move into project "dac" on upgrade (P0-7 built them by hand). */
const PILOT_PROJECT_AGENTS = ['kanban-brain', 'kanban-dev-1', 'kanban-reviewer'] as const

/** Fleet P2: the "dac" project seed (the fleet pilot board / Gitea org / program directory). */
const DAC_PROJECT = {
  name: 'dac-workspace',
  board_id: 'dac',
  gitea_org: 'dev',
  program_dir: '/srv/fleet/programs/dac-workspace',
  archived: false,
}

export const CONFIG_MIGRATIONS: ConfigMigration[] = [
  // 0 -> 1: the version field is born -- an old config has no config_version, so it gets one; this is
  // the migration mechanism's first real slot (a placeholder: the structure stands, only the stamp lands).
  { from: 0, to: 1, up: (doc) => ({ config_version: 1, ...doc }) },
  // 1 -> 2: the projects section is born, and the pilot's three agents move into project "dac".
  // This is a data migration (not just a stamp): the config is the single source of truth for
  // agent.project_id, and the reconcile mirror reads it back on every boot -- so the move must land
  // here, not in the DB migration (a DB-only backfill would be overwritten by the mirror).
  // It only fires when the config actually holds the pilot agents: a personal / standalone deployment
  // (no kanban-* agents) keeps an empty project registry and is not polluted with the pilot's "dac".
  // The `{ from: 1, to: 2,` header must stay on one line: scripts/check-docs.mjs guards the chain by
  // matching `{ from: N, to: N+1,` in the source (a multi-line header reads as a missing link).
  { from: 1, to: 2, up: (doc) => {
      const next: Record<string, unknown> = { ...doc, config_version: 2 }
      const agents = (typeof next.agents === 'object' && next.agents !== null ? next.agents : {}) as Record<string, Record<string, unknown>>
      const hasPilot = PILOT_PROJECT_AGENTS.some((id) => typeof agents[id] === 'object' && agents[id] !== null)
      if (!hasPilot) return next
      // A Fleet-1 era config carried `projects:` as a LIST of { id, label, agents, daily_budget_usd }.
      // The P2 schema is a record keyed by project id, so normalise the legacy list here instead of
      // spreading an array into an object (which produced an invalid `projects:` block and aborted boot).
      const rawProjects = next.projects as unknown
      const projects: Record<string, Record<string, unknown>> = {}
      if (Array.isArray(rawProjects)) {
        for (const item of rawProjects) {
          if (typeof item !== 'object' || item === null) continue
          const it = item as Record<string, unknown>
          const id = String(it.id ?? '').trim()
          if (!id) continue
          projects[id] = {
            name: String(it.label ?? it.name ?? id),
            board_id: String(it.board_id ?? id),
            gitea_org: String(it.gitea_org ?? 'dev'),
            program_dir: String(it.program_dir ?? `/srv/fleet/programs/${id}`),
            ...(typeof it.daily_budget_usd === 'number' ? { runner_daily_budget_usd: it.daily_budget_usd } : {}),
          }
        }
      } else if (typeof rawProjects === 'object' && rawProjects !== null) {
        Object.assign(projects, rawProjects as Record<string, Record<string, unknown>>)
      }
      if (projects['dac'] === undefined) projects['dac'] = { ...DAC_PROJECT } as unknown as Record<string, unknown>
      next.projects = projects
      for (const id of PILOT_PROJECT_AGENTS) {
        const agent = agents[id]
        if (typeof agent === 'object' && agent !== null && agent.project_id === undefined) {
          agent.project_id = 'dac'
        }
      }
      return next
    },
  },
  // 2 -> 3: the templates section is born (Fleet P5-2). It is purely additive -- the built-in
  // "three-piece" lives in code (src/config.ts BUILTIN_TEMPLATES), never in the config file -- so an
  // old config keeps an empty registry and there is nothing to backfill. The stamp is what future
  // migrations hang off, and what tells a reader "this config was written by a manager that knows
  // team templates".
  // config_version is written **after** the spread so it wins over the previous stamp (the 0 -> 1
  // step's `{ config_version: 1, ...doc }` order is safe only because a version-0 doc has no stamp).
  { from: 2, to: 3, up: (doc) => ({ ...doc, config_version: 3 }) },
  // 3 -> 4: per-project budget fields are born (Fleet P5-7): `projects.<id>.brain_daily_budget_usd`
  // and `projects.<id>.runner_daily_budget_usd`, both optional and falling back to the global values.
  // Purely additive -- an old config keeps no project budget and uses the global fallback -- so this is
  // a stamp only, exactly like the templates step above.
  { from: 3, to: 4, up: (doc) => ({ ...doc, config_version: 4 }) },
]

/** The document's config version: absent/invalid = 0 (an old config). */
const versionOf = (doc: unknown): number => {
  const v = (doc as { config_version?: unknown } | null)?.config_version
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0
}

const applyChain = (doc: Record<string, unknown>, from: number): { doc: Record<string, unknown>; version: number } => {
  let current = doc
  let version = from
  while (version < CURRENT_CONFIG_VERSION) {
    const step = CONFIG_MIGRATIONS.find((m) => m.from === version)
    if (step === undefined) {
      throw new Error(`config migration chain is broken: no migration for ${version} → ${version + 1} (CURRENT_CONFIG_VERSION=${CURRENT_CONFIG_VERSION})`)
    }
    current = step.up(current)
    version = step.to
  }
  return { doc: current, version }
}

export interface MigrateResult {
  doc: Record<string, unknown>
  /** A human-readable note for when the migration happens (goes to config.warnings, visible in the boot log). */
  warnings: string[]
}

/**
 * Migrate and write the config file back when needed. version === CURRENT has zero side effects (no write, no backup).
 */
export const migrateConfigIfNeeded = (configPath: string, raw: unknown): MigrateResult => {
  const version = versionOf(raw)
  if (version > CURRENT_CONFIG_VERSION) {
    throw new Error(`config version ${version} is newer than the supported ${CURRENT_CONFIG_VERSION} — it was written by a newer manager; upgrade the manager first`)
  }
  if (version === CURRENT_CONFIG_VERSION) return { doc: raw as Record<string, unknown>, warnings: [] }

  const { doc, version: to } = applyChain(raw as Record<string, unknown>, version)
  const bak = `${configPath}.pre-mig.bak`
  const original = readFileSync(configPath, 'utf8')
  if (!existsSync(bak)) writeFileSync(bak, original, 'utf8')
  const tmp = `${configPath}.tmp`
  const migrated = stringifyYaml(doc)
  writeFileSync(tmp, migrated, 'utf8')
  try {
    renameSync(tmp, configPath)
  } catch (renameError) {
    // A file-level bind mount cannot be replaced by rename (EBUSY/EXDEV) — the container shape in
    // compose mounts ./manager.config.yaml:/app/manager.config.yaml. Fall back to an in-place write,
    // the same trade-off config-store.writeFileAtomic makes for .env.
    if (existsSync(tmp)) {
      writeFileSync(configPath, migrated, 'utf8')
      try {
        rmSync(tmp, { force: true })
      } catch {
        // a leftover .tmp does not affect correctness
      }
    } else {
      throw renameError
    }
  }
  return { doc, warnings: [`config migrated from version ${version} to ${to} (original backed up at ${bak}; comments are not preserved)`] }
}

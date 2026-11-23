/**
 * Fleet P5-3: creating a project (项目群) at runtime -- the manager-side half of `POST /api/projects`.
 *
 * The truth source stays `manager.config.yaml` (AGENTS A-1): this module adds the missing middle
 * between "hand-edit YAML and restart" and a wizard, the same way `config-edit.ts` does for outward
 * services. A project is written into the `projects:` map, put through the real `loadConfig` (so the
 * answer is the boot answer), and hot-swapped into the in-memory config -- the running process sees
 * the new project without a restart.
 *
 * Board / org linkage (acceptance ①) is a **placeholder on the manager side**: writing a project
 * records `board_id` + `gitea_org` in the source of truth, but the manager does **not** create the
 * kanban board or the Gitea organisation. That external side effect belongs to the kit CLI
 * (`dacfleet project new`, P5-6), which calls this endpoint and then performs the board/org creation
 * against the board API and Gitea API. The manager owns the declaration; the kit owns the creation.
 */
import { readFileSync } from 'node:fs'
import { parseDocument, type Document } from 'yaml'
import { loadConfig, type AppConfig, type ResolvedProject } from '../config.js'
import { mutateYamlFile, withConfigLock } from '../config-store.js'

/** A project declaration as the runtime API writes it (camelCase = the resolved shape). */
export interface ProjectDraft {
  id: string
  name: string
  boardId: string
  /** Fleet P5-5: the kanban board web base URL (null = no board link). */
  boardUrl: string | null
  giteaOrg: string
  programDir: string
  archived: boolean
  /** Fleet P5-7: optional per-project budgets (USD); null/absent = fall back to the global values. */
  brainDailyBudgetUsd?: number | null
  runnerDailyBudgetUsd?: number | null
}

/**
 * The board/org linkage marker (acceptance ①, placeholder). It carries the ids the project maps to
 * and a status that is always `deferred` today -- the manager records the linkage but does not create
 * the external resources; the kit flips that once it creates the board and the organisation.
 */
export interface ProjectLinkage {
  boardId: string
  giteaOrg: string
  status: 'deferred'
}

export interface ApplyProjectResult {
  ok: boolean
  errors: string[]
  resolved: ResolvedProject | null
  linkage: ProjectLinkage | null
  /** False = the file did not change (the declaration was already identical). */
  changed: boolean
}

/** The `projects.<id>` entry a draft becomes (the file's own snake_case spelling). `board_url` is
 *  omitted when null (the schema is strict and `board_url` only accepts a real URL or absence). */
const projectEntryOf = (draft: ProjectDraft): Record<string, unknown> => {
  const entry: Record<string, unknown> = {
    name: draft.name,
    board_id: draft.boardId,
    ...(draft.boardUrl === null || draft.boardUrl === '' ? {} : { board_url: draft.boardUrl }),
    gitea_org: draft.giteaOrg,
    program_dir: draft.programDir,
    archived: draft.archived,
  }
  // Fleet P5-7: only write a budget when one is set, so an absent budget keeps the global fallback.
  if (draft.brainDailyBudgetUsd !== undefined && draft.brainDailyBudgetUsd !== null) {
    entry.brain_daily_budget_usd = draft.brainDailyBudgetUsd
  }
  if (draft.runnerDailyBudgetUsd !== undefined && draft.runnerDailyBudgetUsd !== null) {
    entry.runner_daily_budget_usd = draft.runnerDailyBudgetUsd
  }
  return entry
}

/**
 * Merge one project into the `projects:` map (replace by id, else insert, creating the section if
 * needed). `projects` is a YAML **map** keyed by the project id, not a sequence -- `setIn` under a
 * string key walks straight to the right entry (the same way `provision.ts` writes `endpoints`/`agents`).
 */
const mergeInto = (doc: Document, id: string, entry: Record<string, unknown>): void => {
  if (!doc.has('projects')) doc.set('projects', {})
  doc.setIn(['projects', id], entry)
}

/**
 * Write a project declaration for real. The write is atomic, comment-preserving and rolled back by
 * the loader's own verdict (see `mutateYamlFile`), and the in-memory config is hot-swapped to the
 * resolved form so every reader (the pages, the dispatcher, reconcile) agrees with disk without a
 * restart. The DB mirror itself is the caller's job (reconcile), exactly like the services editor.
 */
export const applyProject = async (deps: {
  config: AppConfig
  configPath: string
  draft: ProjectDraft
}): Promise<ApplyProjectResult> => {
  const { config, configPath, draft } = deps
  return await withConfigLock(() => {
    const before = readFileSync(configPath, 'utf8')
    mutateYamlFile(
      configPath,
      (doc) => { mergeInto(doc, draft.id, projectEntryOf(draft)) },
      { validate: 'full' },
    )
    // `validate: 'full'` already ran loadConfig and rolled back on failure, so reaching here means the
    // file boots. Read the resolved project back out of a fresh load for the hot-swap below.
    const loaded = loadConfig(configPath)
    const resolved = loaded.projects?.[draft.id] ?? null
    if (resolved === null) {
      return { ok: false, errors: [`the project "${draft.id}" did not survive the write`], resolved: null, linkage: null, changed: false }
    }

    // Hot swap: the same shape the services editor uses on a declaration change. Mirrored into the DB
    // by the caller (reconcile), so the registry and the config keep one story.
    config.projects = loaded.projects ?? {}

    const linkage: ProjectLinkage = { boardId: resolved.boardId, giteaOrg: resolved.giteaOrg, status: 'deferred' }
    return {
      ok: true,
      errors: [],
      resolved,
      linkage,
      changed: readFileSync(configPath, 'utf8') !== before,
    }
  })
}

/**
 * Parse the `projects:` map on disk back into the resolved-shape drafts. Kept beside `applyProject`
 * so a reader (the UI / a test) can see the declarations without re-implementing the mapping.
 */
export const projectsOnDisk = (configPath: string): ProjectDraft[] => {
  const doc = parseDocument(readFileSync(configPath, 'utf8'))
  const value = doc.toJS() as Record<string, unknown> | null
  const map = value?.['projects']
  if (map === null || typeof map !== 'object' || Array.isArray(map)) return []
  return Object.entries(map as Record<string, Record<string, unknown>>).map(([id, raw]) => ({
    id,
    name: String(raw['name'] ?? ''),
    boardId: String(raw['board_id'] ?? ''),
    boardUrl: raw['board_url'] === undefined || raw['board_url'] === null ? null : String(raw['board_url']),
    giteaOrg: String(raw['gitea_org'] ?? ''),
    programDir: String(raw['program_dir'] ?? ''),
    archived: raw['archived'] === true,
    brainDailyBudgetUsd: typeof raw['brain_daily_budget_usd'] === 'number' ? raw['brain_daily_budget_usd'] : null,
    runnerDailyBudgetUsd: typeof raw['runner_daily_budget_usd'] === 'number' ? raw['runner_daily_budget_usd'] : null,
  }))
}

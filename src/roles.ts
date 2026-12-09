/**
 * Fleet role contract (R1).
 *
 * A role is the "employment contract" of an agent: what it does (duties), what it may touch
 * (permissions/capabilities), who may wake it (triggers), what it is equipped with (skills), how
 * expensive it may get (budget), where it runs (sandbox) and what it hands back (outputs).
 *
 * Four roles are built in (manager / worker / reviewer / ops). A deployment may define custom
 * roles, but only as a strict narrowing of a built-in base: widening a permission is a startup
 * error, not a silent upgrade.
 *
 * Backward compatibility: `brain` is an alias for `manager` and `dev` for `worker`; the old team
 * templates that used those names keep working through `resolveRoleId()`.
 */
import { z } from 'zod'

export const ROLE_IDS = ['manager', 'worker', 'reviewer', 'ops'] as const
export type RoleId = (typeof ROLE_IDS)[number]

/** Deprecated names from the P5 era; normalised on read so old configs and templates keep working. */
export const ROLE_ALIASES: Readonly<Record<string, RoleId>> = { brain: 'manager', dev: 'worker' }

export const CAPABILITIES = [
  'repo-read',
  'repo-write',
  'board-read',
  'board-write',
  'board-review',
  'dispatch',
  'host-ops',
  'network-egress',
] as const
export type Capability = (typeof CAPABILITIES)[number]

export const TRIGGER_KINDS = ['chat', 'cron', 'webhook', 'dispatch', 'board-event'] as const
export type TriggerKind = (typeof TRIGGER_KINDS)[number]

export const SANDBOX_MODES = ['read-only', 'workspace-write', 'danger-full-access'] as const
export type SandboxMode = (typeof SANDBOX_MODES)[number]

const SANDBOX_RANK: Record<SandboxMode, number> = {
  'read-only': 0,
  'workspace-write': 1,
  'danger-full-access': 2,
}

export interface RolePermissions {
  board: { read: boolean; claim: boolean; move: boolean; verdict: boolean; admin: boolean }
  git: { read: boolean; push: boolean; orgs?: string[] | undefined; merge: boolean }
  dispatch: { allow: boolean }
  /** Allowed host-op ids (`*` = every op in the controlled host-ops channel). */
  hostOps: string[]
  capabilities: Capability[]
}

export interface ResolvedRole {
  id: string
  label: string
  /** True for the four roles that ship with the manager; custom roles carry the base they narrow. */
  builtin: boolean
  base?: RoleId
  duties: string[]
  /** Project-repo path holding this role's prompt/rules (required for custom roles). */
  rulesFile?: string | undefined
  permissions: RolePermissions
  accepts: TriggerKind[]
  skills: string[]
  budget: { dailyUsd?: number | undefined; perRunUsd?: number | undefined }
  /** `mode` = the default the manager applies; `max` = the loosest sandbox the role may run in. */
  sandbox: { mode: SandboxMode; max: SandboxMode }
  outputs: { verdict: boolean; pr: boolean; artifactDir?: string | undefined }
  escalatesTo: RoleId
  /** Informational only: tools are decided by the node profile, never enforced from here. */
  toolsNote?: string | undefined
}

/** The four built-in roles. Everything else is derived from one of these by narrowing. */
export const BUILTIN_ROLES: Readonly<Record<RoleId, ResolvedRole>> = {
  manager: {
    id: 'manager',
    label: '项目协调',
    builtin: true,
    duties: [
      '巡板：读看板与 PR，判断在飞/阻塞/待决策',
      '派工：把可领卡派给本项目 worker，把待评审 PR 派给 reviewer',
      '收口：评审通过后合并并让看板收卡（策略允许时）',
      '汇报：每轮把「在飞 / 阻塞 / 需要人」写进态势卡',
    ],
    permissions: {
      board: { read: true, claim: false, move: true, verdict: false, admin: false },
      git: { read: true, push: false, merge: false },
      dispatch: { allow: true },
      hostOps: [],
      capabilities: ['repo-read', 'board-read', 'board-write', 'dispatch'],
    },
    accepts: ['chat', 'cron', 'webhook', 'dispatch', 'board-event'],
    skills: ['board-api', 'dispatch'],
    budget: {},
    sandbox: { mode: 'read-only', max: 'workspace-write' },
    outputs: { verdict: false, pr: false },
    escalatesTo: 'manager',
  },
  worker: {
    id: 'worker',
    label: '执行',
    builtin: true,
    duties: [
      '领卡并按验收标准实现',
      '自证：跑测试、留证据',
      '交付：开 PR、写笔记、把卡挪到 testing',
    ],
    permissions: {
      board: { read: true, claim: true, move: true, verdict: false, admin: false },
      git: { read: true, push: true, merge: false },
      dispatch: { allow: false },
      hostOps: [],
      capabilities: ['repo-read', 'repo-write', 'board-read', 'board-write'],
    },
    accepts: ['chat', 'dispatch'],
    skills: ['board-api', 'git-flow'],
    budget: {},
    sandbox: { mode: 'workspace-write', max: 'danger-full-access' },
    outputs: { verdict: false, pr: true },
    escalatesTo: 'manager',
  },
  reviewer: {
    id: 'reviewer',
    label: '评审',
    builtin: true,
    duties: [
      '只读评审：拉 diff，对照验收标准逐条核',
      '写 verdict：pass 或 fail（fail 必须给文件:行 + 修法）',
      '不做实现、不合并、不 push',
    ],
    permissions: {
      board: { read: true, claim: false, move: false, verdict: true, admin: false },
      git: { read: true, push: false, merge: false },
      dispatch: { allow: false },
      hostOps: [],
      capabilities: ['repo-read', 'board-read', 'board-review'],
    },
    accepts: ['chat', 'dispatch', 'webhook'],
    skills: ['board-api', 'git-flow'],
    budget: {},
    sandbox: { mode: 'read-only', max: 'read-only' },
    outputs: { verdict: true, pr: false },
    escalatesTo: 'manager',
  },
  ops: {
    id: 'ops',
    label: '运维',
    builtin: true,
    duties: [
      '受控运维：构建、切换、回滚、备份、体检（只经受控运维通道）',
      '巡检与告警：节点存活、磁盘、备份结果',
      '不碰业务代码、不改看板内容',
    ],
    permissions: {
      board: { read: true, claim: false, move: false, verdict: false, admin: false },
      git: { read: true, push: false, merge: false },
      dispatch: { allow: false },
      hostOps: ['*'],
      capabilities: ['repo-read', 'board-read', 'host-ops'],
    },
    accepts: ['chat', 'cron', 'webhook'],
    skills: ['board-api', 'host-ops'],
    budget: {},
    sandbox: { mode: 'read-only', max: 'read-only' },
    outputs: { verdict: false, pr: false },
    escalatesTo: 'manager',
  },
}

/** `brain` → `manager`, `dev` → `worker`; unknown ids stay undefined so callers can fail loud. */
export const resolveRoleId = (raw: string | undefined | null): RoleId | undefined => {
  if (!raw) return undefined
  const id = String(raw).trim().toLowerCase()
  if ((ROLE_IDS as readonly string[]).includes(id)) return id as RoleId
  return ROLE_ALIASES[id]
}

const boardPermSchema = z
  .object({
    read: z.boolean().optional(),
    claim: z.boolean().optional(),
    move: z.boolean().optional(),
    verdict: z.boolean().optional(),
    admin: z.boolean().optional(),
  })
  .strict()

const gitPermSchema = z
  .object({
    read: z.boolean().optional(),
    push: z.boolean().optional(),
    orgs: z.array(z.string().min(1)).optional(),
    merge: z.boolean().optional(),
  })
  .strict()

/** A custom role as written in `roles:`; every omitted field inherits from `base`. */
export const customRoleSchema = z
  .object({
    label: z.string().min(1).optional(),
    base: z.enum(ROLE_IDS),
    duties: z.array(z.string().min(1)).default([]),
    rules_file: z.string().min(1),
    permissions: z
      .object({
        board: boardPermSchema.optional(),
        git: gitPermSchema.optional(),
        dispatch: z.object({ allow: z.boolean().optional() }).strict().optional(),
        host_ops: z.array(z.string().min(1)).optional(),
        capabilities: z.array(z.enum(CAPABILITIES)).optional(),
      })
      .strict()
      .optional(),
    triggers: z.object({ accepts: z.array(z.enum(TRIGGER_KINDS)).min(1) }).strict().optional(),
    skills: z.array(z.string().min(1)).default([]),
    budget: z
      .object({ daily_usd: z.number().positive().optional(), per_run_usd: z.number().positive().optional() })
      .strict()
      .optional(),
    sandbox: z.object({ mode: z.enum(SANDBOX_MODES) }).strict().optional(),
    outputs: z
      .object({
        verdict: z.boolean().optional(),
        pr: z.boolean().optional(),
        artifact_dir: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    escalates_to: z.enum(ROLE_IDS).optional(),
    tools_note: z.string().optional(),
  })
  .strict()

export type CustomRoleInput = z.infer<typeof customRoleSchema>

const subset = <T>(child: readonly T[] | undefined, parent: readonly T[]): boolean =>
  (child ?? []).every((c) => parent.includes(c))

/** Merge a custom role onto its base, rejecting any widening (fail loud at startup). */
export const resolveCustomRole = (id: string, input: CustomRoleInput): ResolvedRole => {
  const base = BUILTIN_ROLES[input.base]
  const errs: string[] = []
  const b = input.permissions?.board
  const g = input.permissions?.git
  const caps = input.permissions?.capabilities
  const accepts = input.triggers?.accepts
  const hostOps = input.permissions?.host_ops
  const mode = input.sandbox?.mode
  const baseMax = base.sandbox.max

  const board = {
    read: b?.read ?? base.permissions.board.read,
    claim: b?.claim ?? base.permissions.board.claim,
    move: b?.move ?? base.permissions.board.move,
    verdict: b?.verdict ?? base.permissions.board.verdict,
    admin: b?.admin ?? base.permissions.board.admin,
  }
  for (const key of ['read', 'claim', 'move', 'verdict', 'admin'] as const) {
    if (board[key] && !base.permissions.board[key]) errs.push(`permissions.board.${key} widens base ${base.id}`)
  }

  const git = {
    read: g?.read ?? base.permissions.git.read,
    push: g?.push ?? base.permissions.git.push,
    merge: g?.merge ?? base.permissions.git.merge,
    orgs: g?.orgs ?? base.permissions.git.orgs,
  }
  for (const key of ['read', 'push', 'merge'] as const) {
    if (git[key] && !base.permissions.git[key]) errs.push(`permissions.git.${key} widens base ${base.id}`)
  }
  if (base.permissions.git.orgs && g?.orgs) {
    const widenedOrgs = g.orgs.filter((o) => !base.permissions.git.orgs!.includes(o))
    if (widenedOrgs.length) errs.push(`permissions.git.orgs widens base ${base.id} (${widenedOrgs.join(', ')})`)
  }

  const dispatchAllow = input.permissions?.dispatch?.allow ?? base.permissions.dispatch.allow
  if (dispatchAllow && !base.permissions.dispatch.allow) errs.push(`permissions.dispatch widens base ${base.id}`)

  const baseCaps = base.permissions.capabilities
  if (caps && !subset(caps, baseCaps)) {
    errs.push(`permissions.capabilities not within base ${base.id} (${caps.filter((c) => !baseCaps.includes(c)).join(', ')})`)
  }

  const baseOps = base.permissions.hostOps
  if (hostOps) {
    const opened = baseOps.includes('*') ? [] : hostOps.filter((o) => !baseOps.includes(o))
    if (opened.length) errs.push(`permissions.host_ops not within base ${base.id} (${opened.join(', ')})`)
  }

  if (accepts && !subset(accepts, base.accepts)) {
    errs.push(`triggers.accepts not within base ${base.id} (${accepts.filter((a) => !base.accepts.includes(a)).join(', ')})`)
  }

  if (mode && SANDBOX_RANK[mode] > SANDBOX_RANK[baseMax]) {
    errs.push(`sandbox.mode ${mode} is looser than base ${base.id} allows (${baseMax})`)
  }

  if (errs.length) throw new Error(`role "${id}": ${errs.join('; ')}`)

  return {
    id,
    label: input.label ?? id,
    builtin: false,
    base: input.base,
    duties: input.duties,
    rulesFile: input.rules_file,
    permissions: {
      board,
      git,
      dispatch: { allow: dispatchAllow },
      hostOps: hostOps ?? base.permissions.hostOps,
      capabilities: caps ?? baseCaps,
    },
    accepts: accepts ?? base.accepts,
    skills: [...new Set([...base.skills, ...input.skills])],
    budget: {
      dailyUsd: input.budget?.daily_usd ?? base.budget.dailyUsd,
      perRunUsd: input.budget?.per_run_usd ?? base.budget.perRunUsd,
    },
    sandbox: { mode: mode ?? base.sandbox.mode, max: mode ? (SANDBOX_RANK[mode] <= SANDBOX_RANK[baseMax] ? mode : baseMax) : baseMax },
    outputs: {
      verdict: input.outputs?.verdict ?? base.outputs.verdict,
      pr: input.outputs?.pr ?? base.outputs.pr,
      artifactDir: input.outputs?.artifact_dir ?? base.outputs.artifactDir,
    },
    escalatesTo: input.escalates_to ?? base.escalatesTo,
    toolsNote: input.tools_note,
  }
}

/** Built-ins plus the config's custom roles (validated). Throws on a widening custom role. */
export const resolveRoles = (custom: Record<string, CustomRoleInput>): Record<string, ResolvedRole> => {
  const roles: Record<string, ResolvedRole> = {}
  for (const id of ROLE_IDS) roles[id] = BUILTIN_ROLES[id]
  for (const [id, def] of Object.entries(custom)) {
    if ((ROLE_IDS as readonly string[]).includes(id)) {
      throw new Error(`role "${id}": a custom role cannot shadow a built-in role`)
    }
    roles[id] = resolveCustomRole(id, def)
  }
  return roles
}

/** Does this role hold `capability`? */
export const roleHasCapability = (role: ResolvedRole, capability: Capability): boolean =>
  role.permissions.capabilities.includes(capability)

/** May this role be woken by `kind`? */
export const roleAcceptsTrigger = (role: ResolvedRole, kind: TriggerKind): boolean =>
  role.accepts.includes(kind)

/** Merge the template's role counts onto a complete zero map (aliases normalised, custom roles kept). */
export const normaliseRoleCounts = (
  counts: Record<string, number>,
  known: ReadonlySet<string>,
): Record<string, number> => {
  const out: Record<string, number> = {}
  for (const [raw, n] of Object.entries(counts)) {
    const id = resolveRoleId(raw) ?? raw
    if (!known.has(id)) throw new Error(`unknown team role "${raw}"`)
    out[id] = (out[id] ?? 0) + n
  }
  return out
}

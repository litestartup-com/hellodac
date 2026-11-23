/**
 * Fleet R5 — the skill registry and its expiry policy.
 *
 * A skill is an executable dependency (it ships shell/markdown the agent will run), so the fleet
 * treats it like a pinned package: a source, an exact version, a checksum and an expiry date.
 *
 * Expiry is a policy, not a cliff: strict roles (reviewer/ops) stop the moment a skill they carry is
 * expired, because a stale review rule is worse than no run; every other role keeps a grace window
 * (7 days by default) during which the card is flagged but work continues. Both cases are surfaced
 * by `GET /api/internal/skills` so the fleet can file an upgrade card instead of silently aging.
 */

export interface SkillSpec {
  /** Skill name; roles reference it by this name. */
  name: string
  /** Where the bytes come from: `gitea://org/repo/path` or an https URL (allowlist enforced elsewhere). */
  source: string
  /** Exact version: a semver tag or a git sha. `latest` is not accepted. */
  version: string
  /** `sha256:<hex>` of the fetched payload. */
  checksum: string
  /** ISO date after which the skill is stale (absent = never expires). */
  expiresAt?: string | undefined
  /** pinned = only the declared version; minor = same major/minor may be adopted by `skills sync`. */
  updatePolicy?: 'pinned' | 'minor' | undefined
}

export type SkillState = 'ok' | 'expiring' | 'expired'

export interface SkillStatus {
  name: string
  state: SkillState
  /** Days until expiry; negative when expired, null when the skill never expires. */
  daysLeft: number | null
  /** Roles that reference this skill. */
  roles: string[]
  /** True when a strict role references it and it is expired (dispatch is refused). */
  blocksDispatch: boolean
  reason: string
}

export const GRACE_DAYS = 7
const STRICT_ROLES = new Set(['reviewer', 'ops'])

const DAY_MS = 86_400_000

const expiryMs = (iso: string | undefined): number | null => {
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isNaN(t) ? null : t
}

/** Role ids that reference `skill`, from the resolved role registry. */
export const rolesForSkill = (skill: string, roles: Record<string, { id: string; skills: string[] }>): string[] =>
  Object.values(roles)
    .filter((role) => role.skills.includes(skill))
    .map((role) => role.id)
    .sort()

/**
 * Evaluate every configured skill against the clock.
 *
 * - `expired` when now is past `expires_at`;
 * - `expiring` inside the grace window (or within 7 days of expiry, whichever is sooner);
 * - a skill referenced by a strict role is blocking as soon as it is expired, others only after the
 *   grace window (so a weekly upgrade cadence never stops a dev mid-card).
 */
export const evaluateSkills = (
  specs: Record<string, SkillSpec>,
  roles: Record<string, { id: string; skills: string[] }>,
  options: { now?: number; graceDays?: number } = {},
): SkillStatus[] => {
  const now = options.now ?? Date.now()
  const graceDays = options.graceDays ?? GRACE_DAYS
  const statuses: SkillStatus[] = []
  for (const [name, spec] of Object.entries(specs)) {
    const refs = rolesForSkill(name, roles)
    const expires = expiryMs(spec.expiresAt)
    if (expires === null) {
      statuses.push({ name, state: 'ok', daysLeft: null, roles: refs, blocksDispatch: false, reason: 'never expires' })
      continue
    }
    const daysLeft = Math.ceil((expires - now) / DAY_MS)
    const strict = refs.some((r) => STRICT_ROLES.has(r))
    if (daysLeft < 0) {
      const blocks = strict || -daysLeft > graceDays
      statuses.push({
        name,
        state: 'expired',
        daysLeft,
        roles: refs,
        blocksDispatch: blocks,
        reason: blocks
          ? `expired ${-daysLeft} day(s) ago; ${strict ? 'a strict role carries it' : 'grace window is over'}`
          : `expired ${-daysLeft} day(s) ago; inside the ${graceDays}-day grace window`,
      })
      continue
    }
    statuses.push({
      name,
      state: daysLeft <= graceDays ? 'expiring' : 'ok',
      daysLeft,
      roles: refs,
      blocksDispatch: false,
      reason: daysLeft <= graceDays ? `expires in ${daysLeft} day(s)` : 'valid',
    })
  }
  return statuses.sort((a, b) => a.name.localeCompare(b.name))
}

export interface DispatchSkillGate {
  blocked: boolean
  reason: string | null
  /** Skills the agent's role carries, with their state. */
  relevant: SkillStatus[]
}

/**
 * The dispatch-time gate: a role may only run when every skill it carries is usable. Unknown skill
 * names (a role referencing a skill with no `skills:` entry) are a configuration error, not a pass.
 */
export const gateRoleSkills = (
  roleId: string | null | undefined,
  specs: Record<string, SkillSpec>,
  roles: Record<string, { id: string; skills: string[] }>,
  options: { now?: number; graceDays?: number } = {},
): DispatchSkillGate => {
  if (!roleId) return { blocked: false, reason: null, relevant: [] }
  const role = roles[roleId]
  if (!role) return { blocked: false, reason: null, relevant: [] }
  const all = evaluateSkills(specs, roles, options)
  const relevant = all.filter((s) => role.skills.includes(s.name))
  const missing = role.skills.filter((name) => specs[name] === undefined)
  if (missing.length > 0) {
    return { blocked: true, reason: `role "${roleId}" references skills with no skills: entry (${missing.join(', ')})`, relevant }
  }
  const blocking = relevant.find((s) => s.blocksDispatch)
  if (blocking) return { blocked: true, reason: `skill "${blocking.name}": ${blocking.reason}`, relevant }
  return { blocked: false, reason: null, relevant }
}

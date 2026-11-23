/**
 * Fleet P5-13: the controlled ops channel -- a fixed whitelist of host operations.
 *
 * This is the mechanism half of the card. It deliberately has no free-form command: every op maps to a
 * FIXED argv array (built once, here), and the only user influence is a small set of validated fields
 * (an image tag, a DSH version) that is slotted into a fixed position. No shell string is ever assembled;
 * `spawn` receives the argv array directly, so shell metacharacters in an argument stay a single argv
 * element and can never become a pipeline/redirect.
 *
 * The real executor (which host actually runs the command, and the checkout directories it runs in) is
 * P5-14; this card only wires the switch and the shape. Execution is gated by OPS_EXEC:
 *
 *   OPS_EXEC unset / "0"  -> dry-run (validate + audit + return the argv that WOULD run)
 *   OPS_EXEC "1"          -> actually spawn the argv
 */
import { spawn } from 'node:child_process'
import { z } from 'zod'
import { COMPAT_DSH_PACKAGE } from '../dsh-matrix.js'

export const HOST_OP_NAMES = [
  'build-manager',
  'build-kanban',
  'deploy-swap',
  'rollback',
  'doctor',
  'backup-now',
  'upgrade-dsh',
] as const

export type HostOpName = (typeof HOST_OP_NAMES)[number]

export const isHostOpName = (s: string): s is HostOpName => (HOST_OP_NAMES as readonly string[]).includes(s)

/** The argv (plus optional env) that a whitelisted op resolves to. */
export interface CommandSpec {
  argv: string[]
  env?: Record<string, string>
}

/** Image tag rule (task spec): lowercase start, then a-z0-9 . _ : - up to 63 more chars. */
const TAG_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/
/** DSH version rule: semver x.y.z with an optional prerelease suffix (0.2.0-rc.2). */
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/

const tag = z.string().regex(TAG_RE, 'tag must match ^[a-z0-9][a-z0-9._:-]{0,63}$')
const version = z.string().regex(VERSION_RE, 'version must be a semver x.y.z (optional -prerelease)')

type ArgValues = Record<string, string>

interface HostOpDef {
  args: z.ZodTypeAny
  build: (args: ArgValues) => CommandSpec
}

/** Types the per-op `build` against its own zod schema while keeping a uniform table shape. */
const defineOp = <S extends z.ZodTypeAny>(args: S, build: (args: z.infer<S>) => CommandSpec): HostOpDef => ({
  args,
  build: build as (args: ArgValues) => CommandSpec,
})

/**
 * The whitelist. `.strict()` rejects unknown arg keys ("only the restricted fields"), and each field is
 * validated independently. The argv prefixes are constants; only the validated values are interpolated.
 */
const HOST_OPS: Record<HostOpName, HostOpDef> = {
  'build-manager': defineOp(z.object({ tag }).strict(), (a) => ({ argv: ['docker', 'build', '--pull', '-t', a.tag, '.'] })),
  'build-kanban': defineOp(z.object({ tag }).strict(), (a) => ({ argv: ['docker', 'build', '--pull', '-t', a.tag, '.'] })),
  // The compose file interpolates ${MANAGER_VERSION}; swapping/rolling back to a tag means setting it
  // for this one invocation and re-creating the manager service only.
  'deploy-swap': defineOp(z.object({ tag }).strict(), (a) => ({ argv: ['docker', 'compose', 'up', '-d', '--no-deps', 'manager'], env: { MANAGER_VERSION: a.tag } })),
  'rollback': defineOp(z.object({ tag }).strict(), (a) => ({ argv: ['docker', 'compose', 'up', '-d', '--no-deps', 'manager'], env: { MANAGER_VERSION: a.tag } })),
  'doctor': defineOp(z.object({}).strict(), () => ({ argv: ['docker', 'compose', 'ps'] })),
  'backup-now': defineOp(z.object({}).strict(), () => ({ argv: ['npm', 'run', 'backup'] })),
  'upgrade-dsh': defineOp(z.object({ version }).strict(), (a) => ({ argv: ['npm', 'install', '-g', `${COMPAT_DSH_PACKAGE}@${a.version}`] })),
}

export type HostOpResult =
  | { ok: true; op: HostOpName; args: ArgValues; spec: CommandSpec }
  | { ok: false; reason: string }

/** Whitelist + arg validation in one step. The op name is checked before any arg is inspected. */
export const buildHostOp = (op: string, args: unknown): HostOpResult => {
  if (!isHostOpName(op)) return { ok: false, reason: 'not_whitelisted' }
  const def = HOST_OPS[op]
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, reason: 'args must be a JSON object' }
  }
  const parsed = def.args.safeParse(args)
  if (!parsed.success) {
    return { ok: false, reason: `invalid_args: ${parsed.error.issues.map((i) => i.message).join('; ')}` }
  }
  const values = parsed.data as ArgValues
  return { ok: true, op, args: values, spec: def.build(values) }
}

/** The execution switch: only "1" actually runs anything; anything else (unset / "0") is a dry-run. */
export const opsExecEnabled = (): boolean => process.env.OPS_EXEC === '1'

export type HostOpResultKind = 'allowed' | 'denied' | 'dry-run'

export interface HostOpAuditDetail {
  op: string | null
  args: Record<string, unknown> | null
  result: HostOpResultKind
  reason: string | null
}

/** The audit detail is a self-contained JSON line so the trail carries op / args / result / reason. */
export const hostOpAuditDetail = (d: HostOpAuditDetail): string => JSON.stringify(d)

export interface CommandOutcome {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

const OUTPUT_CAP = 64_000

/**
 * Run a validated argv (no shell) with a bounded capture and a hard timeout. Used only when OPS_EXEC=1;
 * the agent container has no docker, so the real, working execution is P5-14's job -- this is the honest
 * spawn that P5-14's executor will replace with the host-side runner.
 */
export const runCommand = (spec: CommandSpec, timeoutMs = 5 * 60 * 1000): Promise<CommandOutcome> => {
  const bin = spec.argv[0]
  if (bin === undefined) {
    return Promise.resolve({ exitCode: null, stdout: '', stderr: 'refusing to run an empty command', timedOut: false })
  }
  return new Promise((resolve) => {
    const child = spawn(bin, spec.argv.slice(1), {
      ...(spec.env === undefined ? {} : { env: { ...process.env, ...spec.env } }),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const append = (into: string, chunk: string): string => (into.length >= OUTPUT_CAP ? into : (into + chunk).slice(0, OUTPUT_CAP))
    child.stdout?.on('data', (chunk) => { stdout = append(stdout, String(chunk)) })
    child.stderr?.on('data', (chunk) => { stderr = append(stderr, String(chunk)) })
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, timeoutMs)
    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ exitCode: null, stdout, stderr: stderr === '' ? `spawn failed: ${err.message}` : `${stderr}\nspawn failed: ${err.message}`, timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ exitCode: code, stdout, stderr, timedOut })
    })
  })
}

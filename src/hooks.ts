/**
 * Fleet R4 — inbound hooks (gitea → manager).
 *
 * A hook is a signed HTTP call from a git host. The manager verifies the signature with the hook's
 * own secret (never the brain token), de-duplicates by the provider's delivery id, maps the event to
 * a role target (R3) and dispatches a prompt. Pure helpers live here so the route stays thin.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

export interface HookDefinition {
  id: string
  /** Events this hook subscribes to, e.g. `pull_request.opened`, `pull_request.merged`. */
  events: string[]
  /** Name of the env var holding this hook's secret (secrets never live in the config file). */
  secretEnv: string
  /** Role-based target (R3); an explicit agentId is also allowed for a one-off hook. */
  role?: string | undefined
  project?: string | null | undefined
  agentId?: string | undefined
  /** Prompt template; `{{repo}} {{number}} {{action}} {{title}} {{url}} {{event}}` are substituted. */
  prompt: string
}

/** `sha256=<hex>` (gitea/github) or a bare hex digest. */
export const parseSignature = (header: string | undefined): string | null => {
  if (!header) return null
  const value = header.trim()
  const hex = value.includes('=') ? value.slice(value.indexOf('=') + 1) : value
  return /^[a-f0-9]{64}$/i.test(hex) ? hex.toLowerCase() : null
}

/** HMAC-SHA256 of the raw body, compared in constant time. */
export const verifySignature = (secret: string, rawBody: string, header: string | undefined): boolean => {
  const provided = parseSignature(header)
  if (!provided || secret.length === 0) return false
  const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')
  const a = Buffer.from(provided, 'hex')
  const b = Buffer.from(expected, 'hex')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** Delivery ids give idempotency: the same delivery must only ever run once. */
export const deliveryOf = (headers: Record<string, string | string[] | undefined>): string | null => {
  const pick = (name: string): string | null => {
    const v = headers[name]
    const s = Array.isArray(v) ? v[0] : v
    return typeof s === 'string' && s.trim().length > 0 ? s.trim() : null
  }
  return pick('x-gitea-delivery') ?? pick('x-github-delivery') ?? pick('x-delivery')
}

/** Normalise the provider's event/action pair into `event.action` (gitea: `X-Gitea-Event: pull_request`). */
export const eventOf = (
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>,
): string => {
  const pick = (name: string): string => {
    const v = headers[name]
    const s = Array.isArray(v) ? v[0] : v
    return typeof s === 'string' ? s.trim() : ''
  }
  const kind = pick('x-gitea-event') || pick('x-github-event') || String(payload.event ?? '')
  const action = typeof payload.action === 'string' ? payload.action : ''
  const type = String((payload.pull_request as { merged?: boolean } | undefined)?.merged === true ? 'merged' : action)
  return [kind, type].filter((p) => p.length > 0).join('.').toLowerCase()
}

/** `pull_request.closed` + merged=true also satisfies a `pull_request.merged` subscription. */
export const eventMatches = (subscribed: string[], event: string): boolean => {
  if (subscribed.length === 0) return true
  const aliases = new Set([event])
  if (event === 'pull_request.closed') aliases.add('pull_request.merged')
  if (event === 'pull_request.merged') aliases.add('pull_request.closed')
  return subscribed.some((s) => aliases.has(s.toLowerCase()))
}

export interface HookContext {
  repo: string
  number: string
  title: string
  url: string
  action: string
  event: string
}

/** Extract the fields a prompt template may reference. */
export const contextOf = (payload: Record<string, unknown>, event: string): HookContext => {
  const repo = (payload.repository as { full_name?: string } | undefined)?.full_name ?? ''
  const pr = payload.pull_request as
    | { number?: number; title?: string; html_url?: string; merged?: boolean }
    | undefined
  return {
    repo: String(repo),
    number: pr?.number !== undefined ? String(pr.number) : '',
    title: String(pr?.title ?? ''),
    url: String(pr?.html_url ?? ''),
    action: pr?.merged === true ? 'merged' : String(payload.action ?? ''),
    event,
  }
}

/** Substitute `{{name}}` placeholders; unknown placeholders are left untouched. */
export const renderHookPrompt = (template: string, ctx: HookContext): string =>
  template.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => {
    const value = (ctx as unknown as Record<string, string>)[name]
    return value === undefined ? whole : value
  })

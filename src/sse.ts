/**
 * Fleet R11 — the tiny SSE contract shared by the live stream routes.
 *
 * One place decides how a frame is framed and what headers an event stream needs; the routes then only
 * decide *what* to send. Keeping it pure means a malformed frame is caught by a test, not by a browser
 * that silently ignores the line.
 */

export const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-store',
  // Proxies (nginx included) buffer text/event-stream by default, which turns a live stream into a
  // single burst when the response ends. This is the opt-out every SSE deployment needs.
  'x-accel-buffering': 'no',
} as const

/** One data frame; an event name is optional (SSE defaults to "message"). */
export const sseFrame = (payload: unknown, event?: string): string => {
  const name = event === undefined || event === '' ? '' : `event: ${event}\n`
  return `${name}data: ${JSON.stringify(payload)}\n\n`
}

/** A comment line: SSE ignores it, but it keeps idle connections from being reaped. */
export const SSE_PING = ': ping\n\n'

/** Close a stream that may already be gone (a browser tab closed while a frame was in flight). */
export const safeWrite = (raw: { destroyed: boolean; writableEnded: boolean; write: (chunk: string) => unknown }, chunk: string): boolean => {
  if (raw.destroyed || raw.writableEnded) return false
  raw.write(chunk)
  return true
}

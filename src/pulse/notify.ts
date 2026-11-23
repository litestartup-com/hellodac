/** P8: deliver queued human notifications. Without MAIL_API_URL the queue stays pending and is retried. */
import type { Db } from '../db/index.js'
import { schema } from '../db/index.js'

export const flushOutbox = async (
  db: Db,
  log: { info: (m: string) => void; warn: (m: string) => void },
  limit = 20,
): Promise<void> => {
  const pending = db
    .select()
    .from(schema.notificationOutbox)
    .all()
    .filter((row) => row.sentAt === null)
    .slice(0, limit)
  if (pending.length === 0) return
  const endpoint = process.env.MAIL_API_URL ?? ''
  if (endpoint === '') {
    log.info(`outbox pending=${pending.length} (no MAIL_API_URL configured; will retry)`)
    return
  }
  const token = process.env.MAIL_API_TOKEN ?? ''
  for (const row of pending) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token === '' ? {} : { authorization: `Bearer ${token}` }) },
        body: JSON.stringify({ subject: `[fleet] ${row.cardId}`, text: row.message, cardId: row.cardId, kind: row.kind }),
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) {
        log.warn(`outbox send ${row.cardId}: ${response.status}`)
        continue
      }
      db.update(schema.notificationOutbox).set({ sentAt: Date.now() }).run()
      log.info(`outbox sent: ${row.cardId}`)
    } catch (error) {
      log.warn(`outbox send ${row.cardId}: ${String(error)}`)
    }
  }
}

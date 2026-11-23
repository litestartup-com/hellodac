import type { FastifyReply, FastifyRequest } from 'fastify'
import { COOKIE_NAME, resolveSession, type SessionUser } from './session.js'
import type { Db } from '../db/index.js'

declare module 'fastify' {
  interface FastifyRequest {
    currentUser?: SessionUser
  }
}

export type RequireUserDenyReason = 'unauthorized' | 'password_change_required'

/**
 * Rejects with 401 for API routes. Page routes redirect instead -- see
 * `requirePage` -- because a browser hitting a URL should land on the login
 * form, not on a JSON error body.
 *
 * `onDeny` (optional) runs **synchronously before the reply is sent** when the gate rejects, so a
 * caller can leave a trace of the rejection (Fleet P5-3: 越权拒绝留痕). Auditing after the await on
 * `reply.send()` would race the caller -- the response resolves before the hook resumes -- so the
 * callback fires here, before any await.
 */
export const makeRequireUser =
  (db: Db, onDeny?: (reason: RequireUserDenyReason, user: SessionUser | null) => void) =>
  async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const token = request.cookies[COOKIE_NAME]
    const user = resolveSession(db, token)
    if (user === null) {
      onDeny?.('unauthorized', null)
      await reply.code(401).send({ error: 'unauthorized' })
      return
    }
    // Hive plan 2 P3: while a password change is forced, every API except self-info / logout / password change gets 403
    if (user.mustChangePassword) {
      const url = (request.url ?? '').split('?')[0] ?? ''
      const allowed = url === '/api/me' || url === '/api/logout' || url === '/api/account/password'
      if (!allowed) {
        onDeny?.('password_change_required', user)
        await reply.code(403).send({ error: 'password_change_required' })
        return
      }
    }
    request.currentUser = user
  }

export const makeRequirePage =
  (db: Db) =>
  async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const token = request.cookies[COOKIE_NAME]
    const user = resolveSession(db, token)
    if (user === null) {
      await reply.redirect('/login', 302)
      return
    }
    request.currentUser = user
  }

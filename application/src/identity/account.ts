import { query, type Store } from '../persistence/d1/store'
import { and, DB_NOW, guardedWrite, requireFresh, sessionGuard, type Session } from './authority'
import { isConstraint } from './passkeys'
import { Rejected } from './protocol'

export async function accountView(store: Store, session: Session) {
  const guard = sessionGuard(session)
  const [credentials, sessions] = await Promise.all([
    store.list<{ id: string; createdAt: number; deviceType: string }>(query(`
      SELECT id,created_at AS createdAt,device_type AS deviceType FROM credentials
      WHERE user_id=? AND revoked_at IS NULL AND ${guard.text} ORDER BY created_at
    `, session.userId, ...guard.values)),
    store.list<{ id: string; authAt: number; expiresAt: number }>(query(`
      SELECT public_id AS id,auth_at AS authAt,expires_at AS expiresAt FROM sessions
      WHERE user_id=? AND public_id IS NOT NULL AND idle_until>${DB_NOW} AND expires_at>${DB_NOW}
        AND revoked_at IS NULL AND ${guard.text} ORDER BY created_at DESC LIMIT 50
    `, session.userId, ...guard.values)),
  ])
  return { loginName: session.loginName, currentSessionId: session.id, authAt: session.authAt, credentials, sessions }
}

export async function revokePasskey(store: Store, session: Session, id: string) {
  requireFresh(session)
  const owns = query('EXISTS(SELECT 1 FROM credentials WHERE id=? AND user_id=? AND revoked_at IS NULL)', id, session.userId)
  try {
    const changed = await guardedWrite(store, { type: 'passkey.revoked', actor: session.userId },
      and(sessionGuard(session, true), owns), gate => [
        query(`UPDATE credentials SET revoked_at=${DB_NOW} WHERE id=? AND user_id=? AND ${gate.text}`,
          id, session.userId, ...gate.values),
        query(`UPDATE sessions SET revoked_at=${DB_NOW} WHERE user_id=? AND revoked_at IS NULL AND ${gate.text}`,
          session.userId, ...gate.values),
      ])
    if (!changed) throw new Rejected(404, 'credential_unavailable')
  } catch (error) {
    if (isConstraint(error, 'last_active_passkey')) throw new Rejected(409, 'last_active_passkey')
    throw error
  }
}

export async function revokeSessions(store: Store, session: Session, target: 'current' | 'all' | string) {
  const requiresFresh = target !== 'current'
  if (requiresFresh) requireFresh(session)
  const filter = target === 'all' ? query('1') : query('public_id=?', target === 'current' ? session.id : target)
  const owned = query(`EXISTS(SELECT 1 FROM sessions WHERE user_id=? AND revoked_at IS NULL AND ${filter.text})`,
    session.userId, ...filter.values)
  const changed = await guardedWrite(store, { type: target === 'all' ? 'session.revoked_all' : 'session.revoked', actor: session.userId },
    and(sessionGuard(session, requiresFresh), owned), gate => [
      query(`UPDATE sessions SET revoked_at=${DB_NOW} WHERE user_id=? AND revoked_at IS NULL
        AND ${filter.text} AND ${gate.text}`, session.userId, ...filter.values, ...gate.values),
    ])
  if (!changed && target !== 'current') throw new Rejected(404, 'session_unavailable')
}

export async function deactivateAccount(store: Store, session: Session) {
  requireFresh(session)
  try {
    const done = await guardedWrite(store, { type: 'account.disabled', actor: session.userId },
      sessionGuard(session, true), gate => [
        query(`UPDATE users SET status='disabled' WHERE id=? AND ${gate.text}`, session.userId, ...gate.values),
        query(`UPDATE sessions SET revoked_at=${DB_NOW} WHERE user_id=? AND revoked_at IS NULL AND ${gate.text}`,
          session.userId, ...gate.values),
        query(`UPDATE recovery_credentials SET revoked_at=${DB_NOW} WHERE user_id=? AND revoked_at IS NULL AND ${gate.text}`,
          session.userId, ...gate.values),
      ])
    if (!done) throw new Rejected(403, 'recent_passkey_required')
  } catch (error) {
    if (isConstraint(error, 'last_active_owner')) throw new Rejected(409, 'last_active_owner')
    throw error
  }
}

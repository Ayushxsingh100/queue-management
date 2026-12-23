import { FRESH, IDLE, MINUTE, SESSION_MAX, TOUCH_INTERVAL, digest, randomSecret, validSecret, Rejected } from './protocol'
import { query, type Query, type Store } from '../persistence/d1/store'

export interface Session {
  digest: string
  id: string
  userId: string
  loginName: string
  authAt: number
  expiresAt: number
  idleUntil: number
  touchedAt: number
}

export const DB_NOW = "(CAST(unixepoch('subsec') * 1000 AS INTEGER))"
const sessionPredicate = `s.token_digest=? AND s.user_id=? AND s.public_id IS NOT NULL AND s.revoked_at IS NULL
  AND s.expires_at>${DB_NOW} AND s.idle_until>${DB_NOW} AND u.status='active'`

export function sessionGuard(session: Session, fresh = false): Query {
  return query(`EXISTS(SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE ${sessionPredicate}${fresh ? ` AND s.auth_at>${DB_NOW}-${FRESH}` : ''})`, session.digest, session.userId)
}

export function requireFresh(session: Session): void {
  if (session.authAt <= Date.now() - FRESH) throw new Rejected(403, 'recent_passkey_required')
}

export async function readSession(store: Store, token: string | undefined, touch = false): Promise<Session | undefined> {
  if (!validSecret(token)) return
  const key = await digest(token)
  const session = await store.first<Session>(query(`
    SELECT s.token_digest AS digest,s.public_id AS id,s.user_id AS userId,p.login_name AS loginName,
      s.auth_at AS authAt,s.expires_at AS expiresAt,s.idle_until AS idleUntil,s.touched_at AS touchedAt
    FROM sessions s JOIN users u ON u.id=s.user_id JOIN account_profiles p ON p.user_id=u.id
    WHERE s.token_digest=? AND s.public_id IS NOT NULL AND s.revoked_at IS NULL
      AND s.expires_at>${DB_NOW} AND s.idle_until>${DB_NOW} AND u.status='active'
  `, key))
  if (session && touch && session.touchedAt <= Date.now() - TOUCH_INTERVAL) {
    const guard = sessionGuard(session)
    await store.batch([query(`
      UPDATE sessions SET idle_until=min(expires_at,${DB_NOW}+?),touched_at=${DB_NOW}
      WHERE token_digest=? AND touched_at<=${DB_NOW}-? AND ${guard.text}
    `, IDLE, key, TOUCH_INTERVAL, ...guard.values)])
  }
  return session
}

export async function sessionIssue(userId: string, authAt = Date.now(), cap = authAt + SESSION_MAX) {
  const token = randomSecret()
  const key = await digest(token)
  const id = crypto.randomUUID()
  const now = Date.now()
  const expiry = Math.min(cap, authAt + SESSION_MAX)
  const values = [key, userId, now, expiry, id, authAt, Math.min(now + IDLE, expiry), now] as const
  return {
    token, maxAge: Math.max(1, Math.floor((expiry - now) / 1000)),
    statement(gate?: Query) {
      return query(`INSERT INTO sessions
        (token_digest,user_id,created_at,expires_at,public_id,auth_at,idle_until,touched_at)
        SELECT ?,?,?,?,?,?,?,?${gate ? ` WHERE ${gate.text}` : ''}`,
      ...values, ...(gate?.values ?? []))
    },
  }
}

export function audit(id: string, event: string, actorId: string | null, businessId: string | null,
  subjectId: string | null, condition?: Query): Query {
  return query(`INSERT INTO security_events (id,event,actor_id,business_id,subject_id,happened_at)
    SELECT ?,?,?,?,?,${DB_NOW}${condition ? ` WHERE ${condition.text}` : ''}`,
  id, event, actorId, businessId, subjectId, ...(condition?.values ?? []))
}

export function and(...parts: Query[]): Query {
  return query(parts.map(part => '(' + part.text + ')').join(' AND '), ...parts.flatMap(part => part.values))
}

export function afterEvent(id: string): Query {
  return query('EXISTS(SELECT 1 FROM security_events WHERE id=?)', id)
}

export async function guardedWrite(
  store: Store, detail: { type: string; actor: string; business?: string; subject?: string; eventId?: string },
  guard: Query, commands: (gate: Query) => readonly Query[],
): Promise<boolean> {
  const id = detail.eventId ?? crypto.randomUUID()
  const result = await store.batch([
    audit(id, detail.type, detail.actor, detail.business ?? null, detail.subject ?? null, guard),
    ...commands(afterEvent(id)),
  ])
  // This insert is a one-row gate. Subsequent statements are no-ops when the gate is denied.
  return result[0]?.meta.changes === 1
}

export async function abuseBudget(store: Store, action: string, subject: string, maximum: number, interval = 10 * MINUTE) {
  const bucket = Math.floor(Date.now() / interval) * interval
  const accepted = await store.first<{ hits: number }>(query(`
    INSERT INTO abuse_windows(subject,action,bucket,hits) VALUES(?,?,?,1)
    ON CONFLICT(subject,action,bucket) DO UPDATE SET hits=hits+1 WHERE hits<?
    RETURNING hits
  `, subject, action, bucket, maximum))
  if (!accepted) throw new Rejected(429, 'attempt_limit')
}

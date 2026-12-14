import { bookingDetails, changeBooking, guestScope, rescheduleBooking } from './booking'
import { operationalGuard } from './operational-permissions'
import { id, text } from './operations-input'
import { guestAccess, queuePass } from './queue'
import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { digest, randomSecret, Rejected, validSecret } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'

export type GuestVisit = 'appointment' | 'queue'
export const recoveryVerificationMethods = ['in-person-id', 'branch-reference-check', 'verified-callback-log'] as const
export type RecoveryVerificationMethod = typeof recoveryVerificationMethods[number]
const unavailable = () => new Rejected(404, 'guest_access_unavailable')
const conflict = () => new Rejected(409, 'guest_access_changed')

/**
 * Device-switching policy (PUB-01):
 * - Issuing a new exchange creates a 5-minute pending exchange without invalidating an existing active device session.
 * - Consuming an exchange atomically validates and claims the pending exchange, replaces any prior device session
 *   (single active device semantics), and clears the pending exchange in one batch.
 * - Staff-assisted recovery (PUB-02) explicitly revokes any active lost-device session immediately on issuance.
 */
export async function issueCandidateExchange(store: Store, kind: GuestVisit, visit: string, legacy: string | undefined) {
  const table = kind === 'appointment' ? 'appointments a' : 'queue_entries e'
  const row = kind === 'appointment' ? 'a' : 'e'
  const access = kind === 'appointment' ? await guestScope(visit, legacy) : await guestAccess(visit, legacy)
  const exchange = randomSecret()
  const result = await store.batch([query(`INSERT INTO candidate_guest_pending_exchanges(
      business_id,kind,visit_id,exchange_digest,exchange_expires,issued_reason,actor_id,claim_id,claimed_at,created_at
    )
    SELECT ${row}.business_id,?,${row}.id,?,${DB_NOW}+300000,'exchange',NULL,NULL,NULL,${DB_NOW}
    FROM ${table} WHERE ${access.text} AND NOT EXISTS(SELECT 1 FROM restore_quarantine)
      AND EXISTS(SELECT 1 FROM operation_branches b WHERE b.business_id=${row}.business_id AND b.id=${row}.branch_id AND b.active=1)
    ON CONFLICT(business_id,kind,visit_id) DO UPDATE SET exchange_digest=excluded.exchange_digest,
      exchange_expires=excluded.exchange_expires,issued_reason='exchange',actor_id=NULL,claim_id=NULL,claimed_at=NULL,created_at=excluded.created_at`,
  kind, await digest(exchange), ...access.values)])
  if (result[0]?.meta.changes !== 1) throw unavailable()
  return exchange
}

export async function consumeCandidateExchange(store: Store, kind: GuestVisit, visit: string, exchange: unknown) {
  if (!validSecret(exchange)) throw unavailable()
  const token = randomSecret()
  const exchangeDigest = await digest(exchange)
  const sessionDigest = await digest(token)
  const claimId = crypto.randomUUID()
  const validTenant = `EXISTS(SELECT 1 FROM businesses t JOIN operation_branches b ON b.business_id=t.id AND b.active=1
    LEFT JOIN appointments a ON a.business_id=p.business_id AND a.id=p.visit_id AND ?= 'appointment'
    LEFT JOIN queue_entries e ON e.business_id=p.business_id AND e.id=p.visit_id AND ?= 'queue' AND e.joined_at>${DB_NOW}-604800000
    WHERE t.id=p.business_id AND t.status='active' AND b.id=coalesce(a.branch_id,e.branch_id))`
  const results = await store.batch([
    query(`UPDATE candidate_guest_pending_exchanges AS p SET claim_id=?,claimed_at=${DB_NOW}
      WHERE p.kind=? AND p.visit_id=? AND p.exchange_digest=? AND p.exchange_expires>${DB_NOW} AND p.claim_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM restore_quarantine) AND ${validTenant}`,
    claimId, kind, visit, exchangeDigest, kind, kind),
    query(`INSERT INTO candidate_guest_access
      SELECT p.business_id,p.kind,p.visit_id,
        CASE WHEN p.kind='appointment' THEN p.visit_id END,
        CASE WHEN p.kind='queue' THEN p.visit_id END,
        p.exchange_digest,0,?,${DB_NOW}+43200000
      FROM candidate_guest_pending_exchanges p
      WHERE p.kind=? AND p.visit_id=? AND p.claim_id=?
      ON CONFLICT(business_id,kind,visit_id) DO UPDATE SET
        exchange_digest=excluded.exchange_digest,
        exchange_expires=0,
        session_digest=excluded.session_digest,
        session_expires=excluded.session_expires`,
    sessionDigest, kind, visit, claimId),
    query(`UPDATE guest_recovery_events SET status='consumed'
      WHERE (business_id,kind,visit_id) IN (
        SELECT business_id,kind,visit_id FROM candidate_guest_pending_exchanges WHERE kind=? AND visit_id=? AND claim_id=? AND issued_reason='staff-recovery'
      ) AND status='issued'`, kind, visit, claimId),
    query(`DELETE FROM candidate_guest_pending_exchanges WHERE kind=? AND visit_id=? AND claim_id=?`,
      kind, visit, claimId),
  ])
  if (results[0]?.meta.changes !== 1 || results[1]?.meta.changes !== 1) throw unavailable()
  return token
}

export async function revokeCandidateGuest(store: Store, kind: GuestVisit, visit: string, token: string | undefined) {
  if (!validSecret(token)) return
  const tokenDigest = await digest(token)
  await store.batch([
    query(`UPDATE candidate_guest_access SET session_digest=NULL,session_expires=NULL
      WHERE kind=? AND visit_id=? AND session_digest=?`, kind, visit, tokenDigest),
    query(`DELETE FROM candidate_guest_pending_exchanges WHERE kind=? AND visit_id=? AND EXISTS(
      SELECT 1 FROM candidate_guest_access g WHERE g.business_id=candidate_guest_pending_exchanges.business_id
        AND g.kind=candidate_guest_pending_exchanges.kind AND g.visit_id=candidate_guest_pending_exchanges.visit_id
        AND g.session_digest IS NULL)`, kind, visit),
  ])
}

async function sessionScope(kind: GuestVisit, visit: string, token: string | undefined) {
  if (!validSecret(token)) throw unavailable()
  const alias = kind === 'appointment' ? 'a' : 'e'
  return query(`${alias}.id=? AND NOT EXISTS(SELECT 1 FROM restore_quarantine) AND EXISTS(
    SELECT 1 FROM candidate_guest_access g JOIN businesses t ON t.id=g.business_id AND t.status='active'
    JOIN operation_branches b ON b.business_id=g.business_id AND b.id=${alias}.branch_id AND b.active=1
    WHERE g.business_id=${alias}.business_id AND g.visit_id=${alias}.id AND g.kind=?
      AND g.session_digest=? AND g.session_expires>${DB_NOW})`, visit, kind, await digest(token))
}

export async function candidateGuestPass(store: Store, kind: GuestVisit, visit: string, token: string | undefined) {
  const scope = await sessionScope(kind, visit, token)
  if (kind === 'appointment') return bookingDetails(store, scope)
  return queuePass(store, visit, undefined, and(scope, query(`e.joined_at>${DB_NOW}-604800000`)))
}

export async function candidateLinkedQueue(store: Store, visit: string, entry: string, token: string | undefined) {
  const appointment = await sessionScope('appointment', visit, token)
  return queuePass(store, entry, undefined, query(`e.id=? AND e.joined_at>${DB_NOW}-604800000 AND EXISTS(
    SELECT 1 FROM appointments a WHERE a.business_id=e.business_id AND a.id=e.appointment_id
      AND a.branch_id=e.branch_id AND ${appointment.text})`, entry, ...appointment.values))
}

export async function candidateSocketTarget(
  store: Store,
  kind: GuestVisit,
  visit: string,
  token: string | undefined,
  linkedEntry?: string,
) {
  const scope = await sessionScope(kind, visit, token)
  if (kind === 'queue') {
    const row = await store.first<{ businessId: string; laneId: string; entryId: string }>(query(
      `SELECT e.business_id AS businessId,e.lane_id AS laneId,e.id AS entryId FROM queue_entries e
       WHERE e.joined_at>${DB_NOW}-604800000 AND ${scope.text}`, ...scope.values))
    return row ?? undefined
  }
  if (!linkedEntry) return undefined
  const row = await store.first<{ businessId: string; laneId: string; entryId: string }>(query(
    `SELECT e.business_id AS businessId,e.lane_id AS laneId,e.id AS entryId FROM queue_entries e
     WHERE e.id=? AND e.joined_at>${DB_NOW}-604800000 AND EXISTS(
       SELECT 1 FROM appointments a WHERE a.business_id=e.business_id AND a.id=e.appointment_id
         AND a.branch_id=e.branch_id AND ${scope.text})`, linkedEntry, ...scope.values))
  return row ?? undefined
}

export async function changeCandidateAppointment(store: Store, visit: string, token: string | undefined, data: Record<string, unknown>) {
  const scope = await sessionScope('appointment', visit, token)
  return data.operation === 'reschedule' ? rescheduleBooking(store, scope, data) : changeBooking(store, scope, data.operation)
}

export async function issueStaffGuestRecovery(
  store: Store,
  session: Session,
  business: string,
  input: Record<string, unknown>,
) {
  requireFresh(session)
  const kind = input.kind
  if (kind !== 'appointment' && kind !== 'queue') throw new Rejected(400, 'invalid_operation_details')
  const visitId = id(input.visitId)
  const method = input.verificationMethod
  if (typeof method !== 'string' || !(recoveryVerificationMethods as readonly string[]).includes(method)) {
    throw new Rejected(400, 'invalid_recovery_verification')
  }
  const note = text(input.verificationNote, 200, true)
  if (note.length < 5) throw new Rejected(400, 'invalid_recovery_verification')
  const table = kind === 'appointment' ? 'appointments' : 'queue_entries'
  const branchExpr = query(`(SELECT v.branch_id FROM ${table} v WHERE v.business_id=? AND v.id=?)`, business, visitId)
  const guard = and(
    operationalGuard(session, business, 'guest.recover', { branch: branchExpr }, true),
    query(`NOT EXISTS(SELECT 1 FROM restore_quarantine)`),
    query(`EXISTS(SELECT 1 FROM ${table} v WHERE v.business_id=? AND v.id=? AND lower(trim(v.customer_name))<>lower(?))`,
      business, visitId, note),
  )
  const exchange = randomSecret()
  const exchangeDigest = await digest(exchange)
  const recoveryId = crypto.randomUUID()
  const written = await guardedWrite(store, { type: 'guest.recovery.issued', actor: session.userId, business }, guard, approved => [
    query(`UPDATE candidate_guest_access SET session_digest=NULL,session_expires=NULL
      WHERE business_id=? AND kind=? AND visit_id=? AND ${approved.text}`, business, kind, visitId, ...approved.values),
    query(`INSERT INTO candidate_guest_pending_exchanges(
        business_id,kind,visit_id,exchange_digest,exchange_expires,issued_reason,actor_id,claim_id,claimed_at,created_at
      )
      SELECT ?,?,?,?,${DB_NOW}+300000,'staff-recovery',?,NULL,NULL,${DB_NOW}
      WHERE ${approved.text}
      ON CONFLICT(business_id,kind,visit_id) DO UPDATE SET exchange_digest=excluded.exchange_digest,
        exchange_expires=excluded.exchange_expires,issued_reason='staff-recovery',actor_id=excluded.actor_id,
        claim_id=NULL,claimed_at=NULL,created_at=excluded.created_at`,
    business, kind, visitId, exchangeDigest, session.userId, ...approved.values),
    query(`UPDATE guest_recovery_events SET status='revoked'
      WHERE business_id=? AND kind=? AND visit_id=? AND status='issued' AND ${approved.text}`,
    business, kind, visitId, ...approved.values),
    query(`INSERT INTO guest_recovery_events(
        business_id,id,kind,visit_id,actor_id,verification_method,verification_note,status,expires_at,created_at
      )
      SELECT ?,?,?,?,?,?,?,'issued',${DB_NOW}+300000,${DB_NOW} WHERE ${approved.text}`,
    business, recoveryId, kind, visitId, session.userId, method, note, ...approved.values),
  ])
  if (!written) throw conflict()
  return { recoveryId, exchange, expiresInSeconds: 300, verificationMethod: method }
}

export async function revokeStaffGuestRecovery(
  store: Store,
  session: Session,
  business: string,
  input: Record<string, unknown>,
) {
  requireFresh(session)
  const kind = input.kind
  if (kind !== 'appointment' && kind !== 'queue') throw new Rejected(400, 'invalid_operation_details')
  const visitId = id(input.visitId)
  const table = kind === 'appointment' ? 'appointments' : 'queue_entries'
  const branchExpr = query(`(SELECT v.branch_id FROM ${table} v WHERE v.business_id=? AND v.id=?)`, business, visitId)
  const guard = operationalGuard(session, business, 'guest.recover', { branch: branchExpr }, true)
  const written = await guardedWrite(store, { type: 'guest.recovery.revoked', actor: session.userId, business }, guard, approved => [
    query(`UPDATE candidate_guest_access SET session_digest=NULL,session_expires=NULL
      WHERE business_id=? AND kind=? AND visit_id=? AND ${approved.text}`, business, kind, visitId, ...approved.values),
    query(`DELETE FROM candidate_guest_pending_exchanges
      WHERE business_id=? AND kind=? AND visit_id=? AND ${approved.text}`, business, kind, visitId, ...approved.values),
    query(`UPDATE guest_recovery_events SET status='revoked'
      WHERE business_id=? AND kind=? AND visit_id=? AND status='issued' AND ${approved.text}`,
    business, kind, visitId, ...approved.values),
  ])
  if (!written) throw unavailable()
  return { revoked: true }
}

export async function listGuestRecoveryEvents(store: Store, session: Session, business: string) {
  const guard = operationalGuard(session, business, 'guest.recover', { branch: query(`coalesce(
    (SELECT a.branch_id FROM appointments a WHERE a.business_id=r.business_id AND r.kind='appointment' AND a.id=r.visit_id),
    (SELECT e.branch_id FROM queue_entries e WHERE e.business_id=r.business_id AND r.kind='queue' AND e.id=r.visit_id))`) })
  if (!await store.first(query(`SELECT 1 FROM memberships WHERE business_id=? AND user_id=? AND status='active'`, business, session.userId))) {
    throw unavailable()
  }
  return {
    events: await store.list(query(
      `SELECT r.id,r.kind,r.visit_id AS visitId,r.verification_method AS verificationMethod,
        r.verification_note AS verificationNote,
        CASE WHEN r.status='issued' AND r.expires_at<=${DB_NOW} THEN 'expired' ELSE r.status END AS status,
        r.expires_at AS expiresAt,r.created_at AS createdAt
       FROM guest_recovery_events r WHERE r.business_id=? AND ${guard.text}
       ORDER BY r.created_at DESC LIMIT 30`, business, ...guard.values)),
  }
}

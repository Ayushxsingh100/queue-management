import { bookingDetails, changeBooking, guestScope, rescheduleBooking } from './booking'
import { operationalGuard } from './operational-permissions'
import { id, text } from './operations-input'
import { checkIn, guestAccess, queuePass, type QueueNotifier } from './queue'
import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { digest, randomSecret, Rejected, validSecret } from '../identity/protocol'
import { query, type Query, type Store } from '../persistence/d1/store'

export type GuestVisit = 'appointment' | 'queue'
export const recoveryVerificationMethods = ['in-person-id', 'branch-reference-check', 'verified-callback-log'] as const
export type RecoveryVerificationMethod = typeof recoveryVerificationMethods[number]
export type RecoveryMode = 'lost-device' | 'compromised-link'

const unavailable = () => new Rejected(404, 'guest_access_unavailable')
const conflict = () => new Rejected(409, 'guest_access_changed')

function linkedCredentialFilter(alias: 'a' | 'e') {
  return alias === 'a'
    ? `(gs.kind='appointment' AND gs.visit_id=a.id) OR EXISTS(SELECT 1 FROM queue_entries qe WHERE qe.business_id=a.business_id AND qe.appointment_id=a.id AND gs.kind='queue' AND gs.visit_id=qe.id)`
    : `(gs.kind='queue' AND gs.visit_id=e.id) OR (e.appointment_id IS NOT NULL AND gs.kind='appointment' AND gs.visit_id=e.appointment_id)`
}

async function activeLanesForVisit(store: Store, business: string, kind: GuestVisit, visitId: string): Promise<string[]> {
  const rows = kind === 'appointment'
    ? await store.list<{ laneId: string }>(query(
        `SELECT DISTINCT lane_id AS laneId FROM queue_entries WHERE business_id=? AND appointment_id=? AND status IN ('waiting','called','serving','skipped') LIMIT 8`,
        business, visitId))
    : await store.list<{ laneId: string }>(query(
        `SELECT DISTINCT lane_id AS laneId FROM queue_entries WHERE business_id=? AND id=? AND status IN ('waiting','called','serving','skipped') LIMIT 4`,
        business, visitId))
  return rows.map(r => r.laneId)
}

/**
 * Guest credential lifecycle policy (PUB-01 & PP-R02):
 * 1. Normal device switching: issuing an exchange creates a 5-minute pending exchange at current generation without
 *    invalidating an existing active device cookie; consumption atomically moves active session to the new device.
 * 2. Session logout: revokes only the active device session cookie and any pending normal exchange; leaves original
 *    visit proof intact so the customer can reopen on the same device.
 * 3. Lost-device recovery: staff-verified 5-minute recovery exchange revokes any active lost-device session cookie and
 *    advances credential generation while preserving uncompromised original proof continuity if still held.
 * 4. Compromised-link recovery (security recovery): revokes active device sessions, increments credential generation,
 *    permanently blocks the original proof (`legacy_proof_revoked=1`) across exchange, legacy HTTP and WebSockets,
 *    and issues a 5-minute recovery exchange to move to a clean cookie session.
 * 5. Full visit revocation: blocks both legacy proofs and candidate sessions/exchanges (`fully_revoked=1`) until restored.
 * 6. Restoration: staff-verified restoration clears `fully_revoked`, increments generation and issues a fresh 5-minute
 *    recovery exchange without re-enabling compromised static URL proofs.
 */
export async function issueCandidateExchange(
  store: Store,
  kind: GuestVisit,
  visit: string,
  legacy: string | undefined,
  sessionToken?: string,
) {
  const table = kind === 'appointment' ? 'appointments a' : 'queue_entries e'
  const row = kind === 'appointment' ? 'a' : 'e'
  let access: Query
  if (validSecret(legacy)) {
    access = kind === 'appointment' ? await guestScope(visit, legacy) : await guestAccess(visit, legacy)
  } else if (validSecret(sessionToken)) {
    access = await sessionScope(kind, visit, sessionToken)
  } else {
    throw unavailable()
  }
  const exchange = randomSecret()
  const linkedNotRevoked = `NOT EXISTS(SELECT 1 FROM guest_credential_states gs
    WHERE gs.business_id=${row}.business_id AND gs.fully_revoked=1 AND (${linkedCredentialFilter(row)}))`
  const genExpr = `coalesce((SELECT gs.generation FROM guest_credential_states gs WHERE gs.business_id=${row}.business_id AND gs.kind=? AND gs.visit_id=${row}.id),1)`
  const result = await store.batch([query(`INSERT INTO candidate_guest_pending_exchanges(
      business_id,kind,visit_id,exchange_digest,exchange_expires,issued_reason,actor_id,claim_id,claimed_at,created_at,credential_generation
    )
    SELECT ${row}.business_id,?,${row}.id,?,${DB_NOW}+300000,'exchange',NULL,NULL,NULL,${DB_NOW},${genExpr}
    FROM ${table} WHERE ${access.text} AND NOT EXISTS(SELECT 1 FROM restore_quarantine) AND ${linkedNotRevoked}
      AND EXISTS(SELECT 1 FROM operation_branches b WHERE b.business_id=${row}.business_id AND b.id=${row}.branch_id AND b.active=1)
    ON CONFLICT(business_id,kind,visit_id) DO UPDATE SET exchange_digest=excluded.exchange_digest,
      exchange_expires=excluded.exchange_expires,issued_reason='exchange',actor_id=NULL,claim_id=NULL,claimed_at=NULL,
      created_at=excluded.created_at,credential_generation=excluded.credential_generation`,
  kind, await digest(exchange), kind, ...access.values)])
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
    WHERE t.id=p.business_id AND t.status='active' AND b.id=coalesce(a.branch_id,e.branch_id)
      AND NOT EXISTS(SELECT 1 FROM guest_credential_states gs WHERE gs.business_id=p.business_id
        AND ((gs.kind=p.kind AND gs.visit_id=p.visit_id)
          OR (p.kind='appointment' AND gs.kind='queue' AND EXISTS(SELECT 1 FROM queue_entries qe WHERE qe.business_id=p.business_id AND qe.appointment_id=p.visit_id AND qe.id=gs.visit_id))
          OR (p.kind='queue' AND e.appointment_id IS NOT NULL AND gs.kind='appointment' AND gs.visit_id=e.appointment_id))
        AND (gs.fully_revoked=1 OR (gs.kind=p.kind AND gs.visit_id=p.visit_id AND gs.generation>p.credential_generation))))`
  const results = await store.batch([
    query(`UPDATE candidate_guest_pending_exchanges AS p SET claim_id=?,claimed_at=${DB_NOW}
      WHERE p.kind=? AND p.visit_id=? AND p.exchange_digest=? AND p.exchange_expires>${DB_NOW} AND p.claim_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM restore_quarantine) AND ${validTenant}`,
    claimId, kind, visit, exchangeDigest, kind, kind),
    query(`INSERT INTO candidate_guest_access(
        business_id,kind,visit_id,appointment_id,entry_id,exchange_digest,exchange_expires,session_digest,session_expires,credential_generation
      )
      SELECT p.business_id,p.kind,p.visit_id,
        CASE WHEN p.kind='appointment' THEN p.visit_id END,
        CASE WHEN p.kind='queue' THEN p.visit_id END,
        p.exchange_digest,0,?,${DB_NOW}+43200000,p.credential_generation
      FROM candidate_guest_pending_exchanges p
      WHERE p.kind=? AND p.visit_id=? AND p.claim_id=?
      ON CONFLICT(business_id,kind,visit_id) DO UPDATE SET
        exchange_digest=excluded.exchange_digest,
        exchange_expires=0,
        session_digest=excluded.session_digest,
        session_expires=excluded.session_expires,
        credential_generation=excluded.credential_generation`,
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
    query(`DELETE FROM candidate_guest_pending_exchanges WHERE kind=? AND visit_id=? AND issued_reason='exchange' AND EXISTS(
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
      AND g.session_digest=? AND g.session_expires>${DB_NOW}
      AND NOT EXISTS(SELECT 1 FROM guest_credential_states gs WHERE gs.business_id=${alias}.business_id
        AND (gs.fully_revoked=1 OR (gs.kind=g.kind AND gs.visit_id=g.visit_id AND gs.generation>g.credential_generation))
        AND (${linkedCredentialFilter(alias)})))`, visit, kind, await digest(token))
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

export async function changeCandidateAppointment(
  store: Store,
  visit: string,
  token: string | undefined,
  data: Record<string, unknown>,
  idempotencyKey = '',
  notify?: QueueNotifier,
) {
  const scope = await sessionScope('appointment', visit, token)
  if (data.operation === 'check-in') {
    return checkIn(store, { appointmentId: visit }, idempotencyKey, undefined, undefined, notify, scope)
  }
  return data.operation === 'reschedule' ? rescheduleBooking(store, scope, data) : changeBooking(store, scope, data.operation)
}

export async function issueStaffGuestRecovery(
  store: Store,
  session: Session,
  business: string,
  input: Record<string, unknown>,
  notify?: QueueNotifier,
) {
  requireFresh(session)
  const kind = input.kind
  if (kind !== 'appointment' && kind !== 'queue') throw new Rejected(400, 'invalid_operation_details')
  const visitId = id(input.visitId)
  const method = input.verificationMethod
  if (typeof method !== 'string' || !(recoveryVerificationMethods as readonly string[]).includes(method)) {
    throw new Rejected(400, 'invalid_recovery_verification')
  }
  const modeInput = input.recoveryMode ?? 'lost-device'
  if (modeInput !== 'lost-device' && modeInput !== 'compromised-link') {
    throw new Rejected(400, 'invalid_recovery_mode')
  }
  const recoveryMode: RecoveryMode = modeInput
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
  const curState = await store.first<{ generation: number; legacyRevoked: number }>(query(
    `SELECT generation,legacy_proof_revoked AS legacyRevoked FROM guest_credential_states WHERE business_id=? AND kind=? AND visit_id=?`,
    business, kind, visitId))
  const nextGen = (curState?.generation ?? 1) + 1
  const nextLegacyRevoked = recoveryMode === 'compromised-link' ? 1 : (curState?.legacyRevoked ?? 0)
  const exchange = randomSecret()
  const exchangeDigest = await digest(exchange)
  const recoveryId = crypto.randomUUID()
  const written = await guardedWrite(store, { type: 'guest.recovery.issued', actor: session.userId, business }, guard, approved => [
    query(`INSERT INTO guest_credential_states(
        business_id,kind,visit_id,generation,legacy_proof_revoked,fully_revoked,recovery_mode,updated_by,updated_at
      )
      SELECT ?,?,?,?,?,0,?,?,${DB_NOW} WHERE ${approved.text}
      ON CONFLICT(business_id,kind,visit_id) DO UPDATE SET
        generation=excluded.generation,
        legacy_proof_revoked=max(guest_credential_states.legacy_proof_revoked, excluded.legacy_proof_revoked),
        fully_revoked=0,
        recovery_mode=excluded.recovery_mode,
        updated_by=excluded.updated_by,
        updated_at=excluded.updated_at`,
    business, kind, visitId, nextGen, nextLegacyRevoked, recoveryMode, session.userId, ...approved.values),
    query(`UPDATE candidate_guest_access SET session_digest=NULL,session_expires=NULL,credential_generation=?
      WHERE business_id=? AND kind=? AND visit_id=? AND ${approved.text}`, nextGen, business, kind, visitId, ...approved.values),
    query(`INSERT INTO candidate_guest_pending_exchanges(
        business_id,kind,visit_id,exchange_digest,exchange_expires,issued_reason,actor_id,claim_id,claimed_at,created_at,credential_generation
      )
      SELECT ?,?,?,?,${DB_NOW}+300000,'staff-recovery',?,NULL,NULL,${DB_NOW},?
      WHERE ${approved.text}
      ON CONFLICT(business_id,kind,visit_id) DO UPDATE SET exchange_digest=excluded.exchange_digest,
        exchange_expires=excluded.exchange_expires,issued_reason='staff-recovery',actor_id=excluded.actor_id,
        claim_id=NULL,claimed_at=NULL,created_at=excluded.created_at,credential_generation=excluded.credential_generation`,
    business, kind, visitId, exchangeDigest, session.userId, nextGen, ...approved.values),
    query(`UPDATE guest_recovery_events SET status='revoked'
      WHERE business_id=? AND kind=? AND visit_id=? AND status='issued' AND ${approved.text}`,
    business, kind, visitId, ...approved.values),
    query(`INSERT INTO guest_recovery_events(
        business_id,id,kind,visit_id,actor_id,verification_method,recovery_mode,verification_note,status,expires_at,created_at
      )
      SELECT ?,?,?,?,?,?,?,?,'issued',${DB_NOW}+300000,${DB_NOW} WHERE ${approved.text}`,
    business, recoveryId, kind, visitId, session.userId, method, recoveryMode, note, ...approved.values),
  ])
  if (!written) throw conflict()
  const lanes = await activeLanesForVisit(store, business, kind, visitId)
  if (lanes.length) notify?.(business, lanes)
  return {
    recoveryId,
    exchange,
    expiresInSeconds: 300,
    verificationMethod: method,
    recoveryMode,
    legacyProofRevoked: Boolean(nextLegacyRevoked),
    generation: nextGen,
  }
}

export async function revokeStaffGuestRecovery(
  store: Store,
  session: Session,
  business: string,
  input: Record<string, unknown>,
  notify?: QueueNotifier,
) {
  requireFresh(session)
  const kind = input.kind
  if (kind !== 'appointment' && kind !== 'queue') throw new Rejected(400, 'invalid_operation_details')
  const visitId = id(input.visitId)
  const table = kind === 'appointment' ? 'appointments' : 'queue_entries'
  const branchExpr = query(`(SELECT v.branch_id FROM ${table} v WHERE v.business_id=? AND v.id=?)`, business, visitId)
  const guard = and(
    operationalGuard(session, business, 'guest.recover', { branch: branchExpr }, true),
    query(`EXISTS(SELECT 1 FROM ${table} v WHERE v.business_id=? AND v.id=?)`, business, visitId),
  )
  const curState = await store.first<{ generation: number }>(query(
    `SELECT generation FROM guest_credential_states WHERE business_id=? AND kind=? AND visit_id=?`,
    business, kind, visitId))
  const nextGen = (curState?.generation ?? 1) + 1
  const written = await guardedWrite(store, { type: 'guest.recovery.revoked', actor: session.userId, business }, guard, approved => [
    query(`INSERT INTO guest_credential_states(
        business_id,kind,visit_id,generation,legacy_proof_revoked,fully_revoked,recovery_mode,updated_by,updated_at
      )
      SELECT ?,?,?,?,1,1,'full-revocation',?,${DB_NOW} WHERE ${approved.text}
      ON CONFLICT(business_id,kind,visit_id) DO UPDATE SET
        generation=excluded.generation,
        legacy_proof_revoked=1,
        fully_revoked=1,
        recovery_mode='full-revocation',
        updated_by=excluded.updated_by,
        updated_at=excluded.updated_at`,
    business, kind, visitId, nextGen, session.userId, ...approved.values),
    query(`UPDATE candidate_guest_access SET session_digest=NULL,session_expires=NULL,credential_generation=?
      WHERE business_id=? AND kind=? AND visit_id=? AND ${approved.text}`, nextGen, business, kind, visitId, ...approved.values),
    query(`DELETE FROM candidate_guest_pending_exchanges
      WHERE business_id=? AND kind=? AND visit_id=? AND ${approved.text}`, business, kind, visitId, ...approved.values),
    query(`UPDATE guest_recovery_events SET status='revoked'
      WHERE business_id=? AND kind=? AND visit_id=? AND status='issued' AND ${approved.text}`,
    business, kind, visitId, ...approved.values),
  ])
  if (!written) throw unavailable()
  const lanes = await activeLanesForVisit(store, business, kind, visitId)
  if (lanes.length) notify?.(business, lanes)
  return { revoked: true, fullyRevoked: true, legacyProofRevoked: true, generation: nextGen }
}

export async function restoreStaffGuestAccess(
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
    query(`EXISTS(SELECT 1 FROM guest_credential_states gs WHERE gs.business_id=? AND gs.kind=? AND gs.visit_id=?)`,
      business, kind, visitId),
  )
  const curState = await store.first<{ generation: number; legacyRevoked: number }>(query(
    `SELECT generation,legacy_proof_revoked AS legacyRevoked FROM guest_credential_states WHERE business_id=? AND kind=? AND visit_id=?`,
    business, kind, visitId))
  if (!curState) throw conflict()
  const nextGen = curState.generation + 1
  const exchange = randomSecret()
  const exchangeDigest = await digest(exchange)
  const recoveryId = crypto.randomUUID()
  const written = await guardedWrite(store, { type: 'guest.recovery.restored', actor: session.userId, business }, guard, approved => [
    query(`UPDATE guest_credential_states
      SET generation=?,fully_revoked=0,recovery_mode='restored',updated_by=?,updated_at=${DB_NOW}
      WHERE business_id=? AND kind=? AND visit_id=? AND ${approved.text}`,
    nextGen, session.userId, business, kind, visitId, ...approved.values),
    query(`UPDATE candidate_guest_access SET session_digest=NULL,session_expires=NULL,credential_generation=?
      WHERE business_id=? AND kind=? AND visit_id=? AND ${approved.text}`, nextGen, business, kind, visitId, ...approved.values),
    query(`INSERT INTO candidate_guest_pending_exchanges(
        business_id,kind,visit_id,exchange_digest,exchange_expires,issued_reason,actor_id,claim_id,claimed_at,created_at,credential_generation
      )
      SELECT ?,?,?,?,${DB_NOW}+300000,'staff-recovery',?,NULL,NULL,${DB_NOW},?
      WHERE ${approved.text}
      ON CONFLICT(business_id,kind,visit_id) DO UPDATE SET exchange_digest=excluded.exchange_digest,
        exchange_expires=excluded.exchange_expires,issued_reason='staff-recovery',actor_id=excluded.actor_id,
        claim_id=NULL,claimed_at=NULL,created_at=excluded.created_at,credential_generation=excluded.credential_generation`,
    business, kind, visitId, exchangeDigest, session.userId, nextGen, ...approved.values),
    query(`UPDATE guest_recovery_events SET status='revoked'
      WHERE business_id=? AND kind=? AND visit_id=? AND status='issued' AND ${approved.text}`,
    business, kind, visitId, ...approved.values),
    query(`INSERT INTO guest_recovery_events(
        business_id,id,kind,visit_id,actor_id,verification_method,recovery_mode,verification_note,status,expires_at,created_at
      )
      SELECT ?,?,?,?,?,?,'restored',?,'issued',${DB_NOW}+300000,${DB_NOW} WHERE ${approved.text}`,
    business, recoveryId, kind, visitId, session.userId, method, note, ...approved.values),
  ])
  if (!written) throw conflict()
  return {
    recoveryId,
    exchange,
    expiresInSeconds: 300,
    verificationMethod: method,
    recoveryMode: 'restored',
    legacyProofRevoked: Boolean(curState.legacyRevoked),
    fullyRevoked: false,
    generation: nextGen,
  }
}

export async function listGuestRecoveryEvents(store: Store, session: Session, business: string) {
  const guard = operationalGuard(session, business, 'guest.recover', { branch: query(`coalesce(
    (SELECT a.branch_id FROM appointments a WHERE a.business_id=r.business_id AND r.kind='appointment' AND a.id=r.visit_id),
    (SELECT e.branch_id FROM queue_entries e WHERE e.business_id=r.business_id AND r.kind='queue' AND e.id=r.visit_id))`) })
  if (!await store.first(query(`SELECT 1 FROM memberships WHERE business_id=? AND user_id=? AND status='active'`, business, session.userId))) {
    throw unavailable()
  }
  const [events, states] = await Promise.all([
    store.list(query(
      `SELECT r.id,r.kind,r.visit_id AS visitId,r.verification_method AS verificationMethod,
        r.recovery_mode AS recoveryMode,r.verification_note AS verificationNote,
        CASE WHEN r.status='issued' AND r.expires_at<=${DB_NOW} THEN 'expired' ELSE r.status END AS status,
        r.expires_at AS expiresAt,r.created_at AS createdAt
       FROM guest_recovery_events r WHERE r.business_id=? AND ${guard.text}
       ORDER BY r.created_at DESC LIMIT 30`, business, ...guard.values)),
    store.list<{
      kind: string; visitId: string; generation: number; legacyProofRevoked: number;
      fullyRevoked: number; recoveryMode: string; updatedAt: number
    }>(query(
      `SELECT r.kind,r.visit_id AS visitId,r.generation,r.legacy_proof_revoked AS legacyProofRevoked,
        r.fully_revoked AS fullyRevoked,r.recovery_mode AS recoveryMode,r.updated_at AS updatedAt
       FROM guest_credential_states r WHERE r.business_id=? AND ${guard.text}
       ORDER BY r.updated_at DESC LIMIT 30`, business, ...guard.values)),
  ])
  return {
    events,
    states: states.map(s => ({
      ...s,
      legacyProofRevoked: Boolean(s.legacyProofRevoked),
      fullyRevoked: Boolean(s.fullyRevoked),
    })),
  }
}

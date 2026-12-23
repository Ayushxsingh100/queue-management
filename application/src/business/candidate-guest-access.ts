import { bookingDetails, changeBooking, guestScope, rescheduleBooking } from './booking'
import { respondToAttendance } from './appointment-workflows'
import { isConstraint } from '../identity/passkeys'
import { changeCommunicationPreference, guestCommunications } from './communications'
import { operationalGuard } from './operational-permissions'
import { id, integer, text } from './operations-input'
import { checkIn, guestAccess, queuePass, type QueueNotifier } from './queue'
import { directAppointmentProof, independentQueueProof, type VerifiedAppointmentProof } from './guest-provenance'
import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { digest, randomSecret, Rejected, validSecret } from '../identity/protocol'
import { query, type Query, type Store } from '../persistence/d1/store'

export type GuestVisit = 'appointment' | 'queue'
export const recoveryVerificationMethods = ['in-person-id', 'branch-reference-check', 'verified-callback-log'] as const
export type RecoveryVerificationMethod = typeof recoveryVerificationMethods[number]
export type RecoveryMode = 'lost-device' | 'compromised-link'

const unavailable = () => new Rejected(404, 'guest_access_unavailable')
const conflict = () => new Rejected(409, 'guest_access_changed')

type VisitTarget = Readonly<{ kind: GuestVisit; visitId: string }>
type FamilyRow = Readonly<{
  generation: number
  securityGeneration: number
  legacyRevoked: number
  fullyRevoked: number
}>
type VisitFamily = Readonly<{
  familyKind: GuestVisit
  familyVisitId: string
  targets: readonly VisitTarget[]
  state?: FamilyRow
}>

function linkedCredentialFilter(alias: 'a' | 'e') {
  return alias === 'a'
    ? `(gs.kind='appointment' AND gs.visit_id=a.id) OR EXISTS(SELECT 1 FROM queue_entries qe WHERE qe.business_id=a.business_id AND qe.appointment_id=a.id AND gs.kind='queue' AND gs.visit_id=qe.id)`
    : `(gs.kind='queue' AND gs.visit_id=e.id) OR (e.appointment_id IS NOT NULL AND gs.kind='appointment' AND gs.visit_id=e.appointment_id)`
}

function familyJoinSql(alias: 'a' | 'e') {
  return alias === 'a'
    ? `gf.business_id=a.business_id AND gf.family_kind='appointment' AND gf.family_visit_id=a.id`
    : `gf.business_id=e.business_id AND gf.family_kind=CASE WHEN e.appointment_id IS NOT NULL THEN 'appointment' ELSE 'queue' END AND gf.family_visit_id=coalesce(e.appointment_id,e.id)`
}

async function loadVisitFamily(store: Store, business: string, kind: GuestVisit, visitId: string): Promise<VisitFamily | undefined> {
  let familyKind: GuestVisit
  let familyVisitId: string
  let targets: VisitTarget[]
  if (kind === 'appointment') {
    const exists = await store.first<{ id: string }>(query(
      `SELECT id FROM appointments WHERE business_id=? AND id=?`, business, visitId))
    if (!exists) return undefined
    familyKind = 'appointment'
    familyVisitId = visitId
    const linked = await store.list<{ id: string }>(query(
      `SELECT id FROM queue_entries WHERE business_id=? AND appointment_id=? ORDER BY joined_at ASC LIMIT 32`,
      business, visitId))
    targets = [{ kind: 'appointment', visitId }, ...linked.map(row => ({ kind: 'queue' as const, visitId: row.id }))]
  } else {
    const entry = await store.first<{ appointmentId: string | null }>(query(
      `SELECT appointment_id AS appointmentId FROM queue_entries WHERE business_id=? AND id=?`,
      business, visitId))
    if (!entry) return undefined
    if (entry.appointmentId) {
      familyKind = 'appointment'
      familyVisitId = entry.appointmentId
      const linked = await store.list<{ id: string }>(query(
        `SELECT id FROM queue_entries WHERE business_id=? AND appointment_id=? ORDER BY joined_at ASC LIMIT 32`,
        business, familyVisitId))
      const queueIds = [...new Set([visitId, ...linked.map(row => row.id)])]
      targets = [{ kind: 'appointment', visitId: familyVisitId }, ...queueIds.map(qid => ({ kind: 'queue' as const, visitId: qid }))]
    } else {
      familyKind = 'queue'
      familyVisitId = visitId
      targets = [{ kind: 'queue', visitId }]
    }
  }
  const state = await store.first<FamilyRow>(query(
    `SELECT generation,security_generation AS securityGeneration,legacy_proof_revoked AS legacyRevoked,fully_revoked AS fullyRevoked
     FROM guest_credential_families WHERE business_id=? AND family_kind=? AND family_visit_id=?`,
    business, familyKind, familyVisitId))
  return { familyKind, familyVisitId, targets, state: state ?? undefined }
}

function familyCasGuard(business: string, family: VisitFamily | undefined): Query {
  if (!family) return query('0=1')
  if (!family.state) {
    return query(
      `NOT EXISTS(SELECT 1 FROM guest_credential_families gf WHERE gf.business_id=? AND gf.family_kind=? AND gf.family_visit_id=?)`,
      business, family.familyKind, family.familyVisitId)
  }
  return query(
    `EXISTS(SELECT 1 FROM guest_credential_families gf WHERE gf.business_id=? AND gf.family_kind=? AND gf.family_visit_id=? AND gf.generation=? AND gf.security_generation=? AND gf.fully_revoked=?)`,
    business, family.familyKind, family.familyVisitId, family.state.generation, family.state.securityGeneration, family.state.fullyRevoked)
}

function familySyncStatements(
  approved: Query,
  params: {
    business: string
    actorId: string
    family: VisitFamily
    targetsToSync: readonly VisitTarget[]
    nextGen: number
    nextSecGen: number
    nextLegacyRevoked: number
    nextFullyRevoked: number
    recoveryMode: 'lost-device' | 'compromised-link' | 'full-revocation' | 'restored'
  },
): Query[] {
  const { business, actorId, family, targetsToSync, nextGen, nextSecGen, nextLegacyRevoked, nextFullyRevoked, recoveryMode } = params
  const statements: Query[] = [
    query(`INSERT INTO guest_credential_families(
        business_id,family_kind,family_visit_id,generation,security_generation,
        legacy_proof_revoked,fully_revoked,recovery_mode,updated_by,updated_at
      )
      SELECT ?,?,?,?,?,?,?,?, ?,${DB_NOW} WHERE ${approved.text}
      ON CONFLICT(business_id,family_kind,family_visit_id) DO UPDATE SET
        generation=excluded.generation,
        security_generation=excluded.security_generation,
        legacy_proof_revoked=max(guest_credential_families.legacy_proof_revoked, excluded.legacy_proof_revoked),
        fully_revoked=excluded.fully_revoked,
        recovery_mode=excluded.recovery_mode,
        updated_by=excluded.updated_by,
        updated_at=excluded.updated_at`,
    business, family.familyKind, family.familyVisitId, nextGen, nextSecGen,
    nextLegacyRevoked, nextFullyRevoked, recoveryMode, actorId, ...approved.values),
  ]
  for (const target of targetsToSync) {
    statements.push(
      query(`INSERT INTO guest_credential_states(
          business_id,kind,visit_id,generation,legacy_proof_revoked,fully_revoked,recovery_mode,updated_by,updated_at
        )
        SELECT ?,?,?,?,?,?,?,?,${DB_NOW} WHERE ${approved.text}
        ON CONFLICT(business_id,kind,visit_id) DO UPDATE SET
          generation=max(guest_credential_states.generation+1, excluded.generation),
          legacy_proof_revoked=max(guest_credential_states.legacy_proof_revoked, excluded.legacy_proof_revoked),
          fully_revoked=excluded.fully_revoked,
          recovery_mode=excluded.recovery_mode,
          updated_by=excluded.updated_by,
          updated_at=excluded.updated_at`,
      business, target.kind, target.visitId, nextGen, nextLegacyRevoked, nextFullyRevoked, recoveryMode, actorId, ...approved.values),
      query(`UPDATE candidate_guest_access SET session_digest=NULL,session_expires=NULL,
          credential_generation=coalesce((SELECT gs.generation FROM guest_credential_states gs
            WHERE gs.business_id=candidate_guest_access.business_id AND gs.kind=candidate_guest_access.kind AND gs.visit_id=candidate_guest_access.visit_id),?),
          family_security_generation=?
        WHERE business_id=? AND kind=? AND visit_id=? AND ${approved.text}`,
      nextGen, nextSecGen, business, target.kind, target.visitId, ...approved.values),
      query(`DELETE FROM candidate_guest_pending_exchanges
        WHERE business_id=? AND kind=? AND visit_id=? AND ${approved.text}`,
      business, target.kind, target.visitId, ...approved.values),
      query(`UPDATE guest_recovery_events SET status='revoked'
        WHERE business_id=? AND kind=? AND visit_id=? AND status='issued' AND ${approved.text}`,
      business, target.kind, target.visitId, ...approved.values),
    )
  }
  return statements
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
  const usingLegacy = validSecret(legacy)
  let access: Query
  if (usingLegacy) {
    access = kind === 'appointment' ? await guestScope(visit, legacy) : await guestAccess(visit, legacy)
  } else if (validSecret(sessionToken)) {
    access = await sessionScope(kind, visit, sessionToken)
  } else {
    throw unavailable()
  }
  const exchange = randomSecret()
  const linkedNotRevoked = `NOT EXISTS(SELECT 1 FROM guest_credential_states gs
    WHERE gs.business_id=${row}.business_id AND gs.fully_revoked=1 AND (${linkedCredentialFilter(row)}))`
  const familyNotRevoked = `NOT EXISTS(SELECT 1 FROM guest_credential_families gf
    WHERE ${familyJoinSql(row)} AND (gf.fully_revoked=1${usingLegacy ? ' OR gf.legacy_proof_revoked=1' : ''}))`
  const genExpr = `coalesce((SELECT gs.generation FROM guest_credential_states gs WHERE gs.business_id=${row}.business_id AND gs.kind=? AND gs.visit_id=${row}.id),1)`
  const secGenExpr = `coalesce((SELECT gf.security_generation FROM guest_credential_families gf WHERE ${familyJoinSql(row)}),1)`
  const provenance=usingLegacy ? query('0') : query(`EXISTS(SELECT 1 FROM candidate_guest_access g
    WHERE g.business_id=${row}.business_id AND g.kind=? AND g.visit_id=${row}.id AND g.session_digest=? AND g.beneficiary_verified=1)`,
    kind,await digest(sessionToken!))
  const result = await store.batch([query(`INSERT INTO candidate_guest_pending_exchanges(
      business_id,kind,visit_id,exchange_digest,exchange_expires,issued_reason,actor_id,claim_id,claimed_at,created_at,
      credential_generation,family_security_generation,beneficiary_verified
    )
    SELECT ${row}.business_id,?,${row}.id,?,${DB_NOW}+300000,'exchange',NULL,NULL,NULL,${DB_NOW},${genExpr},${secGenExpr},${provenance.text}
    FROM ${table} WHERE ${access.text} AND NOT EXISTS(SELECT 1 FROM restore_quarantine) AND ${linkedNotRevoked} AND ${familyNotRevoked}
      AND EXISTS(SELECT 1 FROM operation_branches b WHERE b.business_id=${row}.business_id AND b.id=${row}.branch_id AND b.active=1)
    ON CONFLICT(business_id,kind,visit_id) DO UPDATE SET exchange_digest=excluded.exchange_digest,
      exchange_expires=excluded.exchange_expires,issued_reason='exchange',actor_id=NULL,claim_id=NULL,claimed_at=NULL,
      created_at=excluded.created_at,credential_generation=excluded.credential_generation,family_security_generation=excluded.family_security_generation,
      beneficiary_verified=excluded.beneficiary_verified`,
  kind, await digest(exchange), kind, ...provenance.values,...access.values)])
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
      AND (p.beneficiary_verified=1 OR (a.id IS NOT NULL AND ${directAppointmentProof})
        OR (e.id IS NOT NULL AND ${independentQueueProof}))
      AND NOT EXISTS(SELECT 1 FROM guest_credential_states gs WHERE gs.business_id=p.business_id
        AND ((gs.kind=p.kind AND gs.visit_id=p.visit_id)
          OR (p.kind='appointment' AND gs.kind='queue' AND EXISTS(SELECT 1 FROM queue_entries qe WHERE qe.business_id=p.business_id AND qe.appointment_id=p.visit_id AND qe.id=gs.visit_id))
          OR (p.kind='queue' AND e.appointment_id IS NOT NULL AND gs.kind='appointment' AND gs.visit_id=e.appointment_id))
        AND (gs.fully_revoked=1 OR (gs.kind=p.kind AND gs.visit_id=p.visit_id AND gs.generation>p.credential_generation)))
      AND NOT EXISTS(SELECT 1 FROM guest_credential_families gf WHERE gf.business_id=p.business_id
        AND gf.family_kind=CASE WHEN p.kind='appointment' OR (e.id IS NOT NULL AND e.appointment_id IS NOT NULL) THEN 'appointment' ELSE 'queue' END
        AND gf.family_visit_id=CASE WHEN p.kind='queue' AND e.id IS NOT NULL AND e.appointment_id IS NOT NULL THEN e.appointment_id ELSE p.visit_id END
        AND (gf.fully_revoked=1 OR gf.security_generation>p.family_security_generation)))`
  const results = await store.batch([
    query(`UPDATE candidate_guest_pending_exchanges AS p SET claim_id=?,claimed_at=${DB_NOW}
      WHERE p.kind=? AND p.visit_id=? AND p.exchange_digest=? AND p.exchange_expires>${DB_NOW} AND p.claim_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM restore_quarantine) AND ${validTenant}`,
    claimId, kind, visit, exchangeDigest, kind, kind),
    query(`INSERT INTO candidate_guest_access(
        business_id,kind,visit_id,appointment_id,entry_id,exchange_digest,exchange_expires,session_digest,session_expires,
        credential_generation,family_security_generation,beneficiary_verified
      )
      SELECT p.business_id,p.kind,p.visit_id,
        CASE WHEN p.kind='appointment' THEN p.visit_id END,
        CASE WHEN p.kind='queue' THEN p.visit_id END,
        p.exchange_digest,0,?,${DB_NOW}+43200000,p.credential_generation,p.family_security_generation,p.beneficiary_verified
      FROM candidate_guest_pending_exchanges p
      WHERE p.kind=? AND p.visit_id=? AND p.claim_id=?
      ON CONFLICT(business_id,kind,visit_id) DO UPDATE SET
        exchange_digest=excluded.exchange_digest,
        exchange_expires=0,
        session_digest=excluded.session_digest,
        session_expires=excluded.session_expires,
        credential_generation=excluded.credential_generation,
        family_security_generation=excluded.family_security_generation,beneficiary_verified=excluded.beneficiary_verified`,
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

export async function revokeCandidateGuest(
  store: Store,
  kind: GuestVisit,
  visit: string,
  token: string | undefined,
  notify?: QueueNotifier,
) {
  if (!validSecret(token)) return
  const tokenDigest = await digest(token)
  const existing = await store.first<{ businessId: string }>(query(
    `SELECT business_id AS businessId FROM candidate_guest_access WHERE kind=? AND visit_id=? AND session_digest=?`,
    kind, visit, tokenDigest))
  await store.batch([
    query(`UPDATE candidate_guest_access SET session_digest=NULL,session_expires=NULL
      WHERE kind=? AND visit_id=? AND session_digest=?`, kind, visit, tokenDigest),
    query(`DELETE FROM candidate_guest_pending_exchanges WHERE kind=? AND visit_id=? AND issued_reason='exchange' AND EXISTS(
      SELECT 1 FROM candidate_guest_access g WHERE g.business_id=candidate_guest_pending_exchanges.business_id
        AND g.kind=candidate_guest_pending_exchanges.kind AND g.visit_id=candidate_guest_pending_exchanges.visit_id
        AND g.session_digest IS NULL)`, kind, visit),
  ])
  if (existing && notify) {
    const lanes = await activeLanesForVisit(store, existing.businessId, kind, visit)
    if (lanes.length) notify(existing.businessId, lanes, true)
  }
}

async function sessionScope(kind: GuestVisit, visit: string, token: string | undefined) {
  if (!validSecret(token)) throw unavailable()
  const alias = kind === 'appointment' ? 'a' : 'e'
  return query(`${alias}.id=? AND NOT EXISTS(SELECT 1 FROM restore_quarantine) AND EXISTS(
    SELECT 1 FROM candidate_guest_access g JOIN businesses t ON t.id=g.business_id AND t.status='active'
    JOIN operation_branches b ON b.business_id=g.business_id AND b.id=${alias}.branch_id AND b.active=1
    WHERE g.business_id=${alias}.business_id AND g.visit_id=${alias}.id AND g.kind=?
      AND g.session_digest=? AND g.session_expires>${DB_NOW}
      AND (g.beneficiary_verified=1 OR ${kind==='appointment' ? directAppointmentProof : independentQueueProof})
      AND NOT EXISTS(SELECT 1 FROM guest_credential_states gs WHERE gs.business_id=${alias}.business_id
        AND (gs.fully_revoked=1 OR (gs.kind=g.kind AND gs.visit_id=g.visit_id AND gs.generation>g.credential_generation))
        AND (${linkedCredentialFilter(alias)}))
      AND NOT EXISTS(SELECT 1 FROM guest_credential_families gf WHERE ${familyJoinSql(alias)}
        AND (gf.fully_revoked=1 OR gf.security_generation>g.family_security_generation)))`, visit, kind, await digest(token))
}

export async function verifiedAppointmentProof(visit:string,token:string|undefined):Promise<VerifiedAppointmentProof> {
  const scope=await sessionScope('appointment',visit,token)
  return {scope,requesterDigest:await digest(token!)}
}

export async function candidateGuestPass(store: Store, kind: GuestVisit, visit: string, token: string | undefined) {
  const scope = await sessionScope(kind, visit, token)
  if (kind === 'appointment') return bookingDetails(store, scope)
  return queuePass(store, visit, undefined, and(scope, query(`e.joined_at>${DB_NOW}-604800000`)))
}

export async function candidateAppointmentCommunications(store:Store,visit:string,token:string|undefined,preference?:Record<string,unknown>) {
  const scope=await sessionScope('appointment',visit,token)
  return preference ? changeCommunicationPreference(store,'appointment',visit,undefined,preference,scope)
    : guestCommunications(store,'appointment',visit,undefined,scope)
}

async function candidateActionInput(data:Record<string,unknown>) {
  const operation=data.operation
  if(operation!=='cancel' && operation!=='reschedule' && operation!=='attendance') throw new Rejected(400,'invalid_operation_details')
  const revision=integer(data.revision,1,Number.MAX_SAFE_INTEGER)
  const start=operation==='reschedule' ? integer(data.start,0,8_640_000_000_000_000) : null
  const staff=operation==='reschedule' && data.staffId!==undefined ? id(data.staffId) : undefined
  const response=operation==='attendance' ? data.response : undefined
  if(operation==='attendance' && response!=='confirmed' && response!=='declined') throw new Rejected(400,'invalid_attendance_response')
  const fingerprint=await digest(JSON.stringify(response===undefined ? [operation,revision,start,staff??null] : [operation,revision,response]))
  return {operation,revision,response,fingerprint,data:{start,staffId:staff}}
}

export async function issueCandidateAppointmentAction(store:Store,visit:string,token:string|undefined,input:Record<string,unknown>) {
  return issueGuestAppointmentAction(store,await sessionScope('appointment',visit,token),'candidate-appointment:'+token,input)
}

export async function issueGuestAppointmentAction(store:Store,scope:Query,actorKey:string,input:Record<string,unknown>) {
  const {operation,revision,fingerprint}=await candidateActionInput(input)
  const audience=await digest(actorKey)
  const action=randomSecret()
  const proof=await digest(action)
  const result=await store.first(query(`INSERT INTO appointment_action_intents
    (digest,audience,business_id,appointment_id,operation,revision,fingerprint,expires_at)
    SELECT ?,?,a.business_id,a.id,?,a.version,?,${DB_NOW}+300000 FROM appointments a
    WHERE ${scope.text} AND a.version=? AND a.status IN ('pending','confirmed') AND a.starts_at>${DB_NOW}
      AND (?<>'attendance' OR EXISTS(SELECT 1 FROM appointment_attendance r WHERE r.business_id=a.business_id
        AND r.appointment_id=a.id AND r.revision=a.version AND r.response IS NULL AND r.expires_at>${DB_NOW}))
      AND (SELECT count(*) FROM appointment_action_intents i WHERE i.business_id=a.business_id AND i.appointment_id=a.id
        AND i.audience=? AND i.expires_at>${DB_NOW})<5 RETURNING digest`,
  proof,audience,operation,fingerprint,...scope.values,revision,operation,audience))
  if(!result) throw new Rejected(409,'appointment_change_unavailable')
  return {action}
}

export async function executeGuestAppointmentAction(store:Store,scope:Query,actorKey:string,input:Record<string,unknown>) {
  if(!validSecret(input.action)) throw unavailable()
  const {operation,revision,response,fingerprint,data}=await candidateActionInput(input)
  const proof=await digest(input.action)
  const audience=await digest(actorKey)
  const current=`i.business_id=a.business_id AND i.appointment_id=a.id AND i.digest=? AND i.audience=?
    AND i.operation=? AND i.fingerprint=? AND i.revision=? AND i.expires_at>${DB_NOW}`
  const values=[proof,audience,operation,fingerprint,revision] as const
  const replay=async()=>{
    const prior=await store.first<{revision:number}>(query(`SELECT i.result_revision AS revision FROM appointments a
    JOIN appointment_action_intents i ON i.business_id=a.business_id AND i.appointment_id=a.id
    WHERE ${scope.text} AND ${current} AND i.consumed_at IS NOT NULL`,...scope.values,...values))
    if(!prior) return undefined
    return operation==='attendance' ? {attendanceStatus:response} : prior
  }
  const previous=await replay()
  if(previous) return previous
  const gate=query(`a.version=? AND EXISTS(SELECT 1 FROM appointment_action_intents i
    WHERE ${current} AND i.consumed_at IS NULL)`,revision,...values)
  const receipt=query(`UPDATE appointment_action_intents SET consumed_at=${DB_NOW},result_revision=revision+?
    WHERE digest=? AND consumed_at IS NULL AND changes()=1`,Number(operation!=='attendance'),proof)
  try {
    if(operation==='cancel') await changeBooking(store,scope,operation,undefined,{gate,receipt})
    else if(operation==='attendance') {
      if(!await store.first(query('SELECT 1 FROM appointments a WHERE '+scope.text,...scope.values))) throw unavailable()
      await respondToAttendance(store,scope,input,{gate,receipt})
    }
    else await rescheduleBooking(store,scope,data,undefined,{gate,receipt})
  } catch(error) {
    const recovered=await replay()
    if(recovered) return recovered
    if(isConstraint(error,'appointment_')) throw new Rejected(409,'appointment_change_unavailable')
    throw error
  }
  const applied=await replay()
  if(!applied) throw new Rejected(409,'appointment_change_unavailable')
  return applied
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
  if (data.operation==='cancel' || data.operation==='reschedule' || data.operation==='attendance') {
    return executeGuestAppointmentAction(store,scope,'candidate-appointment:'+token,data)
  }
  if (data.operation === 'check-in') {
    return checkIn(store, { appointmentId: visit }, idempotencyKey, undefined, undefined, notify, scope)
  }
  throw new Rejected(400,'invalid_operation_details')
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
  const family = await loadVisitFamily(store, business, kind, visitId)
  const guard = and(
    operationalGuard(session, business, 'guest.recover', { branch: branchExpr }, true),
    query(`NOT EXISTS(SELECT 1 FROM restore_quarantine)`),
    query(`EXISTS(SELECT 1 FROM ${table} v WHERE v.business_id=? AND v.id=? AND lower(trim(v.customer_name))<>lower(?))`,
      business, visitId, note),
    familyCasGuard(business, family),
    query(`coalesce((SELECT gf.fully_revoked FROM guest_credential_families gf WHERE gf.business_id=? AND gf.family_kind=? AND gf.family_visit_id=?),0)=0`,
      business, family?.familyKind ?? kind, family?.familyVisitId ?? visitId),
  )
  const nextGen = (family?.state?.generation ?? 1) + 1
  const nextSecGen = recoveryMode === 'compromised-link'
    ? (family?.state?.securityGeneration ?? 1) + 1
    : (family?.state?.securityGeneration ?? 1)
  const nextLegacyRevoked = recoveryMode === 'compromised-link' ? 1 : (family?.state?.legacyRevoked ?? 0)
  const targetsToSync: readonly VisitTarget[] = !family
    ? [{ kind, visitId }]
    : recoveryMode === 'compromised-link'
      ? family.targets
      : [{ kind, visitId }]
  const exchange = randomSecret()
  const exchangeDigest = await digest(exchange)
  const recoveryId = crypto.randomUUID()
  const written = family && family.state?.fullyRevoked !== 1 && await guardedWrite(
    store,
    { type: 'guest.recovery.issued', actor: session.userId, business },
    guard,
    approved => [
      ...familySyncStatements(approved, {
        business,
        actorId: session.userId,
        family,
        targetsToSync,
        nextGen,
        nextSecGen,
        nextLegacyRevoked,
        nextFullyRevoked: 0,
        recoveryMode,
      }),
      query(`INSERT INTO candidate_guest_pending_exchanges(
          business_id,kind,visit_id,exchange_digest,exchange_expires,issued_reason,actor_id,claim_id,claimed_at,created_at,
          credential_generation,family_security_generation,beneficiary_verified
        )
        SELECT ?,?,?,?,${DB_NOW}+300000,'staff-recovery',?,NULL,NULL,${DB_NOW},
          coalesce((SELECT gs.generation FROM guest_credential_states gs WHERE gs.business_id=? AND gs.kind=? AND gs.visit_id=?),?),
          ?,?
        WHERE ${approved.text}
        ON CONFLICT(business_id,kind,visit_id) DO UPDATE SET exchange_digest=excluded.exchange_digest,
          exchange_expires=excluded.exchange_expires,issued_reason='staff-recovery',actor_id=excluded.actor_id,
          claim_id=NULL,claimed_at=NULL,created_at=excluded.created_at,
          credential_generation=excluded.credential_generation,family_security_generation=excluded.family_security_generation,
          beneficiary_verified=excluded.beneficiary_verified`,
      business, kind, visitId, exchangeDigest, session.userId, business, kind, visitId, nextGen, nextSecGen, Number(method==='in-person-id'),...approved.values),
      query(`INSERT INTO guest_recovery_events(
          business_id,id,kind,visit_id,actor_id,verification_method,recovery_mode,verification_note,status,expires_at,created_at
        )
        SELECT ?,?,?,?,?,?,?,?,'issued',${DB_NOW}+300000,${DB_NOW} WHERE ${approved.text}`,
      business, recoveryId, kind, visitId, session.userId, method, recoveryMode, note, ...approved.values),
    ],
  )
  if (!written) {
    if (!await store.first(query(`SELECT 1 FROM ${table} v WHERE v.business_id=? AND v.id=? AND ${operationalGuard(session, business, 'guest.recover', { branch: branchExpr }, true).text}`,
      business, visitId, ...operationalGuard(session, business, 'guest.recover', { branch: branchExpr }, true).values))) {
      throw unavailable()
    }
    throw conflict()
  }
  const lanes = await activeLanesForVisit(store, business, family.familyKind, family.familyVisitId)
  if (lanes.length) notify?.(business, lanes, true)
  return {
    recoveryId,
    exchange,
    expiresInSeconds: 300,
    verificationMethod: method,
    recoveryMode,
    legacyProofRevoked: Boolean(nextLegacyRevoked),
    generation: nextGen,
    securityGeneration: nextSecGen,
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
  const family = await loadVisitFamily(store, business, kind, visitId)
  const guard = and(
    operationalGuard(session, business, 'guest.recover', { branch: branchExpr }, true),
    query(`EXISTS(SELECT 1 FROM ${table} v WHERE v.business_id=? AND v.id=?)`, business, visitId),
    familyCasGuard(business, family),
  )
  const nextGen = (family?.state?.generation ?? 1) + 1
  const nextSecGen = (family?.state?.securityGeneration ?? 1) + 1
  const written = family && await guardedWrite(
    store,
    { type: 'guest.recovery.revoked', actor: session.userId, business },
    guard,
    approved => familySyncStatements(approved, {
      business,
      actorId: session.userId,
      family,
      targetsToSync: family.targets,
      nextGen,
      nextSecGen,
      nextLegacyRevoked: 1,
      nextFullyRevoked: 1,
      recoveryMode: 'full-revocation',
    }),
  )
  if (!written) {
    if (!family) throw unavailable()
    throw conflict()
  }
  const lanes = await activeLanesForVisit(store, business, family.familyKind, family.familyVisitId)
  if (lanes.length) notify?.(business, lanes, true)
  return { revoked: true, fullyRevoked: true, legacyProofRevoked: true, generation: nextGen, securityGeneration: nextSecGen }
}

export async function restoreStaffGuestAccess(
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
  const note = text(input.verificationNote, 200, true)
  if (note.length < 5) throw new Rejected(400, 'invalid_recovery_verification')
  const table = kind === 'appointment' ? 'appointments' : 'queue_entries'
  const branchExpr = query(`(SELECT v.branch_id FROM ${table} v WHERE v.business_id=? AND v.id=?)`, business, visitId)
  const family = await loadVisitFamily(store, business, kind, visitId)
  const guard = and(
    operationalGuard(session, business, 'guest.recover', { branch: branchExpr }, true),
    query(`NOT EXISTS(SELECT 1 FROM restore_quarantine)`),
    query(`EXISTS(SELECT 1 FROM ${table} v WHERE v.business_id=? AND v.id=? AND lower(trim(v.customer_name))<>lower(?))`,
      business, visitId, note),
    family?.state
      ? query(`EXISTS(SELECT 1 FROM guest_credential_families gf WHERE gf.business_id=? AND gf.family_kind=? AND gf.family_visit_id=? AND gf.generation=? AND gf.security_generation=? AND gf.fully_revoked=1)`,
          business, family.familyKind, family.familyVisitId, family.state.generation, family.state.securityGeneration)
      : query('0=1'),
  )
  const curState = family?.state
  if (!family || !curState || curState.fullyRevoked !== 1) throw conflict()
  const nextGen = curState.generation + 1
  const nextSecGen = curState.securityGeneration + 1
  const exchange = randomSecret()
  const exchangeDigest = await digest(exchange)
  const recoveryId = crypto.randomUUID()
  const written = await guardedWrite(
    store,
    { type: 'guest.recovery.restored', actor: session.userId, business },
    guard,
    approved => [
      ...familySyncStatements(approved, {
        business,
        actorId: session.userId,
        family,
        targetsToSync: family.targets,
        nextGen,
        nextSecGen,
        nextLegacyRevoked: 1,
        nextFullyRevoked: 0,
        recoveryMode: 'restored',
      }),
      query(`INSERT INTO candidate_guest_pending_exchanges(
          business_id,kind,visit_id,exchange_digest,exchange_expires,issued_reason,actor_id,claim_id,claimed_at,created_at,
          credential_generation,family_security_generation,beneficiary_verified
        )
        SELECT ?,?,?,?,${DB_NOW}+300000,'staff-recovery',?,NULL,NULL,${DB_NOW},
          coalesce((SELECT gs.generation FROM guest_credential_states gs WHERE gs.business_id=? AND gs.kind=? AND gs.visit_id=?),?),
          ?,?
        WHERE ${approved.text}
        ON CONFLICT(business_id,kind,visit_id) DO UPDATE SET exchange_digest=excluded.exchange_digest,
          exchange_expires=excluded.exchange_expires,issued_reason='staff-recovery',actor_id=excluded.actor_id,
          claim_id=NULL,claimed_at=NULL,created_at=excluded.created_at,
          credential_generation=excluded.credential_generation,family_security_generation=excluded.family_security_generation,
          beneficiary_verified=excluded.beneficiary_verified`,
      business, kind, visitId, exchangeDigest, session.userId, business, kind, visitId, nextGen, nextSecGen, Number(method==='in-person-id'),...approved.values),
      query(`INSERT INTO guest_recovery_events(
          business_id,id,kind,visit_id,actor_id,verification_method,recovery_mode,verification_note,status,expires_at,created_at
        )
        SELECT ?,?,?,?,?,?,'restored',?,'issued',${DB_NOW}+300000,${DB_NOW} WHERE ${approved.text}`,
      business, recoveryId, kind, visitId, session.userId, method, note, ...approved.values),
    ],
  )
  if (!written) throw conflict()
  const lanes = await activeLanesForVisit(store, business, family.familyKind, family.familyVisitId)
  if (lanes.length) notify?.(business, lanes, true)
  return {
    recoveryId,
    exchange,
    expiresInSeconds: 300,
    verificationMethod: method,
    recoveryMode: 'restored',
    legacyProofRevoked: true,
    fullyRevoked: false,
    generation: nextGen,
    securityGeneration: nextSecGen,
  }
}

export async function listGuestRecoveryEvents(store: Store, session: Session, business: string) {
  const guard = operationalGuard(session, business, 'guest.recover', { branch: query(`coalesce(
    (SELECT a.branch_id FROM appointments a WHERE a.business_id=r.business_id AND r.kind='appointment' AND a.id=r.visit_id),
    (SELECT e.branch_id FROM queue_entries e WHERE e.business_id=r.business_id AND r.kind='queue' AND e.id=r.visit_id))`) })
  if (!await store.first(query(`SELECT 1 FROM memberships WHERE business_id=? AND user_id=? AND status='active'`, business, session.userId))) {
    throw unavailable()
  }
  const [events, states, families] = await Promise.all([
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
    store.list<{
      familyKind: string; familyVisitId: string; generation: number; securityGeneration: number;
      legacyProofRevoked: number; fullyRevoked: number; recoveryMode: string; updatedAt: number
    }>(query(
      `SELECT gf.family_kind AS familyKind,gf.family_visit_id AS familyVisitId,gf.generation,
        gf.security_generation AS securityGeneration,gf.legacy_proof_revoked AS legacyProofRevoked,
        gf.fully_revoked AS fullyRevoked,gf.recovery_mode AS recoveryMode,gf.updated_at AS updatedAt
       FROM guest_credential_families gf
       WHERE gf.business_id=? AND EXISTS(
         SELECT 1 FROM guest_credential_families r WHERE r.business_id=gf.business_id
           AND r.family_kind=gf.family_kind AND r.family_visit_id=gf.family_visit_id
           AND ${guard.text.replaceAll('r.kind', 'r.family_kind').replaceAll('r.visit_id', 'r.family_visit_id')})
       ORDER BY gf.updated_at DESC LIMIT 30`, business, ...guard.values)),
  ])
  return {
    events,
    states: states.map(s => ({
      ...s,
      legacyProofRevoked: Boolean(s.legacyProofRevoked),
      fullyRevoked: Boolean(s.fullyRevoked),
    })),
    families: families.map(f => ({
      ...f,
      legacyProofRevoked: Boolean(f.legacyProofRevoked),
      fullyRevoked: Boolean(f.fullyRevoked),
    })),
  }
}

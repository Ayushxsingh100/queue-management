import { bookingDetails, changeBooking, guestScope, rescheduleBooking } from './booking'
import { guestAccess, queuePass } from './queue'
import { and, DB_NOW } from '../identity/authority'
import { digest, randomSecret, Rejected, validSecret } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'

export type GuestVisit = 'appointment' | 'queue'
const unavailable = () => new Rejected(404, 'guest_access_unavailable')

export async function issueCandidateExchange(store: Store, kind: GuestVisit, visit: string, legacy: string | undefined) {
  const table = kind === 'appointment' ? 'appointments a' : 'queue_entries e'
  const row = kind === 'appointment' ? 'a' : 'e'
  const access = kind === 'appointment' ? await guestScope(visit, legacy) : await guestAccess(visit, legacy)
  const exchange = randomSecret()
  const result = await store.batch([query(`INSERT INTO candidate_guest_access
    SELECT ${row}.business_id,?,${row}.id,${kind === 'appointment' ? 'a.id,NULL' : 'NULL,e.id'},?,${DB_NOW}+300000,NULL,NULL
    FROM ${table} WHERE ${access.text} AND NOT EXISTS(SELECT 1 FROM restore_quarantine)
      AND EXISTS(SELECT 1 FROM operation_branches b WHERE b.business_id=${row}.business_id AND b.id=${row}.branch_id AND b.active=1)
    ON CONFLICT(business_id,kind,visit_id) DO UPDATE SET exchange_digest=excluded.exchange_digest,
    exchange_expires=excluded.exchange_expires,session_digest=NULL,session_expires=NULL`,
  kind, await digest(exchange), ...access.values)])
  if (result[0]?.meta.changes !== 1) throw unavailable()
  return exchange
}

export async function consumeCandidateExchange(store: Store, kind: GuestVisit, visit: string, exchange: unknown) {
  if (!validSecret(exchange)) throw unavailable()
  const token = randomSecret()
  const consumed = await store.first(query(`UPDATE candidate_guest_access AS g SET session_digest=?,session_expires=${DB_NOW}+43200000
    WHERE kind=? AND visit_id=? AND exchange_digest=? AND exchange_expires>${DB_NOW} AND session_expires IS NULL
    AND NOT EXISTS(SELECT 1 FROM restore_quarantine)
    AND EXISTS(SELECT 1 FROM businesses t JOIN operation_branches b ON b.business_id=t.id AND b.active=1
      LEFT JOIN appointments a ON a.business_id=g.business_id AND a.id=g.appointment_id
      LEFT JOIN queue_entries e ON e.business_id=g.business_id AND e.id=g.entry_id AND e.joined_at>${DB_NOW}-604800000
      WHERE t.id=g.business_id AND t.status='active' AND b.id=coalesce(a.branch_id,e.branch_id)) RETURNING visit_id`,
  await digest(token), kind, visit, await digest(exchange)))
  if (!consumed) throw unavailable()
  return token
}

export async function revokeCandidateGuest(store: Store, kind: GuestVisit, visit: string, token: string | undefined) {
  if (!validSecret(token)) return
  await store.batch([query(`UPDATE candidate_guest_access SET session_digest=NULL
    WHERE kind=? AND visit_id=? AND session_digest=?`, kind, visit, await digest(token))])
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

export async function candidateLinkedQueue(store:Store,visit:string,entry:string,token:string|undefined) {
  const appointment = await sessionScope('appointment',visit,token)
  return queuePass(store,entry,undefined,query(`e.id=? AND e.joined_at>${DB_NOW}-604800000 AND EXISTS(
    SELECT 1 FROM appointments a WHERE a.business_id=e.business_id AND a.id=e.appointment_id
      AND a.branch_id=e.branch_id AND ${appointment.text})`,entry,...appointment.values))
}

export async function changeCandidateAppointment(store: Store, visit: string, token: string | undefined, data: Record<string, unknown>) {
  const scope = await sessionScope('appointment', visit, token)
  return data.operation === 'reschedule' ? rescheduleBooking(store, scope, data) : changeBooking(store, scope, data.operation)
}

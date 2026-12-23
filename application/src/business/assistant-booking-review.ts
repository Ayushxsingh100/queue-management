import { and, DB_NOW, requireFresh, sessionGuard, type Session } from '../identity/authority'
import { digest, randomSecret, Rejected, validSecret } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { createBooking, exactSlot } from './booking'
import { id, integer, invalid, items, nullableId, object, text } from './operations-input'
import { operationalGuard } from './operational-permissions'
import { dependentScope } from './scheduling'

const changed=()=>new Rejected(409,'assistant_review_changed')
function booking(data:Record<string,unknown>) {
  const fields=object(data.booking)
  if(!validSecret(fields.guestKey) || fields.allocationMode || fields.groupCapacity || fields.overrideReason) return invalid()
  const dependentGrantId=nullableId(fields.dependentGrantId)
  return {
    branchId:id(fields.branchId),serviceId:id(fields.serviceId),staffId:id(fields.staffId),
    start:integer(fields.start,1,8_640_000_000_000_000),dependentGrantId,
    customerName:dependentGrantId?'':text(fields.customerName,120,true),
    contact:dependentGrantId?'':text(fields.contact,200),notes:text(fields.notes,1000),
    answers:items(fields.answers??[],10,value=>text(value,350)),guestKey:fields.guestKey,
  }
}

function authority(business:string,session:Session,fields:ReturnType<typeof booking>) {
  return and(operationalGuard(session,business,'appointment.create',{branch:query('?',fields.branchId)},true),
    sessionGuard(session,true),query('NOT EXISTS(SELECT 1 FROM restore_quarantine)'),
    fields.dependentGrantId ? dependentScope(business,fields.branchId,session.userId,fields.dependentGrantId) : query('1'))
}

export async function createBookingReview(store:Store,business:string,session:Session,data:Record<string,unknown>) {
  requireFresh(session)
  const fields=booking(data),{branchId,serviceId,staffId,start}=fields
  const {slot,gate}=await exactSlot(store,business,branchId,serviceId,staffId,start,authority(business,session,fields))
  const review=crypto.randomUUID(),confirmation=randomSecret()
  const created=await store.first<{expiresAt:number}>(query(`INSERT INTO assistant_booking_reviews
    SELECT ?,?,?,?,?,
      coalesce((SELECT version FROM business_schedule_revision WHERE business_id=?),0),?,?,?,?,?,${DB_NOW}+300000
    WHERE ${gate.text} AND (SELECT count(*) FROM assistant_booking_reviews WHERE business_id=? AND actor_id=? AND session_id=?
      AND expires_at>${DB_NOW})<8 RETURNING expires_at AS expiresAt`,
    business,branchId,review,session.userId,session.id,business,serviceId,staffId,start,await digest(JSON.stringify(fields)),
    await digest(confirmation),...gate.values,business,session.userId,session.id))
  if(!created) throw changed()
  return {review,confirmation,branchId,serviceId,staffId,start,timeZone:slot.branchZone,expiresAt:created.expiresAt}
}

export async function confirmBookingReview(store:Store,business:string,session:Session,data:Record<string,unknown>) {
  requireFresh(session)
  if(!validSecret(data.confirmation)) return invalid()
  const fields=booking(data),review=id(data.review)
  const current=authority(business,session,fields)
  const key=[business,review,session.userId,session.id,await digest(JSON.stringify(fields)),await digest(data.confirmation)] as const
  const identity=query(`business_id=? AND id=? AND actor_id=? AND session_id=? AND fingerprint=? AND proof_digest=?
    AND expires_at>${DB_NOW}`,...key)
  if(!await store.first(query(`SELECT 1 FROM assistant_booking_reviews WHERE ${identity.text} AND ${current.text}`,
    ...identity.values,...current.values))) throw changed()
  const gate=and(current,query(`EXISTS(SELECT 1 FROM assistant_booking_reviews r WHERE ${identity.text} AND r.schedule_revision=
    coalesce((SELECT version FROM business_schedule_revision WHERE business_id=r.business_id),0))`,...identity.values))
  return createBooking(store,business,fields,review,session,undefined,gate)
}

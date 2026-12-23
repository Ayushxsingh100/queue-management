import { interpretAdministrativeRequest } from '../domain/booking-assistant'
import { and, DB_NOW, requireFresh, sessionGuard, type Session } from '../identity/authority'
import { digest, randomSecret, Rejected, validSecret } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { changeBooking, exactSlot, rescheduleBooking } from './booking'
import { appointmentGuard } from './operational-permissions'
import { id, integer, invalid, text } from './operations-input'

const conflict=()=>new Rejected(409,'assistant_review_changed')
const scope=(session:Session,business:string,visit:string,operation?:'cancel'|'reschedule')=>and(
  query('a.business_id=? AND a.id=? AND NOT EXISTS(SELECT 1 FROM restore_quarantine)',business,visit),
  appointmentGuard(session,business,operation==='cancel'?'appointment.cancel':operation==='reschedule'?'appointment.reschedule':'appointment.read'),
  sessionGuard(session,Boolean(operation)))

export async function interpretVisitRequest(store:Store,business:string,visit:string,session:Session,data:Record<string,unknown>) {
  const authority=scope(session,business,visit)
  const row=await store.first<{zone:string;now:number}>(query(`SELECT b.time_zone AS zone,${DB_NOW} AS now
    FROM appointments a JOIN operation_branches b ON b.business_id=a.business_id AND b.id=a.branch_id AND b.active=1
    WHERE ${authority.text}`,...authority.values))
  if(!row) throw conflict()
  return interpretAdministrativeRequest(text(data.message,500,true),row.zone,row.now)
}

export async function createVisitReview(store:Store,business:string,visit:string,session:Session,data:Record<string,unknown>) {
  requireFresh(session)
  const operation=data.operation
  if(operation!=='cancel' && operation!=='reschedule') return invalid()
  const authority=scope(session,business,visit,operation)
  const revision=integer(data.revision,1,Number.MAX_SAFE_INTEGER)
  const subject=and(authority,query("a.version=? AND a.status IN ('pending','confirmed')",revision))
  const row=await store.first<{branch:string;service:string;staff:string;startsAt:number;zone:string}>(query(
    `SELECT a.branch_id AS branch,a.service_id AS service,a.staff_id AS staff,a.starts_at AS startsAt,b.time_zone AS zone
      FROM appointments a JOIN operation_branches b ON b.business_id=a.business_id AND b.id=a.branch_id WHERE ${subject.text}`,
    ...subject.values))
  if(!row) throw conflict()
  const start=operation==='reschedule' ? integer(data.start,1,8_640_000_000_000_000) : null
  const slot=start===null ? undefined : await exactSlot(store,business,row.branch,row.service,row.staff,start,
    query('EXISTS(SELECT 1 FROM appointments a WHERE '+subject.text+')',...subject.values),visit)
  const gate=and(subject,slot?.gate??query('1'),query(`(SELECT count(*) FROM assistant_visit_reviews
    WHERE business_id=? AND actor_id=? AND session_id=? AND expires_at>${DB_NOW} AND consumed_at IS NULL)<8`,
    business,session.userId,session.id))
  const confirmation=randomSecret(),review=crypto.randomUUID()
  const written=await store.first<{expiresAt:number}>(query(`INSERT INTO assistant_visit_reviews
    SELECT a.business_id,a.id,?,a.branch_id,?,?,a.version,?,?,?,${DB_NOW}+300000,NULL
    FROM appointments a WHERE ${gate.text} RETURNING expires_at AS expiresAt`,
    review,session.userId,session.id,operation,start,await digest(confirmation),...gate.values))
  if(!written) throw conflict()
  return {review,confirmation,operation,revision,start:start??row.startsAt,branch:row.branch,staff:row.staff,service:row.service,
    zone:row.zone,expiresAt:written.expiresAt}
}

export async function confirmVisitReview(store:Store,business:string,visit:string,session:Session,data:Record<string,unknown>) {
  requireFresh(session)
  if(!validSecret(data.confirmation)) return invalid()
  const review=id(data.review),proof=await digest(data.confirmation)
  const identity=[business,visit,review,session.userId,session.id,proof] as const
  const match='business_id=? AND appointment_id=? AND id=? AND actor_id=? AND session_id=? AND proof_digest=?'
  const subject=await store.first<{operation:'cancel'|'reschedule';revision:number;startsAt:number|null;used:number|null}>(query(
    `SELECT operation,revision,selection_start AS startsAt,consumed_at AS used FROM assistant_visit_reviews
      WHERE ${match} AND expires_at>${DB_NOW}`,...identity))
  if(!subject) throw conflict()
  const authority=scope(session,business,visit,subject.operation)
  if(subject.used!==null){
    if(!await store.first(query('SELECT 1 FROM appointments a WHERE '+authority.text,...authority.values))) throw conflict()
    return {committed:true,revision:subject.revision+1}
  }
  const action={
    gate:query(`EXISTS(SELECT 1 FROM assistant_visit_reviews WHERE ${match} AND consumed_at IS NULL
      AND revision=a.version AND branch_id=a.branch_id AND expires_at>${DB_NOW})`,...identity),
    receipt:query(`UPDATE assistant_visit_reviews SET consumed_at=${DB_NOW}
      WHERE ${match} AND consumed_at IS NULL AND changes()=1`,...identity),
  }
  const current=and(authority,query("a.version=? AND a.status IN ('pending','confirmed')",subject.revision))
  if(!await store.first(query('SELECT 1 FROM appointments a WHERE '+current.text,...current.values))) throw conflict()
  if(subject.operation==='cancel') await changeBooking(store,authority,'cancel',session,action)
  else await rescheduleBooking(store,authority,{start:subject.startsAt},session,action)
  if(!await store.first(query(`SELECT 1 FROM assistant_visit_reviews WHERE ${match} AND consumed_at IS NOT NULL`,...identity))) throw conflict()
  return {committed:true,revision:subject.revision+1}
}

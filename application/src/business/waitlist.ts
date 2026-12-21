import { createBooking, waitlistSlotScope } from './booking'
import { operationalGuard } from './operational-permissions'
import { id, integer, text } from './operations-input'
import { and, DB_NOW, guardedWrite, type Session } from '../identity/authority'
import { digest, Rejected, validSecret } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'

const denied=()=>new Rejected(404,'waitlist_unavailable')
const conflict=()=>new Rejected(409,'waitlist_changed')
const published=(business:string)=>query("EXISTS(SELECT 1 FROM businesses b JOIN business_profiles p ON p.business_id=b.id"+
  " WHERE b.id=? AND b.status='active' AND p.published=1)",business)
const withdrawn = `EXISTS(SELECT 1 FROM booking_waitlist_withdrawals x WHERE x.business_id=w.business_id AND x.waitlist_id=w.id)`

export async function enrolWaitlist(store:Store,business:string,data:Record<string,unknown>,key:string) {
  const branch=id(data.branchId),service=id(data.serviceId),name=text(data.customerName,120,true)
  if(!validSecret(data.guestKey) || data.consent!==true || !/^[a-z0-9-]{16,44}$/.test(key))throw denied()
  const secret=await digest(data.guestKey)
  const staff=data.staffId==null ? null : id(data.staffId)
  const day=data.day==null ? null : text(data.day,10,true)
  if(day!==null && (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) ||
    new Date(day).toISOString().slice(0,10)!==day)) throw denied()
  const from=data.preferredFrom==null ? null : integer(data.preferredFrom,0,8_640_000_000_000_000)
  const until=data.preferredUntil==null ? null : integer(data.preferredUntil,0,8_640_000_000_000_000)
  if((from===null)!==(until===null) || (from!==null && until!==null && (until<=from || until-from>86400000))) throw denied()
  const waitlist='wait-'+key
  const scope=published(business)
  const authority=and(scope,query('NOT EXISTS(SELECT 1 FROM restore_quarantine) AND EXISTS(SELECT 1 FROM appointment_eligibility'+
    ' WHERE business_id=? AND branch_id=? AND service_id=? AND (? IS NULL OR staff_id=?))'+
    ' AND (SELECT count(*) FROM booking_waitlist WHERE business_id=? AND branch_id=? AND service_id=? AND created_at>'+DB_NOW+'-604800000)<32',
    business,branch,service,staff,staff,business,branch,service))
  await store.batch([
    query('INSERT INTO booking_waitlist SELECT ?,?,?,?,?,?,'+DB_NOW+' WHERE '+authority.text+' ON CONFLICT DO NOTHING',
      business,waitlist,branch,service,secret,name,...authority.values),
    query('INSERT INTO booking_waitlist_preferences SELECT ?,?,?,?,?,? WHERE changes()=1',
      business,waitlist,staff,day,from,until),
  ])
  const row=await store.first(query(`SELECT 1 FROM booking_waitlist w LEFT JOIN booking_waitlist_preferences p
    ON p.business_id=w.business_id AND p.waitlist_id=w.id
    WHERE w.business_id=? AND w.id=? AND w.guest_digest=? AND w.branch_id=? AND w.service_id=?
      AND w.customer_name=? AND p.staff_id IS ? AND p.local_day IS ? AND p.preferred_from IS ? AND p.preferred_until IS ?
      AND ${scope.text}`,business,waitlist,secret,branch,service,name,staff,day,from,until,...scope.values))
  if(!row)throw conflict()
  return {id:waitlist}
}

async function privateList(store:Store,waitlist:string,secret:string|undefined) {
  if(!validSecret(secret))throw denied()
  const row=await store.first<{business:string;branchId:string;serviceId:string;name:string;withdrawn:number}>(query(
    `SELECT w.business_id AS business,w.branch_id AS branchId,w.service_id AS serviceId,w.customer_name AS name,${withdrawn} AS withdrawn FROM booking_waitlist w`+
    " JOIN businesses b ON b.id=w.business_id AND b.status='active' JOIN business_profiles p ON p.business_id=b.id AND p.published=1"+
    ' WHERE w.id=? AND w.guest_digest=? AND w.created_at>'+DB_NOW+'-604800000',waitlist,await digest(secret)))
  if(!row)throw denied()
  return row
}

export async function privateOffers(store:Store,waitlist:string,secret:string|undefined) {
  const row=await privateList(store,waitlist,secret)
  const scope=published(row.business)
  const service=await store.first<{questions:string}>(query(
    'SELECT questions FROM operation_services WHERE business_id=? AND id=? AND '+scope.text,row.business,row.serviceId,...scope.values))
  return {withdrawn:Boolean(row.withdrawn),questions:JSON.parse(service?.questions ?? '[]') as string[],offers:await store.list(query(
    'SELECT o.cancelled_id AS id,o.starts_at AS start,o.expires_at AS expiresAt,o.accepted_id AS appointmentId'+
    ' FROM booking_waitlist_offers o JOIN appointments a ON a.business_id=o.business_id AND a.id=o.cancelled_id'+
    ' JOIN booking_waitlist w ON w.business_id=o.business_id AND w.id=o.waitlist_id'+
    ' WHERE o.business_id=? AND o.waitlist_id=? AND (o.accepted_id IS NOT NULL OR (o.expires_at>'+DB_NOW+
    " AND a.status='cancelled' AND NOT "+withdrawn+' AND '+waitlistSlotScope+')) AND '+scope.text+
    ' ORDER BY o.expires_at DESC LIMIT 8',row.business,waitlist,...scope.values))}
}

export async function withdrawWaitlist(store:Store,waitlist:string,key:string|undefined) {
  if(!validSecret(key)) throw denied()
  const proof = await digest(key)
  const active = 'w.id=? AND w.guest_digest=? AND w.created_at>'+DB_NOW+'-604800000 AND '+
    "EXISTS(SELECT 1 FROM businesses b WHERE b.id=w.business_id AND b.status='active')"
  const applied=await store.batch([query(`INSERT INTO booking_waitlist_withdrawals SELECT w.business_id,w.id,${DB_NOW}
    FROM booking_waitlist w WHERE ${active} ON CONFLICT DO NOTHING`,waitlist,proof)])
  if(applied[0]?.meta.changes!==1 && !await store.first(query(`SELECT 1 FROM booking_waitlist w WHERE ${active} AND ${withdrawn}`,waitlist,proof))) throw denied()
  return {withdrawn:true}
}

export async function acceptOffer(store:Store,waitlist:string,key:string|undefined,data:Record<string,unknown>,requestKey:string) {
  const row=await privateList(store,waitlist,key),offer=id(data.offerId)
  if(row.withdrawn) throw denied()
  const target=await store.first<{start:number;staffId:string;revision:number;expiresAt:number}>(query(
    'SELECT a.staff_id AS staffId,o.starts_at AS start,a.version AS revision,o.expires_at AS expiresAt FROM booking_waitlist_offers o JOIN appointments a'+
    ' ON a.business_id=o.business_id AND a.id=o.cancelled_id WHERE o.business_id=? AND o.waitlist_id=? AND o.cancelled_id=?',
    row.business,waitlist,offer))
  if(!target)throw denied()
  if(data.expiresAt!==undefined && data.expiresAt!==target.expiresAt) throw conflict()
  return createBooking(store,row.business,{...data,branchId:row.branchId,serviceId:row.serviceId,staffId:target.staffId,
    start:target.start,customerName:row.name,guestKey:key},requestKey,undefined,
  {cancelledId:offer,waitlistId:waitlist,revision:target.revision,expiresAt:target.expiresAt})
}

export async function waitlistDesk(store:Store,business:string,session:Session,cancelled:string) {
  const scope=operationalGuard(session,business,'appointment.read',{branch:query('a.branch_id')})
  const rows=await store.list(query('SELECT w.id,w.customer_name AS name,w.created_at AS enrolledAt'+
    ' FROM appointments a JOIN booking_waitlist w ON w.business_id=a.business_id AND w.branch_id=a.branch_id AND w.service_id=a.service_id'+
    " WHERE a.business_id=? AND a.id=? AND a.status='cancelled' AND a.starts_at>"+DB_NOW+' AND w.created_at>'+DB_NOW+
    '-604800000 AND NOT '+withdrawn+' AND '+waitlistSlotScope+' AND '+scope.text+' ORDER BY w.created_at,w.id LIMIT 32',business,cancelled,...scope.values))
  return {customers:rows}
}

export async function offerCancelledSlot(store:Store,business:string,session:Session,input:Record<string,unknown>) {
  const cancelled=id(input.cancelledId),waitlist=id(input.waitlistId)
  const scope=operationalGuard(session,business,'appointment.create',{branch:query('a.branch_id')},true)
  const eligible=and(scope,query('a.business_id=? AND a.id=? AND w.id=? AND w.created_at>'+DB_NOW+
    "-604800000 AND NOT "+withdrawn+" AND "+waitlistSlotScope+" AND a.status='cancelled' AND a.starts_at>"+DB_NOW+
    ' AND NOT EXISTS(SELECT 1 FROM booking_waitlist_offer_attempts h WHERE h.business_id=a.business_id AND h.cancelled_id=a.id AND h.waitlist_id=w.id)'+
    ' AND (SELECT count(*) FROM booking_waitlist_offer_attempts h WHERE h.business_id=a.business_id AND h.cancelled_id=a.id)<3'+
    ' AND NOT EXISTS(SELECT 1 FROM booking_waitlist_offers old WHERE old.business_id=a.business_id AND old.cancelled_id=a.id'+
    ' AND (old.accepted_id IS NOT NULL OR old.expires_at>'+DB_NOW+'))',business,cancelled,waitlist))
  const from=' FROM appointments a JOIN booking_waitlist w ON w.business_id=a.business_id AND w.branch_id=a.branch_id AND w.service_id=a.service_id'
  const gate=query('EXISTS(SELECT 1'+from+' WHERE '+eligible.text+')',...eligible.values)
  const committed=await guardedWrite(store,{type:'appointment.waitlist.offer',actor:session.userId,business},gate,approved=>[query(
    'INSERT INTO booking_waitlist_offers SELECT a.business_id,a.id,w.id,a.starts_at,min(a.starts_at,'+DB_NOW+'+900000),NULL'+
    from+' WHERE '+eligible.text+' AND '+approved.text+
    ' ON CONFLICT(business_id,cancelled_id) DO UPDATE SET waitlist_id=excluded.waitlist_id,expires_at=excluded.expires_at',
    ...eligible.values,...approved.values)])
  if(!committed)throw conflict()
  return {id:cancelled}
}

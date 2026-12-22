import { createBooking, exactSlot, vacantWaitlistCapacity, waitlistRank, waitlistSlotScope } from './booking'
import { operationalGuard } from './operational-permissions'
import { id, integer, text } from './operations-input'
import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { digest, Rejected, validSecret } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { waitlistEntryEligible } from './waitlist-matching'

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
    ' WHERE w.id=? AND w.guest_digest=? AND w.created_at>'+DB_NOW+'-604800000'+
    ' AND NOT EXISTS(SELECT 1 FROM restore_quarantine)',waitlist,await digest(secret)))
  if(!row)throw denied()
  return row
}

export async function privateOffers(store:Store,waitlist:string,secret:string|undefined) {
  const row=await privateList(store,waitlist,secret)
  const scope=and(published(row.business),query('NOT EXISTS(SELECT 1 FROM restore_quarantine)'))
  const service=await store.first<{questions:string}>(query(
    'SELECT questions FROM operation_services WHERE business_id=? AND id=? AND '+scope.text,row.business,row.serviceId,...scope.values))
  const [offers, history]=await Promise.all([store.list(query(
    'SELECT o.cancelled_id AS id,o.starts_at AS start,o.expires_at AS expiresAt,o.accepted_id AS appointmentId,h.attempt_id AS attempt'+
    ' FROM booking_waitlist_offers o JOIN appointments a ON a.business_id=o.business_id AND a.id=o.cancelled_id'+
    ' JOIN booking_waitlist w ON w.business_id=o.business_id AND w.id=o.waitlist_id'+
    ' LEFT JOIN booking_waitlist_offer_receipts h ON h.business_id=o.business_id AND h.cancelled_id=o.cancelled_id'+
    " AND h.generation=a.version AND h.waitlist_id=o.waitlist_id AND h.state='offered'"+
    ' WHERE o.business_id=? AND o.waitlist_id=? AND (o.accepted_id IS NOT NULL OR (h.attempt_id IS NOT NULL AND o.expires_at>'+DB_NOW+
    " AND a.status='cancelled' AND NOT "+withdrawn+' AND '+waitlistSlotScope+')) AND '+scope.text+
    ' ORDER BY o.expires_at DESC LIMIT 8',row.business,waitlist,...scope.values)),
  store.list<{event:string;at:number;attempt:string}>(query(
    `SELECT h.event,h.at,h.attempt_id AS attempt FROM communication_waitlist_events h
      WHERE h.business_id=? AND h.waitlist_id=? AND ${scope.text}
      ORDER BY h.at DESC,h.attempt_id,h.event LIMIT 24`,row.business,waitlist,...scope.values))])
  return {withdrawn:Boolean(row.withdrawn),questions:JSON.parse(service?.questions ?? '[]') as string[],offers,history}
}

export async function reconcileCancelledSlot(store:Store,business:string,session:Session,input:Record<string,unknown>) {
  requireFresh(session)
  const cancelled=id(input.cancelledId),reason=text(input.reason,160,true)
  const scope=operationalGuard(session,business,'queue.configure',{branch:query('a.branch_id')},true)
  const eligible=and(scope,published(business),query(`a.business_id=? AND a.id=? AND a.status='cancelled'
    AND a.starts_at>${DB_NOW}+60000 AND a.starts_at<${DB_NOW}+604800000 AND ${vacantWaitlistCapacity}
    AND NOT EXISTS(SELECT 1 FROM restore_quarantine)
    AND NOT EXISTS(SELECT 1 FROM booking_vacancy_generations v WHERE v.business_id=a.business_id
      AND v.appointment_id=a.id AND v.generation=a.version)
    AND NOT EXISTS(SELECT 1 FROM booking_waitlist_offers o WHERE o.business_id=a.business_id
      AND o.cancelled_id=a.id AND o.accepted_id IS NOT NULL)`,business,cancelled))
  const row=await store.first<{branch_id:string;service_id:string;staff_id:string;starts_at:number;version:number}>(query(
    `SELECT a.branch_id,a.service_id,a.staff_id,a.starts_at,a.version FROM appointments a WHERE ${eligible.text}`,
    ...eligible.values))
  if(!row) throw denied()
  const authority=query(`EXISTS(SELECT 1 FROM appointments a WHERE ${eligible.text} AND a.version=?)`,
    ...eligible.values,row.version)
  const {slot,gate}=await exactSlot(store,business,row.branch_id,row.service_id,row.staff_id,row.starts_at,authority)
  const geometry=and(eligible,query('a.version=? AND a.occupied_from=? AND a.occupied_to=?',
    row.version,slot.start-slot.before*60000,slot.end+slot.after*60000))
  const ready=and(gate,query(`EXISTS(SELECT 1 FROM appointments a WHERE ${geometry.text})`,...geometry.values))
  const receipt=crypto.randomUUID()
  const committed=await guardedWrite(store,{type:'appointment.vacancy.reconciled',actor:session.userId,business},ready,approved=>[
    query(`INSERT INTO booking_vacancy_reconciliations SELECT ?,?,?,?,?,?,${DB_NOW} WHERE ${approved.text}`,
      receipt,business,cancelled,row.version,session.userId,reason,...approved.values),
    query(`INSERT INTO appointment_workflow_events
      SELECT id,business_id,appointment_id,generation,1,'initial','vacancy-reconciled',reconciled_at
      FROM booking_vacancy_reconciliations WHERE id=? ON CONFLICT(business_id,appointment_id,revision) DO NOTHING`,receipt),
    query(`INSERT INTO booking_vacancy_generations
      SELECT a.business_id,a.id,a.version,a.branch_id,a.staff_id,a.starts_at,a.occupied_from,a.occupied_to,e.event_id,'available'
      FROM booking_vacancy_reconciliations r JOIN appointments a ON a.business_id=r.business_id AND a.id=r.appointment_id
      JOIN appointment_workflow_events e ON e.business_id=a.business_id AND e.appointment_id=a.id AND e.revision=r.generation
      WHERE r.id=?`,receipt),
  ])
  if(!committed) throw conflict()
  return {id:cancelled,generation:row.version}
}

export async function withdrawWaitlist(store:Store,waitlist:string,key:string|undefined) {
  if(!validSecret(key)) throw denied()
  const proof = await digest(key)
  const active = 'w.id=? AND w.guest_digest=? AND w.created_at>'+DB_NOW+'-604800000 AND '+
    'NOT EXISTS(SELECT 1 FROM restore_quarantine) AND '+
    "EXISTS(SELECT 1 FROM businesses b WHERE b.id=w.business_id AND b.status='active')"
  const applied=await store.batch([query(`INSERT INTO booking_waitlist_withdrawals SELECT w.business_id,w.id,${DB_NOW}
    FROM booking_waitlist w WHERE ${active} ON CONFLICT DO NOTHING`,waitlist,proof)])
  if(applied[0]?.meta.changes!==1 && !await store.first(query(`SELECT 1 FROM booking_waitlist w WHERE ${active} AND ${withdrawn}`,waitlist,proof))) throw denied()
  return {withdrawn:true}
}

export async function acceptOffer(store:Store,waitlist:string,key:string|undefined,data:Record<string,unknown>,requestKey:string) {
  const row=await privateList(store,waitlist,key),offer=id(data.offerId)
  if(row.withdrawn) throw denied()
  const target=await store.first<{start:number;staffId:string;revision:number;expiresAt:number;attempt:string}>(query(
    'SELECT a.staff_id AS staffId,o.starts_at AS start,a.version AS revision,o.expires_at AS expiresAt,h.attempt_id AS attempt'+
    ' FROM booking_waitlist_offers o JOIN appointments a ON a.business_id=o.business_id AND a.id=o.cancelled_id'+
    ' JOIN booking_waitlist_offer_receipts h ON h.business_id=o.business_id AND h.cancelled_id=o.cancelled_id'+
    " AND h.generation=a.version AND h.waitlist_id=o.waitlist_id AND h.expires_at=o.expires_at AND h.state IN ('offered','accepted')"+
    ' WHERE o.business_id=? AND o.waitlist_id=? AND o.cancelled_id=?',
    row.business,waitlist,offer))
  if(!target)throw denied()
  if(data.expiresAt!==undefined && data.expiresAt!==target.expiresAt) throw conflict()
  if(data.attempt!==undefined && data.attempt!==target.attempt) throw conflict()
  return createBooking(store,row.business,{...data,branchId:row.branchId,serviceId:row.serviceId,staffId:target.staffId,
    start:target.start,customerName:row.name,guestKey:key},requestKey,undefined,
  {cancelledId:offer,waitlistId:waitlist,revision:target.revision,expiresAt:target.expiresAt,attempt:target.attempt})
}

export async function waitlistDesk(store:Store,business:string,session:Session,cancelled:string) {
  const scope=operationalGuard(session,business,'appointment.read',{branch:query('a.branch_id')})
  const management=operationalGuard(session,business,'queue.configure',{branch:query('a.branch_id')},true)
  const rows=await store.list(query('SELECT w.id,w.customer_name AS name,w.created_at AS enrolledAt'+
    ' FROM appointments a JOIN booking_waitlist w ON w.business_id=a.business_id AND w.branch_id=a.branch_id AND w.service_id=a.service_id'+
    " WHERE a.business_id=? AND a.id=? AND a.status='cancelled' AND a.starts_at>"+DB_NOW+' AND w.created_at>'+DB_NOW+
    '-604800000 AND '+waitlistEntryEligible+' AND '+scope.text+' ORDER BY '+waitlistRank+' LIMIT 32',business,cancelled,...scope.values))
  const historical=await store.first(query(`SELECT 1 FROM appointments a WHERE a.business_id=? AND a.id=?
    AND a.status='cancelled' AND a.starts_at>${DB_NOW}+60000 AND a.starts_at<${DB_NOW}+604800000
    AND NOT EXISTS(SELECT 1 FROM restore_quarantine)
    AND NOT EXISTS(SELECT 1 FROM booking_vacancy_generations v WHERE v.business_id=a.business_id
      AND v.appointment_id=a.id AND v.generation=a.version)
    AND NOT EXISTS(SELECT 1 FROM booking_waitlist_offers o WHERE o.business_id=a.business_id AND o.cancelled_id=a.id
      AND o.accepted_id IS NOT NULL)
    AND ${management.text}`,business,cancelled,...management.values))
  return {customers:rows,canReconcile:Boolean(historical)}
}

export async function setWaitlistPriority(store:Store,business:string,session:Session,input:Record<string,unknown>) {
  requireFresh(session)
  const waitlist=id(input.waitlistId),tier=integer(input.tier,0,2)
  const reason=text(input.reason,160,true)
  const scope=operationalGuard(session,business,'queue.priority',{branch:query('w.branch_id')},true)
  const eligible=query(`EXISTS(SELECT 1 FROM booking_waitlist w WHERE w.business_id=? AND w.id=? AND NOT ${withdrawn}
    AND w.created_at>${DB_NOW}-604800000 AND ${scope.text}) AND NOT EXISTS(SELECT 1 FROM restore_quarantine)`,business,waitlist,...scope.values)
  const changed=await guardedWrite(store,{type:'appointment.waitlist.priority.'+tier,actor:session.userId,business},eligible,gate=>[
    query(`INSERT INTO booking_waitlist_priorities SELECT ?,?,?,${DB_NOW} WHERE ${gate.text}
      ON CONFLICT(business_id,waitlist_id) DO UPDATE SET tier=excluded.tier,updated_at=excluded.updated_at`,
    business,waitlist,tier,...gate.values),
    query(`INSERT INTO booking_waitlist_priority_history SELECT ?,?,?,?,?,?,${DB_NOW} WHERE ${gate.text}`,
    crypto.randomUUID(),business,waitlist,session.userId,tier,reason,...gate.values),
  ])
  if(!changed) throw denied()
  return {tier}
}

export async function offerCancelledSlot(store:Store,business:string,session:Session,input:Record<string,unknown>) {
  const cancelled=id(input.cancelledId),waitlist=id(input.waitlistId)
  const scope=operationalGuard(session,business,'appointment.create',{branch:query('a.branch_id')},true)
  const eligible=and(scope,query('a.business_id=? AND a.id=? AND w.id=? AND w.created_at>'+DB_NOW+
    "-604800000 AND "+waitlistEntryEligible+" AND a.status='cancelled' AND a.starts_at>"+DB_NOW+
    ' AND w.id=(SELECT w.id FROM booking_waitlist w WHERE '+waitlistEntryEligible+' ORDER BY '+waitlistRank+' LIMIT 1)'+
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

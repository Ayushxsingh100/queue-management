import { bookingDay, bookingSlots } from './availability'
import { id, integer, items, text, invalid } from './operations-input'
import { appointmentGuard, operationalGuard } from './operational-permissions'
import { workspaceGuard } from './profile'
import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { recurrenceStarts } from '../domain/recurrence'
import { isConstraint } from '../identity/passkeys'
import { digest, Rejected, validSecret } from '../identity/protocol'
import { query, type Query, type Store } from '../persistence/d1/store'

const minute = 60000
const unavailable = () => new Rejected(404,'appointment_unavailable')
const stale = () => new Rejected(409,'slot_unavailable')
const publicScope = (business: string) => query(`EXISTS(SELECT 1 FROM businesses b JOIN business_profiles p ON p.business_id=b.id
  WHERE b.id=? AND b.status='active' AND p.published=1)`,business)

export async function publishedBusiness(store: Store, slug: string) {
  const row = await store.first<{id:string}>(query(`SELECT b.id FROM businesses b JOIN business_profiles p ON p.business_id=b.id
    WHERE b.slug=? AND b.status='active' AND p.published=1`,slug))
  if (!row) throw unavailable()
  return row.id
}

export async function catalog(store: Store, business: string) {
  const scope = publicScope(business)
  const load = (sql: string) => store.list<Record<string,unknown>>(query(sql + ` AND ${scope.text} ORDER BY 2 LIMIT 50`,business,...scope.values))
  const [branches,services,staff] = await Promise.all([
    load(`SELECT b.id,b.display_name AS name,o.time_zone AS timeZone,CASE WHEN pub.show_address=1 THEN o.address END AS address,
      json_extract(p.profile_json,'$.timezone') AS businessZone,coalesce(c.week,'[]') AS hours
      FROM operation_branches o JOIN branches b USING(business_id,id)
      JOIN business_profiles p USING(business_id)
      LEFT JOIN operation_calendars c ON c.business_id=o.business_id AND c.scope='branch' AND c.branch_id=o.id
      LEFT JOIN assistant_branch_publication pub ON pub.business_id=o.business_id AND pub.branch_id=o.id
      WHERE o.business_id=? AND o.active=1`),
    load(`SELECT s.id,s.name,s.duration_minutes AS durationMinutes,s.price_minor AS priceMinor,s.currency,s.questions,coalesce(x.aliases,'[]') AS aliases,
      (SELECT json_group_array(DISTINCT branch_id) FROM appointment_eligibility e WHERE e.business_id=s.business_id AND e.service_id=s.id) AS branchIds
      FROM operation_services s LEFT JOIN assistant_service_aliases x ON x.business_id=s.business_id AND x.service_id=s.id
      WHERE s.business_id=? AND EXISTS(
        SELECT 1 FROM appointment_eligibility e WHERE e.business_id=s.business_id AND e.service_id=s.id)`),
    load(`SELECT s.id,s.name,
      (SELECT json_group_array(DISTINCT branch_id) FROM appointment_eligibility e WHERE e.business_id=s.business_id AND e.staff_id=s.id) AS branchIds,
      (SELECT json_group_array(DISTINCT service_id) FROM appointment_eligibility e WHERE e.business_id=s.business_id AND e.staff_id=s.id) AS serviceIds
      FROM operation_staff s WHERE s.business_id=? AND EXISTS(
        SELECT 1 FROM appointment_eligibility e WHERE e.business_id=s.business_id AND e.staff_id=s.id)`),
  ])
  return {
    branches:branches.map(b=>({...b,hours:JSON.parse(String(b.hours))})),
    services: services.map(s=>({...s,branchIds:JSON.parse(String(s.branchIds)),questions:JSON.parse(String(s.questions)),
      aliases:JSON.parse(String(s.aliases))})),
    staff: staff.map(s=>({...s,branchIds:JSON.parse(String(s.branchIds)),serviceIds:JSON.parse(String(s.serviceIds))})),
  }
}

export async function publicSlots(store: Store, business: string, params: URLSearchParams) {
  const result = await bookingSlots(store,business,params,publicScope(business))
  return {slots:result.slots.map(({staffId,start,end})=>({staffId,start,end}))}
}

const projection = `SELECT a.id,a.business_id AS businessId,a.branch_id AS branchId,a.service_id AS serviceId,
  a.staff_id AS staffId,a.starts_at AS start,a.ends_at AS end,a.status,a.version,
  b.display_name AS branchName,s.name AS serviceName,st.name AS staffName,o.time_zone AS timeZone`
const joins = `FROM appointments a JOIN branches b ON b.business_id=a.business_id AND b.id=a.branch_id
  JOIN operation_branches o ON o.business_id=a.business_id AND o.id=a.branch_id
  JOIN operation_services s ON s.business_id=a.business_id AND s.id=a.service_id
  JOIN operation_staff st ON st.business_id=a.business_id AND st.id=a.staff_id`

async function read(store: Store, scope: Query, extra = '') {
  return store.first<Record<string,unknown>>(query(`${projection}${extra} ${joins} WHERE ${scope.text}`,...scope.values))
}

async function replay(store: Store, business: string, key: string, fingerprint: string, authority: Query) {
  const receipt = await store.first<{appointment_id:string;fingerprint:string}>(query(`
    SELECT appointment_id,fingerprint FROM booking_receipts WHERE business_id=? AND request_key=? AND ${authority.text}`,
    business,key,...authority.values))
  if (!receipt) return
  if (receipt.fingerprint !== fingerprint) throw new Rejected(409,'booking_replay_conflict')
  return read(store,and(query('a.business_id=? AND a.id=?',business,receipt.appointment_id),authority))
}


async function exactSlot(store: Store, business: string, branchId: string, serviceId: string,
  staffId: string, start: number, authority: Query, except?: string) {
  const revision = await store.first<{version:number}>(query('SELECT version FROM business_schedule_revision WHERE business_id=?',business))
  const to = start + 480 * minute
  const params = new URLSearchParams({branchId,serviceId,staffId,from:String(start),to:String(to)})
  const slot = (await bookingSlots(store,business,params,authority,except)).slots.find(item=>item.start===start)
  if (!slot) throw stale()
  const gate = and(authority,query(`coalesce((SELECT version FROM business_schedule_revision WHERE business_id=?),0)=?
    AND ?>=${DB_NOW}+? AND ?<=${DB_NOW}+?`,
    business,revision?.version ?? 0,start,slot.notice*minute,start,slot.advance*minute))
  return {slot,gate,localDay:bookingDay(slot.branchZone,start)}
}

export async function createBooking(store: Store, business: string, data: Record<string,unknown>, requestKey: string, session?: Session,
  offer?:{ cancelledId:string; waitlistId:string }) {
  if (!/^[a-zA-Z0-9-]{16,64}$/.test(requestKey) || !validSecret(data.guestKey)) return invalid()
  const branchId=id(data.branchId), serviceId=id(data.serviceId), staffId=id(data.staffId)
  const authority = session ? operationalGuard(session,business,'appointment.create',{branch:query('?',branchId)},true) : publicScope(business)
  const start=integer(data.start,0,8_640_000_000_000_000)
  const name=text(data.customerName,120,true), contact=text(data.contact,200), notes=text(data.notes,1000)
  const answers=items(data.answers ?? [],10,value=>text(value,350))
  const secret=await digest(data.guestKey)
  const fingerprint=await digest(JSON.stringify([session?.userId ?? null,branchId,serviceId,staffId,start,name,contact,notes,answers,secret,
    ...(offer ? [offer.cancelledId,offer.waitlistId] : [])]))
  const earlier = await replay(store,business,requestKey,fingerprint,authority)
  if (earlier) return earlier
  let selected: Awaited<ReturnType<typeof exactSlot>>
  try { selected=await exactSlot(store,business,branchId,serviceId,staffId,start,authority) }
  catch (error) {
    if (error instanceof Rejected && error.status===409) {
      const existing=await replay(store,business,requestKey,fingerprint,authority)
      if (existing) return existing
    }
    throw error
  }
  const {slot,gate,localDay}=selected
  const commit=offer ? and(gate,query(`EXISTS(
    SELECT 1 FROM booking_waitlist_offers o JOIN booking_waitlist w ON w.business_id=o.business_id AND w.id=o.waitlist_id
    JOIN appointments a ON a.business_id=o.business_id AND a.id=o.cancelled_id
    WHERE o.business_id=? AND o.cancelled_id=? AND o.waitlist_id=? AND o.accepted_id IS NULL
    AND o.starts_at=? AND o.expires_at>${DB_NOW} AND w.guest_digest=? AND a.status='cancelled'
    AND NOT EXISTS(SELECT 1 FROM booking_waitlist_withdrawals x WHERE x.business_id=w.business_id AND x.waitlist_id=w.id)
    AND a.branch_id=? AND a.service_id=? AND a.staff_id=?)`,
    business,offer.cancelledId,offer.waitlistId,start,secret,branchId,serviceId,staffId)) : gate
  const service=await store.first<{questions:string}>(query('SELECT questions FROM operation_services WHERE business_id=? AND id=?',business,serviceId))
  if (!service || (JSON.parse(service.questions) as unknown[]).length !== answers.length) return invalid()
  const appointment=crypto.randomUUID()
  const inserted=query('EXISTS(SELECT 1 FROM appointments WHERE business_id=? AND id=?)',business,appointment)
  try {
    await store.batch([
      query(`INSERT INTO appointments(business_id,id,branch_id,service_id,staff_id,starts_at,ends_at,occupied_from,occupied_to,
        local_day,status,customer_name,contact,notes,answers_json,guest_digest,created_at)
        SELECT ?,?,?,?,?,?,?,?,?,?,coalesce((SELECT CASE approval WHEN 'automatic' THEN 'confirmed' ELSE 'pending' END
          FROM booking_branch_policy WHERE business_id=? AND branch_id=?),'pending'),?,?,?,?,?,${DB_NOW} WHERE ${commit.text}
          AND NOT EXISTS(SELECT 1 FROM booking_receipts WHERE business_id=? AND request_key=?)`,
        business,appointment,branchId,serviceId,staffId,start,slot.end,start-slot.before*minute,slot.end+slot.after*minute,
        localDay,business,branchId,name,contact,notes,JSON.stringify(answers),secret,...commit.values,business,requestKey),
      ...(offer ? [query('UPDATE booking_waitlist_offers SET accepted_id=? WHERE business_id=? AND cancelled_id=? AND waitlist_id=? AND '+inserted.text,
        appointment,business,offer.cancelledId,offer.waitlistId,...inserted.values)] : []),
      query(`INSERT INTO booking_receipts SELECT ?,?,?,? WHERE ${inserted.text}`,business,requestKey,fingerprint,appointment,...inserted.values),
      query(`INSERT INTO appointment_events SELECT business_id,id,version,status,?,${DB_NOW}
        FROM appointments WHERE business_id=? AND id=?`,session?.userId ?? null,business,appointment),
    ])
  } catch (error) {
    if (isConstraint(error,'appointment_')) {
      const existing=await replay(store,business,requestKey,fingerprint,authority)
      if (existing) return existing
      throw stale()
    }
    throw error
  }
  const result=await replay(store,business,requestKey,fingerprint,authority)
  if (!result) throw stale()
  return result
}

function event(business: string, id: string, version: number, status: string, actor: string | null, scope: Query) {
  return query(`INSERT INTO appointment_events SELECT ?,?,?,?,?,${DB_NOW} WHERE ${scope.text}`,business,id,version,status,actor,...scope.values)
}

export async function listBookings(store: Store, business: string, session: Session) {
  const authority=appointmentGuard(session,business,'appointment.read')
  const entry=operationalGuard(session,business,'appointment.read',{branch:query('a.id')})
  if (!await store.first(query(`SELECT 1 FROM operation_branches a WHERE a.business_id=? AND ${entry.text} LIMIT 1`,
    business,...entry.values))) throw unavailable()
  return {appointments:await store.list(query(`${projection},a.customer_name AS customerName ${joins}
    WHERE a.business_id=? AND ${authority.text} ORDER BY a.starts_at DESC,a.id LIMIT 100`,business,...authority.values))}
}

export async function guestScope(id: string, token: string | undefined) {
  if (!validSecret(token)) throw unavailable()
  return query(`a.id=? AND a.guest_digest=? AND EXISTS(
    SELECT 1 FROM businesses t WHERE t.id=a.business_id AND t.status='active')`,id,await digest(token))
}

export async function bookingDetails(store: Store, scope: Query) {
  const row=await read(store,scope)
  if (!row) throw unavailable()
  const {businessId: _businessId,...safe} = row
  const queue=await store.first<{passId:string|null;checkInWindow:number|null}>(query(`
    SELECT (SELECT e.id FROM queue_entries e WHERE e.business_id=a.business_id AND e.appointment_id=a.id) AS passId,
      (SELECT coalesce(p.arrival_minutes,30) FROM queue_lanes l LEFT JOIN queue_lane_policies p
        ON p.business_id=l.business_id AND p.lane_id=l.id WHERE l.business_id=a.business_id AND l.branch_id=a.branch_id
        AND (l.service_id IS NULL OR l.service_id=a.service_id) AND (l.staff_id IS NULL OR l.staff_id=a.staff_id) AND l.status<>'closed'
        ORDER BY (l.service_id IS NOT NULL) DESC,(l.staff_id IS NOT NULL) DESC,l.id LIMIT 1) AS checkInWindow
    FROM appointments a WHERE a.business_id=? AND a.id=? AND ${scope.text}`,String(_businessId),String(row.id),...scope.values))
  return {...safe,queuePassId:queue?.passId ?? undefined,checkInWindow:queue?.checkInWindow ?? null}
}

export const appointmentArrivalElapsed=`a.starts_at < ${DB_NOW}-60000*coalesce((SELECT max(coalesce(p.late_minutes,15))
  FROM queue_lanes l LEFT JOIN queue_lane_policies p ON p.business_id=l.business_id AND p.lane_id=l.id
  WHERE l.business_id=a.business_id AND l.branch_id=a.branch_id AND (l.staff_id IS NULL OR l.staff_id=a.staff_id)
  AND (l.service_id IS NULL OR l.service_id=a.service_id)),15)`

export async function changeBooking(store: Store, scope: Query, operation: unknown, session?: Session) {
  if (operation!=='cancel' && (!session || (operation!=='confirm' && operation!=='no-show'))) return invalid()
  const row=await read(store,scope)
  if (!row) throw unavailable()
  const business=String(row.businessId), appointment=String(row.id), next=Number(row.version)+1
  const status=operation==='cancel'?'cancelled':operation==='no-show'?'no-show':'confirmed'
  if (row.status===status) return bookingDetails(store,scope)
  const eligible=operation==='cancel'?"a.status IN ('pending','confirmed')":operation==='no-show'?"a.status='confirmed'":"a.status='pending'"
  const timeGuard = operation==='no-show' ? appointmentArrivalElapsed : session ? '1' : `a.starts_at>${DB_NOW}+60000*coalesce((SELECT cancellation_notice
    FROM booking_branch_policy WHERE business_id=a.business_id AND branch_id=a.branch_id),0)`
  const committed=query(`changes()=1 AND EXISTS(SELECT 1 FROM appointments a WHERE a.business_id=? AND a.id=? AND a.version=? AND a.status=?)`,
    business,appointment,next,status)
  const results=await store.batch([
    query(`UPDATE appointments AS a SET status=?,version=version+1 WHERE ${scope.text} AND a.version=? AND ${eligible} AND ${timeGuard}`,
      status,...scope.values,next-1),
    event(business,appointment,next,status,session?.userId ?? null,committed),
  ])
  if (!results[1]?.meta.changes) throw new Rejected(409,'appointment_change_unavailable')
  return bookingDetails(store,scope)
}

export async function rescheduleBooking(store: Store, scope: Query, data: Record<string,unknown>, session?: Session) {
  const row=await read(store,scope)
  if (!row) throw unavailable()
  const business=String(row.businessId), appointment=String(row.id), version=Number(row.version)
  const branchId=String(row.branchId), serviceId=String(row.serviceId)
  const staffId=data.staffId===undefined ? String(row.staffId) : id(data.staffId)
  const start=integer(data.start,0,8_640_000_000_000_000)
  const caller=session ? operationalGuard(session,business,'appointment.reschedule',{branch:query('?',branchId)},true) :
    query("EXISTS(SELECT 1 FROM businesses WHERE id=? AND status='active')",business)
  const {slot,gate,localDay}=await exactSlot(store,business,branchId,serviceId,staffId,start,caller,appointment)
  const cutoff=session ? '0' : `60000*coalesce((SELECT rescheduling_notice FROM booking_branch_policy
    WHERE business_id=a.business_id AND branch_id=a.branch_id),0)`
  const allowed=and(scope,gate,query(`a.version=? AND a.status IN ('pending','confirmed') AND a.starts_at>${DB_NOW}+${cutoff}`,version))
  const applied=query(`changes()=1 AND EXISTS(SELECT 1 FROM appointments WHERE business_id=? AND id=? AND version=?)`,
    business,appointment,version+1)
  const update=query(`UPDATE appointments AS a SET staff_id=?,starts_at=?,ends_at=?,occupied_from=?,occupied_to=?,local_day=?,
    version=version+1 WHERE ${allowed.text}`,staffId,start,slot.end,start-slot.before*minute,slot.end+slot.after*minute,localDay,...allowed.values)
  try {
    const results=await store.batch([update,event(business,appointment,version+1,String(row.status),session?.userId ?? null,applied)])
    if (!results[1]?.meta.changes) throw stale()
  } catch (error) {
    if (isConstraint(error,'appointment_')) throw stale()
    throw error
  }
  return bookingDetails(store,scope)
}


export async function updateBookingPolicy(store:Store,business:string,session:Session,data:Record<string,unknown>) {
  requireFresh(session)
  const branch=id(data.branchId),approval=data.approval
  if(approval!=='automatic' && approval!=='manual') return invalid()
  const cancel=integer(data.cancellationNotice,0,10080),move=integer(data.reschedulingNotice,0,10080)
  const authority=and(workspaceGuard(session,business,'manager'),query(
    'EXISTS(SELECT 1 FROM operation_branches WHERE business_id=? AND id=? AND active=1)',business,branch))
  if(!await guardedWrite(store,{type:'appointment.policy',actor:session.userId,business},authority,gate=>[query(
    'INSERT INTO booking_branch_policy SELECT ?,?,?,?,? WHERE '+gate.text+
    ' ON CONFLICT(business_id,branch_id) DO UPDATE SET approval=excluded.approval,cancellation_notice=excluded.cancellation_notice,'+
    ' rescheduling_notice=excluded.rescheduling_notice',business,branch,approval,cancel,move,...gate.values)])) throw unavailable()
  return {branchId:branch,approval,cancellationNotice:cancel,reschedulingNotice:move}
}

export async function bookingPolicy(store:Store,business:string,session:Session,branch:string) {
  const scope=operationalGuard(session,business,'schedule.manage',{branch:query('?',branch)})
  const row=await store.first(query("SELECT coalesce(p.approval,'manual') AS approval,coalesce(p.cancellation_notice,0) AS cancellationNotice,"+
    ' coalesce(p.rescheduling_notice,0) AS reschedulingNotice FROM operation_branches b LEFT JOIN booking_branch_policy p'+
    ' ON p.business_id=b.business_id AND p.branch_id=b.id WHERE b.business_id=? AND b.id=? AND '+scope.text,business,branch,...scope.values))
  if(!row)throw unavailable()
  return row
}

export async function recurringBooking(store:Store,business:string,session:Session,data:Record<string,unknown>,key:string) {
  const branch=id(data.branchId),service=id(data.serviceId),staff=id(data.staffId)
  const first=integer(data.start,0,8_640_000_000_000_000), count=integer(data.count,2,4)
  const rule=data.rule
  if(rule!=='weekly' && rule!=='fortnightly' && rule!=='monthly') return invalid()
  const preview=data.preview===true
  if(!preview && (!/^[a-zA-Z0-9-]{16,64}$/.test(key) || !validSecret(data.guestKey))) return invalid()
  const scope=operationalGuard(session,business,'appointment.create',{branch:query('?',branch)},true)
  const setup=await store.first<{zone:string;questions:string;version:number}>(query(
    "SELECT b.time_zone AS zone,s.questions,coalesce(r.version,0) AS version FROM operation_branches b"+
    ' JOIN operation_services s ON s.business_id=b.business_id AND s.id=?'+
    ' LEFT JOIN business_schedule_revision r ON r.business_id=b.business_id WHERE b.business_id=? AND b.id=? AND '+scope.text,
    service,business,branch,...scope.values))
  if(!setup)throw unavailable()
  const name=preview?'':text(data.customerName,120,true),contact=text(data.contact,200),notes=text(data.notes,1000)
  const answers=items(data.answers ?? [],10,value=>text(value,350))
  if(!preview && (JSON.parse(setup.questions) as unknown[]).length!==answers.length)return invalid()
  const secret=preview?'':await digest(String(data.guestKey))
  const fingerprint=await digest(JSON.stringify([session.userId,branch,service,staff,first,count,rule,name,contact,notes,answers,secret]))
  const existingSeries=()=>store.first<{id:string;fingerprint:string}>(query(
    'SELECT id,fingerprint FROM booking_series WHERE business_id=? AND request_key=? AND '+scope.text,business,key,...scope.values))
  const previous=preview ? undefined : await existingSeries()
  if(previous) {
    if(previous.fingerprint!==fingerprint)throw stale()
    return seriesDetails(store,business,session,previous.id)
  }
  const dates=recurrenceStarts(first,setup.zone,rule,count)
  const slots:(Awaited<ReturnType<typeof bookingSlots>>['slots'][number]|undefined)[]=[]
  for(const start of dates) {
    if(start===null || start<Date.now()) {slots.push(undefined);continue}
    const found=await bookingSlots(store,business,new URLSearchParams({branchId:branch,serviceId:service,staffId:staff,
      from:String(start),to:String(start+480*minute)}),scope)
    slots.push(found.slots.find(slot=>slot.start===start))
  }
  if(preview || slots.some(slot=>!slot)) {
    return {occurrences:dates.map((start,index)=>({start,available:Boolean(slots[index])})),created:false}
  }
  const seriesId=crypto.randomUUID()
  const payload=slots.flatMap((slot,index)=>slot?[{
    id:crypto.randomUUID(),ordinal:index+1,start:slot.start,end:slot.end,
    from:slot.start-slot.before*minute,to:slot.end+slot.after*minute,
    day:bookingDay(setup.zone,slot.start),notice:slot.notice*minute,advance:slot.advance*minute,
  }]:[])
  const staged=JSON.stringify(payload)
  const seriesExists=query('EXISTS(SELECT 1 FROM booking_series WHERE business_id=? AND id=?)',business,seriesId)
  const fields=(name:string)=>"json_extract(j.value,'$."+name+"')"
  const gate=and(scope,query('coalesce((SELECT version FROM business_schedule_revision WHERE business_id=?),0)=?'+
    ' AND NOT EXISTS(SELECT 1 FROM json_each(?) j WHERE '+fields('start')+'<'+DB_NOW+'+'+fields('notice')+
    ' OR '+fields('start')+'>'+DB_NOW+'+'+fields('advance')+')',business,setup.version,staged))
  try {
    const results=await store.batch([
      query('INSERT INTO booking_series SELECT ?,?,?,?,?,?,'+DB_NOW+' WHERE '+gate.text,
        business,seriesId,branch,rule,key,fingerprint,...gate.values),
      query('INSERT INTO appointments(business_id,id,branch_id,service_id,staff_id,starts_at,ends_at,occupied_from,occupied_to,'+
        ' local_day,status,customer_name,contact,notes,answers_json,guest_digest,created_at)'+
        ' SELECT ?,'+fields('id')+',?,?,?,'+['start','end','from','to','day'].map(fields).join(',')+
        ",coalesce((SELECT CASE approval WHEN 'automatic' THEN 'confirmed' ELSE 'pending' END FROM booking_branch_policy"+
        " WHERE business_id=? AND branch_id=?),'pending'),?,?,?,?,?,"+DB_NOW+' FROM json_each(?) j WHERE '+seriesExists.text,
        business,branch,service,staff,business,branch,name,contact,notes,JSON.stringify(answers),secret,staged,...seriesExists.values),
      query('INSERT INTO booking_series_occurrences SELECT ?,?,'+fields('id')+','+fields('ordinal')+
        ' FROM json_each(?) j WHERE '+seriesExists.text,business,seriesId,staged,...seriesExists.values),
      query('INSERT INTO appointment_events SELECT a.business_id,a.id,a.version,a.status,?,'+DB_NOW+
        ' FROM appointments a JOIN booking_series_occurrences o ON o.business_id=a.business_id AND o.appointment_id=a.id'+
        ' WHERE o.business_id=? AND o.series_id=?',session.userId,business,seriesId),
    ])
    if(!results[0]?.meta.changes)throw stale()
  } catch(error) {
    if(isConstraint(error,'UNIQUE constraint failed')) {
      const existing=await existingSeries()
      if(existing?.fingerprint===fingerprint)return seriesDetails(store,business,session,existing.id)
    }
    if(isConstraint(error,'appointment_') || isConstraint(error,'UNIQUE constraint failed'))throw stale()
    throw error
  }
  return seriesDetails(store,business,session,seriesId)
}

export async function seriesDetails(store:Store,business:string,session:Session,seriesId:string) {
  const view=operationalGuard(session,business,'appointment.read',{branch:query('s.branch_id')})
  const series=await store.first<{id:string;rule:string}>(query(
    'SELECT s.id,s.rule FROM booking_series s WHERE s.business_id=? AND s.id=? AND '+view.text,business,seriesId,...view.values))
  if(!series)throw unavailable()
  const occurrences=await store.list(query(
    'SELECT o.ordinal,a.id,a.starts_at AS start,a.status FROM booking_series_occurrences o'+
    ' JOIN booking_series s ON s.business_id=o.business_id AND s.id=o.series_id'+
    ' JOIN appointments a ON a.business_id=o.business_id AND a.id=o.appointment_id'+
    ' WHERE o.business_id=? AND o.series_id=? AND '+view.text+' ORDER BY o.ordinal',business,seriesId,...view.values))
  return {series,occurrences,created:true}
}

export async function cancelBookingSeries(store:Store,business:string,session:Session,seriesId:string) {
  const scope=operationalGuard(session,business,'appointment.cancel',{branch:query('s.branch_id')},true)
  const authority=query('EXISTS(SELECT 1 FROM booking_series s WHERE s.business_id=? AND s.id=? AND '+scope.text+')',
    business,seriesId,...scope.values)
  const due=query('a.business_id=? AND a.id IN(SELECT appointment_id FROM booking_series_occurrences WHERE business_id=? AND series_id=?)'+
    " AND a.status IN('pending','confirmed') AND a.starts_at>?",business,business,seriesId,Date.now())
  if(!await guardedWrite(store,{type:'appointment.series.cancelled',actor:session.userId,business},authority,gate=>[
    query('INSERT INTO appointment_events SELECT a.business_id,a.id,a.version+1,\'cancelled\',?,'+DB_NOW+
      ' FROM appointments a WHERE '+due.text+' AND '+gate.text,session.userId,...due.values,...gate.values),
    query("UPDATE appointments AS a SET status='cancelled',version=version+1 WHERE "+due.text+' AND '+gate.text,
      ...due.values,...gate.values),
  ]))throw unavailable()
  return seriesDetails(store,business,session,seriesId)
}


export async function authorizedBookingCatalog(store:Store,business:string,session:Session) {
  const permission=operationalGuard(session,business,'appointment.create',{branch:query('o.id')})
  const branches=await store.list<{id:string;name:string;timeZone:string}>(query(
    'SELECT o.id,b.display_name AS name,o.time_zone AS timeZone FROM operation_branches o JOIN branches b USING(business_id,id)'+
    ' WHERE o.business_id=? AND o.active=1 AND '+permission.text+' ORDER BY b.display_name LIMIT 50',business,...permission.values))
  if(!branches.length)throw unavailable()
  const scope=operationalGuard(session,business,'appointment.create',{branch:query('e.branch_id')})
  const rows=await store.list<{branchId:string;serviceId:string;staffId:string;serviceName:string;staffName:string;durationMinutes:number;questions:string}>(query(
    'SELECT e.branch_id AS branchId,e.service_id AS serviceId,e.staff_id AS staffId,s.name AS serviceName,t.name AS staffName,'+
    ' e.duration_minutes AS durationMinutes,s.questions FROM appointment_eligibility e JOIN operation_services s ON s.business_id=e.business_id AND s.id=e.service_id'+
    ' JOIN operation_staff t ON t.business_id=e.business_id AND t.id=e.staff_id WHERE e.business_id=? AND '+scope.text+
    ' ORDER BY e.branch_id,e.service_id,e.staff_id LIMIT 512',business,...scope.values))
  const staff=new Map<string,{id:string;name:string;branchIds:Set<string>;serviceIds:Set<string>}>()
  const services=new Map<string,{id:string;name:string;durationMinutes:number;questions:string[];branchIds:Set<string>}>()
  for(const row of rows) {
    const member=staff.get(row.staffId) ?? {id:row.staffId,name:row.staffName,branchIds:new Set<string>(),serviceIds:new Set<string>()}
    member.branchIds.add(row.branchId)
    member.serviceIds.add(row.serviceId)
    staff.set(member.id,member)
    const service=services.get(row.serviceId) ?? {id:row.serviceId,name:row.serviceName,durationMinutes:row.durationMinutes,
      questions:JSON.parse(row.questions) as string[],branchIds:new Set<string>()}
    service.branchIds.add(row.branchId)
    services.set(service.id,service)
  }
  return {branches,staff:[...staff.values()].map(row=>({...row,branchIds:[...row.branchIds],serviceIds:[...row.serviceIds]})),
    services:[...services.values()].map(row=>({...row,branchIds:[...row.branchIds]}))}
}

export async function authorizedBookingSlots(store:Store,business:string,session:Session,params:URLSearchParams) {
  const authority=operationalGuard(session,business,'appointment.create',{branch:query('?',id(params.get('branchId')))})
  if(!await store.first(query('SELECT 1 WHERE '+authority.text,...authority.values)))throw unavailable()
  return {slots:(await bookingSlots(store,business,params,authority)).slots.map(({staffId,start,end})=>({staffId,start,end}))}
}

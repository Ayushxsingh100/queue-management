import { bookingDay, bookingSlots } from './availability'
import { id, integer, items, text, invalid } from './operations-input'
import { workspaceGuard, workspaceReadGuard } from './profile'
import { and, DB_NOW, requireFresh, type Session } from '../identity/authority'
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
    load(`SELECT b.id,b.display_name AS name,o.time_zone AS timeZone FROM operation_branches o JOIN branches b USING(business_id,id)
      WHERE o.business_id=? AND o.active=1`),
    load(`SELECT s.id,s.name,s.duration_minutes AS durationMinutes,s.questions,
      (SELECT json_group_array(DISTINCT branch_id) FROM appointment_eligibility e WHERE e.business_id=s.business_id AND e.service_id=s.id) AS branchIds
      FROM operation_services s WHERE s.business_id=? AND EXISTS(
        SELECT 1 FROM appointment_eligibility e WHERE e.business_id=s.business_id AND e.service_id=s.id)`),
    load(`SELECT s.id,s.name,
      (SELECT json_group_array(DISTINCT branch_id) FROM appointment_eligibility e WHERE e.business_id=s.business_id AND e.staff_id=s.id) AS branchIds,
      (SELECT json_group_array(DISTINCT service_id) FROM appointment_eligibility e WHERE e.business_id=s.business_id AND e.staff_id=s.id) AS serviceIds
      FROM operation_staff s WHERE s.business_id=? AND EXISTS(
        SELECT 1 FROM appointment_eligibility e WHERE e.business_id=s.business_id AND e.staff_id=s.id)`),
  ])
  return {
    branches,
    services: services.map(s=>({...s,branchIds:JSON.parse(String(s.branchIds)),questions:JSON.parse(String(s.questions))})),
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

export async function createBooking(store: Store, business: string, data: Record<string,unknown>, requestKey: string, session?: Session) {
  if (session) requireFresh(session)
  if (!/^[a-zA-Z0-9-]{16,64}$/.test(requestKey) || !validSecret(data.guestKey)) return invalid()
  const authority = session ? workspaceGuard(session,business,'manager') : publicScope(business)
  const branchId=id(data.branchId), serviceId=id(data.serviceId), staffId=id(data.staffId)
  const start=integer(data.start,0,8_640_000_000_000_000)
  const name=text(data.customerName,120,true), contact=text(data.contact,200), notes=text(data.notes,1000)
  const answers=items(data.answers ?? [],10,value=>text(value,350))
  const secret=await digest(data.guestKey)
  const fingerprint=await digest(JSON.stringify([session?.userId ?? null,branchId,serviceId,staffId,start,name,contact,notes,answers,secret]))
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
  const service=await store.first<{questions:string}>(query('SELECT questions FROM operation_services WHERE business_id=? AND id=?',business,serviceId))
  if (!service || (JSON.parse(service.questions) as unknown[]).length !== answers.length) return invalid()
  const appointment=crypto.randomUUID()
  const inserted=query('EXISTS(SELECT 1 FROM appointments WHERE business_id=? AND id=?)',business,appointment)
  try {
    await store.batch([
      query(`INSERT INTO appointments(business_id,id,branch_id,service_id,staff_id,starts_at,ends_at,occupied_from,occupied_to,
        local_day,status,customer_name,contact,notes,answers_json,guest_digest,created_at)
        SELECT ?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?,?,${DB_NOW} WHERE ${gate.text}
          AND NOT EXISTS(SELECT 1 FROM booking_receipts WHERE business_id=? AND request_key=?)`,
        business,appointment,branchId,serviceId,staffId,start,slot.end,start-slot.before*minute,slot.end+slot.after*minute,
        localDay,name,contact,notes,JSON.stringify(answers),secret,...gate.values,business,requestKey),
      query(`INSERT INTO booking_receipts SELECT ?,?,?,? WHERE ${inserted.text}`,business,requestKey,fingerprint,appointment,...inserted.values),
      event(business,appointment,1,'pending',session?.userId ?? null,inserted),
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
  const authority=workspaceReadGuard(session,business,true)
  if (!await store.first(query(`SELECT 1 WHERE ${authority.text}`,...authority.values))) throw unavailable()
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
  const pass=await store.first<{id:string}>(query(`SELECT e.id FROM queue_entries e
    JOIN appointments a ON a.business_id=e.business_id AND a.id=e.appointment_id
    WHERE e.business_id=? AND e.appointment_id=? AND ${scope.text}`,String(_businessId),String(row.id),...scope.values))
  return {...safe,queuePassId:pass?.id}
}

export async function changeBooking(store: Store, scope: Query, operation: unknown, session?: Session) {
  if (session) requireFresh(session)
  if (operation!=='cancel' && (operation!=='confirm' || !session)) return invalid()
  const row=await read(store,scope)
  if (!row) throw unavailable()
  const business=String(row.businessId), appointment=String(row.id), next=Number(row.version)+1
  const status=operation==='cancel'?'cancelled':'confirmed'
  if (row.status===status) return bookingDetails(store,scope)
  const eligible=operation==='cancel'?"a.status IN ('pending','confirmed')":"a.status='pending'"
  const timeGuard = session ? '1' : `a.starts_at>${DB_NOW}`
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
  if (session) requireFresh(session)
  const row=await read(store,scope)
  if (!row) throw unavailable()
  const business=String(row.businessId), appointment=String(row.id), version=Number(row.version)
  const branchId=String(row.branchId), serviceId=String(row.serviceId)
  const staffId=data.staffId===undefined ? String(row.staffId) : id(data.staffId)
  const start=integer(data.start,0,8_640_000_000_000_000)
  const caller=session ? workspaceGuard(session,business,'manager') :
    query("EXISTS(SELECT 1 FROM businesses WHERE id=? AND status='active')",business)
  const {slot,gate,localDay}=await exactSlot(store,business,branchId,serviceId,staffId,start,caller,appointment)
  const allowed=and(scope,gate,query(`a.version=? AND a.status IN ('pending','confirmed') AND a.starts_at>${DB_NOW}`,version))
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

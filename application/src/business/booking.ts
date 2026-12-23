import { bookingDay, bookingSlots } from './availability'
import { directAppointmentProof } from './guest-provenance'
import { familyCustomerBookingScope } from './customer-family-authority'
import { attendanceStatus } from './appointment-workflows'
import { id, integer, items, text, invalid } from './operations-input'
import { appointmentGuard, operationalGuard } from './operational-permissions'
import { workspaceGuard } from './profile'
import { and, DB_NOW, guardedWrite, requireFresh, sessionGuard, type Session } from '../identity/authority'
import { recurrenceStarts } from '../domain/recurrence'
import { isConstraint } from '../identity/passkeys'
import { digest, Rejected, validSecret } from '../identity/protocol'
import { query, type Query, type Store } from '../persistence/d1/store'

import { dependentScope, schedulingAssert, schedulingAudit, schedulingSettings } from './scheduling'

const minute = 60000
const unavailable = () => new Rejected(404,'appointment_unavailable')
function operationalGuardForScheduling(session: Session | undefined, business: string, branch: string) {
  return session ? operationalGuard(session,business,'schedule.manage',{branch:query('?',branch)},true) : query('0')
}
const stale = () => new Rejected(409,'slot_unavailable')
const publicScope = (business: string) => query(`EXISTS(SELECT 1 FROM businesses b JOIN business_profiles p ON p.business_id=b.id
  WHERE b.id=? AND b.status='active' AND p.published=1)`,business)
const publicOpenScope = (business: string) => query(`EXISTS(SELECT 1 FROM businesses b JOIN business_profiles p ON p.business_id=b.id
  WHERE b.id=? AND b.status='active' AND p.published=1 AND coalesce(json_extract(p.profile_json,'$.operatingStatus'),'open')='open')`,business)

export async function publishedBusiness(store: Store, slug: string) {
  const row = await store.first<{id:string}>(query(`SELECT b.id FROM businesses b JOIN business_profiles p ON p.business_id=b.id
    WHERE b.slug=? AND b.status='active' AND p.published=1`,slug))
  if (!row) throw unavailable()
  return row.id
}

export async function catalog(store: Store, business: string, branchFilter?: string) {
  const scope = publicScope(business)
  const load = (sql: string) => store.list<Record<string,unknown>>(query(sql + ` AND ${scope.text} ORDER BY 2 LIMIT 50`,business,...scope.values))
  const today = new Date().toISOString().slice(0, 10)
  const horizon = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10)
  const [profileRow,branches,services,staff,revRow,departments] = await Promise.all([
    store.first<{ operatingStatus: string; profileJson: string }>(query(
      `SELECT coalesce(json_extract(profile_json,'$.operatingStatus'),'open') AS operatingStatus,profile_json AS profileJson
       FROM business_profiles WHERE business_id=? AND ${scope.text}`, business, ...scope.values)),
    load(`SELECT b.id,b.display_name AS name,o.time_zone AS timeZone,CASE WHEN pub.show_address=1 THEN o.address END AS address,
      json_extract(p.profile_json,'$.timezone') AS businessZone,coalesce(c.week,'[]') AS hours,coalesce(c.overrides,'[]') AS overrides
      FROM operation_branches o JOIN branches b USING(business_id,id)
      JOIN business_profiles p USING(business_id)
      LEFT JOIN operation_calendars c ON c.business_id=o.business_id AND c.scope='branch' AND c.branch_id=o.id
      LEFT JOIN assistant_branch_publication pub ON pub.business_id=o.business_id AND pub.branch_id=o.id
      WHERE o.business_id=? AND o.active=1`),
    load(`SELECT s.id,s.name,s.description,s.instructions,s.mode,s.duration_minutes AS durationMinutes,s.price_minor AS priceMinor,
      s.currency,s.questions,coalesce(x.aliases,'[]') AS aliases,c.name AS categoryName,
      EXISTS(SELECT 1 FROM entity_media em WHERE em.business_id=s.business_id AND em.kind='service' AND em.entity_id=s.id) AS hasPhoto,
      (SELECT json_group_array(DISTINCT branch_id) FROM appointment_eligibility e WHERE e.business_id=s.business_id AND e.service_id=s.id) AS branchIds
      FROM operation_services s
      LEFT JOIN operation_categories c ON c.business_id=s.business_id AND c.id=s.category_id
      LEFT JOIN assistant_service_aliases x ON x.business_id=s.business_id AND x.service_id=s.id
      WHERE s.business_id=? AND EXISTS(
        SELECT 1 FROM appointment_eligibility e WHERE e.business_id=s.business_id AND e.service_id=s.id)`),
    load(`SELECT s.id,s.name,s.designation,s.specialisations,s.experience_years AS experienceYears,s.availability_status AS availabilityStatus,
      EXISTS(SELECT 1 FROM entity_media em WHERE em.business_id=s.business_id AND em.kind='staff' AND em.entity_id=s.id AND em.visibility='public') AS hasPublicPhoto,
      (SELECT json_group_array(DISTINCT branch_id) FROM appointment_eligibility e WHERE e.business_id=s.business_id AND e.staff_id=s.id) AS branchIds,
      (SELECT json_group_array(DISTINCT service_id) FROM appointment_eligibility e WHERE e.business_id=s.business_id AND e.staff_id=s.id) AS serviceIds
      FROM operation_staff s WHERE s.business_id=? AND EXISTS(
        SELECT 1 FROM appointment_eligibility e WHERE e.business_id=s.business_id AND e.staff_id=s.id)`),
    store.first<{ version: number }>(query(`SELECT version FROM business_schedule_revision WHERE business_id=?`, business)),
    store.list<{ id: string; branchId: string; name: string }>(query(
      `SELECT id,branch_id AS branchId,name FROM operation_departments WHERE business_id=? AND active=1 AND ${scope.text} ORDER BY name LIMIT 40`,
      business, ...scope.values)),
  ])
  let profileData: Record<string, unknown>
  try { profileData = JSON.parse(profileRow?.profileJson ?? '{}') as Record<string, unknown> } catch { profileData = {} }
  const cleanBranch = branchFilter ? id(branchFilter) : undefined
  const scopedBranches = branches.filter(b => !cleanBranch || b.id === cleanBranch)
  if (cleanBranch && !scopedBranches.length) throw unavailable()
  return {
    operatingStatus: profileRow?.operatingStatus ?? 'open',
    scheduleRevision: revRow?.version ?? 0,
    branding: {
      name: typeof profileData.name === 'string' ? profileData.name : undefined,
      accentColor: typeof profileData.accentColor === 'string' ? profileData.accentColor : undefined,
      layout: typeof profileData.layout === 'string' ? profileData.layout : undefined,
      contact: profileData.publicContact === true && typeof profileData.phone === 'string' ? profileData.phone : undefined,
    },
    departments: departments.filter(d => !cleanBranch || d.branchId === cleanBranch),
    branches:scopedBranches.map(b=>{
      const overrides=JSON.parse(String(b.overrides)) as {date:string;windows:unknown[]}[]
      const closures=overrides.filter(o=>o.windows.length===0 && o.date>=today && o.date<=horizon).map(o=>o.date).sort()
      const rest = { ...b }
      delete rest.overrides
      return {...rest,hours:JSON.parse(String(b.hours)),closures}
    }),
    services: services.map(s=>({...s,id:String(s.id),name:String(s.name),hasPhoto:Boolean(s.hasPhoto),branchIds:JSON.parse(String(s.branchIds)),
      questions:JSON.parse(String(s.questions)),aliases:JSON.parse(String(s.aliases))}))
      .filter(s => !cleanBranch || s.branchIds.includes(cleanBranch)),
    staff: staff.map(s=>({...s,id:String(s.id),name:String(s.name),hasPublicPhoto:Boolean(s.hasPublicPhoto),specialisations:JSON.parse(String(s.specialisations)),
      branchIds:JSON.parse(String(s.branchIds)),serviceIds:JSON.parse(String(s.serviceIds))}))
      .filter(s => !cleanBranch || s.branchIds.includes(cleanBranch)),
  }
}

export async function publicSlots(store: Store, business: string, params: URLSearchParams) {
  const result = await bookingSlots(store,business,params,publicOpenScope(business))
  const revRow = await store.first<{ version: number }>(query(`SELECT version FROM business_schedule_revision WHERE business_id=?`, business))
  const settings=params.get('advanced')==='1' ? await schedulingSettings(store,business,id(params.get('branchId')),publicOpenScope(business)) : undefined
  return {scheduleRevision: revRow?.version ?? 0, automaticAllocation:Boolean(settings && settings.allocation!=='selected'),
    slots:result.slots.map(({staffId,start,end,branchZone})=>({staffId,start,end,
      ...(params.get('advanced')==='1' ? {timeZone:branchZone} : {})})),
    ...(result.nextCursor && params.get('advanced')==='1' ? {nextCursor:result.nextCursor} : {})}
}

export async function alternativeBookingSlots(store: Store, business: string, params: URLSearchParams) {
  const branch=id(params.get('branchId')), service=id(params.get('serviceId'))
  const after=params.get('branchCursor') ? id(params.get('branchCursor')) : ''
  const scope=publicOpenScope(business)
  const input=new URLSearchParams(params)
  input.set('advanced','1')
  input.delete('cursor')
  if ((await bookingSlots(store,business,input,scope)).slots.length) return {branches:[]}
  const branches=await store.list<{id:string;name:string;timeZone:string}>(query(
    'SELECT b.id,b.display_name AS name,o.time_zone AS timeZone FROM scheduling_branch_settings p'
    + ' JOIN branches b ON b.business_id=p.business_id AND b.id=p.branch_id'
    + ' JOIN operation_branches o ON o.business_id=b.business_id AND o.id=b.id'
    + ' JOIN operation_service_branches s ON s.business_id=b.business_id AND s.branch_id=b.id'
    + ' WHERE b.business_id=? AND b.id<>? AND b.id>? AND p.suggest_public=1 AND o.active=1 AND s.service_id=? AND '+scope.text
    + ' ORDER BY b.id LIMIT 3', business,branch,after,service,...scope.values))
  const suggestions=[]
  for (const alternative of branches.slice(0,2)) {
    const candidate = new URLSearchParams(input)
    candidate.set('branchId',alternative.id)
    candidate.delete('staffId')
    const {slots} = await bookingSlots(store,business,candidate,scope)
    if (slots.length) suggestions.push({...alternative,slots:slots.slice(0,5).map(({start,end,staffId})=>({start,end,staffId}))})
  }
  return {branches:suggestions,nextBranch:branches.length>2 ? branches[1]?.id : undefined}
}

async function automaticProvider(store: Store, business: string, branch: string, service: string, start: number, authority: Query) {
  const settings=await schedulingSettings(store,business,branch,authority)
  if (!settings || settings.allocation==='selected') throw stale()
  const params=new URLSearchParams({branchId:branch,serviceId:service,from:String(start),to:String(start+480*minute),advanced:'1'})
  const candidates=(await bookingSlots(store,business,params,authority)).slots.filter(slot=>slot.start===start)
  if (!candidates.length) throw stale()
  const state=await store.first<{version:number;lastStaffId:string}>(query(
    'SELECT version,last_staff_id AS lastStaffId FROM scheduling_allocation WHERE business_id=? AND branch_id=? AND service_id=?',business,branch,service))
  const ids=candidates.map(slot=>slot.staffId).sort()
  const next=ids.find(value=> value>(state?.lastStaffId ?? '')) ?? ids[0]!
  let staff=settings.allocation==='round-robin' ? next : ids[0]!
  if (settings.allocation==='workload') {
    const loads=await store.list<{staffId:string;minutes:number}>(query(
      'SELECT staff_id AS staffId,sum(ends_at-starts_at) AS minutes FROM appointments WHERE business_id=? AND branch_id=?'
      +' AND local_day=? AND status NOT IN (\'cancelled\',\'no-show\') AND staff_id IN (SELECT value FROM json_each(?))'
      +' GROUP BY staff_id',business,branch,bookingDay(candidates[0]!.branchZone,start),JSON.stringify(ids)))
    const byStaff=new Map(loads.map(row=>[row.staffId,row.minutes]))
    const least=Math.min(...ids.map(id=>byStaff.get(id)??0))
    const tied=ids.filter(id=>(byStaff.get(id)??0)===least)
    staff=tied.find(id=>id>(state?.lastStaffId??'')) ?? tied[0]!
  }
  const stateGate=query('coalesce((SELECT version FROM scheduling_allocation WHERE business_id=? AND branch_id=? AND service_id=?),0)=?'
    +' AND EXISTS(SELECT 1 FROM scheduling_branch_settings WHERE business_id=? AND branch_id=? AND allocation=?)',
  business,branch,service,state?.version ?? 0,business,branch,settings.allocation)
  const advance=query('INSERT INTO scheduling_allocation VALUES(?,?,?,?,1) ON CONFLICT(business_id,branch_id,service_id) '
    +'DO UPDATE SET last_staff_id=excluded.last_staff_id,version=scheduling_allocation.version+1',business,branch,service,staff)
  return { staff, gate:stateGate, advance }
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


export async function exactSlot(store: Store, business: string, branchId: string, serviceId: string,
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

export const verifiedWaitlistVacancy = `EXISTS(SELECT 1 FROM booking_vacancy_generations v
  WHERE v.business_id=a.business_id AND v.appointment_id=a.id AND v.generation=a.version
    AND v.state='available' AND v.branch_id=a.branch_id AND v.staff_id=a.staff_id AND v.starts_at=a.starts_at
    AND v.occupied_from=a.occupied_from AND v.occupied_to=a.occupied_to)`

export const vacantWaitlistCapacity = `NOT EXISTS(SELECT 1 FROM appointments rival
  WHERE rival.business_id=a.business_id AND rival.staff_id=a.staff_id
    AND rival.status IN ('pending','confirmed','checked-in','waiting','serving')
    AND rival.occupied_from<a.occupied_to AND rival.occupied_to>a.occupied_from)
  AND NOT EXISTS(SELECT 1 FROM scheduling_requirements r
    JOIN scheduling_claims c ON c.business_id=r.business_id AND c.resource_id=r.resource_id
    WHERE r.business_id=a.business_id AND r.branch_id=a.branch_id AND r.service_id=a.service_id
      AND c.occupied_from<a.occupied_to AND c.occupied_to>a.occupied_from)`

// The appointment alias supplies the actual UTC instant for the preferred window.
export const waitlistSlotScope = `EXISTS(SELECT 1 FROM appointment_eligibility e
  WHERE e.business_id=a.business_id AND e.branch_id=a.branch_id AND e.service_id=a.service_id AND e.staff_id=a.staff_id)
  AND NOT EXISTS(SELECT 1 FROM booking_waitlist_preferences p WHERE p.business_id=w.business_id AND p.waitlist_id=w.id
    AND ((p.staff_id IS NOT NULL AND p.staff_id<>a.staff_id) OR (p.local_day IS NOT NULL AND p.local_day<>a.local_day)
      OR (p.preferred_from IS NOT NULL AND (a.starts_at<p.preferred_from OR a.starts_at>=p.preferred_until))))
  AND ${verifiedWaitlistVacancy} AND ${vacantWaitlistCapacity}
  AND NOT EXISTS(SELECT 1 FROM restore_quarantine)`

export const waitlistRank = `max(min(2,CAST((${DB_NOW}-w.created_at)/86400000 AS INTEGER)),
  coalesce((SELECT z.tier FROM booking_waitlist_priorities z WHERE z.business_id=w.business_id AND z.waitlist_id=w.id),0)) DESC,
  w.created_at,w.id`

export async function createBooking(store: Store, business: string, data: Record<string,unknown>, requestKey: string, session?: Session,
  offer?:{ cancelledId:string; waitlistId:string; revision:number; expiresAt:number; attempt:string },review?:Query,
  customerDelegate=false,reviewReceipt?:(appointment:string)=>Query) {
  if (!/^[a-zA-Z0-9-]{16,64}$/.test(requestKey) || !validSecret(data.guestKey)) return invalid()
  const branchId=id(data.branchId), serviceId=id(data.serviceId)
  if (data.allocationMode !== undefined && data.allocationMode !== 'auto') return invalid()
  const automatic = data.allocationMode === 'auto' && !offer
  const selectedStaff=automatic ? 'automatic-provider' : id(data.staffId)
  const baseAuthority = session && !customerDelegate
    ? operationalGuard(session,business,'appointment.create',{branch:query('?',branchId)},true) : publicOpenScope(business)
  const start=integer(data.start,0,8_640_000_000_000_000)
  const dependent = data.dependentGrantId == null ? null : id(data.dependentGrantId)
  const group = data.groupCapacity == null ? null : integer(data.groupCapacity,1,50)
  const reason = data.overrideReason == null ? null : text(data.overrideReason,200,true)
  if ((dependent || group || reason) && (!session || offer) || (group && dependent) || (reason && automatic)) return invalid()
  if(customerDelegate && (!session || !dependent || group || reason || offer)) return invalid()
  if (reason || group) requireFresh(session!)
  const manager=operationalGuardForScheduling(session,business,branchId)
  const authority=and(baseAuthority,
    dependent && session ? customerDelegate
      ? familyCustomerBookingScope(business,branchId,dependent,session)
      : dependentScope(business,branchId,session.userId,dependent) : query('1'),
    (group || reason) && session ? and(manager,sessionGuard(session,true)) : query('1'),
    group ? query('EXISTS(SELECT 1 FROM operation_services WHERE business_id=? AND id=? AND price_minor=0)'
      +' AND EXISTS(SELECT 1 FROM scheduling_branch_settings WHERE business_id=? AND branch_id=?)',business,serviceId,business,branchId) : query('1'))
  const name=dependent ? null : text(data.customerName,120,true)
  const contact=dependent ? '' : text(data.contact,200)
  const notes=text(data.notes,1000)
  const beneficiary=query(`SELECT c.id,c.name FROM ${customerDelegate?'customer_family_grants':'scheduling_dependent_grants'} g JOIN crm_customers c
    ON c.business_id=g.business_id AND c.id=g.beneficiary_id
    WHERE g.business_id=? AND g.branch_id=? AND g.id=? AND g.actor_id=?`,
    business,branchId,dependent,session?.userId??null)
  const appointmentName=dependent ? query('(SELECT name FROM ('+beneficiary.text+'))',...beneficiary.values) : query('?',name)
  const answers=items(data.answers ?? [],10,value=>text(value,350))
  const secret=await digest(data.guestKey)
  const fingerprint=await digest(JSON.stringify([session?.userId ?? null,branchId,serviceId,selectedStaff,start,name,contact,notes,answers,secret,
    ...(offer ? [offer.cancelledId,offer.waitlistId] : []),
    ...(dependent || group || reason ? [dependent,group,reason] : []),...(customerDelegate?['customer-delegate']:[])]))
  const earlier = await replay(store,business,requestKey,fingerprint,authority)
  if (earlier) return earlier
  let selected: Awaited<ReturnType<typeof exactSlot>>
  let allocation: Awaited<ReturnType<typeof automaticProvider>> | undefined
  let staffId: string
  try {
    allocation=automatic ? await automaticProvider(store,business,branchId,serviceId,start,authority) : undefined
    staffId=allocation?.staff ?? selectedStaff
    selected=await exactSlot(store,business,branchId,serviceId,staffId,start,authority)
  }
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
    AND a.version=? AND o.expires_at=? AND w.created_at>${DB_NOW}-604800000 AND ${waitlistSlotScope}
    AND EXISTS(SELECT 1 FROM booking_waitlist_offer_receipts h WHERE h.business_id=o.business_id
      AND h.cancelled_id=o.cancelled_id AND h.generation=a.version AND h.attempt_id=? AND h.waitlist_id=o.waitlist_id
      AND h.expires_at=o.expires_at AND h.state='offered')
    AND NOT EXISTS(SELECT 1 FROM booking_waitlist_withdrawals x WHERE x.business_id=w.business_id AND x.waitlist_id=w.id)
    AND a.branch_id=? AND a.service_id=? AND a.staff_id=?)`,
    business,offer.cancelledId,offer.waitlistId,start,secret,offer.revision,offer.expiresAt,offer.attempt,branchId,serviceId,staffId))
    : and(gate,allocation?.gate??query('1'),review??query('1'))
  const service=await store.first<{questions:string}>(query('SELECT questions FROM operation_services WHERE business_id=? AND id=?',business,serviceId))
  if (!service || (JSON.parse(service.questions) as unknown[]).length !== answers.length) return invalid()
  const appointment=crypto.randomUUID()
  const inserted=query('EXISTS(SELECT 1 FROM appointments WHERE business_id=? AND id=?)',business,appointment)
  try {
    await store.batch([
      ...(offer ? [query('INSERT INTO booking_vacancy_acceptance_gate VALUES(?,?,?,?)',
        business,offer.cancelledId,offer.revision,appointment)] : []),
      query(`INSERT INTO appointments(business_id,id,branch_id,service_id,staff_id,starts_at,ends_at,occupied_from,occupied_to,
        local_day,status,customer_name,contact,notes,answers_json,guest_digest,created_at)
        SELECT ?,?,?,?,?,?,?,?,?,?,coalesce((SELECT CASE approval WHEN 'automatic' THEN 'confirmed' ELSE 'pending' END
          FROM booking_branch_policy WHERE business_id=? AND branch_id=?),'pending'),${appointmentName.text},?,?,?,?,${DB_NOW} WHERE ${commit.text}
          AND NOT EXISTS(SELECT 1 FROM booking_receipts WHERE business_id=? AND request_key=?)`,
        business,appointment,branchId,serviceId,staffId,start,slot.end,start-slot.before*minute,slot.end+slot.after*minute,
        localDay,business,branchId,...appointmentName.values,contact,notes,JSON.stringify(answers),secret,...commit.values,business,requestKey),
      schedulingAssert(inserted),
      ...(allocation ? [allocation.advance] : []),
      ...(group ? [query('INSERT INTO scheduling_groups VALUES(?,?,?)',business,appointment,group)] : []),
      ...(dependent && session ? [customerDelegate ? query(`INSERT INTO customer_family_bookings
        SELECT ?,?,?,?,?,id FROM (${beneficiary.text})`,business,appointment,branchId,dependent,session.userId,...beneficiary.values) :
        query('INSERT INTO scheduling_dependent_bookings(business_id,appointment_id,grant_id,actor_id,beneficiary_id)'
          +' SELECT ?,?,?,?,id FROM ('+beneficiary.text+')',business,appointment,dependent,session.userId,...beneficiary.values),
        schedulingAssert(query('EXISTS(SELECT 1 FROM dependent_appointment_provenance WHERE business_id=? AND appointment_id=?)',business,appointment)),
        schedulingAudit('scheduling.dependent.booking',session,business,appointment)] : []),
      ...(reason && session ? [query('INSERT INTO scheduling_overrides VALUES(?,?,?,?)',business,appointment,session.userId,reason),
        schedulingAudit('scheduling.allocation.override',session,business,appointment)] : []),
      ...(offer ? [query('UPDATE booking_waitlist_offers SET accepted_id=? WHERE business_id=? AND cancelled_id=? AND waitlist_id=? AND '+inserted.text,
        appointment,business,offer.cancelledId,offer.waitlistId,...inserted.values)] : []),
      query(`INSERT INTO booking_receipts SELECT ?,?,?,? WHERE ${inserted.text}`,business,requestKey,fingerprint,appointment,...inserted.values),
      ...(reviewReceipt ? [reviewReceipt(appointment),schedulingAssert(query('changes()=1'))] : []),
      query(`INSERT INTO appointment_events SELECT business_id,id,version,status,?,${DB_NOW}
        FROM appointments WHERE business_id=? AND id=?`,customerDelegate?null:session?.userId??null,business,appointment),
      ...(offer ? [query('DELETE FROM booking_vacancy_acceptance_gate WHERE business_id=? AND appointment_id=?',business,appointment)] : []),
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

export async function listBookings(store: Store, business: string, session: Session, params?: URLSearchParams) {
  const authority=appointmentGuard(session,business,'appointment.read')
  const entry=operationalGuard(session,business,'appointment.read',{branch:query('a.id')})
  if (!await store.first(query(`SELECT 1 FROM operation_branches a WHERE a.business_id=? AND ${entry.text} LIMIT 1`,
    business,...entry.values))) throw unavailable()
  const rawBefore = params?.get('before')
  const before = rawBefore !== null && rawBefore !== '' ? integer(Number(rawBefore), 0, 8_640_000_000_000_000) : null
  const rawLimit = params?.get('limit')
  const limit = rawLimit !== null && rawLimit !== '' ? integer(Number(rawLimit), 1, 50) : 50
  const rows = await store.list<Record<string, unknown>>(query(`${projection},a.customer_name AS customerName,a.notes,a.answers_json AS answersJson,
    ${attendanceStatus} AS attendanceStatus,
    (SELECT d.delay_minutes FROM appointment_delays d WHERE d.business_id=a.business_id AND d.appointment_id=a.id) AS delayMinutes,
    (SELECT d.note FROM appointment_delays d WHERE d.business_id=a.business_id AND d.appointment_id=a.id) AS delayNote,
    (SELECT max(ev.at) FROM appointment_events ev WHERE ev.business_id=a.business_id AND ev.appointment_id=a.id AND ev.status='checked-in') AS checkedInAt ${joins}
    WHERE a.business_id=? AND (? IS NULL OR a.starts_at<?) AND ${authority.text}
    ORDER BY a.starts_at DESC,a.id LIMIT ?`, business, before, before, ...authority.values, limit + 1))
  const hasMore = rows.length > limit
  const appointments = rows.slice(0, limit).map(({ answersJson, ...rest }) => ({
    ...rest,
    answers: typeof answersJson === 'string' ? JSON.parse(answersJson) : [],
  }))
  return {
    appointments,
    nextBefore: hasMore ? (appointments.at(-1) as { start?: number } | undefined)?.start : undefined,
  }
}

export async function guestScope(id: string, token: string | undefined) {
  if (!validSecret(token)) throw unavailable()
  return query(`a.id=? AND a.guest_digest=? AND ${directAppointmentProof}
    AND NOT EXISTS(SELECT 1 FROM restore_quarantine) AND EXISTS(
    SELECT 1 FROM businesses t WHERE t.id=a.business_id AND t.status='active')
    AND NOT EXISTS(SELECT 1 FROM guest_credential_states gs
      WHERE gs.business_id=a.business_id AND (gs.legacy_proof_revoked=1 OR gs.fully_revoked=1)
        AND ((gs.kind='appointment' AND gs.visit_id=a.id)
          OR EXISTS(SELECT 1 FROM queue_entries qe WHERE qe.business_id=a.business_id AND qe.appointment_id=a.id
            AND gs.kind='queue' AND gs.visit_id=qe.id)))
    AND NOT EXISTS(SELECT 1 FROM guest_credential_families gf
      WHERE gf.business_id=a.business_id AND gf.family_kind='appointment' AND gf.family_visit_id=a.id
        AND (gf.legacy_proof_revoked=1 OR gf.fully_revoked=1))`, id, await digest(token))
}

export async function bookingDetails(store: Store, scope: Query) {
  const row=await read(store,scope,`,a.notes,a.answers_json AS answersJson,${attendanceStatus} AS attendanceStatus`)
  if (!row) throw unavailable()
  const {businessId: _businessId,answersJson,...safe} = row
  const queue=await store.first<{passId:string|null;checkInWindow:number|null;checkedInAt:number|null;delayMinutes:number|null}>(query(`
    SELECT (SELECT e.id FROM queue_entries e WHERE e.business_id=a.business_id AND e.appointment_id=a.id) AS passId,
      (SELECT coalesce(p.arrival_minutes,30) FROM queue_lanes l LEFT JOIN queue_lane_policies p
        ON p.business_id=l.business_id AND p.lane_id=l.id WHERE l.business_id=a.business_id AND l.branch_id=a.branch_id
        AND (l.service_id IS NULL OR l.service_id=a.service_id) AND (l.staff_id IS NULL OR l.staff_id=a.staff_id) AND l.status<>'closed'
        ORDER BY (l.service_id IS NOT NULL) DESC,(l.staff_id IS NOT NULL) DESC,l.id LIMIT 1) AS checkInWindow,
      (SELECT max(ev.at) FROM appointment_events ev WHERE ev.business_id=a.business_id AND ev.appointment_id=a.id AND ev.status='checked-in') AS checkedInAt,
      d.delay_minutes AS delayMinutes
    FROM appointments a LEFT JOIN appointment_delays d ON d.business_id=a.business_id AND d.appointment_id=a.id
    WHERE a.business_id=? AND a.id=? AND ${scope.text}`,String(_businessId),String(row.id),...scope.values))
  return {
    ...safe,
    answers: typeof answersJson === 'string' ? JSON.parse(answersJson) : [],
    queuePassId:queue?.passId ?? undefined,
    checkInWindow:queue?.checkInWindow ?? null,
    checkedInAt:queue?.checkedInAt ?? null,
    checkedIn: Boolean(queue?.checkedInAt || queue?.passId),
    delayMinutes: queue?.delayMinutes ?? 0,
  }
}

export async function delayBooking(
  store: Store,
  business: string,
  session: Session,
  appointmentId: string,
  input: Record<string, unknown>,
) {
  requireFresh(session)
  const delayMinutes = integer(input.delayMinutes, 0, 240)
  const note = text(input.note, 200)
  const scope = and(
    query(`a.business_id=? AND a.id=? AND a.status IN ('pending','confirmed','checked-in','waiting')`, business, appointmentId),
    appointmentGuard(session, business, 'appointment.reschedule'),
  )
  const appt = await store.first<{ id: string; customerName: string }>(query(
    `SELECT a.id,a.customer_name AS customerName FROM appointments a WHERE ${scope.text}`, ...scope.values))
  if (!appt) throw unavailable()
  const ok = await guardedWrite(
    store,
    { type: 'appointment.delayed', actor: session.userId, business },
    query(`EXISTS(SELECT 1 FROM appointments a WHERE ${scope.text})`, ...scope.values),
    approved => [
      query(`INSERT INTO appointment_delays(business_id,appointment_id,delay_minutes,note,updated_by,updated_at)
        SELECT ?,?,?,?,?,${DB_NOW} WHERE ${approved.text}
        ON CONFLICT(business_id,appointment_id) DO UPDATE SET
          delay_minutes=excluded.delay_minutes,note=excluded.note,updated_by=excluded.updated_by,updated_at=excluded.updated_at`,
      business, appointmentId, delayMinutes, note, session.userId, ...approved.values),
      query(`INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,due_at,created_at)
        SELECT p.business_id,p.kind,p.visit_id,'appointment-delay:'||d.updated_at,'queue_delayed',${DB_NOW},${DB_NOW}
        FROM communication_preferences p JOIN appointment_delays d ON d.business_id=p.business_id AND d.appointment_id=p.visit_id
        WHERE p.business_id=? AND p.kind='appointment' AND p.visit_id=? AND p.enabled=1 AND d.delay_minutes>0
          AND ${approved.text} AND NOT EXISTS(SELECT 1 FROM restore_quarantine) ON CONFLICT DO NOTHING`,
      business,appointmentId,...approved.values),
    ],
  )
  if (!ok) throw stale()
  return { appointmentId, delayMinutes, note }
}

export const appointmentArrivalElapsed=`a.starts_at < ${DB_NOW}-60000*coalesce((SELECT max(coalesce(p.late_minutes,15))
  FROM queue_lanes l LEFT JOIN queue_lane_policies p ON p.business_id=l.business_id AND p.lane_id=l.id
  WHERE l.business_id=a.business_id AND l.branch_id=a.branch_id AND (l.staff_id IS NULL OR l.staff_id=a.staff_id)
  AND (l.service_id IS NULL OR l.service_id=a.service_id)),15)`

export interface BookingActionAuthority {
  gate: Query
  receipt: Query
}

export async function changeBooking(store: Store, scope: Query, operation: unknown, session?: Session,action?:BookingActionAuthority) {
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
  const writeScope=action ? and(scope,action.gate) : scope
  const results=await store.batch([
    query(`UPDATE appointments AS a SET status=?,version=version+1 WHERE ${writeScope.text} AND a.version=? AND ${eligible} AND ${timeGuard}`,
      status,...writeScope.values,next-1),
    event(business,appointment,next,status,session?.userId ?? null,committed),
    ...(action ? [action.receipt,schedulingAssert(query('changes()=1'))] : []),
  ]).catch((error:unknown)=>{
    if(action && isConstraint(error,'appointment_')) throw new Rejected(409,'appointment_change_unavailable')
    throw error
  })
  if (!results[1]?.meta.changes) throw new Rejected(409,'appointment_change_unavailable')
  return bookingDetails(store,scope)
}

export async function rescheduleBooking(store: Store, scope: Query, data: Record<string,unknown>, session?: Session,action?:BookingActionAuthority) {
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
  const allowed=and(scope,gate,action?.gate ?? query('1'),
    query(`a.version=? AND a.status IN ('pending','confirmed') AND a.starts_at>${DB_NOW}+${cutoff}`,version))
  const applied=query(`changes()=1 AND EXISTS(SELECT 1 FROM appointments WHERE business_id=? AND id=? AND version=?)`,
    business,appointment,version+1)
  const update=query(`UPDATE appointments AS a SET staff_id=?,starts_at=?,ends_at=?,occupied_from=?,occupied_to=?,local_day=?,
    version=version+1 WHERE ${allowed.text}`,staffId,start,slot.end,start-slot.before*minute,slot.end+slot.after*minute,localDay,...allowed.values)
  try {
    await store.batch([update,schedulingAssert(applied),
      event(business,appointment,version+1,String(row.status),session?.userId ?? null,query('1')),
      ...(action ? [action.receipt,schedulingAssert(query('changes()=1'))] : [])])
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

async function seriesCore(
  store: Store,
  business: string,
  data: Record<string, unknown>,
  key: string,
  session?: Session,
) {
  const branch = id(data.branchId), service = id(data.serviceId), staff = id(data.staffId)
  const rule = data.rule
  if (rule !== 'weekly' && rule !== 'fortnightly' && rule !== 'monthly' && rule !== 'custom') return invalid()
  const maxCount = session ? 8 : 4
  const preview = data.preview === true
  if (!preview && (!/^[a-zA-Z0-9-]{16,64}$/.test(key) || !validSecret(data.guestKey))) return invalid()
  const scope = session
    ? operationalGuard(session, business, 'appointment.create', { branch: query('?', branch) }, true)
    : publicOpenScope(business)
  const setup = await store.first<{ zone: string; questions: string; version: number }>(query(
    'SELECT b.time_zone AS zone,s.questions,coalesce(r.version,0) AS version FROM operation_branches b' +
    ' JOIN operation_services s ON s.business_id=b.business_id AND s.id=?' +
    ' LEFT JOIN business_schedule_revision r ON r.business_id=b.business_id WHERE b.business_id=? AND b.id=? AND ' + scope.text,
    service, business, branch, ...scope.values))
  if (!setup) throw unavailable()

  let dates: (number | null)[]
  if (rule === 'custom') {
    const customDates = items(data.dates, maxCount, v => integer(v, 0, 8_640_000_000_000_000))
    if (customDates.length < 2 || new Set(customDates).size !== customDates.length) return invalid()
    dates = [...customDates].sort((a, b) => a - b)
  } else {
    const first = integer(data.start, 0, 8_640_000_000_000_000)
    const count = integer(data.count, 2, maxCount)
    dates = recurrenceStarts(first, setup.zone, rule, count)
  }

  const name = preview ? '' : text(data.customerName, 120, true)
  const contact = text(data.contact, 200)
  const notes = text(data.notes, 1000)
  const answers = items(data.answers ?? [], 10, value => text(value, 350))
  if (!preview && (JSON.parse(setup.questions) as unknown[]).length !== answers.length) return invalid()
  const secret = preview ? '' : await digest(String(data.guestKey))
  const fingerprint = await digest(JSON.stringify([session?.userId ?? null, branch, service, staff, dates, rule, name, contact, notes, answers, secret]))
  const existingSeries = () => store.first<{ id: string; fingerprint: string }>(query(
    'SELECT id,fingerprint FROM booking_series WHERE business_id=? AND request_key=? AND ' + scope.text, business, key, ...scope.values))
  const previous = preview ? undefined : await existingSeries()
  if (previous) {
    if (previous.fingerprint !== fingerprint) throw stale()
    return seriesDetailsFor(store, business, previous.id, scope)
  }

  const slots: (Awaited<ReturnType<typeof bookingSlots>>['slots'][number] | undefined)[] = []
  for (const start of dates) {
    if (start === null || start < Date.now()) { slots.push(undefined); continue }
    const found = await bookingSlots(store, business, new URLSearchParams({
      branchId: branch, serviceId: service, staffId: staff, from: String(start), to: String(start + 480 * minute),
    }), scope)
    const candidateSlot = found.slots.find(slot => slot.start === start)
    const overlapsBatch = candidateSlot && slots.some(prev =>
      prev && (candidateSlot.start - candidateSlot.before * minute) < (prev.end + prev.after * minute) &&
      (prev.start - prev.before * minute) < (candidateSlot.end + candidateSlot.after * minute))
    slots.push(overlapsBatch ? undefined : candidateSlot)
  }
  if (preview || slots.some(slot => !slot)) {
    return { occurrences: dates.map((start, index) => ({ start, available: Boolean(slots[index]) })), created: false }
  }
  const seriesId = crypto.randomUUID()
  const payload = slots.flatMap((slot, index) => slot ? [{
    id: crypto.randomUUID(), ordinal: index + 1, start: slot.start, end: slot.end,
    from: slot.start - slot.before * minute, to: slot.end + slot.after * minute,
    day: bookingDay(setup.zone, slot.start), notice: slot.notice * minute, advance: slot.advance * minute,
  }] : [])
  const staged = JSON.stringify(payload)
  const seriesExists = query('EXISTS(SELECT 1 FROM booking_series WHERE business_id=? AND id=?)', business, seriesId)
  const fields = (field: string) => "json_extract(j.value,'$." + field + "')"
  const gate = and(scope, query('coalesce((SELECT version FROM business_schedule_revision WHERE business_id=?),0)=?' +
    ' AND NOT EXISTS(SELECT 1 FROM json_each(?) j WHERE ' + fields('start') + '<' + DB_NOW + '+' + fields('notice') +
    ' OR ' + fields('start') + '>' + DB_NOW + '+' + fields('advance') + ')', business, setup.version, staged))
  try {
    const results = await store.batch([
      query('INSERT INTO booking_series SELECT ?,?,?,?,?,?,' + DB_NOW + ' WHERE ' + gate.text,
        business, seriesId, branch, rule, key, fingerprint, ...gate.values),
      query('INSERT INTO appointments(business_id,id,branch_id,service_id,staff_id,starts_at,ends_at,occupied_from,occupied_to,' +
        ' local_day,status,customer_name,contact,notes,answers_json,guest_digest,created_at)' +
        ' SELECT ?,' + fields('id') + ',?,?,?,' + ['start', 'end', 'from', 'to', 'day'].map(fields).join(',') +
        ",coalesce((SELECT CASE approval WHEN 'automatic' THEN 'confirmed' ELSE 'pending' END FROM booking_branch_policy" +
        " WHERE business_id=? AND branch_id=?),'pending'),?,?,?,?,?," + DB_NOW + ' FROM json_each(?) j WHERE ' + seriesExists.text,
        business, branch, service, staff, business, branch, name, contact, notes, JSON.stringify(answers), secret, staged, ...seriesExists.values),
      query('INSERT INTO booking_series_occurrences SELECT ?,?,' + fields('id') + ',' + fields('ordinal') +
        ' FROM json_each(?) j WHERE ' + seriesExists.text, business, seriesId, staged, ...seriesExists.values),
      query('INSERT INTO appointment_events SELECT a.business_id,a.id,a.version,a.status,?,' + DB_NOW +
        ' FROM appointments a JOIN booking_series_occurrences o ON o.business_id=a.business_id AND o.appointment_id=a.id' +
        ' WHERE o.business_id=? AND o.series_id=?', session?.userId ?? null, business, seriesId),
    ])
    if (!results[0]?.meta.changes) throw stale()
  } catch (error) {
    if (isConstraint(error, 'UNIQUE constraint failed')) {
      const existing = await existingSeries()
      if (existing?.fingerprint === fingerprint) return seriesDetailsFor(store, business, existing.id, scope)
    }
    if (isConstraint(error, 'appointment_') || isConstraint(error, 'UNIQUE constraint failed')) throw stale()
    throw error
  }
  return seriesDetailsFor(store, business, seriesId, scope)
}

export async function recurringBooking(store: Store, business: string, session: Session, data: Record<string, unknown>, key: string) {
  return seriesCore(store, business, data, key, session)
}

export async function publicRecurringBooking(store: Store, business: string, data: Record<string, unknown>, key: string) {
  return seriesCore(store, business, data, key)
}

async function seriesDetailsFor(store: Store, business: string, seriesId: string, view: Query) {
  const series = await store.first<{ id: string; rule: string }>(query(
    'SELECT s.id,s.rule FROM booking_series s WHERE s.business_id=? AND s.id=? AND ' + view.text, business, seriesId, ...view.values))
  if (!series) throw unavailable()
  const occurrences = await store.list(query(
    'SELECT o.ordinal,a.id,a.starts_at AS start,a.ends_at AS "end",a.status,a.version FROM booking_series_occurrences o' +
    ' JOIN booking_series s ON s.business_id=o.business_id AND s.id=o.series_id' +
    ' JOIN appointments a ON a.business_id=o.business_id AND a.id=o.appointment_id' +
    ' WHERE o.business_id=? AND o.series_id=? AND ' + view.text + ' ORDER BY o.ordinal', business, seriesId, ...view.values))
  return { series, occurrences, created: true }
}

export async function seriesDetails(store: Store, business: string, session: Session, seriesId: string) {
  const view = operationalGuard(session, business, 'appointment.read', { branch: query('s.branch_id') })
  return seriesDetailsFor(store, business, seriesId, view)
}

export async function rescheduleBookingSeries(
  store: Store,
  business: string,
  session: Session,
  seriesId: string,
  data: Record<string, unknown>,
) {
  requireFresh(session)
  const shiftMinutes = integer(data.shiftMinutes, -43200, 43200)
  if (shiftMinutes === 0) return invalid()
  const preview = data.preview === true
  const scope = operationalGuard(session, business, 'appointment.reschedule', { branch: query('s.branch_id') }, true)
  const revision = await store.first<{ version: number }>(query('SELECT version FROM business_schedule_revision WHERE business_id=?', business))
  const rows = await store.list<{
    id: string; branchId: string; serviceId: string; staffId: string; start: number; status: string; version: number; zone: string
  }>(query(
    `SELECT a.id,a.branch_id AS branchId,a.service_id AS serviceId,a.staff_id AS staffId,a.starts_at AS start,
       a.status,a.version,ob.time_zone AS zone
     FROM booking_series_occurrences o
     JOIN booking_series s ON s.business_id=o.business_id AND s.id=o.series_id
     JOIN appointments a ON a.business_id=o.business_id AND a.id=o.appointment_id
     JOIN operation_branches ob ON ob.business_id=a.business_id AND ob.id=a.branch_id
     WHERE o.business_id=? AND o.series_id=? AND a.status IN ('pending','confirmed') AND a.starts_at>${DB_NOW}
       AND ${scope.text} ORDER BY o.ordinal`, business, seriesId, ...scope.values))
  if (!rows.length) throw unavailable()

  const checks: {
    row: typeof rows[number]; newStart: number; slot?: Awaited<ReturnType<typeof bookingSlots>>['slots'][number]
  }[] = []
  for (const row of rows) {
    const newStart = row.start + shiftMinutes * minute
    if (newStart <= Date.now()) { checks.push({ row, newStart }); continue }
    const found = await bookingSlots(store, business, new URLSearchParams({
      branchId: row.branchId, serviceId: row.serviceId, staffId: row.staffId,
      from: String(newStart), to: String(newStart + 480 * minute),
    }), scope, row.id)
    const slot = found.slots.find(item => item.start === newStart)
    checks.push({ row, newStart, slot })
  }
  if (preview || checks.some(c => !c.slot)) {
    return {
      updated: false,
      occurrences: checks.map(c => ({ appointmentId: c.row.id, oldStart: c.row.start, newStart: c.newStart, available: Boolean(c.slot) })),
    }
  }
  const authority = and(
    scope,
    query(`EXISTS(SELECT 1 FROM booking_series s WHERE s.business_id=? AND s.id=? AND ${scope.text})`, business, seriesId, ...scope.values),
    query(`coalesce((SELECT version FROM business_schedule_revision WHERE business_id=?),0)=?`, business, revision?.version ?? 0),
    ...checks.map(c => query(
      `EXISTS(SELECT 1 FROM appointments a WHERE a.business_id=? AND a.id=? AND a.version=? AND a.status=?)`,
      business, c.row.id, c.row.version, c.row.status)),
  )
  try {
    const committed = await guardedWrite(store, { type: 'appointment.series.rescheduled', actor: session.userId, business }, authority, gate =>
      checks.flatMap(c => {
        const s = c.slot!
        const localDay = bookingDay(c.row.zone, c.newStart)
        return [
          query(`UPDATE appointments AS a SET starts_at=?,ends_at=?,occupied_from=?,occupied_to=?,local_day=?,version=version+1
            WHERE a.business_id=? AND a.id=? AND a.version=? AND ${gate.text}`,
          c.newStart, s.end, c.newStart - s.before * minute, s.end + s.after * minute, localDay,
          business, c.row.id, c.row.version, ...gate.values),
          query(`INSERT INTO appointment_events SELECT ?,?,?,?, ?,${DB_NOW}
            WHERE EXISTS(SELECT 1 FROM appointments a WHERE a.business_id=? AND a.id=? AND a.version=?)`,
          business, c.row.id, c.row.version + 1, c.row.status, session.userId, business, c.row.id, c.row.version + 1),
        ]
      }),
    )
    if (!committed) throw stale()
  } catch (error) {
    if (isConstraint(error, 'appointment_')) throw stale()
    throw error
  }
  return { ...(await seriesDetails(store, business, session, seriesId)), updated: true }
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
  const {slots,nextCursor}=await bookingSlots(store,business,params,authority)
  const settings=params.get('advanced')==='1' ? await schedulingSettings(store,business,id(params.get('branchId')),authority) : undefined
  return {slots:slots.map(({staffId,start,end})=>({staffId,start,end})),nextCursor,
    automaticAllocation:Boolean(settings && settings.allocation!=='selected'),advancedScheduling:Boolean(settings)}
}

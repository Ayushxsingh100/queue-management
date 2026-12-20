import { findAvailability, type Calendar, type CivilWindow, type InstantRange, type WeeklyWindow } from '../domain/availability'
import { type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Query, type Store } from '../persistence/d1/store'
import { id, invalid } from './operations-input'
import { workspaceReadGuard } from './profile'

const DAY = 86_400_000
type Capacity = { staffId: string; branchZone: string; businessZone: string; duration: number; before: number;
  after: number; notice: number; advance: number; dailyLimit: number | null; staffDailyLimit: number | null }
type Rule = { scope: 'business' | 'branch' | 'staff'; staffId: string | null;
  week: string; blocked: string; overrides: string }

export async function availability(store: Store, session: Session, business: string, search: URLSearchParams) {
  const scope = workspaceReadGuard(session,business,true)
  const access = await store.first(query(`SELECT 1 WHERE ${scope.text}`,...scope.values))
  if (!access) throw new Rejected(404,'workspace_unavailable')
  return {slots: (await bookingSlots(store,business,search,scope)).slots.map(({staffId,start,end})=>({staffId,start,end}))}
}

export async function bookingSlots(store: Store, business: string, search: URLSearchParams, scope: Query, except?: string) {
  const branch = id(search.get('branchId')), service = id(search.get('serviceId'))
  const filter = search.get('staffId') ? id(search.get('staffId')) : null
  const advanced = search.get('advanced') === '1'
  const cursor = advanced ? search.get('cursor') : null
  const match = cursor?.match(/^(\d+):([a-z0-9-]{1,64})$/)
  if (cursor && !match) return invalid()
  const from = Number(search.get('from')), to = Number(search.get('to'))
  const after = match ? Number(match[1]) : from
  if (!Number.isSafeInteger(after) || after < from || after >= to) return invalid()
  const now = Date.now()
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < now - DAY ||
      to <= from || to - from > (advanced ? 14 : 7) * DAY || to > now + 367 * DAY) return invalid()
  const eligible = await store.list<Capacity>(query(`
    SELECT st.id AS staffId,b.time_zone AS branchZone,coalesce(json_extract(p.profile_json,'$.timezone'),'UTC') AS businessZone,
      sv.duration_minutes AS duration,sv.before_minutes AS before,sv.after_minutes AS after,sv.notice_minutes AS notice,
      sv.advance_minutes AS advance,sv.daily_limit AS dailyLimit,st.daily_booking_limit AS staffDailyLimit
    FROM operation_services sv JOIN operation_service_branches sb
      ON sb.business_id=sv.business_id AND sb.service_id=sv.id
    JOIN operation_branches b ON b.business_id=sb.business_id AND b.id=sb.branch_id
    JOIN operation_service_staff ss ON ss.business_id=sv.business_id AND ss.service_id=sv.id
    JOIN operation_staff st ON st.business_id=ss.business_id AND st.id=ss.staff_id
    JOIN operation_staff_branches a ON a.business_id=st.business_id AND a.staff_id=st.id AND a.branch_id=b.id
    JOIN business_profiles p ON p.business_id=sv.business_id
    LEFT JOIN operation_categories cat ON cat.business_id=sv.business_id AND cat.id=sv.category_id
    WHERE sv.business_id=? AND sv.id=? AND b.id=? AND (? IS NULL OR st.id=?)
      AND b.active=1 AND st.active=1 AND sv.active=1 AND sv.mode<>'walk-in'
      AND coalesce(cat.active,1)=1 AND ${scope.text}
      AND (st.user_id IS NULL OR EXISTS(SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id
        WHERE m.business_id=st.business_id AND m.user_id=st.user_id AND m.status='active' AND u.status='active'))
    ORDER BY st.id LIMIT ?`,business,service,branch,filter,filter,...scope.values,advanced ? 32 : 16))
  if (advanced && !filter && eligible.length === 32) throw new Rejected(409,'availability_choose_provider')
  if (!eligible.length) return {slots:[],nextCursor:undefined}
  const plan=await store.first<{limit:number;effective:number;existingDate:string|null}>(query(`
    SELECT e.booking_limit AS "limit",e.effective,
      (SELECT local_day FROM appointments WHERE business_id=e.business_id AND id=?) AS existingDate
    FROM platform_entitlements e WHERE e.business_id=? AND ${scope.text}`,except??null,business,...scope.values))
  if (plan && !plan.effective && !plan.existingDate) return {slots:[],nextCursor:undefined}
  const [rules, serviceRule, approvedLeaves] = await Promise.all([
    store.list<Rule>(query(`
      SELECT scope,staff_id AS staffId,week,overrides,blocked FROM operation_calendars WHERE business_id=?
        AND (scope='business' OR branch_id=? OR staff_id IN(SELECT value FROM json_each(?))) AND ${scope.text}`,
      business,branch,JSON.stringify(eligible.map(staff=>staff.staffId)),...scope.values)),
    store.first<{ timeZone: string; weeklyJson: string; overridesJson: string }>(query(`
      SELECT time_zone AS timeZone,weekly_json AS weeklyJson,overrides_json AS overridesJson
      FROM service_calendars WHERE business_id=? AND service_id=? AND ${scope.text}`,
      business, service, ...scope.values)),
    store.list<{ staffId: string; start: number; end: number }>(query(`
      SELECT staff_id AS staffId,starts_at AS start,ends_at AS end FROM staff_leave_requests
      WHERE business_id=? AND status='approved' AND staff_id IN(SELECT value FROM json_each(?))
        AND starts_at<? AND ends_at>? AND ${scope.text} LIMIT 201`,
      business, JSON.stringify(eligible.map(staff=>staff.staffId)), to+480*60000, from-480*60000, ...scope.values)),
  ])
  if (approvedLeaves.length > 200) throw new Rejected(409,'availability_window_too_busy')
  const common = rules.filter(rule=>rule.scope !== 'staff')
  if (common.length !== 2) return {slots:[],nextCursor:undefined}
  const occupied = await store.list<{staffId:string|null;start:number;end:number}>(query(`
    SELECT staff_id AS staffId,occupied_from AS start,occupied_to AS end FROM appointments
    WHERE business_id=? AND staff_id IN(SELECT value FROM json_each(?))
      AND status IN ('pending','confirmed','checked-in','waiting','serving')
      AND id<>? AND occupied_from<? AND occupied_to>? AND ${scope.text}
    UNION ALL
    SELECT NULL,c.occupied_from,c.occupied_to FROM (
      SELECT r.business_id,r.resource_id FROM scheduling_requirements r
      WHERE r.business_id=? AND r.branch_id=? AND r.service_id=? AND NOT EXISTS (
        SELECT 1 FROM scheduling_resource_replacements x WHERE x.business_id=r.business_id
          AND x.appointment_id=? AND x.original_id=r.resource_id
      )
      UNION ALL
      SELECT business_id,replacement_id FROM scheduling_resource_replacements WHERE business_id=? AND appointment_id=?
    ) r JOIN scheduling_claims c ON c.business_id=r.business_id AND c.resource_id=r.resource_id
    WHERE c.appointment_id<>?
      AND c.occupied_from<? AND c.occupied_to>? AND ${scope.text} LIMIT 3970`,
    business,JSON.stringify(eligible.map(staff=>staff.staffId)),except ?? '',to+480*60000,after-480*60000,...scope.values,
    business,branch,service,except ?? '',business,except ?? '',except ?? '',to+480*60000,after-480*60000,...scope.values))
  if (occupied.length > 3969) throw new Rejected(409,'availability_window_too_busy')
  const first=eligible[0]!
  const fullDays = first.dailyLimit===null ? [] : await store.list<{local_day:string}>(query(`
    SELECT local_day FROM appointments WHERE business_id=? AND branch_id=? AND service_id=?
      AND status<>'cancelled' AND id<>? AND local_day BETWEEN ? AND ? AND ${scope.text}
    GROUP BY local_day HAVING count(*)>=?`,business,branch,service,except ?? '',bookingDay(first.branchZone,from-DAY),
    bookingDay(first.branchZone,to+DAY),...scope.values,first.dailyLimit))
  const atLimit = new Set(fullDays.map(day=>day.local_day))
  const planDays=plan && plan.effective ? await store.list<{local_day:string}>(query(`
    SELECT local_day FROM appointments WHERE business_id=? AND status<>'cancelled' AND id<>?
      AND local_day BETWEEN ? AND ? AND ${scope.text} GROUP BY local_day HAVING count(*)>=?`,
  business,except??'',bookingDay(first.branchZone,from-DAY),bookingDay(first.branchZone,to+DAY),...scope.values,plan.limit)) : []
  const planFull=new Set(planDays.map(day=>day.local_day))
  const staffWithLimits=eligible.filter(s=>s.staffDailyLimit!==null)
  const fullStaffDays=staffWithLimits.length ? await store.list<{staff_id:string;local_day:string}>(query(`
    SELECT a.staff_id,a.local_day FROM appointments a JOIN operation_staff st
      ON st.business_id=a.business_id AND st.id=a.staff_id
    WHERE a.business_id=? AND a.staff_id IN (SELECT value FROM json_each(?))
      AND a.status<>'cancelled' AND a.id<>? AND a.local_day BETWEEN ? AND ?
      AND st.daily_booking_limit IS NOT NULL AND ${scope.text}
    GROUP BY a.staff_id,a.local_day,st.daily_booking_limit HAVING count(*)>=st.daily_booking_limit`,
  business,JSON.stringify(staffWithLimits.map(s=>s.staffId)),except??'',
  bookingDay(first.branchZone,from-DAY),bookingDay(first.branchZone,to+DAY),...scope.values)) : []
  const staffFull=new Set(fullStaffDays.map(row=>`${row.staff_id}:${row.local_day}`))
  function dateAllowed(date:string,staffId:string) {
    return !atLimit.has(date) && !staffFull.has(`${staffId}:${date}`) &&
      (!plan || date===plan.existingDate || (Boolean(plan.effective) && plan.limit>0 && !planFull.has(date)))
  }
  const slots = eligible.flatMap(staff => {
    const match = rules.find(rule=>rule.staffId === staff.staffId)
    if (!match) return []
    const applicable = [...common,match]
    const calendars: Calendar[] = [
      ...applicable.map(rule=>({
        timeZone: rule.scope==='branch' ? staff.branchZone : staff.businessZone,
        weekly: JSON.parse(rule.week) as WeeklyWindow[],
        overrides: Object.fromEntries((JSON.parse(rule.overrides) as {date:string;windows:CivilWindow[]}[])
          .map(override=>[override.date,override.windows])),
      })),
      ...(serviceRule ? [{
        timeZone: serviceRule.timeZone,
        weekly: JSON.parse(serviceRule.weeklyJson) as WeeklyWindow[],
        overrides: Object.fromEntries((JSON.parse(serviceRule.overridesJson) as {date:string;windows:CivilWindow[]}[])
          .map(override=>[override.date,override.windows])),
      }] : []),
    ]
    const blocked = [...applicable.flatMap(rule=>JSON.parse(rule.blocked) as InstantRange[]),
      ...occupied.filter(item=>item.staffId===null || item.staffId===staff.staffId),
      ...approvedLeaves.filter(item=>item.staffId===staff.staffId)]
    return findAvailability({from:after,to,now,calendars,blocked,durationMinutes:staff.duration,
      beforeMinutes:staff.before,afterMinutes:staff.after,noticeMinutes:staff.notice,advanceMinutes:staff.advance,
      limit:128}).filter(slot=>dateAllowed(bookingDay(staff.branchZone,slot.start),staff.staffId)).map(slot=>({...staff,...slot}))
  })
  slots.sort((a,b)=>a.start-b.start || a.staffId.localeCompare(b.staffId))
  const page = match ? slots.filter(slot=>slot.start>after || slot.staffId.localeCompare(match[2]!)>0) : slots
  const limit = advanced ? 50 : 128
  const last = page[limit-1]
  let displayed=page.slice(0,limit)
  if(advanced && search.get('optimize')==='1') {
    // Rank only the current keyset page. Use the nearest reserved edge after applying buffers.
    const ranked=displayed.map(slot=>{
      const from=slot.start-slot.before*60000, to=slot.end+slot.after*60000
      const nearby=occupied.filter(item=>item.staffId===slot.staffId)
      const proximity=nearby.reduce((closest,item)=>Math.min(closest,Math.abs(from-item.end),Math.abs(item.start-to)),Infinity)
      return {slot,proximity}
    })
    ranked.sort((a,b)=>a.proximity-b.proximity || a.slot.start-b.slot.start || a.slot.staffId.localeCompare(b.slot.staffId))
    displayed=ranked.map(item=>item.slot)
  }
  return {slots:displayed,nextCursor:last && page.length>limit ? String(last.start)+':'+last.staffId : undefined}
}

export function bookingDay(timeZone: string, start: number) {
  const parts = new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(start)
  return ['year','month','day'].map(type=>parts.find(part=>part.type===type)?.value ?? '').join('-')
}

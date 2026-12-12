import { findAvailability, type Calendar, type CivilWindow, type InstantRange, type WeeklyWindow } from '../domain/availability'
import { type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { id, invalid } from './operations-input'
import { workspaceReadGuard } from './profile'

const DAY = 86_400_000
type Capacity = { staffId: string; branchZone: string; businessZone: string; duration: number; before: number;
  after: number; notice: number; advance: number }
type Rule = { scope: 'business' | 'branch' | 'staff'; staffId: string | null;
  week: string; blocked: string; overrides: string }

export async function availability(store: Store, session: Session, business: string, search: URLSearchParams) {
  const branch = id(search.get('branchId')), service = id(search.get('serviceId'))
  const filter = search.get('staffId') ? id(search.get('staffId')) : null
  const from = Number(search.get('from')), to = Number(search.get('to'))
  const now = Date.now()
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < now - DAY ||
      to <= from || to - from > 7 * DAY || to > now + 367 * DAY) return invalid()
  const scope = workspaceReadGuard(session,business,true)
  const access = await store.first(query(`SELECT 1 WHERE ${scope.text}`,...scope.values))
  if (!access) throw new Rejected(404,'workspace_unavailable')
  const eligible = await store.list<Capacity>(query(`
    SELECT st.id AS staffId,b.time_zone AS branchZone,coalesce(json_extract(p.profile_json,'$.timezone'),'UTC') AS businessZone,
      sv.duration_minutes AS duration,sv.before_minutes AS before,sv.after_minutes AS after,sv.notice_minutes AS notice,sv.advance_minutes AS advance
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
    ORDER BY st.id LIMIT 16`,business,service,branch,filter,filter,...scope.values))
  if (!eligible.length) return {slots:[]}
  const rules = await store.list<Rule>(query(`
    SELECT scope,staff_id AS staffId,week,overrides,blocked FROM operation_calendars WHERE business_id=?
      AND (scope='business' OR branch_id=? OR staff_id IN(SELECT value FROM json_each(?))) AND ${scope.text}`,
      business,branch,JSON.stringify(eligible.map(staff=>staff.staffId)),...scope.values))
  const common = rules.filter(rule=>rule.scope !== 'staff')
  if (common.length !== 2) return {slots:[]}
  const slots = eligible.flatMap(staff => {
    const match = rules.find(rule=>rule.staffId === staff.staffId)
    if (!match) return []
    const applicable = [...common,match]
    const calendars: Calendar[] = applicable.map(rule=>({
      timeZone: rule.scope==='branch' ? staff.branchZone : staff.businessZone,
      weekly: JSON.parse(rule.week) as WeeklyWindow[],
      overrides: Object.fromEntries((JSON.parse(rule.overrides) as {date:string;windows:CivilWindow[]}[])
        .map(override=>[override.date,override.windows])),
    }))
    const blocked = applicable.flatMap(rule=>JSON.parse(rule.blocked) as InstantRange[])
    return findAvailability({from,to,now,calendars,blocked,durationMinutes:staff.duration,
      beforeMinutes:staff.before,afterMinutes:staff.after,noticeMinutes:staff.notice,advanceMinutes:staff.advance,
      limit:64}).map(slot=>({staffId:staff.staffId,...slot}))
  })
  slots.sort((a,b)=>a.start-b.start || a.staffId.localeCompare(b.staffId))
  return {slots:slots.slice(0,128)}
}

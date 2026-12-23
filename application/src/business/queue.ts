import { bookingDay } from './availability'
import { guestScope } from './booking'
import { independentQueueProof } from './guest-provenance'
import { id, integer, nullableId, schedule, text, invalid } from './operations-input'
import { workspaceGuard, workspaceReadGuard } from './profile'
import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { digest, Rejected, validSecret } from '../identity/protocol'
import { isConstraint } from '../identity/passkeys'
import { query, type Query, type Store } from '../persistence/d1/store'
import { chooseQueueDispatch, estimateQueue, rankWaitingCandidates, type QueueCandidate, type QueuePolicy, type QueueStaff } from '../domain/queue'
import { minimumDurationSamples, serviceDurationStatistics } from '../domain/queue-metrics'
import { findAvailability, type Calendar, type InstantRange, type WeeklyWindow } from '../domain/availability'
import { displayPreferences, publicWaitingTarget } from './waiting-display'
import { appointmentGuard, operationalGuard, permissionIsSensitive, type OperationalPermission } from './operational-permissions'

const minute=60_000
const inaccessible=()=>new Rejected(404,'queue_unavailable')
const conflict=()=>new Rejected(409,'queue_changed')
const publicAuthority=(business:string)=>query(`EXISTS(SELECT 1 FROM businesses b JOIN business_profiles p ON p.business_id=b.id
  WHERE b.id=? AND b.status='active' AND p.published=1)`,business)
const activeBusiness=(business:string)=>query("EXISTS(SELECT 1 FROM businesses WHERE id=? AND status='active')",business)

type Lane={id:string;branchId:string;departmentId:string|null;serviceId:string|null;staffId:string|null;name:string;status:string;
  mode:QueuePolicy['mode'];dailyLimit:number|null;epoch:string;eventVersion:number;version:number;appointmentStreak:number;timeZone:string;
  arrivalMinutes:number;earlyMinutes:number;lateMinutes:number;fairnessMinutes:number;burstLimit:number;weeklyHours:string|null;
  latePolicy:'allow-grace'|'demote-walkin'|'manual-triage'|'auto-noshow'}
type Entry={id:string;laneId:string;branchId:string;serviceId:string;staffId:string|null;appointmentId:string|null;
  source:QueueCandidate['source'];status:string;token:number;day:string;joinedAt:number;priority:number;manualOrder:number|null;version:number;
  startedAt:number|null;durationMinutes:number;bufferMinutes:number;appointmentAt:number|null;customerName:string;servicePriority:number;
  originLaneId:string|null;originToken:number|null;displayToken:string|null}

const laneSelect=`SELECT q.id,q.branch_id AS branchId,q.department_id AS departmentId,q.service_id AS serviceId,q.staff_id AS staffId,q.name,q.status,q.mode,
  q.daily_limit AS dailyLimit,q.epoch,q.event_version AS eventVersion,q.version,q.appointment_streak AS appointmentStreak,
  b.time_zone AS timeZone,coalesce(p.arrival_minutes,30) AS arrivalMinutes,coalesce(p.early_minutes,10) AS earlyMinutes,
  coalesce(p.late_minutes,15) AS lateMinutes,coalesce(p.fairness_minutes,40) AS fairnessMinutes,coalesce(p.burst_limit,2) AS burstLimit,
  p.weekly_hours AS weeklyHours,coalesce(p.late_policy,'allow-grace') AS latePolicy
  FROM queue_lanes q JOIN operation_branches b ON b.business_id=q.business_id AND b.id=q.branch_id
  LEFT JOIN queue_lane_policies p ON p.business_id=q.business_id AND p.lane_id=q.id`
const entrySelect=`SELECT e.id,e.lane_id AS laneId,e.branch_id AS branchId,e.service_id AS serviceId,e.staff_id AS staffId,
  e.appointment_id AS appointmentId,e.source,e.status,e.token,e.local_day AS day,e.joined_at AS joinedAt,e.started_at AS startedAt,e.priority,
  e.manual_order AS manualOrder,e.version,e.customer_name AS customerName,s.queue_priority AS servicePriority,
  e.origin_lane_id AS originLaneId,e.origin_token AS originToken,e.display_token AS displayToken,
  s.duration_minutes+s.before_minutes+s.after_minutes AS durationMinutes,s.before_minutes+s.after_minutes AS bufferMinutes,a.starts_at AS appointmentAt
  FROM queue_entries e JOIN operation_services s ON s.business_id=e.business_id AND s.id=e.service_id
  LEFT JOIN appointments a ON a.business_id=e.business_id AND a.id=e.appointment_id`
const policy=(lane:Lane):QueuePolicy=>({mode:lane.mode,maxWalkInWaitMinutes:lane.fairnessMinutes,appointmentGraceMinutes:lane.lateMinutes,appointmentBurstLimit:lane.burstLimit})
function laneCalendar(lane:Lane):Calendar | undefined {
  return lane.weeklyHours===null ? undefined : {timeZone:lane.timeZone,weekly:JSON.parse(lane.weeklyHours) as WeeklyWindow[]}
}
function laneAdmission(lane:Lane,stamp:number):Query {
  const calendar=laneCalendar(lane)
  if(!calendar)return query('1')
  const from=Math.floor(stamp/minute)*minute
  return findAvailability({from,to:from+minute,now:from,durationMinutes:1,stepMinutes:1,limit:1,calendars:[calendar]}).length ?
    query(DB_NOW+'<?',from+minute) : query('0')
}
const candidates=(entries:Entry[],lane:Lane):QueueCandidate[]=>entries.filter(e=>e.status==='waiting').map(e=>({
  id:e.id,laneId:e.laneId,serviceId:e.serviceId,
  source: e.source === 'appointment' && lane.latePolicy === 'demote-walkin' && e.appointmentAt !== null && e.joinedAt > e.appointmentAt + lane.lateMinutes * minute
    ? 'walk-in' : e.source,
  joinedAt:e.joinedAt,
  eligibleAt:e.appointmentAt===null ? e.joinedAt : Math.max(e.joinedAt,e.appointmentAt-lane.earlyMinutes*minute),
  appointmentAt:e.appointmentAt ?? undefined,manualPriority:e.priority,servicePriority:e.servicePriority,
  manualOrder:e.manualOrder ?? undefined,assignedStaffId:e.staffId ?? undefined,durationMinutes:e.durationMinutes,
}))

async function laneById(store:Store,business:string,lane:string,scope:Query) {
  const row=await store.first<Lane>(query(`${laneSelect} WHERE q.business_id=? AND q.id=? AND b.active=1 AND ${scope.text}`,
    business,lane,...scope.values))
  if (!row) throw inaccessible()
  return row
}

async function laneEntries(store:Store,business:string,lane:string,scope:Query) {
  return store.list<Entry>(query(`${entrySelect} WHERE e.business_id=? AND e.lane_id=?
    AND e.status IN('waiting','called','serving') AND ${scope.text} ORDER BY e.joined_at,e.id LIMIT 65`,
    business,lane,...scope.values))
}

type RawCalendar={scope:string;staffId:string|null;week:string;overrides:string;blocked:string}
type RawStaff={id:string;services:string;businessZone:string;workloadTarget:number|null;activeLoad:number}

async function capacity(store:Store,business:string,lane:Lane,scope:Query, now:number, entries:Entry[],starting?:Entry) {
  const round=Math.ceil(now/minute)*minute
  const horizon=round+4*60*minute
  const today=bookingDay(lane.timeZone,now)
  const staff=await store.list<RawStaff>(query(`
    SELECT st.id,coalesce(json_extract(p.profile_json,'$.timezone'),'UTC') AS businessZone,
      st.workload_target AS workloadTarget,
      (SELECT count(*) FROM queue_entries qe WHERE qe.business_id=st.business_id AND qe.staff_id=st.id
        AND qe.local_day=? AND qe.status<>'cancelled') AS activeLoad,
      (SELECT json_group_array(sv.id) FROM operation_service_staff ss JOIN operation_services sv
        ON sv.business_id=ss.business_id AND sv.id=ss.service_id AND sv.active=1
        JOIN operation_service_branches sb ON sb.business_id=sv.business_id AND sb.service_id=sv.id AND sb.branch_id=?
        WHERE ss.business_id=st.business_id AND ss.staff_id=st.id) AS services
    FROM operation_staff st JOIN operation_staff_branches sb ON sb.business_id=st.business_id AND sb.staff_id=st.id
      JOIN business_profiles p ON p.business_id=st.business_id
    WHERE st.business_id=? AND sb.branch_id=? AND st.active=1 AND (? IS NULL OR st.id=?)
      AND st.availability_status<>'away'
      AND (st.user_id IS NULL OR EXISTS(SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id
        WHERE m.business_id=st.business_id AND m.user_id=st.user_id AND m.status='active' AND u.status='active'))
      AND ${scope.text} ORDER BY st.id LIMIT 12`,
    today,lane.branchId,business,lane.branchId,lane.staffId,lane.staffId,...scope.values))
  if (!staff.length) return []
  const batchIds=JSON.stringify(staff.map(s=>s.id))
  const [rules,bookings,busy,leaves]=await Promise.all([
    store.list<RawCalendar>(query(`SELECT scope,staff_id AS staffId,week,overrides,blocked FROM operation_calendars
      WHERE business_id=? AND (scope='business' OR branch_id=? OR staff_id IN(SELECT value FROM json_each(?))) AND ${scope.text}`,
      business,lane.branchId,batchIds,...scope.values)),
    store.list<{id:string;staffId:string;start:number;end:number}>(query(`
      SELECT id,staff_id AS staffId,occupied_from AS start,occupied_to AS end
      FROM appointments WHERE business_id=? AND occupied_from<? AND occupied_to>? AND status IN('pending','confirmed','checked-in','waiting','serving')
        AND staff_id IN(SELECT value FROM json_each(?)) AND ${scope.text} LIMIT 201`,
      business,horizon,round,batchIds,...scope.values)),
    store.list<{staffId:string;startedAt:number|null;durationMinutes:number}>(query(`
      SELECT e.staff_id AS staffId,e.started_at AS startedAt,s.duration_minutes AS durationMinutes FROM queue_entries e
      JOIN operation_services s ON s.business_id=e.business_id AND s.id=e.service_id
      WHERE e.business_id=? AND e.id<>? AND e.status IN('called','serving') AND e.staff_id IN(SELECT value FROM json_each(?)) AND ${scope.text}`,
      business,starting?.id ?? '',batchIds,...scope.values)),
    store.list<{staffId:string;start:number;end:number}>(query(`
      SELECT staff_id AS staffId,starts_at AS start,ends_at AS end FROM staff_leave_requests
      WHERE business_id=? AND status='approved' AND starts_at<? AND ends_at>? AND staff_id IN(SELECT value FROM json_each(?)) AND ${scope.text}`,
      business,horizon,round,batchIds,...scope.values)),
  ])
  if (bookings.length>200) return []
  const queued=new Set((starting ? [starting] : entries).flatMap(e=>e.appointmentId ? [e.appointmentId] : []))
  // The reservation for an appointment in this lane is already represented by its waiting work item.
  return staff.flatMap(member=>{
    const inputs=rules.filter(rule=>rule.scope!=='staff' || rule.staffId===member.id)
    if(inputs.length!==3) return []
    const calendars=inputs.map(rule=>({
      timeZone:rule.scope==='branch'?lane.timeZone:member.businessZone,weekly:JSON.parse(rule.week),
      overrides:Object.fromEntries((JSON.parse(rule.overrides) as {date:string;windows:unknown}[]).map(x=>[x.date,x.windows])),
    })) as Calendar[]
    const queueHours=laneCalendar(lane)
    if(queueHours) calendars.push(queueHours)
    const blocked=[...inputs.flatMap(rule=>JSON.parse(rule.blocked) as InstantRange[]),
      ...leaves.filter(l=>l.staffId===member.id)]
    blocked.push(...bookings.filter(b=>b.staffId===member.id && !queued.has(b.id)))
    const operating=busy.find(item=>item.staffId===member.id)
    if(operating) blocked.push({start:round,end:Math.max(round+5*minute,(operating.startedAt ?? now)+operating.durationMinutes*minute)})
    const available=findAvailability({from:round,to:horizon,now:round,calendars,blocked,durationMinutes:1,stepMinutes:1,limit:240})
    const merged: {start:number;end:number}[]=[]
    for(const span of available) {
      const tail=merged.at(-1)
      if(tail?.end===span.start) tail.end=span.end
      else merged.push({...span})
    }
    return [{id:member.id,compatibleServiceIds:JSON.parse(member.services) as string[],working:merged.slice(0,32),
      workloadTarget:member.workloadTarget ?? undefined,activeLoad:member.activeLoad}]
  }) satisfies QueueStaff[]
}

function waitRange(result: ReturnType<typeof estimateQueue>[number] | undefined,now:number) {
  return result?.earliestStart!=null && result.latestStart!=null ?
    {min:Math.max(0,Math.floor((result.earliestStart-now)/minute)),
      max:Math.max(1,Math.ceil((result.latestStart-now)/minute))} : null
}

async function queueEstimates(store:Store,business:string,lane:Lane,scope:Query,now:number,entries:Entry[]) {
  const day=bookingDay(lane.timeZone,now)
  const current=entries.filter(entry=>entry.day===day)
  if(lane.status!=='open' || !current.some(entry=>entry.status==='waiting') || entries.length>=65) return []
  const services=JSON.stringify([...new Set(current.filter(entry=>entry.status==='waiting').map(entry=>entry.serviceId))])
  const [staff,history,sharedResource]=await Promise.all([capacity(store,business,lane,scope,now,entries),
    store.list<{serviceId:string;staffId:string;minutes:number}>(query(
      'SELECT e.service_id AS serviceId,e.staff_id AS staffId,(e.completed_at-e.started_at)/60000.0 AS minutes'+
      " FROM queue_entries e WHERE e.business_id=? AND e.lane_id=? AND e.status='completed' AND e.completed_at BETWEEN ? AND ?"+
      ' AND '+scope.text+' ORDER BY e.completed_at DESC,e.id LIMIT 64',business,lane.id,now-30*86_400_000,now,...scope.values)),
    store.first(query(`SELECT 1 FROM scheduling_requirements WHERE business_id=? AND branch_id=?
      AND service_id IN (SELECT value FROM json_each(?)) LIMIT 1`,business,lane.branchId,services)),
  ])
  // The simulator allocates provider time. With shared-resource work in
  // this lane it cannot safely publish a provider-only range.
  if (sharedResource) return []
  const buffers=new Map(entries.map(entry=>[entry.id,entry.bufferMinutes]))
  const evidence=new Map<string,{samples:number;basis:'historical'|'configured';asOf:number}>()
  const forecast=candidates(current,lane).map(candidate=>{
    const own=history.filter(row=>row.serviceId===candidate.serviceId && row.staffId===candidate.assignedStaffId)
    const buffer=buffers.get(candidate.id) ?? 0
    const statistics=(rows:typeof history)=>serviceDurationStatistics(rows.map(row=>row.minutes),
      Math.max(1,candidate.durationMinutes-buffer),buffer)
    const provider=statistics(own)
    const {samples,minuteRange}=provider.samples>=minimumDurationSamples ? provider :
      statistics(history.filter(row=>row.serviceId===candidate.serviceId))
    evidence.set(candidate.id,{samples,basis:minuteRange ? 'historical' : 'configured',asOf:now})
    return minuteRange ? {...candidate,durationMinutes:minuteRange.median,
      durationRange:{lower:minuteRange.lower,upper:minuteRange.upper}} : candidate
  })
  return estimateQueue({now,policy:policy(lane),staff,entries:forecast,appointmentStreak:lane.appointmentStreak})
    .map(result=>({...result,durationEvidence:evidence.get(result.entryId)}))
}

export function publicWaitRange(ranges: readonly (ReturnType<typeof waitRange>)[]) {
  if (ranges.length < 2 || ranges.some(range => !range)) return null
  const known = ranges.filter(range => range !== null)
  return {min:Math.floor(Math.min(...known.map(range=>range.min))/5)*5,
    max:Math.ceil(Math.max(...known.map(range=>range.max))/5)*5}
}

type CachedEstimate = { expiresAt: number; value: { min: number; max: number } | null }
const estimateCache = new Map<string, CachedEstimate>()
const estimateInflight = new Map<string, Promise<{ min: number; max: number } | null>>()
const ESTIMATE_TTL_MS = 15_000
const ESTIMATE_CACHE_MAX = 128

export function clearPublicEstimateCache() {
  estimateCache.clear()
  estimateInflight.clear()
}

export async function publicQueueEstimate(store:Store,business:string,laneId:string,snapshot:{epoch:string;version:number;day:string}) {
  const scope=publicAuthority(business)
  const lane=await laneById(store,business,laneId,scope)
  if(lane.status!=='open' || lane.epoch!==snapshot.epoch || lane.eventVersion!==snapshot.version) return null
  const now=Date.now()
  if(bookingDay(lane.timeZone,now)!==snapshot.day) return null
  const scheduleRow=await store.first<{version:number}>(query('SELECT version FROM business_schedule_revision WHERE business_id=?',business))
  const scheduleRevision=scheduleRow?.version ?? 0
  const cacheKey=[business,laneId,snapshot.day,snapshot.epoch,snapshot.version,scheduleRevision].join(':')
  const cached=estimateCache.get(cacheKey)
  if(cached && cached.expiresAt>now) return cached.value
  const pending=estimateInflight.get(cacheKey)
  if(pending) return pending

  const compute = (async () => {
    const entries=await laneEntries(store,business,laneId,scope)
    const waiting=entries.filter(entry=>entry.day===snapshot.day && entry.status==='waiting')
    if(entries.length>=65 || waiting.length<2) return null
    const estimates=new Map((await queueEstimates(store,business,lane,scope,now,entries)).map(result=>[result.entryId,result]))
    const [target, latestRevision]=await Promise.all([
      publicWaitingTarget(store,business,laneId),
      store.first<{version:number}>(query('SELECT version FROM business_schedule_revision WHERE business_id=?',business)),
    ])
    if(target.epoch!==snapshot.epoch || target.eventVersion!==snapshot.version || (latestRevision?.version ?? 0)!==scheduleRevision) {
      return null
    }
    const range=publicWaitRange(waiting.map(entry=>waitRange(estimates.get(entry.id),now)))
    if(estimateCache.size>=ESTIMATE_CACHE_MAX) {
      const oldest=estimateCache.keys().next().value
      if(oldest!==undefined) estimateCache.delete(oldest)
    }
    estimateCache.set(cacheKey,{expiresAt:Date.now()+ESTIMATE_TTL_MS,value:range})
    return range
  })()
  estimateInflight.set(cacheKey,compute)
  try { return await compute }
  finally { estimateInflight.delete(cacheKey) }
}

function queueWorkload(lane:Lane,entries:readonly Entry[],now:number,limit:number) {
  const day=bookingDay(lane.timeZone,now)
  const queue=entries.filter(entry=>entry.day===day)
  const active=queue.filter(entry=>entry.status==='serving')
  const estimates=active.flatMap(entry=>entry.startedAt===null ? [] :
    [Math.max(0,Math.ceil(entry.durationMinutes-(now-entry.startedAt)/minute))])
  return {asOf:now,laneStatus:lane.status,waiting:queue.filter(entry=>entry.status==='waiting').length,
    serving:active.length,overrun:estimates.filter(value=>value===0).length,
    remainingMinutes:estimates.length && estimates.length===active.length ? Math.max(...estimates) : null,
    limited:entries.length>=limit}
}

export async function queueSnapshot(store:Store,business:string,session:Session,requested?:string) {
  const management=workspaceReadGuard(session,business,true)
  const manager=Boolean(await store.first(query(`SELECT 1 WHERE ${management.text}`,...management.values)))
  const lookup=operationalGuard(session,business,'queue.read',{branch:query('q.branch_id'),staff:query('q.staff_id')})
  const assigned=operationalGuard(session,business,'queue.read',{
    branch:query('e.branch_id'),staff:query('e.staff_id'),service:query('e.service_id'),
  })
  const lanes=await store.list<Lane>(query(laneSelect+` WHERE q.business_id=? AND b.active=1 AND
    (${lookup.text} OR (q.staff_id IS NULL AND EXISTS(SELECT 1 FROM queue_entries e
      WHERE e.business_id=q.business_id AND e.lane_id=q.id AND e.status IN ('waiting','called','serving','skipped')
        AND e.staff_id IS NOT NULL AND ${assigned.text}))) ORDER BY q.id LIMIT 32`,
    business,...lookup.values,...assigned.values))
  if(!manager && !lanes.length) throw inaccessible()
  const lane=lanes.find(item=>item.id===requested) ?? lanes[0]
  const scope=manager ? management : operationalGuard(session,business,'queue.read',
    {branch:query('?',lane?.branchId ?? null),staff:query('?',lane?.staffId ?? null)})
  const appointmentScope=operationalGuard(session,business,'appointment.read',{branch:query('?',lane?.branchId ?? null)})
  const reception=manager || Boolean(lane && await store.first(query('SELECT 1 WHERE '+appointmentScope.text,...appointmentScope.values)))
  if(!manager && lane) {
    const entriesScope=reception ? appointmentScope : assigned
    const entries=await store.list<Entry>(query(entrySelect+' WHERE e.business_id=? AND e.lane_id=? AND '+entriesScope.text+
      " AND e.status IN('waiting','called','serving','skipped') ORDER BY e.joined_at,e.id LIMIT 64",
      business,lane.id,...entriesScope.values))
    const appointments=reception ? await store.list(query(
      'SELECT id,branch_id AS branchId,service_id AS serviceId,staff_id AS staffId,starts_at AS start,status,customer_name AS customerName'+
      " FROM appointments WHERE business_id=? AND branch_id=? AND status='confirmed' AND starts_at BETWEEN "+DB_NOW+'-5400000 AND '+
      DB_NOW+'+86400000 AND '+appointmentScope.text+' LIMIT 50',business,lane.branchId,...appointmentScope.values)) : []
    const services=reception ? await store.list(query(
      'SELECT s.id,s.name,s.mode FROM operation_services s JOIN queue_active_service_branch v ON v.business_id=s.business_id AND v.service_id=s.id'+
      ' WHERE s.business_id=? AND v.branch_id=? AND '+scope.text+' ORDER BY s.name LIMIT 50',business,lane.branchId,...scope.values)) : []
    const branchAdmin = reception && Boolean(await store.first(query(
      "SELECT 1 FROM branch_grants WHERE business_id=? AND user_id=? AND branch_id=? AND role_id='branch-administrator'",
      business,session.userId,lane.branchId)))
    return {lanes,access:branchAdmin?'branch-administrator':reception?'receptionist':'employee',
      entries:reception ? entries : entries.map(item=>({...item,customerName:undefined})),
      branches:[{id:lane.branchId,name:'',timeZone:lane.timeZone}],staff:[],services,events:[],appointments,
      workload:queueWorkload(lane,entries,Date.now(),64)}
  }
  const list=(sql:string,limit:number)=>store.list(query(sql+` AND ${scope.text} LIMIT ${limit}`,business,...scope.values))
  const [entries,branches,staff,services,events,appointments]=await Promise.all([
    lane ? store.list<Entry>(query(entrySelect+" WHERE e.business_id=? AND e.lane_id=? AND "+scope.text+
      " AND (e.status IN('waiting','called','serving','skipped') OR e.joined_at>"+DB_NOW+"-86400000)"+
      " ORDER BY CASE WHEN e.status IN('waiting','called','serving','skipped') THEN 0 ELSE 1 END,e.joined_at DESC,e.id LIMIT 96",
      business,lane.id,...scope.values)) : [],
    list('SELECT b.id,b.display_name AS name,o.time_zone AS timeZone FROM branches b JOIN operation_branches o USING(business_id,id) WHERE b.business_id=? AND o.active=1',32),
    list(`SELECT st.id,st.name,
      (SELECT json_group_array(branch_id) FROM operation_staff_branches l WHERE l.business_id=st.business_id AND l.staff_id=st.id) AS branchIds
      FROM operation_staff st WHERE business_id=? AND active=1`,50),
    list(`SELECT s.id,s.name,s.mode,
      (SELECT json_group_array(branch_id) FROM operation_service_branches l WHERE l.business_id=s.business_id AND l.service_id=s.id) AS branchIds,
      (SELECT json_group_array(staff_id) FROM operation_service_staff l WHERE l.business_id=s.business_id AND l.service_id=s.id) AS staffIds
      FROM operation_services s WHERE business_id=? AND active=1`,50),
    store.list(query(`SELECT lane_id AS laneId,entry_id AS entryId,event_version AS version,kind AS status,kind AS reason,at
      FROM queue_events WHERE business_id=? AND lane_id=? AND ${scope.text} ORDER BY event_version DESC LIMIT 40`,business,lane?.id ?? '',...scope.values)),
    list(`SELECT id,branch_id AS branchId,service_id AS serviceId,staff_id AS staffId,starts_at AS start,status,customer_name AS customerName
      FROM appointments WHERE business_id=? AND status='confirmed' AND starts_at BETWEEN ${DB_NOW}-1800000 AND ${DB_NOW}+86400000`,50),
  ])
  const decode=(records:unknown[])=>records.map(row=>{
    const record=row as {id:string;name:string;branchIds:string;staffIds?:string}
    return {...record,branchIds:JSON.parse(record.branchIds),staffIds:record.staffIds ? JSON.parse(record.staffIds) : undefined}
  })
  const now=Date.now()
  const estimates=lane ? await queueEstimates(store,business,lane,scope,now,entries) : []
  const waits=new Map(estimates.map(result=>[result.entryId,result]))
  const ranked=lane ? rankWaitingCandidates(candidates(entries,lane),now,policy(lane),lane.appointmentStreak,estimates) : []
  const positions=new Map(ranked.map((item,idx)=>[item.id,idx+1]))
  const display=lane ? await displayPreferences(store,business,lane.id,scope) : undefined
  const [consolidations,breaks,departments]=await Promise.all([
    store.list(query(
      `SELECT id,source_lane_id AS sourceLaneId,destination_lane_id AS destinationLaneId,moved_count AS movedCount,created_at AS createdAt
       FROM queue_consolidation_batches WHERE business_id=? AND ${scope.text} ORDER BY created_at DESC LIMIT 10`,
      business,...scope.values)),
    lane ? store.list(query(
      `SELECT id,lane_id AS laneId,starts_at AS startsAt,ends_at AS endsAt,reason,active
       FROM queue_lane_breaks WHERE business_id=? AND lane_id=? AND active=1 AND ends_at>${DB_NOW} AND ${scope.text} ORDER BY starts_at LIMIT 10`,
      business,lane.id,...scope.values)) : Promise.resolve([]),
    store.list(query(
      `SELECT id,branch_id AS branchId,name FROM operation_departments WHERE business_id=? AND active=1 AND ${scope.text} ORDER BY name LIMIT 40`,
      business,...scope.values)),
  ])
  return {lanes:lanes.map(item=>item.id===lane?.id ? {...item,display} : item),
    entries:entries.map(entry=>({...entry,estimate:waitRange(waits.get(entry.id),now),
      estimateEvidence:waits.get(entry.id)?.durationEvidence,position:positions.get(entry.id) ?? null})),
    branches,staff:decode(staff),services:decode(services),events,appointments,consolidations,breaks,departments,
    workload:lane ? queueWorkload(lane,entries,now,96) : undefined}
}

export async function repairQueuePublication(store:Store,business:string,session:Session,laneId:string,notify?:QueueNotifier) {
  requireFresh(session)
  const lane=await laneById(store,business,laneId,workspaceGuard(session,business,'manager'))
  if(!notify)throw inaccessible()
  notify(business,[lane.id])
  return {accepted:true}
}

export async function walkInCatalog(store:Store,business:string) {
  const scope=publicAuthority(business)
  const list=(sql:string)=>store.list(query(sql+` AND ${scope.text} LIMIT 50`,business,...scope.values))
  const [lanes,branches,services]=await Promise.all([
    list(`${laneSelect} WHERE q.business_id=? AND b.active=1 AND q.status<>'closed'
      AND (q.service_id IS NULL OR EXISTS(SELECT 1 FROM operation_services s
        WHERE s.business_id=q.business_id AND s.id=q.service_id AND s.mode<>'appointment' AND s.active=1))`),
    list('SELECT b.id,b.display_name AS name FROM branches b JOIN operation_branches o USING(business_id,id) WHERE b.business_id=? AND o.active=1'),
    list(`SELECT s.id,s.name,(SELECT json_group_array(branch_id) FROM operation_service_branches b
      WHERE b.business_id=s.business_id AND b.service_id=s.id) AS branchIds
      FROM operation_services s WHERE s.business_id=? AND s.active=1 AND s.mode<>'appointment'`),
  ])
  return {lanes,branches,services:services.map(raw=>{
    const s=raw as {id:string;name:string;branchIds:string}
    return {...s,branchIds:JSON.parse(s.branchIds)}
  })}
}

type Join={laneId:string;serviceId:string;staffId:string|null;appointmentId:string|null;customerName:string;keyDigest:string}
export type QueueNotifier = (businessId:string,lanes:readonly string[],forceRevalidate?:boolean)=>void

async function join(store:Store,business:string,data:Join,requestKey:string,scope:Query, actors: string|null,notify?:QueueNotifier,candidateCheckIn=false,
  visitAuthority=query('1')) {
  if(!/^[a-zA-Z0-9-]{16,64}$/.test(requestKey)) return invalid()
  const lane=await laneById(store,business,data.laneId,scope)
  const stamp=Date.now(), day=bookingDay(lane.timeZone,stamp)
  const entry=crypto.randomUUID()
  const fingerprint=await digest(JSON.stringify([data,actors]))
  const check=and(scope,query(`NOT EXISTS(SELECT 1 FROM queue_receipts WHERE business_id=? AND request_key=?)
    AND EXISTS(SELECT 1 FROM queue_lanes l JOIN operation_branches b ON b.business_id=l.business_id AND b.id=l.branch_id
      WHERE l.business_id=? AND l.id=? AND l.version=? AND b.time_zone=? AND b.active=1
        AND (l.status='open' OR (?=1 AND l.status='paused')))
    AND (?=1 OR NOT EXISTS(SELECT 1 FROM queue_lane_breaks br
      WHERE br.business_id=? AND br.lane_id=? AND br.active=1 AND br.starts_at<=${DB_NOW} AND br.ends_at>${DB_NOW}))`,
    business,requestKey,business,lane.id,lane.version,lane.timeZone,Number(data.appointmentId!==null),
    Number(data.appointmentId!==null),business,lane.id))
  const source=data.appointmentId?'appointment':'walk-in'
  const gate=and(check,laneAdmission(lane,stamp),data.appointmentId ? query(`EXISTS(SELECT 1 FROM appointments a WHERE a.business_id=? AND a.id=?
    AND a.branch_id=? AND a.service_id=? AND a.staff_id=? AND a.guest_digest=? AND a.customer_name=?
    AND a.status='confirmed' AND a.starts_at BETWEEN ${DB_NOW}-? AND ${DB_NOW}+?
    AND (?=1 OR NOT EXISTS(SELECT 1 FROM guest_credential_families gf WHERE gf.business_id=a.business_id
      AND gf.family_kind='appointment' AND gf.family_visit_id=a.id
      AND (gf.fully_revoked=1 OR (?=0 AND gf.legacy_proof_revoked=1)))))`,
    business,data.appointmentId,lane.branchId,data.serviceId,data.staffId,data.keyDigest,data.customerName,
    lane.arrivalMinutes*minute,lane.arrivalMinutes*minute,actors?1:0,candidateCheckIn?1:0) : query('1'),visitAuthority)
  const inserted=query('EXISTS(SELECT 1 FROM queue_entries WHERE business_id=? AND id=?)',business,entry)
  try {
    await store.batch([
      query(`INSERT INTO queue_entries(business_id,id,lane_id,branch_id,service_id,staff_id,appointment_id,
        source,status,token,local_day,customer_name,guest_digest,joined_at)
        SELECT ?,?,?,?,?,?,?,?,'waiting',1+coalesce((SELECT last_token FROM queue_counters WHERE business_id=? AND lane_id=? AND local_day=?),0),
          ?,?,?,? WHERE ${gate.text} AND (SELECT count(*) FROM queue_entries WHERE business_id=? AND lane_id=?
            AND status IN('waiting','called','serving','skipped'))<64`,
        business,entry,lane.id,lane.branchId,data.serviceId,data.staffId,data.appointmentId,source,business,lane.id,day,
        day,data.customerName,data.keyDigest,stamp,...gate.values,business,lane.id),
      query(`INSERT INTO queue_receipts SELECT ?,?,?,? WHERE ${inserted.text}`,
        business,requestKey,fingerprint,entry,...inserted.values),
      ...(data.appointmentId ? ['checked-in','waiting'].flatMap(status=>[
        query(`UPDATE appointments SET status=?,version=version+1 WHERE business_id=? AND id=? AND ${inserted.text}`,
          status,business,data.appointmentId,...inserted.values),
        query(`INSERT INTO appointment_events SELECT business_id,id,version,status,?,${DB_NOW} FROM appointments
          WHERE business_id=? AND id=? AND ${inserted.text}`,actors,business,data.appointmentId,...inserted.values),
      ]) : []),
    ])
  } catch(error) { if(isConstraint(error,'queue_') || isConstraint(error,'appointment_') || isConstraint(error,'UNIQUE constraint failed')) throw conflict(); throw error }
  const row=await store.first<{id:string;token:number;day:string;status:string;fingerprint:string}>(query(`
    SELECT e.id,e.token,e.local_day AS day,e.status,r.fingerprint FROM queue_receipts r JOIN queue_entries e
      ON e.business_id=r.business_id AND e.id=r.entry_id WHERE r.business_id=? AND r.request_key=? AND ${scope.text} AND ${visitAuthority.text}`,
    business,requestKey,...scope.values,...visitAuthority.values))
  if(!row || row.fingerprint!==fingerprint) throw conflict()
  notify?.(business,[lane.id])
  return {id:row.id,token:row.token,day:row.day,status:row.status}
}

export async function walkIn(store:Store,business:string,input:Record<string,unknown>,key:string,session?:Session,notify?:QueueNotifier) {
  if(!validSecret(input.guestKey)) return invalid()
  const laneId=id(input.laneId)
  const lookup=session?operationalGuard(session,business,'queue.walk-in',{branch:query('q.branch_id')},true):publicAuthority(business)
  const lane=await laneById(store,business,laneId,lookup)
  const scope=session?operationalGuard(session,business,'queue.walk-in',{branch:query('?',lane.branchId)},true):lookup
  return join(store,business,{laneId:lane.id,serviceId:id(input.serviceId),staffId:session ? nullableId(input.staffId) ?? lane.staffId : lane.staffId,
    appointmentId:null,customerName:text(input.customerName,120,true),keyDigest:await digest(input.guestKey)},
    key,scope,session?.userId ?? null,notify)
}

export async function checkIn(store:Store,input:Record<string,unknown>,key:string,bookingKey:string|undefined,
  owner?:{business:string;session:Session},notify?:QueueNotifier,verifiedScope?:Query) {
  const appointmentId=id(input.appointmentId)
  const locator=owner ? and(query('a.business_id=? AND a.id=?',owner.business,appointmentId),
    appointmentGuard(owner.session,owner.business,'appointment.check-in')) : verifiedScope ?? await guestScope(appointmentId,bookingKey)
  const row=await store.first<{businessId:string;branchId:string;serviceId:string;staffId:string;name:string;secret:string;passId:string|null}>(query(`
    SELECT a.business_id AS businessId,a.branch_id AS branchId,a.service_id AS serviceId,a.staff_id AS staffId,
      a.customer_name AS name,a.guest_digest AS secret,(SELECT e.id FROM queue_entries e
        WHERE e.business_id=a.business_id AND e.appointment_id=a.id) AS passId
    FROM appointments a WHERE ${locator.text}`,...locator.values))
  if(!row) throw inaccessible()
  const authority=owner ? operationalGuard(owner.session,row.businessId,'appointment.check-in',{branch:query('?',row.branchId)},true) : activeBusiness(row.businessId)
  const currentVisit=query(`EXISTS(SELECT 1 FROM appointments a WHERE a.business_id=? AND a.branch_id=? AND ${locator.text})`,
    row.businessId,row.branchId,...locator.values)
  if(row.passId) {
    const pass=await store.first<{id:string;token:number;day:string;status:string}>(query(`
      SELECT id,token,local_day AS day,status FROM queue_entries WHERE business_id=? AND id=? AND ${authority.text} AND ${currentVisit.text}`,
      row.businessId,row.passId,...authority.values,...currentVisit.values))
    if(!pass) throw inaccessible()
    return pass
  }
  const lanes=await store.list<{id:string}>(query(`
    SELECT id FROM queue_lanes WHERE business_id=? AND branch_id=? AND (service_id IS NULL OR service_id=?)
      AND (staff_id IS NULL OR staff_id=?) AND status<>'closed' AND ${authority.text}
    ORDER BY (service_id IS NOT NULL) DESC,(staff_id IS NOT NULL) DESC,id LIMIT 1`,
    row.businessId,row.branchId,row.serviceId,row.staffId,...authority.values))
  const laneId=nullableId(input.laneId) ?? lanes[0]?.id
  if(!laneId) throw conflict()
  return join(store,row.businessId,{laneId,serviceId:row.serviceId,staffId:row.staffId,appointmentId,
    customerName:row.name,keyDigest:row.secret},key,authority,owner?.session.userId ?? null,notify,Boolean(verifiedScope),currentVisit)
}

const laneTransitions: Readonly<Record<string, readonly [string,string]>> = {
  pause:['open','paused'],resume:['paused','open'],close:['open,paused','closed'],reopen:['closed','open'],
}
const entryTransitions: Readonly<Record<string,readonly [string,string]>> = {
  serve:['called','serving'],complete:['serving','completed'],skip:['waiting,called','skipped'],
  recall:['skipped','waiting'],cancel:['waiting,called,skipped','cancelled'],
  'no-show':['waiting,called','no-show'],return:['called,no-show','waiting'],
}
const queuePermissions:Readonly<Record<string,OperationalPermission>>={
  lane:'queue.configure',pause:'queue.configure',resume:'queue.configure',close:'queue.configure',reopen:'queue.configure',
  policy:'queue.configure','break':'queue.configure','end-break':'queue.configure',
  call:'queue.call',next:'queue.call',serve:'queue.serve',complete:'queue.complete',skip:'queue.skip',recall:'queue.skip',
  return:'queue.skip',cancel:'queue.skip','no-show':'queue.skip',transfer:'queue.transfer',reassign:'queue.reassign',
  priority:'queue.priority',reorder:'queue.priority',
}

function queueConstraint(error:unknown): never {
  if(isConstraint(error,'queue_') || isConstraint(error,'appointment_') || isConstraint(error,'UNIQUE constraint failed')) throw conflict()
  throw error
}

export async function changeQueue(store:Store,business:string,session:Session,input:Record<string,unknown>,key:string,notify?:QueueNotifier) {
  const operation=text(input.operation,22,true)
  if(operation==='join') return walkIn(store,business,input,key,session,notify)
  if(operation==='check-in') return checkIn(store,input,key,undefined,{business,session},notify)
  const permission=Object.hasOwn(queuePermissions,operation) ? queuePermissions[operation] : undefined
  if(!permission) return invalid()
  if(permissionIsSensitive(permission)) requireFresh(session)
  const entryId=operation==='serve' || operation==='complete' ? id(input.entryId) : null
  const assignedStaff=query('(SELECT staff_id FROM queue_entries WHERE business_id=? AND id=?)',business,entryId)
  const assignedService=query('(SELECT service_id FROM queue_entries WHERE business_id=? AND id=?)',business,entryId)
  const audit={type:'queue.'+operation,actor:session.userId,business}

  if(operation==='lane') {
    const scope=workspaceGuard(session,business,'manager')
    const branch=id(input.branchId), name=text(input.name,100,true)
    const service=nullableId(input.serviceId), staff=nullableId(input.staffId), departmentId=nullableId(input.departmentId), mode=text(input.mode,24,true)
    const limit=input.dailyLimit==null ? null : integer(input.dailyLimit,1,1000)
    if(!['balanced','fcfs','appointment-priority'].includes(mode) || !/^[a-z0-9-]{16,56}$/.test(key)) return invalid()
    const existing=await store.first<Lane>(query(laneSelect+' WHERE q.business_id=? AND q.id=? AND '+scope.text,business,'lane-'+key,...scope.values))
    const lane='lane-'+key
    if(existing) {
      if(existing.branchId===branch && existing.name===name && existing.serviceId===service &&
        existing.staffId===staff && existing.mode===mode && existing.dailyLimit===limit) return {id:lane}
      throw conflict()
    }
    const gate=and(scope,query('(SELECT count(*) FROM queue_lanes WHERE business_id=?)<32',business),
      departmentId ? query(`EXISTS(SELECT 1 FROM operation_departments d WHERE d.business_id=? AND d.id=? AND d.branch_id=? AND d.active=1)`,business,departmentId,branch) : query('1'))
    try {
      if(!await guardedWrite(store,audit,gate,approved=>[
        query('INSERT INTO queue_lanes(business_id,id,branch_id,department_id,service_id,staff_id,name,status,mode,daily_limit,epoch) '+
          "SELECT ?,?,?,?,?,?,?,'open',?,?,? WHERE "+approved.text,
          business,lane,branch,departmentId,service,staff,name,mode,limit,crypto.randomUUID(),...approved.values),
      ])) throw conflict()
    } catch(error) {queueConstraint(error)}
    return {id:lane}
  }

  const lookup=operationalGuard(session,business,permission,{branch:query('q.branch_id'),staff:assignedStaff,service:assignedService},true)
  const lane=await laneById(store,business,id(input.laneId),lookup)
  const scope=operationalGuard(session,business,permission,{branch:query('?',lane.branchId),staff:assignedStaff,service:assignedService},true)
  const version=integer(input.version,1,Number.MAX_SAFE_INTEGER)
  if(operation==='policy') {
    const mode=text(input.mode,24,true)
    if(!['balanced','fcfs','appointment-priority'].includes(mode)) return invalid()
    const arrival=integer(input.arrivalMinutes,1,90),early=integer(input.earlyMinutes,0,arrival)
    const late=integer(input.lateMinutes,0,arrival),fairness=integer(input.fairnessMinutes,5,240),burst=integer(input.burstLimit,1,10)
    const latePolicy=input.latePolicy ?? lane.latePolicy
    if(!['allow-grace','demote-walkin','manual-triage','auto-noshow'].includes(String(latePolicy))) return invalid()
    const hours=input.weeklyHours===undefined ? lane.weeklyHours : input.weeklyHours===null ? null :
      schedule({week:input.weeklyHours,overrides:[],blocked:[]})[0]
    const limit=input.dailyLimit==null ? null : integer(input.dailyLimit,1,1000)
    const gate=and(scope,query('EXISTS(SELECT 1 FROM queue_lanes WHERE business_id=? AND id=? AND version=?)',business,lane.id,version))
    const configurationEvent=mode!==lane.mode || limit!==lane.dailyLimit
    if(!await guardedWrite(store,audit,gate,approved=>[
      query('INSERT INTO queue_lane_policies(business_id,lane_id,arrival_minutes,early_minutes,late_minutes,fairness_minutes,burst_limit,weekly_hours,late_policy) '+
        'SELECT ?,?,?,?,?,?,?,?,? WHERE '+approved.text+
        ' ON CONFLICT(business_id,lane_id) DO UPDATE SET arrival_minutes=excluded.arrival_minutes,early_minutes=excluded.early_minutes,'+
        ' late_minutes=excluded.late_minutes,fairness_minutes=excluded.fairness_minutes,burst_limit=excluded.burst_limit,'+
        ' weekly_hours=excluded.weekly_hours,late_policy=excluded.late_policy',
        business,lane.id,arrival,early,late,fairness,burst,hours,String(latePolicy),...approved.values),
      query('UPDATE queue_lanes SET version=version+1,mode=?,daily_limit=? WHERE business_id=? AND id=? AND '+approved.text,
        mode,limit,business,lane.id,...approved.values),
      ...(!configurationEvent ? [query('UPDATE queue_lanes SET event_version=event_version+1 WHERE business_id=? AND id=? AND '+approved.text,
        business,lane.id,...approved.values),
      query("INSERT INTO queue_events SELECT business_id,id,epoch,event_version,NULL,'lane.policy',"+DB_NOW+
        ' FROM queue_lanes WHERE business_id=? AND id=? AND '+approved.text,business,lane.id,...approved.values)] : []),
    ])) throw conflict()
    notify?.(business,[lane.id])
    return {id:lane.id}
  }
  if(operation==='break') {
    const startsAt=integer(input.startsAt,0,8_640_000_000_000_000)
    const endsAt=integer(input.endsAt,startsAt+60_000,startsAt+24*3600_000)
    const reason=text(input.reason,160,true)
    if(reason.length<3) return invalid()
    const breakId=crypto.randomUUID()
    const gate=and(scope,query('EXISTS(SELECT 1 FROM queue_lanes WHERE business_id=? AND id=? AND version=?)',business,lane.id,version))
    if(!await guardedWrite(store,audit,gate,approved=>[
      query(`INSERT INTO queue_lane_breaks(business_id,id,lane_id,starts_at,ends_at,reason,active,created_by,created_at)
        SELECT ?,?,?,?,?,?,1,?,${DB_NOW} WHERE ${approved.text}`,business,breakId,lane.id,startsAt,endsAt,reason,session.userId,...approved.values),
      query('UPDATE queue_lanes SET version=version+1,event_version=event_version+1 WHERE business_id=? AND id=? AND '+approved.text,business,lane.id,...approved.values),
      query("INSERT INTO queue_events SELECT business_id,id,epoch,event_version,NULL,'lane.break',"+DB_NOW+
        ' FROM queue_lanes WHERE business_id=? AND id=? AND '+approved.text,business,lane.id,...approved.values),
    ])) throw conflict()
    notify?.(business,[lane.id])
    return {id:breakId,laneId:lane.id}
  }
  if(operation==='end-break') {
    const breakId=id(input.breakId)
    const gate=and(scope,query('EXISTS(SELECT 1 FROM queue_lane_breaks WHERE business_id=? AND lane_id=? AND id=? AND active=1)',business,lane.id,breakId))
    if(!await guardedWrite(store,audit,gate,approved=>[
      query('UPDATE queue_lane_breaks SET active=0 WHERE business_id=? AND id=? AND '+approved.text,business,breakId,...approved.values),
      query('UPDATE queue_lanes SET version=version+1,event_version=event_version+1 WHERE business_id=? AND id=? AND '+approved.text,business,lane.id,...approved.values),
      query("INSERT INTO queue_events SELECT business_id,id,epoch,event_version,NULL,'lane.break_ended',"+DB_NOW+
        ' FROM queue_lanes WHERE business_id=? AND id=? AND '+approved.text,business,lane.id,...approved.values),
    ])) throw conflict()
    notify?.(business,[lane.id])
    return {id:breakId,active:false}
  }
  const laneTransition=Object.hasOwn(laneTransitions,operation) ? laneTransitions[operation] : undefined
  if(laneTransition) {
    const [from,to]=laneTransition
    const gate=and(scope,query('EXISTS(SELECT 1 FROM queue_lanes WHERE business_id=? AND id=? AND version=? AND status IN '+
      '(SELECT value FROM json_each(?)))',business,lane.id,version,JSON.stringify(from.split(','))))
    if(!await guardedWrite(store,audit,gate,approved=>[
      query('UPDATE queue_lanes SET status=?,version=version+1 WHERE business_id=? AND id=? AND '+approved.text,
        to,business,lane.id,...approved.values),
    ])) throw conflict()
    notify?.(business,[lane.id])
    return {id:lane.id}
  }

  const result=operation==='next' || operation==='call' ?
    await callVisitor(store,business,lane,scope,session,operation,input,version) :
    await changeVisitor(store,business,lane,scope,session,operation,input,version)
  notify?.(business,operation==='transfer' ? [lane.id,id(input.targetLaneId)] : [lane.id])
  return result
}

async function callVisitor(store:Store,business:string,lane:Lane,scope:Query,session:Session,operation:string,
  input:Record<string,unknown>,version:number) {
  if(lane.status!=='open' || (operation==='next' && version!==lane.version)) throw conflict()
  const staffId=nullableId(input.staffId)
  const requested=operation==='call' ? id(input.entryId) : undefined
  const revision=await store.first<{version:number}>(query('SELECT version FROM business_schedule_revision WHERE business_id=?',business))
  const entries=await laneEntries(store,business,lane.id,scope)
  const now=Date.now(), planningTime=Math.ceil(now/minute)*minute
  const staff=(await capacity(store,business,lane,scope,now,entries)).filter(item=>!staffId || item.id===staffId)
  const options=candidates(entries,lane).filter(entry=>!requested || entry.id===requested)
  const schedule={now:planningTime,policy:policy(lane),staff,entries:options,appointmentStreak:lane.appointmentStreak}
  const choice=chooseQueueDispatch(schedule)
  const chosen=entries.find(entry=>entry.id===choice?.entry.id)
  if(!choice || !chosen || (requested && chosen.version!==version)) throw conflict()

  const gate=and(scope,query(
    "EXISTS(SELECT 1 FROM queue_entries WHERE business_id=? AND id=? AND lane_id=? AND version=? AND status='waiting')"+
    " AND EXISTS(SELECT 1 FROM queue_lanes WHERE business_id=? AND id=? AND event_version=? AND status='open')"+
    " AND coalesce((SELECT version FROM business_schedule_revision WHERE business_id=?),0)=?"+
    " AND NOT EXISTS(SELECT 1 FROM appointments a WHERE a.business_id=? AND a.staff_id=?"+
    " AND a.id IS NOT ? AND a.occupied_from<? AND a.occupied_to>? AND ("+
    " a.status IN('pending','confirmed','checked-in') OR (a.status IN('waiting','serving') AND NOT EXISTS("+
    " SELECT 1 FROM queue_entries e WHERE e.business_id=a.business_id AND e.appointment_id=a.id AND e.lane_id=?))))",
    business,chosen.id,lane.id,chosen.version,business,lane.id,lane.eventVersion,business,revision?.version ?? 0,
    business,choice.staffId,chosen.appointmentId,planningTime+chosen.durationMinutes*minute,now,lane.id))
  try {
    if(!await guardedWrite(store,{type:'queue.'+operation,actor:session.userId,business},gate,approved=>[
      query("UPDATE queue_entries SET status='called',staff_id=?,reserved_until=?,version=version+1 WHERE business_id=? AND id=? AND "+approved.text,
        choice.staffId,planningTime+chosen.durationMinutes*minute,business,chosen.id,...approved.values),
      query('UPDATE queue_lanes SET appointment_streak=? WHERE business_id=? AND id=? AND '+approved.text,
        chosen.source==='appointment' ? lane.appointmentStreak+1 : 0,business,lane.id,...approved.values),
      query('INSERT INTO queue_dispatch_decisions SELECT business_id,id,epoch,event_version,?,?,?,?,? FROM queue_lanes'+
        ' WHERE business_id=? AND id=? AND '+approved.text,
        chosen.id,choice.staffId,operation,lane.mode,chosen.priority,business,lane.id,...approved.values),
    ])) throw conflict()
  } catch(error) {queueConstraint(error)}
  return {id:chosen.id}
}


async function changeVisitor(store:Store,business:string,lane:Lane,scope:Query,session:Session,operation:string,
  input:Record<string,unknown>,version:number) {
  const transition=Object.hasOwn(entryTransitions,operation) ? entryTransitions[operation] : undefined
  if(!transition && !['transfer','priority','reassign','reorder'].includes(operation)) return invalid()
  const entryId=id(input.entryId)
  const entry=await store.first<Entry>(query(entrySelect+' WHERE e.business_id=? AND e.id=? AND e.lane_id=? AND '+scope.text,
    business,entryId,lane.id,...scope.values))
  if(!entry) throw inaccessible()
  if(entry.version!==version || (transition && !transition[0].split(',').includes(entry.status))) throw conflict()
  if(operation==='return' && entry.status==='no-show' && entry.appointmentId) throw conflict()
  if(['transfer','priority','reassign','reorder'].includes(operation) && entry.status!=='waiting') throw conflict()
  if(operation==='serve' && lane.status!=='open') throw conflict()
  const changedAppointment=entry.appointmentId && ['serving','completed','cancelled','no-show'].includes(transition?.[1] ?? '')
  const gateParts=[scope,query('EXISTS(SELECT 1 FROM queue_entries WHERE business_id=? AND id=? AND lane_id=? AND version=?)',
    business,entry.id,lane.id,entry.version)]
  if(operation==='return' && entry.status==='no-show') gateParts.push(query(
    "(SELECT count(*) FROM queue_entries WHERE business_id=? AND lane_id=? AND status IN('waiting','called','serving','skipped'))<64",
    business,lane.id))
  let reservedUntil:number | undefined
  if(operation==='serve') {
    const revision=await store.first<{version:number}>(query('SELECT version FROM business_schedule_revision WHERE business_id=?',business))
    const now=Date.now(), planningTime=Math.ceil(now/minute)*minute
    reservedUntil=planningTime+entry.durationMinutes*minute
    const staff=await capacity(store,business,lane,scope,now,[entry],entry)
    if(!staff.some(member=>member.id===entry.staffId && member.compatibleServiceIds.includes(entry.serviceId) &&
      member.working.some(span=>span.start<=planningTime && span.end>=reservedUntil!))) throw conflict()
    gateParts.push(query("EXISTS(SELECT 1 FROM queue_lanes WHERE business_id=? AND id=? AND version=? AND status='open')"+
      ' AND coalesce((SELECT version FROM business_schedule_revision WHERE business_id=?),0)=?'+
      ' AND '+DB_NOW+'<?',business,lane.id,lane.version,business,revision?.version ?? 0,planningTime+minute))
  }
  if(changedAppointment) gateParts.push(query('EXISTS(SELECT 1 FROM appointments WHERE business_id=? AND id=? AND status=?)',
    business,entry.appointmentId,entry.status==='serving'?'serving':'waiting'))

  let updates=query('status=?',transition?.[1] ?? entry.status)
  if(operation==='serve') updates=query('status=?,started_at=max(joined_at,'+DB_NOW+'),reserved_until=?','serving',reservedUntil!)
  if(operation==='complete') updates=query('status=?,completed_at=max(started_at,'+DB_NOW+')','completed')
  const priority=operation==='priority' ? integer(input.priority,0,100) : null
  const manualOrder=operation==='reorder' ? integer(input.manualOrder,1,1000) : null
  const reason=(priority!==null || manualOrder!==null) ? text(input.reason,160,true) : null
  if(priority!==null) updates=query('priority=?',priority)
  if(manualOrder!==null) updates=query('manual_order=?',manualOrder)
  if(operation==='reassign') {
    const newStaff=nullableId(input.staffId)
    if(newStaff) {
      gateParts.push(query(`EXISTS(SELECT 1 FROM operation_staff st JOIN operation_staff_branches sb ON sb.business_id=st.business_id AND sb.staff_id=st.id
        JOIN operation_service_staff ss ON ss.business_id=st.business_id AND ss.staff_id=st.id
        WHERE st.business_id=? AND st.id=? AND st.active=1 AND st.availability_status<>'away'
          AND sb.branch_id=? AND ss.service_id=?
          AND NOT EXISTS(SELECT 1 FROM staff_leave_requests lv WHERE lv.business_id=st.business_id AND lv.staff_id=st.id
            AND lv.status='approved' AND lv.starts_at<=${DB_NOW} AND lv.ends_at>${DB_NOW}))`,
      business,newStaff,entry.branchId,entry.serviceId))
    } else if (entry.appointmentId) throw conflict()
    updates=query('staff_id=?',newStaff)
  }
  if(operation==='transfer') {
    const target=await laneById(store,business,id(input.targetLaneId),scope)
    if(target.id===lane.id || target.branchId!==lane.branchId ||
      (entry.appointmentId && target.staffId && target.staffId!==entry.staffId)) throw conflict()
    const stamp=Date.now(),day=bookingDay(target.timeZone,stamp)
    gateParts.push(laneAdmission(target,stamp),query('EXISTS(SELECT 1 FROM queue_lanes WHERE business_id=? AND id=? AND version=?)',
      business,target.id,target.version))
    gateParts.push(query("(SELECT count(*) FROM queue_entries WHERE business_id=? AND lane_id=? AND status IN('waiting','called','serving','skipped'))<64",business,target.id))
    updates=query('lane_id=?,local_day=?,staff_id=?,token=1+coalesce((SELECT last_token FROM queue_counters WHERE business_id=? AND lane_id=? AND local_day=?),0)',
      target.id,day,target.staffId ?? entry.staffId,business,target.id,day)
  }
  try {
    if(!await guardedWrite(store,{type:'queue.'+operation,actor:session.userId,business},and(...gateParts),approved=>[
      query('UPDATE queue_entries SET '+updates.text+',version=version+1 WHERE business_id=? AND id=? AND '+approved.text,
        ...updates.values,business,entry.id,...approved.values),
      ...(priority!==null ? [query('INSERT INTO queue_priority_history SELECT ?,?,?,?,?,?,?,?,'+DB_NOW+' WHERE '+approved.text,
        business,lane.id,entry.id,entry.version+1,session.userId,entry.priority,priority,reason,...approved.values)] : []),
      ...(manualOrder!==null ? [query('INSERT INTO queue_priority_history SELECT ?,?,?,?,?,?,?,?,'+DB_NOW+' WHERE '+approved.text,
        business,lane.id,entry.id,entry.version+1,session.userId,entry.manualOrder ?? 0,manualOrder,`reorder:${reason}`,...approved.values)] : []),
      ...(changedAppointment && transition ? [
        query('UPDATE appointments SET status=?,version=version+1 WHERE business_id=? AND id=? AND '+approved.text,
          transition[1],business,entry.appointmentId,...approved.values),
        query('INSERT INTO appointment_events SELECT business_id,id,version,status,?,'+DB_NOW+
          ' FROM appointments WHERE business_id=? AND id=? AND '+approved.text,
          session.userId,business,entry.appointmentId,...approved.values),
      ] : []),
    ])) throw conflict()
  } catch(error) {queueConstraint(error)}
  return {id:entry.id}
}

export async function guestAccess(entryId:string,key:string|undefined) {
  if(!validSecret(key)) throw inaccessible()
  return query('e.id=? AND e.guest_digest=? AND e.joined_at>'+DB_NOW+'-604800000 AND '+
    independentQueueProof+' AND NOT EXISTS(SELECT 1 FROM restore_quarantine) AND '+
    "EXISTS(SELECT 1 FROM businesses t WHERE t.id=e.business_id AND t.status='active') AND "+
    'EXISTS(SELECT 1 FROM operation_branches b WHERE b.business_id=e.business_id AND b.id=e.branch_id AND b.active=1) AND '+
    `NOT EXISTS(SELECT 1 FROM guest_credential_states gs WHERE gs.business_id=e.business_id
      AND (gs.legacy_proof_revoked=1 OR gs.fully_revoked=1)
      AND ((gs.kind='queue' AND gs.visit_id=e.id)
        OR (e.appointment_id IS NOT NULL AND gs.kind='appointment' AND gs.visit_id=e.appointment_id))) AND `+
    `NOT EXISTS(SELECT 1 FROM guest_credential_families gf WHERE gf.business_id=e.business_id
      AND (gf.legacy_proof_revoked=1 OR gf.fully_revoked=1)
      AND gf.family_kind=CASE WHEN e.appointment_id IS NOT NULL THEN 'appointment' ELSE 'queue' END
      AND gf.family_visit_id=coalesce(e.appointment_id,e.id))`,
    entryId,await digest(key))
}

export async function queueGuestTarget(store:Store,entryId:string,key:string|undefined) {
  const scope=await guestAccess(entryId,key)
  return store.first<{businessId:string;laneId:string}>(query(
    'SELECT business_id AS businessId,lane_id AS laneId FROM queue_entries e WHERE '+scope.text,...scope.values))
}

export async function cancelWalkIn(store:Store,entryId:string,key:string|undefined,notify?:QueueNotifier) {
  const scope=await guestAccess(entryId,key)
  const updated=await store.first<{businessId:string;laneId:string}>(query(
    "UPDATE queue_entries AS e SET status='cancelled',version=version+1 WHERE e.source='walk-in'"+
    " AND e.status IN('waiting','skipped') AND "+scope.text+
    ' RETURNING business_id AS businessId,lane_id AS laneId',...scope.values))
  if(updated) notify?.(updated.businessId,[updated.laneId])
  else {
    const entry=await store.first<{source:string;status:string}>(query(
      'SELECT source,status FROM queue_entries e WHERE '+scope.text,...scope.values))
    if(!entry) throw inaccessible()
    if(entry.status!=='cancelled' || entry.source!=='walk-in') throw conflict()
  }
  return {id:entryId,status:'cancelled'}
}

export async function queuePass(store:Store,entryId:string,key:string|undefined, verifiedScope?:Query, revealName=false) {
  const access=verifiedScope ?? await guestAccess(entryId,key)
  for(let attempt=0;attempt<2;attempt++) {
    const pass=await readQueuePass(store,access,revealName)
    if(pass) return pass
  }
  throw conflict()
}

async function readQueuePass(store:Store,access:Query,revealName:boolean) {
  const record=await store.first<Entry & {businessId:string;branchName:string;businessName:string;serviceName:string;
    assignedStaffName:string|null;epoch:string;eventVersion:number}>(query(
    entrySelect.replace('SELECT e.id','SELECT e.business_id AS businessId,s.name AS serviceName,b.display_name AS branchName,'+
      "json_extract(p.profile_json,'$.name') AS businessName,m.name AS assignedStaffName,q.epoch,q.event_version AS eventVersion,e.id")+
    ' JOIN branches b ON b.business_id=e.business_id AND b.id=e.branch_id'+
    ' JOIN business_profiles p ON p.business_id=e.business_id'+
    ' LEFT JOIN operation_staff m ON m.business_id=e.business_id AND m.id=e.staff_id'+
    ' JOIN queue_lanes q ON q.business_id=e.business_id AND q.id=e.lane_id'+
    ' WHERE '+access.text,...access.values))
  if(!record) throw inaccessible()
  const {businessId,branchName,businessName,serviceName,id,token,day,status,appointmentId,assignedStaffName}=record
  const scope=activeBusiness(businessId)
  const lane=await laneById(store,businessId,record.laneId,scope)
  if(lane.epoch!==record.epoch || lane.eventVersion!==record.eventVersion) return
  const entries=await laneEntries(store,businessId,lane.id,scope)
  const now=Date.now()
  const numbers=entries.filter(entry=>entry.day===day && (entry.status==='called' || entry.status==='serving')).map(entry=>entry.token)
  const simulation=status==='waiting' ? await queueEstimates(store,businessId,lane,scope,now,entries) : []
  const result=simulation.find(entry=>entry.entryId===id)
  const estimate=waitRange(result,now)
  const ranked=status==='waiting' ? rankWaitingCandidates(candidates(entries,lane),now,policy(lane),lane.appointmentStreak,simulation) : []
  const ordinalIndex=status==='waiting' ? ranked.findIndex(item=>item.id===id) : -1
  const position=ordinalIndex>=0 ? ordinalIndex+1 : null
  const ahead=ordinalIndex>=0 ? ordinalIndex : undefined
  const totalWaiting=ranked.length
  const canCancel=record.source==='walk-in' && ['waiting','skipped'].includes(status)
  if(!await store.first(query('SELECT 1 FROM queue_entries e JOIN queue_lanes q ON q.business_id=e.business_id AND q.id=e.lane_id'+
    ' WHERE q.epoch=? AND q.event_version=? AND '+access.text,lane.epoch,lane.eventVersion,...access.values))) return
  return {id,laneId:record.laneId,token,displayToken:record.displayToken,originToken:record.originToken,originLaneId:record.originLaneId,
    day,status,branchName,businessName,serviceName,appointmentId,assignedStaffName,canCancel,ahead,position,totalWaiting,estimate,
    estimateEvidence:result?.durationEvidence,
    checkedIn:true,checkedInAt:record.joinedAt,
    lateArrival:record.source==='appointment' && record.appointmentAt!==null && record.joinedAt>record.appointmentAt+lane.lateMinutes*minute,
    ...(revealName ? {customerName:record.customerName} : {}),
    plannedServiceMinutes:record.durationMinutes-record.bufferMinutes,
    estimatedStart:estimate ? {earliest:now+estimate.min*minute,latest:now+estimate.max*minute} : null,
    appointmentAt:record.appointmentAt,serving:numbers,laneStatus:lane.status,epoch:lane.epoch,version:lane.eventVersion}
}


interface ConsolidationEvaluation {
  compatible: boolean
  reasons: string[]
  source: Lane
  destination: Lane
  waitingEntries: Entry[]
  activeClaims: number
  skippedCount: number
  destActiveCount: number
  destLastToken: number
  destDay: string
  previewEntries: {
    entryId: string
    sourceToken: number
    destinationToken: number
    displayToken: string
    source: string
    appointmentId: string | null
    customerName: string
  }[]
}

async function evaluateConsolidation(
  store: Store,
  business: string,
  sourceLaneId: string,
  destinationLaneId: string,
  scope: Query,
  stamp: number,
): Promise<ConsolidationEvaluation> {
  const source = await laneById(store, business, sourceLaneId, scope)
  const destination = await laneById(store, business, destinationLaneId, scope)
  const reasons: string[] = []
  if (source.id === destination.id) reasons.push('same_lane')
  if (source.branchId !== destination.branchId) reasons.push('different_branch')
  if (source.status === 'closed') reasons.push('source_lane_closed')
  if (destination.status === 'closed') reasons.push('destination_lane_closed')
  if (source.mode !== destination.mode) reasons.push('incompatible_queue_mode')
  if (destination.serviceId !== null && destination.serviceId !== source.serviceId) reasons.push('incompatible_lane_service')
  if (destination.staffId !== null && destination.staffId !== source.staffId) reasons.push('incompatible_lane_staff')
  if (destination.arrivalMinutes < source.arrivalMinutes || destination.earlyMinutes < source.earlyMinutes ||
      destination.lateMinutes < source.lateMinutes) {
    reasons.push('incompatible_lane_policy')
  }
  if (destination.weeklyHours !== null && destination.weeklyHours !== source.weeklyHours) {
    const destCal = laneCalendar(destination)
    if (destCal && !findAvailability({ from: Math.floor(stamp / minute) * minute, to: Math.floor(stamp / minute) * minute + minute,
        now: Math.floor(stamp / minute) * minute, durationMinutes: 1, stepMinutes: 1, limit: 1, calendars: [destCal] }).length) {
      reasons.push('destination_outside_operating_hours')
    }
  }
  const sourceEntries = await store.list<Entry>(query(
    `${entrySelect} WHERE e.business_id=? AND e.lane_id=? AND e.status IN ('waiting','called','serving','skipped')
     AND ${scope.text} ORDER BY e.joined_at,e.id LIMIT 65`,
    business, source.id, ...scope.values))
  const activeClaims = sourceEntries.filter(item => item.status === 'called' || item.status === 'serving').length
  const skippedCount = sourceEntries.filter(item => item.status === 'skipped').length
  const waitingEntries = sourceEntries.filter(item => item.status === 'waiting')
  if (activeClaims > 0) reasons.push('source_has_active_service_claims')
  if (skippedCount > 0) reasons.push('source_has_skipped_entries')

  if (waitingEntries.length > 0) {
    const serviceIds = JSON.stringify([...new Set(waitingEntries.map(item => item.serviceId))])
    const activeServices = new Set((await store.list<{ service_id: string }>(query(
      `SELECT service_id FROM queue_active_service_branch WHERE business_id=? AND branch_id=? AND service_id IN (SELECT value FROM json_each(?))`,
      business, destination.branchId, serviceIds))).map(row => row.service_id))
    const activeStaffRows = await store.list<{ staff_id: string; service_id: string }>(query(
      `SELECT sb.staff_id,ss.service_id FROM queue_active_staff_branch sb
       JOIN operation_service_staff ss ON ss.business_id=sb.business_id AND ss.staff_id=sb.staff_id
       WHERE sb.business_id=? AND sb.branch_id=?`,
      business, destination.branchId))
    const qualifiedPairs = new Set(activeStaffRows.map(row => `${row.staff_id}:${row.service_id}`))

    for (const entry of waitingEntries) {
      if (destination.serviceId !== null && destination.serviceId !== entry.serviceId) {
        reasons.push(`entry_service_incompatible:${entry.id}`)
      }
      if (!activeServices.has(entry.serviceId)) {
        reasons.push(`entry_service_inactive:${entry.id}`)
      }
      if (destination.staffId !== null && entry.staffId !== null && destination.staffId !== entry.staffId) {
        reasons.push(entry.appointmentId ? `appointment_staff_constraint:${entry.id}` : `entry_staff_incompatible:${entry.id}`)
      }
      const effectiveStaff = destination.staffId ?? entry.staffId
      if (effectiveStaff !== null && !qualifiedPairs.has(`${effectiveStaff}:${entry.serviceId}`)) {
        reasons.push(`staff_not_qualified:${entry.id}`)
      }
    }
  }

  const destDay = bookingDay(destination.timeZone, stamp)
  const [destActiveRow, counterRow] = await Promise.all([
    store.first<{ count: number }>(query(
      `SELECT count(*) AS count FROM queue_entries WHERE business_id=? AND lane_id=? AND status IN ('waiting','called','serving','skipped')`,
      business, destination.id)),
    store.first<{ last_token: number }>(query(
      `SELECT last_token FROM queue_counters WHERE business_id=? AND lane_id=? AND local_day=?`,
      business, destination.id, destDay)),
  ])
  const destActiveCount = destActiveRow?.count ?? 0
  const destLastToken = counterRow?.last_token ?? 0
  if (destActiveCount + waitingEntries.length > 64) reasons.push('destination_capacity_exceeded')
  if (destination.dailyLimit !== null && destLastToken + waitingEntries.length > destination.dailyLimit) {
    reasons.push('destination_daily_limit_exceeded')
  }

  const uniqueReasons = [...new Set(reasons)]
  const previewEntries = waitingEntries.map((entry, idx) => {
    const destinationToken = destLastToken + idx + 1
    const originToken = entry.originToken ?? entry.token
    const displayToken = entry.displayToken ??
      (destinationToken === originToken && destDay === entry.day ? String(originToken) : `${source.name.slice(0, 12)} #${originToken}`)
    return {
      entryId: entry.id,
      sourceToken: originToken,
      destinationToken,
      displayToken,
      source: entry.source,
      appointmentId: entry.appointmentId,
      customerName: entry.customerName,
    }
  })
  return {
    compatible: uniqueReasons.length === 0,
    reasons: uniqueReasons,
    source,
    destination,
    waitingEntries,
    activeClaims,
    skippedCount,
    destActiveCount,
    destLastToken,
    destDay,
    previewEntries,
  }
}

export async function consolidationPreview(
  store: Store,
  business: string,
  session: Session,
  sourceLaneId: string,
  destinationLaneId: string,
) {
  const scope = workspaceGuard(session, business, 'manager')
  const evalResult = await evaluateConsolidation(store, business, id(sourceLaneId), id(destinationLaneId), scope, Date.now())
  return {
    compatible: evalResult.compatible,
    reasons: evalResult.reasons,
    sourceLane: { id: evalResult.source.id, name: evalResult.source.name, mode: evalResult.source.mode, version: evalResult.source.version, status: evalResult.source.status },
    destinationLane: { id: evalResult.destination.id, name: evalResult.destination.name, mode: evalResult.destination.mode, version: evalResult.destination.version, status: evalResult.destination.status },
    activeClaims: evalResult.activeClaims,
    skippedCount: evalResult.skippedCount,
    movedCount: evalResult.waitingEntries.length,
    entries: evalResult.previewEntries,
  }
}

export async function consolidateLanes(
  store: Store,
  business: string,
  session: Session,
  input: Record<string, unknown>,
  requestKey: string,
  notify?: QueueNotifier,
) {
  requireFresh(session)
  if (!/^[a-zA-Z0-9-]{16,64}$/.test(requestKey)) return invalid()
  const sourceLaneId = id(input.sourceLaneId)
  const destinationLaneId = id(input.destinationLaneId)
  const sourceVersion = integer(input.sourceVersion, 1, Number.MAX_SAFE_INTEGER)
  const destinationVersion = integer(input.destinationVersion, 1, Number.MAX_SAFE_INTEGER)
  const scope = workspaceGuard(session, business, 'manager')
  const fingerprint = await digest(JSON.stringify([sourceLaneId, destinationLaneId, sourceVersion, destinationVersion]))

  const existing = await store.first<{ id: string; fingerprint: string; movedCount: number }>(query(
    `SELECT id,fingerprint,moved_count AS movedCount FROM queue_consolidation_batches
     WHERE business_id=? AND request_key=? AND ${scope.text}`,
    business, requestKey, ...scope.values))
  if (existing) {
    if (existing.fingerprint !== fingerprint) throw conflict()
    const entries = await store.list(query(
      `SELECT entry_id AS entryId,source_token AS sourceToken,destination_token AS destinationToken,display_token AS displayToken
       FROM queue_consolidation_entries WHERE business_id=? AND consolidation_id=? ORDER BY destination_token`,
      business, existing.id))
    return { consolidationId: existing.id, movedCount: existing.movedCount, entries, replayed: true }
  }

  const stamp = Date.now()
  const evaluation = await evaluateConsolidation(store, business, sourceLaneId, destinationLaneId, scope, stamp)
  if (evaluation.source.version !== sourceVersion || evaluation.destination.version !== destinationVersion) throw conflict()
  if (!evaluation.compatible) {
    throw new Rejected(409, evaluation.reasons[0] ?? 'incompatible_lanes')
  }

  const consolidationId = crypto.randomUUID()
  const { source, destination, waitingEntries, destDay, previewEntries } = evaluation
  const batchGate = and(
    scope,
    laneAdmission(destination, stamp),
    query(`NOT EXISTS(SELECT 1 FROM queue_consolidation_batches WHERE business_id=? AND request_key=?)`, business, requestKey),
    query(`EXISTS(SELECT 1 FROM queue_lanes WHERE business_id=? AND id=? AND version=? AND event_version=? AND status<>'closed')`,
      business, source.id, sourceVersion, source.eventVersion),
    query(`EXISTS(SELECT 1 FROM queue_lanes WHERE business_id=? AND id=? AND version=? AND event_version=? AND status<>'closed')`,
      business, destination.id, destinationVersion, destination.eventVersion),
    query(`NOT EXISTS(SELECT 1 FROM queue_entries WHERE business_id=? AND lane_id=? AND status IN ('called','serving','skipped'))`,
      business, source.id),
    query(`(SELECT count(*) FROM queue_entries WHERE business_id=? AND lane_id=? AND status='waiting')=?`,
      business, source.id, waitingEntries.length),
    query(`(SELECT count(*) FROM queue_entries WHERE business_id=? AND lane_id=? AND status IN ('waiting','called','serving','skipped'))+?<=64`,
      business, destination.id, waitingEntries.length),
  )

  try {
    const written = await guardedWrite(
      store,
      { type: 'queue.consolidate', actor: session.userId, business },
      batchGate,
      approved => [
        query(`INSERT INTO queue_consolidation_batches
          SELECT ?,?,?,?,?,?,?,?,?,?,${DB_NOW} WHERE ${approved.text}`,
        business, consolidationId, requestKey, fingerprint, source.id, destination.id, session.userId,
        source.epoch, destination.epoch, waitingEntries.length, ...approved.values),
        ...waitingEntries.flatMap((entry, idx) => {
          const preview = previewEntries[idx]!
          const batchCreated = query(`EXISTS(SELECT 1 FROM queue_consolidation_batches WHERE business_id=? AND id=?)`,
            business, consolidationId)
          return [
            query(`UPDATE queue_entries SET lane_id=?,local_day=?,staff_id=?,token=?,
                origin_lane_id=coalesce(origin_lane_id,?),origin_token=coalesce(origin_token,?),
                display_token=?,version=version+1
              WHERE business_id=? AND id=? AND lane_id=? AND version=? AND status='waiting' AND ${batchCreated.text}`,
            destination.id, destDay, destination.staffId ?? entry.staffId, preview.destinationToken,
            source.id, entry.token, preview.displayToken,
            business, entry.id, source.id, entry.version, ...batchCreated.values),
            query(`INSERT INTO queue_consolidation_entries
              SELECT ?,?,?,?,?,?,?,?,?,? WHERE ${batchCreated.text} AND EXISTS(
                SELECT 1 FROM queue_entries WHERE business_id=? AND id=? AND lane_id=? AND token=?)`,
            business, consolidationId, entry.id, source.id, preview.sourceToken, entry.day,
            destination.id, preview.destinationToken, destDay, preview.displayToken,
            ...batchCreated.values, business, entry.id, destination.id, preview.destinationToken),
          ]
        }),
        query(`UPDATE queue_lanes SET status='closed',version=version+1
          WHERE business_id=? AND id=? AND version=? AND EXISTS(
            SELECT 1 FROM queue_consolidation_batches WHERE business_id=? AND id=?)`,
        business, source.id, sourceVersion, business, consolidationId),
      ],
    )
    if (!written) throw conflict()
  } catch (error) {
    const replayBatch = await store.first<{ id: string; fingerprint: string; movedCount: number }>(query(
      `SELECT id,fingerprint,moved_count AS movedCount FROM queue_consolidation_batches
       WHERE business_id=? AND request_key=? AND ${scope.text}`,
      business, requestKey, ...scope.values))
    if (replayBatch) {
      if (replayBatch.fingerprint !== fingerprint) throw conflict()
      const entries = await store.list(query(
        `SELECT entry_id AS entryId,source_token AS sourceToken,destination_token AS destinationToken,display_token AS displayToken
         FROM queue_consolidation_entries WHERE business_id=? AND consolidation_id=? ORDER BY destination_token`,
        business, replayBatch.id))
      return { consolidationId: replayBatch.id, movedCount: replayBatch.movedCount, entries, replayed: true }
    }
    queueConstraint(error)
  }

  notify?.(business, [source.id, destination.id])
  return {
    consolidationId,
    movedCount: waitingEntries.length,
    entries: previewEntries.map(({ entryId, sourceToken, destinationToken, displayToken }) => ({
      entryId, sourceToken, destinationToken, displayToken,
    })),
    replayed: false,
  }
}

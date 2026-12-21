import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Query, type Store } from '../persistence/d1/store'
import { appointmentArrivalElapsed, waitlistSlotScope } from './booking'
import { operationalGuard } from './operational-permissions'
import { flag } from './operations-input'

function authority(session:Session,business:string,branch:string,write=false) {
  return and(operationalGuard(session,business,'queue.configure',{branch:query('?',branch)},write),
    query('EXISTS(SELECT 1 FROM operation_branches WHERE business_id=? AND id=? AND active=1)',business,branch))
}

export async function appointmentJobPolicy(store:Store,session:Session,business:string,branch:string) {
  const scope=authority(session,business,branch,true)
  if(!await store.first(query('SELECT 1 WHERE '+scope.text,...scope.values))) throw new Rejected(404,'workspace_unavailable')
  const policy=await store.first<{noShow:number;waitlist:number;reminder24:number|null;reminder2:number|null}>(query(
    `SELECT coalesce(j.mark_no_show,0) AS noShow,coalesce(j.match_waitlist,0) AS waitlist,
    r.day_before AS reminder24,r.two_hours_before AS reminder2
    FROM operation_branches b
    LEFT JOIN appointment_job_policy j ON j.business_id=b.business_id AND j.branch_id=b.id
    LEFT JOIN appointment_reminder_policy r ON r.business_id=b.business_id AND r.branch_id=b.id
    WHERE b.business_id=? AND b.id=? AND ${scope.text}`,business,branch,...scope.values))
  if(!policy) throw new Rejected(404,'workspace_unavailable')
  return policy.reminder24===null ? {noShow:policy.noShow,waitlist:policy.waitlist} : policy
}

export async function updateAppointmentJobs(store:Store,session:Session,business:string,branch:string,input:Record<string,unknown>) {
  requireFresh(session)
  const noShow=flag(input.noShow),waitlist=flag(input.waitlist)
  const reminders=input.reminder24!==undefined || input.reminder2!==undefined
    ? {reminder24:flag(input.reminder24),reminder2:flag(input.reminder2)} : undefined
  const scope=authority(session,business,branch,true)
  const changed=await guardedWrite(store,{type:'appointments.jobs.configured',actor:session.userId,business},scope,gate=>[
    query(`INSERT INTO appointment_job_policy SELECT ?,?,?,? WHERE ${gate.text}
      ON CONFLICT(business_id,branch_id) DO UPDATE SET mark_no_show=excluded.mark_no_show,match_waitlist=excluded.match_waitlist`,
    business,branch,noShow,waitlist,...gate.values),
    ...(reminders ? [query(`INSERT INTO appointment_reminder_policy SELECT ?,?,?,? WHERE ${gate.text}
      ON CONFLICT(business_id,branch_id) DO UPDATE SET day_before=excluded.day_before,two_hours_before=excluded.two_hours_before`,
    business,branch,reminders.reminder24,reminders.reminder2,...gate.values)] : []),
  ])
  if(!changed) throw new Rejected(404,'workspace_unavailable')
  return {noShow,waitlist,...reminders}
}

export const pendingNoShows=`a.status='confirmed' AND ${appointmentArrivalElapsed} AND NOT EXISTS(
  SELECT 1 FROM queue_entries q WHERE q.business_id=a.business_id AND q.appointment_id=a.id)`
const enabled=(business:string,branch:string,column:'mark_no_show'|'match_waitlist')=>query(
  `EXISTS(SELECT 1 FROM appointment_job_policy WHERE business_id=? AND branch_id=? AND ${column}=1)`,business,branch)
const published=(business:string)=>query('EXISTS(SELECT 1 FROM business_profiles WHERE business_id=? AND published=1)',business)

export async function runAppointmentJobs(store:Store,session:Session,business:string,branch:string) {
  requireFresh(session)
  const scope=authority(session,business,branch,true)
  if(!await store.first(query('SELECT 1 WHERE '+scope.text,...scope.values))) throw new Rejected(404,'workspace_unavailable')
  const noShow=enabled(business,branch,'mark_no_show')
  const match=and(enabled(business,branch,'match_waitlist'),published(business))
  const candidates=await store.list<{id:string;version:number}>(query(
    `SELECT a.id,a.version FROM appointments a WHERE a.business_id=? AND a.branch_id=? AND a.starts_at<${DB_NOW}
      AND ${pendingNoShows} AND ${noShow.text} AND ${scope.text} ORDER BY a.starts_at,a.id LIMIT 12`,
  business,branch,...noShow.values,...scope.values))
  const commands=(gate:Query)=>candidates.flatMap(item=>[
    query(`UPDATE appointments AS a SET status='no-show',version=version+1
      WHERE a.business_id=? AND a.branch_id=? AND a.id=? AND a.version=? AND ${pendingNoShows}
        AND ${noShow.text} AND ${gate.text}`,
    business,branch,item.id,item.version,...noShow.values,...gate.values),
    query(`INSERT INTO appointment_events SELECT ?,?,?,'no-show',?,${DB_NOW} WHERE changes()=1`,
      business,item.id,item.version+1,session.userId),
  ])
  // The current offer row is the acceptance fence. History prevents reoffering the same slot to the same customer.
  const cursor = await store.first<{ starts_at: number; appointment_id: string }>(query(
    `SELECT starts_at,appointment_id FROM waitlist_scan_cursor WHERE business_id=? AND branch_id=? AND ${scope.text}`,
    business,branch,...scope.values))
  const cursorGuard = cursor ? query(`EXISTS(SELECT 1 FROM waitlist_scan_cursor
    WHERE business_id=? AND branch_id=? AND starts_at=? AND appointment_id=?)`,business,branch,cursor.starts_at,cursor.appointment_id)
    : query('NOT EXISTS(SELECT 1 FROM waitlist_scan_cursor WHERE business_id=? AND branch_id=?)',business,branch)
  const appointments=query(`SELECT a.business_id,a.id,a.starts_at,
      (SELECT w.id FROM booking_waitlist w WHERE w.business_id=a.business_id AND w.branch_id=a.branch_id
        AND w.service_id=a.service_id AND w.created_at>${DB_NOW}-604800000 AND ${waitlistSlotScope}
        AND NOT EXISTS(SELECT 1 FROM booking_waitlist_withdrawals x WHERE x.business_id=w.business_id AND x.waitlist_id=w.id)
        AND NOT EXISTS(SELECT 1 FROM booking_waitlist_offers o WHERE o.business_id=w.business_id AND o.waitlist_id=w.id
          AND (o.accepted_id IS NOT NULL OR o.expires_at>${DB_NOW}))
        AND NOT EXISTS(SELECT 1 FROM booking_waitlist_offer_attempts h WHERE h.business_id=a.business_id
          AND h.cancelled_id=a.id AND h.waitlist_id=w.id)
        ORDER BY w.created_at,w.id LIMIT 1) AS candidate
    FROM appointments a WHERE a.business_id=? AND a.branch_id=? AND a.status='cancelled'
      AND a.starts_at>${DB_NOW}+60000 AND a.starts_at<${DB_NOW}+604800000
      AND (a.starts_at,a.id)>(?,?)
      AND NOT EXISTS(SELECT 1 FROM booking_waitlist_offers o WHERE o.business_id=a.business_id AND o.cancelled_id=a.id
        AND (o.accepted_id IS NOT NULL OR o.expires_at>${DB_NOW}))
      AND (SELECT count(*) FROM booking_waitlist_offer_attempts h WHERE h.business_id=a.business_id AND h.cancelled_id=a.id)<3
    ORDER BY a.starts_at,a.id LIMIT 12`,business,branch,cursor?.starts_at ?? 0,cursor?.appointment_id ?? '')
  const slots=await store.list<{ id:string; starts_at:number; candidate:string|null }>(query(`SELECT id,starts_at,candidate
    FROM (${appointments.text}) WHERE ${match.text} AND ${scope.text}`, ...appointments.values,...match.values,...scope.values))
  const candidate=slots.find(slot=>slot.candidate)
  const last=slots.length===12 && !candidate ? slots.at(-1) : undefined
  if(!candidates.length&&!candidate&&!last&&!cursor) return {processed:false,noShowCandidates:0}
  const advance=and(match,cursorGuard)
  const committed=await guardedWrite(store,{type:'appointments.jobs.run',actor:session.userId,business},scope,gate=>[
    ...commands(gate),
    ...(candidate ? [query(`INSERT INTO booking_waitlist_offers SELECT business_id,id,candidate,starts_at,min(starts_at,${DB_NOW}+900000),NULL
      FROM (${appointments.text}) WHERE candidate IS NOT NULL AND ${advance.text} AND ${gate.text}
      ORDER BY starts_at,id LIMIT 1 ON CONFLICT(business_id,cancelled_id) DO UPDATE SET
        waitlist_id=excluded.waitlist_id,expires_at=excluded.expires_at
      WHERE booking_waitlist_offers.accepted_id IS NULL AND booking_waitlist_offers.expires_at<=${DB_NOW}`,
    ...appointments.values,...advance.values,...gate.values)] : []),
    ...(last ? [query(`INSERT INTO waitlist_scan_cursor SELECT ?,?,?,? WHERE ${advance.text} AND ${gate.text}
      ON CONFLICT(business_id,branch_id) DO UPDATE SET starts_at=excluded.starts_at,appointment_id=excluded.appointment_id`,
    business,branch,last.starts_at,last.id,...advance.values,...gate.values)] : cursor ? [query(`DELETE FROM waitlist_scan_cursor
      WHERE business_id=? AND branch_id=? AND ${advance.text} AND ${gate.text}`,business,branch,...advance.values,...gate.values)] : []),
  ])
  if(!committed) throw new Rejected(409,'appointment_change_unavailable')
  return {processed:true,noShowCandidates:candidates.length}
}

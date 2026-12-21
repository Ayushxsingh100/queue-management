import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Query, type Store } from '../persistence/d1/store'
import { appointmentArrivalElapsed } from './booking'
import { operationalGuard } from './operational-permissions'
import { flag } from './operations-input'
import { reconcileReminderPolicyPage } from './reminder-reconciliation'
import { waitlistPage } from './waitlist-matching'

function authority(session:Session,business:string,branch:string,write=false) {
  return and(operationalGuard(session,business,'queue.configure',{branch:query('?',branch)},write),
    query('EXISTS(SELECT 1 FROM operation_branches WHERE business_id=? AND id=? AND active=1)',business,branch))
}

export async function appointmentJobPolicy(store:Store,session:Session,business:string,branch:string) {
  const scope=authority(session,business,branch,true)
  if(!await store.first(query('SELECT 1 WHERE '+scope.text,...scope.values))) throw new Rejected(404,'workspace_unavailable')
  const policy=await store.first<{noShow:number;waitlist:number;reminder24:number|null;reminder2:number|null;eventInbox:number|null}>(query(
    `SELECT coalesce(j.mark_no_show,0) AS noShow,coalesce(j.match_waitlist,0) AS waitlist,
    r.day_before AS reminder24,r.two_hours_before AS reminder2,g.enabled AS eventInbox
    FROM operation_branches b
    LEFT JOIN appointment_job_policy j ON j.business_id=b.business_id AND j.branch_id=b.id
    LEFT JOIN appointment_reminder_policy r ON r.business_id=b.business_id AND r.branch_id=b.id
    LEFT JOIN local_system_job_grants g ON g.business_id=b.business_id AND g.branch_id=b.id AND g.capability='notification-dispatch'
    WHERE b.business_id=? AND b.id=? AND ${scope.text}`,business,branch,...scope.values))
  if(!policy) throw new Rejected(404,'workspace_unavailable')
  const {noShow,waitlist,reminder24,reminder2,eventInbox}=policy
  return {noShow,waitlist,...(reminder24===null ? {} : {reminder24,reminder2}),...(eventInbox===null ? {} : {eventInbox})}
}

export async function updateAppointmentJobs(store:Store,session:Session,business:string,branch:string,input:Record<string,unknown>) {
  requireFresh(session)
  const noShow=flag(input.noShow),waitlist=flag(input.waitlist)
  const reminders=input.reminder24!==undefined || input.reminder2!==undefined
    ? {reminder24:flag(input.reminder24),reminder2:flag(input.reminder2)} : undefined
  const eventInbox=input.eventInbox===undefined ? undefined : flag(input.eventInbox)
  const scope=authority(session,business,branch,true)
  const changed=await guardedWrite(store,{type:'appointments.jobs.configured',actor:session.userId,business},scope,gate=>[
    query(`INSERT INTO appointment_job_policy SELECT ?,?,?,? WHERE ${gate.text}
      ON CONFLICT(business_id,branch_id) DO UPDATE SET mark_no_show=excluded.mark_no_show,match_waitlist=excluded.match_waitlist`,
    business,branch,noShow,waitlist,...gate.values),
    ...(reminders ? [query(`INSERT INTO appointment_reminder_policy SELECT ?,?,?,? WHERE ${gate.text}
      ON CONFLICT(business_id,branch_id) DO UPDATE SET day_before=excluded.day_before,two_hours_before=excluded.two_hours_before`,
    business,branch,reminders.reminder24,reminders.reminder2,...gate.values)] : []),
    ...(eventInbox===undefined ? [] : [query(`INSERT INTO local_system_job_grants(business_id,branch_id,capability,enabled)
      SELECT ?,?,'notification-dispatch',? WHERE ${gate.text}
        AND EXISTS(SELECT 1 FROM businesses WHERE id=? AND slug LIKE 'synthetic-%')
      ON CONFLICT(business_id,branch_id,capability) DO UPDATE SET enabled=excluded.enabled`,
    business,branch,eventInbox,...gate.values,business)]),
  ])
  if(!changed) throw new Rejected(404,'workspace_unavailable')
  return appointmentJobPolicy(store,session,business,branch)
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
  const reminders=await reconcileReminderPolicyPage(store,and(scope,query('r.business_id=? AND r.branch_id=?',business,branch)))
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
  const page=await waitlistPage(store,business,branch,and(match,scope))
  if(!candidates.length&&!page.hasWork) return {processed:reminders,noShowCandidates:0}
  const committed=await guardedWrite(store,{type:'appointments.jobs.run',actor:session.userId,business},scope,gate=>[
    ...commands(gate),...page.commands(and(match,gate)),
  ])
  if(!committed) throw new Rejected(409,'appointment_change_unavailable')
  return {processed:true,noShowCandidates:candidates.length}
}

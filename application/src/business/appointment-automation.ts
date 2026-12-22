import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { operationalGuard } from './operational-permissions'
import { id } from './operations-input'
import { schedulingAssert } from './scheduling'

const grant = `FROM local_system_job_grants g JOIN businesses t ON t.id=g.business_id AND t.status='active'
  JOIN operation_branches b ON b.business_id=g.business_id AND b.id=g.branch_id AND b.active=1
  WHERE g.business_id=j.business_id AND g.branch_id=j.branch_id AND g.capability='notification-dispatch' AND g.enabled=1
    AND t.slug LIKE 'synthetic-%' AND NOT EXISTS(SELECT 1 FROM restore_quarantine)`
const eventCurrent = `EXISTS(SELECT 1 FROM appointment_workflow_events e JOIN appointments a
  ON a.business_id=e.business_id AND a.id=e.appointment_id AND a.version=e.revision AND a.branch_id=j.branch_id
  WHERE e.event_id=j.event_id AND e.business_id=j.business_id AND e.restore_epoch='initial')`
const subject = `SELECT e.appointment_id FROM appointment_workflow_events e WHERE e.event_id=j.event_id`
const optedIn = `EXISTS(SELECT 1 FROM communication_preferences p WHERE p.business_id=j.business_id
  AND p.kind='appointment' AND p.visit_id=(${subject}) AND p.enabled=1)`
const outbox = `o.business_id=j.business_id AND o.kind='appointment' AND o.visit_id=(${subject})
  AND o.origin=(SELECT 'appointment:'||e.revision FROM appointment_workflow_events e WHERE e.event_id=j.event_id)
  AND o.event<>'appointment_reminder'`
const receipt = `EXISTS(SELECT 1 FROM appointment_automation_receipts r WHERE r.event_id=j.event_id AND r.consumer=j.consumer)`

export interface EventJobClaim {id:string; generation:number; lease:string}

export async function claimAppointmentEventJob(store:Store) {
  // Limit maintenance as well as claims. An expired fifth lease has one
  // outcome even when the process never returned to mark it failed.
  await store.batch([query(`UPDATE appointment_automation_jobs AS j
    SET state='dead_letter',reason=CASE WHEN deadline<=${DB_NOW} THEN 'deadline' ELSE 'attempt_limit' END,
      lease=NULL,lease_until=NULL,grant_generation=NULL
    WHERE id IN (SELECT j.id FROM appointment_automation_jobs j WHERE j.state IN ('pending','retry_due','leased')
      AND j.due_at<=${DB_NOW} AND EXISTS(SELECT 1 ${grant})
      AND (j.deadline<=${DB_NOW} OR (j.attempts=5 AND j.lease_until<=${DB_NOW}))
      ORDER BY j.due_at,j.id LIMIT 5)`)])
  return store.first<EventJobClaim>(query(`UPDATE appointment_automation_jobs AS j
    SET state='leased',generation=generation+1,attempts=attempts+1,lease=?,
      lease_until=min(deadline,${DB_NOW}+30000),grant_generation=(SELECT g.generation ${grant}),reason=NULL
    WHERE id=(SELECT j.id FROM appointment_automation_jobs j LEFT JOIN appointment_automation_turns t ON t.business_id=j.business_id
      WHERE j.state IN ('pending','retry_due','leased') AND j.due_at<=${DB_NOW} AND j.deadline>${DB_NOW} AND j.attempts<5
        AND (j.lease_until IS NULL OR j.lease_until<=${DB_NOW}) AND EXISTS(SELECT 1 ${grant})
      ORDER BY coalesce(t.last_claimed,0),j.due_at,j.id LIMIT 1)
    RETURNING id,generation,lease`,crypto.randomUUID()))
}

export async function finishAppointmentEventJob(store:Store,claim:EventJobClaim,retry=false) {
  const fence=`j.id=? AND j.generation=? AND j.lease=? AND j.state='leased'
    AND j.deadline>${DB_NOW} AND j.lease_until>${DB_NOW}
    AND EXISTS(SELECT 1 ${grant} AND g.generation=j.grant_generation)`
  const identity=[claim.id,claim.generation,claim.lease] as const
  if(retry) {
    const result=await store.batch([query(`UPDATE appointment_automation_jobs AS j
      SET state=CASE WHEN attempts>=5 OR ${DB_NOW}+60000>=deadline THEN 'dead_letter' ELSE 'retry_due' END,
        reason='transient_failure',due_at=min(deadline,${DB_NOW}+min(1800000,60000*(1 << (attempts-1)))+?),
        lease=NULL,lease_until=NULL,grant_generation=NULL WHERE ${fence} RETURNING id`,Math.floor(Math.random()*15000),...identity)])
    return result[0]?.results.length===1
  }
  const permitted=`${fence} AND ${eventCurrent} AND ${optedIn}`
  const result=await store.batch([
    query(`INSERT INTO appointment_automation_receipts(event_id,consumer,job_id,outcome,committed_at)
      SELECT j.event_id,j.consumer,j.id,CASE WHEN o.state='recorded' THEN 'already_placed' ELSE 'placed' END,${DB_NOW}
      FROM appointment_automation_jobs j JOIN communication_outbox o ON ${outbox}
      WHERE ${permitted} AND o.state IN ('pending','recorded') AND o.due_at<=${DB_NOW}
      ORDER BY o.event LIMIT 1 ON CONFLICT DO NOTHING`,...identity),
    query(`UPDATE communication_outbox AS o SET state='recorded',recorded_at=${DB_NOW},attempts=min(3,attempts+1)
      WHERE o.state='pending' AND o.due_at<=${DB_NOW} AND EXISTS(SELECT 1 FROM appointment_automation_jobs j
        JOIN appointment_automation_receipts r ON r.event_id=j.event_id AND r.consumer=j.consumer
        WHERE ${permitted} AND ${outbox} AND r.job_id=j.id AND r.outcome='placed')`,...identity),
    query(`UPDATE appointment_automation_jobs AS j SET state=CASE WHEN ${receipt} THEN 'succeeded' ELSE 'cancelled' END,
      reason=CASE WHEN ${receipt} THEN NULL WHEN NOT ${eventCurrent} THEN 'appointment_changed'
        WHEN NOT ${optedIn} THEN 'consent_withdrawn' ELSE 'no_current_intent' END,
      lease=NULL,lease_until=NULL,grant_generation=NULL WHERE ${fence} RETURNING id`,...identity),
    schedulingAssert(query(`changes()=1 OR NOT EXISTS(SELECT 1 FROM appointment_automation_jobs j
      JOIN appointment_automation_receipts r ON r.job_id=j.id WHERE j.id=? AND j.state='leased')`,claim.id)),
  ])
  return result[2]?.results.length===1
}

export async function runAppointmentEventTick(store:Store,limit:number,statementBudget=48,bindingBudget=48) {
  if(!Number.isInteger(limit) || limit<1 || limit>5) throw new Rejected(400,'invalid_job_limit')
  let claimed=0
  let completed=0
  const starting={...store.usage}
  for(let index=0;index<limit;index++) {
    // Two claim statements, four completion statements and a possible
    // retry receipt fit within this remaining allocation.
    if(store.usage.statements-starting.statements+7>statementBudget ||
      store.usage.bindingCalls-starting.bindingCalls+4>bindingBudget) break
    const job=await claimAppointmentEventJob(store)
    if(!job) break
    claimed++
    try { if(await finishAppointmentEventJob(store,job)) completed++ }
    catch { await finishAppointmentEventJob(store,job,true) }
  }
  return {claimed,completed}
}

function jobAccess(session:Session,business:string,branch:string) {
  return and(operationalGuard(session,business,'queue.configure',{branch:query('?',branch)},true),
    query('NOT EXISTS(SELECT 1 FROM restore_quarantine)'))
}

export async function appointmentAutomationHistory(store:Store,business:string,branch:string,session:Session) {
  const scope=jobAccess(session,business,branch)
  if(!await store.first(query('SELECT 1 WHERE '+scope.text,...scope.values))) throw new Rejected(404,'workspace_unavailable')
  return store.list(query(`SELECT j.id,j.state,j.reason,j.attempts,j.due_at AS dueAt,j.replay_of AS replayOf
    FROM appointment_automation_jobs j WHERE j.business_id=? AND j.branch_id=?
      AND j.state IN ('dead_letter','succeeded','cancelled','retry_due') AND ${scope.text}
    ORDER BY j.due_at DESC,j.id LIMIT 48`,business,branch,...scope.values))
}

export async function replayAppointmentEventJob(store:Store,business:string,branch:string,session:Session,jobId:unknown) {
  requireFresh(session)
  const job=id(jobId)
  const authorized=and(jobAccess(session,business,branch),query(`EXISTS(SELECT 1 FROM appointment_automation_jobs j
    WHERE j.id=? AND j.business_id=? AND j.branch_id=? AND j.state='dead_letter'
      AND ${eventCurrent} AND ${optedIn} AND EXISTS(SELECT 1 ${grant}) AND NOT ${receipt}
      AND EXISTS(SELECT 1 FROM communication_outbox o WHERE ${outbox} AND o.state='pending')
      AND EXISTS(SELECT 1 FROM appointment_workflow_events e JOIN appointments a
        ON a.business_id=e.business_id AND a.id=e.appointment_id WHERE e.event_id=j.event_id
          AND (e.kind NOT IN ('pending','confirmed') OR a.starts_at>${DB_NOW}))
      AND NOT EXISTS(SELECT 1 FROM appointment_automation_jobs r WHERE r.replay_of=j.id))`,job,business,branch))
  const next=crypto.randomUUID()
  const replayed=await guardedWrite(store,{type:'appointment.automation.replay',actor:session.userId,business},authorized,gate=>[
    query(`INSERT INTO appointment_automation_jobs(id,event_id,business_id,branch_id,consumer,replay_of,state,due_at,deadline)
      SELECT ?,j.event_id,j.business_id,j.branch_id,j.consumer,j.id,'pending',${DB_NOW},
        min(${DB_NOW}+86400000,coalesce((SELECT a.starts_at FROM appointment_workflow_events e JOIN appointments a
          ON a.business_id=e.business_id AND a.id=e.appointment_id WHERE e.event_id=j.event_id
            AND e.kind IN ('pending','confirmed')),${DB_NOW}+86400000))
      FROM appointment_automation_jobs j WHERE j.id=? AND ${gate.text}`,next,job,...gate.values),
  ])
  if(!replayed) throw new Rejected(409,'appointment_change_unavailable')
  return {id:next}
}

import { pendingNoShows } from './appointment-jobs'
import { runAppointmentEventTick } from './appointment-automation'
import { reconcileClaimedReminders } from './reminder-reconciliation'
import { availableWaitlistVacancy, waitlistEntryEligible } from './waitlist-matching'
import { waitlistRank } from './booking'
import { currentReminder, generateUpcomingTurnNotifications } from './communications'
import { deliveryUpdate, inAppTransport } from '../domain/notifications'
import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { operationalGuard } from './operational-permissions'
import { integer, text } from './operations-input'
import { careDispatchSource, careOperation, careWorkKey } from './local-care'
import { documentDispatchSource, documentOperation, documentWorkKey } from './document-reminder-work'
import { query, type Store } from '../persistence/d1/store'
import { cycleKey, dispatchBranch, fanoutRecipients, isIsolatedOperation, originalWorkDue, reminderOperation, selectNewWork, workKey } from './recurring-work'

export const systemJobCapabilities = [
  'appointment-no-show',
  'waitlist-match',
  'waitlist-expire',
  'waitlist-replace',
  'upcoming-turn',
  'customer-followup',
  'notification-fanout',
  'notification-dispatch',
  'queue-outbox-repair',
  'webhook-mock',
  'expired-record-maintenance',
] as const
export type SystemJobCapability = typeof systemJobCapabilities[number]

function capabilityFilter(capability: SystemJobCapability) {
  switch (capability) {
    case 'appointment-no-show':
      return `EXISTS(SELECT 1 FROM appointment_job_policy p WHERE p.business_id=b.business_id AND p.branch_id=b.id AND p.mark_no_show=1)`
    case 'waitlist-match':
    case 'waitlist-expire':
    case 'waitlist-replace':
      return `EXISTS(SELECT 1 FROM appointment_job_policy p WHERE p.business_id=b.business_id AND p.branch_id=b.id AND p.match_waitlist=1)
        AND EXISTS(SELECT 1 FROM business_profiles bp WHERE bp.business_id=t.id AND bp.published=1)`
    case 'upcoming-turn':
      return `EXISTS(SELECT 1 FROM queue_lanes l WHERE l.business_id=b.business_id AND l.branch_id=b.id AND l.status='open')`
    case 'customer-followup':
      return `EXISTS(SELECT 1 FROM communication_settings cs WHERE cs.business_id=t.id AND cs.followup_enabled=1)`
    case 'webhook-mock':
      return `EXISTS(SELECT 1 FROM local_webhook_endpoints w WHERE w.business_id=t.id AND w.mode<>'disabled')`
    default:
      return '1=1'
  }
}

function dueWorkCheck(capability: SystemJobCapability) {
  switch (capability) {
    case 'appointment-no-show':
      return `EXISTS(SELECT 1 FROM appointments a WHERE a.business_id=g.business_id AND a.branch_id=g.branch_id AND a.starts_at<${DB_NOW} AND ${pendingNoShows})`
    case 'waitlist-expire':
      return `EXISTS(SELECT 1 FROM booking_waitlist_offers o JOIN appointments a ON a.business_id=o.business_id AND a.id=o.cancelled_id
        WHERE o.business_id=g.business_id AND a.branch_id=g.branch_id AND o.accepted_id IS NULL AND o.expires_at<=${DB_NOW})`
    case 'waitlist-match':
    case 'waitlist-replace':
      return `EXISTS(SELECT 1 FROM appointments a WHERE a.business_id=g.business_id AND a.branch_id=g.branch_id
        AND ${availableWaitlistVacancy})`
    case 'upcoming-turn':
      return `EXISTS(SELECT 1 FROM queue_entries e JOIN queue_lanes l ON l.business_id=e.business_id AND l.id=e.lane_id
        JOIN communication_preferences p ON p.business_id=e.business_id AND p.visit_id=coalesce(e.appointment_id,e.id)
          AND p.kind=CASE WHEN e.appointment_id IS NULL THEN 'walk-in' ELSE 'appointment' END AND p.enabled=1
        WHERE e.business_id=g.business_id AND e.branch_id=g.branch_id AND e.status='waiting' AND l.status='open'
          AND NOT EXISTS(SELECT 1 FROM communication_outbox o WHERE o.business_id=e.business_id AND o.kind=p.kind
            AND o.visit_id=p.visit_id AND o.origin='upcoming:'||l.id||':'||l.epoch AND o.event='upcoming_turn'))`
    case 'customer-followup':
      return `EXISTS(SELECT 1 FROM communication_outbox o WHERE o.business_id=g.business_id AND o.event='post_service_followup' AND o.state='pending' AND o.due_at<=${DB_NOW})`
    case 'notification-fanout':
      return `EXISTS(SELECT 1 FROM communication_fanout f JOIN queue_lanes l ON l.business_id=f.business_id AND l.id=f.lane_id
        WHERE f.business_id=g.business_id AND l.branch_id=g.branch_id AND f.completed=0)`
    case 'notification-dispatch':
      return `(EXISTS(SELECT 1 FROM communication_outbox o WHERE o.business_id=g.business_id AND o.state='pending'
        AND o.event<>'post_service_followup' AND o.due_at<=${DB_NOW} AND ${dispatchBranch('g.branch_id')})
        OR EXISTS(SELECT 1 FROM appointment_reminder_reconciliation r
          WHERE r.business_id=g.business_id AND r.branch_id=g.branch_id AND r.done=0))`
    case 'queue-outbox-repair':
      return `EXISTS(SELECT 1 FROM queue_outbox o JOIN queue_lanes l ON l.business_id=o.business_id AND l.id=o.lane_id
        WHERE o.business_id=g.business_id AND l.branch_id=g.branch_id AND o.delivered_at IS NULL AND o.at<=${DB_NOW})`
    case 'webhook-mock':
      return `EXISTS(SELECT 1 FROM integration_event_outbox o WHERE o.business_id=g.business_id AND o.status='pending' AND o.due_at<=${DB_NOW}
        AND (o.lease_until IS NULL OR o.lease_until<=${DB_NOW}))`
    case 'expired-record-maintenance':
      return `(EXISTS(SELECT 1 FROM webauthn_challenges WHERE expires_at<=${DB_NOW})
        OR EXISTS(SELECT 1 FROM candidate_guest_pending_exchanges WHERE exchange_expires<=${DB_NOW}))`
  }
}

const baseOptedIn = (capability?: SystemJobCapability) =>
  `g.enabled=1 AND NOT EXISTS(SELECT 1 FROM restore_quarantine)
   AND EXISTS(SELECT 1 FROM businesses t JOIN operation_branches b ON b.business_id=t.id AND b.active=1
     WHERE t.id=g.business_id AND t.status='active' AND t.slug LIKE 'synthetic-%' AND b.id=g.branch_id
     ${capability ? `AND ${capabilityFilter(capability)}` : ''})`

const pendingReplay=`EXISTS(SELECT 1 FROM local_system_job_replays r WHERE r.business_id=c.business_id
  AND r.branch_id=c.branch_id AND r.capability=c.capability AND r.cycle=c.cycle AND r.consumed_at IS NULL)`

function isolatedClaim(cap:Exclude<Parameters<typeof selectNewWork>[0],typeof reminderOperation|typeof careOperation|typeof documentOperation>,lease:string,skipEmpty:boolean) {
  const alternate=cap==='notification-dispatch'
  const chosenOperation=alternate
    ? `CASE WHEN json_array_length(documents)>0 AND (generation%4=3 OR
        (json_array_length(fresh)=0 AND json_array_length(reminders)=0 AND json_array_length(care)=0))
        THEN '${documentOperation}'
      WHEN json_array_length(care)>0 AND (
        (json_array_length(documents)>0 AND generation%4=2) OR (json_array_length(documents)=0 AND generation%3=2)
        OR (json_array_length(fresh)=0 AND json_array_length(reminders)=0))
        THEN '${careOperation}'
      WHEN json_array_length(reminders)>0 AND (generation%2=0 OR json_array_length(fresh)=0)
        THEN '${reminderOperation}' ELSE '${cap}' END`
    : `'${cap}'`
  return query(`WITH candidates AS MATERIALIZED (
    SELECT g.business_id,g.branch_id,g.capability,g.generation,g.next_at,
      (SELECT c.cycle FROM local_system_job_cycles c JOIN local_system_cycle_work w ON ${workKey}
        WHERE ${cycleKey} AND (
          (c.state IN ('leased','retry_due') AND c.attempts<5 AND c.deadline>${DB_NOW} AND w.next_at<=${DB_NOW})
          OR (c.state='dead_letter' AND ${pendingReplay}))
        ORDER BY (c.state='dead_letter') DESC,w.next_at,c.cycle LIMIT 1) AS resume,
      ${selectNewWork(cap)} AS fresh,
      ${alternate ? selectNewWork(reminderOperation) : "'[]'"} AS reminders,
      ${alternate ? selectNewWork(careOperation) : "'[]'"} AS care,
      ${alternate ? selectNewWork(documentOperation) : "'[]'"} AS documents,
      coalesce((SELECT t.last_claimed FROM appointment_automation_turns t WHERE t.business_id=g.business_id),0) AS last_claimed
    FROM local_system_job_grants g WHERE g.capability=? AND ${baseOptedIn(cap)} AND g.next_at<=${DB_NOW}
      AND (g.lease_until IS NULL OR g.lease_until<=${DB_NOW})
  ), picked AS MATERIALIZED (
    SELECT *,${chosenOperation} AS next_operation FROM candidates
    WHERE ?=0 OR resume IS NOT NULL OR json_array_length(fresh)>0 OR json_array_length(reminders)>0
      OR json_array_length(care)>0 OR json_array_length(documents)>0
    ORDER BY last_claimed,next_at,business_id,branch_id LIMIT 1
  ), work AS MATERIALIZED (
    SELECT p.business_id,p.branch_id,p.capability,p.resume,
      coalesce(c.operation,p.next_operation) AS operation,
      nullif(coalesce(w.work,CASE p.next_operation WHEN '${reminderOperation}' THEN p.reminders
        WHEN '${careOperation}' THEN p.care WHEN '${documentOperation}' THEN p.documents ELSE p.fresh END),'[]') AS members,
      coalesce(c.state='dead_letter',0) AS replay,
      coalesce(c.state='dead_letter' OR c.previous_cycle IS NOT NULL,0) AS linked_replay,
      CASE WHEN c.state IN ('leased','retry_due') THEN min(c.deadline,${DB_NOW}+30000) ELSE ${DB_NOW}+30000 END AS until
    FROM picked p LEFT JOIN local_system_job_cycles c ON (c.business_id,c.branch_id,c.capability,c.cycle)=
      (p.business_id,p.branch_id,p.capability,p.resume)
    LEFT JOIN local_system_cycle_work w ON ${workKey}
  )
  UPDATE local_system_job_grants AS g SET generation=generation+1,lease=?,
    (selected_cycle,selected_operation,selected_work,selected_replay,lease_until)=
      (SELECT resume,operation,members,replay,until FROM work)
  WHERE (g.business_id,g.branch_id,g.capability)=(SELECT business_id,branch_id,capability FROM work)
  RETURNING business_id,branch_id,capability,generation,lease,selected_operation AS operation,selected_work AS work,
    (SELECT linked_replay FROM work) AS replay`,
  cap,Number(skipEmpty),lease)
}

async function retireExpiredCycles(store:Store) {
  await store.batch([
    query(`UPDATE local_system_job_cycles SET state='dead_letter',finished_at=${DB_NOW}
      WHERE (business_id,branch_id,capability,cycle) IN (
        SELECT c.business_id,c.branch_id,c.capability,c.cycle FROM local_system_job_cycles c
        JOIN local_system_job_grants g ON ${cycleKey}
        WHERE c.state IN ('leased','retry_due') AND (c.deadline<=${DB_NOW} OR c.attempts>=5) AND ${baseOptedIn()}
          AND (g.lease_until IS NULL OR g.lease_until<=${DB_NOW})
        ORDER BY c.deadline,c.business_id,c.branch_id,c.capability LIMIT 12)`),
    query(`UPDATE local_system_job_attempts SET finished_at=${DB_NOW},outcome='lease_expired'
      WHERE (business_id,branch_id,capability,generation) IN (
        SELECT a.business_id,a.branch_id,a.capability,a.generation FROM local_system_job_attempts a
        JOIN local_system_job_cycles c USING(business_id,branch_id,capability,cycle)
        WHERE c.state='dead_letter' AND a.finished_at IS NULL AND NOT EXISTS(SELECT 1 FROM restore_quarantine)
        ORDER BY c.deadline,a.business_id,a.branch_id,a.capability LIMIT 12)`),
  ])
}

export interface Claim {
  business_id: string
  branch_id: string
  capability: SystemJobCapability
  generation: number
  lease: string
  operation?: string
  work?: string
  replay?: number
}

export async function claimLocalJob(store: Store, capability?: SystemJobCapability, skipEmpty = true): Promise<Claim | undefined> {
  const previous=capability ? undefined : await store.first<{capability:SystemJobCapability}>(query(
    'SELECT capability FROM local_system_scheduler_cursor WHERE id=1'))
  const offset=previous ? systemJobCapabilities.indexOf(previous.capability)+1 : 0
  const candidates=capability ? [capability] : [...systemJobCapabilities.slice(offset),...systemJobCapabilities.slice(0,offset)]
  for (const cap of candidates) {
    if(isIsolatedOperation(cap)) {
      const claim=await store.first<Claim>(isolatedClaim(cap,crypto.randomUUID(),skipEmpty))
      if(claim) return claim
      continue
    }
    const workClause = skipEmpty ? `AND ${dueWorkCheck(cap)}` : ''
    const claim = await store.first<Claim>(query(
      `UPDATE local_system_job_grants AS g
       SET generation=generation+1,lease=?,lease_until=${DB_NOW}+30000
       WHERE (g.business_id,g.branch_id,g.capability)=(SELECT g.business_id,g.branch_id,g.capability FROM local_system_job_grants g
         WHERE g.capability=? AND ${baseOptedIn(cap)} AND g.next_at<=${DB_NOW}
           AND (g.lease_until IS NULL OR g.lease_until<=${DB_NOW}) ${workClause}
         ORDER BY coalesce((SELECT t.last_claimed FROM appointment_automation_turns t WHERE t.business_id=g.business_id),0),
           g.next_at,g.business_id,g.branch_id LIMIT 1)
       RETURNING business_id,branch_id,capability,generation,lease`, crypto.randomUUID(), cap))
    if (claim) return claim
  }
  return undefined
}

export async function finishLocalJob(store: Store, claim: Claim, outcome: 'completed' | 'retry' = 'completed'): Promise<boolean> {
  const cap = claim.capability
  const identity = [claim.business_id, claim.branch_id, cap, claim.generation] as const
  const isolated=isIsolatedOperation(cap)
  const members=claim.work??'[]'
  const member=(key:string)=>`${key} IN (SELECT value FROM json_each(?))`
  const membership=isolated ? ' AND g.selected_operation IS ? AND g.selected_work IS ?' : ''
  const fenceValues=[...identity,claim.lease,...(isolated ? [claim.operation??null,claim.work??null] : [])] as const
  const fence = `g.business_id=? AND g.branch_id=? AND g.capability=? AND g.generation=? AND g.lease=? AND g.lease_until>${DB_NOW}${membership}`
  const proof = 'EXISTS(SELECT 1 FROM local_system_job_runs WHERE business_id=? AND branch_id=? AND capability=? AND generation=?)'
  const activeGrant = `EXISTS(SELECT 1 FROM local_system_job_grants g WHERE ${fence} AND ${baseOptedIn(cap)})`
  const workQueries: ReturnType<typeof query>[] = []

  if (outcome === 'completed') {
    if(claim.replay===1 && claim.operation && isIsolatedOperation(claim.operation)) {
      workQueries.push(query(`INSERT INTO local_system_replay_resolutions
        SELECT c.business_id,c.branch_id,c.capability,c.cycle,
          CASE WHEN ${originalWorkDue(claim.operation)} THEN 'current' ELSE 'no_longer_eligible' END,${DB_NOW}
        FROM local_system_job_grants g JOIN local_system_job_cycles c ON ${cycleKey}
        JOIN local_system_cycle_work w ON ${workKey}
        JOIN local_system_job_attempts a ON (a.business_id,a.branch_id,a.capability,a.cycle)=(c.business_id,c.branch_id,c.capability,c.cycle)
          AND a.generation=g.generation
        WHERE c.previous_cycle IS NOT NULL AND ${fence} AND ${proof} AND ${baseOptedIn(cap)} ON CONFLICT DO NOTHING`,
      ...fenceValues,...identity))
    }
    if (cap === 'appointment-no-show') {
      const candidates = await store.list<{ id: string; version: number }>(query(
        `SELECT a.id,a.version FROM appointments a WHERE a.business_id=? AND a.branch_id=? AND a.starts_at<${DB_NOW}
         AND ${pendingNoShows} AND ${member('json_array(a.id,a.version)')} ORDER BY a.starts_at,a.id LIMIT 12`,
         claim.business_id,claim.branch_id,members))
      for (const candidate of candidates) {
        workQueries.push(
          query(`UPDATE appointments AS a SET status='no-show',version=version+1
            WHERE a.business_id=? AND a.branch_id=? AND a.id=? AND a.version=? AND ${pendingNoShows}
              AND ${proof} AND ${activeGrant}`,
          claim.business_id, claim.branch_id, candidate.id, candidate.version, ...identity, ...fenceValues),
          query(`INSERT INTO appointment_events SELECT ?,?,?,'no-show',NULL,${DB_NOW} WHERE changes()=1`,
            claim.business_id, candidate.id, candidate.version + 1),
        )
      }
    } else if (cap === 'waitlist-expire') {
      workQueries.push(query(
        `DELETE FROM booking_waitlist_offers
         WHERE business_id=? AND cancelled_id IN (
           SELECT o.cancelled_id FROM booking_waitlist_offers o JOIN appointments a
             ON a.business_id=o.business_id AND a.id=o.cancelled_id
           WHERE o.business_id=? AND a.branch_id=? AND o.accepted_id IS NULL AND o.expires_at<=${DB_NOW}
           AND ${member('json_array(o.cancelled_id,o.waitlist_id,o.expires_at)')}
           ORDER BY o.expires_at,o.cancelled_id LIMIT 32)
           AND ${proof} AND ${activeGrant}`,
        claim.business_id,claim.business_id,claim.branch_id,members,...identity,...fenceValues))
    } else if (cap === 'waitlist-match' || cap === 'waitlist-replace') {
      workQueries.push(query(`INSERT INTO booking_waitlist_offers
        SELECT a.business_id,a.id,w.id,a.starts_at,min(a.starts_at,${DB_NOW}+900000),NULL
        FROM appointments a JOIN booking_waitlist w ON w.business_id=a.business_id
        WHERE a.business_id=? AND a.branch_id=? AND ${member('json_array(a.id,a.version,w.id)')}
          AND ${availableWaitlistVacancy} AND w.id=(SELECT w.id FROM booking_waitlist w
            WHERE ${waitlistEntryEligible} ORDER BY ${waitlistRank} LIMIT 1)
          AND ${proof} AND ${activeGrant}
        ON CONFLICT(business_id,cancelled_id) DO UPDATE SET waitlist_id=excluded.waitlist_id,expires_at=excluded.expires_at
          WHERE booking_waitlist_offers.accepted_id IS NULL AND booking_waitlist_offers.expires_at<=${DB_NOW}`,
      claim.business_id,claim.branch_id,members,...identity,...fenceValues))
    } else if (cap === 'upcoming-turn') {
      const lane=await store.first<{id:string}>(query(`SELECT id FROM queue_lanes l WHERE l.business_id=? AND l.branch_id=?
        AND l.status='open' AND ${member('json_array(l.id,l.epoch,l.event_version)')}
        AND ${activeGrant} LIMIT 1`,claim.business_id,claim.branch_id,members,...fenceValues))
      if(lane) await generateUpcomingTurnNotifications(store,claim.business_id,claim.branch_id,
        query(`${proof} AND ${activeGrant} AND EXISTS(SELECT 1 FROM queue_lanes l WHERE l.business_id=? AND l.branch_id=?
          AND ${member('json_array(l.id,l.epoch,l.event_version)')})`,
        ...identity,...fenceValues,claim.business_id,claim.branch_id,members),lane.id,workQueries)
    } else if (cap === 'notification-fanout') {
      const eventKey=`(f.lane_id,f.epoch,f.event_version)=
        (json_extract(j.value,'$[0]'),json_extract(j.value,'$[1]'),json_extract(j.value,'$[2]'))`
      workQueries.push(
        query(`INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,due_at,created_at)
          SELECT p.business_id,p.kind,p.visit_id,'queue:'||f.lane_id||':'||f.epoch||':'||f.event_version,
            f.event,f.event_at,f.event_at FROM json_each(?) j
          JOIN communication_fanout f ON f.business_id=? AND ${eventKey}
          JOIN queue_lanes l ON l.business_id=f.business_id AND l.id=f.lane_id AND l.epoch=f.epoch AND l.branch_id=?
          JOIN queue_entries subject ON subject.business_id=f.business_id AND subject.lane_id=f.lane_id
            AND subject.id=json_extract(j.value,'$[3]')
          JOIN communication_preferences p ON p.business_id=subject.business_id AND p.visit_id=coalesce(subject.appointment_id,subject.id)
            AND p.kind=CASE WHEN subject.appointment_id IS NULL THEN 'walk-in' ELSE 'appointment' END
          WHERE f.completed=0 AND EXISTS(SELECT 1 ${fanoutRecipients} AND e.id=subject.id)
            AND ${proof} AND ${activeGrant} ON CONFLICT DO NOTHING`,
        members,claim.business_id,claim.branch_id,...identity,...fenceValues),
        query(`UPDATE communication_fanout AS f SET completed=1 WHERE f.business_id=? AND f.completed=0
          AND EXISTS(SELECT 1 FROM json_each(?) j WHERE ${eventKey})
          AND NOT EXISTS(SELECT 1 ${fanoutRecipients}) AND ${proof} AND ${activeGrant}`,
        claim.business_id,members,...identity,...fenceValues),
      )
    } else if (cap==='notification-dispatch' && claim.operation===careOperation) {
      const source=careDispatchSource.replace(/^FROM /,'FROM local_system_job_grants g CROSS JOIN ')
      workQueries.push(query(`INSERT INTO appointment_followup_receipts
        SELECT f.business_id,f.appointment_id,f.id,f.revision,${DB_NOW} ${source}
          AND ${member(careWorkKey)} AND ${fence} AND ${proof} AND ${baseOptedIn(cap)}
        ON CONFLICT DO NOTHING`,members,...fenceValues,...identity))
    } else if (cap==='notification-dispatch' && claim.operation===documentOperation) {
      const source=documentDispatchSource.replace(/^FROM /,'FROM local_system_job_grants g CROSS JOIN ')
      workQueries.push(query(`INSERT INTO visit_document_reminder_deliveries
        SELECT h.business_id,h.appointment_id,h.document_id,h.revision,${DB_NOW} ${source}
          AND ${member(documentWorkKey)} AND ${fence} AND ${proof} AND ${baseOptedIn(cap)}
        ON CONFLICT DO NOTHING`,members,...fenceValues,...identity))
    } else if (cap === 'notification-dispatch' || cap === 'customer-followup') {
      const isReconciliation=claim.operation===reminderOperation
      if(isReconciliation) workQueries.push(...reconcileClaimedReminders(claim.business_id,claim.branch_id,members,
        query(`${proof} AND ${activeGrant}`,...identity,...fenceValues)))
      const eventFilter = cap === 'customer-followup' ? query("event='post_service_followup'")
        : and(query("event<>'post_service_followup'"),query(dispatchBranch('?'),claim.branch_id,claim.branch_id),
          query(member('json_array(o.kind,o.visit_id,o.origin,o.event,o.attempts,o.due_at)'),members))
      const due = isReconciliation ? [] : await store.list<{ kind: string; visitId: string; origin: string; event: string; attempts: number }>(query(
        `SELECT kind,visit_id AS visitId,origin,event,attempts FROM communication_outbox o
         WHERE business_id=? AND state='pending' AND due_at<=${DB_NOW} AND ${eventFilter.text}
         ORDER BY due_at,kind,visit_id,origin,event LIMIT 20`, claim.business_id,...eventFilter.values))
      const consent = "EXISTS(SELECT 1 FROM communication_preferences p WHERE p.business_id=o.business_id AND p.kind=o.kind AND p.visit_id=o.visit_id AND p.enabled=1)"
      const currentUpcoming = "EXISTS(SELECT 1 FROM queue_entries e JOIN queue_lanes l ON l.business_id=e.business_id AND l.id=e.lane_id WHERE e.business_id=o.business_id AND coalesce(e.appointment_id,e.id)=o.visit_id AND e.status='waiting' AND l.status='open' AND o.origin='upcoming:'||l.id||':'||l.epoch)"
      const eligible = `(${consent} AND (o.event<>'appointment_reminder' OR ${currentReminder}) AND (o.event<>'upcoming_turn' OR ${currentUpcoming}))`
      for (const job of due) {
        const delivery = deliveryUpdate(inAppTransport.evaluate({ event: job.event, deliveryKey: JSON.stringify([claim.business_id, job.kind, job.visitId, job.origin, job.event]) }), job.attempts, Date.now())
        workQueries.push(query(
          `UPDATE communication_outbox AS o SET state=CASE WHEN NOT ${consent} THEN 'suppressed'
             WHEN (event='appointment_reminder' AND NOT ${currentReminder}) OR (event='upcoming_turn' AND NOT ${currentUpcoming}) THEN 'stale' ELSE ? END,
             recorded_at=CASE WHEN ?=1 AND ${eligible} THEN ${DB_NOW} ELSE NULL END,
             attempts=CASE WHEN ${eligible} THEN ? ELSE o.attempts END,due_at=?
           WHERE business_id=? AND kind=? AND visit_id=? AND origin=? AND event=? AND attempts=? AND state='pending'
             AND due_at<=${DB_NOW} AND ${eventFilter.text} AND ${proof} AND ${activeGrant}`,
          delivery.state, Number(delivery.state === 'recorded'), delivery.attempts, delivery.dueAt,
          claim.business_id, job.kind, job.visitId, job.origin, job.event, job.attempts,
          ...eventFilter.values,...identity,...fenceValues))
      }
    } else if (cap === 'queue-outbox-repair') {
      workQueries.push(query(
        `UPDATE queue_outbox SET delivered_at=${DB_NOW}
         WHERE business_id=? AND (lane_id,epoch,event_version) IN (
           SELECT o.lane_id,o.epoch,o.event_version FROM queue_outbox o JOIN queue_lanes l
             ON l.business_id=o.business_id AND l.id=o.lane_id
           WHERE o.business_id=? AND l.branch_id=? AND o.delivered_at IS NULL AND o.at<=${DB_NOW}
             AND ${member('json_array(o.lane_id,o.epoch,o.event_version)')}
           ORDER BY o.at,o.lane_id,o.epoch,o.event_version LIMIT 32)
           AND ${proof} AND ${activeGrant}`,
        claim.business_id,claim.business_id,claim.branch_id,members,...identity,...fenceValues))
    } else if (cap === 'webhook-mock') {
      workQueries.push(query(
        `UPDATE integration_event_outbox SET status=CASE WHEN status='pending' AND expires_at<=${DB_NOW} THEN 'expired' ELSE status END,
           lease=NULL,lease_until=NULL
         WHERE business_id=? AND id IN (SELECT id FROM integration_event_outbox WHERE business_id=?
           AND status='pending' AND due_at<=${DB_NOW} AND (lease_until IS NULL OR lease_until<=${DB_NOW})
           ORDER BY due_at,id LIMIT 32) AND ${proof} AND ${activeGrant}`,
        claim.business_id,claim.business_id,...identity,...fenceValues))
    } else if (cap === 'expired-record-maintenance') {
      workQueries.push(
        query(`DELETE FROM webauthn_challenges WHERE id IN (SELECT id FROM webauthn_challenges WHERE expires_at<=${DB_NOW}
          ORDER BY expires_at,id LIMIT 32) AND ${proof} AND ${activeGrant}`,
          ...identity,...fenceValues),
        query(`DELETE FROM candidate_guest_pending_exchanges WHERE (business_id,kind,visit_id) IN (
          SELECT business_id,kind,visit_id FROM candidate_guest_pending_exchanges WHERE exchange_expires<=${DB_NOW}
          ORDER BY exchange_expires,business_id,kind,visit_id LIMIT 32) AND ${proof} AND ${activeGrant}`,
          ...identity,...fenceValues),
      )
    }
  }

  const results = await store.batch([
    query(`INSERT INTO local_system_job_runs SELECT ?,?,?,?,'system:local-scheduler',${DB_NOW},?
      WHERE ${activeGrant} ON CONFLICT DO NOTHING RETURNING generation`,...identity,outcome,...fenceValues),
    ...workQueries,
    query(`UPDATE local_system_job_grants AS g SET lease=NULL,lease_until=NULL,
      next_at=${DB_NOW}+CASE WHEN ?='completed' THEN 60000 WHEN ? THEN 0 ELSE 60000*(1 << min(failures,6)) END,
      failures=CASE WHEN ?='completed' THEN 0 ELSE min(8,failures+1) END WHERE ${fence} AND ${proof} AND ${baseOptedIn(cap)}`,
    outcome,Number(isolated),outcome,...fenceValues,...identity),
  ])
  return results[0]?.results.length === 1
}

export async function claimLocalNoShow(store: Store) {
  await retireExpiredCycles(store)
  return claimLocalJob(store, 'appointment-no-show', false)
}

export async function finishLocalNoShow(store: Store, claim: Claim, outcome: 'completed' | 'retry' = 'completed') {
  return finishLocalJob(store, claim, outcome)
}

export async function runLocalScheduler(store: Store, capability?: SystemJobCapability) {
  await retireExpiredCycles(store)
  const claim = await claimLocalJob(store, capability, true)
  if (!claim) return { claimed: false, completed: false, capability: capability ?? null }
  try {
    return { claimed: true, capability: claim.capability, completed: await finishLocalJob(store, claim) }
  } catch {
    await finishLocalJob(store, claim, 'retry').catch(() => undefined)
    return { claimed: true, capability: claim.capability, completed: false }
  }
}

export async function runLocalSchedulerTick(store:Store) {
  const starting={...store.usage}
  // Reserve for the longest recurring slice and its retry write. Every D1
  // binding checks the shared hard ceiling before submitting SQL.
  const bounded=store.bounded({statements:48,bindingCalls:32})
  const legacy=await runLocalScheduler(bounded)
  const events=await runAppointmentEventTick(bounded,legacy.claimed ? 4 : 5,
    48-(store.usage.statements-starting.statements),32-(store.usage.bindingCalls-starting.bindingCalls))
  return {claimed:Number(legacy.claimed)+events.claimed,completed:Number(legacy.completed)+events.completed}
}

function cycleAccess(session:Session,business:string,branch:string) {
  return and(operationalGuard(session,business,'queue.configure',{branch:query('?',branch)},true),
    query('NOT EXISTS(SELECT 1 FROM restore_quarantine)'))
}

export async function recurringJobHistory(store:Store,business:string,branch:string,session:Session) {
  const scope=cycleAccess(session,business,branch)
  if(!await store.first(query('SELECT 1 WHERE '+scope.text,...scope.values))) throw new Rejected(404,'workspace_unavailable')
  return store.list(query(`SELECT c.capability,c.operation,c.cycle,c.attempts,c.state,c.started_at AS startedAt,c.finished_at AS finishedAt,
    c.previous_cycle AS replayOf,
    w.cycle IS NULL AS unresolvedLegacy,
    EXISTS(SELECT 1 FROM local_system_legacy_resolution l WHERE (l.business_id,l.branch_id,l.capability,l.cycle)=
      (c.business_id,c.branch_id,c.capability,c.cycle) AND l.reconciled_at IS NULL) AS reviewableLegacy,
    w.cycle IS NOT NULL AND c.state='dead_letter' AND g.enabled=1 AND NOT EXISTS(
      SELECT 1 FROM local_system_job_replays r WHERE r.business_id=c.business_id AND r.branch_id=c.branch_id
        AND r.capability=c.capability AND r.cycle=c.cycle) AS replayable
    FROM local_system_job_cycles c JOIN local_system_job_grants g USING(business_id,branch_id,capability)
    LEFT JOIN local_system_cycle_work w ON ${workKey}
    WHERE c.business_id=? AND c.branch_id=? AND ${scope.text}
    ORDER BY c.started_at DESC,c.cycle DESC LIMIT 48`,business,branch,...scope.values))
}

export async function replayRecurringJob(store:Store,business:string,branch:string,session:Session,input:Record<string,unknown>) {
  requireFresh(session)
  const cap=systemJobCapabilities.find(value=>value===input.capability)
  const cycle=input.cycle
  if(!cap || !isIsolatedOperation(cap) || typeof cycle!=='number' || !Number.isSafeInteger(cycle) || cycle<1) {
    throw new Rejected(400,'invalid_job_limit')
  }
  const key=[business,branch,cap] as const
  const scope=cycleAccess(session,business,branch)
  const row=await store.first<{operation:string}>(query(`SELECT operation FROM local_system_job_cycles
    WHERE business_id=? AND branch_id=? AND capability=? AND cycle=? AND ${scope.text}`,...key,cycle,...scope.values))
  if(!row || !isIsolatedOperation(row.operation) ||
    (row.operation!==cap && !(cap==='notification-dispatch' &&
      (row.operation===reminderOperation || row.operation===careOperation || row.operation===documentOperation)))) {
    throw new Rejected(409,'appointment_change_unavailable')
  }
  const ready=and(scope,query(`EXISTS(SELECT 1 FROM local_system_job_grants g
    JOIN local_system_job_cycles c ON ${cycleKey}
    JOIN local_system_cycle_work w ON ${workKey}
    WHERE g.business_id=? AND g.branch_id=? AND g.capability=? AND c.cycle=? AND c.state='dead_letter'
      AND ${baseOptedIn(cap)} AND c.operation=? AND ${originalWorkDue(row.operation)}
      AND NOT EXISTS(SELECT 1 FROM local_system_job_replays r
        WHERE r.business_id=c.business_id AND r.branch_id=c.branch_id AND r.capability=c.capability AND r.cycle=c.cycle))`,
  ...key,cycle,row.operation))
  const committed=await guardedWrite(store,{type:'automation.recurring.replay',actor:session.userId,business},ready,gate=>[
    query(`INSERT INTO local_system_job_replays SELECT ?,?,?,?,?,${DB_NOW},NULL WHERE ${gate.text}`,
      ...key,cycle,session.userId,...gate.values),
    query(`UPDATE local_system_job_grants SET next_at=${DB_NOW}
      WHERE business_id=? AND branch_id=? AND capability=? AND ${gate.text}`,...key,...gate.values),
  ])
  if(!committed) throw new Rejected(409,'appointment_change_unavailable')
  return {cycle}
}

export async function reconcileLegacyRecurringJob(store:Store,business:string,branch:string,session:Session,input:Record<string,unknown>) {
  requireFresh(session)
  const cap=systemJobCapabilities.find(value=>value===input.capability)
  if(!cap || !isIsolatedOperation(cap)) throw new Rejected(400,'invalid_job_limit')
  const cycle=integer(input.cycle,1,Number.MAX_SAFE_INTEGER)
  const reason=text(input.reason,160,true)
  const key=[business,branch,cap,cycle] as const
  const pending=query(`EXISTS(SELECT 1 FROM local_system_legacy_resolution WHERE business_id=? AND branch_id=?
    AND capability=? AND cycle=? AND reconciled_at IS NULL)`,...key)
  const accepted=await guardedWrite(store,{type:'automation.legacy.reviewed',actor:session.userId,business},
    and(cycleAccess(session,business,branch),pending),gate=>[
      query(`UPDATE local_system_legacy_resolution SET reconciled_at=${DB_NOW},reviewer_id=?,reason=?
        WHERE business_id=? AND branch_id=? AND capability=? AND cycle=? AND ${gate.text}`,
      session.userId,reason,...key,...gate.values),
    ])
  if(!accepted) throw new Rejected(409,'appointment_change_unavailable')
  return {cycle}
}

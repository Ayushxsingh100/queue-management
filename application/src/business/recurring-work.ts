import { DB_NOW } from '../identity/authority'
import { pendingNoShows } from './appointment-jobs'
import { waitlistRank } from './booking'
import { availableWaitlistVacancy, waitlistEntryEligible } from './waitlist-matching'
import { careDispatchSource, careOperation, careWorkKey } from './local-care'
import { documentDispatchSource, documentOperation, documentWorkKey } from './document-reminder-work'

export const dispatchBranch = (branch:string) => `((o.kind='appointment' AND EXISTS(SELECT 1 FROM appointments a
  WHERE a.business_id=o.business_id AND a.id=o.visit_id AND a.branch_id=${branch}))
  OR (o.kind='walk-in' AND EXISTS(SELECT 1 FROM queue_entries e
    WHERE e.business_id=o.business_id AND e.id=o.visit_id AND e.branch_id=${branch})))`

export const reminderOperation='reminder-reconciliation'
export const cycleKey='c.business_id=g.business_id AND c.branch_id=g.branch_id AND c.capability=g.capability'
export const workKey='w.business_id=c.business_id AND w.branch_id=c.branch_id AND w.capability=c.capability AND w.cycle=c.cycle'

export const fanoutRecipients=`FROM queue_entries e JOIN communication_preferences p
  ON p.business_id=e.business_id AND p.visit_id=coalesce(e.appointment_id,e.id)
  AND p.kind=CASE WHEN e.appointment_id IS NULL THEN 'walk-in' ELSE 'appointment' END
  WHERE e.business_id=f.business_id AND e.lane_id=f.lane_id AND e.id>f.cursor
    AND e.status IN ('waiting','called') AND e.joined_at<=f.event_at AND p.enabled=1 AND p.changed_at<=f.event_at
    AND NOT EXISTS(SELECT 1 FROM communication_outbox o WHERE (o.business_id,o.kind,o.visit_id,o.event)=
      (p.business_id,p.kind,p.visit_id,f.event) AND o.origin='queue:'||f.lane_id||':'||f.epoch||':'||f.event_version)`

// Keys contain only stable operational identifiers and source revisions.
// A new page can take unreserved members; retry and replay use stored keys.
const work = {
  'appointment-no-show': {
    key: 'json_array(a.id,a.version)', maximum: 12, order: 'a.starts_at,a.id',
    source: `FROM appointments a WHERE a.business_id=g.business_id AND a.branch_id=g.branch_id
      AND a.starts_at<${DB_NOW} AND ${pendingNoShows}`,
  },
  'waitlist-expire': {
    key: 'json_array(o.cancelled_id,o.waitlist_id,o.expires_at)', maximum: 32, order: 'o.expires_at,o.cancelled_id',
    source: `FROM booking_waitlist_offers o JOIN appointments a ON a.business_id=o.business_id AND a.id=o.cancelled_id
      WHERE o.business_id=g.business_id AND a.branch_id=g.branch_id AND o.accepted_id IS NULL AND o.expires_at<=${DB_NOW}`,
  },
  'waitlist-match': {
    key: 'json_array(a.id,a.version,w.id)', maximum: 1, order: 'a.starts_at,a.id',
    source: `FROM appointments a JOIN booking_waitlist w ON w.business_id=a.business_id
      WHERE a.business_id=g.business_id AND a.branch_id=g.branch_id AND ${availableWaitlistVacancy}
        AND w.id=(SELECT w.id FROM booking_waitlist w WHERE ${waitlistEntryEligible} ORDER BY ${waitlistRank} LIMIT 1)`,
  },
  'upcoming-turn': {
    key: 'json_array(l.id,l.epoch,l.event_version)', maximum: 1, order: 'l.id',
    source: `FROM queue_lanes l WHERE l.business_id=g.business_id AND l.branch_id=g.branch_id AND l.status='open'
      AND EXISTS(SELECT 1 FROM queue_entries e JOIN communication_preferences p ON p.business_id=e.business_id
        AND p.visit_id=coalesce(e.appointment_id,e.id) AND p.enabled=1
        AND p.kind=CASE WHEN e.appointment_id IS NULL THEN 'walk-in' ELSE 'appointment' END
        WHERE e.business_id=l.business_id AND e.lane_id=l.id AND e.status='waiting'
          AND NOT EXISTS(SELECT 1 FROM communication_outbox o WHERE o.business_id=e.business_id AND o.kind=p.kind
            AND o.visit_id=p.visit_id AND o.origin='upcoming:'||l.id||':'||l.epoch AND o.event='upcoming_turn'))`,
  },
  'notification-fanout': {
    key: 'json_array(f.lane_id,f.epoch,f.event_version,j.id)', maximum: 32, order: 'f.event_at,f.lane_id,f.epoch,f.event_version,j.id',
    source: `FROM communication_fanout f JOIN queue_lanes l ON l.business_id=f.business_id AND l.id=f.lane_id AND l.epoch=f.epoch
      LEFT JOIN queue_entries j ON j.business_id=f.business_id AND j.lane_id=f.lane_id
        AND EXISTS(SELECT 1 ${fanoutRecipients} AND e.id=j.id)
      WHERE f.business_id=g.business_id AND l.branch_id=g.branch_id AND f.completed=0`,
  },
  'notification-dispatch': {
    key: 'json_array(o.kind,o.visit_id,o.origin,o.event,o.attempts,o.due_at)', maximum: 20,
    order: 'o.due_at,o.kind,o.visit_id,o.origin,o.event',
    source: `FROM communication_outbox o WHERE o.business_id=g.business_id AND o.state='pending'
      AND o.event<>'post_service_followup' AND o.due_at<=${DB_NOW} AND ${dispatchBranch('g.branch_id')}`,
  },
  'queue-outbox-repair': {
    key: 'json_array(o.lane_id,o.epoch,o.event_version)', maximum: 32, order: 'o.at,o.lane_id,o.epoch,o.event_version',
    source: `FROM queue_outbox o JOIN queue_lanes l ON l.business_id=o.business_id AND l.id=o.lane_id
      WHERE o.business_id=g.business_id AND l.branch_id=g.branch_id AND o.delivered_at IS NULL AND o.at<=${DB_NOW}`,
  },
  [reminderOperation]: {
    key: "json_array(r.generation,coalesce(j.id,''),coalesce(j.version,0))", maximum: 12, order: 'r.generation,j.starts_at,j.id',
    source: `FROM appointment_reminder_reconciliation r
      LEFT JOIN appointments j ON j.business_id=r.business_id AND j.branch_id=r.branch_id
        AND j.status='confirmed' AND j.starts_at>${DB_NOW} AND (j.starts_at,j.id)>(r.starts_after,r.id_after)
      WHERE r.business_id=g.business_id AND r.branch_id=g.branch_id AND r.done=0`,
  },
  [careOperation]: {key:careWorkKey, source:careDispatchSource, maximum:12, order:'f.due_at,f.appointment_id,f.id'},
  [documentOperation]: {key:documentWorkKey,source:documentDispatchSource,maximum:12,order:'h.recorded_at,h.appointment_id,h.document_id'},
}

type WorkOperation=keyof typeof work | 'waitlist-replace'
export function isIsolatedOperation(operation:string):operation is WorkOperation {
  return Object.hasOwn(work,operation) || operation==='waitlist-replace'
}

function definition(operation:WorkOperation) {
  return work[operation==='waitlist-replace' ? 'waitlist-match' : operation]
}

export function selectNewWork(operation:WorkOperation) {
  const {key,source,order,maximum}=definition(operation)
  const sharedWaitlist=operation==='waitlist-match'||operation==='waitlist-replace'
  const identity=sharedWaitlist
    ? "m.capability IN ('waitlist-match','waitlist-replace')"
    : `m.capability=g.capability AND m.operation='${operation}'`
  return `(SELECT json_group_array(work_key) FROM (
    SELECT ${key} AS work_key ${source} AND NOT EXISTS(
      SELECT 1 FROM local_system_work_members m WHERE m.business_id=g.business_id AND m.branch_id=g.branch_id
        AND ${identity} AND m.work_key=${key})
    ORDER BY ${order} LIMIT ${maximum}))`
}

export function originalWorkDue(operation:WorkOperation) {
  const {key,source}=definition(operation)
  return `EXISTS(SELECT 1 ${source} AND ${key} IN (SELECT value FROM json_each(w.work)))`
}

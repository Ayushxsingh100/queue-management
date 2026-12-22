import { DB_NOW } from '../identity/authority'
import { query, type Query, type Store } from '../persistence/d1/store'

const live = `EXISTS(SELECT 1 FROM operation_branches b JOIN businesses t ON t.id=b.business_id AND t.status='active'
  WHERE b.business_id=r.business_id AND b.id=r.branch_id AND b.active=1)
  AND NOT EXISTS(SELECT 1 FROM restore_quarantine)`
const optedIn = query(`EXISTS(SELECT 1 FROM local_system_job_grants g JOIN businesses t ON t.id=g.business_id
  WHERE g.business_id=r.business_id AND g.branch_id=r.branch_id AND g.capability='notification-dispatch' AND g.enabled=1
    AND t.slug LIKE 'synthetic-%')`)

export async function prepareReminderPolicyPage(store:Store,scope:Query=optedIn) {
  const cursor=await store.first<{business_id:string;branch_id:string;generation:number;starts_after:number;id_after:string}>(query(
    `SELECT r.business_id,r.branch_id,r.generation,r.starts_after,r.id_after FROM appointment_reminder_reconciliation r
    WHERE r.done=0 AND ${live} AND ${scope.text}
    ORDER BY (r.id_after<>''),r.generation,r.business_id,r.branch_id LIMIT 1`,...scope.values))
  if(!cursor) return []
  const identity=[cursor.business_id,cursor.branch_id,cursor.generation,cursor.starts_after,cursor.id_after] as const
  const page=await store.list<{id:string;starts_at:number}>(query(
    `SELECT id,starts_at FROM appointments WHERE business_id=? AND branch_id=? AND status='confirmed'
      AND starts_at>${DB_NOW} AND (starts_at,id)>(?,?) ORDER BY starts_at,id LIMIT 12`,
    cursor.business_id,cursor.branch_id,cursor.starts_after,cursor.id_after))
  const guard=`r.business_id=? AND r.branch_id=? AND r.generation=? AND r.starts_after=? AND r.id_after=?
    AND r.done=0 AND ${live} AND ${scope.text}`
  const gate=`EXISTS(SELECT 1 FROM appointment_reminder_reconciliation r WHERE ${guard})`
  const ids=JSON.stringify(page.map(row=>row.id))
  const end=page.at(-1)
  return [
    query(`UPDATE communication_outbox AS o SET state='suppressed'
      WHERE business_id=? AND kind='appointment' AND visit_id IN(SELECT value FROM json_each(?)) AND state='pending'
        AND event='appointment_reminder' AND (origin LIKE 'appointment:%' OR origin LIKE 'reminder:24:%' OR origin LIKE 'reminder:2:%')
        AND NOT EXISTS(SELECT 1 FROM appointments a JOIN appointment_reminder_policy p
          ON p.business_id=a.business_id AND p.branch_id=a.branch_id
          JOIN communication_preferences c ON c.business_id=a.business_id AND c.kind='appointment' AND c.visit_id=a.id
          WHERE a.business_id=o.business_id AND a.id=o.visit_id AND a.version=o.appointment_version
            AND a.status='confirmed' AND a.starts_at>${DB_NOW} AND c.enabled=1
            AND ((o.origin='reminder:24:'||a.version AND p.day_before=1)
              OR (o.origin='reminder:2:'||a.version AND p.two_hours_before=1))) AND ${gate}`,
    cursor.business_id,ids,...identity,...scope.values),
    query(`INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,appointment_version,due_at,created_at)
      SELECT business_id,'appointment',id,origin,'appointment_reminder',version,due,${DB_NOW}
      FROM appointment_configured_reminders WHERE business_id=? AND branch_id=? AND id IN(SELECT value FROM json_each(?))
        AND ${gate}
      ON CONFLICT(business_id,kind,visit_id,origin,event) DO UPDATE SET state='pending'
        WHERE communication_outbox.state IN ('suppressed','stale') AND communication_outbox.recorded_at IS NULL`,
    cursor.business_id,cursor.branch_id,ids,...identity,...scope.values),
    query(`UPDATE appointment_reminder_reconciliation AS r SET starts_after=?,id_after=?,done=? WHERE ${guard}`,
    end?.starts_at??cursor.starts_after,end?.id??cursor.id_after,Number(page.length<12),...identity,...scope.values),
  ]
}

export async function reconcileReminderPolicyPage(store:Store,scope:Query=optedIn) {
  const commands=await prepareReminderPolicyPage(store,scope)
  if(!commands.length) return false
  const results=await store.batch(commands)
  return results[2]?.meta.changes===1
}

export function reconcileClaimedReminders(business:string,branch:string,members:string,guard:Query) {
  const subject=query(`SELECT a.id FROM appointment_reminder_reconciliation r JOIN appointments a
    ON a.business_id=r.business_id AND a.branch_id=r.branch_id
    WHERE r.business_id=? AND r.branch_id=? AND r.done=0 AND ${live} AND a.status='confirmed'
      AND a.starts_at>${DB_NOW} AND (a.starts_at,a.id)>(r.starts_after,r.id_after)
      AND json_array(r.generation,a.id,a.version) IN (SELECT value FROM json_each(?)) AND ${guard.text}`,
    business,branch,members,...guard.values)
  return [
    query(`UPDATE communication_outbox AS o SET state='suppressed'
      WHERE business_id=? AND kind='appointment' AND visit_id IN(${subject.text}) AND state='pending'
        AND event='appointment_reminder' AND (origin LIKE 'appointment:%' OR origin LIKE 'reminder:24:%' OR origin LIKE 'reminder:2:%')
        AND NOT EXISTS(SELECT 1 FROM appointments a JOIN appointment_reminder_policy p
          ON p.business_id=a.business_id AND p.branch_id=a.branch_id
          JOIN communication_preferences c ON c.business_id=a.business_id AND c.kind='appointment' AND c.visit_id=a.id
          WHERE a.business_id=o.business_id AND a.id=o.visit_id AND a.version=o.appointment_version
            AND a.status='confirmed' AND a.starts_at>${DB_NOW} AND c.enabled=1
            AND ((o.origin='reminder:24:'||a.version AND p.day_before=1)
              OR (o.origin='reminder:2:'||a.version AND p.two_hours_before=1)))`,business,...subject.values),
    query(`INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,appointment_version,due_at,created_at)
      SELECT business_id,'appointment',id,origin,'appointment_reminder',version,due,${DB_NOW}
      FROM appointment_configured_reminders WHERE business_id=? AND branch_id=? AND id IN(${subject.text})
      ON CONFLICT(business_id,kind,visit_id,origin,event) DO UPDATE SET state='pending'
        WHERE communication_outbox.state IN ('suppressed','stale') AND communication_outbox.recorded_at IS NULL`,
    business,branch,...subject.values),
    query(`UPDATE appointment_reminder_reconciliation AS r SET done=1 WHERE r.business_id=? AND r.branch_id=?
      AND r.done=0 AND ${live} AND ${guard.text}
      AND EXISTS(SELECT 1 FROM json_each(?) member WHERE json_extract(member.value,'$[0]')=r.generation)
      AND NOT EXISTS(SELECT 1 FROM appointments a WHERE a.business_id=r.business_id AND a.branch_id=r.branch_id
        AND a.status='confirmed' AND a.starts_at>${DB_NOW} AND (a.starts_at,a.id)>(r.starts_after,r.id_after)
        AND NOT EXISTS(SELECT 1 FROM local_system_work_members m JOIN local_system_job_cycles c
          USING(business_id,branch_id,capability,cycle) WHERE m.business_id=r.business_id AND m.branch_id=r.branch_id
          AND m.capability='notification-dispatch' AND m.operation='reminder-reconciliation'
          AND m.work_key=json_array(r.generation,a.id,a.version) AND c.state='succeeded'))`,
    business,branch,...guard.values,members),
  ]
}

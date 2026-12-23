import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync } from 'node:fs'

export function hashFile(file) {
  const hash = createHash('sha256')
  const descriptor = openSync(file, 'r')
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024)
    let length
    while ((length = readSync(descriptor, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, length))
    }
    return hash.digest('hex')
  } finally { closeSync(descriptor) }
}

const quoted = name => '"' + name.replaceAll('"', '""') + '"'
const snapshotTables = /^(appointments|appointment_(events|workflow_events|attendance|reminder_policy|reminder_reconciliation|action_intents|automation_\w+)|booking_series(_members|_occurrences)?|booking_waitlist(_offers|_offer_attempts|_withdrawals|_offer_receipts|_preferences|_priorities|_priority_history)?|booking_vacancy_generations|queue_entries|queue_counters|queue_events|queue_outbox|queue_priority_history|queue_consolidation_\w+|guest_recovery_events|crm_\w+|finance_\w+|platform_\w+|commercial_\w+|integration_\w+|local_webhook_endpoints|local_system_job_runs|communication_\w+|security_events|scheduling_\w+)$/
const recurringHistoryTables = /^local_system_(job_(cycles|attempts|replays)|cycle_work|work_members|legacy_resolution|replay_resolutions)$/
const phase16dHistoryTables = /^(visit_document_(coordination|intents|reminders|reminder_deliveries)|crm_family_invitations|customer_family_(grants|bookings)|assistant_(visit_reviews|booking_reviews|reception_handoffs|reception_requests|conversation_drafts|conversation_handoffs)|appointment_(followup_(instructions|receipts)|review_choices)|branch_review_(policy|destinations|destination_history)|administrative_retention_policy)$/

export function tableFingerprint(db, name, omittedEpoch, originalColumns) {
  const columns = originalColumns ?? db.prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid').all(name)
  const indexed = db.prepare('SELECT name FROM pragma_table_info(?) WHERE pk>0 ORDER BY pk').all(name)
  const sequence = (indexed.length ? indexed : columns).map(entry=>quoted(entry.name)).join(',')
  const filter = omittedEpoch ? ' WHERE epoch<>?' : ''
  const statement = db.prepare(`SELECT ${columns.map(entry=>quoted(entry.name)).join(',')} FROM ${quoted(name)}${filter} ORDER BY ${sequence}`)
  statement.setReadBigInts(true)
  const hash = createHash('sha256')
  let rows = 0
  for (const row of statement.iterate(...(omittedEpoch ? [omittedEpoch] : []))) {
    const values = columns.map(entry => {
      const value = row[entry.name]
      if (typeof value === 'bigint') return ['integer',value.toString()]
      if (value instanceof Uint8Array) return ['blob',Buffer.from(value).toString('hex')]
      return [typeof value,value]
    })
    hash.update(JSON.stringify(values)+'\n')
    rows++
  }
  return { rows,sha256:hash.digest('hex') }
}

const n = (db,sql) => db.prepare(sql).get().n
const version = db => db.prepare("SELECT version FROM foundation_config WHERE key='schema_version'").get().version

export function recheckBusinessHistory(db) {
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
  assert.equal(db.prepare('PRAGMA foreign_key_check').get(),undefined,'Foreign-key violations in recovery candidate')
  const sourceVersion = version(db)
  if (sourceVersion>=50) {
    assert.equal(n(db,'SELECT count(*) AS n FROM booking_vacancy_acceptance_gate'),0,'Uncommitted vacancy marker in snapshot')
    assert.equal(n(db,`SELECT count(*) AS n FROM appointment_automation_jobs j JOIN appointment_workflow_events e ON e.event_id=j.event_id
      WHERE j.business_id<>e.business_id`),0,'Workflow event and job tenant disagree')
  }
  if (sourceVersion>=53) {
    assert.equal(n(db,`SELECT count(*) AS n FROM local_system_job_cycles c JOIN local_system_cycle_work w
      USING(business_id,branch_id,capability,cycle)
      WHERE c.previous_cycle IS NOT NULL AND NOT EXISTS(SELECT 1 FROM local_system_job_cycles previous
        JOIN local_system_cycle_work original USING(business_id,branch_id,capability,cycle)
        WHERE (previous.business_id,previous.branch_id,previous.capability,previous.cycle)=
          (c.business_id,c.branch_id,c.capability,c.previous_cycle)
          AND previous.operation=c.operation AND original.work=w.work)`),0,'Recurring replay changed its original identity')
    assert.equal(n(db,`SELECT count(*) AS n FROM local_system_cycle_work w JOIN local_system_job_cycles c
      USING(business_id,branch_id,capability,cycle) WHERE json_array_length(w.work)<>
        (SELECT count(*) FROM local_system_work_members m WHERE
          (m.business_id,m.branch_id,m.capability,m.operation,m.cycle)=(c.business_id,c.branch_id,c.capability,c.operation,c.cycle)
          AND m.work_key IN (SELECT value FROM json_each(w.work)))`),0,'Recurring work members disagree with the stored identity')
  }
  assert.equal(n(db,`SELECT count(*) AS n FROM queue_entries e JOIN appointments a
    ON a.business_id=e.business_id AND a.id=e.appointment_id
    WHERE (e.status='completed' AND a.status<>'completed') OR (e.status='serving' AND a.status<>'serving')`),0,
  'Appointment and linked queue state disagree')
  assert.equal(n(db,`SELECT count(*) AS n FROM queue_entries e WHERE NOT EXISTS (
    SELECT 1 FROM queue_counters c WHERE c.business_id=e.business_id AND c.lane_id=e.lane_id AND c.local_day=e.local_day
    AND c.last_token>=e.token)`),0,'Queue token has no covering counter')
  let invoiceTenants = null
  if (sourceVersion >= 20) {
    assert.equal(n(db,`WITH postings AS (
      SELECT business_id,obligation_id,
        sum(CASE kind WHEN 'adjustment' THEN amount_minor WHEN 'refund' THEN -amount_minor WHEN 'refund-reversal' THEN amount_minor ELSE 0 END) AS due,
        sum(CASE kind WHEN 'receipt' THEN amount_minor WHEN 'receipt-reversal' THEN -amount_minor WHEN 'refund' THEN -amount_minor WHEN 'refund-reversal' THEN amount_minor ELSE 0 END) AS settled,
        sum(CASE kind WHEN 'refund' THEN amount_minor WHEN 'refund-reversal' THEN -amount_minor ELSE 0 END) AS refunded
      FROM finance_ledger GROUP BY business_id,obligation_id)
      SELECT count(*) AS n FROM finance_obligations o LEFT JOIN postings p ON p.business_id=o.business_id AND p.obligation_id=o.id
      WHERE o.due_minor<>o.original_minor+coalesce(p.due,0) OR o.settled_minor<>coalesce(p.settled,0)
        OR o.refunded_minor<>coalesce(p.refunded,0)`),0,'Financial projection disagrees with ledger')
  }
  if (sourceVersion >= 21) {
    assert.equal(n(db,`SELECT count(*) AS n FROM (SELECT business_id FROM finance_invoices WHERE stage='issued'
      GROUP BY business_id HAVING min(number)<>1 OR max(number)<>count(*) OR count(number)<>count(*))`),0,
    'Issued invoice sequence has a missing number')
    invoiceTenants = n(db,"SELECT count(DISTINCT business_id) AS n FROM finance_invoices WHERE stage='issued'")
  }
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  return { version:sourceVersion,invoiceTenants,
    counts:Object.fromEntries(tables.map(({name})=>[name,n(db,'SELECT count(*) AS n FROM '+quoted(name))])),
    history:Object.fromEntries(tables.filter(({name})=>snapshotTables.test(name) ||
      phase16dHistoryTables.test(name) ||
      (sourceVersion>=53 && recurringHistoryTables.test(name))).map(({name})=>[name,tableFingerprint(db,name)])) }
}

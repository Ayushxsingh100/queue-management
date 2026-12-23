import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const parent = resolve(tmpdir())
const temporary = mkdtempSync(join(parent, 'queue-foundation-upgrade-'))
assert.equal(resolve(temporary, '..'), parent)
const config = join(temporary, 'wrangler.json')
const migrations = join(temporary, 'migrations')
const persist = join(temporary, 'state')
const bin = 'node_modules/wrangler/bin/wrangler.js'
const env = { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true' }

function run(args) {
  const result = spawnSync(process.execPath, [
    bin, 'd1', ...args, '--config', config, '--persist-to', persist, '--local',
  ], { encoding: 'utf8', env })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr || result.stdout)
  return result.stdout
}

function select(sql) {
  const output = run(['execute','DB','--command',sql,'--json'])
  const [result] = JSON.parse(output)
  assert.equal(result.success, true)
  return result.results
}

try {
  mkdirSync(migrations)
  writeFileSync(config, JSON.stringify({
    name: 'queue-foundation-upgrade-test',
    compatibility_date: '2026-12-10',
    d1_databases: [{ binding: 'DB', database_name: 'upgrade-local', database_id: '00000000-0000-4000-8000-000000000014', migrations_dir: 'migrations' }],
  }))
  const first = '0001_identity_and_tenancy.sql'
  const second = '0002_audit_receipts_and_outbox.sql'
  copyFileSync(join('migrations', first), join(migrations, first))
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version, 1)
  run(['execute','DB','--command', [
    "INSERT INTO businesses VALUES ('upgrade-tenant','upgrade-fixture','active')",
    "INSERT INTO branches (business_id,id,display_name) VALUES ('upgrade-tenant','main','Retained Fixture')",
  ].join('; ')])
  copyFileSync(join('migrations', second), join(migrations, second))
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version, 2)
  assert.deepEqual(select("SELECT display_name, version FROM branches WHERE business_id='upgrade-tenant'"),
    [{ display_name: 'Retained Fixture', version: 1 }])
  assert.deepEqual(select('PRAGMA foreign_key_check'), [])
  assert.equal(select("SELECT count(*) AS n FROM sqlite_schema WHERE name IN ('command_receipts','audit_records','outbox')")[0].n, 3)
  console.log('Local D1 v1 to v2 upgrade preserved records and passed foreign_key_check.')
  for (const migration of ['0003_identity_lifecycle.sql', '0004_business_and_branding.sql']) {
    copyFileSync(join('migrations', migration), join(migrations, migration))
  }
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version, 4)
  assert.deepEqual(select("SELECT display_name, version FROM branches WHERE business_id='upgrade-tenant'"),
    [{ display_name: 'Retained Fixture', version: 1 }])
  assert.deepEqual(select('PRAGMA foreign_key_check'), [])
  console.log('Local D1 v2 to v4 upgrade preserved records and passed foreign_key_check.')
  run(['execute','DB','--command',"INSERT INTO business_profiles(business_id,profile_json,updated_at) VALUES('upgrade-tenant','{}',0)"])
  const operations = '0005_business_operations.sql'
  copyFileSync(join('migrations', operations), join(migrations, operations))
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version, 5)
  assert.deepEqual(select("SELECT branch_id FROM operation_defaults WHERE business_id='upgrade-tenant'"), [{branch_id:'main'}])
  assert.deepEqual(select('PRAGMA foreign_key_check'), [])
  console.log('Local D1 v4 to v5 upgrade backfilled the default branch and passed foreign_key_check.')
  const appointments = '0006_appointments.sql'
  copyFileSync(join('migrations',appointments),join(migrations,appointments))
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version, 6)
  assert.deepEqual(select('PRAGMA foreign_key_check'), [])
  console.log('Local D1 v5 to v6 upgrade passed foreign_key_check.')
  for (const migration of ['0007_hybrid_queue.sql', '0008_queue_dispatch_audit.sql']) {
    copyFileSync(join('migrations', migration), join(migrations, migration))
  }
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version, 8)
  assert.deepEqual(select("SELECT branch_id FROM operation_defaults WHERE business_id='upgrade-tenant'"), [{branch_id:'main'}])
  assert.deepEqual(select('PRAGMA foreign_key_check'), [])
  console.log('Local D1 v6 to v8 upgrade retained the default branch and passed foreign_key_check.')
  const waitingDisplay = '0009_waiting_display.sql'
  copyFileSync(join('migrations',waitingDisplay),join(migrations,waitingDisplay))
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version, 9)
  assert.equal(select('SELECT count(*) AS count FROM queue_waiting_displays')[0].count,0)
  assert.deepEqual(select('PRAGMA foreign_key_check'), [])
  console.log('Local D1 v8 to v9 upgrade left public displays disabled and passed foreign_key_check.')
  const communications = '0010_local_communications.sql'
  copyFileSync(join('migrations',communications),join(migrations,communications))
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version, 10)
  assert.equal(select('SELECT count(*) AS count FROM communication_outbox')[0].count,0)
  assert.deepEqual(select('PRAGMA foreign_key_check'), [])
  console.log('Local D1 v9 to v10 upgrade retained history with an empty consent-dependent outbox.')
  const crm = '0011_crm_and_reporting.sql'
  copyFileSync(join('migrations',crm),join(migrations,crm))
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version, 11)
  assert.equal(select('SELECT count(*) AS count FROM crm_customers')[0].count,0)
  assert.deepEqual(select('PRAGMA foreign_key_check'), [])
  console.log('Local D1 v10 to v11 upgrade enabled an empty CRM while retaining existing tenant records.')
  const phase81 = ['0012_queue_service_claims.sql','0013_queue_publication_watermark.sql','0014_lane_policy.sql','0015_booking_policy_and_series.sql',
    '0016_waitlist_offers.sql','0017_lane_hours.sql','0018_queue_priority_audit.sql']
  for(const migration of phase81) copyFileSync(join('migrations',migration),join(migrations,migration))
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version,18)
  assert.deepEqual(select('PRAGMA foreign_key_check'), [])
  assert.deepEqual(select("SELECT branch_id FROM operation_defaults WHERE business_id='upgrade-tenant'"), [{branch_id:'main'}])
  console.log('Local D1 v11 to v18 upgrade preserved the tenant and passed foreign_key_check.')
  for (const migration of ['0019_restore_quarantine.sql','0020_payment_subledger.sql','0021_invoices_and_subscriptions.sql']) {
    copyFileSync(join('migrations',migration),join(migrations,migration))
  }
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version,21)
  assert.deepEqual(select('PRAGMA foreign_key_check'),[])
  assert.deepEqual(select("SELECT id FROM businesses WHERE id='upgrade-tenant'"),[{id:'upgrade-tenant'}])
  for(const table of ['restore_quarantine','finance_obligations','finance_ledger','finance_invoices','platform_subscription_periods']) {
    assert.equal(select('SELECT count(*) AS count FROM '+table)[0].count,0)
  }
  console.log('Local D1 v18 to v21 upgrade preserved the tenant, passed foreign_key_check and did not invent historical payments.')
  for (const migration of ['0022_financial_hardening.sql','0023_invoice_draft_revisions.sql']) {
    copyFileSync(join('migrations',migration),join(migrations,migration))
  }
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version,23)
  assert.deepEqual(select('PRAGMA foreign_key_check'),[])
  assert.deepEqual(select("SELECT id FROM businesses WHERE id='upgrade-tenant'"),[{id:'upgrade-tenant'}])
  console.log('Local D1 v21 to v23 upgrade preserved the tenant and passed foreign_key_check.')
  const assistant='0024_assistant_public_configuration.sql'
  copyFileSync(join('migrations',assistant),join(migrations,assistant))
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version,24)
  assert.deepEqual(select('PRAGMA foreign_key_check'),[])
  assert.equal(select('SELECT count(*) AS count FROM assistant_service_aliases')[0].count,0)
  console.log('Local D1 v23 to v24 upgrade passed foreign_key_check and left publication opt-in.')
  for (const migration of ['0025_platform_authority.sql','0026_local_integrations.sql']) {
    copyFileSync(join('migrations',migration),join(migrations,migration))
  }
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version,26)
  assert.deepEqual(select('PRAGMA foreign_key_check'),[])
  assert.equal(select('SELECT count(*) AS count FROM platform_authorities')[0].count,0)
  assert.equal(select('SELECT count(*) AS count FROM local_webhook_endpoints')[0].count,0)
  console.log('Local D1 v24 to v26 upgrade passed foreign_key_check with platform and delivery authority closed by default.')
  for (const migration of ['0027_admission_and_entitlement_fences.sql','0028_waiting_feedback_and_crm_history.sql',
    '0029_local_appointment_jobs.sql']) {
    copyFileSync(join('migrations',migration),join(migrations,migration))
  }
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version,29)
  assert.deepEqual(select('PRAGMA foreign_key_check'),[])
  assert.equal(select('SELECT count(*) AS count FROM platform_demo_allowlist')[0].count,0)
  assert.equal(select('SELECT count(*) AS count FROM appointment_job_policy')[0].count,0)
  console.log('Local D1 v26 to v29 upgrade passed foreign_key_check; demo grants and appointment automation are inactive.')
  copyFileSync(join('migrations','0030_waitlist_offer_attempts.sql'),join(migrations,'0030_waitlist_offer_attempts.sql'))
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version,30)
  assert.deepEqual(select('PRAGMA foreign_key_check'),[])
  assert.equal(select('SELECT count(*) AS count FROM booking_waitlist_offer_attempts')[0].count,0)
  console.log('Local D1 v29 to v30 upgrade passed foreign_key_check and introduced waitlist attempt history.')
  copyFileSync(join('migrations','0031_notification_fanout.sql'),join(migrations,'0031_notification_fanout.sql'))
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version,31)
  assert.deepEqual(select('PRAGMA foreign_key_check'),[])
  console.log('Local D1 v30 to v31 upgrade passed foreign_key_check.')
  copyFileSync(join('migrations','0032_candidate_guest_exchange.sql'),join(migrations,'0032_candidate_guest_exchange.sql'))
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version,32)
  assert.deepEqual(select('PRAGMA foreign_key_check'),[])
  console.log('Local D1 v31 to v32 upgrade passed foreign_key_check with no guest grants provisioned.')
  copyFileSync(join('migrations','0033_waitlist_scan_cursor.sql'),join(migrations,'0033_waitlist_scan_cursor.sql'))
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version,33)
  assert.deepEqual(select('PRAGMA foreign_key_check'),[])
  copyFileSync(join('migrations','0034_local_system_jobs.sql'),join(migrations,'0034_local_system_jobs.sql'))
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version,34)
  assert.deepEqual(select('PRAGMA foreign_key_check'),[])
  assert.equal(select('SELECT count(*) AS count FROM local_system_job_grants')[0].count,0)
  copyFileSync(join('migrations','0035_waitlist_withdrawal.sql'),join(migrations,'0035_waitlist_withdrawal.sql'))
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version,35)
  assert.deepEqual(select('PRAGMA foreign_key_check'),[])
  console.log('Local D1 v34 to v35 upgrade passed foreign_key_check.')
  copyFileSync(join('migrations','0036_service_queue_priority.sql'),join(migrations,'0036_service_queue_priority.sql'))
  console.log(run(['migrations','apply','DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version,36)
  assert.deepEqual(select('PRAGMA foreign_key_check'),[])
  for (const migration of [
    '0037_queue_consolidation.sql',
    '0038_staff_service_media_and_limits.sql',
    '0039_communications_and_templates.sql',
    '0040_platform_invoices_and_integrations.sql',
    '0041_guest_recovery_and_jobs.sql',
  ]) {
    copyFileSync(join('migrations', migration), join(migrations, migration))
  }
  console.log(run(['migrations', 'apply', 'DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version, 41)
  assert.deepEqual(select('PRAGMA foreign_key_check'), [])
  assert.equal(select('SELECT count(*) AS count FROM platform_subscription_invoices')[0].count, 0)
  assert.equal(select('SELECT count(*) AS count FROM guest_recovery_events')[0].count, 0)
  console.log('Local D1 v36 to v41 upgrade preserved records and passed foreign_key_check.')
  for (const migration of [
    '0042_financial_and_guest_hardening.sql',
    '0043_local_completion_features.sql',
  ]) {
    copyFileSync(join('migrations', migration), join(migrations, migration))
  }
  console.log(run(['migrations', 'apply', 'DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version, 43)
  assert.deepEqual(select('PRAGMA foreign_key_check'), [])
  assert.equal(select('SELECT count(*) AS count FROM guest_credential_states')[0].count, 0)
  assert.equal(select('SELECT count(*) AS count FROM operation_departments')[0].count, 0)
  assert.equal(select('SELECT count(*) AS count FROM staff_leave_requests')[0].count, 0)
  assert.equal(select('SELECT count(*) AS count FROM service_calendars')[0].count, 0)
  assert.equal(select('SELECT count(*) AS count FROM queue_lane_breaks')[0].count, 0)
  console.log('Local D1 v41 to v43 upgrade preserved records and passed foreign_key_check.')
  copyFileSync(join('migrations', '0044_credential_family_hardening.sql'), join(migrations, '0044_credential_family_hardening.sql'))
  console.log(run(['migrations', 'apply', 'DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version, 44)
  assert.deepEqual(select('PRAGMA foreign_key_check'), [])
  assert.equal(select('SELECT count(*) AS count FROM guest_credential_families')[0].count, 0)
  console.log('Local D1 v43 to v44 upgrade preserved records and passed foreign_key_check.')
  copyFileSync(join('migrations', '0045_evaluation_sessions.sql'), join(migrations, '0045_evaluation_sessions.sql'))
  console.log(run(['migrations', 'apply', 'DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version, 45)
  assert.deepEqual(select('PRAGMA foreign_key_check'), [])
  assert.equal(select('SELECT count(*) AS count FROM evaluation_invitations')[0].count, 0)
  assert.equal(select('SELECT count(*) AS count FROM evaluation_sessions')[0].count, 0)
  console.log('Local D1 v44 to v45 upgrade preserved records and passed foreign_key_check.')
  run(['execute','DB','--command', [
    "INSERT INTO evaluation_invitations VALUES('old-invite','old-code','tester','Old invitation','old-secret',NULL,1,9999999999999,1,1,NULL)",
    "INSERT INTO evaluation_sessions VALUES('old-token','old-session','old-invite','tester','Old session','old-secret',1,9999999999999,NULL)",
  ].join('; ')])
  copyFileSync(join('migrations', '0046_evaluation_activation_fence.sql'), join(migrations, '0046_evaluation_activation_fence.sql'))
  console.log(run(['migrations', 'apply', 'DB']).trim())
  assert.equal(select('SELECT version FROM foundation_config')[0].version, 46)
  assert.deepEqual(select('PRAGMA foreign_key_check'), [])
  assert.deepEqual(select(`SELECT
    (SELECT count(*) FROM evaluation_sessions WHERE session_id='old-session' AND revoked_at IS NOT NULL) AS sessions,
    (SELECT uses_count FROM evaluation_invitations WHERE id='old-invite' AND revoked_at IS NOT NULL) AS uses,
    (SELECT count(*) FROM evaluation_activation) AS activations`), [{ sessions: 1, uses: 1, activations: 0 }])
  console.log('Local D1 v45 to v46 fenced prior sessions and invitations while preserving history.')
  for (const file of ['0047_advanced_scheduling.sql','0048_scheduling_integrity.sql','0049_native_appointment_workflows.sql',
    '0050_workflow_vacancy_fences.sql','0051_verified_waitlist_history.sql','0052_bounded_scheduler_cycles.sql',
    '0053_recurring_work_identity.sql','0054_document_coordination.sql','0055_reviewed_crm.sql',
    '0056_assistant_visit_reviews.sql','0057_local_care.sql','0058_administrative_retention.sql','0059_reception_handoffs.sql',
    '0060_assistant_booking_reviews.sql','0061_guest_credential_provenance.sql','0062_repeatable_visit_requests.sql',
    '0063_review_destinations_and_retention_indexes.sql','0064_document_reminder_delivery.sql',
    '0065_customer_family_authority.sql','0066_assistant_conversation_drafts.sql','0067_request_binding_constraints.sql',
    '0068_exchange_bound_visit_requests.sql']) {
    copyFileSync(join('migrations',file),join(migrations,file))
    console.log(run(['migrations','apply','DB']).trim())
    const expected=Number(file.slice(0,4))
    assert.equal(select("SELECT version FROM foundation_config WHERE key='schema_version'")[0].version,expected)
    assert.deepEqual(select("SELECT display_name FROM branches WHERE business_id='upgrade-tenant' AND id='main'"),
      [{display_name:'Retained Fixture'}])
    assert.deepEqual(select('PRAGMA foreign_key_check'),[])
    console.log(`Local D1 staged upgrade to v${expected} preserved records and passed foreign_key_check.`)
  }
} finally {
  rmSync(temporary, { recursive: true, force: true })
}

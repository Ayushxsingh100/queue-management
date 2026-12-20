import assert from 'node:assert/strict'
import { fork, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

const directory = new URL('../../migrations/', import.meta.url)
const migrations = readdirSync(directory).filter(name => /^000[1-6]_.*\.sql$/.test(name)).sort()
const minute = 60_000
const day = Date.UTC(2027, 0, 4)
const bookingSql = `
  INSERT INTO appointments (business_id,id,branch_id,service_id,staff_id,starts_at,ends_at,occupied_from,occupied_to,
    local_day,status,customer_name,contact,notes,answers_json,guest_digest,created_at)
  VALUES(?,?,?,'service',?,?,?,?,?,'2027-01-04','confirmed','Synthetic customer','','','{}',?,0)
  RETURNING id`

function appointment(business, id, branch, staff, start) {
  const time = day + start * minute
  return [business,id,branch,staff,time,time + 30 * minute,time - 5 * minute,time + 35 * minute,'x'.repeat(43)]
}

function fresh(t) {
  const parent = resolve(tmpdir())
  const path = mkdtempSync(join(parent, 'queue-appointments-native-'))
  assert.equal(resolve(path, '..'), parent)
  const file = join(path, 'test.sqlite')
  const db = new DatabaseSync(file)
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=10000')
  t.after(() => { db.close(); rmSync(path, { recursive: true, force: true }) })
  db.exec('BEGIN; ' + migrations.map(name => readFileSync(new URL(name, directory), 'utf8')).join('\n') + '\nCOMMIT;')
  db.exec(`
    INSERT INTO businesses VALUES('alpha','alpha-native','active'),('beta','beta-native','active');
    INSERT INTO business_profiles VALUES('alpha','{}',1,1,0),('beta','{}',1,1,0);
    INSERT INTO branches(business_id,id,display_name) VALUES
      ('alpha','east','East'),('alpha','west','West'),('beta','east','East');
    INSERT INTO operation_staff(business_id,id,name,designation,bio,skills,specialisations,active) VALUES
      ('alpha','shared','Shared staff','','','[]','[]',1),('alpha','other','Other staff','','','[]','[]',1),
      ('beta','shared','Tenant staff','','','[]','[]',1);
    INSERT INTO operation_services (business_id,id,name,description,mode,duration_minutes,before_minutes,after_minutes,
      price_minor,currency,notice_minutes,advance_minutes,instructions,questions,active) VALUES
      ('alpha','service','Synthetic service','','hybrid',30,5,5,0,'USD',0,1440,'','[]',1),
      ('beta','service','Synthetic service','','hybrid',30,5,5,0,'USD',0,1440,'','[]',1);
    INSERT INTO operation_staff_branches VALUES
      ('alpha','shared','east'),('alpha','shared','west'),('alpha','other','east'),('beta','shared','east');
    INSERT INTO operation_service_staff VALUES
      ('alpha','service','shared'),('alpha','service','other'),('beta','service','shared');
    INSERT INTO operation_service_branches VALUES
      ('alpha','service','east'),('alpha','service','west'),('beta','service','east');
  `)
  return { db, file }
}

async function runIndependent(file, commands) {
  const workers = commands.map(command => {
    const child = fork(new URL('./connection-worker.mjs', import.meta.url), [file], { silent: true })
    child.stderr.resume()
    child.stdout.resume()
    const exit = once(child, 'exit')
    const message = () => Promise.race([once(child, 'message').then(([data]) => data),
      exit.then(([code]) => { throw new Error('SQLite child exited early with ' + code) })])
    return { child, exit, ready: message(), message, command }
  })
  try {
    await Promise.all(workers.map(worker => worker.ready))
    return await Promise.all(workers.map(worker => {
      const result = worker.message()
      worker.child.send(worker.command)
      return result
    }))
  } finally {
    for (const { child } of workers) if (child.connected) child.disconnect()
    await Promise.all(workers.map(worker => worker.exit))
  }
}

test('shipping appointment migration fences buffered insert and update conflicts across branches', t => {
  const { db } = fresh(t)
  const book = (...args) => db.prepare(bookingSql).get(...appointment(...args))
  book('alpha','first','east','shared',600)
  assert.throws(() => book('alpha','overlap','west','shared',635), /appointment_overlap/)
  book('alpha','adjacent','west','shared',640)
  book('beta','same-time','east','shared',600)
  assert.throws(() => book('alpha','foreign-staff','east','beta-staff',600), /appointment_unavailable/)
  assert.throws(() => db.prepare(`
    UPDATE appointments SET starts_at=starts_at-10*60000,ends_at=ends_at-10*60000,
      occupied_from=occupied_from-10*60000,occupied_to=occupied_to-10*60000,version=version+1
    WHERE business_id='alpha' AND id='adjacent'`).run(), /appointment_overlap/)
  assert.equal(db.prepare("SELECT starts_at FROM appointments WHERE business_id='alpha' AND id='adjacent'").get().starts_at, day + 640 * minute)
  assert.throws(() => db.exec("UPDATE appointments SET id='different',version=version+1 WHERE business_id='alpha' AND id='first'"), /appointment_identity_immutable/)
  assert.throws(() => db.exec("UPDATE appointments SET status='completed',version=version+1 WHERE business_id='alpha' AND id='first'"), /appointment_transition_invalid/)
  assert.throws(() => db.exec("INSERT INTO booking_receipts VALUES('beta','wrong','digest','first')"), /FOREIGN KEY/i)
  assert.equal(db.prepare('SELECT version FROM foundation_config').get().version,6)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})

test('branch-day quota includes completed demand and releases a cancelled slot; schedule revision tracks changes', t => {
  const { db } = fresh(t)
  const book = (...args) => db.prepare(bookingSql).get(...appointment(...args))
  const revision = () => db.prepare("SELECT version FROM business_schedule_revision WHERE business_id='alpha'").get().version
  const before = revision()
  db.exec("UPDATE operation_services SET daily_limit=1 WHERE business_id='alpha' AND id='service'")
  assert.ok(revision() > before)
  book('alpha','first','east','shared',600)
  assert.throws(() => book('alpha','capped','east','other',700), /appointment_daily_limit/)
  book('alpha','elsewhere','west','shared',700)
  db.exec("UPDATE appointments SET status='cancelled',version=version+1 WHERE business_id='alpha' AND id='first'")
  book('alpha','second','east','other',700)
  for (const status of ['checked-in','waiting','serving','completed']) {
    db.prepare("UPDATE appointments SET status=?,version=version+1 WHERE business_id='alpha' AND id='second'").run(status)
  }
  assert.throws(() => book('alpha','after-completion','east','other',800), /appointment_daily_limit/)
  const afterBooking = revision()
  db.exec("UPDATE businesses SET status='suspended' WHERE id='alpha'")
  assert.ok(revision() > afterBooking)
  assert.throws(() => book('alpha','suspended','west','shared',900), /appointment_unavailable/)
})

test('independent SQLite connections order booking versus reschedule and release rejected writes', { timeout: 30_000 }, async t => {
  const { db, file } = fresh(t)
  db.prepare(bookingSql).get(...appointment('alpha','reschedule','west','shared',760))
  const target = day + 600 * minute
  const results = await runIndependent(file, [
    { query: bookingSql, params: appointment('alpha','insert','east','shared',600) },
    { query: `UPDATE appointments SET starts_at=?,ends_at=?,occupied_from=?,occupied_to=?,version=version+1
      WHERE business_id='alpha' AND id='reschedule' RETURNING id`,
      params: [target,target+30*minute,target-5*minute,target+35*minute] },
  ])
  assert.equal(results.filter(result => result.ok).length,1)
  assert.match(results.find(result => !result.ok).message,/appointment_overlap/)
  const moved = db.prepare("SELECT starts_at,version FROM appointments WHERE business_id='alpha' AND id='reschedule'").get()
  assert.equal(moved.starts_at,results[1].ok ? target : day + 760 * minute)
  assert.equal(moved.version,results[1].ok ? 2 : 1)
})

function freshFull(t) {
  const allMigrations = readdirSync(directory).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort()
  const parent = resolve(tmpdir())
  const path = mkdtempSync(join(parent, 'queue-appts-full-'))
  const file = join(path, 'test.sqlite')
  const db = new DatabaseSync(file)
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=10000')
  t.after(() => { db.close(); rmSync(path, { recursive: true, force: true }) })
  db.exec('BEGIN; ' + allMigrations.map(name => readFileSync(new URL(name, directory), 'utf8')).join('\n') + '\nCOMMIT;')
  db.exec(`
    INSERT INTO businesses VALUES('alpha','alpha-native','active');
    INSERT INTO business_profiles VALUES('alpha','{}',1,1,0);
    INSERT INTO branches(business_id,id,display_name) VALUES ('alpha','east','East'),('alpha','west','West');
    INSERT OR IGNORE INTO operation_branches(business_id,id,time_zone,active) VALUES ('alpha','east','UTC',1),('alpha','west','UTC',1);
    INSERT INTO operation_staff(business_id,id,name,designation,bio,skills,specialisations,active,daily_booking_limit) VALUES
      ('alpha','shared','Shared staff','','','[]','[]',1,1),
      ('alpha','other','Other staff','','','[]','[]',1,NULL);
    INSERT INTO operation_services (business_id,id,name,description,mode,duration_minutes,before_minutes,after_minutes,
      price_minor,currency,notice_minutes,advance_minutes,instructions,questions,active) VALUES
      ('alpha','service','Synthetic service','','hybrid',30,5,5,0,'INR',0,1440,'','[]',1);
    INSERT INTO operation_staff_branches VALUES ('alpha','shared','east'),('alpha','shared','west'),('alpha','other','east');
    INSERT INTO operation_service_staff VALUES ('alpha','service','shared'),('alpha','service','other');
    INSERT INTO operation_service_branches VALUES ('alpha','service','east'),('alpha','service','west');
  `)
  return { db, file }
}

test('M06.020: individual staff daily booking limit is enforced atomically across connections and preserves existing bookings when lowered', { timeout: 30_000 }, async t => {
  const { db, file } = freshFull(t)
  // Two concurrent bookings for staff 'shared' (limit = 1) at non-overlapping times on same day -> exactly 1 succeeds
  const outcomes = await runIndependent(file, [
    { query: bookingSql, params: appointment('alpha', 'race-1', 'east', 'shared', 600) },
    { query: bookingSql, params: appointment('alpha', 'race-2', 'west', 'shared', 700) },
  ])
  assert.equal(outcomes.filter(r => r.ok).length, 1)
  assert.match(outcomes.find(r => !r.ok).message, /staff_daily_limit/)

  // Updating notes on the existing booking does NOT self-count against the full day limit
  const winnerId = outcomes.find(r => r.ok).rows[0].id
  db.prepare(`UPDATE appointments SET notes='Rescheduled same slot',version=version+1 WHERE business_id='alpha' AND id=?`).run(winnerId)

  // Staff 'other' has NULL (unlimited), so 2 bookings succeed, then lowering limit to 1 preserves both existing bookings and blocks a 3rd
  db.prepare(bookingSql).get(...appointment('alpha', 'other-1', 'east', 'other', 800))
  db.prepare(bookingSql).get(...appointment('alpha', 'other-2', 'east', 'other', 900))
  db.exec("UPDATE operation_staff SET daily_booking_limit=1 WHERE business_id='alpha' AND id='other'")
  assert.equal(db.prepare("SELECT count(*) AS n FROM appointments WHERE staff_id='other'").get().n, 2)
  assert.throws(() => db.prepare(bookingSql).get(...appointment('alpha', 'other-3', 'east', 'other', 1000)), /staff_daily_limit/)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('M18.014: issued platform subscription invoices are financially immutable in SQLite triggers', t => {
  const { db } = freshFull(t)
  db.exec(`
    INSERT INTO users(id,status) VALUES('owner','active');
    INSERT INTO platform_audit(id,actor_id,business_id,action,reason,at)
      VALUES('audit-1','owner','alpha','create-subscription-invoice','test audit',1000);
    INSERT INTO platform_subscription_invoices(
      id,business_id,invoice_number,period_kind,period_version,status,plan_id,plan_name,
      period_start,period_end,subtotal_minor,discount_minor,tax_bps,tax_minor,total_minor,currency,
      snapshot_json,issued_at,created_by,audit_id,created_at
    ) VALUES(
      'inv-1','alpha','SYN-SUB-000001','commercial',1,'issued','plan-1','Local Plan',
      1000,2000,10000,0,0,0,10000,'INR',
      '{"synthetic":true}',1500,'owner','audit-1',1000
    );
  `)
  assert.throws(
    () => db.exec("UPDATE platform_subscription_invoices SET total_minor=0 WHERE id='inv-1'"),
    /platform_invoice_immutable/,
  )
  assert.throws(
    () => db.exec("UPDATE platform_subscription_invoices SET status='draft',issued_at=NULL WHERE id='inv-1'"),
    /platform_invoice_immutable/,
  )
  db.exec("UPDATE platform_subscription_invoices SET status='voided' WHERE id='inv-1'")
  assert.equal(db.prepare("SELECT status FROM platform_subscription_invoices WHERE id='inv-1'").get().status, 'voided')
})

test('PP-R01: voided platform invoices are terminal, draft identity is locked and subscription payments enforce tenant/period/balance/reversal integrity', { timeout: 30_000 }, async t => {
  const { db, file } = freshFull(t)
  db.exec(`
    INSERT INTO businesses VALUES('beta','beta-native','active');
    INSERT INTO users(id,status) VALUES('owner','active');
    INSERT INTO platform_audit(id,actor_id,business_id,action,reason,at) VALUES
      ('audit-d','owner','alpha','create-subscription-invoice','draft audit',1000),
      ('audit-b','owner','beta','create-subscription-invoice','beta audit',1000);
    INSERT INTO commercial_plans VALUES
      ('plan-1',1,'Draft Local','Synthetic plan','monthly',10000,14,5,2,10,50,1,1,1,'audit-d');
    INSERT INTO commercial_access_periods VALUES
      ('alpha',1,NULL,'plan-1',1,'complimentary',1000,2000,'audit-d');
    INSERT INTO platform_subscription_invoices(
      id,business_id,invoice_number,period_kind,period_version,status,plan_id,plan_name,
      period_start,period_end,subtotal_minor,discount_minor,tax_bps,tax_minor,total_minor,currency,
      snapshot_json,issued_at,created_by,audit_id,created_at
    ) VALUES(
      'inv-void','alpha','SYN-SUB-000010','commercial',1,'draft','plan-1','Local Plan',
      1000,2000,10000,0,0,0,10000,'INR',
      '{"synthetic":true}',NULL,'owner','audit-d',1000
    ),(
      'inv-race','alpha','SYN-SUB-000011','commercial',1,'draft','plan-1','Local Plan',
      1000,2000,10000,0,0,0,10000,'INR',
      '{"synthetic":true}',NULL,'owner','audit-d',1000
    );
  `)
  // Draft cannot mutate identity fields or alter financial numbers simultaneously when moving to issued
  assert.throws(() => db.exec("UPDATE platform_subscription_invoices SET business_id='beta' WHERE id='inv-void'"), /platform_invoice_immutable/)
  assert.throws(() => db.exec("UPDATE platform_subscription_invoices SET status='issued',issued_at=1200,total_minor=5000,discount_minor=5000 WHERE id='inv-void'"), /platform_invoice_immutable/)

  // Draft -> issued -> voided preserves issued_at and original financial amounts, then becomes strictly terminal
  db.exec("UPDATE platform_subscription_invoices SET status='issued',issued_at=1500 WHERE id='inv-void'")
  db.exec("UPDATE platform_subscription_invoices SET status='voided' WHERE id='inv-void'")
  const voided = db.prepare("SELECT status,issued_at,total_minor,subtotal_minor FROM platform_subscription_invoices WHERE id='inv-void'").get()
  assert.deepEqual({ ...voided }, { status: 'voided', issued_at: 1500, total_minor: 10000, subtotal_minor: 10000 })

  // Direct DB attempts to revert voided -> draft/issued, clear issued_at, or alter amounts fail cleanly
  assert.throws(() => db.exec("UPDATE platform_subscription_invoices SET status='draft',issued_at=NULL WHERE id='inv-void'"), /platform_invoice_voided_immutable/)
  assert.throws(() => db.exec("UPDATE platform_subscription_invoices SET status='issued' WHERE id='inv-void'"), /platform_invoice_voided_immutable/)
  assert.throws(() => db.exec("UPDATE platform_subscription_invoices SET total_minor=1,subtotal_minor=1 WHERE id='inv-void'"), /platform_invoice_voided_immutable/)
  assert.throws(() => db.exec("UPDATE platform_subscription_invoices SET snapshot_json='{}' WHERE id='inv-void'"), /platform_invoice_voided_immutable/)

  // Concurrent issue vs void race on one draft: at most one valid path applies cleanly
  db.exec("UPDATE platform_subscription_invoices SET status='issued',issued_at=1550 WHERE id='inv-race'")
  const race = await runIndependent(file, [
    { query: "UPDATE platform_subscription_invoices SET status='voided' WHERE id='inv-race' AND status='issued' RETURNING id", params: [] },
    { query: "UPDATE platform_subscription_invoices SET status='draft',issued_at=NULL WHERE id='inv-race' RETURNING id", params: [] },
  ])
  assert.equal(race.filter(r => r.ok).length, 1)
  assert.match(race.find(r => !r.ok).message, /platform_invoice/)

  // Subscription payments: enforce tenant binding, period linkage, issued status, cap & exact reversal
  assert.throws(() => db.exec(`
    INSERT INTO platform_subscription_payments VALUES
      ('pay-bad-period','alpha',NULL,2,5000,'INR','synthetic-upi','REF-1','recorded',NULL,'owner','audit-d',1600)
  `), /platform_payment_invalid_period/)
  assert.throws(() => db.exec(`
    INSERT INTO platform_subscription_payments VALUES
      ('pay-void-inv','alpha','inv-void',1,5000,'INR','synthetic-upi','REF-2','recorded',NULL,'owner','audit-d',1600)
  `), /platform_payment_invoice_mismatch/)

  db.exec(`
    INSERT INTO platform_subscription_invoices(
      id,business_id,invoice_number,period_kind,period_version,status,plan_id,plan_name,
      period_start,period_end,subtotal_minor,discount_minor,tax_bps,tax_minor,total_minor,currency,
      snapshot_json,issued_at,created_by,audit_id,created_at
    ) VALUES(
      'inv-open','alpha','SYN-SUB-000012','commercial',1,'issued','plan-1','Local Plan',
      1000,2000,10000,0,0,0,10000,'INR','{"synthetic":true}',1500,'owner','audit-d',1000
    );
    INSERT INTO platform_subscription_payments VALUES
      ('pay-ok','alpha','inv-open',1,6000,'INR','synthetic-upi','REF-OK','recorded',NULL,'owner','audit-d',1600);
  `)
  // Overpayment beyond remaining 4000 balance is blocked in SQLite
  assert.throws(() => db.exec(`
    INSERT INTO platform_subscription_payments VALUES
      ('pay-over','alpha','inv-open',1,5000,'INR','synthetic-upi','REF-OVR','recorded',NULL,'owner','audit-d',1601)
  `), /platform_payment_invoice_mismatch/)
  // Cross-tenant invoice payment is blocked
  assert.throws(() => db.exec(`
    INSERT INTO platform_subscription_payments VALUES
      ('pay-xtenant','beta','inv-open',1,1000,'INR','synthetic-upi','REF-XT','recorded',NULL,'owner','audit-b',1601)
  `), /platform_payment_invalid_period|platform_payment_invoice_mismatch/)
  // Mismatched reversal amount is blocked; matching reversal succeeds and restores remaining capacity
  assert.throws(() => db.exec(`
    INSERT INTO platform_subscription_payments VALUES
      ('rev-bad','alpha','inv-open',1,1000,'INR','synthetic-upi','REF-OK','reversed','pay-ok','owner','audit-d',1602)
  `), /platform_payment_reversal_mismatch/)
  db.exec(`
    INSERT INTO platform_subscription_payments VALUES
      ('rev-ok','alpha','inv-open',1,6000,'INR','synthetic-upi','REF-OK','reversed','pay-ok','owner','audit-d',1602)
  `)
})

test('LR-R01: enforces linked visit credential-family revocation, trigger immutability and monotonic concurrency across independent connections', { timeout: 30_000 }, async t => {
  const { db, file } = freshFull(t)
  const sessionApptDigest = 'A'.repeat(43)
  const sessionQueueDigest = 'B'.repeat(43)
  const exApptDigest = 'C'.repeat(43)
  const exQueueDigest = 'D'.repeat(43)
  const future = Date.now() + 3600_000

  db.exec(`
    INSERT INTO users(id,status) VALUES('staff-lr','active');
    INSERT INTO roles(business_id,id,name) VALUES('alpha','owner','Owner');
    INSERT INTO memberships(business_id,user_id,role_id,status) VALUES('alpha','staff-lr','owner','active');
    INSERT INTO queue_lanes(business_id,id,branch_id,name,status,mode,epoch)
      VALUES('alpha','lane-1','east','East Lane','open','fcfs','epoch-1');
  `)
  db.prepare(bookingSql).get(...appointment('alpha', 'appt-lr', 'east', 'shared', 600))
  db.prepare(`
    INSERT INTO queue_entries(business_id,lane_id,id,branch_id,service_id,staff_id,appointment_id,source,status,token,local_day,customer_name,guest_digest,joined_at,version)
    VALUES('alpha','lane-1','entry-lr','east','service','shared','appt-lr','appointment','waiting',1,'2027-01-04','Synthetic customer',?,?,1)
  `).run('x'.repeat(43), Date.now())
  db.prepare(`
    INSERT INTO candidate_guest_access(business_id,kind,visit_id,appointment_id,entry_id,exchange_digest,exchange_expires,session_digest,session_expires,credential_generation,family_security_generation)
    VALUES('alpha','appointment','appt-lr','appt-lr',NULL,?,0,?,?,1,1),
          ('alpha','queue','entry-lr',NULL,'entry-lr',?,0,?,?,1,1)
  `).run(exApptDigest, sessionApptDigest, future, exQueueDigest, sessionQueueDigest, future)

  const checkSession = (kind, visit, sessionDigest) => {
    const alias = kind === 'appointment' ? 'a' : 'e'
    const table = kind === 'appointment' ? 'appointments a' : 'queue_entries e'
    const familyJoin = kind === 'appointment'
      ? `gf.business_id=a.business_id AND gf.family_kind='appointment' AND gf.family_visit_id=a.id`
      : `gf.business_id=e.business_id AND gf.family_kind=CASE WHEN e.appointment_id IS NOT NULL THEN 'appointment' ELSE 'queue' END AND gf.family_visit_id=coalesce(e.appointment_id,e.id)`
    const linkedFilter = kind === 'appointment'
      ? `(gs.kind='appointment' AND gs.visit_id=a.id) OR EXISTS(SELECT 1 FROM queue_entries qe WHERE qe.business_id=a.business_id AND qe.appointment_id=a.id AND gs.kind='queue' AND gs.visit_id=qe.id)`
      : `(gs.kind='queue' AND gs.visit_id=e.id) OR (e.appointment_id IS NOT NULL AND gs.kind='appointment' AND gs.visit_id=e.appointment_id)`
    return db.prepare(`
      SELECT ${alias}.id FROM ${table}
      WHERE ${alias}.id=? AND EXISTS(
        SELECT 1 FROM candidate_guest_access g JOIN businesses t ON t.id=g.business_id AND t.status='active'
        JOIN operation_branches b ON b.business_id=g.business_id AND b.id=${alias}.branch_id AND b.active=1
        WHERE g.business_id=${alias}.business_id AND g.visit_id=${alias}.id AND g.kind=?
          AND g.session_digest=? AND g.session_expires>?
          AND NOT EXISTS(SELECT 1 FROM guest_credential_states gs WHERE gs.business_id=${alias}.business_id
            AND (gs.fully_revoked=1 OR (gs.kind=g.kind AND gs.visit_id=g.visit_id AND gs.generation>g.credential_generation))
            AND (${linkedFilter}))
          AND NOT EXISTS(SELECT 1 FROM guest_credential_families gf WHERE ${familyJoin}
            AND (gf.fully_revoked=1 OR gf.security_generation>g.family_security_generation)))
    `).get(visit, kind, sessionDigest, Date.now())
  }

  // Before recovery: both independent sessions are authorized
  assert.equal(checkSession('appointment', 'appt-lr', sessionApptDigest)?.id, 'appt-lr')
  assert.equal(checkSession('queue', 'entry-lr', sessionQueueDigest)?.id, 'entry-lr')

  // Simulate compromised-link recovery on the appointment advancing family security_generation 1 -> 2
  db.exec(`
    INSERT INTO guest_credential_families VALUES('alpha','appointment','appt-lr',2,2,1,0,'compromised-link','staff-lr',1000);
    INSERT INTO guest_credential_states VALUES
      ('alpha','appointment','appt-lr',2,1,0,'compromised-link','staff-lr',1000),
      ('alpha','queue','entry-lr',2,1,0,'compromised-link','staff-lr',1000);
    UPDATE candidate_guest_access SET session_digest=NULL,session_expires=NULL,credential_generation=2,family_security_generation=2
      WHERE business_id='alpha' AND visit_id IN ('appt-lr','entry-lr');
  `)

  // Exact LR-R01 assertion: both appointment AND independently issued queue sessions are now denied
  assert.equal(checkSession('appointment', 'appt-lr', sessionApptDigest), undefined)
  assert.equal(checkSession('queue', 'entry-lr', sessionQueueDigest), undefined)

  // SQLite 0044 trigger invariants forbid generation regression, clearing legacy revocation, bypassing security fence, and stale activation
  assert.throws(() => db.exec(
    "UPDATE guest_credential_families SET generation=2,security_generation=1 WHERE business_id='alpha' AND family_visit_id='appt-lr'",
  ), /guest_family_generation_regression/)
  assert.throws(() => db.exec(
    "UPDATE guest_credential_families SET generation=3,security_generation=2,legacy_proof_revoked=0 WHERE business_id='alpha' AND family_visit_id='appt-lr'",
  ), /guest_legacy_revocation_immutable/)
  assert.throws(() => db.exec(
    "UPDATE guest_credential_families SET generation=3,security_generation=2,recovery_mode='compromised-link' WHERE business_id='alpha' AND family_visit_id='appt-lr'",
  ), /guest_family_security_fence_required/)
  assert.throws(() => db.prepare(
    "UPDATE candidate_guest_access SET session_digest=?,session_expires=?,family_security_generation=1 WHERE business_id='alpha' AND visit_id='entry-lr'",
  ).run('E'.repeat(43), future), /guest_family_revoked_or_stale/)

  // Full revocation is strictly protected against non-restore updates even at DB level
  db.exec("UPDATE guest_credential_families SET generation=3,security_generation=3,fully_revoked=1,recovery_mode='full-revocation' WHERE business_id='alpha' AND family_visit_id='appt-lr'")
  assert.throws(() => db.exec(
    "UPDATE guest_credential_families SET generation=4,fully_revoked=0,recovery_mode='lost-device' WHERE business_id='alpha' AND family_visit_id='appt-lr'",
  ), /guest_family_requires_restore/)

  // Concurrent independent SQLite connections racing restore vs CAS fence allow at most 1 writer and never regress state
  const concurrent = await runIndependent(file, [
    {
      query: "UPDATE guest_credential_families SET generation=4,security_generation=4,fully_revoked=0,recovery_mode='restored',updated_at=2000 WHERE business_id='alpha' AND family_kind='appointment' AND family_visit_id='appt-lr' AND generation=3 AND security_generation=3 AND fully_revoked=1 RETURNING generation",
      params: [],
    },
    {
      query: "UPDATE guest_credential_families SET generation=4,security_generation=4,fully_revoked=0,recovery_mode='restored',updated_at=2001 WHERE business_id='alpha' AND family_kind='appointment' AND family_visit_id='appt-lr' AND generation=3 AND security_generation=3 AND fully_revoked=1 RETURNING generation",
      params: [],
    },
  ])
  assert.equal(concurrent.filter(r => r.ok && r.rows.length === 1).length, 1)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

const restoreMigrations = readdirSync(directory).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort()
const currentRestoreVersion = Number(restoreMigrations.at(-1).slice(0,4))

for (const sourceVersion of [46,currentRestoreVersion]) test(
  `Phase 14: deterministic synthetic evaluation fixture seeds, resets and passes quarantined backup/restore from v${sourceVersion}`, t => {
  const migrationsAll = restoreMigrations.filter(name=>Number(name.slice(0,4))<=sourceVersion)
  const parent = resolve(tmpdir())
  const dir = mkdtempSync(join(parent, 'queue-eval-seed-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sourceFile = join(dir, 'eval-source.sqlite')
  const backupFile = join(dir, 'eval-backup.sqlite')
  const restoredFile = join(dir, 'eval-restored.sqlite')
  const manifestFile = join(dir, 'eval-manifest.json')
  const db = new DatabaseSync(sourceFile)
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL')
    db.exec('BEGIN; ' + migrationsAll.map(name => readFileSync(new URL(name, directory), 'utf8')).join('\n') + '\nCOMMIT;')
  } finally { db.close() }

  const seedRun = spawnSync(process.execPath, ['scripts/seed-evaluation-fixture.mjs', sourceFile, '--confirm-synthetic-only'], {
    encoding: 'utf8',
  })
  assert.equal(seedRun.status, 0, seedRun.stderr)
  assert.equal(JSON.parse(seedRun.stdout.trim()).seeded, 'synthetic-eval-studio')

  // Recreate intentionally installs the shipping schema, so exercise it in the
  // current case while leaving a genuine v46 source for the upgrade case.
  if (sourceVersion === currentRestoreVersion) {
    const resetRun = spawnSync(process.execPath, ['scripts/seed-evaluation-fixture.mjs', sourceFile, '--confirm-synthetic-only', '--recreate'], {
      encoding: 'utf8',
    })
    assert.equal(resetRun.status, 0, resetRun.stderr)
    assert.equal(JSON.parse(resetRun.stdout.trim()).recreated, true)
  }

  // Keep an open use on the invitation after redeeming one session.
  const evalDb = new DatabaseSync(sourceFile)
  try {
    assert.equal(evalDb.prepare("SELECT version FROM foundation_config WHERE key='schema_version'").get().version,sourceVersion)
    const t0 = Date.now()
    evalDb.exec(`INSERT INTO evaluation_activation VALUES(1,1,'sec-dig',0);
      INSERT INTO evaluation_retired_secrets VALUES('retired-sec-dig')`)
    evalDb.prepare(
      `INSERT INTO evaluation_invitations(id,code_digest,audience,label,access_secret_digest,created_by,created_at,expires_at,max_uses,activation_generation)
       VALUES('inv-restore-1','digest-inv-1','tester','Restore Check','sec-dig','eval-owner',?,?,2,1)`
    ).run(t0, t0 + 3_600_000)
    evalDb.prepare(
      `INSERT INTO evaluation_sessions(token_digest,session_id,invitation_id,role,label,access_secret_digest,created_at,expires_at,activation_generation)
       VALUES('tok-restore-1','sess-restore-1','inv-restore-1','tester','Restore Check','sec-dig',?,?,1)`
    ).run(t0, t0 + 3_600_000)
  } finally { evalDb.close() }

  const restoreRun = spawnSync(process.execPath, ['scripts/backup-restore.mjs', sourceFile, backupFile, restoredFile, manifestFile], {
    encoding: 'utf8',
  })
  assert.equal(restoreRun.status, 0, restoreRun.stderr)
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
  assert.equal(manifest.integrity, 'ok')
  assert.equal(manifest.quarantined, true)
  assert.equal(manifest.epochRotated, true)
  assert.equal(manifest.sourceVersion, sourceVersion)
  assert.equal(manifest.targetVersion, currentRestoreVersion)
  assert.equal(manifest.appliedMigrations, currentRestoreVersion-sourceVersion)

  const checkDb = new DatabaseSync(restoredFile)
  try {
    assert.deepEqual(checkDb.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(checkDb.prepare('SELECT id FROM restore_quarantine WHERE id=1').get().id, 1)
    assert.notEqual(checkDb.prepare("SELECT revoked_at FROM evaluation_sessions WHERE session_id='sess-restore-1'").get().revoked_at, null)
    assert.notEqual(checkDb.prepare("SELECT revoked_at FROM evaluation_invitations WHERE id='inv-restore-1'").get().revoked_at, null)
    assert.deepEqual({ ...checkDb.prepare('SELECT generation,suspended FROM evaluation_activation').get() }, { generation: 2, suspended: 1 })
    assert.equal(checkDb.prepare('SELECT access_secret_digest FROM evaluation_retired_secrets').get().access_secret_digest, 'retired-sec-dig')
  } finally { checkDb.close() }
})

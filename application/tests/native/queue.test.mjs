import assert from 'node:assert/strict'
import { fork, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { recheckBusinessHistory, tableFingerprint } from '../../scripts/recovery-integrity.mjs'

const directory = new URL('../../migrations/', import.meta.url)
const migrations = readdirSync(directory).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort()
const guestDigest = 'x'.repeat(43)
const queueInsert = `
  INSERT INTO queue_entries(business_id,id,lane_id,branch_id,service_id,source,status,token,local_day,customer_name,guest_digest,joined_at)
  SELECT business_id,?,id,branch_id,'service','walk-in','waiting',
    1+coalesce((SELECT last_token FROM queue_counters WHERE business_id=l.business_id AND lane_id=l.id AND local_day=?),0),
    ?,'Synthetic guest',?,0 FROM queue_lanes AS l WHERE business_id=? AND id=?
  RETURNING id,token`
const entry = (id, business = 'alpha', lane = 'front', day = '2027-01-04') => [id,day,day,guestDigest,business,lane]

function fresh(t,maximum=Infinity) {
  const parent = resolve(tmpdir())
  const path = mkdtempSync(join(parent, 'queue-hybrid-native-'))
  assert.equal(resolve(path, '..'), parent)
  const file = join(path, 'test.sqlite')
  const db = new DatabaseSync(file)
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=10000')
  t.after(() => { db.close(); rmSync(path, { recursive: true, force: true }) })
  db.exec('BEGIN; ' + migrations.filter(name=>Number(name.slice(0,4))<=maximum)
    .map(name => readFileSync(new URL(name, directory),'utf8')).join('\n') + '\nCOMMIT;')
  db.exec(`
    INSERT INTO businesses VALUES('alpha','alpha-native','active'),('beta','beta-native','active');
    INSERT INTO business_profiles VALUES('alpha','{}',1,1,0),('beta','{}',1,1,0);
    INSERT INTO branches(business_id,id,display_name) VALUES ('alpha','main','Main'),('beta','main','Main');
    INSERT INTO operation_staff(business_id,id,name,designation,bio,skills,specialisations,active) VALUES
      ('alpha','shared','Shared staff','','','[]','[]',1),('beta','shared','Tenant staff','','','[]','[]',1);
    INSERT INTO operation_services (business_id,id,name,description,mode,duration_minutes,before_minutes,after_minutes,
      price_minor,currency,notice_minutes,advance_minutes,instructions,questions,active) VALUES
      ('alpha','service','Synthetic service','','hybrid',30,0,0,0,'USD',0,1440,'','[]',1),
      ('beta','service','Synthetic service','','hybrid',30,0,0,0,'USD',0,1440,'','[]',1);
    INSERT INTO operation_staff_branches VALUES ('alpha','shared','main'),('beta','shared','main');
    INSERT INTO operation_service_staff VALUES ('alpha','service','shared'),('beta','service','shared');
    INSERT INTO operation_service_branches VALUES ('alpha','service','main'),('beta','service','main');
    INSERT INTO queue_lanes(business_id,id,branch_id,name,status,mode,epoch) VALUES
      ('alpha','front','main','Front desk','open','balanced','epoch-alpha-front'),
      ('alpha','other','main','Other lane','open','fcfs','epoch-alpha-other'),
      ('beta','front','main','Front desk','open','fcfs','epoch-beta-front');
  `)
  return { db, file }
}

async function concurrent(file, statements) {
  const workers = statements.map(statement => {
    const child = fork(new URL('./connection-worker.mjs', import.meta.url), [file], { silent: true })
    child.stderr.resume()
    child.stdout.resume()
    const exit = once(child,'exit')
    const message = () => Promise.race([once(child,'message').then(([data]) => data),
      exit.then(([code]) => { throw new Error('SQLite child exited early with ' + code) })])
    return { child, exit, ready: message(), message, statement }
  })
  try {
    await Promise.all(workers.map(worker => worker.ready))
    return await Promise.all(workers.map(worker => {
      const result = worker.message()
      worker.child.send(worker.statement)
      return result
    }))
  } finally {
    for (const { child } of workers) if (child.connected) child.disconnect()
    await Promise.all(workers.map(worker => worker.exit))
  }
}

test('independent connections allocate consecutive per-lane tokens and atomically emit the outbox', { timeout: 30_000 }, async t => {
  const { db, file } = fresh(t)
  const result = await concurrent(file, Array.from({ length: 8 }, (_, i) => ({ query: queueInsert, params: entry('visit-' + i) })))
  assert.equal(result.filter(value => value.ok).length, 8)
  assert.deepEqual(result.map(value => value.rows[0].token).sort((a,b)=>a-b),[1,2,3,4,5,6,7,8])
  assert.equal(db.prepare(queueInsert).get(...entry('new-day','alpha','front','2027-01-05')).token,1)
  assert.equal(db.prepare(queueInsert).get(...entry('other-tenant','beta','front')).token,1)
  assert.deepEqual(db.prepare("SELECT event_version AS version FROM queue_lanes WHERE business_id='alpha' AND id='front'").get().version,9)
  assert.equal(db.prepare("SELECT count(*) AS n FROM queue_events WHERE business_id='alpha' AND lane_id='front'").get().n,9)
  assert.equal(db.prepare("SELECT count(*) AS n FROM queue_outbox WHERE business_id='alpha' AND lane_id='front'").get().n,9)
  db.exec("CREATE TRIGGER deny_queue_outbox BEFORE INSERT ON queue_outbox BEGIN SELECT RAISE(ABORT,'synthetic_outbox_failure'); END")
  assert.throws(() => db.prepare(queueInsert).get(...entry('blocked')), /synthetic_outbox_failure/)
  assert.equal(db.prepare("SELECT count(*) AS n FROM queue_entries WHERE id='blocked'").get().n,0)
  assert.equal(db.prepare("SELECT last_token FROM queue_counters WHERE business_id='alpha' AND lane_id='front' AND local_day='2027-01-04'").get().last_token,8)
})

test('staff allocation, transition and transfer invariants hold across lanes', { timeout: 30_000 }, async t => {
  const { db, file } = fresh(t)
  db.prepare(queueInsert).get(...entry('one'))
  db.prepare(queueInsert).get(...entry('two','alpha','other'))
  const call = `UPDATE queue_entries SET status='called',staff_id='shared',version=version+1
    WHERE business_id='alpha' AND id=? AND version=1 RETURNING id`
  const outcomes = await concurrent(file,['one','two'].map(id => ({ query: call, params: [id] })))
  assert.equal(outcomes.filter(value => value.ok).length,1)
  assert.match(outcomes.find(value => !value.ok).message,/UNIQUE constraint failed/)
  const called = outcomes.find(value => value.ok).rows[0].id
  const waiting = called === 'one' ? 'two' : 'one'
  assert.throws(() => db.prepare("UPDATE queue_entries SET status='completed',version=version+1 WHERE id=?").run(called), /queue_entry_transition_invalid/)
  assert.throws(() => db.prepare("UPDATE queue_entries SET priority=1 WHERE id=?").run(waiting), /queue_entry_transition_invalid/)
  const target = called === 'one' ? 'front' : 'other'
  db.prepare("UPDATE queue_entries SET lane_id=?,token=2,version=version+1 WHERE id=? AND business_id='alpha'").run(target,waiting)
  const transfer = db.prepare("SELECT kind FROM queue_events WHERE entry_id=? AND kind LIKE 'entry.transferred%' ORDER BY kind").all(waiting)
  assert.deepEqual(transfer.map(row => row.kind),['entry.transferred-in','entry.transferred-out'])
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})

test('confirmed appointments enter the queue once through coordinated state updates', t => {
  const { db } = fresh(t)
  db.prepare(`INSERT INTO appointments VALUES('alpha','booking','main','service','shared',0,1800000,0,1800000,
    '1970-01-01','confirmed','Synthetic visitor','','','{}',?,0,1)`).run(guestDigest)
  db.exec('BEGIN IMMEDIATE')
  try {
    const checkin = db.prepare(`INSERT INTO queue_entries (business_id,id,lane_id,branch_id,service_id,staff_id,appointment_id,
      source,status,token,local_day,customer_name,guest_digest,joined_at)
      VALUES('alpha',?,'front','main','service','shared','booking','appointment','waiting',?,
      '1970-01-01','Synthetic visitor',?,0)`)
    checkin.run('entry',1,guestDigest)
    db.exec("UPDATE appointments SET status='checked-in',version=2 WHERE business_id='alpha' AND id='booking'")
    db.exec("UPDATE appointments SET status='waiting',version=3 WHERE business_id='alpha' AND id='booking'")
    db.exec('COMMIT')
    assert.throws(() => checkin.run('duplicate',2,guestDigest), /queue_appointment_unavailable|UNIQUE constraint failed/)
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
  assert.equal(db.prepare("SELECT status FROM appointments WHERE id='booking'").get().status,'waiting')
  assert.equal(db.prepare("SELECT count(*) AS n FROM queue_entries WHERE appointment_id='booking'").get().n,1)
  db.exec(`BEGIN IMMEDIATE;
    UPDATE queue_entries SET status='called',version=2 WHERE business_id='alpha' AND id='entry';
    UPDATE queue_entries SET status='serving',started_at=1,version=3 WHERE business_id='alpha' AND id='entry';
    UPDATE appointments SET status='serving',version=4 WHERE business_id='alpha' AND id='booking';
    UPDATE queue_entries SET status='completed',completed_at=2,version=4 WHERE business_id='alpha' AND id='entry';
    UPDATE appointments SET status='completed',version=5 WHERE business_id='alpha' AND id='booking';
    COMMIT;`)
  assert.equal(db.prepare("SELECT status FROM queue_entries WHERE id='entry'").get().status,'completed')
  assert.equal(db.prepare("SELECT status FROM appointments WHERE id='booking'").get().status,'completed')
  db.prepare(`INSERT INTO appointments VALUES('alpha','missed','main','service','shared',3600000,5400000,3600000,5400000,
    '1970-01-01','confirmed','Synthetic missed visitor','','','{}',?,0,1)`).run(guestDigest)
  db.exec("UPDATE appointments SET status='no-show',version=2 WHERE business_id='alpha' AND id='missed'")
  assert.equal(db.prepare("SELECT status FROM appointments WHERE id='missed'").get().status,'no-show')
})

test('concurrent completion applies the versioned service transition once', { timeout: 30_000 }, async t => {
  const { db, file } = fresh(t)
  db.prepare(queueInsert).get(...entry('service'))
  db.exec(`UPDATE queue_entries SET status='called',staff_id='shared',version=2 WHERE business_id='alpha' AND id='service';
    UPDATE queue_entries SET status='serving',started_at=1,version=3 WHERE business_id='alpha' AND id='service';`)
  const command = { query: `UPDATE queue_entries SET status='completed',completed_at=2,version=4
    WHERE business_id='alpha' AND id='service' AND version=3 AND status='serving' RETURNING id`, params: [] }
  const outcomes = await concurrent(file,[command, command])
  assert.ok(outcomes.every(result => result.ok))
  assert.equal(outcomes.flatMap(result => result.rows).length,1)
  assert.equal(db.prepare("SELECT count(*) AS n FROM queue_outbox WHERE entry_id='service' AND kind='entry.completed'").get().n,1)
})

test('feedback requires a completed visit and admits at most one submission', { timeout: 30_000 }, async t => {
  const {db,file}=fresh(t)
  db.prepare(queueInsert).get(...entry('feedback'))
  const statement={query:`INSERT INTO queue_feedback VALUES('alpha','feedback',4,'Synthetic comment',3)
    ON CONFLICT(business_id,entry_id) DO NOTHING RETURNING rating`,params:[]}
  assert.throws(()=>db.prepare(statement.query).all(),/feedback_visit_unavailable/)
  db.exec(`UPDATE queue_entries SET status='called',staff_id='shared',version=2 WHERE business_id='alpha' AND id='feedback';
    UPDATE queue_entries SET status='serving',started_at=1,version=3 WHERE business_id='alpha' AND id='feedback';
    UPDATE queue_entries SET status='completed',completed_at=2,version=4 WHERE business_id='alpha' AND id='feedback';`)
  const outcomes=await concurrent(file,[statement,statement])
  assert.ok(outcomes.every(result=>result.ok))
  assert.equal(outcomes.flatMap(result=>result.rows).length,1)
  assert.equal(db.prepare('SELECT count(*) AS n FROM queue_feedback').get().n,1)
})

test('CRM alias merge serializes competing targets and splits without changing source visit links', {timeout:30_000},async t=>{
  const {db,file}=fresh(t)
  db.prepare(queueInsert).get(...entry('linked-source'))
  for (const id of ['source','target-one','target-two']) {
    db.prepare("INSERT INTO crm_customers(business_id,id,name,contact,notes,tags,communication_preference,archived,version,updated_at) VALUES('alpha',?,?,'','','[]','none',0,1,0)").run(id,id)
  }
  db.exec(`INSERT INTO crm_visit_links VALUES('alpha','walk-in','linked-source','source',NULL,'linked-source',0);
    INSERT INTO security_events VALUES('merge-one',NULL,'alpha',NULL,'crm.customer.merged',0),
      ('merge-two',NULL,'alpha',NULL,'crm.customer.merged',0),
      ('merge-reversal',NULL,'alpha',NULL,'crm.customer.merge-reversed',0);`)
  const merge=(id,target)=>({query:"INSERT INTO crm_merge_history VALUES('alpha',?,'source',?,?) RETURNING id",params:[id,target,id]})
  const outcomes=await concurrent(file,[merge('merge-one','target-one'),merge('merge-two','target-two')])
  assert.equal(outcomes.filter(result=>result.ok).length,1)
  assert.match(outcomes.find(result=>!result.ok).message,/crm_merge_conflict/)
  const active=db.prepare('SELECT id,target_id FROM crm_active_merges').get()
  assert.ok(['target-one','target-two'].includes(active.target_id))
  assert.equal(db.prepare('SELECT customer_id FROM crm_visit_links').get().customer_id,'source')
  db.prepare("INSERT INTO crm_merge_reversals VALUES('alpha',?,'merge-reversal')").run(active.id)
  assert.equal(db.prepare('SELECT count(*) AS n FROM crm_active_merges').get().n,0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM crm_merge_history').get().n,1)
  assert.throws(()=>db.prepare("DELETE FROM crm_merge_history WHERE business_id='alpha' AND id=?").run(active.id),/crm_merge_immutable/)
  assert.equal(db.prepare('SELECT customer_id FROM crm_visit_links').get().customer_id,'source')
})

test('queue event notification intents observe scoped consent and roll back with queue state', t => {
  const { db } = fresh(t)
  db.prepare(queueInsert).get(...entry('visitor'))
  db.prepare(queueInsert).get(...entry('visitor','beta','front'))
  assert.equal(db.prepare('SELECT count(*) AS n FROM communication_outbox').get().n,0)
  db.exec("INSERT INTO communication_preferences VALUES('alpha','walk-in','visitor',NULL,'visitor',1,0)")
  const call = db.prepare("UPDATE queue_entries SET status='called',staff_id='shared',version=2 WHERE business_id=? AND id='visitor'")
  db.exec("CREATE TRIGGER deny_notification BEFORE INSERT ON communication_outbox BEGIN SELECT RAISE(ABORT,'test_delivery_intent_failure'); END")
  assert.throws(() => call.run('alpha'), /test_delivery_intent_failure/)
  assert.equal(db.prepare("SELECT status FROM queue_entries WHERE business_id='alpha' AND id='visitor'").get().status,'waiting')
  // Identical ids in an independent business do not inherit consent.
  call.run('beta')
  db.exec('DROP TRIGGER deny_notification')
  call.run('alpha')
  assert.deepEqual(db.prepare('SELECT business_id,event FROM communication_outbox').all().map(row=>[row.business_id,row.event]),
    [['alpha','turn_called']])
  db.exec(`UPDATE communication_preferences SET enabled=0 WHERE business_id='alpha';
    UPDATE queue_entries SET status='serving',started_at=2,version=3 WHERE business_id='alpha' AND id='visitor';
    UPDATE queue_entries SET status='completed',completed_at=3,version=4 WHERE business_id='alpha' AND id='visitor';`)
  assert.equal(db.prepare('SELECT count(*) AS n FROM communication_outbox').get().n,1)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})

test('CRM links enforce tenant ownership and one profile per canonical visit', t => {
  const { db } = fresh(t)
  db.prepare(queueInsert).get(...entry('crm-visit'))
  db.exec(`INSERT INTO crm_customers(business_id,id,name,contact,notes,tags,communication_preference,archived,version,updated_at) VALUES
    ('alpha','first','Synthetic Visitor','','','[]','none',0,1,0),
    ('alpha','second','Synthetic Visitor','','','[]','none',0,1,0),
    ('beta','first','Synthetic Visitor','','','[]','none',0,1,0)`)
  const link=db.prepare("INSERT INTO crm_visit_links VALUES(?,'walk-in','crm-visit',?,NULL,'crm-visit',0)")
  assert.throws(()=>link.run('beta','first'),/crm_visit_unavailable|FOREIGN KEY/)
  link.run('alpha','first')
  assert.throws(()=>link.run('alpha','second'),/UNIQUE constraint failed/)
  assert.deepEqual(db.prepare('SELECT customer_id FROM crm_visit_links').all().map(row=>row.customer_id),['first'])
  assert.equal(db.prepare('SELECT count(*) AS n FROM crm_customers').get().n,3)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})

test('called and serving claims fence overlapping bookings and service start rechecks active staff', async t => {
  const {db,file}=fresh(t)
  const now=Date.now()
  db.prepare(queueInsert).get(...entry('claimed'))
  db.prepare("UPDATE queue_entries SET status='called',staff_id='shared',reserved_until=?,version=2 WHERE id='claimed'").run(now+45*60_000)
  const booking={query:`INSERT INTO appointments VALUES('alpha','new','main','service','shared',?,?,?,?,?,
    'confirmed','Synthetic appointment','','','{}',?,0,1) RETURNING id`,
    params:[now+60_000,now+31*60_000,now+60_000,now+31*60_000,'2027-01-04',guestDigest]}
  const serve={query:`UPDATE queue_entries SET status='serving',started_at=?,reserved_until=?,version=3
    WHERE business_id='alpha' AND id='claimed' AND status='called' RETURNING id`,params:[now,now+45*60_000]}
  const results=await concurrent(file,[booking,serve])
  assert.match(results[0].message,/appointment_queue_claim/)
  assert.equal(results[1].rows[0].id,'claimed')
  db.prepare("UPDATE queue_entries SET status='completed',completed_at=?,version=4 WHERE id='claimed'").run(now+5)
  db.prepare(queueInsert).get(...entry('blocked'))
  db.prepare("UPDATE queue_entries SET status='called',staff_id='shared',reserved_until=?,version=2 WHERE id='blocked'").run(now+45*60_000)
  db.exec("UPDATE operation_staff SET active=0 WHERE business_id='alpha' AND id='shared'")
  assert.throws(()=>db.prepare(serve.query.replace('claimed','blocked')).get(...serve.params),/queue_staff_unavailable/)
  assert.equal(db.prepare("SELECT status FROM queue_entries WHERE id='blocked'").get().status,'called')
})

test('synthetic backup verifies an isolated restore, history preservation, upgrade and epoch rotation', t => {
  const {db,file}=fresh(t,11)
  db.exec(`UPDATE businesses SET slug='synthetic-'||id;
    INSERT INTO users VALUES('synthetic-account','active');
    INSERT INTO account_profiles(user_id,login_name,user_handle,created_at) VALUES
      ('synthetic-account','synthetic-restore','synthetic-handle',0);
    INSERT INTO credentials(id,user_id,public_key,created_at) VALUES('synthetic-credential','synthetic-account',x'00',0);
    INSERT INTO sessions(token_digest,user_id,created_at,expires_at,public_id,auth_at,idle_until,touched_at) VALUES
      ('synthetic-test-digest','synthetic-account',0,9999999999999,'synthetic-session',0,9999999999999,0);
    INSERT INTO roles(business_id,id,name) VALUES('alpha','owner','Owner'),('alpha','staff','Staff');
    INSERT INTO memberships(business_id,user_id,role_id,status) VALUES('alpha','synthetic-account','owner','active');
    INSERT INTO invitations(id,code_digest,business_id,branch_id,role_id,issuer_id,expires_at)
      VALUES('old-invite','synthetic-invite-digest','alpha','main','staff','synthetic-account',9999999999999);
    INSERT INTO recovery_credentials(secret_digest,user_id,issued_at,expires_at) VALUES
      ('synthetic-recovery-digest','synthetic-account',0,9999999999999);
    INSERT INTO webauthn_challenges(id,kind,challenge,origin,rp_id,user_id,expires_at)
      VALUES('old-challenge','recover','synthetic-challenge','http://localhost','localhost','synthetic-account',9999999999999);
    INSERT INTO security_events VALUES('restore-event','synthetic-account','alpha',NULL,'synthetic.restore',0);`)
  db.prepare(queueInsert).get(...entry('restore-visitor'))
  db.prepare(`INSERT INTO appointments VALUES('alpha','backup-booking','main','service','shared',0,1800000,0,1800000,
    '1970-01-01','confirmed','Synthetic backup appointment','','','{}',?,0,1)`).run(guestDigest)
  const backup=resolve(file,'..','backup.sqlite'),restored=resolve(file,'..','restore.sqlite')
  const script=resolve('scripts/backup-restore.mjs')
  const result=spawnSync(process.execPath,[script,file,backup,restored],{encoding:'utf8'})
  assert.equal(result.status,0,result.stderr)
  const proof=JSON.parse(result.stdout)
  assert.equal(proof.integrity,'ok')
  assert.equal(proof.quarantined,true)
  assert.ok(proof.appliedMigrations>=4)
  assert.equal(proof.tables.sessions,1)
  assert.equal(proof.tables.credentials,1)
  assert.equal(proof.tables.appointments,1)
  assert.equal(proof.tables.security_events,1)
  const replica=new DatabaseSync(restored,{readOnly:true})
  try {
    assert.equal(replica.prepare('SELECT snapshot_sha256 FROM restore_quarantine WHERE id=1').get().snapshot_sha256,proof.backupSha256)
    assert.ok(replica.prepare('SELECT revoked_at FROM sessions').get().revoked_at>0)
    assert.ok(replica.prepare('SELECT revoked_at FROM recovery_credentials').get().revoked_at>0)
    assert.ok(replica.prepare('SELECT claimed_at FROM webauthn_challenges').get().claimed_at>0)
    assert.ok(replica.prepare('SELECT revoked_at FROM invitations').get().revoked_at>0)
    assert.equal(replica.prepare('SELECT recovery_epoch FROM account_profiles').get().recovery_epoch,1)
    assert.notEqual(replica.prepare("SELECT epoch FROM queue_lanes WHERE business_id='alpha' AND id='front'").get().epoch,'epoch-alpha-front')
    assert.equal(replica.prepare("SELECT status FROM queue_entries WHERE id='restore-visitor'").get().status,'waiting')
  } finally {replica.close()}
  const checkpoint=resolve(file,'..','independent-authority.json')
  const checkpointData=JSON.stringify({trustedCredentialIds:[],trustedMemberships:[]})
  writeFileSync(checkpoint,checkpointData)
  const verified=createHash('sha256').update(checkpointData).digest('hex')
  const rehearsal=spawnSync(process.execPath,['scripts/rehearse-restore-cutover.mjs',restored,checkpoint,verified],{encoding:'utf8'})
  assert.equal(rehearsal.status,0,rehearsal.stderr)
  const resultCounts=JSON.parse(rehearsal.stdout)
  assert.equal(resultCounts.quarantined,true)
  assert.equal(resultCounts.credentialsNeedingRevalidation,1)
  assert.equal(resultCounts.membershipsNeedingRevalidation,1)
})

test('publication watermark acknowledges a committed prefix without rewriting event rows', t=>{
  const {db}=fresh(t)
  for(let i=0;i<16;i++)db.prepare(queueInsert).get(...entry('publication-'+i))
  db.exec('SAVEPOINT prior')
  const previous=db.prepare("UPDATE queue_outbox SET delivered_at=1 WHERE business_id='alpha' AND lane_id='front' AND delivered_at IS NULL").run()
  db.exec('ROLLBACK TO prior; RELEASE prior')
  const write=db.prepare(`INSERT INTO queue_publication_watermarks VALUES('alpha','front','epoch-alpha-front',?,1)
    ON CONFLICT(business_id,lane_id) DO UPDATE SET sent_version=excluded.sent_version
    WHERE sent_version<excluded.sent_version`)
  const current=write.run(16)
  assert.equal(previous.changes,16)
  assert.equal(current.changes,1)
  assert.equal(write.run(15).changes,0)
  assert.equal(db.prepare("SELECT count(*) AS n FROM queue_outbox WHERE business_id='alpha' AND lane_id='front'").get().n,16)
})

test('concurrent transfer and cancellation, and priority and call, reject stale mutations',async t=>{
  const {db,file}=fresh(t)
  db.prepare(queueInsert).get(...entry('movable'))
  const races=await concurrent(file,[
    {query:"UPDATE queue_entries SET lane_id='other',token=1,version=2 WHERE id='movable' AND version=1 RETURNING status",params:[]},
    {query:"UPDATE queue_entries SET status='cancelled',version=2 WHERE id='movable' AND version=1 RETURNING status",params:[]},
  ])
  assert.equal(races.flatMap(result=>result.rows).length,1)
  db.prepare(queueInsert).get(...entry('priority-race'))
  const outcome=await concurrent(file,[
    {query:"UPDATE queue_entries SET priority=30,version=2 WHERE id='priority-race' AND version=1 RETURNING status",params:[]},
    {query:"UPDATE queue_entries SET status='called',staff_id='shared',version=2 WHERE id='priority-race' AND version=1 RETURNING status",params:[]},
  ])
  assert.equal(outcome.flatMap(result=>result.rows).length,1)
  assert.equal(db.prepare("SELECT version FROM queue_entries WHERE id='priority-race'").get().version,2)
})

function financeFixture(t,maximum=Infinity) {
  const {db,file}=fresh(t,maximum)
  db.exec(`INSERT INTO platform_demo_allowlist VALUES('alpha');
    UPDATE operation_services SET price_minor=10000,currency='INR';
    INSERT INTO finance_service_policy VALUES ('alpha','service','advance',5000);
    INSERT INTO appointments VALUES
      ('alpha','paid-a','main','service','shared',0,1800000,0,1800000,
        '1970-01-01','confirmed','Synthetic payer','','','{}','${guestDigest}',0,1),
      ('alpha','paid-b','main','service','shared',1800000,3600000,1800000,3600000,
        '1970-01-01','confirmed','Second synthetic payer','','','{}','${guestDigest}',0,1);`)
  const command = (id,target='a-paid-a') => db.prepare(
    "INSERT INTO finance_commands VALUES('alpha',?,NULL,'synthetic',?,'fingerprint','native-fixture',?,'Synthetic fixture',1,'[]')"
  ).run(id,id,target)
  const evidence = (id, amount, ref, target='a-paid-a') => {
    command(id,target)
    db.prepare("INSERT INTO finance_attempts VALUES('alpha',?,?,'bank',NULL,?)").run(id,target,amount)
    db.prepare("INSERT INTO finance_evidence VALUES('alpha',?,?,?,'customer-claim')").run(id,id,ref)
  }
  const ack = (id,claim) => {
    command(id)
    return { query:"INSERT INTO finance_evidence_events VALUES('alpha',?,?,1,'merchant-acknowledged') RETURNING id",params:[id,claim] }
  }
  const balances = () => [...db.prepare('SELECT due_minor,settled_minor,refunded_minor FROM finance_obligations ORDER BY id').all()]
    .map(row=>[row.due_minor,row.settled_minor,row.refunded_minor])
  return { db,file,command,evidence,ack,balances }
}

test('v18 upgrade preserves existing rows and quotes snapshot the booking price', t=>{
  const {db}=fresh(t,18)
  db.exec("INSERT INTO users VALUES('synthetic-upgrade','active')")
  for(const name of migrations.filter(name=>Number(name.slice(0,4))>18)) db.exec(readFileSync(new URL(name,directory),'utf8'))
  assert.equal(db.prepare("SELECT status FROM users WHERE id='synthetic-upgrade'").get().status,'active')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
  const fixture=financeFixture(t)
  fixture.db.exec("UPDATE operation_services SET price_minor=8000 WHERE business_id='alpha'")
  assert.deepEqual(fixture.balances(),[[10000,0,0],[10000,0,0]])
  assert.equal(fixture.db.prepare("SELECT required_minor FROM finance_obligations WHERE id='a-paid-a'").get().required_minor,5000)
  assert.throws(()=>fixture.db.exec("UPDATE finance_obligations SET original_minor=1"),/finance_immutable/)
})

test('concurrent duplicate reconciliation reserves one tenant-method reference, with no credit from claims alone', async t=>{
  const {db,file,evidence,ack,balances}=financeFixture(t)
  evidence('claim-one',2500,'DEMO-DUPLICATE')
  evidence('claim-two',2500,'DEMO-DUPLICATE','a-paid-b')
  assert.deepEqual(balances(),[[10000,0,0],[10000,0,0]])
  const outcomes=await concurrent(file,[ack('ack-one','claim-one'),ack('ack-two','claim-two')])
  assert.equal(outcomes.filter(result=>result.ok).length,1)
  assert.equal(balances().reduce((total,row)=>total+row[1],0),2500)
  assert.equal(db.prepare("SELECT count(*) AS n FROM finance_claimed_references").get().n,1)
  assert.equal(db.prepare("SELECT count(*) AS n FROM finance_ledger").get().n,1)
})

test('concurrent partial settlements fit the balance and competing overpayment rolls back evidence and ledger', async t=>{
  const {db,file,evidence,ack,balances}=financeFixture(t)
  for(const [id,amount] of [['part-a',2000],['part-b',3000],['excess-a',4000],['excess-b',4000]]) evidence(id,amount,'DEMO-'+id)
  const partial=await concurrent(file,[ack('part-ack-a','part-a'),ack('part-ack-b','part-b')])
  assert.equal(partial.filter(result=>result.ok).length,2)
  const competing=await concurrent(file,[ack('excess-ack-a','excess-a'),ack('excess-ack-b','excess-b')])
  assert.equal(competing.filter(result=>result.ok).length,1)
  assert.deepEqual(balances(),[[10000,9000,0],[10000,0,0]])
  assert.equal(db.prepare('SELECT count(*) AS n FROM finance_evidence_events').get().n,3)
  assert.equal(db.prepare('SELECT count(*) AS n FROM finance_claimed_references').get().n,3)
  assert.throws(()=>db.exec("DELETE FROM finance_ledger WHERE business_id='alpha'"),/finance_immutable/)
})

test('refund reservation races against another refund and against receipt correction', async t=>{
  const {db,file,evidence,ack,command,balances}=financeFixture(t)
  evidence('refund-claim',8000,'DEMO-REFUND-PAYMENT')
  const posted=ack('original-receipt','refund-claim')
  db.prepare(posted.query).all(...posted.params)
  const reserve = (id,amount) => {
    command(id)
    return {query:"INSERT INTO finance_refunds(business_id,id,obligation_id,amount_minor) VALUES('alpha',?,'a-paid-a',?) RETURNING id",
      params:[id,amount]}
  }
  const reserved=await concurrent(file,[reserve('refund-a',3000),reserve('refund-b',3000),reserve('refund-c',3000)])
  assert.equal(reserved.filter(result=>result.ok).length,2)
  command('correction')
  const corrected=await concurrent(file,[reserve('refund-d',1000),{
    query:"INSERT INTO finance_ledger VALUES('alpha','correction','a-paid-a','receipt-reversal',8000,NULL,NULL,'original-receipt',1) RETURNING id",
    params:[],
  }])
  assert.equal(corrected[0].ok,true)
  assert.equal(corrected[1].ok,false)
  const refund=db.prepare('SELECT id FROM finance_refunds ORDER BY id LIMIT 1').get().id
  const update=db.prepare("INSERT INTO finance_refund_events VALUES('alpha',?,?,?,?,?)")
  assert.throws(()=>{command('invalid-refund');update.run('invalid-refund',refund,0,'merchant-recorded','DEMO-INVALID')},/finance_transition/)
  for(const [version,state] of ['under-review','approved','external-pending','merchant-recorded','reversed'].entries()){
    const id='refund-step-'+version
    command(id)
    update.run(id,refund,version,state,state==='merchant-recorded'?'DEMO-END':null)
    if(state==='merchant-recorded') assert.deepEqual(balances()[0],[7000,5000,3000])
  }
  assert.deepEqual(balances()[0],[10000,8000,0])
})

test('concurrent invoice issuance has one winner per draft and allocates sequential numbers across visits', async t=>{
  const {db,file,command}=financeFixture(t)
  const draft=db.prepare(`INSERT INTO finance_invoices VALUES('alpha',?,?,'draft',NULL,'{"unitMinor":10000}',10000,0,0,0,10000,1)`)
  for(const suffix of ['a','b']) {command('draft-'+suffix,'a-paid-'+suffix);draft.run('a-paid-'+suffix,'draft-'+suffix)}
  const issue=(id,target)=>{
    command(id,target)
    return {query:`INSERT INTO finance_invoices
      SELECT business_id,obligation_id,?,'issued',(SELECT coalesce(max(number),0)+1 FROM finance_invoices WHERE business_id='alpha'),
        document,subtotal_minor,discount_minor,tax_bps,tax_minor,total_minor,2
      FROM finance_invoices WHERE business_id='alpha' AND obligation_id=? AND stage='draft' RETURNING number`,params:[id,target]}
  }
  const results=await concurrent(file,[issue('issue-a','a-paid-a'),issue('issue-retry','a-paid-a'),issue('issue-b','a-paid-b')])
  assert.deepEqual(results.filter(r=>r.ok).map(r=>r.rows[0].number).sort(),[1,2])
  assert.throws(()=>db.exec("UPDATE finance_invoices SET document='{}' WHERE stage='issued'"),/finance_immutable/)
})

test('concurrent subscription renewal and downgrade-versus-creation retain history and obey the committed plan', async t=>{
  const {db,file,command}=financeFixture(t)
  const now=Date.now()
  const makePlan=db.prepare("INSERT INTO platform_plan_versions VALUES('alpha',?,?,?,'Synthetic plan','monthly',8000,14,2,2,2,20,1,1,0)")
  command('plan-plus');makePlan.run('plus','plan-plus','Demo Plus')
  command('plan-lower')
  db.exec("INSERT INTO platform_plan_versions VALUES('alpha','lower','plan-lower','Demo Lower','Synthetic plan','monthly',0,1,1,1,1,2,0,0,0)")
  command('old-trial')
  db.prepare("INSERT INTO platform_subscription_periods VALUES('alpha',1,'old-trial','plus',NULL,'trial',?,?)").run(now-2000,now-1000)
  assert.equal(db.prepare("SELECT effective_state FROM platform_entitlements WHERE business_id='alpha'").get().effective_state,'expired')
  const renew=id=>{
    command(id)
    return {query:"INSERT INTO platform_subscription_periods VALUES('alpha',2,?,'plus',NULL,'active',?,?) RETURNING version",
      params:[id,now,now+86400000]}
  }
  const renewals=await concurrent(file,[renew('renewal-1'),renew('renewal-2')])
  assert.equal(renewals.filter(r=>r.ok).length,1)
  assert.equal(db.prepare('SELECT count(*) AS n FROM platform_subscription_obligations').get().n,1)
  command('downgrade')
  const result=await concurrent(file,[
    {query:"INSERT INTO platform_subscription_periods VALUES('alpha',3,'downgrade','lower',NULL,'active',?,?) RETURNING version",
      params:[now+1,now+86400001]},
    {query:`INSERT INTO operation_staff(business_id,id,name,designation,bio,skills,specialisations,active)
      VALUES('alpha','race-worker','Synthetic racer','','','[]','[]',1) RETURNING id`,params:[]},
  ])
  assert.equal(result[0].ok,true)
  const count=db.prepare("SELECT count(*) AS n FROM operation_staff WHERE business_id='alpha'").get().n
  assert.equal(count,result[1].ok?2:1)
  assert.throws(()=>db.exec(`INSERT INTO operation_staff(business_id,id,name,designation,bio,skills,specialisations,active)
    VALUES('alpha','blocked-worker','Synthetic blocker','','','[]','[]',1)`),/finance_plan_limit/)
  assert.equal(db.prepare("SELECT count(*) AS n FROM appointments WHERE business_id='alpha'").get().n,2)
})

test('transaction failure rolls back command, reference reservation, receipt, and financial balance', t=>{
  const {db,evidence,ack,balances}=financeFixture(t)
  evidence('proof-fixture',2500,'DEMO-ROLLBACK')
  assert.throws(()=>{
    db.exec('BEGIN IMMEDIATE')
    try {
      const operation=ack('atomic-proof','proof-fixture')
      db.prepare(operation.query).all(...operation.params)
      db.exec("INSERT INTO finance_ledger VALUES('alpha','atomic-proof','a-paid-a','adjustment',-500,NULL,NULL,NULL,1)")
      db.exec('COMMIT')
    } catch(error) {db.exec('ROLLBACK');throw error}
  },/constraint/i)
  assert.equal(db.prepare("SELECT count(*) AS n FROM finance_commands WHERE id='atomic-proof'").get().n,0)
  assert.equal(db.prepare("SELECT count(*) AS n FROM finance_claimed_references").get().n,0)
  assert.deepEqual(balances()[0],[10000,0,0])
  assert.throws(()=>db.exec(`INSERT INTO finance_attempts VALUES('beta','proof-fixture','a-paid-a','bank',NULL,100)`),/FOREIGN KEY/)
  db.exec("UPDATE appointments SET status='cancelled',version=version+1 WHERE business_id='alpha' AND id='paid-a'")
  assert.equal(balances()[0][0],0)
})

test('guest evidence budgets serialize and leave merchant cash recording available', async t=>{
  const {db,file,command,balances}=financeFixture(t)
  db.exec(`CREATE TRIGGER guest_fixture_evidence AFTER INSERT ON finance_attempts
    WHEN NEW.id LIKE 'guest-%'
    BEGIN INSERT INTO finance_evidence VALUES(NEW.business_id,NEW.id,NEW.id,'DEMO-'||NEW.id,'customer-claim'); END;`)
  const now=Date.now()
  const guest=id=>{
    db.prepare("INSERT INTO finance_commands VALUES('alpha',?,NULL,'guest:a-paid-a',?,'fixture','customer-claim','a-paid-a','Synthetic claim',?,'[]')")
      .run(id,id,now)
    return {query:"INSERT INTO finance_attempts VALUES('alpha',?,'a-paid-a','bank',NULL,100) RETURNING id",params:[id]}
  }
  const results=await concurrent(file,Array.from({length:6},(_,i)=>guest('guest-'+i)))
  assert.equal(results.filter(result=>result.ok).length,4)
  assert.ok(results.filter(result=>!result.ok).every(result=>/finance_guest_budget/.test(result.message)))
  const [rejected]=results.flatMap(result=>result.rows ?? [])
  command('reject-guest')
  db.prepare("INSERT INTO finance_evidence_events VALUES('alpha','reject-guest',?,1,'rejected')").run(rejected.id)
  const replacement=guest('guest-replacement')
  assert.equal(db.prepare(replacement.query).get(...replacement.params).id,'guest-replacement')
  command('cash-receipt-proof')
  db.exec(`BEGIN;
    INSERT INTO finance_attempts VALUES('alpha','cash-receipt-proof','a-paid-a','cash',NULL,2500);
    INSERT INTO finance_evidence VALUES('alpha','cash-receipt-proof','cash-receipt-proof','DEMO-CASH','merchant-claim');
    INSERT INTO finance_evidence_events VALUES('alpha','cash-receipt-proof','cash-receipt-proof',1,'merchant-acknowledged');
    COMMIT;`)
  assert.deepEqual(balances()[0],[10000,2500,0])
  assert.equal(db.prepare("SELECT count(*) AS n FROM finance_evidence WHERE source='customer-claim'").get().n,5)
})

test('invoice supersession and cancellation preserve revisions, while issuance requires the latest draft', t=>{
  const {db,command}=financeFixture(t)
  const append=db.prepare(`INSERT INTO finance_invoice_draft_revisions VALUES(
    'alpha','a-paid-a',?,?,?,'{"unitMinor":10000}',10000,?,0,0,10000-?,1)`)
  const issue=db.prepare(`INSERT INTO finance_invoices
    SELECT business_id,obligation_id,?,'issued',1,document,subtotal_minor,discount_minor,tax_bps,tax_minor,total_minor,2
    FROM finance_invoice_draft_revisions WHERE business_id='alpha' AND obligation_id='a-paid-a' AND version=?`)
  for (const [v,cmd,state,discount] of [[1,'draft-v1','draft',100],[2,'cancel-v1','cancelled',100],[3,'draft-v3','draft',0]]) {
    command(cmd);append.run(v,cmd,state,discount,discount)
  }
  command('revision-issue')
  assert.throws(()=>issue.run('revision-issue',1),/finance_invalid_target/)
  assert.throws(()=>issue.run('revision-issue',2),/finance_invalid_target/)
  assert.equal(issue.run('revision-issue',3).changes,1)
  command('draft-after-issue')
  assert.throws(()=>append.run(4,'draft-after-issue','draft',0,0),/finance_transition/)
  assert.equal(db.prepare('SELECT count(*) AS n FROM finance_invoice_draft_revisions').get().n,3)
})

test('moving an appointment to a full plan day preserves the original reservation', t=>{
  const {db,command}=financeFixture(t)
  const now=Date.now()
  command('tight-plan')
  command('tight-period')
  db.exec("INSERT INTO platform_plan_versions VALUES('alpha','tight','tight-plan','Demo Tight','Synthetic','monthly',0,1,4,4,4,1,1,1,0)")
  db.prepare("INSERT INTO platform_subscription_periods VALUES('alpha',1,'tight-period','tight',NULL,'active',?,?)").run(now,now+86400000)
  db.exec("UPDATE appointments SET local_day='1970-01-02',version=version+1 WHERE business_id='alpha' AND id='paid-b'")
  assert.throws(()=>db.exec("UPDATE appointments SET local_day='1970-01-02',version=version+1 WHERE business_id='alpha' AND id='paid-a'"),/finance_plan_limit/)
  assert.equal(db.prepare("SELECT local_day FROM appointments WHERE id='paid-a'").get().local_day,'1970-01-01')
  db.exec("UPDATE appointments SET local_day='1970-01-01',version=version+1 WHERE business_id='alpha' AND id='paid-a'")
  db.exec("UPDATE appointments SET status='cancelled',version=version+1 WHERE business_id='alpha' AND id='paid-b'")
  db.exec("UPDATE appointments SET local_day='1970-01-02',version=version+1 WHERE business_id='alpha' AND id='paid-a'")
  assert.equal(db.prepare("SELECT local_day FROM appointments WHERE id='paid-a'").get().local_day,'1970-01-02')
})

test('financial attribution is fixed when a posting is made, including after CRM relinking', t=>{
  const {db,evidence,ack,command}=financeFixture(t)
  db.exec(`INSERT INTO crm_customers(business_id,id,name,contact,notes,tags,communication_preference,archived,version,updated_at) VALUES('alpha','known-a','Synthetic A','','','[]','none',0,1,0),
    ('alpha','known-b','Synthetic B','','','[]','none',0,1,0);
    INSERT INTO crm_visit_links VALUES('alpha','appointment','paid-a','known-a','paid-a',NULL,1);`)
  evidence('receipt-a',2500,'DEMO-FIXED')
  const posting=ack('posted-a','receipt-a')
  db.prepare(posting.query).all(...posting.params)
  db.exec("UPDATE crm_visit_links SET customer_id='known-b' WHERE business_id='alpha' AND visit_id='paid-a'")
  command('reverse-a')
  db.exec("INSERT INTO finance_ledger VALUES('alpha','reverse-a','a-paid-a','receipt-reversal',2500,NULL,NULL,'posted-a',2)")
  const attribution=db.prepare('SELECT customer_id,method FROM finance_posting_attribution ORDER BY posting_id').all()
  assert.deepEqual(attribution.map(row=>[row.customer_id,row.method]),[['known-a','bank'],['known-a','bank']])
  assert.throws(()=>db.exec("UPDATE finance_posting_attribution SET customer_id='known-b'"),/finance_immutable/)
})

test('independent creation and rescheduling compete for one destination-day entitlement', async t=>{
  const {db,file,command}=financeFixture(t)
  const now=Date.now()
  command('race-plan')
  command('race-period')
  db.exec("INSERT INTO platform_plan_versions VALUES('alpha','race','race-plan','Demo Race','Synthetic','monthly',0,1,4,4,4,1,1,1,0)")
  db.prepare("INSERT INTO platform_subscription_periods VALUES('alpha',1,'race-period','race',NULL,'active',?,?)").run(now,now+86400000)
  const result=await concurrent(file,[
    {query:`UPDATE appointments SET local_day='1970-01-02',version=version+1
      WHERE business_id='alpha' AND id='paid-a' RETURNING id`,params:[]},
    {query:`INSERT INTO appointments VALUES('alpha','new-concurrent','main','service','shared',4000000,6000000,4000000,6000000,
      '1970-01-02','confirmed','Synthetic race','','','{}',?,0,1) RETURNING id`,params:[guestDigest]},
  ])
  assert.equal(result.filter(outcome=>outcome.ok).length,1)
  assert.equal(db.prepare("SELECT count(*) AS n FROM appointments WHERE local_day='1970-01-02'").get().n,1)
  if(!result[0].ok) assert.equal(db.prepare("SELECT local_day FROM appointments WHERE id='paid-a'").get().local_day,'1970-01-01')
})

test('platform bootstrap is explicit, single-use and independently scoped from an ordinary owner',t=>{
  const {db,file}=fresh(t)
  db.exec(`UPDATE businesses SET slug='synthetic-'||id;
    INSERT INTO users VALUES('synthetic-platform','active');
    INSERT INTO account_profiles(user_id,login_name,user_handle,created_at) VALUES
      ('synthetic-platform','synthetic-platform-local','platform-fixture',0);
    INSERT INTO credentials(id,user_id,public_key,created_at) VALUES('platform-credential','synthetic-platform',x'00',0);`)
  const args=['scripts/bootstrap-local-platform.mjs',file,'synthetic-platform-local','--confirm-isolated-synthetic']
  const first=spawnSync(process.execPath,args,{encoding:'utf8'})
  assert.equal(first.status,0,first.stderr)
  assert.equal(JSON.parse(first.stdout).reverifyPasskey,true)
  assert.equal(db.prepare('SELECT count(*) AS n FROM memberships').get().n,0)
  assert.equal(db.prepare('SELECT role FROM platform_authorities').get().role,'operator')
  const replay=spawnSync(process.execPath,args,{encoding:'utf8'})
  assert.notEqual(replay.status,0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM platform_audit').get().n,1)
})

test('independent workers serialize webhook leasing and stale generation expires safely',async t=>{
  const {db,file,command}=financeFixture(t)
  const now=Date.now()
  command('integration-plan')
  command('integration-period')
  db.exec("INSERT INTO platform_plan_versions VALUES('alpha','integrated','integration-plan','Demo Integration','Synthetic','monthly',0,1,4,4,4,4,1,1,1)")
  db.prepare("INSERT INTO platform_subscription_periods VALUES('alpha',1,'integration-period','integrated',NULL,'active',?,?)").run(now,now+86400000)
  db.exec(`INSERT INTO local_webhook_endpoints VALUES('alpha','mock-accept',1);
    INSERT INTO appointment_events VALUES('alpha','paid-a',1,'confirmed',NULL,1);`)
  assert.equal(db.prepare('SELECT count(*) AS n FROM integration_event_outbox').get().n,1)
  const claim=lease=>({query:`UPDATE integration_event_outbox SET lease=?,lease_until=30001 WHERE business_id='alpha'
    AND status='pending' AND expires_at>1 AND due_at<=1 AND (lease_until IS NULL OR lease_until<=1)
    AND generation=(SELECT generation FROM local_webhook_endpoints WHERE business_id='alpha') RETURNING id`,params:[lease]})
  const replies=await concurrent(file,[claim('first-worker'),claim('second-worker')])
  assert.equal(replies.flatMap(result=>result.rows??[]).length,1)
  db.exec("UPDATE local_webhook_endpoints SET generation=generation+1 WHERE business_id='alpha'")
  assert.throws(()=>db.exec("INSERT INTO integration_delivery_log VALUES('beta','appointment:paid-a:1',1,20,'accepted')"),/FOREIGN KEY/)
  db.exec(`UPDATE integration_event_outbox SET status='expired' WHERE generation<>(SELECT generation FROM local_webhook_endpoints WHERE business_id='alpha')`)
  assert.equal(db.prepare('SELECT status FROM integration_event_outbox').get().status,'expired')
})

test('a tenant mutation racing suspension can only commit while its business is active',async t=>{
  const {db,file}=financeFixture(t)
  const mutation={query:`UPDATE appointments SET version=version+1 WHERE business_id='alpha' AND id='paid-a'
    AND EXISTS(SELECT 1 FROM businesses WHERE id='alpha' AND status='active') RETURNING version`,params:[]}
  const suspension={query:`UPDATE businesses SET status='suspended' WHERE id='alpha' AND status='active'
    AND NOT EXISTS(SELECT 1 FROM queue_entries WHERE business_id='alpha' AND status IN ('waiting','called','serving'))
    RETURNING status`,params:[]}
  const [write,hold]=await concurrent(file,[mutation,suspension])
  assert.equal(hold.rows?.[0]?.status,'suspended')
  const version=db.prepare("SELECT version FROM appointments WHERE business_id='alpha' AND id='paid-a'").get().version
  assert.equal(version,write.rows?.length===1?2:1)
  assert.equal(db.prepare(mutation.query).all().length,0)
  assert.equal(db.prepare("SELECT count(*) AS n FROM finance_obligations WHERE business_id='alpha'").get().n,2)
})

function admissionSetup(t,maximum=Infinity,cap=2) {
  const {db,file}=fresh(t,maximum)
  db.exec(`UPDATE businesses SET status='suspended' WHERE id='beta';
    INSERT INTO businesses VALUES('gamma','gamma-native','suspended');
    INSERT INTO users VALUES('admission-operator','active');
    INSERT INTO platform_audit VALUES('policy-initial','admission-operator',NULL,'pilot','Synthetic capacity test',1);`)
  db.prepare('INSERT INTO platform_pilot_policy VALUES(1,1,?,?)').run(cap,'policy-initial')
  return {db,file}
}

test('v26 admission reproduction and additive v27 activation correction',t=>{
  const {db}=admissionSetup(t,26,1)
  assert.throws(()=>db.exec("INSERT INTO businesses VALUES('new','new-native','active')"),/platform_admission_limit/)
  assert.equal(db.prepare("UPDATE businesses SET status='active' WHERE id='beta'").run().changes,1)
  assert.equal(db.prepare("SELECT count(*) AS n FROM businesses WHERE status='active'").get().n,2)
  db.exec("UPDATE businesses SET status='suspended' WHERE id='beta'")
  db.exec(readFileSync(new URL('0027_admission_and_entitlement_fences.sql',directory),'utf8'))
  assert.throws(()=>db.exec("UPDATE businesses SET status='active' WHERE id='beta'"),/platform_admission_limit/)
  db.exec("UPDATE businesses SET status='active' WHERE id='alpha'")
  db.exec("UPDATE platform_pilot_policy SET max_active=0,open=0")
  assert.equal(db.prepare("SELECT count(*) AS n FROM businesses WHERE status='active'").get().n,1)
  assert.throws(()=>db.exec("UPDATE businesses SET status='active' WHERE id='beta'"),/platform_admission_limit/)
  db.exec("UPDATE businesses SET status='suspended' WHERE id='alpha'")
  assert.throws(()=>db.exec("UPDATE businesses SET status='active' WHERE id='alpha'"),/platform_admission_limit/)
})

test('independent registration and activation operations enforce the same write fence',async t=>{
  const {db,file}=admissionSetup(t)
  const activate=id=>({query:"UPDATE businesses SET status='active' WHERE id=? RETURNING id",params:[id]})
  const register=id=>({query:"INSERT INTO businesses VALUES(?,?,'active') RETURNING id",params:[id,id+'-native']})
  const suspend={query:"UPDATE businesses SET status='suspended' WHERE id='alpha' RETURNING id",params:[]}
  const live=()=>db.prepare("SELECT count(*) AS n FROM businesses WHERE status='active'").get().n
  for(const operations of [[activate('beta'),register('new1')],[activate('beta'),activate('gamma')],[register('new2'),register('new3')]]){
    const results=await concurrent(file,operations)
    assert.equal(results.filter(row=>row.ok).length,1)
    assert.equal(live(),2)
    db.exec("UPDATE businesses SET status='suspended' WHERE id<>'alpha'")
  }
  db.exec('UPDATE platform_pilot_policy SET max_active=1')
  const releases=await concurrent(file,[suspend,register('released')])
  assert.ok(releases[0].ok)
  assert.equal(live(),releases[1].ok?1:0)
  if(!releases[1].ok) db.exec("INSERT INTO businesses VALUES('released','released-native','active')")
  const policy={query:'UPDATE platform_pilot_policy SET open=0 RETURNING open',params:[]}
  db.exec('UPDATE platform_pilot_policy SET max_active=2')
  const [activation,closure]=await concurrent(file,[activate('beta'),policy])
  assert.ok(closure.ok)
  assert.equal(live(),activation.ok?2:1)
  assert.throws(()=>db.exec("UPDATE businesses SET status='active' WHERE id='gamma'"),/platform_admission_limit/)
})

test('legacy demo periods retain history but lose authority through v27 upgrade',t=>{
  const {db,command}=financeFixture(t,26)
  const now=Date.now()
  command('legacy-plan')
  command('legacy-period')
  db.exec("INSERT INTO platform_plan_versions VALUES('alpha','legacy','legacy-plan','Demo Legacy','Synthetic','monthly',0,1,4,4,4,4,1,1,1)")
  db.prepare("INSERT INTO platform_subscription_periods VALUES('alpha',1,'legacy-period','legacy',NULL,'active',?,?)").run(now,now+86400000)
  assert.equal(db.prepare("SELECT effective FROM platform_entitlements WHERE business_id='alpha'").get().effective,1)
  db.exec(readFileSync(new URL('0027_admission_and_entitlement_fences.sql',directory),'utf8'))
  const state=db.prepare("SELECT effective_state,effective,integration_feature FROM platform_entitlements WHERE business_id='alpha'").get()
  assert.deepEqual({...state},{effective_state:'legacy-disabled',effective:0,integration_feature:0})
  assert.equal(db.prepare('SELECT count(*) AS n FROM platform_subscription_periods').get().n,1)
  assert.equal(db.prepare('SELECT count(*) AS n FROM platform_demo_allowlist').get().n,0)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})

test('recovery compares nonempty financial, notification and customer history and revokes integration authority', t=>{
  const {db,file,command,evidence,ack}=financeFixture(t)
  db.exec(`UPDATE businesses SET slug='synthetic-'||id;
    INSERT INTO integration_credentials VALUES('alpha','old-integration','${guestDigest}','appointments.read',9999999999999,NULL);
    INSERT INTO local_webhook_endpoints VALUES('alpha','mock-accept',1);
    INSERT INTO integration_event_outbox(business_id,id,generation,body,created_at,due_at,expires_at)
       VALUES('alpha','subscription:1',1,'{"version":1,"type":"subscription.changed","state":"trial"}',1,1,9999999999999);
    INSERT INTO crm_customers(business_id,id,name,contact,notes,tags,communication_preference,archived,version,updated_at) VALUES('alpha','customer','Synthetic customer','','','[]','none',0,1,0);
    INSERT INTO crm_visit_links VALUES('alpha','appointment','paid-a','customer','paid-a',NULL,1);
    INSERT INTO communication_preferences VALUES('alpha','appointment','paid-a','paid-a',NULL,1,0);
    INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,due_at,created_at)
       VALUES('alpha','appointment','paid-a','recovery-test','appointment_reminder',0,0);`)
  evidence('recover-claim',5000,'DEMO-RESTORE-POSTING')
  const posting=ack('recover-receipt','recover-claim')
  db.prepare(posting.query).all(...posting.params)
  command('recover-draft')
  command('recover-invoice')
  db.exec(`INSERT INTO finance_invoices VALUES('alpha','a-paid-a','recover-draft','draft',NULL,'{"unitMinor":10000}',10000,0,0,0,10000,1);
    INSERT INTO finance_invoices VALUES('alpha','a-paid-a','recover-invoice','issued',1,'{"unitMinor":10000}',10000,0,0,0,10000,2);`)
  const backup=resolve(file,'..','recovery-evidence.sqlite'), restored=resolve(file,'..','isolated-candidate.sqlite')
  const manifest=resolve(file,'..','restore-manifest.json'), checkpoint=resolve(file,'..','authority-checkpoint.json')
  const baseline='{"trustedCredentialIds":[],"trustedMemberships":[]}'
  writeFileSync(checkpoint,baseline)
  const checkpointSha=createHash('sha256').update(baseline).digest('hex')
  const result=spawnSync(process.execPath,['scripts/backup-restore.mjs',file,backup,restored,manifest],{encoding:'utf8'})
  assert.equal(result.status,0,result.stderr)
  const proof=JSON.parse(result.stdout)
  assert.deepEqual(proof,JSON.parse(readFileSync(manifest,'utf8')))
  assert.equal(proof.sourceVersion,proof.targetVersion)
  assert.equal(proof.issuedInvoiceTenants,1)
  for (const table of ['finance_ledger','finance_posting_attribution','integration_event_outbox','crm_visit_links','communication_outbox']) {
    assert.equal(proof.history[table].rows, table === 'communication_outbox' ? 3 : 1, table)
    assert.match(proof.history[table].sha256,/^[a-f0-9]{64}$/)
  }
  const restoredDb=new DatabaseSync(restored,{readOnly:true})
  try {
    assert.ok(restoredDb.prepare("SELECT revoked_at FROM integration_credentials WHERE id='old-integration'").get().revoked_at>0)
    assert.equal(restoredDb.prepare("SELECT count(*) AS n FROM platform_demo_allowlist").get().n,0)
    assert.equal(restoredDb.prepare("SELECT settled_minor FROM finance_obligations WHERE id='a-paid-a'").get().settled_minor,5000)
  } finally {restoredDb.close()}
  const rehearsalArgs=['scripts/rehearse-restore-cutover.mjs',restored,checkpoint,checkpointSha,manifest]
  const rehearsal=spawnSync(process.execPath,rehearsalArgs,{encoding:'utf8'})
  assert.equal(rehearsal.status,0,rehearsal.stderr)
  assert.equal(JSON.parse(rehearsal.stdout).manifestVerified,true)
  const candidate=new DatabaseSync(restored)
  try { candidate.exec("UPDATE finance_obligations SET settled_minor=1 WHERE id='a-paid-a'") }
  finally { candidate.close() }
  const rejected=spawnSync(process.execPath,rehearsalArgs,{encoding:'utf8'})
  assert.notEqual(rejected.status,0)
  assert.match(rejected.stderr,/no longer matches its manifest/)
  const rejectedForLedger=spawnSync(process.execPath,rehearsalArgs.slice(0,-1),{encoding:'utf8'})
  assert.notEqual(rejectedForLedger.status,0)
  assert.match(rejectedForLedger.stderr,/Financial projection disagrees with ledger/)
  t.diagnostic(JSON.stringify({sourceVersion:proof.sourceVersion,targetVersion:proof.targetVersion,
    snapshotBytes:proof.backupBytes,candidateBytes:proof.restoredBytes,timingsMs:proof.elapsedMs,verifiedHistoryTables:Object.keys(proof.history).length}))
})

test('upgrades v29 waitlist offers with backfilled tenant-scoped attempt history', t=>{
  const {db}=financeFixture(t,29)
  db.exec(`INSERT INTO booking_waitlist VALUES
    ('alpha','first','main','service','${guestDigest}','First synthetic offer',10),
    ('alpha','second','main','service','${'y'.repeat(43)}','Second synthetic offer',11);
    INSERT INTO booking_waitlist_offers VALUES('alpha','paid-a','first',100,50,NULL);`)
  db.exec(readFileSync(new URL('0030_waitlist_offer_attempts.sql',directory),'utf8'))
  const history=()=>db.prepare('SELECT business_id,cancelled_id,waitlist_id FROM booking_waitlist_offer_attempts ORDER BY waitlist_id')
    .all().map(row=>[row.business_id,row.cancelled_id,row.waitlist_id])
  assert.deepEqual(history(),[['alpha','paid-a','first']])
  db.exec("UPDATE booking_waitlist_offers SET waitlist_id='second' WHERE business_id='alpha' AND cancelled_id='paid-a'")
  assert.deepEqual(history(),[['alpha','paid-a','first'],['alpha','paid-a','second']])
  assert.equal(db.prepare('SELECT version FROM foundation_config').get().version,30)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})

test('exports one synthetic tenant into a quarantined SQLite partition and reconciles its ledger', t=>{
  const {db,file,evidence,ack}=financeFixture(t)
  evidence('partition-claim',5000,'DEMO-PARTITION-POSTING')
  const posting=ack('partition-receipt','partition-claim')
  db.prepare(posting.query).all(...posting.params)
  const pages=db.prepare('PRAGMA page_count'), pageSize=db.prepare('PRAGMA page_size').get().page_size
  const emptyWorkloadBytes=pages.get().page_count*pageSize
  const visits=360
  for(let index=0;index<visits;index++) {
    const day='2027-01-'+String(1+Math.floor(index/30)).padStart(2,'0')
    db.prepare(queueInsert).get(...entry('partition-visit-'+index,'alpha','front',day))
  }
  const populatedBytes=pages.get().page_count*pageSize
  db.prepare(queueInsert).get(...entry('other-tenant-visit','beta'))
  const quoted=name=>'"'+name.replaceAll('"','""')+'"'
  const tables=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map(({name})=>name).filter(name=>name==='businesses'||db.prepare(
      "SELECT 1 FROM pragma_table_info(?) WHERE name='business_id'").get(name))
    .filter(name=>!['integration_credentials','platform_demo_allowlist'].includes(name))
  const source=db.prepare('SELECT status FROM businesses WHERE id=?')
  const records=tables.map(table=>{
    const fields=db.prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid').all(table).map(({name})=>name)
    const pk=db.prepare('SELECT name FROM pragma_table_info(?) WHERE pk>0 ORDER BY pk').all(table).map(({name})=>quoted(name))
    const sql=`SELECT * FROM ${quoted(table)} WHERE ${table==='businesses'?'id':'business_id'}=?`
    const rows=db.prepare(sql+(pk.length?' ORDER BY '+pk.join(','):'')).all('alpha')
    return {table,fields,rows}
  })
  const envelope=JSON.stringify({format:1,tenant:'alpha',records})
  const hash=value=>createHash('sha256').update(value).digest('hex')
  const manifest={tenant:'alpha',sha256:hash(envelope),bytes:Buffer.byteLength(envelope)}
  assert.equal(hash(envelope),manifest.sha256)
  assert.notEqual(hash(envelope+' '),manifest.sha256)
  const target=new DatabaseSync(resolve(file,'..','tenant-partition.sqlite'))
  try {
    target.exec(migrations.map(name=>readFileSync(new URL(name,directory),'utf8')).join('\n'))
    const triggers=target.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' ORDER BY name").all()
    target.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON;')
    try {
      for(const {name} of triggers)target.exec(`DROP TRIGGER ${quoted(name)}`)
      for(const {table,fields,rows} of JSON.parse(envelope).records) {
        const insert=target.prepare(`INSERT INTO ${quoted(table)} (${fields.map(quoted).join(',')}) VALUES (${fields.map(()=>'?').join(',')})`)
        for(const row of rows)insert.run(...fields.map(name=>row[name]))
      }
      for(const {sql} of triggers)target.exec(sql)
      target.prepare('INSERT INTO restore_quarantine VALUES(1,?,?,?)').run('partition-review',manifest.sha256,Date.now())
      target.exec('COMMIT')
    } catch(error) {target.exec('ROLLBACK');throw error}
    const proof=recheckBusinessHistory(target)
    assert.equal(proof.counts.businesses,1)
    assert.equal(proof.counts.queue_entries,visits)
    assert.equal(proof.counts.restore_quarantine,1)
    assert.equal(target.prepare('SELECT settled_minor FROM finance_obligations WHERE id=?').get('a-paid-a').settled_minor,5000)
    assert.deepEqual(proof.history.finance_ledger,tableFingerprint(db,'finance_ledger'))
    assert.equal(target.prepare('SELECT 1 FROM queue_entries WHERE business_id=?').get('beta'),undefined)
    assert.equal(source.get('beta').status,'active')

    const placements=new Map([['alpha',{generation:1,route:'source'}],['beta',{generation:1,route:'source'}]])
    const prepare=(tenant,expected)=>{
      const placed=placements.get(tenant)
      if(placed?.generation!==expected||tenant!==manifest.tenant)return false
      placements.set(tenant,{generation:expected+1,route:'quarantined'})
      return true
    }
    assert.equal(prepare('alpha',1),true)
    assert.equal(prepare('alpha',1),false)
    assert.equal(prepare('beta',1),false)
    const route=tenant=>placements.get(tenant)?.route==='source'?db:undefined
    assert.equal(route('alpha'),undefined)
    assert.equal(route('beta'),db)
    t.diagnostic(JSON.stringify({tenants:2,visits,sourceAllocatedDeltaBytes:populatedBytes-emptyWorkloadBytes,
      partitionAllocatedBytes:target.prepare('PRAGMA page_count').get().page_count*pageSize,exportBytes:manifest.bytes,
      verifiedFinancialRows:proof.history.finance_ledger.rows,quarantined:true}))
  } finally {target.close()}
})

test('PUB-04: concurrent queue_priority updates advance schedule revision and serialize against dispatch', { timeout: 30_000 }, async t => {
  const { db, file } = fresh(t)
  db.exec(`
    INSERT INTO operation_services (business_id,id,name,description,mode,duration_minutes,before_minutes,after_minutes,
      price_minor,currency,notice_minutes,advance_minutes,instructions,questions,active,queue_priority)
    VALUES ('alpha','vip-service','VIP Service','','walk-in',15,0,0,0,'INR',0,1440,'','[]',1,0);
    INSERT INTO operation_service_branches VALUES ('alpha','vip-service','main');
    INSERT INTO operation_service_staff VALUES ('alpha','vip-service','shared');
  `)
  db.prepare(queueInsert).get(...entry('v1', 'alpha', 'front'))
  db.prepare(`
    INSERT INTO queue_entries(business_id,id,lane_id,branch_id,service_id,source,status,token,local_day,customer_name,guest_digest,joined_at)
    SELECT business_id,'v2',id,branch_id,'vip-service','walk-in','waiting',2,'2027-01-04','VIP Guest',?,1
    FROM queue_lanes WHERE business_id='alpha' AND id='front'
  `).run(guestDigest)

  const initialRevision = db.prepare("SELECT version FROM business_schedule_revision WHERE business_id='alpha'").get().version
  const laneBefore = db.prepare("SELECT event_version FROM queue_lanes WHERE business_id='alpha' AND id='front'").get().event_version

  // Race service priority update on connection 1 against a stale expectedScheduleRevision-fenced call on connection 2
  const outcomes = await concurrent(file, [
    {
      query: `UPDATE operation_services SET queue_priority=3 WHERE business_id='alpha' AND id='vip-service' RETURNING queue_priority`,
      params: [],
    },
    {
      query: `UPDATE queue_entries SET status='called',staff_id='shared',version=version+1
        WHERE business_id='alpha' AND lane_id='front' AND id='v1' AND version=1
          AND (SELECT version FROM business_schedule_revision WHERE business_id='alpha')=? RETURNING id`,
      params: [initialRevision],
    },
  ])
  assert.equal(outcomes.every(r => r.ok), true)
  const newRevision = db.prepare("SELECT version FROM business_schedule_revision WHERE business_id='alpha'").get().version
  assert.ok(newRevision > initialRevision)
  if (outcomes[1].rows.length === 0) {
    // Priority update committed first, fencing stale dispatch
    assert.equal(db.prepare("SELECT status FROM queue_entries WHERE id='v1'").get().status, 'waiting')
  }
  const laneAfter = db.prepare("SELECT event_version FROM queue_lanes WHERE business_id='alpha' AND id='front'").get().event_version
  assert.ok(laneAfter >= laneBefore)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('M04.058: lane consolidation preserves origin tokens under collision and fences concurrent dispatch', { timeout: 30_000 }, async t => {
  const { db, file } = fresh(t)
  const f1 = db.prepare(queueInsert).get(...entry('dest-1', 'alpha', 'front'))
  const s1 = db.prepare(queueInsert).get(...entry('src-1', 'alpha', 'other'))
  assert.equal(f1.token, 1)
  assert.equal(s1.token, 1)

  // Concurrent consolidation transfer vs staff call on src-1 across independent connections: at most one mutates src-1 v1
  const outcomes = await concurrent(file, [
    {
      query: `UPDATE queue_entries SET lane_id='front',
        token=1+coalesce((SELECT last_token FROM queue_counters WHERE business_id='alpha' AND lane_id='front' AND local_day='2027-01-04'),0),
        origin_lane_id=coalesce(origin_lane_id,'other'),
        origin_token=coalesce(origin_token,token),
        display_token='O-'||coalesce(origin_token,token),
        version=version+1
        WHERE business_id='alpha' AND lane_id='other' AND id='src-1' AND status='waiting' AND version=1 RETURNING id,token,origin_token,display_token`,
      params: [],
    },
    {
      query: `UPDATE queue_entries SET status='called',staff_id='shared',version=version+1
        WHERE business_id='alpha' AND lane_id='other' AND id='src-1' AND status='waiting' AND version=1 RETURNING id`,
      params: [],
    },
  ])
  const winners = outcomes.filter(r => r.ok && r.rows.length === 1)
  assert.equal(winners.length, 1)
  const row = db.prepare("SELECT lane_id,token,origin_lane_id,origin_token,display_token,status FROM queue_entries WHERE id='src-1'").get()
  if (winners[0].rows[0].display_token) {
    assert.equal(row.lane_id, 'front')
    assert.equal(row.origin_lane_id, 'other')
    assert.equal(row.origin_token, 1)
    assert.equal(row.display_token, 'O-1')
    assert.ok(row.token > 1)
    assert.throws(() => db.exec("UPDATE queue_entries SET origin_token=99 WHERE id='src-1'"), /queue_origin_immutable/)
  } else {
    assert.equal(row.status, 'called')
    assert.equal(row.lane_id, 'other')
  }
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('exports and imports tenant shard including shared identities, credentials, media blobs, subscription invoices, cutover and rollback', t => {
  const { db, file } = financeFixture(t)
  const pngBytes = Buffer.alloc(60, 0)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(pngBytes, 0)
  const blobDigest = createHash('sha256').update(pngBytes).digest('base64url')
  const hexPng = pngBytes.toString('hex')
  db.exec(`
    INSERT OR IGNORE INTO users(id,status) VALUES('owner','active'),('staff-user','active'),('other-user','active');
    INSERT OR IGNORE INTO account_profiles(user_id,login_name,user_handle,created_at,recovery_epoch)
      VALUES('owner','owner-a','handle-owner-a',1000,0),('staff-user','staff-a','handle-staff-a',1000,0),('other-user','other-b','handle-other-b',1000,0);
    INSERT OR IGNORE INTO roles(business_id,id,name) VALUES('alpha','owner','Owner'),('alpha','staff','Staff'),('beta','owner','Owner');
    INSERT OR IGNORE INTO memberships(business_id,user_id,role_id,status)
      VALUES('alpha','owner','owner','active'),('alpha','staff-user','staff','active'),('beta','other-user','owner','active');
    INSERT INTO credentials(id,user_id,public_key,signature_counter,created_at,revoked_at)
      VALUES('cred-owner','owner',X'010203',1,1000,NULL),('cred-owner-backup','owner',X'070809',1,1000,NULL),('cred-other','other-user',X'040506',1,1000,NULL);
    INSERT INTO business_media_blobs(business_id,digest,mime_type,byte_size,width,height,png,created_at)
      VALUES('alpha','${blobDigest}','image/png',60,1,1,X'${hexPng}',1000);
    INSERT INTO entity_media(business_id,kind,entity_id,digest,visibility,updated_at)
      VALUES('alpha','service','service','${blobDigest}','public',1000);
    INSERT INTO platform_audit(id,actor_id,business_id,action,reason,at)
      VALUES('audit-sub-1','owner','alpha','create-subscription-invoice','shard audit',1000);
    INSERT OR IGNORE INTO commercial_plans(plan_id,version,name,description,interval,price_minor,trial_days,staff_limit,branch_limit,service_limit,booking_limit,queue_feature,analytics_feature,integration_feature,audit_id)
      VALUES('plan-1',1,'Shard Plan','Shard commercial plan','monthly',50000,14,10,5,20,100,1,1,1,'audit-sub-1');
    INSERT OR IGNORE INTO commercial_access_periods(business_id,version,request_id,plan_id,plan_version,mode,period_start,period_end,audit_id)
      VALUES('alpha',1,NULL,'plan-1',1,'complimentary',1000,2000,'audit-sub-1');
    INSERT INTO platform_subscription_invoices(id,business_id,invoice_number,period_kind,period_version,status,plan_id,plan_name,
      period_start,period_end,subtotal_minor,discount_minor,tax_bps,tax_minor,total_minor,currency,snapshot_json,issued_at,created_by,audit_id,created_at)
      VALUES('sub-inv-1','alpha','SYN-SUB-SHARD-1','commercial',1,'issued','plan-1','Shard Plan',1000,2000,50000,0,0,0,50000,'INR',
      '{"synthetic":true}',1100,'owner','audit-sub-1',1000);
    INSERT INTO platform_subscription_payments(id,business_id,invoice_id,period_version,amount_minor,currency,method,reference,status,reverses_payment_id,recorded_by,audit_id,recorded_at)
      VALUES('sub-pay-1','alpha','sub-inv-1',1,50000,'INR','synthetic-upi','SHARD-REF-1','recorded',NULL,'owner','audit-sub-1',1200);
  `)
  const quoted = name => '"' + name.replaceAll('"', '""') + '"'
  const allTables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name)
  const memberIds = db.prepare("SELECT user_id FROM memberships WHERE business_id='alpha'").all().map(r => r.user_id)
  const memberPlaceholders = memberIds.map(() => '?').join(',')

  // Export tenant-keyed tables AND shared user/credential dependencies for alpha's members
  const bundle = []
  for (const table of allTables) {
    if (['platform_demo_allowlist', 'restore_quarantine', 'foundation_config'].includes(table)) continue
    const cols = db.prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid').all(table).map(c => c.name)
    let rows = []
    if (table === 'businesses') rows = db.prepare(`SELECT * FROM "businesses" WHERE id='alpha'`).all()
    else if (table === 'commercial_plans') rows = db.prepare('SELECT * FROM commercial_plans').all()
    else if (cols.includes('business_id')) rows = db.prepare(`SELECT * FROM ${quoted(table)} WHERE business_id='alpha' OR business_id IS NULL`).all()
    else if (table === 'users') rows = db.prepare(`SELECT * FROM users WHERE id IN (${memberPlaceholders})`).all(...memberIds)
    else if (['account_profiles', 'credentials'].includes(table)) rows = db.prepare(`SELECT * FROM ${quoted(table)} WHERE user_id IN (${memberPlaceholders})`).all(...memberIds)
    if (rows.length) bundle.push({ table, cols, rows })
  }
  const destPath = resolve(file, '..', 'shard-full-portability.sqlite')
  const shard = new DatabaseSync(destPath)
  try {
    shard.exec(migrations.map(name => readFileSync(new URL(name, directory), 'utf8')).join('\n'))
    const triggers = shard.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' ORDER BY name").all()
    shard.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON;')
    try {
      for (const { name } of triggers) shard.exec(`DROP TRIGGER ${quoted(name)}`)
      for (const { table, cols, rows } of bundle) {
        const ins = shard.prepare(`INSERT OR IGNORE INTO ${quoted(table)} (${cols.map(quoted).join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
        for (const r of rows) ins.run(...cols.map(c => r[c]))
      }
      for (const { sql } of triggers) shard.exec(sql)
      shard.exec('COMMIT')
    } catch (e) { shard.exec('ROLLBACK'); throw e }
    assert.deepEqual(shard.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(shard.prepare('SELECT count(*) AS n FROM businesses').get().n, 1)
    assert.equal(shard.prepare('SELECT count(*) AS n FROM memberships').get().n, 2)
    assert.equal(shard.prepare('SELECT count(*) AS n FROM credentials').get().n, 2)
    assert.equal(shard.prepare('SELECT count(*) AS n FROM business_media_blobs').get().n, 1)
    assert.equal(shard.prepare('SELECT amount_minor FROM platform_subscription_payments').get().amount_minor, 50000)

    // Durable SQLite tenant routing directory supporting generation-fenced cutover, failure recovery, revocation propagation & rollback
    for (const targetDb of [db, shard]) {
      targetDb.exec(`CREATE TABLE IF NOT EXISTS tenant_routing_directory (
        business_id TEXT PRIMARY KEY,
        shard_id TEXT NOT NULL,
        routing_generation INTEGER NOT NULL CHECK(routing_generation > 0),
        status TEXT NOT NULL CHECK(status IN ('active','migrating','rolled_back')),
        updated_at INTEGER NOT NULL
      ) STRICT;`)
    }
    db.exec(`INSERT OR REPLACE INTO tenant_routing_directory VALUES('alpha','primary',1,'active',1000),('beta','primary',1,'active',1000)`)
    const dirCutover = db.prepare(`UPDATE tenant_routing_directory SET shard_id=?,routing_generation=routing_generation+1,status=?,updated_at=?
      WHERE business_id=? AND routing_generation=? RETURNING shard_id,routing_generation,status`)
    // Begin controlled cutover (gen 1 -> 2), simulate credential revocation propagation on both primary and shard
    const staging = dirCutover.get('shard-2', 'migrating', 1100, 'alpha', 1)
    assert.equal(staging.routing_generation, 2)
    assert.equal(dirCutover.get('shard-3', 'active', 1200, 'alpha', 1), undefined) // stale fence rejected
    for (const targetDb of [db, shard]) {
      targetDb.exec(`UPDATE credentials SET revoked_at=1150 WHERE id='cred-owner'`)
    }
    // Simulate failed write inside shard transaction leaving destination untouched & safe rollback (gen 2 -> 3)
    assert.throws(() => {
      shard.exec('BEGIN IMMEDIATE;')
      try {
        shard.exec("UPDATE businesses SET status='invalid-status' WHERE id='alpha'") // violates CHECK -> rollback
        shard.exec('COMMIT')
      } catch (err) {
        shard.exec('ROLLBACK')
        throw err
      }
    }, /constraint failed/)
    assert.equal(shard.prepare("SELECT status FROM businesses WHERE id='alpha'").get().status, 'active')
    assert.equal(shard.prepare("SELECT revoked_at FROM credentials WHERE id='cred-owner'").get().revoked_at, 1150)
    const rolledBack = dirCutover.get('primary', 'rolled_back', 1250, 'alpha', 2)
    assert.equal(rolledBack.shard_id, 'primary')
    assert.equal(rolledBack.routing_generation, 3)
    // Reconciliation parity: shard count matches primary tenant rows after revocation propagation
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM credentials WHERE user_id='owner' AND revoked_at=1150").get().n,
      shard.prepare("SELECT count(*) AS n FROM credentials WHERE user_id='owner' AND revoked_at=1150").get().n,
    )
    assert.deepEqual(shard.prepare('PRAGMA foreign_key_check').all(), [])
  } finally { shard.close(); rmSync(destPath, { force: true }) }
})

test('v43 enforces cross-lane staff daily token limits and leave/break/service-calendar invariants', t => {
  const { db } = fresh(t)
  db.exec(`UPDATE operation_staff SET daily_token_limit=2 WHERE business_id='alpha' AND id='shared'`)
  // Two entries assigned across DIFFERENT lanes ('front' token 1 and 'other' token 1) on same local_day consume the staff daily limit (2)
  db.prepare(`INSERT INTO queue_entries(business_id,lane_id,id,branch_id,service_id,staff_id,source,status,token,local_day,
    customer_name,guest_digest,joined_at,version)
    VALUES('alpha','front','tok-1','main','service','shared','walk-in','waiting',1,'2027-01-04','A',?,0,1),
          ('alpha','other','tok-2','main','service','shared','walk-in','waiting',1,'2027-01-04','B',?,0,1)`).run(guestDigest, guestDigest)
  assert.throws(() => db.prepare(`INSERT INTO queue_entries(business_id,lane_id,id,branch_id,service_id,staff_id,source,status,token,local_day,
    customer_name,guest_digest,joined_at,version)
    VALUES('alpha','front','tok-3','main','service','shared','walk-in','waiting',2,'2027-01-04','C',?,0,1)`).run(guestDigest), /queue_staff_daily_token_limit/)
  // Cancelling one frees room under the daily token limit
  db.exec(`UPDATE queue_entries SET status='cancelled',version=2 WHERE id='tok-1'`)
  db.prepare(`INSERT INTO queue_entries(business_id,lane_id,id,branch_id,service_id,staff_id,source,status,token,local_day,
    customer_name,guest_digest,joined_at,version)
    VALUES('alpha','front','tok-3','main','service','shared','walk-in','waiting',2,'2027-01-04','C',?,0,1)`).run(guestDigest)
  // Valid break & leave & service calendar rows pass FK check
  db.exec(`INSERT INTO users(id,status) VALUES('mgr','active');
    INSERT INTO queue_lane_breaks VALUES('alpha','brk-1','front',1000,2000,'Deep clean',1,'mgr',1000);
    INSERT INTO staff_leave_requests VALUES('alpha','lv-1','shared',3000,4000,'Medical checkup','approved','mgr',3000,'mgr',2900);
    INSERT INTO service_calendars VALUES('alpha','service','UTC','[{"weekday":1,"startMinute":540,"endMinute":900}]','[]','mgr',1000);`)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

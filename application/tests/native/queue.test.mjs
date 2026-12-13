import assert from 'node:assert/strict'
import { fork, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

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
  db.exec(`INSERT INTO crm_customers VALUES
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
    INSERT INTO sessions(token_digest,user_id,created_at,expires_at) VALUES
      ('synthetic-test-digest','synthetic-account',0,1);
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
    assert.equal(replica.prepare('SELECT recovery_epoch FROM account_profiles').get().recovery_epoch,1)
    assert.notEqual(replica.prepare("SELECT epoch FROM queue_lanes WHERE business_id='alpha' AND id='front'").get().epoch,'epoch-alpha-front')
    assert.equal(replica.prepare("SELECT status FROM queue_entries WHERE id='restore-visitor'").get().status,'waiting')
  } finally {replica.close()}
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

import assert from 'node:assert/strict'
import { fork, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

const migrations = new URL('../../migrations/', import.meta.url)
const fixture = readFileSync(new URL('../fixtures/advanced-scheduling.sql', import.meta.url), 'utf8')
const tomorrow = Math.floor(Date.now()/86400000)*86400000+86400000
const day = new Date(tomorrow).toISOString().slice(0,10)
const begin = tomorrow + 10*3600000
const start = (offset) => begin + offset*60000
const booking = 'INSERT INTO appointments(business_id,id,branch_id,service_id,staff_id,starts_at,ends_at,occupied_from,occupied_to,local_day,status,customer_name,contact,notes,answers_json,guest_digest,created_at)'
  +" VALUES(?,?,?,'service',?,?,?,?,?,?,'confirmed','Synthetic','','','[]',?,0) RETURNING id"
const values = (id, branch, staff, offset=0, business='alpha') => [business,id,branch,staff,start(offset),start(offset+30),start(offset-5),start(offset+35),day,'x'.repeat(43)]

function database(t, schema=48) {
  const parent=resolve(tmpdir()), folder=mkdtempSync(join(parent,'p16b-native-'))
  assert.equal(resolve(folder,'..'),parent)
  const file=join(folder,'sandbox.sqlite'), db=new DatabaseSync(file)
  t.after(()=>{db.close();rmSync(folder,{recursive:true,force:true})})
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=10000')
  const files=readdirSync(migrations).filter(file=>file.endsWith('.sql')).sort()
  for(const file of files.filter(file=>Number(file.slice(0,4))<=schema)) db.exec(readFileSync(new URL(file,migrations),'utf8'))
  db.exec(fixture)
  return {db,file}
}

function setup(db) {
  db.exec("INSERT INTO scheduling_branch_settings VALUES('alpha','east','round-robin',0),('alpha','west','next',1);"
    +"INSERT INTO scheduling_resources VALUES('alpha','chair','Chair','station',1),('alpha','scanner','Scanner','equipment',1),('beta','scanner','Other scanner','equipment',1);"
    +"INSERT INTO scheduling_resource_branches VALUES('alpha','chair','east'),('alpha','scanner','east'),('alpha','scanner','west');")
}
function rules(db) {
  db.exec("INSERT INTO scheduling_requirements VALUES('alpha','east','service','chair'),('alpha','east','service','scanner'),('alpha','west','service','scanner')")
}

test('v48, v49 and v50 unknown vacancy history only permits a new recorded cancellation',async t=>{
  const historicalStart=begin+120*60000
  for(const version of [48,49,50]) await t.test('upgrade from v'+version,child=>{
    const {db}=database(child,version)
    setup(db);rules(db)
    const cancel=(id)=>{
      db.prepare("UPDATE appointments SET status='cancelled',version=2 WHERE id=?").run(id)
      db.prepare("INSERT INTO appointment_events VALUES('alpha',?,2,'cancelled',NULL,?)").run(id,Date.now())
    }
    db.prepare(booking).get(...values('ambiguous','east','a',120))
    cancel('ambiguous')
    db.prepare(booking).get(...values('competing','west','c',120))
    cancel('competing')
    db.prepare(booking).get(...values('legacy-winner','east','a',120))
    db.exec(`INSERT INTO booking_waitlist VALUES('alpha','legacy-wait','east','service',printf('%043d',1),'Synthetic',0);
      INSERT INTO booking_waitlist_offers VALUES('alpha','ambiguous','legacy-wait',${historicalStart},${Date.now()+600000},NULL);
      UPDATE booking_waitlist_offers SET accepted_id='legacy-winner' WHERE cancelled_id='ambiguous';`)
    for(const name of readdirSync(migrations).filter(file=>Number(file.slice(0,4))>version).sort()) {
      db.exec(readFileSync(new URL(name,migrations),'utf8'))
    }
    assert.equal(db.prepare("SELECT count(*) AS n FROM booking_vacancy_generations WHERE appointment_id='ambiguous'").get().n,0)
    assert.equal(db.prepare("SELECT state FROM booking_waitlist_offer_receipts WHERE cancelled_id='ambiguous'").get().state,'accepted')
    assert.equal(db.prepare("SELECT accepted_id FROM booking_waitlist_offers WHERE cancelled_id='ambiguous'").get().accepted_id,'legacy-winner')
    cancel('legacy-winner')
    assert.equal(db.prepare("SELECT state FROM booking_vacancy_generations WHERE appointment_id='legacy-winner'").get().state,'available')
    db.exec("INSERT INTO appointment_job_policy VALUES('alpha','east',0,1)")
    assert.equal(db.prepare("SELECT count(*) AS n FROM booking_vacancy_generations WHERE appointment_id='ambiguous'").get().n,0)
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
  })
})
async function independent(file, operations) {
  const workers=operations.map(operation=>{
    const child=fork(new URL('./connection-worker.mjs',import.meta.url),[file],{silent:true})
    child.stdout.resume();child.stderr.resume()
    const exit=once(child,'exit')
    const read=()=>Promise.race([once(child,'message').then(([message])=>message),
      exit.then(([code])=>{throw new Error('Scheduling worker exited early: '+code)})])
    return {child,exit,read,ready:read(),operation}
  })
  try {
    await Promise.all(workers.map(worker=>worker.ready))
    return await Promise.all(workers.map(({child,read,operation})=>{const pending=read();child.send(operation);return pending}))
  } finally {
    for (const {child} of workers) if(child.connected) child.disconnect()
    await Promise.all(workers.map(worker=>worker.exit))
  }
}

test('exclusive shared resource across branches admits one writer from independent connections',async t=>{
  const {db,file}=database(t)
  setup(db);rules(db)
  const attempts=await independent(file,[{query:booking,params:values('east-race','east','a')},{query:booking,params:values('west-race','west','c')}])
  assert.equal(attempts.filter(row=>row.ok).length,1)
  assert.match(attempts.find(row=>!row.ok).message,/appointment_resource_overlap/)
  assert.equal(db.prepare("SELECT count(*) AS n FROM appointments WHERE business_id='alpha'").get().n,1)
  assert.equal(db.prepare("SELECT count(*) AS n FROM scheduling_claims WHERE resource_id='scanner'").get().n,1)
  db.prepare(booking).get(...values('tenant-independent','east','a',0,'beta'))
})

test('failed multi-resource insert and reschedule leave no partial claims and retain original slot',t=>{
  const {db}=database(t)
  setup(db);rules(db)
  db.prepare(booking).get(...values('blocker','west','c'))
  assert.throws(()=>db.prepare(booking).get(...values('loser','east','a')), /appointment_resource_overlap/)
  assert.equal(db.prepare("SELECT count(*) AS n FROM scheduling_claims WHERE resource_id='chair'").get().n,0)
  db.prepare(booking).get(...values('original','east','a',40))
  assert.throws(()=>db.prepare("UPDATE appointments SET starts_at=?,ends_at=?,occupied_from=?,occupied_to=?,version=version+1 WHERE id='original'")
    .run(start(0),start(30),start(-5),start(35)), /appointment_resource_overlap/)
  assert.equal(db.prepare("SELECT starts_at FROM appointments WHERE id='original'").get().starts_at,start(40))
  assert.equal(db.prepare("SELECT count(*) AS n FROM scheduling_claims WHERE appointment_id='original' AND occupied_from=?").get(start(35)).n,2)
})

test('group capacity is fenced across independent connections and one cancellation keeps occurrence claims',async t=>{
  const {db,file}=database(t)
  setup(db);rules(db)
  db.prepare(booking).get(...values('group','east','a'))
  db.exec("INSERT INTO scheduling_groups VALUES('alpha','group',3)")
  const attempts=await independent(file,Array.from({length:4},(_,i)=>({
    query:"INSERT INTO scheduling_seats VALUES('alpha','group',?,?,?,NULL) RETURNING id",
    params:['seat-'+i,'participant-'+i,'request-'+i],
  })))
  assert.equal(attempts.filter(row=>row.ok).length,3)
  assert.match(attempts.find(row=>!row.ok).message,/appointment_group_full/)
  const first=attempts.find(row=>row.ok).rows[0].id
  db.prepare('UPDATE scheduling_seats SET cancelled_at=10 WHERE id=?').run(first)
  assert.equal(db.prepare("SELECT count(*) AS n FROM scheduling_claims WHERE appointment_id='group'").get().n,2)
  assert.throws(()=>db.exec("UPDATE scheduling_groups SET capacity=1 WHERE appointment_id='group'"),/appointment_group_full/)
  assert.throws(()=>db.exec("UPDATE scheduling_resources SET active=0 WHERE business_id='alpha' AND id='scanner'"),/appointment_resource_in_use/)
  assert.throws(()=>db.prepare(booking).get(...values('ordinary','east','b')),/appointment_resource_overlap/)
  db.exec("UPDATE appointments SET status='cancelled',version=version+1 WHERE id='group'")
  assert.equal(db.prepare("SELECT count(*) AS n FROM scheduling_seats WHERE cancelled_at IS NULL").get().n,0)
  assert.equal(db.prepare("SELECT count(*) AS n FROM scheduling_claims WHERE appointment_id='group'").get().n,0)
})

test('populated v46 upgrade does not mutate appointments and rejects an incompatible second backfill',t=>{
  const {db}=database(t,46)
  db.prepare(booking).get(...values('before-east','east','a'))
  db.prepare(booking).get(...values('before-west','west','c'))
  db.exec(readFileSync(new URL('0047_advanced_scheduling.sql',migrations),'utf8'))
  assert.equal(db.prepare('SELECT version FROM foundation_config').get().version,47)
  assert.equal(db.prepare('SELECT count(*) AS n FROM scheduling_claims').get().n,0)
  setup(db)
  db.exec("INSERT INTO scheduling_requirements VALUES('alpha','east','service','scanner')")
  assert.throws(()=>db.exec("INSERT INTO scheduling_requirements VALUES('alpha','west','service','scanner')"),/appointment_resource_overlap/)
  assert.equal(db.prepare('SELECT count(*) AS n FROM scheduling_requirements').get().n,1)
  assert.equal(db.prepare('SELECT count(*) AS n FROM appointments').get().n,2)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})

test('populated v47 missing replacement claim is reconciled and remains reserved through a move',t=>{
  const {db}=database(t,47)
  setup(db);rules(db)
  db.prepare(booking).get(...values('moved','east','a'))
  db.exec(`INSERT INTO scheduling_resources VALUES('alpha','spare','Spare','station',1);
    INSERT INTO scheduling_resource_branches VALUES('alpha','spare','east');
    INSERT INTO scheduling_resource_replacements VALUES('alpha','moved','chair','spare');
    DELETE FROM scheduling_claims WHERE appointment_id='moved' AND resource_id='chair';
    DELETE FROM scheduling_requirements WHERE business_id='alpha' AND branch_id='east' AND resource_id='chair';`)
  const move = delta => db.prepare(`UPDATE appointments SET starts_at=starts_at+?,ends_at=ends_at+?,
    occupied_from=occupied_from+?,occupied_to=occupied_to+?,version=version+1 WHERE id='moved'`)
    .run(...Array(4).fill(delta*60000))
  move(45)
  assert.equal(db.prepare("SELECT count(*) AS n FROM scheduling_claims WHERE resource_id='spare'").get().n,0)
  db.exec(readFileSync(new URL('0048_scheduling_integrity.sql',migrations),'utf8'))
  move(45)
  assert.equal(db.prepare("SELECT occupied_from FROM scheduling_claims WHERE resource_id='spare'").get().occupied_from,start(85))
  db.exec("INSERT INTO scheduling_requirements VALUES('alpha','east','service','chair')")
  assert.throws(()=>db.exec("DELETE FROM scheduling_requirements WHERE business_id='alpha' AND branch_id='east' AND resource_id='chair'"),/appointment_resource_in_use/)
  assert.throws(()=>db.exec("UPDATE scheduling_resources SET active=0 WHERE business_id='alpha' AND id='spare'"),/appointment_resource_in_use/)
  db.exec("UPDATE appointments SET status='cancelled',version=version+1 WHERE id='moved'")
  assert.equal(db.prepare("SELECT count(*) AS n FROM scheduling_resource_replacements").get().n,0)
  assert.equal(db.prepare("SELECT count(*) AS n FROM scheduling_claims WHERE appointment_id='moved'").get().n,0)
})

test('independent move and booking serialize replacement ownership across branches',async t=>{
  const {db,file}=database(t)
  setup(db)
  db.exec(`INSERT INTO scheduling_resources VALUES('alpha','spare','Spare','station',1);
    INSERT INTO scheduling_resource_branches VALUES('alpha','spare','east'),('alpha','spare','west');
    INSERT INTO scheduling_requirements VALUES('alpha','east','service','chair'),('alpha','west','service','spare');`)
  db.prepare(booking).get(...values('moving','east','a',-45))
  db.exec(`INSERT INTO scheduling_resource_replacements VALUES('alpha','moving','chair','spare');
    DELETE FROM scheduling_claims WHERE appointment_id='moving';
    INSERT INTO scheduling_claims SELECT business_id,id,'spare',occupied_from,occupied_to FROM appointments WHERE id='moving';`)
  const move={query:`UPDATE appointments SET starts_at=?,ends_at=?,occupied_from=?,occupied_to=?,version=version+1
    WHERE id='moving' RETURNING id`,params:[start(0),start(30),start(-5),start(35)]}
  const competing={query:booking,params:values('competing','west','c')}
  const [moved,booked]=await independent(file,[move,competing])
  assert.equal(Number(moved.ok)+Number(booked.ok),1)
  assert.match((moved.ok?booked:moved).message,/appointment_resource_overlap/)
  assert.equal(db.prepare("SELECT occupied_from FROM scheduling_claims WHERE appointment_id='moving'").get().occupied_from,
    start(moved.ok?-5:-50))
  assert.equal(db.prepare("SELECT replacement_id FROM scheduling_resource_replacements WHERE appointment_id='moving'").get().replacement_id,'spare')
})

test('Populated v48 backup and quarantined v52 restore retain the scheduling claims',t=>{
  const {db,file}=database(t)
  setup(db);rules(db)
  db.prepare(booking).get(...values('preserved','east','a'))
  const folder=dirname(file)
  const snapshot=join(folder,'backup.sqlite'), restored=join(folder,'restored.sqlite'), record=join(folder,'manifest.json')
  const result=spawnSync(process.execPath,['scripts/backup-restore.mjs',file,snapshot,restored,record,'--target-schema=52'],{encoding:'utf8'})
  assert.equal(result.status,0,result.stderr)
  const manifest=JSON.parse(readFileSync(record,'utf8'))
  assert.equal(manifest.sourceVersion,48)
  assert.equal(manifest.targetVersion,52)
  assert.equal(manifest.appliedMigrations,4)
  assert.equal(manifest.quarantined,true)
  const copy=new DatabaseSync(restored)
  try {
    assert.equal(copy.prepare("SELECT count(*) AS n FROM scheduling_claims WHERE appointment_id='preserved'").get().n,2)
    assert.deepEqual(copy.prepare('PRAGMA foreign_key_check').all(),[])
  } finally { copy.close() }
})

test('appointment workflow events and both reminders commit with the revision and roll back with it',t=>{
  const {db}=database(t,49)
  const appointment='workflow'
  const future=begin+86400000
  const params=values(appointment,'east','a')
  params.splice(4,5,future,future+1800000,future-300000,future+2100000,new Date(future).toISOString().slice(0,10))
  db.prepare(booking).get(...params)
  db.exec(`INSERT INTO appointment_reminder_policy VALUES('alpha','east',1,1);
    INSERT INTO communication_preferences(business_id,kind,visit_id,appointment_id,entry_id,enabled,changed_at)
      VALUES('alpha','appointment','workflow','workflow',NULL,1,0)`)
  const event=db.prepare(`INSERT INTO appointment_events VALUES('alpha','workflow',?,'confirmed',NULL,CAST(unixepoch('subsec')*1000 AS INTEGER))`)
  db.exec('BEGIN')
  event.run(1)
  assert.equal(db.prepare('SELECT count(*) AS n FROM appointment_workflow_events').get().n,1)
  db.exec('ROLLBACK')
  assert.equal(db.prepare('SELECT count(*) AS n FROM appointment_workflow_events').get().n,0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM communication_outbox').get().n,0)
  event.run(1)
  const receipt=db.prepare('SELECT event_id,revision,event_schema_version,restore_epoch FROM appointment_workflow_events').get()
  assert.match(receipt.event_id,/^[a-f0-9]{32}$/)
  assert.equal(receipt.revision,1)
  assert.equal(receipt.event_schema_version,1)
  assert.equal(receipt.restore_epoch,'initial')
  const reminders=db.prepare(`SELECT origin,due_at,state FROM communication_outbox
    WHERE event='appointment_reminder' ORDER BY origin`).all().map(row=>[row.origin,row.due_at,row.state])
  assert.deepEqual(reminders,[
    ['appointment:1',future-3600000,'suppressed'],
    ['reminder:24:1',future-86400000,'pending'],
    ['reminder:2:1',future-7200000,'pending'],
  ])
  assert.throws(()=>event.run(1),/UNIQUE/)
})

test('independent attendance response and opposing response produce one persisted decision',async t=>{
  const {db,file}=database(t,49)
  db.prepare(booking).get(...values('attendance','east','a'))
  db.exec(`INSERT INTO appointment_attendance(business_id,appointment_id,revision,requested_at,expires_at)
    VALUES('alpha','attendance',1,0,9999999999999)`)
  const respond=`UPDATE appointment_attendance SET response=?,responded_at=1
    WHERE business_id='alpha' AND appointment_id='attendance' AND revision=1 AND response IS NULL RETURNING response`
  const outcomes=await independent(file,['confirmed','declined'].map(response=>({query:respond,params:[response]})))
  const decision=db.prepare('SELECT response FROM appointment_attendance').get().response
  assert.ok(outcomes.every(result=>result.ok),JSON.stringify(outcomes))
  assert.equal(outcomes.flatMap(result=>result.rows).filter(row=>row.response===decision).length,1,JSON.stringify(outcomes))
  assert.equal(db.prepare("SELECT status FROM appointments WHERE id='attendance'").get().status,'confirmed')
})

test('a committed replacement booking revokes the current cancellation vacancy',t=>{
  const {db}=database(t,49)
  db.exec("INSERT INTO appointment_job_policy VALUES('alpha','east',0,1)")
  db.prepare(booking).get(...values('cancelled-vacancy','east','a'))
  db.exec(`BEGIN;
    UPDATE appointments SET status='cancelled',version=2 WHERE id='cancelled-vacancy';
    INSERT INTO appointment_events VALUES('alpha','cancelled-vacancy',2,'cancelled',NULL,0);
    COMMIT`)
  assert.equal(db.prepare("SELECT state FROM booking_vacancy_generations WHERE generation=2").get().state,'available')
  db.exec('BEGIN')
  db.prepare(booking).get(...values('replacement','east','a'))
  db.exec("INSERT INTO appointment_events VALUES('alpha','replacement',1,'confirmed',NULL,1)")
  assert.equal(db.prepare("SELECT state FROM booking_vacancy_generations WHERE generation=2").get().state,'revoked')
  db.exec('ROLLBACK')
  assert.equal(db.prepare("SELECT state FROM booking_vacancy_generations WHERE generation=2").get().state,'available')
  db.exec('BEGIN')
  db.prepare(booking).get(...values('replacement','east','a'))
  db.exec("INSERT INTO appointment_events VALUES('alpha','replacement',1,'confirmed',NULL,1); COMMIT")
  assert.equal(db.prepare("SELECT state FROM booking_vacancy_generations WHERE generation=2").get().state,'revoked')
  assert.equal(db.prepare("SELECT count(*) AS n FROM appointment_workflow_events WHERE kind='cancelled'").get().n,1)
})

function cancelForWaitlist(db,id) {
  db.prepare("UPDATE appointments SET status='cancelled',version=version+1 WHERE id=?").run(id)
  db.prepare("INSERT INTO appointment_events SELECT business_id,id,version,status,NULL,0 FROM appointments WHERE id=?").run(id)
}

test('a cross-branch claim revokes permanently, with tenant isolation and transactional rollback',t=>{
  const {db}=database(t,50)
  setup(db);rules(db)
  db.exec(`INSERT INTO appointment_job_policy VALUES('alpha','east',0,1);
    INSERT INTO scheduling_branch_settings VALUES('beta','east','selected',0);
    INSERT INTO scheduling_resource_branches VALUES('beta','scanner','east');
    INSERT INTO scheduling_requirements VALUES('beta','east','service','scanner')`)
  db.prepare(booking).get(...values('vacancy','east','a'))
  cancelForWaitlist(db,'vacancy')
  const state=()=>db.prepare("SELECT state FROM booking_vacancy_generations WHERE appointment_id='vacancy'").get().state
  db.prepare(booking).get(...values('other-tenant','east','a',0,'beta'))
  assert.equal(state(),'available')
  db.exec('BEGIN')
  db.prepare(booking).get(...values('overlap','west','c'))
  assert.equal(state(),'revoked')
  db.exec('ROLLBACK')
  assert.equal(state(),'available')
  db.prepare(booking).get(...values('overlap','west','c'))
  db.exec("INSERT INTO scheduling_groups VALUES('alpha','overlap',2)")
  assert.equal(state(),'revoked')
  cancelForWaitlist(db,'overlap')
  assert.equal(state(),'revoked')
  assert.throws(()=>db.exec("UPDATE booking_vacancy_generations SET state='available' WHERE appointment_id='vacancy'"),
    /appointment_vacancy_terminal/)
})

test('v49 migration conservatively reconciles the reproduced previously consumed vacancy',t=>{
  const {db}=database(t,49)
  setup(db);rules(db)
  db.exec("INSERT INTO appointment_job_policy VALUES('alpha','east',0,1)")
  db.prepare(booking).get(...values('legacy-vacancy','east','a'))
  cancelForWaitlist(db,'legacy-vacancy')
  db.prepare(booking).get(...values('legacy-consumer','west','c'))
  cancelForWaitlist(db,'legacy-consumer')
  const state=()=>db.prepare("SELECT state FROM booking_vacancy_generations WHERE appointment_id='legacy-vacancy'").get().state
  assert.equal(state(),'available')
  db.exec(readFileSync(new URL('0050_workflow_vacancy_fences.sql',migrations),'utf8'))
  assert.equal(state(),'revoked')
  assert.equal(db.prepare("SELECT count(*) AS n FROM appointment_workflow_events WHERE kind='cancelled'").get().n,2)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export async function loadProofApp(scratch) {
  const {build}=createRequire(import.meta.resolve('wrangler'))('esbuild')
  const outfile=join(scratch,'scheduler.mjs')
  await build({bundle:true,platform:'node',format:'esm',outfile,stdin:{resolveDir:process.cwd(),contents:`
    export {Store} from './src/persistence/d1/store'
    export {testSQLiteBinding} from './tests/fixtures/native-sqlite-d1'
    export {claimLocalJob,finishLocalJob,runLocalScheduler,runLocalSchedulerTick,replayRecurringJob,reconcileLegacyRecurringJob}
      from './src/business/local-system-jobs'
    export {sessionIssue} from './src/identity/authority'
    export {digest} from './src/identity/protocol'
    export {setDisplay} from './src/business/waiting-display'
  `}})
  return import(pathToFileURL(outfile).href)
}

export async function proveRecurringIsolation(app,db,apply,report=()=>undefined) {
  const migrations=readdirSync('migrations').filter(name=>/^\d{4}_.+\.sql$/.test(name)).sort()
  for(const file of migrations.slice(0,52)) await apply(readFileSync(join('migrations',file),'utf8'))
  await apply(readFileSync('tests/fixtures/advanced-scheduling.sql','utf8'))
  await apply(`
    INSERT INTO local_system_job_grants(business_id,branch_id,capability,enabled) VALUES
      ('alpha','west','appointment-no-show',1),('alpha','hidden','notification-dispatch',1);
    UPDATE local_system_job_grants SET lease='synthetic-legacy',lease_until=4102444800000,generation=1
      WHERE business_id='alpha';
    UPDATE local_system_job_cycles SET state='dead_letter',attempts=5,finished_at=1 WHERE branch_id='hidden';
    INSERT INTO local_system_job_replays VALUES('alpha','hidden','notification-dispatch',1,'scheduler-owner',1,NULL);
  `)
  for(const file of migrations.slice(52)) await apply(readFileSync(join('migrations',file),'utf8'))
  const store=()=>new app.Store(db)
  const read=(sql,...values)=>db.prepare(sql).bind(...values).first()
  const write=(sql,...values)=>db.batch([db.prepare(sql).bind(...values)])
  const old=await read('SELECT count(*) AS n FROM local_system_legacy_resolution')
  assert.equal(old.n,2)
  assert.equal((await read('SELECT count(*) AS n FROM local_system_cycle_work')).n,0)
  assert.equal((await read("SELECT state FROM local_system_job_cycles WHERE branch_id='west'")).state,'cancelled')
  assert.equal((await read("SELECT state FROM local_system_job_cycles WHERE branch_id='hidden'")).state,'dead_letter')
  assert.equal((await read("SELECT consumed_at AS at FROM local_system_job_replays WHERE branch_id='hidden'")).at,null)

  await apply(`INSERT INTO appointment_job_policy VALUES('alpha','east',1,1);
    INSERT INTO local_system_job_grants(business_id,branch_id,capability,enabled) VALUES
      ('alpha','east','appointment-no-show',1),('alpha','east','notification-dispatch',1),
      ('alpha','east','notification-fanout',1);`)
  const sessionFor=async userId=>{
    const issued=await app.sessionIssue(userId)
    const statement=issued.statement()
    await write(statement.text,...statement.values)
    return {userId,digest:await app.digest(issued.token),authAt:Date.now()}
  }
  const owner=await sessionFor('scheduler-owner'),reception=await sessionFor('booking-operator')
  const review={capability:'appointment-no-show',cycle:1,reason:'Reviewed historical cycle without a work identity'}
  await assert.rejects(app.reconcileLegacyRecurringJob(store(),'alpha','west',reception,review),{status:409})
  await app.reconcileLegacyRecurringJob(store(),'alpha','west',owner,review)
  await assert.rejects(app.reconcileLegacyRecurringJob(store(),'alpha','west',owner,review),{status:409})
  assert.equal((await read("SELECT reviewer_id FROM local_system_legacy_resolution WHERE branch_id='west'")).reviewer_id,owner.userId)
  assert.equal((await read('SELECT count(*) AS n FROM local_system_cycle_work')).n,0)
  const booking=async(id,start)=>write(`INSERT INTO appointments VALUES('alpha',?,'east','service','a',?,?,?,?,?,
    'confirmed','Synthetic recurring visit','','','[]',printf('%043d',0),0,1)`,id,start,start+1800000,start-300000,
    start+2100000,new Date(start).toISOString().slice(0,10))
  const grant=cap=>write("UPDATE local_system_job_grants SET next_at=0 WHERE business_id='alpha' AND branch_id='east' AND capability=?",cap)
  const claim=async cap=>{
    await grant(cap)
    return app.claimLocalJob(store(),cap)
  }
  const due=cycle=>write("UPDATE local_system_cycle_work SET next_at=0 WHERE business_id='alpha' AND branch_id='east' AND cycle=?",cycle)
  const row=(cap,cycle)=>read(`SELECT c.state,c.attempts,c.operation,c.previous_cycle,w.work,w.next_at
    FROM local_system_job_cycles c JOIN local_system_cycle_work w USING(business_id,branch_id,capability,cycle)
    WHERE c.business_id='alpha' AND c.branch_id='east' AND c.capability=? AND c.cycle=?`,cap,cycle)
  const exhaust=async(cap,first)=>{
    for(let attempt=2;attempt<=5;attempt++) {
      await due(first.generation)
      const active=await claim(cap)
      assert.equal(active.work,first.work)
      assert.equal(active.operation,first.operation)
      assert.equal(await app.finishLocalJob(store(),first),false)
      await assert.rejects(app.finishLocalJob(store(),active),/synthetic-localized-failure/)
      assert.equal(await app.finishLocalJob(store(),active,'retry'),true)
    }
    const dead=await row(cap,first.generation)
    assert.equal(dead.attempts,5)
    assert.equal(dead.state,'dead_letter')
  }
  const replay=(capability,cycle,session=owner)=>app.replayRecurringJob(store(),'alpha','east',session,{capability,cycle})
  const oldTime=Date.now()-48*3600000
  await booking('poison-no-show',oldTime)
  await apply(`CREATE TRIGGER fixture_fail_no_show BEFORE UPDATE OF status ON appointments
    WHEN OLD.id='poison-no-show' AND NEW.status='no-show' BEGIN SELECT RAISE(ABORT,'synthetic-localized-failure'); END;`)
  const poison=await claim('appointment-no-show')
  assert.deepEqual(JSON.parse(poison.work).map(JSON.parse),[['poison-no-show',1]])
  await assert.rejects(app.finishLocalJob(store(),poison),/synthetic-localized-failure/)
  assert.equal(await app.finishLocalJob(store(),poison,'retry'),true)
  assert.ok((await row(poison.capability,poison.generation)).next_at>Date.now())
  await booking('healthy-during-retry',oldTime+3600000)
  const healthy=await claim(poison.capability)
  assert.notEqual(healthy.work,poison.work)
  assert.equal(await app.finishLocalJob(store(),healthy),true)
  assert.equal((await read("SELECT status FROM appointments WHERE id='healthy-during-retry'")).status,'no-show')
  await exhaust(poison.capability,poison)
  await booking('healthy-after-dead',oldTime+7200000)
  const later=await claim(poison.capability)
  assert.equal(await app.finishLocalJob(store(),later),true)
  assert.equal((await read("SELECT status FROM appointments WHERE id='healthy-after-dead'")).status,'no-show')
  for(let index=0;index<3;index++) assert.equal(await claim(poison.capability),undefined)
  await assert.rejects(replay(poison.capability,poison.generation,reception),{status:409})
  await apply('DROP TRIGGER fixture_fail_no_show;')
  const race=await Promise.allSettled([replay(poison.capability,poison.generation),replay(poison.capability,poison.generation)])
  assert.equal(race.filter(result=>result.status==='fulfilled').length,1)
  const recovered=await claim(poison.capability)
  assert.equal(recovered.work,poison.work)
  assert.equal(await app.finishLocalJob(store(),recovered),true)
  assert.equal((await row(recovered.capability,recovered.generation)).previous_cycle,poison.generation)
  report({case:'localized no-show isolation',attempts:5,independentDuringRetry:true,independentAfterExhaustion:true,acceptedReplays:1})

  const future=Date.now()+48*3600000
  await booking('reminder-poison',future)
  await apply(`INSERT INTO communication_preferences VALUES('alpha','appointment','reminder-poison','reminder-poison',NULL,1,0);
    INSERT INTO appointment_reminder_policy VALUES('alpha','east',1,1);
    CREATE TRIGGER fixture_fail_reminder BEFORE INSERT ON communication_outbox
    WHEN NEW.visit_id='reminder-poison' AND NEW.origin LIKE 'reminder:24:%'
    BEGIN SELECT RAISE(ABORT,'synthetic-localized-failure'); END;`)
  const reminder=await claim('notification-dispatch')
  assert.equal(reminder.operation,'reminder-reconciliation')
  await assert.rejects(app.finishLocalJob(store(),reminder),/synthetic-localized-failure/)
  assert.equal(await app.finishLocalJob(store(),reminder,'retry'),true)
  await booking('reminder-healthy',future+3600000)
  await apply("INSERT INTO communication_preferences VALUES('alpha','appointment','reminder-healthy','reminder-healthy',NULL,1,0);")
  const healthyReminder=await claim(reminder.capability)
  assert.equal(healthyReminder.operation,reminder.operation)
  assert.equal(await app.finishLocalJob(store(),healthyReminder),true)
  assert.equal((await read("SELECT count(*) AS n FROM communication_outbox WHERE visit_id='reminder-healthy'")).n,2)
  await exhaust(reminder.capability,reminder)
  await apply('DROP TRIGGER fixture_fail_reminder;')
  await replay(reminder.capability,reminder.generation)
  const reminderReplay=await claim(reminder.capability)
  assert.equal(reminderReplay.operation,reminder.operation)
  assert.equal(reminderReplay.work,reminder.work)
  assert.equal(await app.finishLocalJob(store(),reminderReplay),true)
  assert.equal((await row(reminder.capability,reminderReplay.generation)).previous_cycle,reminder.generation)

  const dueNotice=async(id,offset)=>{
    await booking(id,future+offset)
    await write("INSERT INTO communication_preferences VALUES('alpha','appointment',?,?,NULL,1,0)",id,id)
    await write(`INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,due_at,created_at)
      VALUES('alpha','appointment',?,'test:dispatch','booking_confirmed',1,1)`,id)
  }
  await dueNotice('dispatch-poison',7200000)
  await apply(`CREATE TRIGGER fixture_fail_dispatch BEFORE UPDATE OF state ON communication_outbox
    WHEN OLD.visit_id='dispatch-poison' AND NEW.state='recorded'
    BEGIN SELECT RAISE(ABORT,'synthetic-localized-failure'); END;`)
  const dispatch=await claim(reminder.capability)
  assert.equal(dispatch.operation,'notification-dispatch')
  await assert.rejects(app.finishLocalJob(store(),dispatch),/synthetic-localized-failure/)
  assert.equal(await app.finishLocalJob(store(),dispatch,'retry'),true)
  await exhaust(dispatch.capability,dispatch)
  await apply('DROP TRIGGER fixture_fail_dispatch;')
  await replay(dispatch.capability,dispatch.generation)
  const dispatchReplay=await claim(dispatch.capability)
  assert.equal(dispatchReplay.operation,dispatch.operation)
  assert.equal(dispatchReplay.work,dispatch.work)
  assert.equal(await app.finishLocalJob(store(),dispatchReplay),true)
  assert.equal((await row(dispatch.capability,dispatchReplay.generation)).previous_cycle,dispatch.generation)
  report({case:'original operation replay',operations:[reminderReplay.operation,dispatchReplay.operation],identitiesPreserved:true})

  await dueNotice('obsolete-dispatch',10800000)
  const obsolete=await claim(dispatch.capability)
  for(let index=1;index<=5;index++){
    if(index>1) await due(obsolete.generation)
    const current=index===1?obsolete:await claim(dispatch.capability)
    assert.equal(await app.finishLocalJob(store(),current,'retry'),true)
  }
  await apply("UPDATE communication_outbox SET state='suppressed' WHERE visit_id='obsolete-dispatch';")
  await dueNotice('unrelated-dispatch',14400000)
  await assert.rejects(replay(dispatch.capability,obsolete.generation),{status:409})
  const stale=await claim(dispatch.capability)
  await apply("UPDATE local_system_job_grants SET enabled=0 WHERE business_id='alpha' AND branch_id='east' AND capability='notification-dispatch';")
  assert.equal(await app.finishLocalJob(store(),stale),false)
  report({case:'obsolete replay and grant revocation',unrelatedWorkDidNotAuthorizeReplay:true,revokedWorkerRejected:true})

  const date=new Date().toISOString().slice(0,10)
  await apply(`INSERT INTO queue_lanes(business_id,id,branch_id,name,status,mode,epoch)
    VALUES('alpha','fanout','east','Synthetic fanout lane','open','fcfs','initial');`)
  for(let index=1;index<=75;index++) {
    const id='fanout-'+String(index).padStart(3,'0')
    await db.batch([
      db.prepare(`INSERT INTO queue_entries(business_id,id,lane_id,branch_id,service_id,source,status,token,local_day,customer_name,guest_digest,joined_at)
        VALUES('alpha',?,'fanout','east','service','walk-in','waiting',?,?,'Synthetic',printf('%043d',0),1)`).bind(id,index,date),
      db.prepare("INSERT INTO communication_preferences VALUES('alpha','walk-in',?,NULL,?,1,1)").bind(id,id),
    ])
  }
  const delay={laneId:'fanout',version:1,enabled:true,announcement:'',instructions:'',delayMinutes:10}
  await app.setDisplay(store(),'alpha',owner,delay)
  await assert.rejects(app.setDisplay(store(),'alpha',owner,delay),{status:409})
  await apply(`CREATE TRIGGER fixture_fail_fanout BEFORE INSERT ON communication_outbox
    WHEN NEW.visit_id='fanout-001' AND NEW.event='queue_delayed'
    BEGIN SELECT RAISE(ABORT,'synthetic-localized-failure'); END;`)
  const countNotices=async()=>Number((await read("SELECT count(*) AS n FROM communication_outbox WHERE event='queue_delayed'")).n)
  const fanout=await claim('notification-fanout')
  assert.equal(JSON.parse(fanout.work).length,32)
  await assert.rejects(app.finishLocalJob(store(),fanout),/synthetic-localized-failure/)
  assert.equal(await app.finishLocalJob(store(),fanout,'retry'),true)
  for(const total of [32,43]){
    const page=await claim(fanout.capability)
    assert.notEqual(page.work,fanout.work)
    assert.equal(await app.finishLocalJob(store(),page),true)
    assert.equal(await countNotices(),total)
  }
  assert.equal((await read("SELECT completed FROM communication_fanout WHERE lane_id='fanout'")).completed,0)
  await apply('DROP TRIGGER fixture_fail_fanout;')
  await due(fanout.generation)
  const partial=await claim(fanout.capability)
  assert.equal(partial.work,fanout.work)
  await write("UPDATE local_system_job_grants SET lease_until=0 WHERE capability='notification-fanout'")
  const partialRecovery=await claim(fanout.capability)
  assert.equal(await app.finishLocalJob(store(),partial),false)
  assert.equal(await app.finishLocalJob(store(),partialRecovery),true)
  assert.equal(await countNotices(),75)
  assert.equal((await read("SELECT completed FROM communication_fanout WHERE lane_id='fanout'")).completed,1)
  assert.equal(await claim(fanout.capability),undefined)
  report({case:'delay fanout after localized failure and expired lease',healthyBeforeRecovery:43,expectedRecipients:75,notices:75,duplicates:0})
  await apply("UPDATE communication_preferences SET enabled=0 WHERE business_id='alpha' AND kind='walk-in' AND visit_id='fanout-075';")

  await apply(`INSERT INTO appointment_job_policy VALUES('beta','east',1,0);
    INSERT INTO local_system_job_grants(business_id,branch_id,capability,enabled) VALUES
      ('beta','east','appointment-no-show',1),('beta','east','notification-dispatch',1);
    UPDATE local_system_job_grants SET enabled=1 WHERE business_id='alpha' AND branch_id='east' AND capability='notification-dispatch';`)
  for(let index=0;index<13;index++){
    const starts=oldTime-3600000*(index+1)
    await booking('mixed-alpha-'+index,starts)
    await write(`INSERT INTO appointments VALUES('beta',?,'east','service','a',?,?,?,?,?,'confirmed','Synthetic mixed visit',
      '','','[]',printf('%043d',0),0,1)`,'mixed-beta-'+index,starts,starts+1800000,starts-300000,starts+2100000,
    new Date(starts).toISOString().slice(0,10))
  }
  for(let index=0;index<8;index++){
    const id='mixed-event-'+index, starts=future+(24+index)*3600000
    await write(`INSERT INTO appointments VALUES('beta',?,'east','service','a',?,?,?,?,?,'confirmed','Synthetic event',
      '','','[]',printf('%043d',0),0,1)`,id,starts,starts+1800000,starts-300000,starts+2100000,
    new Date(starts).toISOString().slice(0,10))
    await apply(`INSERT INTO communication_preferences VALUES('beta','appointment','${id}','${id}',NULL,1,0);
      INSERT INTO appointment_events VALUES('beta','${id}',1,'confirmed',NULL,CAST(unixepoch('subsec')*1000 AS INTEGER));`)
  }
  await dueNotice('mixed-notice',21600000)
  const samples=[]
  for(let index=0;index<10;index++){
    await apply('UPDATE local_system_job_grants SET next_at=0;')
    const measured=store(), started=performance.now()
    const tick=await app.runLocalSchedulerTick(measured)
    assert.ok(tick.claimed<=5 && measured.usage.statements<=48 && measured.usage.bindingCalls<=32)
    samples.push({...tick,...measured.usage,elapsedMs:Math.round(performance.now()-started)})
  }
  assert.equal((await read("SELECT count(*) AS n FROM appointments WHERE id LIKE 'mixed-%' AND status='no-show'")).n,26)
  assert.ok(samples.some(sample=>sample.claimed===5))
  assert.equal((await read("SELECT count(*) AS n FROM appointment_automation_jobs WHERE business_id='beta' AND state='succeeded'")).n,8)
  const deliveries=await read(`SELECT count(CASE WHEN state='recorded' THEN 1 END) AS recorded,
    count(CASE WHEN state='suppressed' THEN 1 END) AS suppressed,max(attempts) AS attempts
    FROM communication_outbox WHERE event='queue_delayed'`)
  assert.deepEqual({...deliveries},{recorded:74,suppressed:1,attempts:1})
  report({case:'consent withdrawn after native delay fanout',...deliveries})
  const budgetTest=store()
  const limited=budgetTest.bounded({statements:1,bindingCalls:1})
  await limited.first({text:'SELECT 1',values:[]})
  await assert.rejects(limited.batch([{text:'SELECT 1',values:[]}]),/budget exhausted/)
  assert.equal(budgetTest.usage.bindingCalls,1)
  const size=await db.batch([db.prepare('SELECT 1').bind()])
  report({case:'mixed scheduler load',tenants:2,schedulerRequests:samples.length,httpRequests:0,
    databaseBytes:size[0]?.meta.size_after??null,samples})
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results,[])
}

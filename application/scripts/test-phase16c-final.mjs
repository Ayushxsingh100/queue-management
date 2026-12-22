import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { Log, LogLevel, Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'

const { build } = createRequire(import.meta.resolve('wrangler'))('esbuild')
const scratch=await mkdtemp(join(tmpdir(),'samayvo-final-proof-'))
const outfile=join(scratch,'workflow.mjs')
const runtime=new Miniflare(convertV4MiniflareOptions({
  name:'samayvo-final-proof', modules:true, compatibilityDate:'2026-12-10',log:new Log(LogLevel.WARN),
  script:'export default {fetch(){return new Response("synthetic")}}',d1Databases:{DB:'final-proof'},
  resourcePersistencePath:join(scratch,'storage'),
}))
try {
  await build({bundle:true,platform:'node',format:'esm',outfile,stdin:{resolveDir:process.cwd(),contents:`
    export { Store } from './src/persistence/d1/store'
    export { changeBooking, guestScope } from './src/business/booking'
    export { enrolWaitlist, offerCancelledSlot, privateOffers, reconcileCancelledSlot, withdrawWaitlist, acceptOffer } from './src/business/waitlist'
    export { communicationsDesk } from './src/business/communications'
    export { claimLocalJob, finishLocalJob, replayRecurringJob, runLocalScheduler, runLocalSchedulerTick } from './src/business/local-system-jobs'
    export { sessionIssue } from './src/identity/authority'
    export { digest,randomSecret } from './src/identity/protocol'
  `}})
  const app=await import(pathToFileURL(outfile).href)
  const db=await runtime.getD1Database('DB')
  const store=()=>new app.Store(db)
  const run=sql=>db.batch(unstable_splitSqlQuery(sql).map(statement=>db.prepare(statement)))
  const migrations=readdirSync('migrations').filter(file=>/^\d{4}_.+\.sql$/.test(file)).sort()
  const migrate=async files=>{
    for(const file of files) {
      try { await run(readFileSync(join('migrations',file),'utf8')) }
      catch (error) { throw new Error('Workerd migration '+file+' failed',{cause:error}) }
    }
  }
  await migrate(migrations.slice(0,48))
  await run(readFileSync('tests/fixtures/advanced-scheduling.sql','utf8'))
  await run(`INSERT INTO scheduling_branch_settings VALUES('alpha','east','selected',0),('alpha','west','selected',0);
    INSERT INTO scheduling_resources VALUES('alpha','scanner','Synthetic scanner','equipment',1);
    INSERT INTO scheduling_resource_branches VALUES('alpha','scanner','east'),('alpha','scanner','west');
    INSERT INTO scheduling_requirements VALUES('alpha','east','service','scanner'),('alpha','west','service','scanner');`)
  const guest=app.randomSecret(),proof=await app.digest(guest)
  const start=Math.ceil(Date.now()/86400000)*86400000+172800000+10*3600000
  const at=offset=>start+offset*3600000
  const seed=(id,branch,provider,time,business='alpha')=>db.prepare(`INSERT INTO appointments VALUES(?,?,?,'service',?,?,?,?,?,?,
    'confirmed','Synthetic','','','[]',?,0,1)`).bind(business,id,branch,provider,time,time+1800000,time-300000,
    time+2100000,new Date(time).toISOString().slice(0,10),proof).run()
  const cancel=async id=>app.changeBooking(store(),await app.guestScope(id,guest),'cancel')
  const historicalCancel=id=>db.batch([
    db.prepare("UPDATE appointments SET status='cancelled',version=2 WHERE business_id='alpha' AND id=?").bind(id),
    db.prepare(`INSERT INTO appointment_events SELECT business_id,id,version,status,NULL,CAST(unixepoch('subsec')*1000 AS INTEGER)
      FROM appointments WHERE business_id='alpha' AND id=?`).bind(id),
  ])
  for(const version of [48,49,50]) {
    const offset=version-48
    await seed('historical-'+version,'east','a',at(offset))
    await historicalCancel('historical-'+version)
    await seed('competing-'+version,'west','c',at(offset))
    await historicalCancel('competing-'+version)
    await migrate([migrations[version]])
  }
  await migrate(migrations.slice(51))
  assert.equal(await db.prepare("SELECT version FROM foundation_config WHERE key='schema_version'").first('version'),52)
  await run(`INSERT INTO appointment_job_policy VALUES('alpha','east',0,1);
    INSERT INTO local_system_job_grants(business_id,branch_id,capability,enabled) VALUES
      ('alpha','east','waitlist-match',1),('alpha','east','waitlist-expire',1);`)
  async function authenticate(userId) {
    const issued=await app.sessionIssue(userId)
    const statement=issued.statement()
    await db.prepare(statement.text).bind(...statement.values).run()
    return {userId,digest:await app.digest(issued.token),authAt:Date.now()}
  }
  const owner=await authenticate('scheduler-owner')
  const receptionist=await authenticate('booking-operator')
  const joinAt=async time=>{
    const key=app.randomSecret()
    const enrolled=await app.enrolWaitlist(store(),'alpha',{branchId:'east',serviceId:'service',staffId:'a',
      preferredFrom:time,preferredUntil:time+1,guestKey:key,customerName:'Synthetic',consent:true},crypto.randomUUID())
    return {id:enrolled.id,key}
  }
  const first=await joinAt(at(0))
  const second=await joinAt(at(0))
  const third=await joinAt(at(0))
  assert.equal((await app.runLocalScheduler(store(),'waitlist-match')).claimed,false)
  for(const version of [48,49,50]) {
    await assert.rejects(app.offerCancelledSlot(store(),'alpha',owner,
      {cancelledId:'historical-'+version,waitlistId:first.id}),{status:409})
  }
  const request={cancelledId:'historical-48',reason:'Verified service availability'}
  await assert.rejects(app.reconcileCancelledSlot(store(),'alpha',receptionist,request),{status:404})
  await seed('resource-still-busy','west','c',at(0))
  await assert.rejects(app.reconcileCancelledSlot(store(),'alpha',owner,request),{status:404})
  await cancel('resource-still-busy')
  assert.equal((await app.reconcileCancelledSlot(store(),'alpha',owner,request)).generation,2)
  await assert.rejects(app.reconcileCancelledSlot(store(),'alpha',owner,request),{status:404})
  const match=await app.claimLocalJob(store(),'waitlist-match')
  assert.ok(match)
  assert.equal(await app.finishLocalJob(store(),match),true)
  const recipientFeed=recipient=>app.privateOffers(store(),recipient.id,recipient.key)
  assert.deepEqual((await recipientFeed(first)).history.map(entry=>entry.event).sort(),['available','created'])
  assert.equal((await recipientFeed(second)).offers.length,0)
  await assert.rejects(app.privateOffers(store(),first.id,second.key),{status:404})
  await run("UPDATE booking_waitlist_offers SET expires_at=0 WHERE cancelled_id='historical-48'")
  assert.equal((await recipientFeed(first)).offers.length,0)
  assert.equal((await app.runLocalScheduler(store(),'waitlist-expire')).completed,true)
  assert.ok((await recipientFeed(first)).history.some(entry=>entry.event==='expired'))
  await app.offerCancelledSlot(store(),'alpha',owner,{cancelledId:'historical-48',waitlistId:second.id})
  assert.ok((await recipientFeed(second)).history.some(entry=>entry.event==='forwarded'))
  await app.withdrawWaitlist(store(),second.id,second.key)
  assert.equal((await recipientFeed(second)).offers.length,0)
  assert.ok((await recipientFeed(second)).history.some(entry=>entry.event==='withdrawn'))
  await app.offerCancelledSlot(store(),'alpha',owner,{cancelledId:'historical-48',waitlistId:third.id})
  const [offer]=(await recipientFeed(third)).offers
  const key=crypto.randomUUID()
  const data={offerId:offer.id,attempt:offer.attempt,expiresAt:offer.expiresAt,answers:[]}
  const booking=await app.acceptOffer(store(),third.id,third.key,data,key)
  assert.equal((await app.acceptOffer(store(),third.id,third.key,data,key)).id,booking.id)
  assert.ok((await recipientFeed(third)).history.some(entry=>entry.event==='accepted'))
  await seed('fresh-revoked','east','a',at(4))
  await cancel('fresh-revoked')
  const fourth=await joinAt(at(4))
  await app.offerCancelledSlot(store(),'alpha',owner,{cancelledId:'fresh-revoked',waitlistId:fourth.id})
  assert.equal((await app.communicationsDesk(store(),'alpha',owner)).waitlistHistory.filter(entry=>entry.active).length,1)
  await seed('conflicting-resource','west','c',at(4))
  await cancel('conflicting-resource')
  assert.equal((await recipientFeed(fourth)).offers.length,0)
  assert.ok((await recipientFeed(fourth)).history.some(entry=>entry.event==='revoked'))
  const desk=await app.communicationsDesk(store(),'alpha',owner)
  assert.equal(desk.waitlistHistory.filter(entry=>entry.active).length,0)
  assert.ok(desk.waitlistHistory.some(entry=>entry.event==='accepted' && entry.closedAt!==null))
  await assert.rejects(app.communicationsDesk(store(),'beta',owner),{status:404})
  await assert.rejects(app.communicationsDesk(store(),'alpha',receptionist),{status:404})
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results,[])
  console.log(JSON.stringify({schema:52,staged:[48,49,50,51,52],waitlistLifecycle:'passed',foreignKeys:'clean'}))

  const then=Date.now()-86400000
  for(let index=0;index<24;index++) await seed('old-'+index,'east','a',then-index*3600000)
  await seed('old-west','west','c',then+3600000)
  await seed('old-beta','east','a',then,'beta')
  await run(`UPDATE appointment_job_policy SET mark_no_show=1 WHERE business_id='alpha' AND branch_id='east';
    INSERT INTO appointment_job_policy VALUES('alpha','west',1,0),('beta','east',1,0);
    INSERT INTO local_system_job_grants(business_id,branch_id,capability,enabled) VALUES
      ('alpha','east','appointment-no-show',1),('alpha','west','appointment-no-show',1),
      ('beta','east','appointment-no-show',1),('alpha','west','notification-dispatch',1),
      ('beta','east','notification-dispatch',1);
    INSERT INTO appointment_reminder_policy VALUES('alpha','west',1,1);`)
  for(let offset=7;offset<15;offset++) {
    const business=offset%2===0?'alpha':'beta'
    const appointment='event-'+offset
    await seed(appointment,business==='alpha'?'west':'east',business==='alpha'?'c':'a',at(offset),business)
    await db.batch([
      db.prepare("INSERT INTO communication_preferences VALUES(?,'appointment',?,?,NULL,1,0)").bind(business,appointment,appointment),
      db.prepare("INSERT INTO appointment_events VALUES(?,?,1,'confirmed',NULL,?)").bind(business,appointment,Date.now()),
    ])
  }
  const measure=[]
  for(let tick=0;tick<6;tick++) {
    const measured=store()
    const before=performance.now()
    const result=await app.runLocalSchedulerTick(measured)
    assert.ok(result.claimed<=5 && measured.usage.statements<=48 && measured.usage.bindingCalls<=32)
    measure.push({...result,...measured.usage,durationMs:Math.round(performance.now()-before)})
  }
  const tenants=(await db.prepare("SELECT DISTINCT business_id FROM local_system_job_runs WHERE capability='appointment-no-show' ORDER BY business_id").all()).results
  assert.deepEqual(tenants.map(row=>row.business_id),['alpha','beta'])
  assert.equal(await db.prepare("SELECT status FROM appointments WHERE id='old-west'").first('status'),'no-show')
  assert.equal(await db.prepare("SELECT done FROM appointment_reminder_reconciliation WHERE business_id='alpha' AND branch_id='west'").first('done'),1)
  assert.ok(await db.prepare("SELECT count(*) AS n FROM appointment_automation_receipts").first('n')>=8)
  const paths=await readdir(join(scratch,'storage'),{recursive:true})
  const databaseFiles=paths.filter(path=>/\.sqlite(?:-wal|-shm)?$/.test(path))
  const sizes=await Promise.all(databaseFiles.map(async path=>({kind:path.split('.sqlite').at(-1)||'database',
    bytes:(await stat(join(scratch,'storage',path))).size})))
  console.log(JSON.stringify({mixedWorkload:measure,tenants:tenants.map(row=>row.business_id),branches:3,
    scheduledRequests:6,httpRequests:0,storage:sizes}))
  const grant="business_id='alpha' AND branch_id='east' AND capability='appointment-no-show'"
  const claim=async()=>{
    await run('UPDATE local_system_job_grants SET next_at=0 WHERE '+grant)
    return app.claimLocalJob(store(),'appointment-no-show')
  }
  const stale=await claim()
  assert.ok(stale)
  await run('UPDATE local_system_job_grants SET lease_until=0 WHERE '+grant)
  for(let attempt=2;attempt<=5;attempt++) {
    const current=await claim()
    assert.ok(current)
    assert.equal(await app.finishLocalJob(store(),stale),false)
    assert.equal(await app.finishLocalJob(store(),current,'retry'),true)
  }
  assert.equal(await claim(),undefined)
  const dead=await db.prepare("SELECT cycle,attempts,state FROM local_system_job_cycles WHERE "+grant+" AND state='dead_letter'").first()
  assert.equal(dead.attempts,5)
  assert.equal(await db.prepare("SELECT count(*) FROM local_system_job_attempts WHERE "+grant+" AND cycle=? AND outcome='lease_expired'")
    .bind(dead.cycle).first('count(*)'),1)
  const retry={capability:'appointment-no-show',cycle:dead.cycle}
  await assert.rejects(app.replayRecurringJob(store(),'alpha','east',receptionist,retry),{status:409})
  await app.replayRecurringJob(store(),'alpha','east',owner,retry)
  await assert.rejects(app.replayRecurringJob(store(),'alpha','east',owner,retry),{status:409})
  const replay=await claim()
  assert.ok(replay)
  assert.equal(await app.finishLocalJob(store(),replay),true)
  assert.equal(await app.finishLocalJob(store(),replay),false)
  assert.equal(await db.prepare("SELECT previous_cycle FROM local_system_job_cycles WHERE "+grant+" AND cycle=?")
    .bind(replay.generation).first('previous_cycle'),dead.cycle)
  await seed('suspension-pending','west','c',then+7200000)
  await run("UPDATE local_system_job_grants SET next_at=0 WHERE business_id='alpha' AND branch_id='west' AND capability='appointment-no-show'")
  const suspend=await app.claimLocalJob(store(),'appointment-no-show',false)
  assert.ok(suspend)
  await run("UPDATE businesses SET status='suspended' WHERE id='alpha'")
  assert.equal(await app.finishLocalJob(store(),suspend),false)
  await run(`UPDATE businesses SET status='active' WHERE id='alpha';
    INSERT INTO restore_quarantine VALUES(1,'synthetic-final-proof',printf('%064d',0),${Date.now()});`)
  assert.equal((await app.runLocalSchedulerTick(store())).claimed,0)
  await assert.rejects(recipientFeed(third),{status:404})
  console.log(JSON.stringify({retryAttempts:5,expiredLease:1,staleCompletion:'rejected',linkedReplay:'once',
    suspendedWorker:'rejected',quarantinedClaims:0}))
} finally {
  await runtime.dispose()
  await rm(scratch,{recursive:true,force:true})
}

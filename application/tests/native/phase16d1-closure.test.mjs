import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

test('Phase 16D.1 staged v60 authority ambiguity is fenced and independently recovered in SQLite',async t=>{
  const scratch=mkdtempSync(join(tmpdir(),'samayvo-16d1-native-'))
  t.after(()=>rmSync(scratch,{recursive:true,force:true}))
  const source=join(scratch,'source.sqlite')
  const native=new DatabaseSync(source)
  const {build}=createRequire(import.meta.resolve('wrangler'))('esbuild')
  const bundle=join(scratch,'app.mjs')
  await build({bundle:true,platform:'node',format:'esm',outfile:bundle,stdin:{resolveDir:process.cwd(),contents:`
    export {Store} from './src/persistence/d1/store'
    export {testSQLiteBinding} from './tests/fixtures/native-sqlite-d1'
    export {digest,randomSecret} from './src/identity/protocol'
    export {sessionIssue} from './src/identity/authority'
    export {bookingDetails,guestScope,changeBooking} from './src/business/booking'
    export {candidateGuestPass,issueCandidateExchange,issueStaffGuestRecovery,consumeCandidateExchange} from './src/business/candidate-guest-access'
    export {familyCustomerInvitations} from './src/business/customer-family'
  `}})
  const app=await import(pathToFileURL(bundle).href)
  const migrations=readdirSync('migrations').filter(name=>/^\d{4}_.+\.sql$/.test(name)).sort()
  const apply=files=>{for(const name of files)native.exec(readFileSync(join('migrations',name),'utf8'))}
  const store=()=>new app.Store(app.testSQLiteBinding(native))
  let staffSession,recovered
  try{
    native.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=10000')
    apply(migrations.slice(0,60))
    native.exec(readFileSync('tests/fixtures/advanced-scheduling.sql','utf8'))
    const seed=native.prepare(`INSERT INTO appointments VALUES('alpha',?,'east','service','a',?,?,?,?,?,
      'confirmed','Synthetic beneficiary','','','[]',?,0,1)`)
    const future=Math.ceil(Date.now()/86400000)*86400000+12*3600000
    const [sponsor,direct,legacySession,pending,exchange]=Array.from({length:5},()=>app.randomSecret())
    for(const [visit,key,start] of [['dependent',sponsor,future],['direct',direct,future+3600000]]) {
      seed.run(visit,start,start+1800000,start-300000,start+2100000,new Date(start).toISOString().slice(0,10),await app.digest(key))
    }
    native.exec(`INSERT INTO crm_customers(business_id,id,name,contact,notes,tags,communication_preference,archived,version,updated_at)
      VALUES('alpha','person','Synthetic beneficiary','','','[]','none',0,1,0)`)
    native.prepare("INSERT INTO scheduling_dependent_grants VALUES('alpha','grant','east','booking-operator','person',?,NULL,'book')")
      .run(future)
    native.exec("INSERT INTO scheduling_dependent_bookings(business_id,appointment_id,grant_id,actor_id,beneficiary_id) VALUES('alpha','dependent','grant','booking-operator','person')")
    native.prepare(`INSERT INTO candidate_guest_access(business_id,kind,visit_id,appointment_id,exchange_digest,exchange_expires,session_digest,session_expires)
      VALUES('alpha','appointment','dependent','dependent',?,0,?,?)`).run(await app.digest(exchange),await app.digest(legacySession),future)
    native.prepare(`INSERT INTO candidate_guest_pending_exchanges(business_id,kind,visit_id,exchange_digest,exchange_expires,issued_reason,created_at)
      VALUES('alpha','appointment','dependent',?,?,'exchange',0)`).run(await app.digest(pending),future)
    native.exec("INSERT INTO assistant_reception_handoffs VALUES('alpha','direct','east','booking','revoked',2,1,2)")
    apply(migrations.slice(60))
    assert.equal(native.prepare("SELECT version FROM foundation_config WHERE key='schema_version'").get().version,Number(migrations.at(-1).slice(0,4)))
    const issue=await app.sessionIssue('scheduler-owner'),state=issue.statement()
    native.prepare(state.text).run(...state.values)
    staffSession={id:state.values[4],userId:'scheduler-owner',authAt:Date.now(),digest:await app.digest(issue.token)}
    native.exec(`INSERT INTO users VALUES('customer','active');
      INSERT INTO account_profiles(user_id,login_name,user_handle,created_at) VALUES('customer','synthetic-customer','synthetic-customer-handle',0);
      INSERT INTO crm_visit_links VALUES('alpha','appointment','direct','person','direct',NULL,0);`)
    assert.ok((await app.familyCustomerInvitations(store(),'alpha','east',staffSession,{
      operation:'invite',loginName:'synthetic-customer',beneficiaryId:'person',hours:24,mayCancel:false,mayReschedule:false,
    })).id)
    assert.equal((await app.bookingDetails(store(),await app.guestScope('direct',direct))).id,'direct')
    const scoped=await app.guestScope('dependent',sponsor)
    await assert.rejects(app.bookingDetails(store(),scoped),{status:404})
    await assert.rejects(app.changeBooking(store(),scoped,'cancel'),{status:404})
    await assert.rejects(app.issueCandidateExchange(store(),'appointment','dependent',sponsor),{status:404})
    await assert.rejects(app.candidateGuestPass(store(),'appointment','dependent',legacySession),{status:404})
    await assert.rejects(app.consumeCandidateExchange(store(),'appointment','dependent',pending),{status:404})
    const independent=new DatabaseSync(source)
    try {
      independent.exec("UPDATE scheduling_dependent_grants SET revoked_at=1 WHERE business_id='alpha' AND id='grant'")
    } finally{independent.close()}
    await assert.rejects(app.changeBooking(store(),scoped,'cancel'),{status:404})
    const recovery=await app.issueStaffGuestRecovery(store(),staffSession,'alpha',
      {kind:'appointment',visitId:'dependent',verificationMethod:'in-person-id',verificationNote:'Synthetic in-person identity check'})
    recovered=await app.consumeCandidateExchange(store(),'appointment','dependent',recovery.exchange)
    assert.equal((await app.candidateGuestPass(store(),'appointment','dependent',recovered)).id,'dependent')
    await assert.rejects(app.bookingDetails(store(),scoped),{status:404})
    assert.equal(native.prepare("SELECT state FROM assistant_reception_handoffs WHERE appointment_id='direct'").get().state,'revoked')
    assert.deepEqual(native.prepare('PRAGMA foreign_key_check').all(),[])
  } finally {native.close()}

  const restored=join(scratch,'quarantine.sqlite')
  const backup=spawnSync(process.execPath,['scripts/backup-restore.mjs',source,join(scratch,'backup.sqlite'),restored],{encoding:'utf8'})
  assert.equal(backup.status,0,backup.stderr)
  const receipt=JSON.parse(backup.stdout)
  assert.equal(receipt.quarantined,true)
  assert.equal(receipt.epochRotated,true)
  const replica=new DatabaseSync(restored)
  try{
    const isolated=new app.Store(app.testSQLiteBinding(replica))
    await assert.rejects(app.candidateGuestPass(isolated,'appointment','dependent',recovered),{status:404})
    assert.equal(replica.prepare("SELECT count(*) AS n FROM scheduling_dependent_bookings").get().n,1)
    assert.equal(replica.prepare("SELECT count(*) AS n FROM assistant_reception_handoffs").get().n,1)
  }finally{replica.close()}
})

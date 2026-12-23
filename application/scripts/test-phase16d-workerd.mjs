import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Miniflare,convertV4MiniflareOptions } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'

const {build}=createRequire(import.meta.resolve('wrangler'))('esbuild')
const scratch=mkdtempSync(join(tmpdir(),'samayvo-16d-proof-'))
const outfile=join(scratch,'fixture.mjs')
const worker=new Miniflare(convertV4MiniflareOptions({
  name:'samayvo-phase16d-proof',modules:true,compatibilityDate:'2026-12-10',
  script:'export default {fetch(){return new Response("synthetic")}}',d1Databases:{DB:'phase16d-proof'},
}))
try {
  await build({bundle:true,format:'esm',platform:'node',outfile,stdin:{resolveDir:process.cwd(),contents:`
    export {Store} from './src/persistence/d1/store'
    export {digest,randomSecret} from './src/identity/protocol'
    export {sessionIssue} from './src/identity/authority'
    export {changeDocument,customerDocuments,requestDocumentIntent,reviewDocumentIntent,staffDocuments} from './src/business/document-coordination'
    export {duplicateCandidates,changeCustomerMerge} from './src/business/customer-merge'
    export {changeFamilyInvitation,respondFamilyInvitation} from './src/business/family-invitations'
    export {confirmVisitReview,createVisitReview,interpretVisitRequest} from './src/business/assistant-visit-review'
    export {confirmBookingReview,createBookingReview} from './src/business/assistant-booking-review'
    export {retentionPreview} from './src/business/administrative-retention'
    export {branchHandoffs,guestHandoff} from './src/business/reception-handoffs'
    export {changeStaffCare,customerCare,respondCustomerCare} from './src/business/local-care'
    export {runLocalScheduler} from './src/business/local-system-jobs'
  `}})
  const app=await import(pathToFileURL(outfile).href)
  const db=await worker.getD1Database('DB'),store=()=>new app.Store(db)
  const apply=sql=>db.batch(unstable_splitSqlQuery(sql).map(statement=>db.prepare(statement)))
  const files=readdirSync('migrations').filter(name=>/^\d{4}_.+\.sql$/.test(name)).sort()
  for(const file of [...files.slice(0,53).map(name=>'migrations/'+name),'tests/fixtures/advanced-scheduling.sql']) {
    await apply(readFileSync(file,'utf8'))
  }
  const key=app.randomSecret(),guestDigest=await app.digest(key)
  const start=Math.ceil(Date.now()/86400000)*86400000+36_000_000
  const seed=(visit,branch,staff,time)=>db.prepare(`INSERT INTO appointments VALUES('alpha',?,?,'service',?,?,?,?,?,?,
    'confirmed','Synthetic visitor','','','[]',?,0,1)`).bind(visit,branch,staff,time,time+1800000,time-300000,
    time+2100000,new Date(time).toISOString().slice(0,10),guestDigest).run()
  await seed('visit-one','east','a',start)
  await seed('visit-two','east','a',start+7200000)
  await seed('visit-west','west','c',start)
  for(const file of files.slice(53)) await apply(readFileSync('migrations/'+file,'utf8'))
  assert.equal(await db.prepare("SELECT version FROM foundation_config WHERE key='schema_version'").first('version'),files.length)
  const login=async userId=>{
    const issued=await app.sessionIssue(userId)
    const statement=issued.statement()
    await db.prepare(statement.text).bind(...statement.values).run()
    return {id:statement.values[4],authAt:Date.now(),userId,digest:await app.digest(issued.token)}
  }
  const owner=await login('scheduler-owner'),reception=await login('booking-operator')
  const measured=async(name,operation)=>{
    const dbStore=store(),began=performance.now()
    const result=await operation(dbStore)
    console.log(JSON.stringify({case:name,...dbStore.usage,elapsedMs:Math.round(performance.now()-began),
      responseBytes:Buffer.byteLength(JSON.stringify(result))}))
    return result
  }
  const created=await measured('document creation',s=>app.changeDocument(s,'alpha','visit-one',owner,{operation:'create',category:'collection'}))
  const document=(operation,revision,actor=owner)=>app.changeDocument(store(),'alpha','visit-one',actor,{operation,revision,documentId:created.id})
  await document('available',1)
  await apply("INSERT INTO communication_preferences VALUES('alpha','appointment','visit-one','visit-one',NULL,1,0);")
  await document('remind',2)
  await assert.rejects(document('remind',2),{status:409})
  const guest=await app.customerDocuments(store(),'visit-one',key)
  assert.equal(guest.documents[0].reminder,1)
  assert.equal(guest.documents[0].reference,undefined)
  assert.equal((await app.customerDocuments(store(),'visit-two',key)).documents.length,0)
  await app.requestDocumentIntent(store(),'visit-one',key,{documentId:created.id,revision:2})
  const intent=(await app.staffDocuments(store(),'alpha','visit-one',owner)).intents[0]
  assert.equal((await app.staffDocuments(store(),'alpha','visit-one',reception)).intents.length,0)
  await assert.rejects(app.reviewDocumentIntent(store(),'alpha','visit-one',reception,{intentId:intent.id,state:'authorized'}),{status:409})
  assert.equal((await app.reviewDocumentIntent(store(),'alpha','visit-one',owner,{intentId:intent.id,state:'authorized'})).adapter,'disabled')
  const race=await Promise.allSettled([document('handed-off',2,reception),document('withdrawn',2)])
  assert.equal(race.filter(result=>result.status==='fulfilled').length,1)
  assert.equal((await app.customerDocuments(store(),'visit-one',key)).documents[0].reminder,0)
  console.log(JSON.stringify({case:'document isolation',concurrentWinners:1,referenceRedacted:true,contentAdapter:'disabled'}))

  await apply(`INSERT INTO crm_customers(business_id,id,name,contact,notes,tags,communication_preference,archived,version,updated_at) VALUES
    ('alpha','person-one','Synthetic One','+91 80000-00000','','[]','none',0,1,0),
    ('alpha','person-two','Synthetic Two','918000000000','','[]','none',0,1,0),
    ('alpha','person-west','Synthetic West','918000000000','','[]','none',0,1,0);
    INSERT INTO crm_visit_links VALUES
    ('alpha','appointment','visit-one','person-one','visit-one',NULL,0),
    ('alpha','appointment','visit-two','person-two','visit-two',NULL,0),
    ('alpha','appointment','visit-west','person-west','visit-west',NULL,0);`)
  const matches=await measured('branch-local duplicate detection',s=>app.duplicateCandidates(s,'alpha','person-one','east',owner))
  assert.deepEqual(matches.map(item=>item.id),['person-two'])
  const invitation=await measured('family authorization invitation',s=>app.changeFamilyInvitation(s,'alpha','east',owner,
    {operation:'invite',actorId:'booking-operator',beneficiaryId:'person-one',hours:24}))
  await assert.rejects(app.respondFamilyInvitation(store(),'visit-two',key,{code:invitation.code,accept:true}),{status:409})
  await app.respondFamilyInvitation(store(),'visit-one',key,{code:invitation.code,accept:true})
  assert.equal(await db.prepare('SELECT count(*) AS n FROM scheduling_dependent_grants').first('n'),1)
  await app.changeFamilyInvitation(store(),'alpha','east',owner,{operation:'revoke',invitationId:invitation.id})
  assert.ok(await db.prepare('SELECT revoked_at FROM scheduling_dependent_grants').first('revoked_at'))
  const merge=()=>app.changeCustomerMerge(store(),'alpha',owner,'person-one',{operation:'merge',confirmed:true,
    targetId:'person-two',branchId:'east',sourceVersion:1,targetVersion:1})
  assert.equal((await Promise.allSettled([merge(),merge()])).filter(result=>result.status==='fulfilled').length,1)
  assert.equal(await db.prepare("SELECT customer_id FROM crm_visit_links WHERE visit_id='visit-one'").first('customer_id'),'person-one')

  assert.equal((await app.interpretVisitRequest(store(),'alpha','visit-two',owner,{message:'Kal appointment shift kar do'})).dateIssue,'ambiguous')
  assert.equal((await app.interpretVisitRequest(store(),'alpha','visit-two',owner,{message:'क्या इलाज चाहिए'})).issue,'clinic-personnel')
  const review=await measured('assistant cancellation review',s=>app.createVisitReview(s,'alpha','visit-two',owner,{operation:'cancel',revision:1}))
  await assert.rejects(app.confirmVisitReview(store(),'alpha','visit-two',reception,review),{status:409})
  await measured('assistant confirmation',s=>app.confirmVisitReview(s,'alpha','visit-two',owner,review))
  assert.deepEqual(await app.confirmVisitReview(store(),'alpha','visit-two',owner,review),{committed:true,revision:2})
  assert.equal((await db.prepare("SELECT count(*) AS n FROM appointment_events WHERE appointment_id='visit-two'").first()).n,1)
  const booking={branchId:'east',serviceId:'service',staffId:'b',start:start+14400000,
    customerName:'Synthetic reviewed visitor',guestKey:app.randomSecret()}
  const bookingReview=await measured('assistant booking review',s=>app.createBookingReview(s,'alpha',owner,{booking}))
  await assert.rejects(app.confirmBookingReview(store(),'alpha',owner,{...bookingReview,booking:{...booking,start:booking.start+1800000}}),{status:409})
  const commit=()=>app.confirmBookingReview(store(),'alpha',owner,{...bookingReview,booking})
  const booked=await commit()
  assert.ok(booked.id ?? booked.appointment?.id)
  assert.deepEqual(await commit(),booked)
  await app.createVisitReview(store(),'alpha','visit-one',owner,{operation:'cancel',revision:1})
  await apply("UPDATE assistant_visit_reviews SET expires_at=1 WHERE appointment_id='visit-one';")
  assert.equal((await app.retentionPreview(store(),'alpha','east',owner)).eligibleCount,0)
  assert.equal((await app.retentionPreview(store(),'alpha','east',owner,{days:1,held:false})).eligibleCount,1)
  await assert.rejects(app.guestHandoff(store(),'visit-one',key,{reason:'booking',consent:false}),{status:400})
  assert.equal((await app.guestHandoff(store(),'visit-one',key,{reason:'booking',consent:true})).state,'pending')
  assert.deepEqual(await app.branchHandoffs(store(),'alpha','west',owner),[])
  const handled=await app.branchHandoffs(store(),'alpha','east',reception,{operation:'acknowledged',visitId:'visit-one',revision:1})
  assert.equal(handled[0].state,'acknowledged')
  assert.equal((await app.guestHandoff(store(),'visit-one',key,{operation:'revoke'})).state,'revoked')
  await assert.rejects(app.branchHandoffs(store(),'alpha','east',reception,{operation:'resolved',visitId:'visit-one',revision:2}),{status:409})

  for(const state of ['checked-in','waiting','serving','completed']) {
    await db.prepare("UPDATE appointments SET status=?,version=version+1 WHERE business_id='alpha' AND id='visit-one'").bind(state).run()
  }
  await app.changeStaffCare(store(),'alpha','visit-one',owner,{operation:'review-policy',enabled:true})
  assert.equal((await app.customerCare(store(),'visit-one',key)).reviewAvailable,true)
  assert.deepEqual((await app.customerCare(store(),'visit-one',key)).rebook,
    {slug:'synthetic-schedule',branch:'east',service:'service'})
  await apply("UPDATE business_profiles SET published=0 WHERE business_id='alpha';")
  assert.equal((await app.customerCare(store(),'visit-one',key)).rebook,null)
  await apply("UPDATE business_profiles SET published=1 WHERE business_id='alpha';")
  await app.respondCustomerCare(store(),'visit-one',key,{operation:'review-opt-out'})
  assert.equal((await app.customerCare(store(),'visit-one',key)).reviewAvailable,false)
  await app.changeStaffCare(store(),'alpha','visit-one',owner,{operation:'draft',dueAt:Date.now()+3600000})
  const plan=await db.prepare('SELECT id FROM appointment_followup_instructions').first('id')
  await app.changeStaffCare(store(),'alpha','visit-one',owner,{operation:'authorize',id:plan,revision:1})
  await apply(`UPDATE appointment_followup_instructions SET due_at=1;
    INSERT INTO local_system_job_grants(business_id,branch_id,capability,enabled) VALUES('alpha','east','notification-dispatch',1);`)
  const tick=await measured('scheduled native follow-up',s=>app.runLocalScheduler(s,'notification-dispatch'))
  assert.equal(tick.completed,true)
  assert.equal((await app.customerCare(store(),'visit-one',key)).followup[0].state,'due')
  await app.respondCustomerCare(store(),'visit-one',key,{operation:'accepted',id:plan,revision:2})
  assert.equal((await db.prepare('SELECT count(*) AS n FROM appointment_followup_receipts').first()).n,1)
  const collection=await app.changeDocument(store(),'alpha','visit-one',owner,{operation:'create',category:'collection'})
  await app.changeDocument(store(),'alpha','visit-one',owner,{operation:'available',documentId:collection.id,revision:1})
  await app.changeDocument(store(),'alpha','visit-one',owner,{operation:'remind',documentId:collection.id,revision:2})
  assert.equal((await app.customerDocuments(store(),'visit-one',key)).documents.find(item=>item.id===collection.id).updateAvailable,0)
  await apply("UPDATE local_system_job_grants SET next_at=0 WHERE business_id='alpha' AND branch_id='east' AND capability='notification-dispatch';")
  const delivery=await measured('scheduled document collection reminder',s=>app.runLocalScheduler(s,'notification-dispatch'))
  assert.equal(delivery.completed,true)
  assert.equal((await app.customerDocuments(store(),'visit-one',key)).documents.find(item=>item.id===collection.id).updateAvailable,1)
  assert.equal(await db.prepare('SELECT count(*) AS n FROM visit_document_reminder_deliveries WHERE document_id=?').bind(collection.id).first('n'),1)
  await apply("UPDATE local_system_job_grants SET next_at=0 WHERE business_id='alpha' AND branch_id='east' AND capability='notification-dispatch';")
  await app.runLocalScheduler(store(),'notification-dispatch')
  assert.equal(await db.prepare('SELECT count(*) AS n FROM visit_document_reminder_deliveries WHERE document_id=?').bind(collection.id).first('n'),1)
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results,[])
  console.log('Phase 16D Workerd proof passed')
} finally {
  await worker.dispose()
  rmSync(scratch,{recursive:true,force:true})
}

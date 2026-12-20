import { readdirSync, readFileSync } from 'node:fs'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { createIdentityApi } from '../../src/api/identity'
import { alternativeBookingSlots, createBooking, publicRecurringBooking, publicSlots, rescheduleBooking } from '../../src/business/booking'
import { configureScheduling, groupCommand } from '../../src/business/scheduling'
import { query, Store, type Query } from '../../src/persistence/d1/store'
import type { Session } from '../../src/identity/authority'
import { digest, LOCAL_COOKIE, randomSecret } from '../../src/identity/protocol'

class MeteredStore extends Store {
  calls = 0
  override list<T>(statement: Query) {
    this.calls++
    return super.list<T>(statement)
  }
  override batch(statements: readonly Query[]) {
    this.calls++
    return super.batch(statements)
  }
}

const today = Math.floor(Date.now()/86400000)*86400000
const time = (days: number, minutes = 600) => today+days*86400000+minutes*60000
const session:Session={id:'scheduling-test-session',digest:'scheduling-test-user-session-token',userId:'scheduler-owner',loginName:'scheduling operator',
  authAt:Date.now(),expiresAt:Date.now()+900000,idleUntil:Date.now()+900000,touchedAt:Date.now()}
const payload = (start: number, staffId = 'a', branchId = 'east') => ({
  branchId,serviceId:'service',staffId,start,customerName:'Synthetic customer',guestKey:randomSecret(),
})
let worker:Miniflare
let db: Awaited<ReturnType<Miniflare['getD1Database']>>
let store:MeteredStore

beforeAll(async()=>{
  worker=new Miniflare(convertV4MiniflareOptions({name:'phase16b-synthetic', modules:true,
    script:"export default { fetch() { return new Response('synthetic') } }",
    compatibilityDate:'2026-12-10',d1Databases:{DB:'phase16b-local-scheduling'}}))
  db=await worker.getD1Database('DB')
  const folder=new URL('../../migrations/',import.meta.url)
  const setup=[...readdirSync(folder).filter(file=>file.endsWith('.sql')).sort().map(file=>new URL(file,folder)),
    new URL('../fixtures/advanced-scheduling.sql',import.meta.url)]
  for(const file of setup) {
    try { await db.batch(unstable_splitSqlQuery(readFileSync(file,'utf8')).map(sql=>db.prepare(sql))) }
    catch(cause) { throw new Error('Scheduling fixture failed: '+file.pathname,{cause}) }
  }
  await db.prepare('INSERT INTO sessions(token_digest,user_id,created_at,expires_at,public_id,auth_at,idle_until,touched_at) VALUES(?,?,?,?,?,?,?,?)')
    .bind(session.digest,session.userId,session.authAt,session.expiresAt,session.id,session.authAt,session.idleUntil,session.touchedAt).run()
  await db.batch([
    db.prepare("INSERT INTO scheduling_branch_settings VALUES('alpha','east','round-robin',0),('alpha','west','next',1)"),
    db.prepare("INSERT INTO scheduling_resources VALUES('alpha','chair','Room','room',1),('alpha','scanner','Scanner','equipment',1)"),
    db.prepare("INSERT INTO scheduling_resource_branches VALUES('alpha','chair','east'),('alpha','scanner','east'),('alpha','scanner','west')"),
    db.prepare("INSERT INTO scheduling_requirements VALUES('alpha','east','service','chair'),('alpha','east','service','scanner'),('alpha','west','service','scanner')"),
  ])
  store=new MeteredStore(db as unknown as D1Database)
},60000)

afterAll(async()=>{if(worker) await worker.dispose()})

test('Workerd D1 rolls back earlier statements on a failed resource-backed booking',async()=>{
  const input=payload(time(1))
  const before={calls:store.calls,...store.usage}
  const saved=await createBooking(store,'alpha',input,'phase16b-book-original')
  console.log(JSON.stringify({scenario:'resource-booking',bindingCalls:store.calls-before.calls,
    statements:store.usage.statements-before.statements,rowsRead:store.usage.rowsRead-before.rowsRead,rowsWritten:store.usage.rowsWritten-before.rowsWritten,
    storageBytes:(await db.prepare('SELECT 1').run()).meta.size_after}))
  await expect(db.batch([
    db.prepare("INSERT INTO security_events(id,event,actor_id,business_id,subject_id,happened_at) VALUES('rolled-back','scheduling.test',NULL,'alpha',NULL,0)"),
    db.prepare("INSERT INTO appointments(business_id,id,branch_id,service_id,staff_id,starts_at,ends_at,occupied_from,occupied_to,"
      +" local_day,status,customer_name,contact,notes,answers_json,guest_digest,created_at)"
      +" SELECT business_id,'late-conflict','west',service_id,'c',starts_at,ends_at,occupied_from,occupied_to,local_day,status,customer_name,"
      +" contact,notes,answers_json,guest_digest,created_at FROM appointments WHERE id=?").bind(saved.id),
  ])).rejects.toThrow(/appointment_resource_overlap/)
  expect(await db.prepare("SELECT id FROM security_events WHERE id='rolled-back'").first()).toBeNull()
  expect(await db.prepare("SELECT id FROM appointments WHERE id='late-conflict'").first()).toBeNull()
  const replay=await createBooking(store,'alpha',input,'phase16b-book-original')
  expect(replay.id).toBe(saved.id)
  await expect(createBooking(store,'alpha',{...input,customerName:'Other synthetic customer'},'phase16b-book-original')).rejects.toMatchObject({status:409})
  const original=await createBooking(store,'alpha',payload(time(1,645)),'phase16b-book-later')
  await expect(rescheduleBooking(store,query('a.business_id=? AND a.id=?','alpha',String(original.id)),
    {start:time(1),staffId:'b'},session)).rejects.toMatchObject({status:409})
  expect(await db.prepare("SELECT starts_at AS start FROM appointments WHERE id=?").bind(original.id).first()).toEqual({start:time(1,645)})
},20000)

test('group registrations are capacity-bounded and revoked dependent grants cannot be used',async()=>{
  const group=await createBooking(store,'alpha',{...payload(time(2)),groupCapacity:2},'phase16b-create-group',session)
  const commands=await Promise.allSettled(['first','second','third'].map(participantKey=>groupCommand(store,'alpha','east',session,
    {operation:'register',appointmentId:group.id,participantKey},'phase16b-seat-'+participantKey)))
  expect(commands.filter(value=>value.status==='fulfilled')).toHaveLength(2)
  const winnerIndex=commands.findIndex(value=>value.status==='fulfilled')
  const winner=commands[winnerIndex]
  const seat=winner?.status==='fulfilled' && 'seatId' in winner.value ? winner.value.seatId : ''
  const participantKey=['first','second','third'][winnerIndex]!
  await expect(groupCommand(store,'alpha','east',session,{operation:'register',appointmentId:group.id,participantKey},
    'phase16b-seat-'+participantKey)).resolves.toEqual({seatId:seat})
  await groupCommand(store,'alpha','east',session,{operation:'cancel-seat',appointmentId:group.id,seatId:seat},'')
  expect(await db.prepare('SELECT count(*) AS n FROM scheduling_claims WHERE appointment_id=?').bind(group.id).first()).toEqual({n:2})
  await db.batch([
    db.prepare("INSERT INTO crm_customers(business_id,id,name,contact,notes,tags,communication_preference,archived,version,updated_at)"
      +" VALUES('alpha','beneficiary','Synthetic beneficiary','','','[]','none',0,1,0)"),
    db.prepare("INSERT INTO scheduling_dependent_grants VALUES('alpha','revoked','east','scheduler-owner','beneficiary',?,?,'book')").bind(time(5),Date.now()),
  ])
  await expect(createBooking(store,'alpha',{...payload(time(3)),dependentGrantId:'revoked'},'phase16b-revoked-grant',session)).rejects.toMatchObject({status:409})
  await expect(groupCommand(store,'alpha','west',session,{operation:'register',appointmentId:group.id,participantKey:'out-of-branch'},
    'phase16b-seat-forbidden')).rejects.toMatchObject({status:404})
},20000)

test('bounded advanced availability is paged without repeating slots',async()=>{
  const from=time(7,0), to=time(8,0)
  const params=new URLSearchParams({advanced:'1',branchId:'east',serviceId:'service',from:String(from),to:String(to)})
  const first=await publicSlots(store,'alpha',params)
  expect(first.slots).toHaveLength(50)
  expect(first.nextCursor).toBeTruthy()
  params.set('cursor',first.nextCursor!)
  const next=await publicSlots(store,'alpha',params)
  expect(next.slots.length).toBeGreaterThan(0)
  const identities=(slots:typeof first.slots)=>slots.map(slot=>slot.staffId+':'+slot.start)
  expect(identities(next.slots).some(key=>identities(first.slots).includes(key))).toBe(false)
  params.delete('cursor')
  params.set('to',String(time(22,0)))
  await expect(publicSlots(store,'alpha',params)).rejects.toMatchObject({status:400})
},20000)

test('authorized replacement persists after reschedule without releasing an unrelated claim',async()=>{
  const original=await createBooking(store,'alpha',payload(time(8),'a'),'phase16b-reassignment',session)
  await configureScheduling(store,'alpha','east',session,{operation:'resource.create',resourceId:'spare-chair',label:'Spare chair',kind:'room'})
  await configureScheduling(store,'alpha','east',session,{operation:'resource.reassign',appointmentId:original.id,
    originalId:'chair',replacementId:'spare-chair',reason:'Synthetic reassignment'})
  await expect(configureScheduling(store,'alpha','east',session,{operation:'requirement.remove',serviceId:'service',resourceId:'chair'}))
    .rejects.toMatchObject({status:409})
  await rescheduleBooking(store,query('a.business_id=? AND a.id=?','alpha',String(original.id)),{start:time(8,645)},session)
  const claims=await db.prepare('SELECT resource_id AS id FROM scheduling_claims WHERE appointment_id=? ORDER BY resource_id').bind(original.id).all()
  expect(claims.results).toEqual([{id:'scanner'},{id:'spare-chair'}])
},20000)

test('dependent booking derives its identity and CRM link after the commit-time grant check',async()=>{
  const start=time(12)
  await db.prepare("INSERT INTO scheduling_dependent_grants VALUES('alpha','valid-dependent','east','scheduler-owner','beneficiary',?,NULL,'book')")
    .bind(time(13)).run()
  const input={...payload(start),dependentGrantId:'valid-dependent',customerName:'Substituted name',contact:'synthetic.invalid'}
  const booked=await createBooking(store,'alpha',input,'phase16b1-dependent-valid',session)
  expect(await db.prepare(`SELECT a.customer_name AS name,a.contact,d.beneficiary_id AS beneficiary,l.customer_id AS linked
    FROM appointments a JOIN scheduling_dependent_bookings d ON d.business_id=a.business_id AND d.appointment_id=a.id
    JOIN crm_visit_links l ON l.business_id=a.business_id AND l.appointment_id=a.id WHERE a.id=?`).bind(booked.id).first())
    .toEqual({name:'Synthetic beneficiary',contact:'',beneficiary:'beneficiary',linked:'beneficiary'})
  await expect(db.prepare('DELETE FROM crm_visit_links WHERE appointment_id=?').bind(booked.id).run()).rejects.toThrow(/appointment_delegation/)
  await expect(createBooking(store,'alpha',{...input,branchId:'west',staffId:'c'},'phase16b1-dependent-branch',session))
    .rejects.toMatchObject({status:409})
  await db.prepare("INSERT INTO scheduling_dependent_grants VALUES('alpha','racing-dependent','east','scheduler-owner','beneficiary',?,NULL,'book')")
    .bind(time(13)).run()
  let beforeCommit=false
  class RevokingStore extends MeteredStore {
    override async batch(statements: readonly Query[]) {
      await db.prepare("UPDATE scheduling_dependent_grants SET revoked_at=1 WHERE id='racing-dependent' AND business_id='alpha'").run()
      beforeCommit=true
      return super.batch(statements)
    }
  }
  await expect(createBooking(new RevokingStore(db as unknown as D1Database),'alpha',
    {...payload(time(12,645)),dependentGrantId:'racing-dependent'},'phase16b1-dependent-race',session))
    .rejects.toMatchObject({status:409})
  expect(beforeCommit).toBe(true)
  expect(await db.prepare("SELECT 1 FROM booking_receipts WHERE request_key='phase16b1-dependent-race'").first()).toBeNull()
},25000)

test('100 competing workload allocations keep equal-load providers rotating with atomic receipts',async()=>{
  await configureScheduling(store,'alpha','east',session,{operation:'settings',allocation:'workload',suggestPublic:false})
  // Begin on the lowest ID at equal workload. The next winner must rotate away
  // from it, which distinguishes this test from an identifier-first tie-break.
  await db.prepare(`INSERT INTO scheduling_allocation VALUES('alpha','east','service','a',1)
    ON CONFLICT(business_id,branch_id,service_id) DO UPDATE SET last_staff_id='a'`).run()
  const cursorSql="SELECT version FROM scheduling_allocation WHERE business_id='alpha' AND branch_id='east'"
  const starting=Number((await db.prepare(cursorSql).first<{version:number}>())?.version??0)
  const byStaff=new Map<string,number>()
  let conflicts=0
  for(let wave=0;wave<10;wave++) {
    const requests=Array.from({length:10},(_,attempt)=>({
      data:{...payload(time(13,360+wave*45)),allocationMode:'auto'},
      key:'phase16b1-allocation-'+wave+'-'+attempt,
    }))
    const outcomes=await Promise.allSettled(requests.map(({data,key})=>createBooking(store,'alpha',data,key)))
    const success=outcomes.flatMap(result=>result.status==='fulfilled'?[result.value]:[])
    expect(success).toHaveLength(1)
    for(const rejected of outcomes.filter(result=>result.status==='rejected')) {
      expect(rejected.reason).toMatchObject({status:409})
      conflicts++
    }
    const staff=String(success[0]!.staffId)
    if(wave===0) expect(staff).toBe('b')
    byStaff.set(staff,(byStaff.get(staff)??0)+1)
    const receipt=await db.prepare('SELECT request_key AS key FROM booking_receipts WHERE business_id=? AND appointment_id=?')
      .bind('alpha',success[0]!.id).first<{key:string}>()
    const winner=requests.find(request=>request.key===receipt?.key)!
    expect((await createBooking(store,'alpha',winner.data,winner.key)).id).toBe(success[0]!.id)
  }
  expect([...byStaff.values()].sort()).toEqual([5,5])
  expect(conflicts).toBe(90)
  expect(await db.prepare(cursorSql).first()).toEqual({version:starting+10})
  expect(await db.prepare("SELECT count(*) AS n FROM booking_receipts WHERE request_key LIKE 'phase16b1-allocation-%'").first()).toEqual({n:10})
  console.log(JSON.stringify({scenario:'allocation-contended',attempts:100,successes:10,conflicts,distribution:Object.fromEntries(byStaff),replays:10,cursorDelta:10}))
},120000)

test('local API meters scheduling commands and prevents group financial obligations',async()=>{
  const token=randomSecret()
  await db.prepare("INSERT INTO account_profiles(user_id,login_name,user_handle,created_at) VALUES('scheduler-owner','synthetic-owner','synthetic-owner-handle',0)").run()
  await db.prepare('INSERT INTO sessions(token_digest,user_id,created_at,expires_at,public_id,auth_at,idle_until,touched_at) VALUES(?,?,?,?,?,?,?,?)')
    .bind(await digest(token),session.userId,session.authAt,session.expiresAt,'scheduling-route-session',session.authAt,session.idleUntil,session.touchedAt).run()
  const origin='http://localhost:8791'
  const booking='/workspaces/alpha/appointments'
  const scheduling='/workspaces/alpha/scheduling/east'
  const storageBefore=(await db.prepare('SELECT 1').run()).meta.size_after
  let requests=0
  async function request(scenario:string,path:string,data:unknown,status:number,key?:string,cookie=token) {
    requests++
    const headers=new Headers({origin,'content-type':'application/json',cookie:LOCAL_COOKIE+'='+cookie})
    if(key) headers.set('Idempotency-Key',key)
    const response=await createIdentityApi(db as unknown as D1Database,{origin,rpId:'localhost'},()=>{})
      .fetch(new Request(origin+'/api/v2'+path,{method:'POST',headers,body:JSON.stringify(data)}))
    const result=await response.json().catch(()=>null) as {id?:string;seatId?:string}|null
    expect(response.status,JSON.stringify(result)).toBe(status)
    const meter=response.headers.get('X-Local-D1-Usage')?.split(',').map(Number)
    if(meter) console.log(JSON.stringify({scenario,requests:1,status,statements:meter[0],rowsRead:meter[2],rowsWritten:meter[3]}))
    return result
  }
  const base=payload(time(12,810))
  const dependent=await request('api-dependent-booking',booking,{...base,dependentGrantId:'valid-dependent'},201,'phase16b1-api-dependent')
  await request('api-reassignment',scheduling,{operation:'resource.reassign',appointmentId:dependent?.id,
    originalId:'chair',replacementId:'spare-chair',reason:'Synthetic room change'},204)
  await request('api-reschedule',booking+'/'+dependent?.id,{operation:'reschedule',start:time(12,855)},200)
  await request('api-requirement-active',scheduling,{operation:'requirement.remove',serviceId:'service',resourceId:'chair'},409)
  await db.prepare("UPDATE operation_services SET price_minor=5000 WHERE business_id='alpha' AND id='service'").run()
  await request('api-group-priced-denied',booking,{...payload(time(12,900)),groupCapacity:2},409,'phase16b1-api-group-priced')
  await db.batch([
    db.prepare("UPDATE operation_services SET price_minor=0 WHERE business_id='alpha' AND id='service'"),
    db.prepare("INSERT INTO finance_service_policy VALUES('alpha','service','pay-at-business',0)"),
  ])
  await request('api-group-policy-denied',booking,{...payload(time(12,900)),groupCapacity:2},409,'phase16b1-api-group-policy')
  expect(await db.prepare("SELECT count(*) AS n FROM finance_obligations WHERE business_id='alpha'").first()).toEqual({n:0})
  const legacy=await request('api-legacy-finance-booking',booking,payload(time(12,900)),201,'phase16b1-api-legacy')
  expect(await db.prepare('SELECT id FROM finance_obligations WHERE business_id=? AND id=?')
    .bind('alpha','a-'+legacy?.id).first()).toEqual({id:'a-'+legacy?.id})
  await db.prepare("DELETE FROM finance_service_policy WHERE business_id='alpha' AND service_id='service'").run()
  const group=await request('api-group-booking',booking,{...payload(time(12,945)),groupCapacity:1},201,'phase16b1-api-group')
  const registration={operation:'register',appointmentId:group?.id,participantKey:'synthetic-participant'}
  const seat=await request('api-group-register',scheduling+'/groups',registration,200,'phase16b1-api-seat')
  const repeat=await request('api-group-retry',scheduling+'/groups',registration,200,'phase16b1-api-seat')
  expect(repeat?.seatId).toBe(seat?.seatId)
  await request('api-group-revoked-session',scheduling,{operation:'settings',allocation:'selected',suggestPublic:false},401,undefined,randomSecret())
  console.log(JSON.stringify({scenario:'api-storage',requests,storageBefore,storageAfter:(await db.prepare('SELECT 1').run()).meta.size_after}))
},35000)

test('workload scoring and the existing public series path use ordinary resource reservations',async()=>{
  await configureScheduling(store,'alpha','east',session,{operation:'settings',allocation:'workload',suggestPublic:false})
  await createBooking(store,'alpha',payload(time(9,480)),'phase16b-workload-seed')
  const allocated=await createBooking(store,'alpha',{...payload(time(9)),allocationMode:'auto'},'phase16b-workload-result')
  expect(allocated.staffId).toBe('b')
  const series=await publicRecurringBooking(store,'alpha',{...payload(time(10)),rule:'custom',dates:[time(10),time(11)]},'phase16b-legacy-series')
  expect(series.created).toBe(true)
  expect(await db.prepare("SELECT count(*) AS n FROM scheduling_claims WHERE appointment_id IN (SELECT appointment_id FROM booking_series_occurrences WHERE business_id='alpha')")
    .first()).toEqual({n:4})
},20000)

test('round-robin serializes cursor commits and suggested branches explicitly opt in',async()=>{
  await configureScheduling(store,'alpha','east',session,{operation:'settings',allocation:'round-robin',suggestPublic:false})
  const cursorSql="SELECT version FROM scheduling_allocation WHERE business_id='alpha' AND branch_id='east'"
  const startingVersion=Number((await db.prepare(cursorSql).first<{version:number}>())?.version??0)
  const first=await createBooking(store,'alpha',{...payload(time(4)),allocationMode:'auto'},'phase16b-cursor-first')
  const second=await createBooking(store,'alpha',{...payload(time(4,645)),allocationMode:'auto'},'phase16b-cursor-second')
  expect(new Set([first.staffId,second.staffId])).toEqual(new Set(['a','b']))
  const competing=[time(5),time(5,645)].map((value,index)=>({
    data:{...payload(value),allocationMode:'auto'}, key:'phase16b-fair-race-'+index,
  }))
  await Promise.allSettled(competing.map(({data,key})=>createBooking(store,'alpha',data,key)))
  const committed=await db.prepare("SELECT request_key AS key,appointment_id AS id FROM booking_receipts WHERE business_id='alpha' AND request_key LIKE 'phase16b-fair-race-%'")
    .all<{key:string;id:string}>()
  expect(committed.results.length).toBeGreaterThan(0)
  const version=await db.prepare(cursorSql).first()
  expect(version).toEqual({version:startingVersion+2+committed.results.length})
  for (const row of committed.results) {
    const original=competing.find(item=>item.key===row.key)!
    expect((await createBooking(store,'alpha',original.data,original.key)).id).toBe(row.id)
  }
  const window=new URLSearchParams({branchId:'east',serviceId:'service',from:String(time(4)),to:String(time(4,630))})
  expect((await alternativeBookingSlots(store,'alpha',window)).branches).toHaveLength(0)
  await db.prepare("DELETE FROM scheduling_requirements WHERE business_id='alpha' AND branch_id='west' AND resource_id='scanner'").run()
  const available=await alternativeBookingSlots(store,'alpha',window)
  expect(available.branches.map(row=>row.id)).toEqual(['west'])
},20000)

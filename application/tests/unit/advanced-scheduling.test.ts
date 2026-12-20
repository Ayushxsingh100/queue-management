import { readdirSync, readFileSync } from 'node:fs'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { alternativeBookingSlots, createBooking, publicRecurringBooking, publicSlots, rescheduleBooking } from '../../src/business/booking'
import { configureScheduling, groupCommand } from '../../src/business/scheduling'
import { query, Store, type Query } from '../../src/persistence/d1/store'
import type { Session } from '../../src/identity/authority'
import { randomSecret } from '../../src/identity/protocol'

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
  await rescheduleBooking(store,query('a.business_id=? AND a.id=?','alpha',String(original.id)),{start:time(8,645)},session)
  const claims=await db.prepare('SELECT resource_id AS id FROM scheduling_claims WHERE appointment_id=? ORDER BY resource_id').bind(original.id).all()
  expect(claims.results).toEqual([{id:'scanner'},{id:'spare-chair'}])
},20000)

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

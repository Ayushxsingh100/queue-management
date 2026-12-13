import { readFileSync,readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { expect,it } from 'vitest'
import { createIdentityApi } from '../../src/api/identity'
import { randomSecret } from '../../src/identity/protocol'
import { Store,query } from '../../src/persistence/d1/store'
import { testSQLiteBinding } from '../fixtures/native-sqlite-d1'

const origin='http://localhost:8791'
function database() {
  const db=new DatabaseSync(':memory:')
  const directory=new URL('../../migrations/',import.meta.url)
  const names=readdirSync(directory).filter(name=>/^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort()
  db.exec('PRAGMA foreign_keys=ON')
  for (const name of names) db.exec(readFileSync(new URL(name,directory),'utf8'))
  return db
}

it('runs public catalogue, availability, booking, idempotent retry and private appointment in Hono over native SQLite',async()=>{
  const db=database()
  try {
    db.exec(`INSERT INTO businesses VALUES('portable','synthetic-portable','active');
      INSERT INTO business_profiles VALUES('portable','{"timezone":"UTC"}',1,1,0);
      INSERT INTO branches(business_id,id,display_name) VALUES('portable','main','Main branch');
      INSERT INTO operation_staff(business_id,id,name,designation,bio,skills,specialisations,active)
      VALUES('portable','worker','Synthetic staff','','','[]','[]',1);
      INSERT INTO operation_services(business_id,id,name,description,mode,duration_minutes,before_minutes,after_minutes,
        price_minor,currency,notice_minutes,advance_minutes,instructions,questions,active)
      VALUES('portable','service','Synthetic consultation','','appointment',30,0,0,0,'INR',0,2880,'','[]',1);
      INSERT INTO operation_staff_branches VALUES('portable','worker','main');
      INSERT INTO operation_service_staff VALUES('portable','service','worker');
      INSERT INTO operation_service_branches VALUES('portable','service','main');`)
    const week=JSON.stringify(Array.from({length:7},(_,weekday)=>({weekday,startMinute:0,endMinute:1440})))
    const calendar=db.prepare(`INSERT INTO operation_calendars(business_id,id,scope,branch_id,staff_id,week,overrides,blocked)
      VALUES('portable',?,?,?,?,?,'[]','[]')`)
    calendar.run('business','business',null,null,week)
    calendar.run('branch','branch','main',null,week)
    calendar.run('staff','staff',null,'worker',week)
    const binding=testSQLiteBinding(db)
    const api=()=>createIdentityApi(binding,{origin,rpId:'localhost'},()=>{})
    const from=Math.ceil((Date.now()+3600000)/900000)*900000
    const base='/api/v2/public/synthetic-portable/booking'
    const request=(path:string,options?:RequestInit)=>api().fetch(new Request(origin+path,options))
    const catalog=await request(base+'/catalog')
    expect(catalog.status).toBe(200)
    expect((await catalog.json() as {services:unknown[]}).services).toHaveLength(1)
    const slots=await request(base+`/slots?branchId=main&serviceId=service&from=${from}&to=${from+3600000}`)
    expect(slots.status).toBe(200)
    const {slots:available}=await slots.json() as {slots:{start:number;staffId:string}[]}
    expect(available.length).toBeGreaterThan(0)
    const key=randomSecret()
    const payload=JSON.stringify({branchId:'main',serviceId:'service',staffId:available[0]!.staffId,
      start:available[0]!.start,customerName:'Synthetic visitor',guestKey:key})
    const booking=(requestKey:string)=>request(base+'/appointments',{method:'POST',body:payload,
      headers:{origin,'content-type':'application/json','idempotency-key':requestKey}})
    const accepted=await booking('portable-first-command')
    expect(accepted.status).toBe(201)
    const {id}=await accepted.json() as {id:string}
    expect(typeof id).toBe('string')
    const repeated=await booking('portable-first-command')
    expect(repeated.status).toBe(201)
    expect((await repeated.json() as {id:string}).id).toBe(id)
    expect(db.prepare('SELECT count(*) AS n FROM appointments').get()?.n).toBe(1)
    const guest=await request('/api/v2/guest/appointments/'+id,{headers:{'X-Booking-Key':key}})
    expect(guest.status).toBe(200)
    const other=await request('/api/v2/guest/appointments/'+id,{headers:{'X-Booking-Key':randomSecret()}})
    expect(other.status).toBe(404)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  } finally {db.close()}
})

it('rolls back earlier statements when a native SQLite batch fails',async()=>{
  const db=new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE native_batch(key TEXT PRIMARY KEY NOT NULL) STRICT')
    const store=new Store(testSQLiteBinding(db))
    await expect(store.batch([query("INSERT INTO native_batch VALUES('key')"),query("INSERT INTO native_batch VALUES('key')")])).rejects.toThrow()
    expect(await store.list(query('SELECT * FROM native_batch'))).toEqual([])
    const selected=await store.batch([query("INSERT INTO native_batch VALUES('key') RETURNING key"),query('SELECT * FROM native_batch')])
    expect(selected[0]?.meta.changes).toBe(1)
    expect(selected[1]?.meta.changes).toBe(0)
  } finally {db.close()}
})

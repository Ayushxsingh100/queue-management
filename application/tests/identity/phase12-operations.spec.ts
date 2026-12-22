import { expect,test } from './isolated'
import { body,device,get,onboard,post,profile,put,signin,signup,uniqueSlug } from './helpers'

const key=()=>({'Idempotency-Key':crypto.randomUUID()})
const secret=()=>Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
const week=Array.from({length:7},(_,weekday)=>({weekday,startMinute:0,endMinute:1440}))

test('mixed branch roles protect assigned work on a shared lane',async({browser})=>{
  test.setTimeout(100000)
  const owner=await device(browser,'synthetic-shared-owner')
  const worker=await device(browser,'synthetic-shared-worker')
  try {
    await signup(owner);await signup(worker)
    const {businessId}=await onboard(owner,'Synthetic shared lanes',uniqueSlug())
    const base='/workspaces/'+businessId,ops=base+'/operations',queue=base+'/queue'
    const aux=await body<{id:string}>(await post(owner.request,ops,{kind:'branch',name:'Secondary',address:'',contact:'',
      timeZone:'UTC',active:true,isDefault:false}))
    const invite=await body<{code:string}>(await post(owner.request,base+'/invitations',{role:'staff',branchId:'main'}),201)
    expect((await post(worker.request,'/invitations/accept',{code:invite.code,confirmed:true})).status()).toBe(200)
    const roster=await body<{members:{userId:string;loginName:string}[]}>(await get(owner.request,base+'/roster'))
    const person=roster.members.find(member=>member.loginName===worker.handle)
    if(!person) throw new Error('Missing fixture member')
    const member=base+'/members/'+person.userId
    expect((await post(owner.request,member,{operation:'branch-assign',branchId:aux.id,role:'receptionist'})).status()).toBe(204)
    await signin(worker)
    const addStaff=async(name:string,userId:string|null)=>body<{id:string}>(await post(owner.request,ops,{
      kind:'staff',name,userId,active:true,designation:'',bio:'',skills:[],specialisations:[],branchIds:['main'],
    }))
    const own=await addStaff('Synthetic assigned employee',person.userId)
    const other=await addStaff('Synthetic other employee',null)
    const service=await body<{id:string}>(await post(owner.request,ops,{
      kind:'service',name:'Synthetic hybrid service',description:'',categoryId:null,mode:'hybrid',durationMinutes:30,
      beforeMinutes:0,afterMinutes:0,dailyLimit:null,noticeMinutes:0,advanceMinutes:43200,currency:'INR',
      priceMinor:0,instructions:'',questions:[],branchIds:['main'],staffIds:[own.id,other.id],active:true,
    }))
    const primary=await body<{id:string}>(await post(owner.request,queue,{operation:'lane',branchId:'main',name:'Shared work',
      serviceId:service.id,mode:'fcfs'},key()))
    const secondary=await body<{id:string}>(await post(owner.request,queue,{operation:'lane',branchId:aux.id,name:'Other branch',
      mode:'fcfs'},key()))
    const queueState=async(agent:typeof owner,laneId:string)=>body<{access?:string;lanes:{id:string;version:number}[];
      entries:{id:string;version:number;customerName?:string}[]}>(await get(agent.request,queue+'?lane='+laneId))
    async function join(name:string) {
      return body<{id:string}>(await post(owner.request,queue,{operation:'join',laneId:primary.id,serviceId:service.id,
        customerName:name,guestKey:secret()},key()))
    }
    const a=await join('Synthetic assigned visitor'), b=await join('Synthetic other visitor')
    for(const [visit,staff] of [[a,own],[b,other]] as const) {
      const entries=(await queueState(owner,primary.id)).entries
      const current=entries.find(item=>item.id===visit.id)
      if(!current)throw new Error('Missing synthetic queue entry')
      expect((await post(owner.request,queue,{operation:'reassign',laneId:primary.id,entryId:visit.id,
        staffId:staff.id,version:current.version},key())).status()).toBe(200)
    }
    const assigned=await queueState(worker,primary.id)
    expect(assigned.access).toBe('employee')
    expect(assigned.entries.map(item=>item.id)).toEqual([a.id])
    expect(assigned.entries[0]?.customerName).toBeUndefined()
    expect((await queueState(worker,secondary.id)).access).toBe('receptionist')
    const page=worker.page
    await page.goto('/workspace')
    await page.getByRole('button',{name:'Live queue',exact:true}).click()
    await page.getByRole('combobox',{name:'Queue lane'}).selectOption(primary.id)
    await expect(page.getByRole('button',{name:'Register walk-in'})).toHaveCount(0)
    expect((await post(worker.request,queue,{operation:'serve',laneId:primary.id,entryId:b.id,version:2},key())).status()).toBe(404)
    expect((await get(worker.request,base+'/finance/settings')).status()).toBe(404)
    expect((await post(owner.request,member,{operation:'branch-revoke',branchId:aux.id})).status()).toBe(204)
    expect((await get(worker.request,queue)).status()).toBe(404)
    await signin(worker)
    const refreshed=await queueState(worker,primary.id)
    expect(refreshed.lanes.map(item=>item.id)).toEqual([primary.id])
    expect(refreshed.entries.map(item=>item.id)).toEqual([a.id])
  } finally {await Promise.allSettled([owner.context.close(),worker.context.close()])}
})

test('bounded appointment jobs use branch opt-in, grace and private offers', async({browser,isolatedIdentity:db})=>{
  test.setTimeout(100000)
  const owner=await device(browser,'synthetic-job-owner')
  try {
    await signup(owner)
    const slug=uniqueSlug()
    const {businessId}=await onboard(owner,'Synthetic appointment jobs',slug)
    const base='/workspaces/'+businessId,ops=base+'/operations',jobs=base+'/appointment-jobs/main'
    expect((await put(owner.request,base+'/profile',{...profile('Synthetic appointment jobs',slug),published:true})).status()).toBe(204)
    const staff=await body<{id:string}>(await post(owner.request,ops,{
      kind:'staff',name:'Synthetic operator',userId:null,active:true,designation:'',bio:'',skills:[],specialisations:[],branchIds:['main'],
    }))
    const svc=await body<{id:string}>(await post(owner.request,ops,{
      kind:'service',name:'Synthetic appointment',description:'',categoryId:null,mode:'appointment',durationMinutes:30,
      beforeMinutes:0,afterMinutes:0,dailyLimit:null,noticeMinutes:0,advanceMinutes:43200,currency:'INR',
      priceMinor:0,instructions:'',questions:[],branchIds:['main'],staffIds:[staff.id],active:true,
    }))
    for(const [scope,scopeId] of [['business',''],['branch','main'],['staff',staff.id]]) {
      expect((await post(owner.request,ops,{kind:'schedule',scope,scopeId,week,overrides:[],blocked:[]})).status()).toBe(200)
    }
    const start=Math.ceil((Date.now()+86_400_000)/900_000)*900_000
    const makeBooking=async(offset:number)=>body<{id:string}>(await post(owner.request,base+'/appointments',{
      branchId:'main',serviceId:svc.id,staffId:staff.id,start:start+offset,customerName:'Synthetic job visitor',
      guestKey:secret(),notes:'',contact:'',answers:[],
    },key()),201)
    const missed=await makeBooking(0),cancelled=await makeBooking(3600000)
    expect((await post(owner.request,base+'/appointments/'+missed.id,{operation:'confirm'})).status()).toBe(200)
    expect((await post(owner.request,base+'/appointments/'+cancelled.id,{operation:'cancel'})).status()).toBe(200)
    const guestKey=secret()
    const enrolled=await body<{id:string}>(await post(owner.request,'/public/'+slug+'/booking/waitlist',{
      branchId:'main',serviceId:svc.id,customerName:'Synthetic waiting visitor',guestKey,consent:true,
    },key()),201)
    const offerPath='/api/v2/guest/waitlist/'+enrolled.id
    const readOffers=async()=>body<{offers:{id:string}[]}>(await owner.request.get(offerPath,{headers:{'X-Booking-Key':guestKey}}))
    expect((await readOffers()).offers).toHaveLength(0)
    expect(await body(await post(owner.request,jobs))).toMatchObject({processed:false})
    expect((await put(owner.request,jobs,{noShow:true,waitlist:true})).status()).toBe(200)
    await stateJobPast(owner,missed.id)
    const runs=await Promise.all([post(owner.request,jobs),post(owner.request,jobs)])
    expect(runs.every(response=>response.status()===200)).toBe(true)
    expect((await readOffers()).offers.map(offer=>offer.id)).toEqual([cancelled.id])
    const list=await body<{appointments:{id:string;status:string}[]}>(await get(owner.request,base+'/appointments'))
    expect(list.appointments.find(item=>item.id===missed.id)?.status).toBe('no-show')
    expect(list.appointments.find(item=>item.id===cancelled.id)?.status).toBe('cancelled')

    const replacementKey=secret()
    const replacement=await body<{id:string}>(await post(owner.request,'/public/'+slug+'/booking/waitlist',{
      branchId:'main',serviceId:svc.id,customerName:'Synthetic replacement visitor',guestKey:replacementKey,consent:true,
    },key()),201)
    const replacementPath='/api/v2/guest/waitlist/'+replacement.id
    const replacementHeaders={Origin:'http://localhost:8793','X-Booking-Key':replacementKey}
    const replacementOffers=async()=>body<{offers:{id:string}[]}>(await owner.request.get(replacementPath,{headers:replacementHeaders}))
    const expiry=await owner.request.post('/api/_phase2-controls',{headers:{Origin:'http://localhost:8793'},
      data:{action:'expireSyntheticWaitlistOffer',value:cancelled.id}})
    expect(expiry.status()).toBe(204)
    const retries=await Promise.all([post(owner.request,jobs),post(owner.request,jobs)])
    expect(retries.every(response=>response.status()===200)).toBe(true)
    expect((await readOffers()).offers).toHaveLength(0)
    expect((await replacementOffers()).offers.map(offer=>offer.id)).toEqual([cancelled.id])
    const accept=(guestPath:string,guestSecret:string)=>owner.request.post(guestPath,{
      headers:{Origin:'http://localhost:8793','X-Booking-Key':guestSecret,...key()},data:{offerId:cancelled.id,answers:[]},
    })
    expect((await accept(offerPath,guestKey)).status()).toBe(404)
    const claims=await Promise.all([accept(replacementPath,replacementKey),accept(replacementPath,replacementKey)])
    expect(claims.filter(response=>response.status()===201)).toHaveLength(1)

    const unmatched=await body<{id:string}>(await post(owner.request,ops,{
      kind:'service',name:'Synthetic unmatched service',description:'',mode:'appointment',durationMinutes:30,
      beforeMinutes:0,afterMinutes:0,noticeMinutes:0,advanceMinutes:43200,currency:'INR',
      priceMinor:0,instructions:'',questions:[],branchIds:['main'],staffIds:[staff.id],active:true,
    }))
    const insert=db.prepare(`INSERT INTO appointments VALUES(?,?,'main',?,?,?,?,?,?,'2026-12-14',
      'confirmed','Synthetic early visitor','','','{}',printf('%043d',0),0,1)`)
    for(let index=0;index<13;index++) {
      const early=start-8*3_600_000+index*35*60_000
      await db.batch([
        insert.bind(businessId,'unmatched-'+index,unmatched.id,staff.id,early,early+1800000,early,early+1800000),
        db.prepare("UPDATE appointments SET status='cancelled',version=version+1 WHERE business_id=? AND id=?")
          .bind(businessId,'unmatched-'+index),
        db.prepare("INSERT INTO appointment_events SELECT business_id,id,version,status,NULL,CAST(unixepoch('subsec')*1000 AS INTEGER)"
          +" FROM appointments WHERE business_id=? AND id=?").bind(businessId,'unmatched-'+index),
      ])
    }
    const late=await makeBooking(7200000)
    expect((await post(owner.request,base+'/appointments/'+late.id,{operation:'cancel'})).status()).toBe(200)
    const lateKey=secret()
    const lateGuest=await body<{id:string}>(await post(owner.request,'/public/'+slug+'/booking/waitlist',{
      branchId:'main',serviceId:svc.id,customerName:'Synthetic later candidate',guestKey:lateKey,consent:true,
    },key()),201)
    expect((await post(owner.request,jobs)).status()).toBe(200)
    const cursor=await db.prepare('SELECT appointment_id FROM waitlist_scan_cursor WHERE business_id=?').bind(businessId).first<string>('appointment_id')
    expect(cursor).toBe('unmatched-11')
    expect((await post(owner.request,jobs)).status()).toBe(200)
    const selected=await db.prepare('SELECT waitlist_id FROM booking_waitlist_offers WHERE business_id=? AND cancelled_id=?').bind(businessId,late.id).first<string>('waitlist_id')
    expect(selected).toBe(enrolled.id)
    expect(selected).not.toBe(lateGuest.id)
    const withdraw=()=>owner.request.post(offerPath+'/withdraw',{headers:{Origin:'http://localhost:8793','X-Booking-Key':guestKey},data:{}})
    expect((await withdraw()).status()).toBe(200)
    expect((await withdraw()).status()).toBe(200)
    const rejected=await owner.request.post(offerPath,{headers:{Origin:'http://localhost:8793','X-Booking-Key':guestKey,...key()},
      data:{offerId:late.id,answers:[]}})
    expect(rejected.status()).toBe(404)
    expect(await readOffers()).toMatchObject({withdrawn:true,offers:[]})
    expect((await post(owner.request,jobs)).status()).toBe(200)
    expect((await post(owner.request,jobs)).status()).toBe(200)
    expect(await db.prepare('SELECT waitlist_id FROM booking_waitlist_offers WHERE business_id=? AND cancelled_id=?').bind(businessId,late.id).first('waitlist_id')).toBe(lateGuest.id)
  } finally {await owner.context.close()}
})

async function stateJobPast(owner:Awaited<ReturnType<typeof device>>,appointment:string) {
  const response=await owner.request.post('/api/_phase2-controls',{headers:{Origin:'http://localhost:8793'},
    data:{action:'expireSyntheticArrival',value:appointment}})
  expect(response.status()).toBe(204)
}

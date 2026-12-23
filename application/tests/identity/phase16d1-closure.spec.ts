import { expect, test } from './isolated'
import type { APIResponse } from '@playwright/test'
import { body, device, get, onboard, post, profile, put, signup, uniqueSlug } from './helpers'

const secret=()=>Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
const idempotency=()=>({'Idempotency-Key':crypto.randomUUID()})
function meter(name:string,response:APIResponse) {
  const headers=response.headers()
  const [statements,metadataStatements,rowsRead,rowsWritten]=(headers['x-local-d1-usage']??'').split(',').map(Number)
  console.log(JSON.stringify({case:name,workerRequests:1,statements,metadataStatements,rowsRead,rowsWritten,
    bindingCalls:Number(headers['x-local-d1-binding-calls']),status:response.status()}))
  return response
}

test('Phase 16D.1 Workerd closes visit authority and renews terminal requests',async({browser,isolatedIdentity:db},testInfo)=>{
  const owner=await device(browser,'synthetic-owner'),customer=await device(browser,'synthetic-customer')
  try{
    await signup(owner);await signup(customer)
    const slug=uniqueSlug(),{businessId}=await onboard(owner,'Synthetic closure',slug)
    const workspace='/workspaces/'+businessId,pub='/public/'+slug+'/booking'
    expect((await put(owner.request,workspace+'/profile',{...profile('Synthetic closure',slug),published:true})).status()).toBe(204)
    const {id:staffId}=await body<{id:string}>(await post(owner.request,workspace+'/operations',{
      kind:'staff',name:'Synthetic provider',active:true,designation:'',bio:'',skills:[],specialisations:[],userId:null,branchIds:['main'],
    }))
    const {id:serviceId}=await body<{id:string}>(await post(owner.request,workspace+'/operations',{
      kind:'service',name:'Synthetic service',description:'',categoryId:null,mode:'appointment',durationMinutes:30,beforeMinutes:0,
      afterMinutes:0,noticeMinutes:0,advanceMinutes:43200,dailyLimit:null,priceMinor:0,currency:'INR',instructions:'',
      questions:[],branchIds:['main'],staffIds:[staffId],active:true,
    }))
    const week=Array.from({length:7},(_,weekday)=>({weekday,startMinute:540,endMinute:1020}))
    for(const [scope,scopeId] of [['business',''],['branch','main'],['staff',staffId]]) {
      expect((await post(owner.request,workspace+'/operations',{kind:'schedule',scope,scopeId,week,overrides:[],blocked:[]})).status()).toBe(200)
    }
    const from=Math.ceil(Date.now()/86400000)*86400000+86400000
    const slotsPath=workspace+'/booking/slots?'+new URLSearchParams({branchId:'main',serviceId,staffId,from:String(from),to:String(from+86400000)})
    const {slots}=await body<{slots:{start:number}[]}>(await get(owner.request,slotsPath))
    expect(slots.length).toBeGreaterThan(5)
    const starts=Array.from({length:5},(_,index)=>slots.find(slot=>slot.start>=slots[0]!.start+index*3600000)!.start)
    const guestKey=secret(),baseBooking={branchId:'main',staffId,serviceId,answers:[]}
    const {id:visit}=await body<{id:string}>(await post(owner.request,workspace+'/appointments',{
      ...baseBooking,start:starts[0],guestKey,customerName:'Synthetic beneficiary',
    },idempotency()),201)
    const staffVisit=workspace+'/appointments/'+visit,guestVisit='/guest/appointments/'+visit,headers={'X-Booking-Key':guestKey}
    const request=async(path:string)=>customer.request.get('/api/v2'+path,{headers})
    await db.batch([
      db.prepare(`INSERT INTO crm_customers(business_id,id,name,contact,notes,tags,communication_preference,archived,version,updated_at)
        VALUES(?,'person','Synthetic beneficiary','','','[]','none',0,1,0)`).bind(businessId),
      db.prepare("INSERT INTO crm_visit_links VALUES(?,'appointment',?,'person',?,NULL,0)").bind(businessId,visit,visit),
    ])

    const admin=workspace+'/family-customers/main'
    const familyBooking=async(booking:Record<string,unknown>)=>{
      const proof={'X-Conversation-Key':secret()}
      const draft=await body<{id:string;revision:number}>(await post(customer.request,pub+'/conversation',{branchId:'main',locale:'en'},proof),201)
      const path=pub+'/conversation/'+draft.id
      const parsed=await body<{revision:number}>(await post(customer.request,path,{operation:'message',revision:draft.revision,message:'Book an appointment'},proof))
      const review=await body<{revision:number;confirmation:string}>(await post(customer.request,path,{
        operation:'review-booking',revision:parsed.revision,booking,
      },proof))
      return body<{id:string}>(meter('delegated booking',await post(customer.request,path,{operation:'confirm-booking',...review,booking},proof)))
    }
    const offer=(mayCancel:boolean)=>post(owner.request,admin,{operation:'invite',loginName:customer.handle,
      beneficiaryId:'person',hours:24,mayCancel,mayReschedule:false})
    const invited=await body<{id:string;code:string}>(meter('family invitation',await offer(false)))
    await body(await post(customer.request,guestVisit+'/family-customer',{code:invited.code,accept:true},headers))
    const sponsorKey=secret()
    const booking={...baseBooking,start:starts[1],guestKey:sponsorKey,dependentGrantId:invited.id}
    const dependent=await familyBooking(booking)
    const sponsorPath='/guest/appointments/'+dependent.id,sponsorHeaders={'X-Booking-Key':sponsorKey}
    for(const operation of ['cancel','reschedule','attendance','check-in']) {
      const response=await post(customer.request,sponsorPath,{operation,start:starts[3],response:'confirmed',revision:1},
        {...sponsorHeaders,...idempotency()})
      expect([404,409]).toContain(response.status())
    }
    for(const ending of ['', '/documents','/finance','/communications']) {
      expect((await customer.request.get('/api/v2'+sponsorPath+ending,{headers:sponsorHeaders})).status()).toBe(404)
    }
    expect((await post(customer.request,'/account/family-appointments/'+dependent.id+'/review',
      {operation:'cancel',revision:1})).status()).toBe(409)
    expect((await request(guestVisit)).status()).toBe(200)
    expect((await get(owner.request,workspace+'/appointments')).status()).toBe(200)
    await body(meter('family revocation',await post(owner.request,admin,{operation:'revoke',id:invited.id})))
    const afterRevoke=await body<unknown[]>(await get(customer.request,'/account/family-appointments'))
    expect(afterRevoke).toEqual([])
    expect((await customer.request.get('/api/v2'+sponsorPath,{headers:sponsorHeaders})).status()).toBe(404)

    const manager=await body<{id:string;code:string}>(await offer(true))
    await body(await post(customer.request,guestVisit+'/family-customer',{code:manager.code,accept:true},headers))
    const managed=await familyBooking({...baseBooking,start:starts[2],guestKey:secret(),dependentGrantId:manager.id})
    const familyReview='/account/family-appointments/'+managed.id
    expect((await post(customer.request,familyReview+'/review',{operation:'reschedule',start:starts[3],revision:1})).status()).toBe(409)
    const cancel={operation:'cancel',revision:1}
    const checked=await body<{action:string}>(await post(customer.request,familyReview+'/review',cancel),201)
    await body(meter('delegated cancellation',await post(customer.request,familyReview+'/confirm',{...checked,...cancel})))
    await body(await post(customer.request,familyReview+'/confirm',{...checked,...cancel}))
    expect(await db.prepare("SELECT count(*) AS n FROM appointment_events WHERE appointment_id=? AND status='cancelled'")
      .bind(managed.id).first<number>('n')).toBe(1)

    const doc=await body<{id:string}>(await post(owner.request,staffVisit+'/documents',{operation:'create',category:'collection'}))
    await body(await post(owner.request,staffVisit+'/documents',{operation:'available',documentId:doc.id,revision:1}))
    const access=()=>post(customer.request,guestVisit+'/documents/access',{documentId:doc.id,revision:2},headers)
    const competing=await Promise.all([access(),access()])
    expect(competing.map(result=>result.status()).sort()).toEqual([202,409])
    const first=await db.prepare('SELECT id FROM visit_document_intents WHERE appointment_id=?').bind(visit).first<string>('id')
    expect(first).toBeTruthy()
    await db.prepare("UPDATE visit_document_intents SET state='denied' WHERE id=?").bind(first).run()
    expect(meter('document renewal',await access()).status()).toBe(202)
    const active=await db.prepare("SELECT id FROM visit_document_intents WHERE appointment_id=? AND state='requested'").bind(visit).first<string>('id')
    await body(await post(owner.request,staffVisit+'/documents/access',{intentId:active,state:'authorized'}))
    await body(await post(owner.request,staffVisit+'/documents/access',{intentId:active,state:'revoked'}))
    expect((await access()).status()).toBe(202)

    const makeHandoff=()=>post(customer.request,guestVisit+'/handoff',{reason:'booking',consent:true},headers)
    const handoffs=await Promise.all([makeHandoff(),makeHandoff()])
    expect(handoffs.map(result=>result.status()).sort()).toEqual([200,409])
    const firstHandoff=await body<{requestId:string;state:string}>(handoffs.find(result=>result.ok())!)
    await body(await post(customer.request,guestVisit+'/handoff',{operation:'revoke',requestId:firstHandoff.requestId},headers))
    const secondHandoff=await body<{requestId:string;state:string}>(meter('handoff renewal',await makeHandoff()))
    expect(secondHandoff.requestId).not.toBe(firstHandoff.requestId)
    const action={requestId:secondHandoff.requestId,visitId:visit}
    await body(await post(owner.request,workspace+'/handoffs/main',{...action,operation:'acknowledged',revision:1}))
    await body(await post(owner.request,workspace+'/handoffs/main',{...action,operation:'resolved',revision:2}))
    expect((await makeHandoff()).status()).toBe(200)

    const conversationKey=secret(),conversationHeaders={'X-Conversation-Key':conversationKey}
    const draft=await body<{id:string;revision:number}>(await post(customer.request,pub+'/conversation',
      {branchId:'main',locale:'hi'},conversationHeaders),201)
    const conversation=pub+'/conversation/'+draft.id
    const parsed=await body<{revision:number;selection:{dateIssue:string}}>(meter('multilingual turn',await post(customer.request,conversation,
      {operation:'message',revision:draft.revision,message:'Kal appointment chahiye'},conversationHeaders)))
    expect(parsed.selection.dateIssue).toBe('ambiguous')
    expect((await post(customer.request,conversation,{operation:'message',revision:draft.revision,message:'Check availability'},conversationHeaders)).status()).toBe(409)
    expect((await owner.request.get('/api/v2'+conversation,{headers:conversationHeaders})).status()).toBe(404)
    expect(meter('conversation resume',await customer.request.get('/api/v2'+conversation,{headers:conversationHeaders})).status()).toBe(200)
    const beforeBooking=await body<{handoff:{id:string;state:string}}>(await post(customer.request,conversation,
      {operation:'handoff',revision:parsed.revision,consent:true},conversationHeaders))
    expect(beforeBooking.handoff.state).toBe('pending')
    await body(await post(owner.request,workspace+'/conversation-handoffs/main',{id:beforeBooking.handoff.id,revision:1,state:'acknowledged'}))
    const ordinary={...baseBooking,start:starts[4],guestKey:secret(),customerName:'Synthetic reviewed customer'}
    const review=await body<{revision:number;confirmation:string}>(await post(customer.request,conversation,{
      operation:'review-booking',revision:parsed.revision,booking:ordinary,
    },conversationHeaders))
    await body(meter('conversation booking confirmation',await post(customer.request,conversation,{
      operation:'confirm-booking',...review,booking:ordinary,
    },conversationHeaders)))
    await body(await post(customer.request,conversation,{operation:'confirm-booking',...review,booking:ordinary},conversationHeaders))
    expect(await db.prepare("SELECT count(*) AS n FROM appointments WHERE business_id=? AND customer_name='Synthetic reviewed customer'")
      .bind(businessId).first<number>('n')).toBe(1)
    const reviewPath=workspace+'/review-destination/main'
    expect((await put(owner.request,reviewPath,{revision:0,enabled:true,destination:'https://www.google.com@invalid.example/maps?cid=42'})).status()).toBe(400)
    const approved='https://www.google.com/maps?cid=42'
    const configured=await body<{revision:number}>(meter('review destination configuration',
      await put(owner.request,reviewPath,{revision:0,enabled:true,destination:approved})))
    expect(configured.revision).toBe(1)
    expect((await put(owner.request,reviewPath,{revision:0,enabled:false,destination:approved})).status()).toBe(409)
    for(const phase of ['confirmed','checked-in','waiting','serving','completed']) {
      await db.prepare("UPDATE appointments SET status=?,version=version+1 WHERE business_id=? AND id=?")
        .bind(phase,businessId,visit).run()
    }
    await body(await put(customer.request,guestVisit+'/communications',{enabled:true},headers))
    const destination=await body<{destination:string}>(meter('review destination presentation',
      await post(customer.request,guestVisit+'/care',{operation:'review-open',revision:1},headers)))
    expect(destination.destination).toBe(approved)
    await body(await put(owner.request,reviewPath,{revision:1,enabled:false}))
    expect((await post(customer.request,guestVisit+'/care',{operation:'review-open',revision:1},headers)).status()).toBe(409)
    expect(meter('retention preview',await get(owner.request,workspace+'/retention/main')).status()).toBe(200)

    await body(await post(owner.request,workspace+'/booking-policy',
      {branchId:'main',approval:'automatic',cancellationNotice:0,reschedulingNotice:0}))
    const page=customer.page
    await page.setViewportSize({width:390,height:844})
    await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'})
    await page.goto('/appointment/'+visit+'#key='+guestKey)
    const followup=page.getByText('Follow-up and feedback',{exact:true})
    await followup.focus()
    await expect(followup).toBeFocused()
    await page.keyboard.press('Enter')
    const rebook=page.getByRole('link',{name:'Check availability for a new visit'})
    await expect(rebook).toBeVisible()
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true)
    await expect(page.locator('html')).toHaveAttribute('data-appearance','dark')
    await rebook.evaluate(element=>element.scrollIntoView({block:'center'}))
    await page.screenshot({path:testInfo.outputPath('rebooking-mobile-dark.png'),animations:'disabled'})
    await rebook.click()
    await expect(page.getByRole('combobox',{name:'Booking branch'})).toHaveValue('main')
    await expect(page.getByRole('combobox',{name:'Booking service'})).toHaveValue(serviceId)
    await page.getByLabel(/^Appointment date/).fill(new Date(from).toISOString().slice(0,10))
    await page.getByRole('button',{name:'Show available times'}).click()
    const firstSlot=page.locator('input[name=booking-time]').first()
    await firstSlot.check()
    const selected=Number((await firstSlot.inputValue()).split(':').at(-1))
    await page.getByLabel('Customer name',{exact:true}).fill('Synthetic rebooked visitor')
    await page.getByRole('button',{name:'Review booking'}).click()
    const confirmBooking=page.getByRole('button',{name:'Confirm booking'})
    await confirmBooking.click()
    await expect(page.getByText('Ready for confirmation',{exact:true})).toBeVisible()
    await page.setViewportSize({width:1440,height:1000})
    await page.emulateMedia({colorScheme:'light',reducedMotion:'reduce'})
    await expect(page.locator('html')).toHaveAttribute('data-appearance','light')
    await confirmBooking.evaluate(element=>element.scrollIntoView({block:'center'}))
    await page.screenshot({path:testInfo.outputPath('rebooking-desktop-light.png'),animations:'disabled'})
    await body(await post(owner.request,workspace+'/appointments',
      {...baseBooking,start:selected,guestKey:secret(),customerName:'Synthetic competing visitor'},idempotency()),201)
    await confirmBooking.click()
    await expect(page.getByRole('button',{name:'Show available times'})).toBeVisible()
    const rebooked=()=>db.prepare("SELECT count(*) AS n FROM appointments WHERE business_id=? AND customer_name='Synthetic rebooked visitor' AND status='confirmed'")
      .bind(businessId).first<number>('n')
    expect(await rebooked()).toBe(0)
    await page.getByRole('button',{name:'Show available times'}).click()
    await page.locator('input[name=booking-time]').first().check()
    await page.getByRole('button',{name:'Review booking'}).click()
    await confirmBooking.click()
    await expect(page.getByText('Ready for confirmation',{exact:true})).toBeVisible()
    await page.setViewportSize({width:768,height:1024})
    await page.emulateMedia({colorScheme:'no-preference',reducedMotion:'reduce'})
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true)
    await confirmBooking.evaluate(element=>element.scrollIntoView({block:'center'}))
    await page.screenshot({path:testInfo.outputPath('rebooking-tablet-system.png'),animations:'disabled'})
    await confirmBooking.focus()
    await expect(confirmBooking).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByText('Appointment saved.',{exact:true})).toBeVisible()
    expect(await rebooked()).toBe(1)
  } finally {await owner.context.close();await customer.context.close()}
})

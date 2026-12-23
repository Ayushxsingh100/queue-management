import { expect, test } from './isolated'
import { body, device, get, measure, onboard, origin, post, profile, put, signup, uniqueSlug } from './helpers'

const secret=()=>Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
type Draft={id:string;revision:number;state:string;selection:{intent?:string;dateIssue?:string}}

test('saved multilingual turns bind booking review and finish native visit actions',async({browser,isolatedIdentity:db},testInfo)=>{
  const owner=await device(browser,'synthetic-assistant')
  const guest=await browser.newContext({baseURL:origin,viewport:{width:390,height:844}})
  try {
    await signup(owner)
    const slug=uniqueSlug()
    const {businessId}=await onboard(owner,'Synthetic assistant journeys',slug)
    const workspace='/workspaces/'+businessId,publicBooking='/public/'+slug+'/booking'
    expect((await put(owner.request,workspace+'/profile',{...profile('Synthetic journeys',slug),published:true})).status()).toBe(204)
    expect((await post(owner.request,workspace+'/operations',{kind:'branch',id:'main',version:1,name:'Main branch',
      address:'',contact:'',timeZone:'Asia/Kolkata',active:true,isDefault:true})).status()).toBe(200)
    const {id:staffId}=await body<{id:string}>(await post(owner.request,workspace+'/operations',{
      kind:'staff',name:'Synthetic provider',active:true,designation:'',bio:'',skills:[],specialisations:[],userId:null,branchIds:['main'],
    }))
    const {id:serviceId}=await body<{id:string}>(await post(owner.request,workspace+'/operations',{
      kind:'service',name:'Consultation',description:'',categoryId:null,mode:'appointment',durationMinutes:30,noticeMinutes:0,
      beforeMinutes:0,afterMinutes:0,advanceMinutes:43200,dailyLimit:null,priceMinor:0,currency:'INR',instructions:'',
      questions:[],branchIds:['main'],staffIds:[staffId],active:true,
    }))
    const week=Array.from({length:7},(_,weekday)=>({weekday,startMinute:540,endMinute:1020}))
    for(const [scope,scopeId] of [['business',''],['branch','main'],['staff',staffId]]) {
      expect((await post(owner.request,workspace+'/operations',{kind:'schedule',scope,scopeId,week,overrides:[],blocked:[]})).status()).toBe(200)
    }
    await body(await post(owner.request,workspace+'/booking-policy',
      {branchId:'main',approval:'automatic',cancellationNotice:0,reschedulingNotice:0}))
    const proof={'X-Conversation-Key':secret()}
    const created=await body<Draft>(await post(guest.request,publicBooking+'/conversation',{locale:'hi',branchId:'main'},proof),201)
    const draftPath=publicBooking+'/conversation/'+created.id
    const turn=async(revision:number,message:string)=>body<Draft>(await post(guest.request,draftPath,{operation:'message',revision,message},proof))
    const cancel=await turn(created.revision,'मेरी अपॉइंटमेंट रद्द कर दो।')
    expect(cancel.selection.intent).toBe('cancel')
    const handoff=await body<{handoff:{id:string}}>(await post(guest.request,draftPath,
      {operation:'handoff',revision:cancel.revision,consent:true},proof))
    const move=await turn(cancel.revision,'Meri appointment Friday ko shift kar do.')
    expect(move.selection.intent).toBe('reschedule')
    const inbox=await body<{id:string;intent:string}[]>(await get(owner.request,workspace+'/conversation-handoffs/main'))
    expect(inbox.find(row=>row.id===handoff.handoff.id)?.intent).toBe('cancel')
    const startOfSearch=Math.ceil(Date.now()/86400000)*86400000+86400000
    const {slots}=await body<{slots:{start:number}[]}>(await get(owner.request,workspace+'/booking/slots?'+
      new URLSearchParams({branchId:'main',serviceId,staffId,from:String(startOfSearch),to:String(startOfSearch+86400000)})))
    const booking={branchId:'main',serviceId,staffId,start:slots[0]!.start,guestKey:secret(),customerName:'Synthetic visitor'}
    const moved=await guest.request.get('/api/v2'+draftPath,{headers:proof})
    expect((await body<Draft>(moved)).selection.intent).toBe('reschedule')
    expect((await post(guest.request,draftPath,{operation:'review-booking',revision:move.revision,booking},proof)).status()).toBe(409)
    const hindi=await turn(move.revision,'कल की अपॉइंटमेंट बुक करनी है।')
    expect(hindi).toMatchObject({state:'clarify',selection:{intent:'booking',dateIssue:'ambiguous'}})
    const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(booking.start)
    const selected=await body<Draft>(await post(guest.request,draftPath,
      {operation:'selection',revision:hindi.revision,serviceId,staffId,date:day},proof))
    const reviewResponse=await post(guest.request,draftPath,{operation:'review-booking',revision:selected.revision,booking},proof)
    expect(reviewResponse.ok()).toBeTruthy()
    const review=await body<{revision:number;confirmation:string}>(reviewResponse)
    const bookedResponse=await post(guest.request,draftPath,{operation:'confirm-booking',...review,booking},proof)
    measure('Phase 16D.2 reviewed booking',bookedResponse)
    const booked=await body<{id:string}>(bookedResponse)
    const replay=await body<{id:string}>(await post(guest.request,draftPath,{operation:'confirm-booking',...review,booking},proof))
    expect(replay.id).toBe(booked.id)
    const appointment='/guest/appointments/'+booked.id
    const bookingHeaders={'X-Booking-Key':booking.guestKey}
    const current=await body<{version:number;timeZone:string}>(await guest.request.get('/api/v2'+appointment,{headers:bookingHeaders}))
    const replacement=slots.find(slot=>slot.start>=booking.start+3600000)!.start
    const proposed={operation:'reschedule',revision:current.version,start:replacement}
    const action=await body<{action:string}>(await post(guest.request,appointment+'/assistant/review',proposed,bookingHeaders))
    const change=await post(guest.request,appointment+'/assistant/confirm',{...proposed,...action},bookingHeaders)
    measure('Phase 16D.2 guest reschedule',change)
    const receipt=await body<{revision:number}>(change)
    expect(receipt.revision).toBe(current.version+1)
    const duplicate=await body<{revision:number}>(await post(guest.request,appointment+'/assistant/confirm',{...proposed,...action},bookingHeaders))
    expect(duplicate).toEqual(receipt)
    const page=await guest.newPage()
    await page.goto('/profile/'+slug)
    await page.getByText('Use the booking assistant',{exact:true}).press('Enter')
    const assistant=page.getByLabel('Booking assistant',{exact:true})
    const request=assistant.getByLabel('Your booking request')
    await request.fill('Cancel my appointment.')
    await assistant.getByRole('button',{name:'Interpret request'}).press('Enter')
    await assistant.getByRole('button',{name:'Save conversation'}).press('Enter')
    await expect(assistant.getByRole('status')).toContainText('Conversation ready.')
    await page.reload()
    await page.getByText('Use the booking assistant',{exact:true}).press('Enter')
    await assistant.getByRole('button',{name:'Resume saved conversation'}).press('Enter')
    await assistant.getByLabel('Private appointment link').fill('/appointment/'+booked.id+'#key='+booking.guestKey)
    await assistant.getByRole('button',{name:'Open private appointment'}).press('Enter')
    const dialog=page.getByRole('dialog',{name:'Review cancellation'})
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('button',{name:'Close dialog'})).toBeFocused()
    for(const [width,theme] of [[390,'dark'],[768,'no-preference'],[1440,'light']] as const) {
      await page.setViewportSize({width,height:900})
      await page.emulateMedia({colorScheme:theme})
      expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      await page.screenshot({path:testInfo.outputPath('review-'+width+'.png'),animations:'disabled'})
    }
    await dialog.getByRole('button',{name:'Confirm cancellation'}).press('Enter')
    await expect(page.getByRole('status').filter({hasText:'Cancellation confirmed.'})).toBeVisible()
    const stored=await db.prepare('SELECT structured FROM assistant_conversation_drafts WHERE business_id=? AND id=?')
      .bind(businessId,created.id).first<{structured:string}>()
    expect(stored?.structured).not.toContain('Synthetic visitor')
    expect(stored?.structured).not.toContain(booking.guestKey)

    const historyProof=secret()
    const {id:historyVisit}=await body<{id:string}>(await post(owner.request,workspace+'/appointments',
      {...booking,guestKey:historyProof},{'Idempotency-Key':crypto.randomUUID()}),201)
    for(const phase of ['checked-in','waiting','serving','completed']) {
      await db.prepare('UPDATE appointments SET status=?,version=version+1 WHERE business_id=? AND id=?')
        .bind(phase,businessId,historyVisit).run()
    }
    const rebookDraft=await body<Draft>(await post(guest.request,publicBooking+'/conversation',{locale:'hinglish',branchId:'main'},proof),201)
    const rebookPath=publicBooking+'/conversation/'+rebookDraft.id
    const rebookTurn=await body<Draft>(await post(guest.request,rebookPath,
      {operation:'message',revision:rebookDraft.revision,message:'Kal doctor ki appointment chahiye.'},proof))
    expect(rebookTurn.selection.dateIssue).toBe('ambiguous')
    const rebookSelection=await body<Draft>(await post(guest.request,rebookPath,
      {operation:'selection',revision:rebookTurn.revision,serviceId,staffId,date:day},proof))
    const replacementBooking={...booking,start:replacement,guestKey:secret(),customerName:'Synthetic return booking'}
    const rebookOperation={operation:'review-booking',revision:rebookSelection.revision,booking:replacementBooking,historyVisit,historyProof}
    const reviewed=await body<{revision:number;confirmation:string}>(await post(guest.request,rebookPath,rebookOperation,proof))
    const commit={...rebookOperation,...reviewed,operation:'confirm-booking'}
    const denied=await post(guest.request,rebookPath,{...commit,historyProof:secret()},proof)
    expect(denied.status()).toBe(409)
    const rebooked=await post(guest.request,rebookPath,commit,proof)
    measure('Phase 16D.2 verified rebooking',rebooked)
    const newVisit=await body<{id:string}>(rebooked)
    expect(newVisit.id).not.toBe(historyVisit)
    expect((await body<{id:string}>(await post(guest.request,rebookPath,commit,proof))).id).toBe(newVisit.id)
  } finally {await Promise.allSettled([guest.close(),owner.context.close()])}
})

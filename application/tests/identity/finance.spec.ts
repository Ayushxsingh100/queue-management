import { expect, test } from './isolated'
import { body, device, get, measure, onboard, post, profile, properties, put, signin, signup, state, uniqueSlug } from './helpers'

test('synthetic browser journey records claims, receipts, invoices, refunds and a trial', async ({ browser, isolatedIdentity }) => {
  const owner=await device(browser,'finance-owner')
  const customer=await browser.newContext({baseURL:'http://localhost:8793'})
  try {
    await signup(owner)
    const slug=uniqueSlug()
    const { businessId }=await onboard(owner,'Synthetic Finance Studio',slug)
    await state(owner.request,'enableSyntheticDemoBilling',businessId)
    const workspace='/workspaces/'+businessId
    expect((await put(owner.request,workspace+'/profile',{...profile('Synthetic Finance Studio',slug),timezone:'UTC',published:true})).status()).toBe(204)
    const operations=workspace+'/operations'
    expect((await post(owner.request,operations,{kind:'branch',id:'main',version:1,name:'Main branch',address:'',
      contact:'',timeZone:'UTC',active:true,isDefault:true})).status()).toBe(200)
    const {id:staffId}=await body<{id:string}>(await post(owner.request,operations,{
      kind:'staff',name:'Synthetic provider',active:true,designation:'',bio:'',skills:[],specialisations:[],userId:null,branchIds:['main'],
    }))
    const {id:serviceId}=await body<{id:string}>(await post(owner.request,operations,{
      kind:'service',name:'Synthetic service',description:'',categoryId:null,mode:'appointment',durationMinutes:30,
      beforeMinutes:0,afterMinutes:0,dailyLimit:null,noticeMinutes:0,advanceMinutes:43200,currency:'INR',
      priceMinor:10000,instructions:'',questions:[],branchIds:['main'],staffIds:[staffId],active:true,
    }))
    const week=Array.from({length:7},(_,weekday)=>({weekday,startMinute:540,endMinute:1080}))
    for (const [scope,scopeId] of [['business',''],['branch','main'],['staff',staffId]]) {
      expect((await post(owner.request,operations,{kind:'schedule',scope,scopeId,week,overrides:[],blocked:[]})).status()).toBe(200)
    }

    const merchant=owner.page
    const viewer=await customer.newPage()
    merchant.setDefaultTimeout(10000)
    viewer.setDefaultTimeout(10000)
    for (const page of [merchant,viewer]) page.on('response',response=>{
      if (!response.ok() || !/\/finance(?:\/|$)|\/payment$|booking\/appointments$/.test(new URL(response.url()).pathname)) return
      if (response.request().method()==='POST') {
        const data=response.request().postDataJSON() as {action?:string;state?:string;stage?:string}
        measure('Phase 9 '+[data.action??data.stage??'booking-or-guest-claim',data.state].filter(Boolean).join(' '),response)
      } else if (response.url().includes('/report?')) measure('Phase 9 report',response)
    })
    merchant.on('dialog',dialog=>void dialog.accept())
    await merchant.goto('/workspace')
    await merchant.getByRole('button',{name:'Finance',exact:true}).click()
    await merchant.getByRole('button',{name:'Payment settings'}).click()
    await merchant.getByLabel('Synthetic UPI address').fill('demo-studio@sandbox.invalid')
    await merchant.getByLabel('Destination change reason').fill('Configure the synthetic exercise')
    await merchant.getByRole('button',{name:'Save payment destination'}).click()
    await expect(merchant.getByText('Financial record saved.')).toBeVisible()
    await merchant.getByRole('combobox',{name:'Service',exact:true}).selectOption(serviceId)
    await merchant.getByRole('combobox',{name:'Payment mode'}).selectOption('advance')
    await merchant.getByLabel('Advance amount (paise)').fill('5000')
    await merchant.getByLabel('Policy change reason').fill('Set the synthetic advance')
    const policyResponse=merchant.waitForResponse(r=>r.ok() && r.request().method()==='POST' && r.url().endsWith('/finance'))
    await merchant.getByRole('button',{name:'Save service payment policy'}).click()
    await policyResponse

    await viewer.goto('/profile/'+slug)
    const form=viewer.getByRole('region',{name:'Book an appointment'})
    await form.getByRole('combobox',{name:'Booking branch'}).selectOption('main')
    await form.getByRole('combobox',{name:'Booking service'}).selectOption(serviceId)
    await form.getByRole('combobox',{name:'Preferred staff member'}).selectOption(staffId)
    await form.getByLabel('Appointment date (UTC)').fill(new Date(Date.now()+172_800_000).toISOString().slice(0,10))
    await form.getByRole('button',{name:'Show available times'}).click()
    await form.getByRole('radio').first().check()
    await form.getByLabel('Customer name').fill('Synthetic payment visitor')
    const confirmBooking=form.getByRole('button',{name:'Confirm booking'})
    expect(await confirmBooking.evaluate(element => (element as HTMLButtonElement).form?.checkValidity())).toBe(true)
    const eligible = await isolatedIdentity.prepare('SELECT count(*) AS eligible FROM appointment_eligibility WHERE business_id=? AND branch_id=? AND service_id=? AND staff_id=?')
      .bind(businessId,'main',serviceId,staffId).first<number>('eligible')
    const demo = await isolatedIdentity.prepare('SELECT count(*) AS enabled FROM platform_demo_allowlist WHERE business_id=?')
      .bind(businessId).first<number>('enabled')
    const bookingResponse = viewer.waitForResponse(response => response.request().method()==='POST' &&
      new URL(response.url()).pathname.endsWith('/booking/appointments'))
    await confirmBooking.click()
    const booked = await bookingResponse
    const outcome = await booked.json() as {id?:string;error?:{code?:string}}
    const committed = await isolatedIdentity.prepare('SELECT count(*) AS committed FROM appointments WHERE business_id=? AND service_id=?')
      .bind(businessId,serviceId).first<number>('committed')
    console.log(JSON.stringify({case:'finance booking',status:booked.status(),code:outcome.error?.code??null,validForm:true,eligible,demo,committed}))
    expect({status:booked.status(),eligible,demo,committed}).toEqual({status:201,eligible:1,demo:1,committed:1})
    const manage=form.getByRole('link',{name:'Manage appointment'})
    await expect(manage).toBeVisible()
    const href=await manage.getAttribute('href')
    const appointmentId=href?.split('#')[0]?.split('/').at(-1)
    const guestKey=new URLSearchParams(href?.split('#')[1]).get('key')
    if (!appointmentId || !guestKey) throw new Error('Missing synthetic appointment link')
    await manage.click()
    const instructions=viewer.getByRole('region',{name:'Payment instructions'})
    await expect(instructions).toBeVisible()
    await instructions.getByText('Show synthetic UPI QR').click()
    await expect(instructions.getByText('demo-studio@sandbox.invalid')).toBeVisible()
    await instructions.getByLabel('Claimed amount (paise)').fill('5000')
    await instructions.getByLabel('Synthetic reference').fill('DEMO-TRANSACTION-1')
    await instructions.getByRole('button',{name:'Submit payment claim'}).click()
    await expect(instructions.getByText('Claim submitted for merchant review.')).toBeVisible()
    await expect(instructions.getByText('₹100.00')).toBeVisible()
    expect((await customer.request.get('/api/v2/guest/appointments/'+appointmentId+'/payment')).status()).toBe(404)
    const retryKey=crypto.randomUUID()
    const claimPath='/guest/appointments/'+appointmentId+'/payment'
    const claim={method:'bank',amount:100,reference:'DEMO-CONCURRENT-CLAIM'}
    const extra={'Idempotency-Key':retryKey,'X-Booking-Key':guestKey}
    const duplicate=await Promise.all([customer.request,owner.request].map(request=>post(request,claimPath,claim,extra)))
    const results=await Promise.all(duplicate.map(response=>body<{id:string;replayed:boolean}>(response)))
    expect(results[0]?.id).toBe(results[1]?.id)
    expect(results.map(result=>result.replayed).sort()).toEqual([false,true])
    expect((await post(customer.request,claimPath,{...claim,amount:101},extra)).status()).toBe(409)

    await merchant.getByRole('button',{name:'Payment records'}).click()
    await merchant.getByRole('button',{name:/Synthetic payment visitor/}).click()
    const evidence=merchant.getByRole('article').filter({hasText:'DEMO-TRANSACTION-1'})
    await evidence.getByRole('combobox',{name:'Evidence decision'}).selectOption('merchant-acknowledged')
    await evidence.getByLabel('Reconciliation reason').fill('Reviewed the synthetic reference')
    await evidence.getByRole('button',{name:'Save reconciliation'}).click()
    await expect(merchant.getByText(/customer claim · merchant acknowledged/)).toBeVisible()

    await merchant.getByRole('button',{name:'Invoices',exact:true}).click()
    await expect(merchant.getByLabel('Obligation identifier')).toHaveValue('a-'+appointmentId)
    await merchant.getByLabel('Invoice draft reason').fill('Draft from immutable booking price')
    const draftResponse=merchant.waitForResponse(r=>r.request().method()==='POST' && r.url().endsWith('/finance/invoices'))
    await merchant.getByRole('button',{name:'Save invoice draft'}).click()
    const draft=await draftResponse
    expect(draft.status(),await draft.text()).toBe(200)
    await merchant.getByRole('button',{name:/Draft for/}).click()
    await merchant.getByLabel('Invoice issuance reason').fill('Issue the synthetic document')
    await merchant.getByRole('button',{name:'Issue synthetic invoice'}).click()
    await merchant.getByRole('button',{name:/Invoice 1 ·/}).click()
    await expect(merchant.getByRole('button',{name:'Print or save as PDF'})).toBeVisible()

    await merchant.getByRole('button',{name:'Payment records'}).click()
    await merchant.getByLabel('Refund amount (paise)').fill('2000')
    await merchant.getByLabel('Refund request reason').fill('Synthetic partial refund request')
    await merchant.getByRole('button',{name:'Request synthetic refund'}).click()
    for (const step of ['under-review','approved','external-pending','merchant-recorded']) {
      await merchant.getByRole('combobox',{name:'Refund decision',exact:true}).selectOption(step)
      await merchant.getByLabel('Refund decision reason').fill('Synthetic '+step)
      if (step==='merchant-recorded') await merchant.getByLabel('Synthetic refund reference').fill('DEMO-REFUND-1')
      const response=merchant.waitForResponse(r=>r.ok() && r.request().method()==='POST' && r.url().endsWith('/finance'))
      await merchant.getByRole('button',{name:'Save refund decision'}).click()
      await response
      await expect(merchant.getByText('₹20.00 · '+step.replaceAll('-',' '),{exact:true})).toBeVisible()
    }
    await merchant.getByRole('button',{name:'Subscription',exact:true}).click()
    await merchant.getByText('Create a demo plan',{exact:true}).click()
    await merchant.getByLabel('Plan identifier').fill('demo-local')
    await merchant.getByLabel('Display name').fill('Demo Local')
    await merchant.getByLabel('Plan description').fill('Disposable subscription trial')
    await merchant.getByLabel('Plan configuration reason').fill('Test synthetic entitlements')
    await merchant.getByRole('button',{name:'Save demo plan'}).click()
    await merchant.getByRole('combobox',{name:'Subscription state'}).selectOption('trial')
    await merchant.getByLabel('Subscription change reason').fill('Start the synthetic trial')
    await merchant.getByRole('button',{name:'Save subscription change'}).click()
    await expect(merchant.getByText('Effective status')).toContainText('trial')

    await merchant.getByRole('button',{name:'Financial reporting',exact:true}).click()
    await merchant.getByRole('button',{name:'Apply financial date range'}).click()
    await expect(merchant.getByText('Net recorded receipts',{exact:true}).locator('..')).toContainText('₹30.00')
    const csv=await get(owner.request,workspace+'/finance/branch/main/report?format=csv')
    expect(csv.status()).toBe(200)
    expect(await csv.text()).toContain('"Totals","net","3000","INR minor"')

    const admin=await device(browser,'receipts-admin')
    try {
      await signup(admin)
      const invite=await body<{code:string}>(await post(owner.request,workspace+'/invitations',
        {role:'administrator',recipient:admin.handle}),201)
      expect((await post(admin.request,'/invitations/accept',{code:invite.code,confirmed:true})).status()).toBe(200)
      const roster=await body<{members:{userId:string;loginName:string}[]}>(await get(owner.request,workspace+'/roster'))
      const user=roster.members.find(member=>member.loginName===admin.handle)
      if (!user) throw new Error('Missing synthetic administrator')
      const finance=workspace+'/finance'
      const cash={action:'cash-receipt',target:'a-'+appointmentId,amount:500,reference:'DEMO-RACE-CASH',reason:'Synthetic cash test'}
      const attempt=()=>post(admin.request,finance,cash,{'Idempotency-Key':crypto.randomUUID()})
      expect((await attempt()).status()).toBe(404)
      expect((await post(owner.request,finance,{action:'grant',target:user.userId,branch:'main',capability:'payment.cash',
        reason:'Run the authority race'},{'Idempotency-Key':crypto.randomUUID()})).status()).toBe(200)
      const [recorded,revoked]=await Promise.all([
        attempt(),post(owner.request,workspace+'/members/'+user.userId,{operation:'revoke'}),
      ])
      expect([200,401,404]).toContain(recorded.status())
      expect(revoked.status()).toBe(204)
      expect([401,404]).toContain((await attempt()).status())
      const updated=await body<{totals:{net:number}}>(await get(owner.request,finance+'/branch/main/report'))
      expect(updated.totals.net).toBe(recorded.status()===200?3500:3000)
    } finally {await admin.context.close()}
  } finally {
    await Promise.allSettled([owner.context.close(),customer.close()])
  }
})

test('finance permissions deny operational roles and recheck current authority on replay',async ({browser})=>{
  const owner=await device(browser,'money-owner')
  const admin=await device(browser,'money-admin')
  const reception=await device(browser,'money-reception')
  const employee=await device(browser,'money-employee')
  try {
    for (const actor of [owner,admin,reception,employee]) await signup(actor)
    const {businessId}=await onboard(owner,'Synthetic authority studio',uniqueSlug())
    const workspace='/workspaces/'+businessId
    const finance=workspace+'/finance'
    const branch=finance+'/branch/main'
    for (const [actor,role,branchId] of [
      [admin,'administrator',null],[reception,'receptionist','main'],[employee,'staff','main'],
    ] as const) {
      const invite=await body<{code:string}>(await post(owner.request,workspace+'/invitations',{
        role,branchId,recipient:role==='administrator'?actor.handle:undefined,
      }),201)
      expect((await post(actor.request,'/invitations/accept',{code:invite.code,confirmed:true})).status()).toBe(200)
      expect(await body<string[]>(await get(actor.request,branch+'/capabilities'))).toEqual([])
      expect((await get(actor.request,branch+'/report')).status()).toBe(404)
    }
    const roster=await body<{members:{userId:string;loginName:string}[]}>(await get(owner.request,workspace+'/roster'))
    const id=(handle:string)=>roster.members.find(m=>m.loginName===handle)!.userId
    const grant=(target:string,capability:string)=>({
      action:'grant',target,capability,branch:'main',reason:'Verify a scoped synthetic grant',
    })
    const mutate=(actor:typeof owner,data:unknown,key=crypto.randomUUID())=>
      post(actor.request,finance,data,{'Idempotency-Key':key})
    const adminGrant=grant(id(admin.handle),'report.read')
    expect((await mutate(admin,adminGrant)).status()).toBe(404)
    const key=crypto.randomUUID()
    const first=await body<{id:string;replayed:boolean}>(await mutate(owner,adminGrant,key))
    expect(first.replayed).toBe(false)
    expect(await body(await mutate(owner,adminGrant,key))).toEqual({id:first.id,replayed:true})
    expect((await mutate(owner,{...adminGrant,reason:'Different intent'},key)).status()).toBe(409)
    expect((await get(admin.request,branch+'/report')).status()).toBe(200)
    expect((await get(admin.request,branch+'/report?format=csv')).status()).toBe(404)
    expect((await mutate(owner,grant(id(reception.handle),'payment.cash'))).status()).toBe(200)
    expect(await body<string[]>(await get(reception.request,branch+'/capabilities'))).toEqual(['payment.cash'])
    expect((await get(reception.request,branch)).status()).toBe(404)
    expect((await mutate(owner,grant(id(employee.handle),'payment.cash'))).status()).toBe(404)
    expect((await mutate(employee,{action:'set-destination',address:'demo-staff@sandbox.invalid',reason:'Denied destination'})).status()).toBe(404)
    expect((await mutate(owner,{action:'set-destination',address:'merchant@bank',reason:'Reject any live-looking address'})).status()).toBe(400)
    await state(owner.request,'staleSession',(await properties(owner)).currentSessionId)
    expect((await get(owner.request,finance+'/settings')).status()).toBe(200)
    expect((await mutate(owner,{action:'set-destination',address:'demo-stale@sandbox.invalid',reason:'Require a fresh passkey'})).status()).toBe(403)
    await signin(owner)

    const [beforeRevocation,revoked]=await Promise.all([
      get(admin.request,branch+'/report'),
      post(owner.request,workspace+'/members/'+id(admin.handle),{operation:'revoke'}),
    ])
    expect([200,401,404]).toContain(beforeRevocation.status())
    expect(revoked.status()).toBe(204)
    expect([401,404]).toContain((await get(admin.request,branch+'/report')).status())
    const [,revokeSession]=await Promise.all([
      mutate(owner,{action:'set-destination',address:'demo-race@sandbox.invalid',reason:'Synthetic session race'}),
      post(owner.request,'/account/logout-all'),
    ])
    expect(revokeSession.status()).toBe(204)
    expect((await mutate(owner,{action:'set-destination',address:'demo-retry@sandbox.invalid',reason:'Denied after logout'})).status()).toBe(401)
    await signin(owner)
    expect((await get(owner.request,finance+'/settings')).status()).toBe(200)
  } finally {await Promise.allSettled([owner,admin,reception,employee].map(actor=>actor.context.close()))}
})

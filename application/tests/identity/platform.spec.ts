import { expect,test } from './isolated'
import { body,device,get,headers,onboard,post,profile,properties,put,signin,signup,state,uniqueSlug } from './helpers'

test('platform operator publishes a plan, approves tenant access and protects the boundary',async({browser},testInfo)=>{
  test.setTimeout(100000)
  const operator=await device(browser,'synthetic-platform')
  const owner=await device(browser,'synthetic-tenant')
  const employee=await device(browser,'synthetic-employee')
  try {
    await signup(operator)
    await signup(owner)
    await signup(employee)
    await state(operator.request,'bootstrapSyntheticPlatform',operator.handle)
    await state(operator.request,'bootstrapSyntheticPlatform',operator.handle,409)
    await signin(operator)
    const slug=uniqueSlug()
    const {businessId}=await onboard(owner,'Synthetic platform tenant',slug)
    const workspace='/workspaces/'+businessId
    const key=()=>({'Idempotency-Key':crypto.randomUUID()})
    expect((await get(owner.request,'/platform')).status()).toBe(404)
    expect((await get(employee.request,'/platform')).status()).toBe(404)
    expect((await post(owner.request,'/platform',{action:'pilot',reason:'Denied attempt',maximum:1,open:1})).status()).toBe(404)
    expect((await post(owner.request,workspace+'/finance/subscription',{
      action:'plan',plan:'demo-self',name:'Demo Self',description:'Disallowed self upgrade',interval:'monthly',
      amount:0,trialDays:30,staff:100,branch:100,service:100,booking:100,queue:1,analytics:1,integration:1,reason:'Denied self upgrade',
    },key())).status()).toBe(404)
    expect((await put(owner.request,workspace+'/profile',{...profile('Synthetic platform tenant',slug),timezone:'UTC',published:true})).status()).toBe(204)
    const invite=await body<{code:string}>(await post(owner.request,workspace+'/invitations',{role:'administrator',recipient:employee.handle}),201)
    expect((await post(employee.request,'/invitations/accept',{code:invite.code,confirmed:true})).status()).toBe(200)
    expect((await get(employee.request,'/platform')).status()).toBe(404)

    const admin=operator.page
    admin.setDefaultTimeout(10000)
    admin.on('dialog',dialog=>void dialog.accept())
    await admin.goto('/platform')
    await expect(admin.getByRole('heading',{name:'Platform administration'})).toBeVisible()
    const business=admin.locator('details').filter({hasText:slug})
    await business.locator('summary').click()
    await business.getByLabel('Business action reason').fill('Review synthetic onboarding')
    await business.getByRole('button',{name:'Record business decision'}).click()
    await expect(business.locator('summary')).toContainText('approved')

    await admin.getByText('Create a local draft plan',{exact:true}).click()
    await admin.getByLabel('Commercial plan identifier').fill('local-review')
    await admin.getByLabel('Draft display name').fill('Draft Local Review')
    await admin.getByLabel('Plan description').fill('Local synthetic capacity review')
    await admin.getByLabel('Plan definition reason').fill('Evaluate deterministic test plan')
    await admin.getByRole('button',{name:'Save commercial draft'}).click()
    const plan=admin.locator('details').filter({hasText:'Draft Local Review · v1 · draft'})
    await plan.locator('summary').click()
    await plan.getByLabel('Plan decision reason').fill('Publish isolated catalogue example')
    await plan.getByRole('button',{name:'Publish local plan version'}).click()
    await expect(admin.getByText('Draft Local Review · v1 · published')).toBeVisible()
    const requested=await body<{id:string}>(await post(owner.request,workspace+'/commercial-plans',{
      plan:'local-review',version:1,reason:'Request isolated access',
    },key()))
    expect((await post(owner.request,'/platform',{action:'approve-request',business:businessId,request:requested.id,
      mode:'complimentary',reason:'Invalid owner approval'})).status()).toBe(404)
    await admin.reload()
    const request=admin.locator('details').filter({hasText:'local-review · requested'})
    await request.locator('summary').click()
    await request.getByRole('combobox',{name:'Access type'}).selectOption('complimentary')
    await request.getByLabel('Request decision reason').fill('Approve the synthetic complimentary period')
    await request.getByRole('button',{name:'Record plan request decision'}).click()
    await expect(admin.getByText(/local-review · approved/)).toBeVisible()
    await admin.screenshot({path:testInfo.outputPath('platform-review.png'),animations:'disabled',fullPage:true})
    const tenant=await body<{effective:{effective_state:string;plan_id:string}}>(await get(owner.request,workspace+'/commercial-plans'))
    expect(tenant.effective).toMatchObject({effective_state:'complimentary',plan_id:'local-review'})

    const integrations=workspace+'/integrations'
    const issue=await body<{id:string;credential:string}>(await post(owner.request,integrations,{action:'issue',reason:'Synthetic API read'}))
    const scoped=()=>owner.request.get('/api/v2/integrations/v1/appointments',{headers:{Authorization:'Bearer '+issue.credential}})
    expect((await scoped()).status()).toBe(200)
    expect((await employee.request.get('/api/v2/integrations/v1/appointments')).status()).toBe(404)
    expect((await post(owner.request,integrations,{action:'webhook',mode:'https://example.invalid/',reason:'Reject arbitrary URLs'})).status()).toBe(400)
    expect((await post(owner.request,integrations,{action:'webhook',mode:'mock-accept',reason:'Isolated mock destination'})).status()).toBe(200)
    const tenantPage=owner.page
    await tenantPage.goto('/workspace')
    await tenantPage.getByRole('button', { name: 'Settings', exact: true }).click()
    await tenantPage.getByText('Website booking link',{exact:true}).click()
    const markup=await tenantPage.getByLabel('Booking link HTML').inputValue()
    expect(markup).toContain('/profile/'+slug+'?mode=booking')
    await tenantPage.route('http://127.0.0.1:8793/synthetic-widget-host',route=>route.fulfill({
      status:200,contentType:'text/html',body:'<!doctype html><title>Synthetic host</title>'+markup,
    }))
    await tenantPage.goto('http://127.0.0.1:8793/synthetic-widget-host')
    await tenantPage.getByRole('link',{name:'Book an appointment'}).click()
    await expect(tenantPage).toHaveURL('http://localhost:8793/profile/'+slug+'?mode=booking')
    await expect(tenantPage.getByRole('heading',{name:'Book an appointment'})).toBeVisible()

    const ops=workspace+'/operations'
    const {id:staffId}=await body<{id:string}>(await post(owner.request,ops,{
      kind:'staff',name:'Synthetic integration worker',active:true,designation:'',bio:'',skills:[],
      specialisations:[],userId:null,branchIds:['main'],
    }))
    const {id:serviceId}=await body<{id:string}>(await post(owner.request,ops,{
      kind:'service',name:'Synthetic integration service',description:'',categoryId:null,mode:'appointment',
      durationMinutes:30,beforeMinutes:0,afterMinutes:0,dailyLimit:null,noticeMinutes:0,advanceMinutes:43200,
      currency:'INR',priceMinor:0,instructions:'',questions:[],branchIds:['main'],staffIds:[staffId],active:true,
    }))
    const week=Array.from({length:7},(_,weekday)=>({weekday,startMinute:0,endMinute:1440}))
    for (const [scope,scopeId] of [['business',''],['branch','main'],['staff',staffId]]) {
      expect((await post(owner.request,ops,{kind:'schedule',scope,scopeId,week,overrides:[],blocked:[]})).status()).toBe(200)
    }
    const start=Math.ceil((Date.now()+86_400_000)/900_000)*900_000
    const booking=await body<{id:string}>(await post(owner.request,'/public/'+slug+'/booking/appointments',{
      branchId:'main',serviceId,staffId,start,customerName:'Synthetic integration visitor',
      guestKey:Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url'),
    },key()),201)
    const result=await body<{appointments:{id:string;customerName?:string}[]}>(await scoped())
    expect(result.appointments.find(item=>item.id===booking.id)?.customerName).toBeUndefined()
    expect(result.appointments.map(item=>item.id)).toContain(booking.id)
    const dispatch=()=>post(owner.request,integrations,{action:'dispatch',reason:'Synthetic local webhook run',
      secret:Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')})
    const deliveries=await Promise.all([dispatch(),dispatch()])
    const outcome=await Promise.all(deliveries.map(response=>body<{recorded:number;externalDelivery:boolean}>(response)))
    expect(outcome.reduce((total,result)=>total+result.recorded,0)).toBe(1)
    expect(outcome.every(result=>!result.externalDelivery)).toBe(true)
    const configured=await body<{externalDelivery:boolean}>(await get(owner.request,integrations))
    expect(configured.externalDelivery).toBe(false)
    expect((await post(owner.request,integrations,{action:'revoke',credential:issue.id,reason:'End local key test'})).status()).toBe(200)
    expect((await scoped()).status()).toBe(404)

    await admin.reload()
    await business.locator('summary').click()
    await business.getByRole('combobox',{name:'Business action'}).selectOption('pause-public')
    await business.getByLabel('Business action reason').fill('Pause new public activity')
    await business.getByRole('button',{name:'Record business decision'}).click()
    await expect(business.getByText('Public booking paused',{exact:false})).toBeVisible()
    expect((await get(owner.request,'/public/'+slug)).status()).toBe(404)
    expect((await put(owner.request,workspace+'/profile',{...profile('Synthetic platform tenant',slug),timezone:'UTC',published:true})).status()).toBe(409)
    expect((await post(operator.request,'/platform',{action:'suspend-business',business:businessId,reason:'Synthetic drained suspension'})).status()).toBe(200)
    expect((await get(owner.request,workspace)).status()).toBe(404)
    expect((await post(operator.request,'/platform',{action:'reactivate-business',business:businessId,reason:'Verify controlled reactivation'})).status()).toBe(200)
    expect((await get(owner.request,workspace)).status()).toBe(200)
    expect((await post(operator.request,'/platform',{action:'pilot',open:0,maximum:5,reason:'Pause synthetic onboarding'})).status()).toBe(200)
    const newSlug=uniqueSlug()
    const deniedOnboarding=await post(owner.request,'/workspaces',profile('Denied new synthetic business',newSlug),key())
    expect(deniedOnboarding.status()).toBe(409)
    expect((await deniedOnboarding.json() as {error:{code:string}}).error.code).toBe('platform_admission_limit')

    await state(operator.request,'staleSession',(await properties(operator)).currentSessionId)
    expect((await get(operator.request,'/platform')).status()).toBe(404)
    expect((await post(operator.request,'/platform',{action:'pilot',open:0,maximum:0,reason:'Reject stale write'})).status()).toBe(404)
    await signin(operator)
    await state(operator.request,'revokeSyntheticPlatform',operator.handle)
    expect((await get(operator.request,'/platform')).status()).toBe(404)
    expect((await post(operator.request,'/platform',{action:'pilot',open:0,maximum:0,reason:'Reject revoked authority'})).status()).toBe(404)
    const privatePage=await owner.request.get('/workspace',{headers:{...headers,'Sec-Fetch-Mode':'navigate'}})
    expect(privatePage.headers()['x-frame-options']).toBe('DENY')
  } finally {await Promise.allSettled([operator,owner,employee].map(actor=>actor.context.close()))}
})

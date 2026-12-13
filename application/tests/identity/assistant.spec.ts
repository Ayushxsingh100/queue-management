import { expect,test } from '@playwright/test'
import { body,device,get,measure,onboard,post,profile,put,signup,uniqueSlug } from './helpers'

test('mobile booking assistant uses real availability and private confirmation',async ({browser},testInfo)=>{
  const owner=await device(browser,'assistant-owner')
  const guest=await browser.newContext({baseURL:'http://localhost:8793',viewport:{width:390,height:844},isMobile:true,hasTouch:true})
  const page=await guest.newPage()
  page.setDefaultTimeout(10000)
  try {
    await signup(owner)
    const slug=uniqueSlug()
    const {businessId}=await onboard(owner,'Synthetic Assistant Studio',slug)
    const workspace='/workspaces/'+businessId
    expect((await put(owner.request,workspace+'/profile',{...profile('Synthetic Assistant Studio',slug),timezone:'UTC',published:true})).status()).toBe(204)
    const ops=workspace+'/operations'
    expect((await post(owner.request,ops,{kind:'branch',id:'main',version:1,name:'Main branch',address:'Synthetic private address',
      contact:'',timeZone:'UTC',active:true,isDefault:true})).status()).toBe(200)
    const {id:staffId}=await body<{id:string}>(await post(owner.request,ops,{
      kind:'staff',name:'Rahul',active:true,designation:'',bio:'',skills:[],specialisations:[],userId:null,branchIds:['main'],
    }))
    const {id:serviceId}=await body<{id:string}>(await post(owner.request,ops,{
      kind:'service',name:'Haircut',description:'',categoryId:null,mode:'appointment',durationMinutes:30,
      beforeMinutes:0,afterMinutes:0,dailyLimit:null,noticeMinutes:0,advanceMinutes:43200,currency:'INR',
      priceMinor:25000,instructions:'',questions:[],branchIds:['main'],staffIds:[staffId],active:true,
    }))
    const week=Array.from({length:7},(_,weekday)=>({weekday,startMinute:540,endMinute:1080}))
    for(const [scope,scopeId] of [['business',''],['branch','main'],['staff',staffId]]) {
      expect((await post(owner.request,ops,{kind:'schedule',scope,scopeId,week,overrides:[],blocked:[]})).status()).toBe(200)
    }
    expect((await post(owner.request,workspace+'/assistant-configuration',{kind:'service',target:serviceId,aliases:['trim']})).status()).toBe(204)
    const published=await body<{branches:{address:null|string}[];services:{aliases:string[]}[]}>(await get(owner.request,'/public/'+slug+'/booking/catalog'))
    expect(published.branches[0]?.address).toBeNull()
    expect(published.services[0]?.aliases).toEqual(['trim'])
    expect((await post(owner.request,workspace+'/assistant-configuration',{kind:'branch',target:'main',showAddress:true})).status()).toBe(204)
    await page.addInitScript(()=>Object.defineProperty(window,'SpeechRecognition',{value:undefined,configurable:true}))
    page.on('response',response=>{
      if (response.ok() && /\/booking\/(catalog|slots|appointments)$/.test(new URL(response.url()).pathname)) measure('Assistant '+response.request().method(),response)
    })
    await page.goto('/profile/'+slug)
    await page.getByText('Use the booking assistant',{exact:true}).click()
    const assistant=page.getByLabel('Booking assistant',{exact:true})
    await expect(assistant.getByText('On-device voice input is unavailable',{exact:false})).toBeVisible()
    async function ask(message:string) {
      await assistant.getByLabel('Your booking request').fill(message)
      await assistant.getByRole('button',{name:'Interpret request'}).click()
    }
    await ask('Main branch opening hours')
    await expect(assistant.getByText('Synthetic private address',{exact:false})).toBeVisible()
    await expect(assistant.getByText('Monday 09:00–18:00')).toBeVisible()
    await ask('trim price')
    await expect(assistant.getByText('Haircut · 30 minutes · ₹250.00')).toBeVisible()
    await ask('मुझे कल सुबह १० बजे अपॉइंटमेंट चाहिए।')
    await expect(assistant.getByText('“Kal” can mean yesterday or tomorrow.',{exact:false})).toBeVisible()
    await ask('Book a trim with Rahul tomorrow at 11 AM')
    await expect(assistant.getByRole('combobox',{name:'Assistant service'})).toHaveValue(serviceId)
    await expect(assistant.getByRole('combobox',{name:'Assistant staff preference'})).toHaveValue(staffId)
    await assistant.getByRole('button',{name:'Find matching times'}).click()
    await expect(page.getByRole('radio').first()).toBeVisible()
    await expect(page.getByRole('radio').first()).not.toBeChecked()
    await page.screenshot({path:testInfo.outputPath('booking-assistant.png'),animations:'disabled',fullPage:true})
    const stored=await body<{appointments:{id:string}[]}>(await get(owner.request,workspace+'/appointments'))
    expect(stored.appointments).toHaveLength(0)
    const slot=(await page.getByRole('radio').first().getAttribute('value'))?.split(':')
    if (!slot?.[0] || !slot[1]) throw new Error('Missing selected slot')
    const other=await post(owner.request,'/public/'+slug+'/booking/appointments',{
      branchId:'main',serviceId,staffId:slot[0],start:Number(slot[1]),customerName:'Synthetic competing visitor',
      guestKey:Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url'),
    },{'Idempotency-Key':crypto.randomUUID()})
    expect(other.status()).toBe(201)
    await page.getByRole('radio').first().check()
    await page.getByLabel('Customer name',{exact:true}).fill('Synthetic assistant visitor')
    await page.getByRole('button',{name:'Confirm booking',exact:true}).click()
    await expect(page.getByText('The selected time or appointment state has changed.',{exact:false})).toBeVisible()
    await assistant.getByRole('button',{name:'Find matching times'}).click()
    await expect(page.getByRole('radio').first()).toBeVisible()
    expect(await page.getByRole('radio').first().getAttribute('value')).not.toBe(slot.join(':'))
    await page.getByRole('radio').first().check()
    await page.getByLabel('Customer name',{exact:true}).fill('Synthetic assistant visitor')
    await page.getByRole('button',{name:'Confirm booking',exact:true}).click()
    const link=page.getByRole('link',{name:'Manage appointment',exact:true})
    await expect(link).toBeVisible()
    const href=await link.getAttribute('href')
    if (!href) throw new Error('Missing private appointment link')
    await ask('cancel my appointment')
    await assistant.getByLabel('Private appointment link').fill('https://example.invalid'+href)
    await assistant.getByRole('button',{name:'Open private appointment'}).click()
    await expect(assistant.getByRole('alert')).toContainText('from this site')
    await assistant.getByLabel('Private appointment link').fill(href)
    await assistant.getByRole('button',{name:'Open private appointment'}).click()
    await expect(page.getByRole('button',{name:'Confirm cancellation'})).toBeVisible()
    await page.getByRole('button',{name:'Confirm cancellation'}).click()
    await expect(page.getByText('cancelled',{exact:true})).toBeVisible()
  } finally {await Promise.allSettled([owner.context.close(),guest.close()])}
})

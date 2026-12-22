import { expect, test } from './isolated'
import { body, del, device, get, headers, measure, onboard, post, profile, put, properties, signin, signup, state, uniqueSlug } from './helpers'

const week = Array.from({ length: 7 }, (_, weekday) => ({ weekday, startMinute: 540, endMinute: 1080 }))
const key = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')

test('published local booking reaches persisted guest management and an authorised staff appointment list', async ({ browser }, testInfo) => {
  test.setTimeout(75_000)
  const owner = await device(browser, 'appointment-owner')
  const customer = await browser.newContext({ baseURL: 'http://localhost:8793', acceptDownloads: true })
  const otherCustomer = await browser.newContext({ baseURL: 'http://localhost:8793' })
  try {
    await signup(owner)
    const slug = uniqueSlug()
    const { businessId } = await onboard(owner, 'Local consultation office', slug)
    const workspace = '/workspaces/' + businessId
    const operations = workspace + '/operations'
    const publish = await put(owner.request, workspace + '/profile', {
      ...profile('Local consultation office', slug), timezone: 'UTC', published: true,
    })
    expect(publish.status()).toBe(204)
    const branchId = 'main'
    expect((await post(owner.request, operations, {
      kind: 'branch', id: branchId, version: 1, name: 'Main branch', address: '', contact: '',
      timeZone: 'UTC', active: true, isDefault: true,
    })).status()).toBe(200)
    const { id: staffId } = await body<{ id: string }>(await post(owner.request, operations, {
      kind: 'staff', name: 'Local provider', active: true, designation: '', bio: '', skills: [],
      specialisations: [], userId: null, branchIds: [branchId],
    }))
    const { id: serviceId } = await body<{ id: string }>(await post(owner.request, operations, {
      kind: 'service', name: 'Introductory consultation', description: '', categoryId: null,
      mode: 'appointment', durationMinutes: 30, beforeMinutes: 5, afterMinutes: 5,
      dailyLimit: null, noticeMinutes: 0, advanceMinutes: 43200, currency: 'INR',
      priceMinor: 0, instructions: '', questions: ['What should we prepare?'], branchIds: [branchId],
      staffIds: [staffId], active: true,
    }))
    for (const [scope, scopeId] of [['business', ''], ['branch', branchId], ['staff', staffId]]) {
      expect((await post(owner.request, operations, {
        kind: 'schedule', scope, scopeId, week, overrides: [], blocked: [],
      })).status()).toBe(200)
    }

    const date = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString().slice(0, 10)
    const page = await customer.newPage()
    page.on('response',response=>{
      if(response.ok() && response.request().method()==='POST' && response.url().includes('/booking/appointments')) {
        measure('local appointment reservation',response)
      }
    })
    page.setDefaultTimeout(8_000)
    await page.goto('/profile/' + slug)
    const form = page.getByRole('region', { name: 'Book an appointment' })
    await expect(form).toBeVisible()
    await form.getByRole('combobox', { name: 'Booking branch' }).selectOption(branchId)
    await form.getByRole('combobox', { name: 'Booking service' }).selectOption(serviceId)
    await form.getByRole('combobox', { name: 'Preferred staff member' }).selectOption(staffId)
    await form.getByLabel('Appointment date (UTC)').fill(date)
    await form.getByRole('button', { name: 'Show available times' }).click()
    await form.getByRole('radio').first().check()
    await form.getByLabel('Customer name').fill('Synthetic booking visitor')
    await form.getByLabel('Contact (optional)').fill('visitor@example.test')
    await form.getByLabel('Booking notes (optional)').fill('Initial visit')
    await form.getByLabel('What should we prepare?').fill('A synthetic questionnaire answer.')
    await form.getByRole('button', { name: 'Confirm booking' }).click()
    const manageLink = form.getByRole('link', { name: 'Manage appointment' })
    await expect(manageLink).toBeVisible()
    const href = await manageLink.getAttribute('href')
    const id = href?.split('#')[0]?.split('/').at(-1)
    if (!id) throw new Error('The private appointment link is missing')
    const detailPath = '/api/v2/guest/appointments/' + id
    expect((await otherCustomer.request.get(detailPath)).status()).toBe(404)
    expect((await otherCustomer.request.get(detailPath, { headers: { 'X-Booking-Key': key() } })).status()).toBe(404)

    const staffPage = owner.page
    for(const observed of [page,staffPage]) observed.on('response',response=>{
      if(!response.ok() || response.request().method()!=='POST' || !response.url().includes('/appointments/')) return
      const operation=(response.request().postDataJSON() as {operation?:string}).operation
      if(operation && ['confirm','cancel','reschedule'].includes(operation))measure('local appointment '+operation,response)
      if(response.url().endsWith('/attendance'))measure('local attendance request',response)
      if(operation==='attendance')measure('local attendance response',response)
    })
    await staffPage.goto('/workspace')
    await staffPage.getByRole('button', { name: 'Calendar', exact: true }).click()
    await expect(staffPage.getByText('Synthetic booking visitor', { exact: false })).toBeVisible()
    await staffPage.getByRole('button', { name: 'View details' }).click()
    await staffPage.getByRole('button', { name: 'Confirm appointment' }).click()
    await staffPage.getByRole('button', { name: 'Confirm status change' }).click()
    await expect(staffPage.getByRole('listitem').getByText('confirmed', { exact: true })).toBeVisible()

    await staffPage.getByRole('button', { name: 'Reschedule appointment' }).click()
    await staffPage.getByLabel('New local date and time (UTC)').fill(date + 'T12:00')
    await staffPage.getByRole('button', { name: 'Save new time' }).click()
    await expect(staffPage.getByRole('button', { name: 'Save new time' })).toBeHidden()

    await staffPage.getByRole('button',{name:'Request attendance confirmation'}).click()
    await expect(staffPage.getByRole('alert')).toContainText('Attendance confirmation requested.')
    await manageLink.click()
    await expect(page.getByRole('heading', { name: 'Manage appointment' })).toBeVisible()
    await expect(page.getByText('confirmed', { exact: true })).toBeVisible()
    await page.getByRole('button',{name:'Decline attendance'}).click()
    await expect(page.getByText('declined',{exact:true})).toBeVisible()
    await expect(page.getByText('confirmed',{exact:true})).toBeVisible()
    if(process.env.SAMAYVO_CAPTURE_PHASE16C==='1') for(const appearance of ['light','dark'] as const) {
      await page.emulateMedia({colorScheme:appearance,reducedMotion:'reduce'})
      await expect(page.locator('html')).toHaveAttribute('data-appearance',appearance)
      const screenshot=testInfo.outputPath('attendance-'+appearance+'.png')
      await page.screenshot({path:screenshot,animations:'disabled'})
      await testInfo.attach('attendance-'+appearance,{path:screenshot,contentType:'image/png'})
    }
    const readList = async () => body<{ appointments: { id: string; status: string; start: number; attendanceStatus:string }[] }>(
      await get(owner.request, workspace + '/appointments'),
    )
    expect((await readList()).appointments.find(item => item.id === id)?.start).toBe(Date.parse(date + 'T12:00Z'))
    expect((await readList()).appointments.find(item=>item.id===id)?.attendanceStatus).toBe('declined')
    await page.getByRole('button', { name: 'Reschedule appointment' }).click()
    await page.getByLabel('New local date and time (UTC)').fill(date + 'T13:00')
    await page.getByRole('button', { name: 'Save new time' }).click()
    await expect(page.getByRole('button', { name: 'Save new time' })).toBeHidden()
    expect((await readList()).appointments.find(item => item.id === id)?.start).toBe(Date.parse(date + 'T13:00Z'))
    expect((await readList()).appointments.find(item=>item.id===id)?.attendanceStatus).toBe('unrequested')
    const [calendar] = await Promise.all([
      page.waitForEvent('download'), page.getByRole('button', { name: 'Download calendar file' }).click(),
    ])
    expect(calendar.suggestedFilename()).toBe('appointment.ics')

    const postPath = '/api/v2/public/' + slug + '/booking/appointments'
    const start = Date.parse(date + 'T11:00:00Z')
    const requestBody = {
      branchId, serviceId, staffId, start, customerName: 'Synthetic concurrent visitor',
      contact: '', notes: '', answers: [''], guestKey: key(),
    }
    const requests = [
      { agent: customer.request, key: crypto.randomUUID(), data: requestBody },
      { agent: otherCustomer.request, key: crypto.randomUUID(), data: { ...requestBody, guestKey: key() } },
    ]
    const concurrent = await Promise.all(requests.map(command =>
      command.agent.post(postPath, { headers: { ...headers, 'Idempotency-Key': command.key }, data: command.data }),
    ))
    expect(concurrent.map(result => result.status()).sort()).toEqual([201, 409])
    const index = concurrent.findIndex(result => result.status() === 201)
    const winner = requests[index]!
    const success = await body<{ id: string; status: string }>(concurrent[index]!, 201)
    const replay = await body<{ id: string }>(await winner.agent.post(postPath, {
      headers: { ...headers, 'Idempotency-Key': winner.key }, data: winner.data,
    }), 201)
    expect(replay.id).toBe(success.id)
    const changedReplay = await winner.agent.post(postPath, {
      headers: { ...headers, 'Idempotency-Key': winner.key }, data: { ...winner.data, notes: 'Changed retry request' },
    })
    expect(changedReplay.status()).toBe(409)

    await page.getByRole('button', { name: 'Reschedule appointment' }).click()
    await page.getByLabel('New local date and time (UTC)').fill(date + 'T11:00')
    await page.getByRole('button', { name: 'Save new time' }).click()
    await expect(page.getByRole('alert')).toContainText('The selected time or appointment state has changed')
    expect((await readList()).appointments.find(item => item.id === id)?.start).toBe(Date.parse(date + 'T13:00Z'))
    await page.getByRole('button', { name: 'Go back' }).click()
    await page.getByRole('button', { name: 'Cancel appointment' }).click()
    await page.getByRole('button', { name: 'Confirm cancellation' }).click()
    await expect(page.getByText('cancelled', { exact: true })).toBeVisible()
    expect((await readList()).appointments.find(item => item.id === id)?.status).toBe('cancelled')
    await expect(staffPage.getByRole('heading', { name: 'Appointments', exact: true })).toBeVisible()

    const series=workspace+'/booking-series'
    const seriesData={...requestBody,start:Date.parse(date+'T11:00Z'),rule:'weekly',count:2,guestKey:key()}
    const blocked=await body<{occurrences:{available:boolean}[]}>(await post(owner.request,series,{...seriesData,preview:true}))
    expect(blocked.occurrences.map(item=>item.available)).toEqual([false,true])
    expect((await readList()).appointments.filter(item=>item.start===seriesData.start+7*86_400_000)).toHaveLength(0)
    const manager=await properties(owner)
    await state(owner.request,'simulateShift',manager.currentSessionId)
    const policy={branchId,approval:'automatic',cancellationNotice:15,reschedulingNotice:30}
    expect((await post(owner.request,workspace+'/booking-policy',policy)).status()).toBe(403)
    const createSeries=await post(owner.request,series,{...seriesData,start:Date.parse(date+'T14:00Z')},{'Idempotency-Key':crypto.randomUUID()})
    measure('local series creation',createSeries)
    const made=await body<{series:{id:string};occurrences:{id:string;status:string}[]}>(createSeries)
    expect(made.occurrences.map(item=>item.status)).toEqual(['pending','pending'])
    expect((await post(owner.request,workspace+'/appointments/'+made.occurrences[0]!.id,{operation:'cancel'})).status()).toBe(200)
    const cancelled=await body<{occurrences:{status:string}[]}>(await del(owner.request,series+'/'+made.series.id))
    expect(cancelled.occurrences.map(item=>item.status)).toEqual(['cancelled','cancelled'])
    const racingStart=Date.parse(date+'T15:00Z')
    const concurrentManager=await browser.newContext({baseURL:'http://localhost:8793',storageState:await owner.context.storageState()})
    try {
      const race=await Promise.all([
        post(owner.request,series,{...seriesData,start:racingStart},{'Idempotency-Key':crypto.randomUUID()}),
        post(concurrentManager.request,workspace+'/appointments',{...requestBody,start:racingStart+7*86_400_000,guestKey:key()},
          {'Idempotency-Key':crypto.randomUUID()}),
      ])
      const seriesBody=race[0]!.ok() ? await race[0]!.json() as {created:boolean} : undefined
      const final=await readList()
      expect(final.appointments.filter(item=>item.start===racingStart+7*86_400_000)).toHaveLength(1)
      expect(final.appointments.filter(item=>item.start===racingStart)).toHaveLength(seriesBody?.created ? 1 : 0)
      expect(Number(seriesBody?.created===true)+Number(race[1]!.status()===201)).toBe(1)
    } finally {await concurrentManager.close()}
    await signin(owner)
    expect((await post(owner.request,workspace+'/booking-policy',policy)).status()).toBe(200)

    const waitKey=key()
    const wait=await body<{id:string}>(await post(customer.request,'/public/'+slug+'/booking/waitlist',{
      branchId,serviceId,customerName:'Synthetic waitlist visitor',guestKey:waitKey,consent:true,
    },{'Idempotency-Key':crypto.randomUUID()}),201)
    const offer=await post(owner.request,workspace+'/waitlist',{cancelledId:id,waitlistId:wait.id})
    expect(offer.status()).toBe(200)
    const waitPath='/guest/waitlist/'+wait.id
    expect((await get(otherCustomer.request,waitPath)).status()).toBe(404)
    await page.setViewportSize({width:390,height:844})
    await page.goto('/waitlist-pass/'+wait.id+'#key='+waitKey)
    await expect(page.getByRole('button',{name:'Accept this appointment'})).toBeEnabled()
    const history=page.getByText('Offer history',{exact:true})
    await history.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByText(/Offer posted/)).toBeVisible()
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true)
    const accepted=await Promise.all([customer.request,otherCustomer.request].map(request=>post(request,waitPath,
      {offerId:id,answers:['']},{'X-Booking-Key':waitKey,'Idempotency-Key':crypto.randomUUID()})))
    expect(accepted.map(item=>item.status()).sort()).toEqual([201,409])
    const confirmed=await body<{status:string}>(accepted.find(item=>item.status()===201)!,201)
    expect(confirmed.status).toBe('confirmed')
    await page.getByRole('button',{name:'Check for offers'}).click()
    await expect(page.getByRole('link',{name:'Manage accepted appointment'})).toBeVisible()
    await expect(page.getByRole('button',{name:'Accept this appointment'})).toHaveCount(0)
    await expect(page.getByText(/Offer accepted/)).toBeVisible()
    const communications=await body<{waitlistHistory:{event:string;active:number;attempt:string}[]}>(
      await get(owner.request,workspace+'/communications'))
    const receipt=communications.waitlistHistory.find(item=>item.event==='accepted')
    expect(receipt).toBeTruthy()
    expect(communications.waitlistHistory.filter(item=>item.attempt===receipt?.attempt).map(item=>item.active)).toEqual([0,0,0])
  } finally {
    await Promise.all([owner.context.close(), customer.close(), otherCustomer.close()])
  }
})

import { expect, test } from './isolated'
import { body, device, get, measure, onboard, origin, post, profile, put, signup, state, uniqueSlug } from './helpers'

const week = Array.from({ length: 7 }, (_, weekday) => ({ weekday, startMinute: 0, endMinute: 1440 }))
const visitorName = 'Synthetic queue visitor'
const laneName = 'Reception queue'
const secret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')

test('hybrid queue, private tracking, local notices and tenant operational reports', async ({ browser, isolatedIdentity }) => {
  const owner = await device(browser, 'queue-owner')
  const visitor = await browser.newContext({ baseURL: origin })
  const stranger = await browser.newContext({ baseURL: origin })
  try {
    await signup(owner)
    const slug = uniqueSlug()
    const { businessId } = await onboard(owner, 'Local queue office', slug)
    const workspace = '/workspaces/' + businessId
    const operations = workspace + '/operations'
    const queue = workspace + '/queue'
    expect((await put(owner.request, workspace + '/profile', {
      ...profile('Local queue office', slug), timezone: 'UTC', published: true,
    })).status()).toBe(204)
    const branchId = 'main'
    expect((await post(owner.request, operations, {
      kind: 'branch', id: branchId, version: 1, name: 'Main branch', address: '', contact: '',
      timeZone: 'UTC', active: true, isDefault: true,
    })).status()).toBe(200)
    const { id: staffId } = await body<{ id: string }>(await post(owner.request, operations, {
      kind: 'staff', name: 'Local queue operator', active: true, designation: '', bio: '', skills: [],
      specialisations: [], userId: null, branchIds: [branchId],
    }))
    const { id: serviceId } = await body<{ id: string }>(await post(owner.request, operations, {
      kind: 'service', name: 'Walk-in consultation', description: '', categoryId: null,
      mode: 'hybrid', durationMinutes: 30, beforeMinutes: 0, afterMinutes: 0,
      dailyLimit: null, noticeMinutes: 0, advanceMinutes: 43200, currency: 'INR',
      priceMinor: 0, instructions: '', questions: [], branchIds: [branchId], staffIds: [staffId], active: true,
    }))
    for (const [scope, scopeId] of [['business', ''], ['branch', branchId], ['staff', staffId]]) {
      expect((await post(owner.request, operations, {
        kind: 'schedule', scope, scopeId, week, overrides: [], blocked: [],
      })).status()).toBe(200)
    }

    const staffPage = owner.page
    staffPage.on('response',response=>{
      if(!response.ok() || response.request().method()!=='POST')return
      if(response.url().endsWith('/queue') || response.url().endsWith('/communications') || response.url().endsWith('/visits')) {
        const operation=(response.request().postDataJSON() as {operation?:string}).operation
        if(operation && ['next','serve','complete','process-local','link'].includes(operation))measure('local '+operation,response)
      }
    })
    staffPage.setDefaultTimeout(10_000)
    await staffPage.goto('/workspace')
    await staffPage.getByRole('button', { name: /^(Queue|Hybrid queue|Live queue)$/i }).click()
    const dashboard = staffPage.getByRole('region', { name: 'Hybrid queue' })
    await expect(dashboard).toBeVisible()
    await dashboard.getByRole('button', { name: 'New queue lane' }).click()
    await dashboard.getByLabel('Lane name').fill(laneName)
    await dashboard.getByLabel('Lane service (optional)').selectOption(serviceId)
    await dashboard.getByLabel('Lane staff member (optional)').selectOption(staffId)
    const [createLane] = await Promise.all([
      staffPage.waitForResponse(response => response.url().endsWith(queue) && response.request().method() === 'POST'),
      dashboard.getByRole('button', { name: 'Create lane' }).click(),
    ])
    const createLaneResult = await createLane.json() as { error?: { code?: string } }
    expect(createLaneResult.error?.code).toBeUndefined()
    const laneSelect = dashboard.getByRole('combobox', { name: 'Queue lane', exact: true })
    await expect(laneSelect).toBeVisible()
    const laneId = await laneSelect.inputValue()
    await dashboard.getByText('Queue policy',{exact:true}).click()
    await dashboard.getByRole('spinbutton',{name:'Walk-in fairness threshold (minutes)'}).fill('35')
    const [lanePolicy]=await Promise.all([
      staffPage.waitForResponse(response=>response.request().method()==='POST' && response.url().endsWith('/queue')),
      dashboard.getByRole('button',{name:'Save queue policy'}).click(),
    ])
    expect(lanePolicy.status()).toBe(200)
    const displayPath = '/public/' + slug + '/waiting/' + laneId
    expect((await get(stranger.request, displayPath)).status()).toBe(404)
    await dashboard.getByText('Waiting room display', { exact: true }).click()
    await dashboard.getByLabel('Enable public display').check()
    await dashboard.getByLabel('Announcement', { exact: true }).fill('Reception is open')
    await dashboard.getByRole('button', { name: 'Save display settings' }).click()
    await expect(dashboard.getByRole('link', { name: 'Open public waiting display' })).toBeVisible()
    const board = await stranger.newPage()
    const boardSocket = board.waitForEvent('websocket', { predicate: socket => socket.url().endsWith(displayPath + '/live') })
    await board.goto('/waiting/' + slug + '/' + laneId)
    const boardLive = await boardSocket
    await expect(board.getByText('Reception is open', { exact: true })).toBeVisible()

    const qr = staffPage.getByRole('region', { name: 'Business QR codes' })
    await qr.getByLabel('Destination').selectOption('walk-in')
    await qr.getByRole('combobox', { name: 'Branch', exact: true }).selectOption(branchId)
    await qr.getByRole('combobox', { name: 'Service', exact: true }).selectOption(serviceId)
    const qrLink = qr.getByRole('link', { name: /^http:\/\/localhost:/ })
    const visitorLink = await qrLink.getAttribute('href')
    expect(visitorLink).toBe(origin + '/profile/' + slug + '?mode=walk-in&branch=' + branchId + '&service=' + serviceId)
    const [qrFile] = await Promise.all([staffPage.waitForEvent('download'), qr.getByRole('button', { name: 'Download QR code' }).click()])
    expect(qrFile.suggestedFilename()).toBe('business-qr.svg')
    expect(await qrFile.failure()).toBeNull()

    const visitorPage = await visitor.newPage()
    visitorPage.setDefaultTimeout(10_000)
    if (!visitorLink) throw new Error('Public QR target missing')
    await visitorPage.goto(visitorLink)
    const walkIn = visitorPage.getByRole('region', { name: 'Join a walk-in queue' })
    await expect(walkIn).toBeVisible()
    await expect(walkIn.getByLabel('Walk-in lane')).toHaveValue(laneId)
    await expect(walkIn.getByLabel('Walk-in service')).toHaveValue(serviceId)
    await walkIn.getByLabel('Visitor name').fill(visitorName)
    const [walkInWrite] = await Promise.all([
      visitorPage.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/walk-in')),
      walkIn.getByRole('button', { name: 'Join walk-in queue' }).click(),
    ])
    measure('local walk-in admission', walkInWrite)
    const passLink = walkIn.getByRole('link', { name: 'Open private queue pass' })
    await expect(passLink).toBeVisible()
    const href = await passLink.getAttribute('href')
    const passId = href?.split('#')[0]?.split('/').at(-1)
    if (!passId) throw new Error('Queue pass path was missing')
    const privateKey=new URLSearchParams(href?.split('#')[1]).get('key') ?? ''
    const passPath = '/api/v2/guest/queue/' + passId
    expect((await stranger.request.get(passPath)).status()).toBe(404)
    expect((await stranger.request.get(passPath, { headers: { 'X-Queue-Key': secret() } })).status()).toBe(404)
    const strangerQueue = await get(stranger.request, queue)
    expect([401, 403, 404]).toContain(strangerQueue.status())

    const privateLive = visitorPage.waitForEvent('websocket', { predicate: socket => socket.url().endsWith(passPath + '/live') })
    await passLink.click()
    const passSocket = await privateLive
    expect(new URL(passSocket.url()).search).toBe('')
    const pass = visitorPage.getByRole('region', { name: 'Your queue pass' })
    await expect(pass.getByText('waiting', { exact: true })).toBeVisible()
    await expect(pass.getByText(/People ahead/)).toContainText('0')
    await expect(pass.getByText(/Estimated wait/)).toBeVisible()
    await expect(pass.getByText('Your turn is approaching.', { exact: true })).toBeVisible()
    await expect(pass.getByText(visitorName, { exact: true })).toHaveCount(0)
    await expect(pass.getByText(/Estimated service start/)).toBeVisible()
    await expect(pass.getByText(/Planned service duration/)).toBeVisible()
    expect((await stranger.request.get(passPath+'/details')).status()).toBe(404)
    await pass.getByRole('button',{name:'Show customer name'}).click()
    await expect(pass.getByText(visitorName,{exact:true})).toBeVisible()
    await pass.getByRole('button',{name:'Hide customer name'}).click()
    await expect(pass.getByText(visitorName,{exact:true})).toHaveCount(0)
    const postFeedback=(key:string,rating:number,comment='')=>visitor.request.post(passPath+'/feedback',{
      data:{rating,comment},headers:{Origin:origin,'X-Queue-Key':key},
    })
    expect((await postFeedback(privateKey,5)).status()).toBe(404)
    expect((await stranger.request.get(passPath + '/communications')).status()).toBe(404)
    await pass.getByText('Visit notifications', { exact: true }).click()
    const consent = pass.getByRole('checkbox', { name: 'Show updates on this visit page' })
    await expect(consent).not.toBeChecked()
    const [changedConsent] = await Promise.all([
      visitorPage.waitForResponse(response=>response.request().method()==='PUT' && response.url().endsWith('/communications')),
      consent.click(),
    ])
    expect(changedConsent.status()).toBe(200)
    await expect(consent).toBeChecked()
    await expect(board.getByRole('list', { name: 'Waiting tokens' }).getByText('1', { exact: true })).toBeVisible()
    await expect(board.getByText(visitorName, { exact: true })).toHaveCount(0)
    await expect(board.getByText('Local queue operator', { exact: true })).toHaveCount(0)
    const displaySample = await get(stranger.request,displayPath)
    measure('local public board snapshot', displaySample)
    const projection = await body<Record<string, unknown>>(displaySample)
    expect(Object.keys(projection).sort()).toEqual(['announcement','branchName','businessName','day','epoch','instructions','laneStatus','serving','upcoming','version'])

    await dashboard.getByRole('button', { name: 'Refresh queue', exact: true }).click()
    const entry = dashboard.getByRole('listitem').filter({ hasText: visitorName })
    await expect(entry.getByText('waiting', { exact: true })).toBeVisible()
    await entry.getByText('Priority and assignment',{exact:true}).click()
    await entry.getByRole('spinbutton',{name:'Manual priority'}).fill('10')
    await entry.getByRole('textbox',{name:'Reason'}).fill('Synthetic desk adjustment')
    const [priority]=await Promise.all([
      staffPage.waitForResponse(response=>response.request().method()==='POST' && response.url().endsWith('/queue')),
      entry.getByRole('button',{name:'Save priority'}).click(),
    ])
    expect(priority.status()).toBe(200)
    const dashboardSample = await get(owner.request,queue)
    measure('local manager queue snapshot', dashboardSample)
    const snapshot = await body<{ lanes: { id: string; version: number }[] }>(dashboardSample)
    const version = snapshot.lanes.find(lane => lane.id === laneId)?.version
    if (!version) throw new Error('The queue revision was missing')

    // Distinct browser contexts use separate connections and the same legitimate manager session.
    const validHint = ({ payload }: { payload: string | Buffer }) => typeof payload === 'string' && payload.includes('"kind":"invalidate"')
    const updating = passSocket.waitForEvent('framereceived', { predicate: validHint, timeout: 8_000 })
    const boardUpdate = boardLive.waitForEvent('framereceived', { predicate: validHint, timeout: 8_000 })
    const secondManager = await browser.newContext({ baseURL: origin, storageState: await owner.context.storageState() })
    try {
      const results = await Promise.all([owner.request, secondManager.request].map(request => post(request, queue,
        { operation: 'next', laneId, staffId, version }, { 'Idempotency-Key': crypto.randomUUID() },
      )))
      const statuses = results.map(response => response.status()).sort()
      for(const winner of results.filter(response=>response.ok())) measure('local dispatch race winner',winner)
      expect(statuses.filter(status => status >= 200 && status < 300)).toHaveLength(1)
      expect(statuses).toContain(409)
    } finally { await secondManager.close() }
    for(const frame of await Promise.all([updating,boardUpdate])) {
      const message = JSON.parse(String(frame.payload)) as { kind: string; cursor: Record<string, unknown> }
      expect(Object.keys(message).sort()).toEqual(['cursor','kind'])
      expect(Object.keys(message.cursor).sort()).toEqual(['eventVersion','restoreEpoch'])
    }
    await expect(board.getByRole('list', { name: 'Now serving' }).getByText('1', { exact: true })).toBeVisible()
    await expect(pass.getByText('called', { exact: true })).toBeVisible()
    if (process.env.QUEUE_CAPTURE_REVIEW === '1') {
      await board.screenshot({ path: '../engineering/autonomous/waiting-display-preview.png', animations: 'disabled' })
    }

    await dashboard.getByRole('button', { name: 'Refresh queue', exact: true }).click()
    await expect(entry.getByText('called', { exact: true })).toBeVisible()
    await entry.getByRole('button', { name: 'Start service' }).click()
    await expect(entry.getByText('serving', { exact: true })).toBeVisible()
    await expect(pass.getByText('serving', { exact: true })).toBeVisible()
    const terminalSocket = passSocket.waitForEvent('close', { timeout: 8_000 })
    await entry.getByRole('button', { name: 'Complete', exact: true }).click()
    await terminalSocket
    await expect(entry).toHaveCount(0)
    await expect(pass.getByText('completed', { exact: true })).toBeVisible()
    expect((await postFeedback(secret(),5)).status()).toBe(404)
    expect((await postFeedback(privateKey,6)).status()).toBe(400)
    const visitFeedback=pass.getByRole('region',{name:'Visit feedback'})
    await visitFeedback.getByLabel('Rating').selectOption('5')
    await visitFeedback.getByLabel('Comment (optional)').fill('Synthetic feedback after service')
    await visitFeedback.getByRole('button',{name:'Send feedback'}).click()
    await expect(visitFeedback.getByRole('status')).toContainText('Your feedback was saved')
    expect((await postFeedback(privateKey,5,'Synthetic feedback after service')).status()).toBe(200)
    expect((await postFeedback(privateKey,1)).status()).toBe(409)
    await staffPage.getByRole('button', { name:'Notifications', exact:true }).click()
    const desk=staffPage.getByRole('region',{name:'Visit notifications'})
    await expect(desk.getByText(/Queue token created · pending/)).toHaveCount(1)
    const completionNotice = () => isolatedIdentity.prepare(`SELECT state,attempts,due_at<=unixepoch('subsec')*1000 AS due
      FROM communication_outbox WHERE business_id=? AND kind='walk-in' AND visit_id=? AND event='visit_completed'`)
      .bind(businessId,passPath.split('/').at(-1)).all()
    expect((await completionNotice()).results).toEqual([{state:'pending',attempts:0,due:1}])
    await desk.getByRole('button',{name:'Process local notifications'}).click()
    await expect.poll(async()=> (await completionNotice()).results).toEqual([{state:'recorded',attempts:1,due:1}])
    await expect(desk.getByText(/Service completed · recorded in app/)).toHaveCount(1)
    await desk.getByRole('button',{name:'Process local notifications'}).click()
    await expect(desk.getByText(/Service completed · recorded in app/)).toHaveCount(1)
    await pass.getByRole('button',{name:'Refresh notifications'}).click()
    await expect(pass.getByText(/Service completed ·/)).toHaveCount(1)
    await consent.click()
    await expect(consent).not.toBeChecked()
    await expect(pass.getByText(/Service completed ·/)).toHaveCount(0)
    await staffPage.getByRole('button', { name:'Live queue', exact:true }).click()

    const booking = '/public/' + slug + '/booking'
    const minute = 60_000
    const from = Math.ceil(Date.now() / minute) * minute
    const slotQuery = new URLSearchParams({ branchId, serviceId, staffId, from: String(from), to: String(from + 50 * minute) })
    const { slots } = await body<{ slots: { start: number }[] }>(await get(visitor.request, booking + '/slots?' + slotQuery))
    const slot = slots.find(item => item.start < from + 20 * minute)
    if (!slot) throw new Error('No slot inside the check-in window')
    const guestKey = secret()
    const bookingName = 'Synthetic appointment visitor'
    const { id: appointmentId } = await body<{ id: string }>(await post(visitor.request, booking + '/appointments', {
      branchId, serviceId, staffId, start: slot.start, customerName: bookingName, contact: '', notes: '', answers: [], guestKey,
    }, { 'Idempotency-Key': crypto.randomUUID() }), 201)
    const staffBooking = workspace + '/appointments/' + appointmentId
    expect((await post(owner.request, staffBooking, { operation: 'confirm' })).status()).toBe(200)
    // Real booking uses a 15-minute grid. The local fixture moves this synthetic appointment
    // inside the call window so the browser can exercise the full service lifecycle without waiting.
    await state(owner.request,'alignSyntheticArrival',appointmentId)
    const checkIn = '/guest/appointments/' + appointmentId
    const privateBooking = await visitor.newPage()
    await privateBooking.goto('/appointment/' + appointmentId)
    await privateBooking.evaluate(key => { location.hash = 'key=' + key }, guestKey)
    await privateBooking.getByRole('button', { name: 'Show private check-in QR' }).click()
    await expect(privateBooking.getByRole('img', { name: 'Appointment check-in QR code' })).toBeVisible()
    const checkInHeaders = { 'X-Booking-Key': guestKey, 'Idempotency-Key': crypto.randomUUID() }
    const checkIns = await Promise.all([visitor.request, stranger.request].map(async request => {
      const response=await post(request,checkIn,{operation:'check-in'},checkInHeaders)
      measure('local check-in or replay',response)
      return body<{id:string;token:number}>(response)
    }))
    expect(checkIns[0]?.id).toBe(checkIns[1]?.id)
    expect(checkIns[0]?.token).toBe(checkIns[1]?.token)
    const duplicate = await body<{ id: string; token: number }>(await post(visitor.request, checkIn, { operation: 'check-in' }, {
      ...checkInHeaders, 'Idempotency-Key': crypto.randomUUID(),
    }))
    expect(duplicate.id).toBe(checkIns[0]?.id)
    expect(duplicate.token).toBe(checkIns[0]?.token)

    await dashboard.getByRole('button', { name: 'Refresh queue', exact: true }).click()
    const appointmentEntry = dashboard.getByRole('listitem').filter({ hasText: bookingName })
    await expect(appointmentEntry).toHaveCount(1)
    const waitingBooking = await body<{ status: string }>(await visitor.request.get('/api/v2' + checkIn, {
      headers: { 'X-Booking-Key': guestKey },
    }))
    expect(waitingBooking.status).toBe('waiting')
    const appointmentPass = await visitor.newPage()
    await appointmentPass.goto('/queue-pass/' + duplicate.id)
    await appointmentPass.evaluate(key => { location.hash = 'key=' + key }, guestKey)
    await expect(appointmentPass.getByRole('region', { name: 'Your queue pass' }).getByText('waiting', { exact: true })).toBeVisible()
    await expect(appointmentPass.getByRole('link', { name: 'View appointment details' })).toBeVisible()
    await appointmentPass.setViewportSize({width:390,height:844})
    await expect.poll(() => appointmentPass.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
    const passSample = await visitor.request.get('/api/v2/guest/queue/' + duplicate.id, {headers:{'X-Queue-Key':guestKey}})
    measure('local private queue snapshot', passSample)
    expect(passSample.status()).toBe(200)

    await visitor.setOffline(true)
    try {
      await dashboard.getByRole('button', { name: 'Pause lane' }).click()
      await expect(board.getByText('paused', { exact: true })).toBeVisible()
    } finally { await visitor.setOffline(false) }
    await expect(appointmentPass.getByText('This queue is paused.', { exact: true })).toBeVisible()
    await dashboard.getByRole('button', { name: 'Resume lane' }).click()
    await expect(board.getByText('open', { exact: true })).toBeVisible()
    await dashboard.getByRole('button', { name: 'Call next visitor' }).click()
    await expect(appointmentEntry.getByText('called', { exact: true })).toBeVisible()
    await appointmentEntry.getByRole('button', { name: 'Start service' }).click()
    await expect(appointmentEntry.getByText('serving', { exact: true })).toBeVisible()
    await appointmentEntry.getByRole('button', { name: 'Complete', exact: true }).click()
    await expect(appointmentPass.getByText('completed', { exact: true })).toBeVisible()
    const servedBooking = await body<{ status: string }>(await visitor.request.get('/api/v2' + checkIn, {
      headers: { 'X-Booking-Key': guestKey },
    }))
    expect(servedBooking.status).toBe('completed')

    const nextDay=from+24*60*minute
    const laterQuery=new URLSearchParams({branchId,serviceId,staffId,from:String(nextDay),to:String(nextDay+60*minute)})
    const later=await body<{slots:{start:number}[]}>(await get(visitor.request,booking+'/slots?'+laterQuery))
    const reminderSlot=later.slots[0]
    if(!reminderSlot) throw new Error('Reminder fixture slot unavailable')
    const laterKey=secret()
    const laterVisit=await body<{id:string}>(await post(visitor.request,booking+'/appointments',{
      branchId,serviceId,staffId,start:reminderSlot.start,customerName:'Synthetic reminder visit',
      contact:'',notes:'',answers:[],guestKey:laterKey,
    },{'Idempotency-Key':crypto.randomUUID()}),201)
    const laterGuest='/guest/appointments/'+laterVisit.id
    expect((await post(owner.request,workspace+'/appointments/'+laterVisit.id,{operation:'confirm'})).status()).toBe(200)
    expect((await put(visitor.request,laterGuest+'/communications',{enabled:true},{'X-Booking-Key':laterKey})).status()).toBe(200)
    await state(owner.request,'dueSyntheticReminder',laterVisit.id)
    expect((await post(visitor.request,laterGuest,{operation:'cancel'},{'X-Booking-Key':laterKey})).status()).toBe(200)
    const processed=await body<{notices:{event:string;state:string}[]}>(await post(owner.request,workspace+'/communications',{operation:'process-local'}))
    expect(processed.notices.filter(item=>item.event==='appointment_reminder').map(item=>item.state)).toEqual(['stale'])

    await dashboard.getByText('Waiting room display', { exact: true }).click()
    await dashboard.getByLabel('Enable public display').uncheck()
    const retiredBoardSocket = boardLive.waitForEvent('close', { timeout: 8_000 })
    await dashboard.getByRole('button', { name: 'Save display settings' }).click()
    await retiredBoardSocket
    await expect(board.getByRole('alert')).toContainText('unavailable')
    expect((await get(stranger.request,displayPath)).status()).toBe(404)

    await staffPage.getByRole('button',{name:'Customers',exact:true}).click()
    const customerRegion=staffPage.getByRole('region',{name:'Customers',exact:true})
    await customerRegion.getByRole('button',{name:'New customer'}).click()
    const customerEditor=staffPage.getByRole('region',{name:'New customer',exact:true})
    await customerEditor.getByLabel('Customer name',{exact:true}).fill(visitorName)
    await customerEditor.getByLabel('Tags (comma separated)').fill('repeat, synthetic')
    await customerEditor.getByRole('button',{name:'Save customer'}).click()
    const history=staffPage.getByRole('region',{name:'Customer visit history'})
    await history.getByRole('button',{name:'Find unlinked visits'}).click()
    await history.getByRole('button',{name:'Link visit',exact:true}).click()
    await expect(history.getByText(/^1 completed visit/)).toBeVisible()
    await history.getByLabel('Name on recent visit').fill(bookingName)
    await history.getByRole('button',{name:'Find unlinked visits'}).click()
    await history.getByRole('button',{name:'Link visit',exact:true}).click()
    await expect(history.getByText(/^2 completed visits/)).toBeVisible()
    await customerRegion.getByRole('button',{name:'New customer'}).click()
    const primaryName='Synthetic primary profile'
    await customerEditor.getByLabel('Customer name',{exact:true}).fill(primaryName)
    await customerEditor.getByRole('button',{name:'Save customer'}).click()
    const sourceProfile=customerRegion.getByRole('listitem').filter({hasText:visitorName})
    await sourceProfile.getByRole('button',{name:'Open profile'}).click()
    const mergeDetails=staffPage.locator('details').filter({has:staffPage.getByText('Review customer merges',{exact:true})})
    await mergeDetails.getByText('Review customer merges',{exact:true}).click()
    await mergeDetails.getByLabel('Find the primary profile').fill(primaryName)
    await mergeDetails.getByRole('button',{name:'Search for merge target'}).click()
    staffPage.once('dialog',dialog=>void dialog.accept())
    await mergeDetails.getByRole('button',{name:'Merge into this profile'}).click()
    const primaryProfile=staffPage.getByRole('region',{name:primaryName,exact:true})
    await expect(primaryProfile.getByText(/^2 completed visits/)).toBeVisible()
    await expect(sourceProfile).toHaveCount(0)
    await primaryProfile.getByText('Review customer merges',{exact:true}).click()
    staffPage.once('dialog',dialog=>void dialog.accept())
    await primaryProfile.getByRole('button',{name:'Reverse merge'}).click()
    await expect(primaryProfile.getByText(/^0 completed visits/)).toBeVisible()
    await expect(sourceProfile).toBeVisible()
    const [customerCsv]=await Promise.all([staffPage.waitForEvent('download'),
      customerRegion.getByRole('button',{name:'Export customer CSV'}).click()])
    expect(customerCsv.suggestedFilename()).toBe('customers.csv')
    expect(await customerCsv.failure()).toBeNull()

    await staffPage.getByRole('button',{name:'Insights',exact:true}).click()
    const reportRegion=staffPage.getByRole('region',{name:'Operational reports'})
    const tomorrow=new Date(Date.now()+24*60*minute).toISOString().slice(0,10)
    await reportRegion.getByLabel('Through',{exact:true}).fill(tomorrow)
    await reportRegion.getByRole('button',{name:'Run report'}).click()
    await expect(reportRegion.getByText('Repeat linked customers',{exact:true}).locator('..').getByText('1',{exact:true})).toBeVisible()
    await expect(reportRegion.getByText('Completed appointments',{exact:true}).locator('..').getByText('1',{exact:true})).toBeVisible()
    await expect(reportRegion.getByText('Queue visits',{exact:true}).first().locator('..').getByText('2',{exact:true})).toBeVisible()
    await expect(reportRegion.getByText('Mean visit rating',{exact:true}).locator('..').getByText('5.00',{exact:true})).toBeVisible()
    await expect(reportRegion.getByText('5 / 5 · Synthetic feedback after service')).toBeVisible()
    const [reportCsv]=await Promise.all([staffPage.waitForEvent('download'),reportRegion.getByRole('button',{name:'Export report CSV'}).click()])
    expect(reportCsv.suggestedFilename()).toBe('operational-report.csv')
    expect(await reportCsv.failure()).toBeNull()
    const reportTime=new URLSearchParams({from:new Date().toISOString().slice(0,10),to:tomorrow,service:serviceId})
    const reportSample=await get(owner.request,workspace+'/reports?'+reportTime)
    measure('local operational report',reportSample)
    expect(reportSample.status()).toBe(200)
    if(process.env.QUEUE_CAPTURE_REVIEW==='1') {
      await staffPage.screenshot({path:'../engineering/autonomous/report-preview.png',animations:'disabled'})
    }
    expect((await get(stranger.request,workspace+'/reports?'+reportTime)).status()).toBe(401)
    const laneVersion=await isolatedIdentity.prepare('SELECT version FROM queue_lanes WHERE business_id=? AND id=?')
      .bind(businessId,laneId).first<number>('version')
    expect((await post(owner.request,queue,{operation:'display',laneId,version:laneVersion,enabled:true,announcement:'',instructions:''})).status()).toBe(200)
    for(const label of ['Synthetic estimate visitor one','Synthetic estimate visitor two']) {
      expect((await post(owner.request,queue,{operation:'join',laneId,serviceId,customerName:label,guestKey:secret()},
        {'Idempotency-Key':crypto.randomUUID()})).ok()).toBe(true)
    }
    const aggregate=await body<{estimate:{min:number;max:number}}>(await stranger.request.get('/api/v2'+displayPath,
      {headers:{'X-Public-Wait-Estimate':'1'}}))
    expect(aggregate.estimate).toEqual({min:expect.any(Number),max:expect.any(Number)})
    expect(aggregate.estimate.max).toBeGreaterThan(aggregate.estimate.min)
    expect(aggregate.estimate.max%5).toBe(0)
    expect(JSON.stringify(aggregate)).not.toContain('Synthetic estimate visitor')
    const estimateBoard=await stranger.newPage()
    await estimateBoard.goto('/waiting/'+slug+'/'+laneId)
    await expect(estimateBoard.getByText(/Estimated wait across current waiting visits/)).toBeVisible()
  } finally {
    await Promise.allSettled([owner.context.close(), visitor.close(), stranger.close()])
  }
})

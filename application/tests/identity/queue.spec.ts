import { expect, test } from '@playwright/test'
import { body, device, get, onboard, origin, post, profile, put, signup, uniqueSlug } from './helpers'

const week = Array.from({ length: 7 }, (_, weekday) => ({ weekday, startMinute: 0, endMinute: 1440 }))
const visitorName = 'Synthetic queue visitor'
const laneName = 'Reception queue'
const secret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')

test('walk-in registration, private queue pass and an independent manager claim race', async ({ browser }) => {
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
    await staffPage.goto('/workspace')
    await staffPage.getByRole('button', { name: /^(Queue|Hybrid queue)$/i }).click()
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

    const visitorPage = await visitor.newPage()
    await visitorPage.goto('/profile/' + slug)
    const walkIn = visitorPage.getByRole('region', { name: 'Join a walk-in queue' })
    await expect(walkIn).toBeVisible()
    await walkIn.getByLabel('Walk-in lane').selectOption(laneId)
    await walkIn.getByLabel('Walk-in service').selectOption(serviceId)
    await walkIn.getByLabel('Visitor name').fill(visitorName)
    await walkIn.getByRole('button', { name: 'Join walk-in queue' }).click()
    const passLink = walkIn.getByRole('link', { name: 'Open private queue pass' })
    await expect(passLink).toBeVisible()
    const href = await passLink.getAttribute('href')
    const passId = href?.split('#')[0]?.split('/').at(-1)
    if (!passId) throw new Error('Queue pass path was missing')
    const passPath = '/api/v2/guest/queue/' + passId
    expect((await stranger.request.get(passPath)).status()).toBe(404)
    expect((await stranger.request.get(passPath, { headers: { 'X-Queue-Key': secret() } })).status()).toBe(404)
    const strangerQueue = await get(stranger.request, queue)
    expect([401, 403, 404]).toContain(strangerQueue.status())

    await passLink.click()
    const pass = visitorPage.getByRole('region', { name: 'Your queue pass' })
    await expect(pass.getByText('waiting', { exact: true })).toBeVisible()
    await expect(pass.getByText(visitorName, { exact: true })).toHaveCount(0)

    await dashboard.getByRole('button', { name: 'Refresh queue', exact: true }).click()
    const entry = dashboard.getByRole('listitem').filter({ hasText: visitorName })
    await expect(entry.getByText('waiting', { exact: true })).toBeVisible()
    const snapshot = await body<{ lanes: { id: string; version: number }[] }>(await get(owner.request, queue))
    const version = snapshot.lanes.find(lane => lane.id === laneId)?.version
    if (!version) throw new Error('The queue revision was missing')

    // Distinct browser contexts use separate connections and the same legitimate manager session.
    const secondManager = await browser.newContext({ baseURL: origin, storageState: await owner.context.storageState() })
    try {
      const results = await Promise.all([owner.request, secondManager.request].map(request => post(request, queue,
        { operation: 'next', laneId, staffId, version }, { 'Idempotency-Key': crypto.randomUUID() },
      )))
      const statuses = results.map(response => response.status()).sort()
      expect(statuses.filter(status => status >= 200 && status < 300)).toHaveLength(1)
      expect(statuses).toContain(409)
    } finally { await secondManager.close() }

    await dashboard.getByRole('button', { name: 'Refresh queue', exact: true }).click()
    await expect(entry.getByText('called', { exact: true })).toBeVisible()
    await entry.getByRole('button', { name: 'Start service' }).click()
    await expect(entry.getByText('serving', { exact: true })).toBeVisible()
    await pass.getByRole('button', { name: 'Refresh queue pass' }).click()
    await expect(pass.getByText('serving', { exact: true })).toBeVisible()
    await entry.getByRole('button', { name: 'Complete', exact: true }).click()
    await expect(entry).toHaveCount(0)
    await pass.getByRole('button', { name: 'Refresh queue pass' }).click()
    await expect(pass.getByText('completed', { exact: true })).toBeVisible()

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
    const checkIn = '/guest/appointments/' + appointmentId
    const checkInHeaders = { 'X-Booking-Key': guestKey, 'Idempotency-Key': crypto.randomUUID() }
    const checkIns = await Promise.all([visitor.request, stranger.request].map(async request => body<{ id: string; token: number }>(
      await post(request, checkIn, { operation: 'check-in' }, checkInHeaders),
    )))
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
  } finally {
    await Promise.all([owner.context.close(), visitor.close(), stranger.close()])
  }
})

import { expect, test } from '@playwright/test'
import { body, device, get, headers, onboard, post, profile, put, signup, uniqueSlug } from './helpers'

const week = Array.from({ length: 7 }, (_, weekday) => ({ weekday, startMinute: 540, endMinute: 1080 }))
const key = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')

test('published local booking reaches persisted guest management and an authorised staff appointment list', async ({ browser }) => {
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
    await staffPage.goto('/workspace')
    await staffPage.getByRole('button', { name: 'Appointments', exact: true }).click()
    await expect(staffPage.getByText('Synthetic booking visitor', { exact: false })).toBeVisible()
    await staffPage.getByRole('button', { name: 'View details' }).click()
    await staffPage.getByRole('button', { name: 'Confirm appointment' }).click()
    await staffPage.getByRole('button', { name: 'Confirm status change' }).click()
    await expect(staffPage.getByRole('listitem').getByText('confirmed', { exact: true })).toBeVisible()

    await staffPage.getByRole('button', { name: 'Reschedule appointment' }).click()
    await staffPage.getByLabel('New local date and time (UTC)').fill(date + 'T12:00')
    await staffPage.getByRole('button', { name: 'Save new time' }).click()
    await expect(staffPage.getByRole('button', { name: 'Save new time' })).toBeHidden()

    await manageLink.click()
    await expect(page.getByRole('heading', { name: 'Manage appointment' })).toBeVisible()
    await expect(page.getByText('confirmed', { exact: true })).toBeVisible()
    const readList = async () => body<{ appointments: { id: string; status: string; start: number }[] }>(
      await get(owner.request, workspace + '/appointments'),
    )
    expect((await readList()).appointments.find(item => item.id === id)?.start).toBe(Date.parse(date + 'T12:00Z'))
    await page.getByRole('button', { name: 'Reschedule appointment' }).click()
    await page.getByLabel('New local date and time (UTC)').fill(date + 'T13:00')
    await page.getByRole('button', { name: 'Save new time' }).click()
    await expect(page.getByRole('button', { name: 'Save new time' })).toBeHidden()
    expect((await readList()).appointments.find(item => item.id === id)?.start).toBe(Date.parse(date + 'T13:00Z'))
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
  } finally {
    await Promise.all([owner.context.close(), customer.close(), otherCustomer.close()])
  }
})

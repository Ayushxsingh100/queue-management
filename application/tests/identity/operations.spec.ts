import { expect, test } from './isolated'
import { body, device, get, onboard, post, profile, put, signin, signup, uniqueSlug } from './helpers'

type OperationsView = {
  branches: { id: string; name: string; version: number }[]
  staff: { id: string; name: string; branchIds: string[] }[]
  categories: { id: string; name: string }[]
  services: { id: string; name: string; branchIds: string[]; staffIds: string[] }[]
  canManage: boolean
}

test('owner configures local operations and previews availability; a branch member cannot edit', async ({ browser }) => {
  test.setTimeout(90_000)
  const owner = await device(browser, 'operations-owner')
  const member = await device(browser, 'operations-member')
  try {
    await signup(owner)
    await signup(member)
    const slug=uniqueSlug()
    const { businessId } = await onboard(owner, 'Operations workspace',slug)
    const workspace = '/workspaces/' + businessId
    const path = workspace + '/operations'
    const page = owner.page
    page.setDefaultTimeout(8_000)
    await page.goto('/workspace')
    await page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('button', { name: 'Services', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Services & Operations' })).toBeVisible()

    await page.getByRole('button', { name: 'Add branch', exact: true }).click()
    await page.getByLabel('Branch name', { exact: true }).fill('East location')
    await page.getByLabel('IANA timezone').fill('UTC')
    await page.getByLabel('Branch address').fill('Synthetic district')
    await page.getByRole('button', { name: 'Save branch', exact: true }).click()
    await expect(page.getByText('East location', { exact: true })).toBeVisible()
    const branch = (await body<OperationsView>(await get(owner.request, path))).branches.find(item => item.name === 'East location')
    if (!branch) throw new Error('New branch is not visible in persisted operations')

    const menu = page.getByRole('navigation', { name: 'Operations sections' })
    await menu.getByRole('button', { name: 'Staff', exact: true }).click()
    await page.getByRole('button', { name: 'Add staff profile' }).click()
    await page.getByLabel('Staff name').fill('Local team member')
    await page.getByLabel('Designation').fill('Service specialist')
    await page.getByLabel('Skills (comma-separated)').fill('Consultation, Scheduling')
    await page.getByRole('checkbox', { name: 'East location', exact: true }).check()
    await page.getByRole('button', { name: 'Save staff profile' }).click()
    await expect(page.getByText('Local team member', { exact: true })).toBeVisible()

    await menu.getByRole('button', { name: 'Categories' }).click()
    await page.getByRole('button', { name: 'Add category' }).click()
    await page.getByLabel('Category name').fill('Initial visits')
    await page.getByRole('button', { name: 'Save category' }).click()
    await expect(page.getByText('Initial visits', { exact: true })).toBeVisible()

    await menu.getByRole('button', { name: 'Services', exact: true }).click()
    await page.getByRole('button', { name: 'Add service' }).click()
    await page.getByLabel('Service name').fill('Initial consultation')
    await page.getByRole('combobox', { name: 'Category', exact: true }).selectOption({ label: 'Initial visits' })
    await page.getByRole('combobox', { name: 'Service mode', exact: true }).selectOption('appointment')
    await page.getByLabel('Price (minor units)').fill('10000')
    await page.getByRole('checkbox', { name: 'East location', exact: true }).check()
    await page.getByRole('checkbox', { name: 'Local team member', exact: true }).check()
    await page.getByRole('button', { name: 'Save service' }).click()
    await expect(page.getByText('Initial consultation', { exact: true })).toBeVisible()

    await page.getByLabel('Search services').fill('missing')
    await expect(page.getByText('No records match these filters.')).toBeVisible()
    await page.getByLabel('Search services').fill('consultation')
    await expect(page.getByText('Initial consultation', { exact: true })).toBeVisible()

    const records = await body<OperationsView>(await get(owner.request, path))
    const person = records.staff.find(item => item.name === 'Local team member')
    const service = records.services.find(item => item.name === 'Initial consultation')
    if (!person || !service) throw new Error('Staff and service must be visible in persisted operations')
    expect(service.staffIds).toEqual([person.id])
    expect(service.branchIds).toEqual([branch.id])

    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000)
    const date = tomorrow.toISOString().slice(0, 10)
    const weekday = tomorrow.getUTCDay()
    const dayName = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][weekday]!
    await menu.getByRole('button', { name: 'Hours and availability' }).click()
    await page.getByRole('button', { name: 'Add weekly interval' }).click()
    await page.getByRole('combobox', { name: 'Day', exact: true }).selectOption({ label: dayName })
    await page.getByLabel('From (HH:MM)').fill('00:00')
    await page.getByLabel('To (HH:MM)').fill('24:00')
    await page.getByRole('button', { name: 'Save schedule' }).click()
    await expect(page.getByText('Changes saved.')).toBeVisible()

    for (const [scope, scopeId] of [['branch', branch.id], ['staff', person.id]]) {
      const response = await post(owner.request, path, {
        kind: 'schedule', scope, scopeId, week: [{ weekday, startMinute: 0, endMinute: 1440 }],
        overrides: [], blocked: [],
      })
      expect(response.ok()).toBe(true)
    }
    const preview = page.getByRole('region', { name: 'Availability preview' })
    await preview.getByRole('combobox', { name: 'Active branch', exact: true }).selectOption(branch.id)
    await preview.getByRole('combobox', { name: 'Appointment service', exact: true }).selectOption(service.id)
    await preview.getByLabel('Search from (UTC)').fill(date + 'T10:00')
    await preview.getByLabel('Search to (UTC)').fill(date + 'T11:00')
    await preview.getByRole('button', { name: 'Check availability' }).click()
    await expect(preview.getByRole('listitem').first()).toContainText('Local team member')
    const screenshot = process.env.QUEUE_REVIEW_SCREENSHOT
    if (screenshot) await page.locator('.operations').screenshot({ path: screenshot, animations: 'disabled' })

    expect((await get(member.request, path)).status()).toBe(404)
    const invitation = await body<{ code: string }>(await post(owner.request, workspace + '/invitations', {
      role: 'branch-member', branchId: branch.id,
    }), 201)
    const accepted = await post(member.request, '/invitations/accept', { code: invitation.code, confirmed: true })
    expect(accepted.status()).toBe(200)
    expect((await get(member.request, path)).status()).toBe(404)
    const restricted = await body<{ branches: { id: string }[] }>(await get(member.request, workspace))
    expect(restricted.branches.map(item => item.id)).toEqual([branch.id])
    const forbidden = await post(member.request, path, {
      kind: 'branch', name: 'Unauthorised branch', active: true, address: '', contact: '', timeZone: 'UTC', isDefault: false,
    })
    expect([403, 404]).toContain(forbidden.status())

    await member.page.setViewportSize({ width: 390, height: 740 })
    await member.page.goto('/workspace')
    await expect(member.page.getByLabel('Authorised branch').getByRole('option', { name: 'East location' })).toBeAttached()
    await expect(member.page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('button', { name: 'Services', exact: true })).toHaveCount(0)
    expect(await member.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

    expect((await put(owner.request,workspace+'/profile',{...profile('Operations workspace',slug),published:true})).status()).toBe(204)
    const roster=await body<{members:{userId:string;loginName:string}[]}>(await get(owner.request,workspace+'/roster'))
    const worker=roster.members.find(item=>item.loginName===member.handle)
    if(!worker)throw new Error('Synthetic branch member missing')
    const grant=workspace+'/members/'+worker.userId
    expect((await post(owner.request,grant,{operation:'assign',role:'receptionist',branchId:branch.id})).status()).toBe(204)
    expect((await get(member.request,workspace+'/appointments')).status()).toBe(404)
    await signin(member)
    expect((await get(member.request,workspace+'/appointments')).status()).toBe(200)
    const scopedCatalog=await body<{branches:{id:string}[]}>(await get(member.request,workspace+'/booking/catalog'))
    expect(scopedCatalog.branches.map(item=>item.id)).toEqual([branch.id])
    const payload={branchId:branch.id,serviceId:service.id,staffId:person.id,start:Date.parse(date+'T10:00Z'),
      customerName:'Synthetic delegated booking',guestKey:Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url'),
      notes:'',contact:'',answers:[]}
    const denied=await post(member.request,workspace+'/appointments',{...payload,branchId:'main'},{'Idempotency-Key':crypto.randomUUID()})
    expect([403,404,409]).toContain(denied.status())
    const booking=await body<{id:string}>(await post(member.request,workspace+'/appointments',payload,
      {'Idempotency-Key':crypto.randomUUID()}),201)
    expect((await post(member.request,workspace+'/appointments/'+booking.id,{operation:'confirm'})).status()).toBe(200)
    const attempt=await post(member.request,workspace+'/queue',{operation:'lane',branchId:branch.id,name:'Denied settings',mode:'fcfs'},
      {'Idempotency-Key':crypto.randomUUID()})
    expect([403,404,409]).toContain(attempt.status())
    expect((await get(member.request,workspace+'/customers')).status()).toBe(404)
    expect((await post(owner.request,grant,{operation:'revoke'})).status()).toBe(204)
    expect((await get(member.request,workspace+'/appointments')).status()).toBe(404)
  } finally {
    await Promise.all([owner.context.close(), member.context.close()])
  }
})


test('operations writes replay a stable key and reject one concurrent stale schedule revision', async ({ browser }) => {
  const owner = await device(browser, 'schedule-race')
  const anotherConnection = await browser.newContext({ baseURL: 'http://localhost:8793' })
  try {
    await signup(owner)
    const { businessId } = await onboard(owner, 'Schedule concurrency', uniqueSlug())
    await anotherConnection.addCookies(await owner.context.cookies())
    const path = '/workspaces/' + businessId + '/operations'
    const creation = {
      kind: 'schedule', scope: 'business', scopeId: '',
      week: [{ weekday: 1, startMinute: 540, endMinute: 1020 }], overrides: [], blocked: [],
    }
    const headers = { 'Idempotency-Key': crypto.randomUUID() }
    const created = await body<{ id: string }>(await post(owner.request, path, creation, headers))
    const replayed = await body<{ id: string }>(await post(anotherConnection.request, path, creation, headers))
    expect(replayed.id).toBe(created.id)
    const conflict = await post(owner.request, path, { ...creation, week: [] }, headers)
    expect(conflict.status()).toBe(409)

    const view = await body<{ rules: { id: string; version: number; week: { startMinute: number }[] }[] }>(await get(owner.request, path))
    const original = view.rules.find(rule => rule.id === created.id)
    if (!original) throw new Error('Expected a persisted schedule')
    expect(original.version).toBe(1)
    const responses = await Promise.all([owner.request, anotherConnection.request].map((request, index) =>
      post(request, path, {
        ...creation, id: created.id, version: original.version,
        week: [{ weekday: 1, startMinute: 600 + index * 30, endMinute: 1020 }],
      }),
    ))
    expect(responses.map(response => response.status()).sort((a, b) => a - b)).toEqual([200, 409])
    const finalView = await body<typeof view>(await get(owner.request, path))
    const final = finalView.rules.find(rule => rule.id === created.id)
    expect(final?.version).toBe(2)
    expect(final?.week[0]?.startMinute).toBe(responses[0]?.ok() ? 600 : 630)
  } finally {
    await Promise.all([owner.context.close(), anotherConnection.close()])
  }
})

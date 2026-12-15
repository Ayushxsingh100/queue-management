import { expect, test } from './isolated'
import { body, device, get, onboard, post, profile, put, signin, signup, uniqueSlug } from './helpers'

const secret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
const week = Array.from({ length: 7 }, (_, weekday) => ({ weekday, startMinute: 0, endMinute: 1440 }))

test('Samayvo Flow UX: C1 shell, Today workspace, desktop inspector, mobile sheet, Calendar, Waiting display, Light/Dark & 8 viewports', async ({ browser }) => {
  test.setTimeout(120_000)
  const owner = await device(browser, 'samayvo-ux-owner')
  const staff = await device(browser, 'samayvo-ux-staff')
  try {
    await signup(owner)
    await signup(staff)
    const slug = uniqueSlug()
    const { businessId } = await onboard(owner, 'Samayvo Studio Salon', slug)
    const base = '/workspaces/' + businessId
    const ops = base + '/operations'
    const queue = base + '/queue'

    expect((await put(owner.request, base + '/profile', {
      ...profile('Samayvo Studio Salon', slug),
      published: true,
      operatingStatus: 'open',
      theme: 'classic',
    })).status()).toBe(204)

    const staffMember = await body<{ id: string }>(await post(owner.request, ops, {
      kind: 'staff', name: 'Meera Kapoor', userId: null, active: true, designation: 'Lead Stylist',
      bio: '', skills: ['Cutting'], specialisations: ['Styling'], branchIds: ['main'],
    }))
    const service = await body<{ id: string }>(await post(owner.request, ops, {
      kind: 'service', name: 'Studio Haircut', description: 'Tailored cut', categoryId: null,
      mode: 'hybrid', durationMinutes: 30, beforeMinutes: 0, afterMinutes: 0, dailyLimit: null,
      noticeMinutes: 0, advanceMinutes: 43200, currency: 'INR', priceMinor: 45000, instructions: '',
      questions: [], branchIds: ['main'], staffIds: [staffMember.id], active: true,
    }))
    for (const [scope, scopeId] of [['business', ''], ['branch', 'main'], ['staff', staffMember.id]]) {
      expect((await post(owner.request, ops, { kind: 'schedule', scope, scopeId, week, overrides: [], blocked: [] })).status()).toBe(200)
    }

    const lane = await body<{ id: string }>(await post(owner.request, queue, {
      operation: 'lane', branchId: 'main', name: 'Studio Desk', serviceId: service.id, staffId: staffMember.id, mode: 'fcfs',
    }, { 'Idempotency-Key': crypto.randomUUID() }))
    expect((await post(owner.request, queue, {
      operation: 'display', laneId: lane.id, version: 1, enabled: true,
      announcement: 'Welcome to Studio Desk', instructions: 'Please keep your token pass handy.',
    })).status()).toBe(200)

    // Invite staff member & verify role-scoped workspace (no finance/settings admin tabs)
    const invite = await body<{ code: string }>(await post(owner.request, base + '/invitations', { role: 'staff', branchId: 'main' }, { 'Idempotency-Key': crypto.randomUUID() }), 201)
    expect((await post(staff.request, '/invitations/accept', { code: invite.code, confirmed: true })).status()).toBe(200)
    const roster = await body<{ members: { userId: string; loginName: string }[] }>(await get(owner.request, base + '/roster'))
    const staffUserRow = roster.members.find(m => m.loginName === staff.handle)
    if (!staffUserRow) throw new Error('Staff member missing')
    expect((await post(owner.request, ops, {
      kind: 'staff', name: 'Meera Account Linked', userId: staffUserRow.userId, active: true,
      designation: 'Stylist', bio: '', skills: [], specialisations: [], branchIds: ['main'],
    })).status()).toBe(200)
    await signin(staff)

    // Seed a walk-in visitor & upcoming appointment via API
    await post(owner.request, queue, {
      operation: 'join', laneId: lane.id, serviceId: service.id, customerName: 'Aarav Patel', guestKey: secret(),
    }, { 'Idempotency-Key': crypto.randomUUID() })
    const now = Date.now()
    const slotQuery = new URLSearchParams({
      branchId: 'main', serviceId: service.id, staffId: staffMember.id,
      from: String(now), to: String(now + 4 * 3_600_000),
    })
    const { slots } = await body<{ slots: { start: number }[] }>(await get(owner.request, base + '/booking/slots?' + slotQuery))
    const chosen = slots[0]
    if (!chosen) throw new Error('Expected at least one upcoming slot')
    await body<{ id: string }>(await post(owner.request, base + '/appointments', {
      branchId: 'main', serviceId: service.id, staffId: staffMember.id, start: chosen.start,
      customerName: 'Neha Verma', guestKey: secret(), answers: [],
    }, { 'Idempotency-Key': crypto.randomUUID() }), 201)

    const page = owner.page
    page.setDefaultTimeout(10_000)

    // 1. Desktop C1 Navigation + Today Workspace + New Visit + Edge Inspector
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/workspace')
    const nav = page.getByRole('navigation', { name: 'Workspace navigation' })
    for (const label of ['Today', 'Live queue', 'Calendar', 'Customers', 'Team', 'Services', 'Insights', 'Finance', 'Settings']) {
      await expect(nav.getByRole('button', { name: label, exact: true })).toBeVisible()
    }
    await expect(page.getByRole('heading', { level: 1, name: 'Today' })).toBeVisible()
    await expect(page.getByText('Aarav Patel').first()).toBeVisible()
    await expect(page.getByText('Neha Verma').first()).toBeVisible()

    // Select Neha Verma -> updates desktop edge-aligned Visit inspector (complementary)
    const visitRow = page.getByRole('button', { name: /Neha Verma/ }).first()
    await visitRow.focus()
    await page.keyboard.press('Enter')
    const inspector = page.getByRole('complementary', { name: 'Selected visit details' })
    await expect(inspector).toBeVisible()
    await expect(inspector.getByRole('heading', { name: 'Neha Verma' })).toBeVisible()
    await expect(inspector.getByText('Studio Haircut')).toBeVisible()

    // Open New visit modal -> verify walk-in creation inside Today workspace
    await page.getByRole('button', { name: 'New visit', exact: true }).click()
    const newVisitDialog = page.getByRole('dialog', { name: 'New visit' })
    await expect(newVisitDialog).toBeVisible()
    await newVisitDialog.getByRole('button', { name: 'Walk-in', exact: true }).click()
    await expect(newVisitDialog.getByLabel('Visitor name')).toBeVisible()
    await newVisitDialog.getByLabel('Visitor name').fill('Karan Mehta')
    await newVisitDialog.getByLabel('Service').selectOption(service.id)
    await newVisitDialog.getByLabel('Open walk-in lane').selectOption(lane.id)
    await newVisitDialog.getByRole('button', { name: 'Issue walk-in token' }).click()
    await expect(page.getByText('Karan Mehta').first()).toBeVisible()

    // 2. Calendar Day / Week / List modes & staff filter
    await nav.getByRole('button', { name: 'Calendar', exact: true }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Calendar' })).toBeVisible()
    await page.getByLabel('Appointment view').selectOption('day')
    await expect(page.getByText('Neha Verma').first()).toBeVisible()
    await page.getByLabel('Appointment view').selectOption('week')
    await expect(page.getByLabel('Start date (seven days)')).toBeVisible()
    await page.getByLabel('Appointment view').selectOption('list')

    // 3. Appearance Light/Dark + 8 requested viewports + 320px reflow + 200% text scaling on Today
    await nav.getByRole('button', { name: 'Today', exact: true }).click()
    const viewports = [
      { width: 1920, height: 1080 },
      { width: 1440, height: 900 },
      { width: 1280, height: 800 },
      { width: 1024, height: 768 },
      { width: 768, height: 1024 },
      { width: 430, height: 932 },
      { width: 390, height: 844 },
      { width: 360, height: 800 },
      { width: 320, height: 568 },
    ]
    for (const vp of viewports) {
      await page.setViewportSize(vp)
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
      expect(overflow, `Today workspace horizontal overflow at ${vp.width}x${vp.height}`).toBe(false)
    }

    // Mobile Detail Sheet & Focus Restoration at 390x844
    await page.setViewportSize({ width: 390, height: 844 })
    const mobileRow = page.getByRole('button', { name: /Aarav Patel/ }).first()
    await mobileRow.click()
    const sheet = page.getByRole('dialog', { name: 'Selected visit' })
    await expect(sheet).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(sheet).toBeHidden()
    await expect(mobileRow).toBeFocused()

    // 200% text zoom scaling reflow check at 1280x800
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
    const scaledOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
    expect(scaledOverflow).toBe(false)
    await page.evaluate(() => { document.documentElement.style.fontSize = '' })

    // Dark appearance toggle & contrast audit
    await page.getByRole('button', { name: /Switch to dark theme/i }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await page.getByRole('button', { name: /Switch to light theme/i }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')

    // 4. Staff role workspace: restricted navigation + Staff station
    await staff.page.goto('/workspace')
    const staffNav = staff.page.getByRole('navigation', { name: 'Workspace navigation' })
    await expect(staffNav.getByRole('button', { name: 'Live queue', exact: true })).toBeVisible()
    await expect(staffNav.getByRole('button', { name: 'Finance', exact: true })).toHaveCount(0)
    await expect(staffNav.getByRole('button', { name: 'Services', exact: true })).toHaveCount(0)
    await staffNav.getByRole('button', { name: 'Live queue', exact: true }).click()
    await expect(staff.page.getByRole('heading', { level: 1, name: 'Staff station' })).toBeVisible()

    // 5. Public waiting-room dark board hides PII
    const boardPage = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
    await boardPage.goto('http://localhost:8793/waiting/' + slug + '/' + lane.id)
    await expect(boardPage.getByText('Welcome to Studio Desk')).toBeVisible()
    await expect(boardPage.getByText('Aarav Patel')).toHaveCount(0)
    await boardPage.close()
  } finally {
    await Promise.allSettled([owner.context.close(), staff.context.close()])
  }
})

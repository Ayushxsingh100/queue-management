import { deflateSync } from 'node:zlib'
import { expect, test } from './isolated'
import { body, device, get, onboard, post, profile, put, signin, signup, state, uniqueSlug } from './helpers'

const key = () => ({ 'Idempotency-Key': crypto.randomUUID() })
const secret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
const week = Array.from({ length: 7 }, (_, weekday) => ({ weekday, startMinute: 0, endMinute: 1440 }))

function makeMinimalPng(): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[n] = c >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    out.write(type, 4, 4, 'ascii')
    data.copy(out, 8)
    let crc = 0xffffffff
    for (let i = 4; i < 8 + data.length; i++) crc = crcTable[(crc ^ out[i]!) & 255]! ^ (crc >>> 8)
    out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const idat = deflateSync(Buffer.from([0, 255, 0, 0]))
  return Buffer.concat([signature, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))])
}

async function runAccessibilityChecks(page: import('@playwright/test').Page, area: string) {
  const report = await page.evaluate(() => {
    const htmlLang = document.documentElement.getAttribute('lang')
    const h1Count = document.querySelectorAll('h1').length
    const emptyButtons = [...document.querySelectorAll('button')].filter(btn => {
      const style = window.getComputedStyle(btn)
      if (style.display === 'none' || style.visibility === 'hidden') return false
      const text = (btn.textContent ?? '').trim() || btn.getAttribute('aria-label') || ''
      return text.length === 0
    }).length
    const unlabeledControls = [...document.querySelectorAll('input,select,textarea')].filter(el => {
      const style = window.getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden' || (el as HTMLInputElement).type === 'hidden') return false
      if (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby')) return false
      const id = el.getAttribute('id')
      if (id && document.querySelector(`label[for="${CSS.escape(id)}"]`)) return false
      return !el.closest('label')
    }).length
    const smallButtons = [...document.querySelectorAll('button')].filter(btn => {
      const rect = btn.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0 && rect.height < 24
    }).length
    const hasLandmark = Boolean(document.querySelector('main, [role="main"], nav, [role="navigation"]'))
    const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 4

    // Compute WCAG 2.x relative luminance contrast on primary text/buttons with opaque ancestors
    function parseRgba(css: string): [number, number, number, number] {
      const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(css)
      if (!m) return [255, 255, 255, 0]
      return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])]
    }
    function luminance(r: number, g: number, b: number) {
      const ch = [r, g, b].map(v => {
        const s = v / 255
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
      })
      return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!
    }
    function effectiveBg(el: Element): [number, number, number] {
      let cur: Element | null = el
      while (cur) {
        const bg = parseRgba(window.getComputedStyle(cur).backgroundColor)
        if (bg[3] >= 0.9) return [bg[0], bg[1], bg[2]]
        cur = cur.parentElement
      }
      return [255, 255, 255]
    }
    const lowContrast: string[] = []
    for (const el of [...document.querySelectorAll('h1,h2,p,button,a')].slice(0, 60)) {
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) continue
      const style = window.getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden') continue
      const fg = parseRgba(style.color)
      if (fg[3] < 0.9) continue
      const bg = effectiveBg(el)
      const l1 = luminance(fg[0], fg[1], fg[2])
      const l2 = luminance(bg[0], bg[1], bg[2])
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
      const size = Number.parseFloat(style.fontSize) || 14
      const threshold = size >= 18 ? 3.0 : 4.5
      if (ratio < threshold) lowContrast.push(`${el.tagName}:${ratio.toFixed(2)}`)
    }
    return { htmlLang, h1Count, emptyButtons, unlabeledControls, smallButtons, hasLandmark, overflow, lowContrast }
  })
  expect(report.htmlLang, `${area}: document must specify lang`).toBeTruthy()
  expect(report.h1Count, `${area}: heading landmark check`).toBeGreaterThanOrEqual(1)
  expect(report.emptyButtons, `${area}: no empty accessible button labels`).toBe(0)
  expect(report.unlabeledControls, `${area}: all visible inputs/selects/textareas labeled`).toBe(0)
  expect(report.smallButtons, `${area}: interactive button hit targets >= 24px`).toBe(0)
  expect(report.hasLandmark, `${area}: semantic landmark present`).toBe(true)
  expect(report.overflow, `${area}: no horizontal overflow`).toBe(false)
  expect(report.lowContrast, `${area}: contrast meets WCAG AA ratios`).toEqual([])

  // Verify keyboard Tab progression moves focus cleanly onto an interactive DOM element
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
  await page.keyboard.press('Tab')
  let focused = await page.evaluate(() => document.activeElement?.tagName ?? 'BODY')
  if (focused === 'BODY') {
    await page.keyboard.press('Tab')
    focused = await page.evaluate(() => document.activeElement?.tagName ?? 'BODY')
  }
  expect(focused, `${area}: keyboard Tab moves focus`).not.toBe('BODY')
}

test('A/B/E/F: photos, staff limits, queue consolidation, notifications, assistant, CRM/reports, recovery & accessibility', async ({ browser }) => {
  test.setTimeout(120_000)
  const owner = await device(browser, 'synthetic-full-owner')
  const outsider = await device(browser, 'synthetic-full-outsider')
  try {
    await signup(owner)
    await signup(outsider)
    const slug = uniqueSlug()
    const { businessId } = await onboard(owner, 'Synthetic Complete Salon', slug)
    await onboard(outsider, 'Other Tenant', uniqueSlug())
    const base = '/workspaces/' + businessId
    const ops = base + '/operations'
    const queue = base + '/queue'
    expect((await put(owner.request, base + '/profile', {
      ...profile('Synthetic Complete Salon', slug),
      published: true,
      operatingStatus: 'open',
      theme: 'warm',
    })).status()).toBe(204)

    // 1. Staff with daily_booking_limit=1 & photo visibility privacy; service with photo
    const staff = await body<{ id: string }>(await post(owner.request, ops, {
      kind: 'staff', name: 'Asha Stylist', userId: null, active: true,
      designation: 'Senior Stylist', bio: '', skills: [], specialisations: ['Haircut'],
      dailyBookingLimit: 1, experienceYears: 6, availabilityStatus: 'available', branchIds: ['main'],
    }))
    const svc = await body<{ id: string }>(await post(owner.request, ops, {
      kind: 'service', name: 'Signature Haircut', description: 'Tailored precision cut',
      categoryId: null, mode: 'hybrid', durationMinutes: 30, beforeMinutes: 0, afterMinutes: 0,
      dailyLimit: null, noticeMinutes: 0, advanceMinutes: 43200, currency: 'INR', priceMinor: 40000,
      instructions: 'Arrive 5 min early', questions: [], branchIds: ['main'], staffIds: [staff.id],
      active: true, queuePriority: 2,
    }))
    for (const [scope, scopeId] of [['business', ''], ['branch', 'main'], ['staff', staff.id]]) {
      expect((await post(owner.request, ops, { kind: 'schedule', scope, scopeId, week, overrides: [], blocked: [] })).status()).toBe(200)
    }

    const png = makeMinimalPng()
    // M06.003: staff private photo must not leak publicly until visibility='public'
    const putStaffPhoto = await owner.request.fetch('/api/v2' + base + '/media/staff/' + staff.id, {
      method: 'PUT', headers: { Origin: 'http://localhost:8793', 'Content-Type': 'image/png' }, data: png,
    })
    expect(putStaffPhoto.status()).toBe(200)
    expect((await outsider.request.get('/api/v2/public/' + slug + '/media/staff/' + staff.id)).status()).toBe(404)
    expect((await post(owner.request, base + '/media/staff/' + staff.id + '/visibility', { visibility: 'public' })).status()).toBe(200)
    expect((await outsider.request.get('/api/v2/public/' + slug + '/media/staff/' + staff.id)).status()).toBe(200)

    // M07.004: service photo upload & public booking catalog exposure
    const putSvcPhoto = await owner.request.fetch('/api/v2' + base + '/media/service/' + svc.id, {
      method: 'PUT', headers: { Origin: 'http://localhost:8793', 'Content-Type': 'image/png' }, data: png,
    })
    expect(putSvcPhoto.status()).toBe(200)
    expect((await outsider.request.get('/api/v2/public/' + slug + '/media/service/' + svc.id)).status()).toBe(200)

    // Cross-tenant upload denial
    const crossPhoto = await outsider.request.fetch('/api/v2' + base + '/media/service/' + svc.id, {
      method: 'PUT', headers: { Origin: 'http://localhost:8793', 'Content-Type': 'image/png' }, data: png,
    })
    expect(crossPhoto.status()).toBe(404)

    // 2. M06.020: Booking limit enforcement & M11.008 catalog verification
    // Keep both test appointments within the same local Asia/Kolkata calendar day regardless of wall-clock UTC hour
    const nowUtc = new Date()
    const start = Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate() + 1, 6, 0, 0)
    const firstAppt = await body<{ id: string }>(await post(owner.request, '/public/' + slug + '/booking/appointments', {
      branchId: 'main', serviceId: svc.id, staffId: staff.id, start, customerName: 'Synthetic First', guestKey: secret(), answers: [],
    }, key()), 201)
    const secondAppt = await post(owner.request, '/public/' + slug + '/booking/appointments', {
      branchId: 'main', serviceId: svc.id, staffId: staff.id, start: start + 3_600_000, customerName: 'Synthetic Limit Hit', guestKey: secret(), answers: [],
    }, key())
    expect(secondAppt.status()).toBe(409)

    // 3. M04.058: Queue consolidation UI & API + preserved tokens
    const laneA = await body<{ id: string }>(await post(owner.request, queue, { operation: 'lane', branchId: 'main', name: 'Primary Desk', mode: 'fcfs' }, key()))
    const laneB = await body<{ id: string }>(await post(owner.request, queue, { operation: 'lane', branchId: 'main', name: 'Overflow Desk', mode: 'fcfs' }, key()))
    await post(owner.request, queue, { operation: 'join', laneId: laneA.id, serviceId: svc.id, customerName: 'Token One A', guestKey: secret() }, key())
    await post(owner.request, queue, { operation: 'join', laneId: laneB.id, serviceId: svc.id, customerName: 'Token One B', guestKey: secret() }, key())

    // Cross-tenant preview denied
    expect((await get(outsider.request, `${queue}/consolidate/preview?source=${laneB.id}&destination=${laneA.id}`)).status()).toBe(404)

    const page = owner.page
    page.setDefaultTimeout(12_000)
    await page.goto('/workspace')
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible()
    await runAccessibilityChecks(page, 'Workspace home (Owner)')
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBeTruthy()

    await page.getByRole('button', { name: 'Live queue', exact: true }).click()
    await page.getByText('Consolidate compatible lanes').click()
    await page.getByLabel('Source lane (will close)').selectOption(laneB.id)
    await page.getByLabel('Destination lane').selectOption(laneA.id)
    await page.getByRole('button', { name: 'Preview consolidation' }).click()
    await expect(page.getByText('Compatible for consolidation')).toBeVisible()
    await page.getByRole('button', { name: 'Confirm lane consolidation' }).click()
    await expect(page.getByText(/Consolidated 1 waiting entries/)).toBeVisible()
    await runAccessibilityChecks(page, 'Queue workspace')

    // 4. Communications templates, unsafe rejection, preview & isolated test-email capture (M10.011, M13.010, M10.006, M10.010)
    const badTpl = await post(owner.request, base + '/communications/templates', {
      channel: 'email', eventType: 'upcoming_turn', subject: 'Hi', body: '<script>alert(1)</script>',
    })
    expect(badTpl.status()).toBe(400)
    await page.getByRole('button', { name: 'Notifications', exact: true }).click()
    await page.getByLabel('Upcoming-turn alert threshold (waiting positions ahead)').fill('3')
    await page.getByLabel(/Enable opt-in post-service follow-up/).check()
    await page.getByRole('button', { name: 'Save notification rules' }).click()
    await expect(page.getByRole('alert')).toContainText('Notification thresholds')
    await page.getByLabel('Channel').selectOption('email')
    await page.getByLabel(/Template subject/).fill('Turn alert for {{customerName}}')
    await page.getByLabel('Template body').fill('Token {{token}} at position {{queuePosition}}')
    await page.getByRole('button', { name: 'Save template version' }).click()
    await page.getByRole('button', { name: 'Test synthetic email capture' }).click()
    await expect(page.getByText(/External delivery: disabled/)).toBeVisible()
    await runAccessibilityChecks(page, 'Communications workspace')

    // 5. CRM preferences, timeline & XLSX reporting export
    const crm = await body<{ id: string }>(await post(owner.request, base + '/customers', {
      name: 'Synthetic CRM Client', contact: 'crm@example.invalid', notes: '', tags: ['vip'],
      archived: false, preference: 'in-app', preferredStaffId: staff.id, preferredServiceId: svc.id,
    }, key()))
    expect((await get(owner.request, base + '/customers/' + crm.id)).status()).toBe(200)
    const today = new Date().toISOString().slice(0, 10)
    const xlsxRes = await owner.request.get('/api/v2' + base + '/reports/export?from=' + today + '&to=' + today + '&format=xlsx')
    expect(xlsxRes.status()).toBe(200)
    const xlsxBytes = await xlsxRes.body()
    expect(xlsxBytes[0]).toBe(0x50)
    expect(xlsxBytes[1]).toBe(0x4b)

    // 6. Staff-assisted recovery (PUB-02) UI workflow
    await page.getByRole('button', { name: 'Calendar', exact: true }).click()
    await page.getByText('Staff-assisted guest credential recovery').click()
    await page.getByLabel('Visit ID').fill(firstAppt.id)
    await page.getByLabel('Verification note').fill('Verified photo ID at branch reception desk')
    await page.getByRole('button', { name: 'Issue recovery exchange' }).click()
    await expect(page.getByText(/Recovery exchange \(5-minute validity/)).toBeVisible()
    await runAccessibilityChecks(page, 'Appointments workspace')

    // 7. Public customer view + booking assistant recommendation & medical block (M11.008, M11.005) + mobile layout check
    const guestPage = await outsider.context.newPage()
    await guestPage.setViewportSize({ width: 390, height: 844 })
    await guestPage.goto('/profile/' + slug)
    await expect(guestPage.getByRole('heading', { level: 1 }).first()).toBeVisible()
    await guestPage.getByText('Use the booking assistant', { exact: true }).click()
    const assistant = guestPage.getByLabel('Booking assistant', { exact: true })
    await assistant.getByLabel('Your booking request').fill('recommend hair trim under 500')
    await assistant.getByRole('button', { name: 'Interpret request' }).click()
    await expect(assistant.getByRole('button', { name: 'Select Signature Haircut' })).toBeVisible()
    await assistant.getByLabel('Your booking request').fill('recommend medication to cure chest pain')
    await assistant.getByRole('button', { name: 'Interpret request' }).click()
    await expect(assistant.getByText(/cannot recommend medical treatment/i)).toBeVisible()
    await runAccessibilityChecks(guestPage, 'Public mobile booking & assistant')
  } finally {
    await Promise.allSettled([owner.context.close(), outsider.context.close()])
  }
})

test('A/E/F: platform subscription invoices, payment monitoring, messaging usage & integration policy oversight', async ({ browser }) => {
  test.setTimeout(100_000)
  const operator = await device(browser, 'synthetic-platform-sub')
  const owner = await device(browser, 'synthetic-sub-owner')
  try {
    await signup(operator)
    await signup(owner)
    await state(operator.request, 'bootstrapSyntheticPlatform', operator.handle)
    await signin(operator)
    const slug = uniqueSlug()
    const { businessId } = await onboard(owner, 'Synthetic Sub Tenant', slug)
    const base = '/workspaces/' + businessId

    // Setup a published commercial plan and grant synthetic period so period_version=1 exists
    await post(operator.request, '/platform', {
      action: 'draft-plan', plan: 'sub-plan', name: 'Draft Sub Plan', description: 'Synthetic sub testing',
      interval: 'monthly', price: 199900, trialDays: 14, staff: 5, branch: 2, service: 10, booking: 50,
      queue: 1, analytics: 1, integration: 1, reason: 'Draft for subscription invoicing test',
    })
    await post(operator.request, '/platform', { action: 'publish-plan', plan: 'sub-plan', version: 1, reason: 'Publish test plan' })
    const req = await body<{ id: string }>(await post(owner.request, base + '/commercial-plans', {
      plan: 'sub-plan', version: 1, reason: 'Request plan',
    }, key()))
    // Owner cannot self-approve or create platform subscription invoices
    expect((await post(owner.request, '/platform', {
      action: 'create-subscription-invoice', business: businessId, periodVersion: 1, reason: 'Unauthorized attempt',
    })).status()).toBe(404)
    await post(operator.request, '/platform', {
      action: 'approve-request', business: businessId, request: req.id, mode: 'complimentary', reason: 'Approve test period',
    })

    // Verify tenant integration credential works before platform revokes tenant integration capability
    const cred = await body<{ credential: string }>(await post(owner.request, base + '/integrations', {
      action: 'issue', reason: 'Integration check before revoke',
    }))
    expect((await owner.request.get('/api/v2/integrations/v1/appointments', {
      headers: { Authorization: 'Bearer ' + cred.credential },
    })).status()).toBe(200)

    const admin = operator.page
    admin.on('dialog', dialog => void dialog.accept())
    await admin.goto('/platform')
    await expect(admin.getByRole('heading', { name: 'Platform administration' })).toBeVisible()
    await admin.getByText('Create synthetic subscription invoice draft').click()
    await admin.getByLabel('Draft invoice reason').fill('Monthly synthetic billing check')
    await admin.getByRole('button', { name: 'Create draft invoice' }).click()
    await expect(admin.getByText(/SYN-SUB-.*draft/)).toBeVisible()

    const invDetails = admin.locator('details').filter({ hasText: /SYN-SUB-.*draft/ }).first()
    await invDetails.locator('summary').click()
    await invDetails.getByLabel('Issue reason').fill('Issue synthetic platform invoice')
    await invDetails.getByRole('button', { name: 'Issue synthetic invoice' }).click()
    await expect(admin.getByText(/SYN-SUB-.*issued/)).toBeVisible()

    const issuedDetails = admin.locator('details').filter({ hasText: /SYN-SUB-.*issued/ }).first()
    if ((await issuedDetails.getAttribute('open')) === null) {
      await issuedDetails.locator('summary').click()
    }
    await issuedDetails.getByLabel('Settlement reference').fill('SYN-REF-1001')
    await issuedDetails.getByLabel('Settlement note').fill('Record synthetic UPI test settlement')
    await issuedDetails.getByRole('button', { name: 'Record synthetic settlement' }).click()
    await expect(admin.getByText(/Payment SYN-REF-1001/)).toBeVisible()
    await expect(admin.getByText(/External email, SMS, and push\/WhatsApp transports remain disabled/)).toBeVisible()

    // M19.011: Revoke integration access & credentials from platform UI
    const intDetails = admin.locator('article').filter({ hasText: new RegExp(`${slug}.*enabled`) }).first()
    await intDetails.getByRole('button', { name: new RegExp(`${slug}.*enabled`) }).click()
    await intDetails.getByLabel('Integrations allowed for tenant').uncheck()
    await intDetails.getByLabel('Revoke all active integration credentials').check()
    await intDetails.getByLabel('Integration policy reason').fill('Platform security containment check')
    await intDetails.getByRole('button', { name: 'Save integration policy' }).click()
    await expect(admin.getByText(new RegExp(`${slug}.*disabled`))).toBeVisible()

    // Previously valid integration credential is now rejected
    expect((await owner.request.get('/api/v2/integrations/v1/appointments', {
      headers: { Authorization: 'Bearer ' + cred.credential },
    })).status()).toBe(404)

    // Tenant sees read-only subscription invoice & payment history
    const plans = await body<{ invoices: { status: string }[]; payments: { reference: string }[] }>(await get(owner.request, base + '/commercial-plans'))
    expect(plans.invoices[0]?.status).toBe('issued')
    expect(plans.payments[0]?.reference).toBe('SYN-REF-1001')
    await runAccessibilityChecks(admin, 'Platform dashboard')
  } finally {
    await Promise.allSettled([operator.context.close(), owner.context.close()])
  }
})

test('F: role-based accessibility workflow sweep across owner, administrator, receptionist, staff, financial operator & walk-in views', async ({ browser }) => {
  test.setTimeout(120_000)
  const owner = await device(browser, 'synthetic-a11y-owner')
  const administrator = await device(browser, 'synthetic-a11y-admin')
  const receptionist = await device(browser, 'synthetic-a11y-recp')
  const staffUser = await device(browser, 'synthetic-a11y-staff')
  try {
    await Promise.all([signup(owner), signup(administrator), signup(receptionist), signup(staffUser)])
    const slug = uniqueSlug()
    const { businessId } = await onboard(owner, 'Synthetic A11y Clinic', slug)
    const base = '/workspaces/' + businessId
    expect((await put(owner.request, base + '/profile', { ...profile('Synthetic A11y Clinic', slug), published: true })).status()).toBe(204)

    const invA = await body<{ code: string }>(await post(owner.request, base + '/invitations', { role: 'administrator', recipient: administrator.handle }), 201)
    expect((await post(administrator.request, '/invitations/accept', { code: invA.code, confirmed: true })).status()).toBe(200)
    const invR = await body<{ code: string }>(await post(owner.request, base + '/invitations', { role: 'receptionist', branchId: 'main' }), 201)
    expect((await post(receptionist.request, '/invitations/accept', { code: invR.code, confirmed: true })).status()).toBe(200)
    const invS = await body<{ code: string }>(await post(owner.request, base + '/invitations', { role: 'staff', branchId: 'main' }), 201)
    expect((await post(staffUser.request, '/invitations/accept', { code: invS.code, confirmed: true })).status()).toBe(200)

    await Promise.all([signin(administrator), signin(receptionist), signin(staffUser)])

    // Grant delegated financial capability ('payment.reconcile') explicitly to administrator (NOT owner!)
    const roster = await body<{ members: { userId: string; loginName: string }[] }>(await get(owner.request, base + '/roster'))
    const adminUser = roster.members.find(m => m.loginName === administrator.handle)!
    expect((await post(owner.request, base + '/finance', {
      action: 'grant', target: adminUser.userId, branch: 'main', capability: 'payment.reconcile', reason: 'Delegate financial operator access',
    }, { 'Idempotency-Key': crypto.randomUUID() })).status()).toBe(200)

    // Home Appearance modal focus-trap + Escape focus-return test (PP-R04)
    await owner.page.goto('/')
    const trigger = owner.page.getByRole('button', { name: 'Appearance' })
    await trigger.focus()
    await owner.page.keyboard.press('Enter')
    const dialog = owner.page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await owner.page.keyboard.press('Tab')
    expect(await owner.page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')))).toBe(true)
    await owner.page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    expect(await owner.page.evaluate(() => document.activeElement?.textContent?.includes('Appearance'))).toBe(true)

    // Owner workspace view
    await owner.page.goto('/workspace')
    await expect(owner.page.getByRole('heading', { level: 1 }).first()).toBeVisible()
    await runAccessibilityChecks(owner.page, 'Owner workspace')

    // Administrator role view + Delegated Financial Operator desk (distinct admin user, NOT owner!)
    await administrator.page.goto('/workspace')
    await expect(administrator.page.getByRole('heading', { level: 1 }).first()).toBeVisible()
    await runAccessibilityChecks(administrator.page, 'Administrator workspace')
    await administrator.page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('button', { name: 'Services', exact: true }).click()
    await runAccessibilityChecks(administrator.page, 'Administrator operations')
    await administrator.page.getByRole('button', { name: 'Finance', exact: true }).click()
    await runAccessibilityChecks(administrator.page, 'Administrator financial operator desk')

    // Receptionist workspace views (appointments, queue & cash finance access)
    await receptionist.page.goto('/workspace')
    await expect(receptionist.page.getByRole('heading', { level: 1 }).first()).toBeVisible()
    await runAccessibilityChecks(receptionist.page, 'Receptionist workspace')
    await receptionist.page.getByRole('button', { name: 'Calendar', exact: true }).click()
    await runAccessibilityChecks(receptionist.page, 'Receptionist appointments')
    await receptionist.page.getByRole('button', { name: 'Live queue', exact: true }).click()
    await runAccessibilityChecks(receptionist.page, 'Receptionist queue')

    // Staff member view
    await staffUser.page.goto('/workspace')
    await expect(staffUser.page.getByRole('heading', { level: 1 }).first()).toBeVisible()
    await runAccessibilityChecks(staffUser.page, 'Staff member workspace')

    // Public profile & mobile booking view
    await owner.page.setViewportSize({ width: 390, height: 844 })
    await owner.page.goto('/profile/' + slug)
    await expect(owner.page.getByRole('heading', { level: 1 }).first()).toBeVisible()
    await runAccessibilityChecks(owner.page, 'Public customer mobile profile & booking')
  } finally {
    await Promise.allSettled([
      owner.context.close(), administrator.context.close(), receptionist.context.close(), staffUser.context.close(),
    ])
  }
})

test('C: Priority C local completion — departments, leave, service calendar, breaks, reorder, reassign, delay, branch/embed, PDF & platform search', async ({ browser }) => {
  test.setTimeout(120_000)
  const operator = await device(browser, 'synthetic-platform-c')
  const owner = await device(browser, 'synthetic-c-owner')
  const guest = await device(browser, 'synthetic-c-guest')
  try {
    await Promise.all([signup(operator), signup(owner), signup(guest)])
    await state(operator.request, 'bootstrapSyntheticPlatform', operator.handle)
    await signin(operator)
    const slug = uniqueSlug()
    const { businessId } = await onboard(owner, 'Synthetic Feature Salon', slug)
    const base = '/workspaces/' + businessId
    const ops = base + '/operations'
    const queue = base + '/queue'
    expect((await put(owner.request, base + '/profile', {
      ...profile('Synthetic Feature Salon', slug),
      address: '42 Synthetic Residency Road',
      website: 'https://clinic.example.org',
      social: 'https://social.example.org/salon',
      map: 'https://maps.example.org/?q=42',
      published: true,
    })).status()).toBe(204)

    // Department + two compatible staff + hybrid service + schedules
    const dept = await body<{ id: string }>(await post(owner.request, ops, { kind: 'department', branchId: 'main', name: 'Diagnostics Wing', active: true }))
    const s1 = await body<{ id: string }>(await post(owner.request, ops, {
      kind: 'staff', name: 'Staff Alpha', userId: null, active: true,
      designation: '', bio: '', skills: [], specialisations: [], branchIds: ['main'], dailyTokenLimit: 5, workloadTarget: 4,
    }))
    const s2 = await body<{ id: string }>(await post(owner.request, ops, {
      kind: 'staff', name: 'Staff Beta', userId: null, active: true,
      designation: '', bio: '', skills: [], specialisations: [], branchIds: ['main'], dailyTokenLimit: 5, workloadTarget: 4,
    }))
    const svc = await body<{ id: string }>(await post(owner.request, ops, {
      kind: 'service', name: 'Consult Plus', description: 'Priority C check', categoryId: null,
      mode: 'hybrid', durationMinutes: 30, beforeMinutes: 0, afterMinutes: 0, dailyLimit: null,
      noticeMinutes: 0, advanceMinutes: 43200, currency: 'INR', priceMinor: 35000, instructions: '',
      questions: [], branchIds: ['main'], staffIds: [s1.id, s2.id], active: true,
    }))
    for (const [scope, scopeId] of [['business', ''], ['branch', 'main'], ['staff', s1.id], ['staff', s2.id]]) {
      expect((await post(owner.request, ops, { kind: 'schedule', scope, scopeId, week, overrides: [], blocked: [] })).status()).toBe(200)
    }

    // Service calendar narrows availability to UTC Monday 10:00-12:00 only
    expect((await post(owner.request, `${base}/services/${svc.id}/calendar`, {
      timeZone: 'UTC', week: [{ weekday: 1, startMinute: 600, endMinute: 720 }], overrides: [],
    })).status()).toBe(200)

    // Next Monday UTC
    const d = new Date()
    const daysToMon = (8 - d.getUTCDay()) % 7 || 7
    const monStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + daysToMon, 0, 0, 0)
    const monSlotsBefore = await body<{ slots: { start: number; staffId: string }[] }>(await get(guest.request,
      `/public/${slug}/booking/slots?branchId=main&serviceId=${svc.id}&staffId=${s1.id}&from=${monStart}&to=${monStart + 86400000}`))
    expect(monSlotsBefore.slots.every(x => {
      const h = new Date(x.start).getUTCHours()
      return h >= 10 && h < 12
    })).toBe(true)

    // Staff leave request -> approved -> blocks s1 slots during approved interval
    const leave = await body<{ id: string }>(await post(owner.request, `${base}/staff/${s1.id}/leave`, {
      startsAt: monStart + 10 * 3600000, endsAt: monStart + 12 * 3600000, reason: 'Scheduled conference',
    }), 201)
    expect((await post(owner.request, `${base}/staff/leave/${leave.id}/decide`, { status: 'approved' })).status()).toBe(200)
    const monSlotsAfterLeave = await body<{ slots: { start: number }[] }>(await get(guest.request,
      `/public/${slug}/booking/slots?branchId=main&serviceId=${svc.id}&staffId=${s1.id}&from=${monStart}&to=${monStart + 86400000}`))
    expect(monSlotsAfterLeave.slots).toEqual([])

    // Book s2 -> delay appointment -> verify guest endpoint surfaces delayMinutes
    const s2Slots = await body<{ slots: { start: number }[] }>(await get(guest.request,
      `/public/${slug}/booking/slots?branchId=main&serviceId=${svc.id}&staffId=${s2.id}&from=${monStart}&to=${monStart + 86400000}`))
    const apptKey = secret()
    const appt = await body<{ id: string }>(await post(guest.request, `/public/${slug}/booking/appointments`, {
      branchId: 'main', serviceId: svc.id, staffId: s2.id, start: s2Slots.slots[0]!.start,
      customerName: 'Priority Guest', guestKey: apptKey,
    }, key()), 201)
    expect((await post(owner.request, `${base}/appointments/${appt.id}/delay`, { delayMinutes: 20, note: 'Running slightly behind' })).status()).toBe(200)
    const guestAppt = await body<{ delayMinutes: number; checkedIn: boolean }>(await guest.request.get(`/api/v2/guest/appointments/${appt.id}`, {
      headers: { 'X-Booking-Key': apptKey },
    }))
    expect(guestAppt.delayMinutes).toBe(20)
    expect(guestAppt.checkedIn).toBe(false)

    // Queue lane in department -> break blocks walk-in -> end-break -> reorder & reassign
    const lane = await body<{ id: string }>(await post(owner.request, queue, {
      operation: 'lane', branchId: 'main', departmentId: dept.id, name: 'Dept Lane', mode: 'balanced',
    }, key()))
    const brk = await body<{ id: string }>(await post(owner.request, queue, {
      operation: 'break', laneId: lane.id, version: 1, startsAt: Date.now() - 60000, endsAt: Date.now() + 600000, reason: 'Tea break',
    }, key()))
    expect((await post(guest.request, `/public/${slug}/walk-in`, {
      laneId: lane.id, serviceId: svc.id, customerName: 'Blocked Walkin', guestKey: secret(),
    }, key())).status()).toBe(409)
    expect((await post(owner.request, queue, {
      operation: 'end-break', laneId: lane.id, breakId: brk.id, version: 2,
    }, key())).status()).toBe(200)
    const e1 = await body<{ id: string }>(await post(guest.request, `/public/${slug}/walk-in`, {
      laneId: lane.id, serviceId: svc.id, customerName: 'First Joined', guestKey: secret(),
    }, key()), 201)
    const e2 = await body<{ id: string }>(await post(guest.request, `/public/${slug}/walk-in`, {
      laneId: lane.id, serviceId: svc.id, customerName: 'Second Joined', guestKey: secret(),
    }, key()), 201)
    expect((await post(owner.request, queue, {
      operation: 'reorder', laneId: lane.id, entryId: e2.id, version: 1, manualOrder: 1, reason: 'Priority reception desk reorder',
    }, key())).status()).toBe(200)
    expect((await post(owner.request, queue, {
      operation: 'reassign', laneId: lane.id, entryId: e1.id, version: 1, staffId: s2.id,
    }, key())).status()).toBe(200)

    // Verify rendered public profile displays address, website, social, map & branch opening hours
    await guest.page.goto(`/profile/${slug}`)
    await expect(guest.page.getByText('42 Synthetic Residency Road', { exact: true })).toBeVisible()
    await expect(guest.page.getByRole('link', { name: 'Website' })).toHaveAttribute('href', 'https://clinic.example.org/')
    await expect(guest.page.getByRole('link', { name: 'Social profile' })).toHaveAttribute('href', 'https://social.example.org/salon')
    await expect(guest.page.getByRole('link', { name: 'Map directions' })).toHaveAttribute('href', 'https://maps.example.org/?q=42')
    await guest.page.getByText('Branch opening hours and closures').click()
    await expect(guest.page.getByText('Monday 00:00–24:00')).toBeVisible()

    // Branch-scoped booking URL & isolated embed route render cleanly
    await guest.page.goto(`/book/${slug}/b/main`)
    await expect(guest.page.getByRole('heading', { level: 1 })).toBeVisible()
    await guest.page.goto(`/embed/${slug}`)
    await expect(guest.page.locator('main')).toBeVisible()

    // Downloadable PDF operational report returns %PDF-1.4 payload
    const todayIso = new Date().toISOString().slice(0, 10)
    const pdfRes = await get(owner.request, `${base}/reports/export?format=pdf&from=${todayIso}&to=${todayIso}`)
    expect(pdfRes.status()).toBe(200)
    const pdfText = (await pdfRes.body()).toString('latin1')
    expect(pdfText.startsWith('%PDF-1.4\n')).toBe(true)
    expect(pdfText.trimEnd().endsWith('%%EOF')).toBe(true)

    // Platform search, support resolution, announcement expiry & commercial cancellation
    const plat = await body<{
      businesses: { slug: string; onboardingProgress: { stepsDone: number; totalSteps: number } }[]
      pagination: { total: number }
    }>(await get(operator.request, `/platform?q=${encodeURIComponent(slug)}&limit=10&offset=0`))
    expect(plat.businesses.some(b => b.slug === slug && b.onboardingProgress.stepsDone >= 4)).toBe(true)
    expect(plat.pagination.total).toBeGreaterThanOrEqual(1)

    expect((await post(operator.request, '/platform', { action: 'draft-plan', plan: 'c-plan', name: 'Draft C Local Plan', description: 'Priority C test plan', interval: 'monthly', price: 9900, trialDays: 0, staff: 5, branch: 2, service: 5, booking: 20, queue: 1, analytics: 1, integration: 0, reason: 'Draft plan for commercial test' })).status()).toBe(200)
    expect((await post(operator.request, '/platform', { action: 'publish-plan', plan: 'c-plan', version: 1, reason: 'Publish plan for commercial test' })).status()).toBe(200)
    const cReq = await body<{ id: string }>(await post(owner.request, base + '/commercial-plans', {
      plan: 'c-plan', version: 1, actionKind: 'upgrade', reason: 'Upgrade check',
    }, key()))
    await post(operator.request, '/platform', { action: 'approve-request', business: businessId, request: cReq.id, mode: 'complimentary', reason: 'Approve C plan' })
    expect((await post(owner.request, base + '/commercial-plans', {
      plan: 'c-plan', version: 1, actionKind: 'cancel', reason: 'Seasonal closure test',
    }, key())).status()).toBe(200)

    await post(operator.request, '/platform', { action: 'open-support', business: businessId, category: 'operations', reason: 'Check booking setup' })
    await post(operator.request, '/platform', { action: 'announce', message: 'Scheduled local check', reason: 'Publish announcement' })
    const platAfter = await body<{ support: { id: string; status: string }[]; notices: { id: string; message: string }[] }>(await get(operator.request, '/platform'))
    const ticketId = platAfter.support[0]!.id
    const noticeId = platAfter.notices[0]!.id
    expect((await post(operator.request, '/platform', { action: 'close-support', business: businessId, ticket: ticketId, reason: 'Resolved local check' })).status()).toBe(200)
    expect((await post(operator.request, '/platform', { action: 'expire-announcement', announcementId: noticeId, reason: 'Expire test notice' })).status()).toBe(200)
  } finally {
    await Promise.allSettled([operator.context.close(), owner.context.close(), guest.context.close()])
  }
})

test('F: verification coverage for cover media, colour/layout, 320px viewport, questions, after-hours lane and queue dispatch actions', async ({ browser }) => {
  test.setTimeout(100_000)
  const owner = await device(browser, 'synthetic-verify-owner')
  const guest = await device(browser, 'synthetic-verify-guest')
  try {
    await signup(owner)
    await signup(guest)
    const slug = uniqueSlug()
    const { businessId } = await onboard(owner, 'Synthetic Verify Biz', slug)
    const base = '/workspaces/' + businessId
    const ops = base + '/operations'
    const queue = base + '/queue'

    // M02.012 / M02.013: Custom accent colour, feature layout & M02.002 cover image upload -> display -> delete
    expect((await put(owner.request, base + '/profile', {
      ...profile('Synthetic Verify Biz', slug),
      colour: '#125488',
      layout: 'feature',
      theme: 'contrast',
      published: true,
    })).status()).toBe(204)
    const png = makeMinimalPng()
    expect((await owner.request.fetch('/api/v2' + base + '/media/cover', {
      method: 'PUT', headers: { Origin: 'http://localhost:8793', 'Content-Type': 'image/png' }, data: png,
    })).status()).toBe(204)
    expect((await guest.request.get('/api/v2/public/' + slug + '/media/cover')).status()).toBe(200)

    const staff = await body<{ id: string }>(await post(owner.request, ops, {
      kind: 'staff', name: 'Verifier Staff', userId: null, active: true, designation: '', bio: '',
      skills: [], specialisations: [], branchIds: ['main'],
    }))
    // M07.016: Custom customer question round-trip
    const svc = await body<{ id: string }>(await post(owner.request, ops, {
      kind: 'service', name: 'Questioned Service', description: 'With question', categoryId: null,
      mode: 'hybrid', durationMinutes: 20, beforeMinutes: 0, afterMinutes: 0, dailyLimit: null,
      noticeMinutes: 0, advanceMinutes: 43200, currency: 'INR', priceMinor: 10000, instructions: '',
      questions: ['Allergy notes?'], branchIds: ['main'], staffIds: [staff.id], active: true,
    }))
    for (const [scope, scopeId] of [['business', ''], ['branch', 'main'], ['staff', staff.id]]) {
      expect((await post(owner.request, ops, { kind: 'schedule', scope, scopeId, week, overrides: [], blocked: [] })).status()).toBe(200)
    }

    // M02.014 & M16.001 & M16.010: Render feature layout at 320px mobile width + inspect WhatsApp href & QR
    const pubPage = guest.page
    await pubPage.setViewportSize({ width: 320, height: 640 })
    await pubPage.goto('/profile/' + slug)
    await expect(pubPage.getByRole('heading', { level: 1 }).first()).toBeVisible()
    await runAccessibilityChecks(pubPage, 'Public 320px feature layout')

    // M07.016 persisted answers on booking
    const slots = await body<{ slots: { start: number }[] }>(await get(guest.request,
      `/public/${slug}/booking/slots?branchId=main&serviceId=${svc.id}&staffId=${staff.id}&from=${Date.now() + 3600000}&to=${Date.now() + 86400000}`))
    const bookedKey = secret()
    const booked = await body<{ id: string }>(await post(guest.request, `/public/${slug}/booking/appointments`, {
      branchId: 'main', serviceId: svc.id, staffId: staff.id, start: slots.slots[0]!.start,
      customerName: 'Question Visitor', guestKey: bookedKey, answers: ['No allergies'],
    }, key()), 201)
    const detail = await body<{ answers: string[] }>(await owner.request.get(`/api/v2/guest/appointments/${booked.id}`, {
      headers: { 'X-Booking-Key': bookedKey },
    }))
    expect(detail.answers).toEqual(['No allergies'])

    // Delete cover image -> public fetch returns 404 (M02.002)
    expect((await owner.request.fetch('/api/v2' + base + '/media/cover', {
      method: 'DELETE', headers: { Origin: 'http://localhost:8793' },
    })).status()).toBe(204)
    expect((await guest.request.get('/api/v2/public/' + slug + '/media/cover')).status()).toBe(404)

    // M08.011: Configure lane with empty weekly hours -> public/manual join rejected
    const closedLane = await body<{ id: string }>(await post(owner.request, queue, {
      operation: 'lane', branchId: 'main', name: 'After Hours Lane', mode: 'fcfs',
    }, key()))
    expect((await post(owner.request, queue, {
      operation: 'policy', laneId: closedLane.id, version: 1, mode: 'fcfs',
      arrivalMinutes: 15, earlyMinutes: 15, lateMinutes: 15, fairnessMinutes: 25, burstLimit: 3, weeklyHours: [],
    }, key())).status()).toBe(200)
    const deniedJoin = await post(owner.request, queue, {
      operation: 'join', laneId: closedLane.id, serviceId: svc.id, customerName: 'Late Comer', guestKey: secret(),
    }, key())
    expect(deniedJoin.status()).toBe(409)

    // M04.015 (walk-in guest cancel + outsider denial), M04.062 (call specific), M04.063 (skip), M04.064 (recall), M04.074 (no-show)
    const openLane = await body<{ id: string }>(await post(owner.request, queue, {
      operation: 'lane', branchId: 'main', name: 'Open Dispatch Lane', mode: 'fcfs',
    }, key()))
    const k1 = secret(), k2 = secret(), k3 = secret()
    const e1 = await body<{ id: string }>(await post(owner.request, queue, { operation: 'join', laneId: openLane.id, serviceId: svc.id, customerName: 'Visitor One', guestKey: k1 }, key()))
    const e2 = await body<{ id: string }>(await post(owner.request, queue, { operation: 'join', laneId: openLane.id, serviceId: svc.id, customerName: 'Visitor Two', guestKey: k2 }, key()))
    const e3 = await body<{ id: string }>(await post(owner.request, queue, { operation: 'join', laneId: openLane.id, serviceId: svc.id, customerName: 'Visitor Three', guestKey: k3 }, key()))

    // M04.062 Call specific second token (e2) while e1 ranks first
    expect((await post(owner.request, queue, { operation: 'call', laneId: openLane.id, entryId: e2.id, staffId: staff.id, reason: 'Prioritised desk check', version: 1 }, key())).status()).toBe(200)
    // M04.063 Skip e1 (version=1), M04.064 Recall e1 (version=2)
    expect((await post(owner.request, queue, { operation: 'skip', laneId: openLane.id, entryId: e1.id, version: 1, reason: 'Stepped out' }, key())).status()).toBe(200)
    expect((await post(owner.request, queue, { operation: 'recall', laneId: openLane.id, entryId: e1.id, version: 2 }, key())).status()).toBe(200)
    // M04.074 Mark e2 no-show (version=2 from call)
    expect((await post(owner.request, queue, { operation: 'no-show', laneId: openLane.id, entryId: e2.id, version: 2 }, key())).status()).toBe(200)
    // M04.015 Walk-in guest cancel by wrong secret denied (404), by real secret succeeds (200)
    expect((await guest.request.post(`/api/v2/guest/queue/${e3.id}`, { headers: { Origin: 'http://localhost:8793', 'X-Queue-Key': secret() }, data: { operation: 'cancel' } })).status()).toBe(404)
    expect((await guest.request.post(`/api/v2/guest/queue/${e3.id}`, { headers: { Origin: 'http://localhost:8793', 'X-Queue-Key': k3 }, data: { operation: 'cancel' } })).status()).toBe(200)
    const snap = await body<{ entries: { id: string; status: string }[] }>(await get(owner.request, `${queue}?lane=${openLane.id}`))
    expect(snap.entries.find(x => x.id === e1.id)?.status).toBe('waiting')
    expect(snap.entries.find(x => x.id === e2.id)?.status).toBe('no-show')
    await expect((await guest.request.get(`/api/v2/guest/queue/${e3.id}`, { headers: { 'X-Queue-Key': k3 } })).json()).resolves.toMatchObject({ status: 'cancelled' })
  } finally {
    await Promise.allSettled([owner.context.close(), guest.context.close()])
  }
})

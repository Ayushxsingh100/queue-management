import { expect, test } from '@playwright/test'

test('serves static HTML and hashed assets separately from API and protected SPA routes', async ({ page, request }) => {
  const landing = await page.goto('/')
  expect(landing?.status()).toBe(200)
  expect(landing?.headers()['x-content-type-options']).toBe('nosniff')
  expect(landing?.headers()['content-security-policy']).toContain("frame-ancestors 'none'")
  await expect(page.getByRole('heading', { name: 'Good service begins with time.' })).toBeVisible()
  await expect(page.getByRole('status')).toHaveText('API reachable')
  const script = await page.locator('script[type=module]').first().getAttribute('src')
  expect(script).toMatch(/^\/assets\//)
  const asset = await request.get(script!)
  expect(asset.status()).toBe(200)
  expect(asset.headers()['cache-control']).toContain('immutable')
  expect((await request.get('/api/not-a-route', { headers: { 'Sec-Fetch-Mode': 'navigate' } })).status()).toBe(404)
  expect((await request.get('/app/settings', { headers: { 'Sec-Fetch-Mode': 'navigate' } })).status()).toBe(401)
  const protectedPage = await page.goto('/app/settings')
  expect(protectedPage?.status()).toBe(401)
  expect(protectedPage?.headers()['cache-control']).toContain('no-store')
  await page.goto('/about')
  await expect(page.getByRole('heading', { name: 'About Samayvo', exact: true })).toBeVisible()
})

test('shipping Worker rejects synthetic fixture headers, cookie, and fixture-only routes', async ({ request }) => {
  const response = await request.get('/api/private/businesses/alpha/branches/north', {
    headers: { 'X-Foundation-Test-Actor': 'owner', Cookie: 'queue_fixture=alpha-fixture' },
  })
  expect(response.status()).toBe(401)
  expect((await request.post('/api/demo/session/alpha')).status()).toBe(404)
  expect((await request.get('/api/_harness/counts', { headers: { 'Sec-Fetch-Mode': 'navigate' } })).status()).toBe(404)
})

test('mobile shell stays within viewport, navigates by keyboard and applies theme', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 })
  await page.goto('/')
  await page.keyboard.press('Tab')
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('main')).toBeFocused()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  const appearance = page.getByRole('button', { name: 'Appearance' })
  await appearance.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Display preferences' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByLabel('Workspace name')).toHaveValue('Samayvo Flow')
  await dialog.getByRole('radio', { name: 'Dark' }).check()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(appearance).toBeFocused()
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
})

test('renders an honest degraded state and recovers after an explicit retry', async ({ page }) => {
  const route = '**/api/health'
  await page.route(route, api => api.abort())
  await page.goto('/')
  await expect(page.getByRole('status')).toHaveText('API unavailable')
  await page.unroute(route)
  await page.getByRole('button', { name: 'Check again' }).click()
  await expect(page.getByRole('status')).toHaveText('API reachable')
})

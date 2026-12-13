import { expect, test } from '@playwright/test'

test('production-format composition disables identity, fixture controls and business data', async ({ request, page }) => {
  const capability = await request.get('/api/v2/capabilities')
  expect(await capability.json()).toEqual({ identity: false })
  expect((await request.post('/api/v2/auth/signup/options', {
    headers: { Origin: 'http://127.0.0.1:8791', Cookie: 'queue_local_session=synthetic-value' },
    data: { loginName: 'synthetic-test' },
  })).status()).toBe(404)
  expect((await request.get('/api/v2/workspaces', { headers: { 'X-Foundation-Test-Actor': 'owner' } })).status()).toBe(404)
  expect((await request.post('/api/_phase2-controls', { data: { action: 'disableUser', value: 'synthetic-test' } })).status()).toBe(404)
  await page.goto('/auth')
  await expect(page.getByRole('heading', { name: 'Workspace unavailable' })).toBeVisible()
})

test('local auth UI reports missing WebAuthn honestly', async ({ page }) => {
  await page.route('**/api/v2/capabilities', route => route.fulfill({ json: { identity: true } }))
  await page.addInitScript(() => {
    Object.defineProperty(window, 'PublicKeyCredential', { value: undefined, configurable: true })
  })
  await page.goto('/auth')
  await expect(page.getByText('This browser or address does not support passkeys.', { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Sign in with a passkey' })).toBeDisabled()
})

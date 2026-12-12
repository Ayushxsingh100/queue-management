import { expect, test } from '@playwright/test'
import { device, signup, post } from './helpers'

test('unverified recovery attempts for an enrolled handle hit a bounded local budget', async ({ browser }) => {
  const account = await device(browser, 'budget-account')
  const guest = await device(browser, 'budget-guest')
  try {
    await signup(account)
    const payload = { loginName: account.handle, code: 'AAAAAAAAAAAAAAAAAAAAAA' }
    for (let index = 0; index < 6; index++) {
      expect((await post(guest.request, '/auth/recover/options', payload)).status()).toBe(400)
    }
    const capped = await post(guest.request, '/auth/recover/options', payload)
    expect(capped.status()).toBe(429)
    expect((await capped.text()).includes(payload.code)).toBe(false)
  } finally { await account.context.close(); await guest.context.close() }
})

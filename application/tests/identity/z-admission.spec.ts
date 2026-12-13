import { expect, test } from './isolated'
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

test('signup limits accumulate across independent clients inside one fixture', async ({ playwright }) => {
  const first = await playwright.request.newContext({ baseURL: 'http://localhost:8793' })
  const second = await playwright.request.newContext({ baseURL: 'http://localhost:8793' })
  try {
    for (let index = 0; index < 20; index++) {
      const response = await post(first, '/auth/signup/options', { loginName: `budget-attempt-${index}` })
      expect(response.status()).toBe(200)
    }
    const blocked = await post(second, '/auth/signup/options', { loginName: 'different-budget-client' })
    expect(blocked.status()).toBe(429)
    expect((await blocked.json() as {error:{code:string}}).error.code).toBe('attempt_limit')
  } finally { await Promise.all([first.dispose(), second.dispose()]) }
})

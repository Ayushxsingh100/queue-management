import { expect, test } from '@playwright/test'
import { device, signup, signin, setupRegistration, setupAssertion, state, post, get, del, body, properties, measure, origin } from './helpers'

function changeLastEncodedByte(value: string): string {
  const bytes = Buffer.from(value, 'base64url')
  bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1
  return bytes.toString('base64url')
}

test('Chromium passkey account UI enrols, signs out and signs in without localStorage credentials', async ({ browser }) => {
  const actor = await device(browser, 'interface')
  try {
    const { page } = actor
    await page.getByRole('button', { name: 'Create an account', exact: true }).click()
    await page.getByLabel('Account handle').fill(actor.handle)
    await page.getByRole('button', { name: 'Create passkey account' }).click()
    await expect(page.getByRole('heading', { name: 'Business workspace' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'No businesses yet' })).toBeVisible()
    expect(await page.evaluate(() => Object.keys(localStorage).some(key => /session|token|passkey|recovery/i.test(key)))).toBe(false)
    const cookies = await actor.context.cookies()
    const session = cookies.find(cookie => cookie.name === 'queue_local_session')
    expect(Boolean(session?.httpOnly && session.sameSite === 'Strict' && !session.secure)).toBe(true)
    await page.getByRole('button', { name: 'Sign out', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Sign in with a passkey' }).click()
    await page.waitForURL('**/workspace')
    await expect(page.getByRole('heading', { name: 'Business workspace' })).toBeVisible({ timeout: 15_000 })
    await page.setViewportSize({ width: 360, height: 780 })
    await page.goto('/workspace')
    await expect(page.getByRole('heading', { name: 'Business workspace' })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.keyboard.press('Tab')
    await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('main')).toBeFocused()
  } finally { await actor.context.close() }
})

test('server rejects wrong authenticated origin, RP hash, signature and expired or concurrent claims', async ({ browser }) => {
  const actor = await device(browser, 'cryptographic')
  try {
    const pending = await setupRegistration(actor, '/auth/signup', { loginName: actor.handle })
    const outcomes = await Promise.all([1,2].map(() => post(actor.request, '/auth/signup/verify', pending)))
    expect(outcomes.map(item => item.status()).sort()).toEqual([201,400])
    measure('signup complete', outcomes.find(item => item.status() === 201)!)
    await post(actor.request, '/account/logout')
    expect((await post(actor.request, '/auth/signup/verify', pending)).status()).toBe(400)
    expect((await post(actor.request, '/account/passkeys/options')).status()).toBe(401)
    expect((await post(actor.request, '/auth/signin/options', {}, { Origin: 'https://example.org' })).status()).toBe(403)

    let assertion = await setupAssertion(actor)
    const clientData = JSON.parse(Buffer.from(assertion.response.response.clientDataJSON, 'base64url').toString('utf8'))
    clientData.origin = 'https://different.example'
    assertion.response.response.clientDataJSON = Buffer.from(JSON.stringify(clientData)).toString('base64url')
    expect((await post(actor.request, '/auth/signin/verify', assertion)).status()).toBe(400)

    assertion = await setupAssertion(actor)
    const rpBytes = Buffer.from(assertion.response.response.authenticatorData, 'base64url')
    rpBytes[0] = rpBytes[0]! ^ 1
    assertion.response.response.authenticatorData = rpBytes.toString('base64url')
    expect((await post(actor.request, '/auth/signin/verify', assertion)).status()).toBe(400)

    assertion = await setupAssertion(actor)
    assertion.response.response.signature = changeLastEncodedByte(assertion.response.response.signature)
    expect((await post(actor.request, '/auth/signin/verify', assertion)).status()).toBe(400)

    assertion = await setupAssertion(actor)
    await state(actor.request, 'expireChallenge', assertion.id)
    expect((await post(actor.request, '/auth/signin/verify', assertion)).status()).toBe(400)

    assertion = await setupAssertion(actor)
    const verified = await post(actor.request, '/auth/signin/verify', assertion)
    expect(verified.status()).toBe(200)
    measure('signin complete', verified)
    expect((await post(actor.request, '/auth/signin/verify', assertion)).status()).toBe(400)
  } finally { await actor.context.close() }
})

test('session rotation, stale freshness, individual and global revocation, disabled users', async ({ browser }) => {
  const actor = await device(browser, 'sessions')
  const copies = []
  try {
    await signup(actor)
    const before = await properties(actor)
    const copied = await browser.newContext({ baseURL: origin })
    copies.push(copied)
    await copied.addCookies(await actor.context.cookies())
    await signin(actor)
    const after = await properties(actor)
    expect(after.currentSessionId === before.currentSessionId).toBe(false)
    expect(after.sessions.find(item=>item.id===after.currentSessionId)?.expiresAt)
      .toBe(before.sessions.find(item=>item.id===before.currentSessionId)?.expiresAt)
    expect((await get(copied.request, '/account')).status()).toBe(401)
    await state(actor.request, 'staleSession', after.currentSessionId)
    expect((await post(actor.request, '/account/recovery-codes')).status()).toBe(403)
    const none = await browser.newContext({ baseURL: origin })
    copies.push(none)
    await none.addCookies([{ name: 'queue_local_session', value: 'synthetic-invalid-cookie-identifier', url: origin }])
    expect((await get(none.request, '/account')).status()).toBe(401)
    await signin(actor)
    const current = await properties(actor)
    await state(actor.request, 'expireSession', current.currentSessionId)
    expect((await get(actor.request, '/account')).status()).toBe(401)
    await signin(actor)
    const one = await properties(actor)
    await copied.addCookies(await actor.context.cookies())
    await actor.context.clearCookies()
    await signin(actor)
    expect((await del(actor.request, '/account/sessions/' + one.currentSessionId)).status()).toBe(204)
    expect((await get(copied.request, '/account')).status()).toBe(401)
    await copied.addCookies(await actor.context.cookies())
    await actor.context.clearCookies()
    await signin(actor)
    expect((await post(actor.request, '/account/logout-all')).status()).toBe(204)
    expect((await get(copied.request, '/account')).status()).toBe(401)
    await signin(actor)
    await state(actor.request, 'disableUser', actor.handle)
    expect((await get(actor.request, '/account')).status()).toBe(401)
    expect((await post(actor.request, '/auth/signin/verify', await setupAssertion(actor))).status()).toBe(400)
  } finally {
    await Promise.all([actor.context.close(), ...copies.map(ctx => ctx.close())])
  }
})

test('multiple passkeys use verified assertions; final and revoked passkeys are enforced', async ({ browser }) => {
  const original = await device(browser, 'multipass')
  let additional: Awaited<ReturnType<typeof device>> | undefined
  try {
    await signup(original)
    const before = await properties(original)
    expect((await del(original.request, '/account/passkeys/' + before.credentials[0]!.id)).status()).toBe(409)
    additional = await device(browser, 'additional', await original.context.cookies())
    const pending = await setupRegistration(additional, '/account/passkeys', {})
    expect((await post(additional.request, '/account/passkeys/verify', pending)).status()).toBe(201)
    const both = await properties(additional)
    expect(both.credentials.length).toBe(2)
    expect((await del(additional.request, '/account/passkeys/' + before.credentials[0]!.id)).status()).toBe(204)
    expect((await get(original.request, '/account')).status()).toBe(401)
    expect((await post(original.request, '/auth/signin/verify', await setupAssertion(original))).status()).toBe(400)
    await signin(additional)
    expect((await properties(additional)).credentials.length).toBe(1)
    // A second genuine authentication increments the virtual authenticator counter.
    await signin(additional)
    await additional.context.clearCookies()
    const assertion = await setupAssertion(additional)
    const later = await setupAssertion(additional)
    expect((await post(additional.request, '/auth/signin/verify', later)).status()).toBe(200)
    await additional.context.clearCookies()
    expect((await post(additional.request, '/auth/signin/verify', assertion)).status()).toBe(400)
  } finally { await original.context.close(); await additional?.context.close() }
})

test('one-time bounded recovery replaces previous credentials and never creates a recovery session', async ({ browser }) => {
  const actor = await device(browser, 'recovery')
  const replacement = await device(browser, 'replacement')
  try {
    await signup(actor)
    const issued = await post(actor.request, '/account/recovery-codes')
    const { codes } = await body<{ codes: string[] }>(issued)
    measure('recovery issuance', issued)
    expect(codes.length).toBe(6)
    expect(codes.every(code => code.length === 22)).toBe(true)
    expect((await post(replacement.request, '/account/recovery-codes')).status()).toBe(401)
    const data = { loginName: actor.handle, code: codes[0] }
    const attempts = await Promise.all([1,2].map(() => post(replacement.request, '/auth/recover/options', data)))
    expect(attempts.map(attempt => attempt.status()).sort()).toEqual([200,400])
    expect((await post(replacement.request, '/auth/recover/options', data)).status()).toBe(400)
    const candidate = await setupRegistration(replacement, '/auth/recover', { ...data, code: codes[1] })
    expect((await post(replacement.request, '/auth/recover/verify', candidate)).status()).toBe(200)
    expect((await get(replacement.request, '/account')).status()).toBe(401)
    expect((await get(actor.request, '/account')).status()).toBe(401)
    expect((await post(replacement.request, '/auth/recover/options', { ...data, code: codes[2] })).status()).toBe(400)
    await signin(replacement)
    const newer = await body<{ codes: string[] }>(await post(replacement.request, '/account/recovery-codes'))
    await state(replacement.request, 'expireRecovery', actor.handle)
    const expired = await post(actor.request, '/auth/recover/options', { loginName: actor.handle, code: newer.codes[0] })
    expect(expired.status()).toBe(400)
    expect((await expired.text()).includes(newer.codes[0]!)).toBe(false)
  } finally { await actor.context.close(); await replacement.context.close() }
})

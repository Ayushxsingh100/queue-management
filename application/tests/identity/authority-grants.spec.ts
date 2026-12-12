import { expect, test } from '@playwright/test'
import { body, device, get, onboard, origin, post, signin, signup, uniqueSlug } from './helpers'

test('new owner and administrator grants rotate and revoke other existing account sessions', async ({ browser }) => {
  const owner = await device(browser, 'grant-owner')
  const recipient = await device(browser, 'grant-admin')
  const previousOwner = await browser.newContext({ baseURL: origin })
  const previousRecipient = await browser.newContext({ baseURL: origin })
  try {
    for (const [actor, previous] of [[owner, previousOwner], [recipient, previousRecipient]] as const) {
      await signup(actor)
      await previous.addCookies(await actor.context.cookies())
      await actor.context.clearCookies()
      await signin(actor)
      expect((await get(previous.request, '/workspaces')).status()).toBe(200)
    }
    const { businessId } = await onboard(owner, 'Grant isolation', uniqueSlug())
    const workspace = '/workspaces/' + businessId
    expect((await get(owner.request, workspace)).status()).toBe(200)
    expect((await get(previousOwner.request, workspace)).status()).toBe(401)
    expect((await get(previousOwner.request, '/workspaces')).status()).toBe(401)
    const invitation = await body<{ code: string }>(await post(owner.request, workspace + '/invitations', {
      role: 'administrator', recipient: recipient.handle,
    }), 201)
    expect((await post(recipient.request, '/invitations/accept', { code: invitation.code, confirmed: true })).status()).toBe(200)
    expect((await get(recipient.request, workspace + '/roster')).status()).toBe(200)
    expect((await get(previousRecipient.request, workspace + '/roster')).status()).toBe(401)
    expect((await get(previousRecipient.request, '/workspaces')).status()).toBe(401)
  } finally {
    await Promise.all([owner.context.close(), recipient.context.close(), previousOwner.close(), previousRecipient.close()])
  }
})

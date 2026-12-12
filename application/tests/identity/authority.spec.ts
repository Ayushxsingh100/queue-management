import { expect, test } from '@playwright/test'
import { device, signup, signin, onboard, post, put, get, profile, body, uniqueSlug } from './helpers'

test('D1 checks a revocation race at the sensitive write boundary', async ({ browser }) => {
  const actor = await device(browser, 'revocation-race')
  try {
    await signup(actor)
    const slug = uniqueSlug()
    const { businessId } = await onboard(actor, 'Before race', slug)
    const path = '/workspaces/' + businessId
    const payload = { ...profile('Updated during race', slug), published: true }
    const [change, revoke] = await Promise.all([
      put(actor.request, path + '/profile', payload),
      post(actor.request, '/account/logout-all'),
    ])
    expect(revoke.status()).toBe(204)
    expect([204,401,404].includes(change.status())).toBe(true)
    expect((await get(actor.request, path)).status()).toBe(401)
    expect((await put(actor.request, path + '/profile', payload)).status()).toBe(401)
    await signin(actor)
    const current = await body<{ preview: { name: string }; published: boolean }>(await get(actor.request, path))
    expect(current.preview.name).toBe(change.status() === 204 ? 'Updated during race' : 'Before race')
    expect(current.published).toBe(change.status() === 204)
  } finally { await actor.context.close() }
})

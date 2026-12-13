import { expect, type APIRequestContext, type APIResponse, type Browser, type BrowserContext, type Page } from '@playwright/test'
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/browser'

type NativeCreationJson = Parameters<typeof PublicKeyCredential.parseCreationOptionsFromJSON>[0]
type NativeRequestJson = Parameters<typeof PublicKeyCredential.parseRequestOptionsFromJSON>[0]

export const origin = 'http://localhost:8793'
export const headers = { Origin: origin }
export const base = '/api/v2'
export type Actor = { context: BrowserContext; page: Page; request: APIRequestContext; handle: string }

export async function device(browser: Browser, prefix = 'synthetic', cookies?: Awaited<ReturnType<BrowserContext['cookies']>>): Promise<Actor> {
  const context = await browser.newContext({ baseURL: origin })
  if (cookies) await context.addCookies(cookies)
  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
      isUserVerified: true, automaticPresenceSimulation: true,
    },
  })
  await page.goto('/auth')
  return { context, page, request: context.request, handle: prefix + '-' + crypto.randomUUID().slice(0, 8) }
}

export function put(request: APIRequestContext, path: string, data: unknown, extra: Record<string, string> = {}) {
  return request.put(base + path, { headers: { ...headers, ...extra }, data })
}
export function post(request: APIRequestContext, path: string, data: unknown = {}, extra: Record<string, string> = {}) {
  return request.post(base + path, { headers: { ...headers, ...extra }, data })
}
export function get(request: APIRequestContext, path: string) { return request.get(base + path) }
export function del(request: APIRequestContext, path: string) { return request.delete(base + path, { headers }) }

export async function body<T>(response: APIResponse, status = 200): Promise<T> {
  // Only compare numeric statuses so failed assertions never print authentication response bodies.
  expect(response.status()).toBe(status)
  return response.json() as Promise<T>
}

export async function setupAssertion(actor: Actor) {
  const { id, options } = await body<{ id: string; options: NativeRequestJson }>(
    await post(actor.request, '/auth/signin/options'))
  const response = await actor.page.evaluate(async options => {
    const credential = await navigator.credentials.get({
      publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
    }) as PublicKeyCredential | null
    if (!credential) throw new Error('Virtual authenticator did not produce an assertion')
    return credential.toJSON()
  }, options) as AuthenticationResponseJSON
  return { id, response }
}

export async function setupRegistration(actor: Actor, path: string, input: unknown) {
  const { id, options } = await body<{ id: string; options: NativeCreationJson }>(await post(actor.request, path + '/options', input))
  const response = await actor.page.evaluate(async options => {
    const credential = await navigator.credentials.create({
      publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options),
    }) as PublicKeyCredential | null
    if (!credential) throw new Error('Virtual authenticator did not produce a credential')
    return credential.toJSON()
  }, options) as RegistrationResponseJSON
  return { id, response }
}

export async function signup(actor: Actor) {
  const input = await setupRegistration(actor, '/auth/signup', { loginName: actor.handle })
  const output = await post(actor.request, '/auth/signup/verify', input)
  expect(output.status()).toBe(201)
  return output
}

export async function signin(actor: Actor) {
  const assertion = await setupAssertion(actor)
  const response = await post(actor.request, '/auth/signin/verify', assertion)
  expect(response.status()).toBe(200)
  return response
}

export async function state(request: APIRequestContext, action: string, value: string, status = 204) {
  const response = await request.post('/api/_phase2-controls', { headers, data: { action, value } })
  expect(response.status()).toBe(status)
  return response
}

export async function properties(actor: Actor) {
  return body<{ currentSessionId: string; credentials: { id: string }[]; sessions: { id: string; expiresAt:number }[] }>(
    await get(actor.request, '/account'))
}

export function profile(name: string, slug: string) {
  return { name, slug, category: 'Synthetic service', timezone: 'Asia/Kolkata', region: 'IN',
    description: 'A synthetic business profile.', address: 'Synthetic district',
    website: 'https://example.org', social: '', map: '', email: 'unverified@example.invalid', phone: '', colour: '#185c40',
    layout: 'feature', publishContact: false }
}

export function uniqueSlug() { return 'synthetic-' + crypto.randomUUID().slice(0, 10) }

export async function onboard(actor: Actor, name: string, slug: string) {
  const response = await post(actor.request, '/workspaces', profile(name, slug), { 'Idempotency-Key': crypto.randomUUID() })
  const result = await body<{ businessId: string }>(response, 201)
  return { ...result, response }
}

export function measure(label: string, response: Pick<APIResponse, 'headers'>) {
  const meter = response.headers()['x-local-d1-usage']
  expect(typeof meter).toBe('string')
  // Only the four numeric local D1 metadata counters are placed in the review transcript.
  if (meter && /^\d+,\d+,\d+,\d+$/.test(meter)) console.log(label + ' (statements, metadata, reads, writes): ' + meter)
}

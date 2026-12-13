import { expect, test, type APIRequestContext } from '@playwright/test'

const origin = 'http://127.0.0.1:8792'
const north = '/api/private/businesses/alpha/branches/north'
const beta = '/api/private/businesses/beta/branches/north'
const rollback = '/api/private/businesses/alpha/branches/rollback'
const owner = { 'X-Foundation-Test-Actor': 'owner' }
const reception = { 'X-Foundation-Test-Actor': 'reception' }

function rename(request: APIRequestContext, path: string, displayName: string, key: string, headers = owner) {
  return request.post(path + '/settings', { headers: { ...headers, Origin: origin, 'Idempotency-Key': key }, data: { displayName } })
}

async function counters(request: APIRequestContext, branch: string) {
  const reply = await request.get('/api/_harness/counts?branch=' + branch)
  expect(reply.ok()).toBe(true)
  return reply.json() as Promise<{ receipts: number; audit: number; outbox: number }>
}

test('D1 private reads and writes deny anonymous, revoked, cross-tenant and insufficient permissions', async ({ request }) => {
  expect((await request.get(north)).status()).toBe(401)
  expect((await request.get(north, { headers: { 'X-Foundation-Test-Actor': 'revoked' } })).status()).toBe(404)
  expect((await request.get(beta, { headers: owner })).status()).toBe(404)
  expect((await rename(request, beta, 'Denied', crypto.randomUUID())).status()).toBe(404)
  expect((await request.get(north, { headers: reception })).status()).toBe(200)
  expect((await request.get(north.replace('north','west'), { headers: reception })).status()).toBe(404)
  expect((await rename(request, north, 'Denied', crypto.randomUUID(), reception)).status()).toBe(404)
  const betaReader = await request.get(beta, { headers: { 'X-Foundation-Test-Actor': 'beta' } })
  expect(await betaReader.json()).toMatchObject({ displayName: 'Beta Synthetic' })
})

test('validates origin and size before data writes', async ({ request }) => {
  const headers = { ...owner, 'Idempotency-Key': crypto.randomUUID(), Origin: 'https://example.org' }
  expect((await request.post(north + '/settings', { headers, data: { displayName: 'Rejected' } })).status()).toBe(403)
  expect((await rename(request, north, 'x'.repeat(2100), crypto.randomUUID())).status()).toBe(413)
  expect((await rename(request, north, '   ', crypto.randomUUID())).status()).toBe(400)
  expect((await request.post(north + '/settings', {
    headers: { ...headers, Origin: origin, 'Content-Type': 'text/plain' }, data: 'plain',
  })).status()).toBe(415)
})

test('D1 atomically changes a branch once, emits one audit/outbox record, and rejects changed-payload replays', async ({ request }) => {
  const before = await counters(request, 'north')
  const key = crypto.randomUUID()
  const results = await Promise.all(Array.from({ length: 6 }, () => rename(request, north, 'North Renamed', key)))
  expect(results.every(reply => reply.status() === 200)).toBe(true)
  expect(results.filter(reply => reply.headers()['idempotency-replayed'] === 'false')).toHaveLength(1)
  const bodies = await Promise.all(results.map(reply => reply.json()))
  expect(bodies).toEqual(Array(6).fill({ id: 'north', displayName: 'North Renamed', version: 2 }))
  expect((await rename(request, north, 'Payload Mismatch', key)).status()).toBe(409)
  expect((await rename(request, north.replace('north','west'), 'North Renamed', key)).status()).toBe(409)
  const after = await counters(request, 'north')
  expect(after).toEqual({ receipts: before.receipts + 1, audit: before.audit + 1, outbox: before.outbox + 1 })
  expect(await (await request.get(north, { headers: owner })).json()).toEqual(bodies[0])
})

test('late outbox failure rolls back branch, receipt and audit and redacts the cause', async ({ request }) => {
  const before = await counters(request, 'rollback')
  const updated = await rename(request, rollback, 'Not committed', crypto.randomUUID())
  expect(updated.status()).toBe(503)
  expect(await updated.json()).toEqual({
    error: { code: 'service_unavailable', requestId: updated.headers()['x-request-id'] },
  })
  expect(await counters(request, 'rollback')).toEqual(before)
  const state = await request.get(rollback, { headers: owner })
  expect(await state.json()).toMatchObject({ displayName: 'Rollback Synthetic', version: 1 })
})

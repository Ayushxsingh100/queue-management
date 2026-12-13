import { expect, test, type APIRequestContext } from '@playwright/test'
import type { Snapshot } from '../../src/protocol'

const origin = 'http://127.0.0.1:8787'
const north = '/api/branches/north'
const south = '/api/branches/south'
const writeHeaders = { Origin: origin }

async function openFixture(request: APIRequestContext, tenant: 'alpha' | 'beta') {
  expect((await request.post('/api/demo/session/' + tenant, { headers: writeHeaders })).status()).toBe(204)
}

async function snapshot(request: APIRequestContext, branch: string): Promise<Snapshot> {
  const response = await request.get(branch + '/queue')
  expect(response.ok()).toBeTruthy()
  return response.json()
}

function issue(request: APIRequestContext, branch: string, key = crypto.randomUUID()) {
  return request.post(branch + '/queue', { headers: { ...writeHeaders, 'Idempotency-Key': key } })
}

test('scope is derived from the fixture and rejects unauthenticated and cross-tenant operations', async ({ request }) => {
  expect((await request.get(north + '/queue')).status()).toBe(401)
  expect((await request.post('/api/demo/session/alpha')).status()).toBe(403)
  await openFixture(request, 'alpha')
  expect((await request.get(south + '/queue')).status()).toBe(404)
  expect((await issue(request, south)).status()).toBe(404)
  expect((await request.get(north + '/socket')).status()).toBe(403)
  expect((await request.get(south + '/socket', { headers: writeHeaders })).status()).toBe(404)
  expect((await request.post(south + '/appointments', { headers: writeHeaders, data: { start: 0, end: 1 } })).status()).toBe(404)
  const injected = await request.post(north + '/appointments', { headers: writeHeaders, data: { start: 3, end: 2 } })
  expect(injected.status()).toBe(400)

  await openFixture(request, 'beta')
  expect((await request.get(north + '/queue')).status()).toBe(404)
  await snapshot(request, south)
})

test('concurrent overlapping bookings admit exactly one and a touching interval succeeds', async ({ request, playwright }) => {
  const start = 10_000_000_000 + Math.floor(Math.random() * 1_000_000_000_000)
  await openFixture(request, 'alpha')
  const results = await Promise.all([
    [start, start + 3], [start + 1, start + 3], [start, start + 2],
  ].map(([start, end]) => request.post(north + '/appointments', { headers: writeHeaders, data: { start, end } })))
  expect(results.map((result) => result.status()).sort()).toEqual([201, 409, 409])
  expect((await request.post(north + '/appointments', { headers: writeHeaders, data: { start: start + 3, end: start + 4 } })).status()).toBe(201)

  const beta = await playwright.request.newContext({ baseURL: origin })
  try {
    await openFixture(beta, 'beta')
    expect((await beta.post(south + '/appointments', { headers: writeHeaders, data: { start, end: start + 3 } })).status()).toBe(201)
  } finally {
    await beta.dispose()
  }
})

test('concurrent token issuance is sequential and duplicate requests reuse one token', async ({ request, playwright }) => {
  await openFixture(request, 'alpha')
  const before = await snapshot(request, north)
  const created = await Promise.all(Array.from({ length: 24 }, () => issue(request, north)))
  expect(created.every((result) => result.status() === 201)).toBeTruthy()
  const tokens = await Promise.all(created.map(async (result) => (await result.json()).token))
  expect(tokens.sort((a, b) => a - b)).toEqual(Array.from({ length: 24 }, (_, i) => before.version + i + 1))

  const key = crypto.randomUUID()
  const retries = await Promise.all(Array.from({ length: 6 }, () => issue(request, north, key)))
  expect(retries.map((result) => result.status()).sort()).toEqual([200, 200, 200, 200, 200, 201])
  for (const result of retries) expect((await result.json()).token).toBe(before.version + 25)
  expect((await snapshot(request, north)).version).toBe(before.version + 25)

  const beta = await playwright.request.newContext({ baseURL: origin })
  try {
    await openFixture(beta, 'beta')
    const beforeBeta = await snapshot(beta, south)
    const issued = await issue(beta, south, key)
    expect(issued.status()).toBe(201)
    expect((await issued.json()).token).toBe(beforeBeta.version + 1)
  } finally {
    await beta.dispose()
  }
})

test('browser receives live invalidation and resynchronises after missing a committed update', async ({ page, request }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Open local fixture' }).click()
  await expect(page.getByText('Live', { exact: true })).toBeVisible()
  await expect(page.getByTestId('version')).toBeVisible()
  await openFixture(request, 'alpha')

  const realTimeResponse = await issue(request, north)
  expect(realTimeResponse.status()).toBe(201)
  const { token: live } = await realTimeResponse.json()
  await expect(page.getByTestId('version')).toHaveText(String(live))

  await page.context().setOffline(true)
  await expect(page.getByText('Reconnecting', { exact: true })).toBeVisible()
  const missedResponse = await issue(request, north)
  expect(missedResponse.status()).toBe(201)
  const { token: missed } = await missedResponse.json()
  await expect(page.getByTestId('version')).toHaveText(String(live))

  await page.context().setOffline(false)
  await expect(page.getByText('Live', { exact: true })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId('version')).toHaveText(String(missed))
  await expect(page.getByRole('listitem').first()).toHaveText('#' + missed)

  await page.getByRole('button', { name: 'Issue walk-in token' }).click()
  await expect(page.getByText('Issued token ' + (missed + 1))).toBeVisible()
  await expect(page.getByTestId('version')).toHaveText(String(missed + 1))
})

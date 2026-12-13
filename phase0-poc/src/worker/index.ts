import { Hono } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import { bodyLimit } from 'hono/body-limit'
import { createMiddleware } from 'hono/factory'
import { authorizeBranch, BranchRepository, type BranchScope } from './repository'
import { QueueRoom } from './room'

export { QueueRoom }

const origin = 'http://127.0.0.1:8787'
const fixtureTenants = new Map([['alpha-fixture', 'alpha'], ['beta-fixture', 'beta']])
type AppEnv = {
  Bindings: { DB: D1Database; ROOMS: DurableObjectNamespace<QueueRoom>; ASSETS: Fetcher }
  Variables: { scope: BranchScope }
}

const app = new Hono<AppEnv>()

app.use('*', async (c, next) => {
  if (new URL(c.req.url).origin !== origin) return c.text('Loopback fixture only', 404)
  await next()
})

app.use('/api/*', async (c, next) => {
  if (c.req.method !== 'GET' && c.req.header('Origin') !== origin) return c.json({ error: 'Origin rejected' }, 403)
  await next()
})

app.use('/api/*', bodyLimit({ maxSize: 1024 }))

app.post('/api/demo/session/:tenant', (c) => {
  const fixture = c.req.param('tenant') + '-fixture'
  if (!fixtureTenants.has(fixture)) return c.notFound()
  setCookie(c, 'queue_fixture', fixture, { path: '/api', httpOnly: true, sameSite: 'Strict' })
  return c.body(null, 204)
})

const branchAccess = createMiddleware<AppEnv>(async (c, next) => {
  const tenantId = fixtureTenants.get(getCookie(c, 'queue_fixture') ?? '')
  if (!tenantId) return c.json({ error: 'Select a synthetic fixture' }, 401)
  const scope = await authorizeBranch(c.env.DB, tenantId, c.req.param('branch') ?? '')
  if (!scope) return c.notFound()
  c.set('scope', scope)
  await next()
})

function room(env: AppEnv['Bindings'], scope: BranchScope) {
  return env.ROOMS.getByName(JSON.stringify([scope.tenantId, scope.branchId, 'general']))
}

function isAppointmentOverlap(error: unknown): boolean {
  let cause = error
  while (cause instanceof Error) {
    if (cause.message.includes('appointment_overlap')) return true
    cause = cause.cause
  }
  return false
}

app.get('/api/health', (c) => c.json({ local: true }))

app.post('/api/branches/:branch/appointments', branchAccess, async (c) => {
  const body = await c.req.json<{ start?: number; end?: number }>().catch(() => null)
  const { start, end } = body ?? {}
  if (typeof start !== 'number' || typeof end !== 'number' ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
    return c.json({ error: 'Expected an increasing integer interval' }, 400)
  }

  try {
    const appointment = await new BranchRepository(c.env.DB, c.var.scope).reserve(start, end)
    return c.json(appointment, 201)
  } catch (error) {
    if (isAppointmentOverlap(error)) return c.json({ error: 'Staff interval already reserved' }, 409)
    throw error
  }
})

app.get('/api/branches/:branch/queue', branchAccess, async (c) => {
  c.header('Cache-Control', 'private, no-store')
  return c.json(await new BranchRepository(c.env.DB, c.var.scope).snapshot())
})

app.post('/api/branches/:branch/queue', branchAccess, async (c) => {
  const requestId = c.req.header('Idempotency-Key') ?? ''
  if (!/^[a-zA-Z0-9-]{16,64}$/.test(requestId)) return c.json({ error: 'Expected an idempotency key' }, 400)
  const issued = await new BranchRepository(c.env.DB, c.var.scope).issueToken(requestId)
  if (!issued) return c.json({ error: 'Idempotency key already used in another scope' }, 409)

  // D1 already committed. A fan-out failure cannot turn success into a failed write.
  c.executionCtx.waitUntil((async () => {
    try {
      await room(c.env, c.var.scope).publish(issued.token)
    } catch {
      console.warn('queue invalidation unavailable')
    }
  })())
  return c.json({ token: issued.token }, issued.created ? 201 : 200)
})

app.get('/api/branches/:branch/socket', branchAccess, (c) => {
  if (c.req.header('Origin') !== origin) return c.json({ error: 'Origin rejected' }, 403)
  const url = new URL('/socket', origin)
  return room(c.env, c.var.scope).fetch(new Request(url, { headers: c.req.raw.headers }))
})

app.get('/api/*', (c) => c.notFound())
app.get('*', (c) => c.env.ASSETS.fetch(c.req.raw))
app.onError((error, c) => {
  console.error(error)
  return c.json({ error: 'Local data service unavailable' }, 503)
})

export default app

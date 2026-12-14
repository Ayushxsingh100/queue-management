import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'
import { digest, randomSecret } from '../../src/identity/protocol'
import { subscriptionRefreshCode } from '../../src/contracts/realtime'
import { buildEvaluationFixtureStatements } from '../fixtures/evaluation-fixture'

test('Phase 14: compiled evaluation Worker enforces Turnstile siteverify, synthetic journeys, cookie WebSockets and LR-R01 closure in Workerd', async () => {
  const evalHost = 'queue-eval-synthetic.example.workers.dev'
  const evalOrigin = `https://${evalHost}`
  const accessSecret = randomSecret(32)
  const turnstileSecret = '0x4AAAAAA_SYNTHETIC_HOSTED_SECRET_KEY_' + 'd'.repeat(16)
  const usedTokens = new Set<string>()
  const staffKey = randomSecret(32)
  const guestBookingKey = randomSecret(32)
  const now = Date.now()

  const runtime = new Miniflare(convertV4MiniflareOptions({
    name: 'queue-management-evaluation-test',
    host: '127.0.0.1',
    port: 8799,
    compatibilityDate: '2026-12-10',
    modules: true,
    scriptPath: resolve('.wrangler/evaluation-fixture/evaluation-worker.js'),
    bindings: {
      APP_MODE: 'evaluation',
      EVALUATION_ENABLED: 'true',
      EVALUATION_SUSPENDED: 'false',
      EVALUATION_ACCESS_MODE: 'closed',
      EVALUATION_ALLOWED_HOST: evalHost,
      APP_ORIGIN: evalOrigin,
      WEBAUTHN_RP_ID: evalHost,
      EVALUATION_MAX_BUSINESSES: '1',
      EVALUATION_SCHEDULER_ENABLED: 'false',
      TURNSTILE_SECRET_KEY: turnstileSecret,
      EVALUATION_ACCESS_SECRET: accessSecret,
    },
    d1Databases: { DB: 'queue-evaluation-spec-db' },
    durableObjects: { QUEUE_ROOMS: { className: 'QueueInvalidationRoom', useSQLite: true } },
    assets: {
      directory: resolve('dist'),
      binding: 'ASSETS',
      routerConfig: { has_user_worker: true },
      run_worker_first: ['/api', '/api/*', '/app', '/app/*'],
      assetConfig: { not_found_handling: 'single-page-application' },
    },
    outboundService(request: Request) {
      if (request.url !== 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
        return new Response('blocked_egress', { status: 403 })
      }
      return (async () => {
        const payload = await request.json() as { secret?: string; response?: string }
        const token = payload.response ?? ''
        const [, action] = token.split(':')
        const success = payload.secret === turnstileSecret && token.length >= 10 && !usedTokens.has(token)
        if (success) usedTokens.add(token)
        return Response.json({ success, hostname: evalHost, action: action || 'track', challenge_ts: new Date().toISOString() })
      })()
    },
  }))

  try {
    const db = await runtime.getD1Database('DB', 'queue-management-evaluation-test')
    for (const migration of readdirSync('migrations').filter(name => /^\d{4}_.+\.sql$/.test(name)).sort()) {
      await db.batch(unstable_splitSqlQuery(readFileSync('migrations/' + migration, 'utf8')).map(sql => db.prepare(sql)))
    }
    const seedSqls = buildEvaluationFixtureStatements(now, { bookingDigest: await digest(guestBookingKey) })
    await db.batch(seedSqls.map(sql => db.prepare(sql)))
    const staffDigest = await digest(staffKey)
    const open24x7 = JSON.stringify([0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, startMinute: 0, endMinute: 1440 })))
    await db.batch([
      db.prepare(`UPDATE queue_lane_policies SET weekly_hours=? WHERE business_id='biz-eval-studio'`).bind(open24x7),
      db.prepare(`UPDATE operation_calendars SET week=? WHERE business_id='biz-eval-studio'`).bind(open24x7),
      db.prepare(`INSERT INTO sessions(token_digest,user_id,created_at,expires_at,public_id,auth_at,idle_until,touched_at)
        VALUES(?,?,?,?,?,?,?,?)`).bind(staffDigest, 'eval-owner', now, now + 86_400_000, 'eval-sess-1', now, now + 3_600_000, now),
    ])

    const call = (path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
      const headers: Record<string, string> = { ...(init.headers ?? {}) }
      if (init.body !== undefined && !Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = 'application/json'
      }
      if ((init.method ?? (init.body !== undefined ? 'POST' : 'GET')) !== 'GET' &&
          !Object.keys(headers).some(k => k.toLowerCase() === 'origin')) {
        headers.Origin = evalOrigin
      }
      return runtime.dispatchFetch(evalOrigin + path, {
        method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'),
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      })
    }

    // 1. Closed capabilities & robots hygiene
    const capRes = await call('/api/v2/capabilities')
    expect(capRes.status).toBe(200)
    expect(await capRes.json()).toEqual({ identity: true, mode: 'evaluation', closed: true })
    expect((await call('/robots.txt')).status).toBe(200)

    // 2. Closed registration & bootstrap fail closed without gate/digest
    expect((await call('/api/v2/auth/signup/options', {
      headers: { 'X-Admission-Proof': 't-unauth:enroll' },
      body: { loginName: 'synthetic-outside' },
    })).status).toBe(403)
    expect((await call('/api/v2/evaluation/bootstrap', {
      headers: { Cookie: `__Host-queue_evaluation_session=${staffKey}` },
      body: {},
    })).status).toBe(403)

    // 3. Authoritative booking catalog, walk-in registration & check-in on synthetic business
    const staffCookie = `__Host-queue_evaluation_session=${staffKey}`
    const pubCat = await call('/api/v2/public/synthetic-eval-studio/booking/catalog')
    expect(pubCat.status).toBe(200)

    const checkInRes = await call('/api/v2/guest/appointments/appt-eval-1', {
      headers: { 'X-Booking-Key': guestBookingKey, 'Idempotency-Key': crypto.randomUUID() },
      body: { operation: 'check-in', laneId: 'lane-eval-main' },
    })
    expect(checkInRes.status).toBe(200)
    const { id: linkedEntryId } = await checkInRes.json() as { id: string }

    // 4. Guest exchanges legacy proof into __Host- cookie, opens WebSocket WITHOUT custom WS headers, and survives LR-R01 closure check
    const issueRes = await call('/api/v2/guest-access/appointment/appt-eval-1/issue', {
      headers: { 'X-Booking-Key': guestBookingKey, 'X-Admission-Proof': 't-issue-1:track' },
      body: {},
    })
    expect(issueRes.status).toBe(201)
    const { exchange } = await issueRes.json() as { exchange: string }

    const consumeRes = await call('/api/v2/guest-access/appointment/appt-eval-1/exchange', {
      headers: { 'X-Admission-Proof': 't-ex-1:track' },
      body: { exchange },
    })
    expect(consumeRes.status).toBe(204)
    const guestCookie = (consumeRes.headers.get('Set-Cookie') ?? '').split(';')[0]!
    expect(guestCookie).toContain('__Host-queue_guest_appointment_appt-eval-1=')

    // Real Workerd WebSocket upgrade with cookie ONLY (no X-Admission-Proof header required)
    const wsUpgrade = await runtime.dispatchFetch(
      `${evalOrigin}/api/v2/guest-access/appointment/appt-eval-1/queue/${linkedEntryId}/live`,
      {
        headers: {
          Upgrade: 'websocket',
          Origin: evalOrigin,
          'Sec-WebSocket-Protocol': 'queue-v1',
          Cookie: guestCookie,
        },
      },
    )
    expect(wsUpgrade.status).toBe(101)
    const ws = wsUpgrade.webSocket!
    ws.accept()
    const readyFrame = await new Promise<string>(resolveReady => {
      ws.addEventListener('message', event => resolveReady(String(event.data)), { once: true })
    })
    expect(readyFrame).toContain('"ready"')
    const closedPromise = new Promise<number>(resolveClose => {
      ws.addEventListener('close', event => resolveClose(event.code), { once: true })
    })

    // 5. Compromised-link recovery triggers immediate Workerd Durable Object 4001 close and invalidates session
    const recRes = await call('/api/v2/workspaces/biz-eval-studio/guest-recovery', {
      headers: { Cookie: staffCookie },
      body: {
        kind: 'appointment',
        visitId: 'appt-eval-1',
        recoveryMode: 'compromised-link',
        verificationMethod: 'in-person-id',
        verificationNote: 'Evaluation desk identity check #701',
      },
    })
    expect(recRes.status).toBe(201)
    expect(await closedPromise).toBe(subscriptionRefreshCode)
    expect((await call('/api/v2/guest-access/appointment/appt-eval-1', { headers: { Cookie: guestCookie } })).status).toBe(404)

    // 6. Authoritative reports & XLSX + PDF exports on synthetic workspace succeed without error
    const today = new Date(now).toISOString().slice(0, 10)
    const xlsxRes = await call(`/api/v2/workspaces/biz-eval-studio/reports/export?format=xlsx&from=${today}&to=${today}`, {
      headers: { Cookie: staffCookie },
    })
    expect(xlsxRes.status).toBe(200)
    expect(xlsxRes.headers.get('Content-Type')).toContain('spreadsheetml.sheet')
    const pdfRes = await call(`/api/v2/workspaces/biz-eval-studio/reports/export?format=pdf&from=${today}&to=${today}`, {
      headers: { Cookie: staffCookie },
    })
    expect(pdfRes.status).toBe(200)
    expect(pdfRes.headers.get('Content-Type')).toContain('application/pdf')
  } finally {
    await runtime.dispose()
  }
})

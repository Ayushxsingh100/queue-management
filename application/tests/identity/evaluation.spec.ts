import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test, type BrowserContext } from '@playwright/test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'
import { digest, randomSecret } from '../../src/identity/protocol'
import { subscriptionRefreshCode } from '../../src/contracts/realtime'
import { buildEvaluationFixtureStatements } from '../fixtures/evaluation-fixture'

function applyCookieHeaders(headers: Headers, origin: string) {
  const rawSetCookies = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ??
    (headers.get('Set-Cookie') ? [headers.get('Set-Cookie')!] : [])
  const parsed: Array<{
    name: string; value: string; domain: string; path: string; httpOnly: boolean; secure: boolean; sameSite: 'Strict' | 'Lax' | 'None'; expires?: number
  }> = []
  const host = new URL(origin).hostname
  for (const line of rawSetCookies) {
    const segments = line.split(';').map(s => s.trim())
    const [pair, ...attrs] = segments
    if (!pair) continue
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq)
    const value = pair.slice(eq + 1)
    let maxAge: number | undefined
    let path = '/'
    let sameSite: 'Strict' | 'Lax' | 'None' = 'Lax'
    for (const attr of attrs) {
      const lower = attr.toLowerCase()
      if (lower.startsWith('max-age=')) maxAge = Number(attr.slice(8))
      else if (lower.startsWith('path=')) path = attr.slice(5)
      else if (lower === 'samesite=strict') sameSite = 'Strict'
      else if (lower === 'samesite=lax') sameSite = 'Lax'
    }
    parsed.push({
      name,
      value,
      domain: host,
      path,
      httpOnly: attrs.some(a => a.toLowerCase() === 'httponly'),
      secure: attrs.some(a => a.toLowerCase() === 'secure'),
      sameSite,
      expires: maxAge === 0 ? 1 : maxAge !== undefined ? Math.floor(Date.now() / 1000) + maxAge : undefined,
    })
  }
  return parsed
}

async function createSyntheticAccessAuthority(team = 'synthetic-eval-team') {
  const issuer = `https://${team}.cloudflareaccess.com`
  const audience = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwk = await exportJWK(publicKey)
  jwk.kid = 'synthetic-eval-kid-1'
  jwk.alg = 'RS256'
  jwk.use = 'sig'
  const sign = (email = 'synthetic-tester@synthetic-eval.invalid') => new SignJWT({ email, type: 'app' })
    .setProtectedHeader({ alg: 'RS256', kid: jwk.kid! })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject('synthetic-access-sub-1')
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(privateKey)
  return { issuer, audience, certsUrl: `${issuer}/cdn-cgi/access/certs`, jwk, sign }
}

async function mountHostedRoute(context: BrowserContext, runtime: Miniflare, evalOrigin: string, accessJwt?: string) {
  const urlObj = new URL(evalOrigin)
  await context.route(`${evalOrigin}/**`, async route => {
    const req = route.request()
    const rawHeaders = await req.allHeaders()
    const headers = new Headers()
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (!k.startsWith(':') && k.toLowerCase() !== 'content-length') headers.set(k, v)
    }
    if (accessJwt && !headers.has('Cf-Access-Jwt-Assertion')) {
      headers.set('Cf-Access-Jwt-Assertion', accessJwt)
    }
    const cookies = await context.cookies(evalOrigin)
    if (cookies.length > 0 && !headers.has('Cookie')) {
      headers.set('Cookie', cookies.map(c => `${c.name}=${c.value}`).join('; '))
    }
    if (req.method() !== 'GET' && req.method() !== 'HEAD' && !headers.has('Origin')) {
      headers.set('Origin', evalOrigin)
    }
    const postBody = req.postDataBuffer()
    const res = await runtime.dispatchFetch(req.url(), {
      method: req.method(),
      headers: Object.fromEntries(headers.entries()),
      body: postBody ? new Uint8Array(postBody) : undefined,
    })
    const setCookies = applyCookieHeaders(res.headers as unknown as Headers, evalOrigin)
    if (setCookies.length > 0) {
      const valid = setCookies.filter(c => c.expires !== 1)
      const cleared = setCookies.filter(c => c.expires === 1)
      for (const c of cleared) {
        await context.clearCookies({ name: c.name, domain: urlObj.hostname })
      }
      if (valid.length > 0) await context.addCookies(valid)
    }
    const outHeaders: Record<string, string> = {}
    res.headers.forEach((v, k) => {
      if (k.toLowerCase() !== 'set-cookie') outHeaders[k] = v
    })
    const body = Buffer.from(await res.arrayBuffer())
    await route.fulfill({ status: res.status, headers: outHeaders, body })
  })
}

test('Phase 14 & 14.1: Workerd invitation gate, Turnstile siteverify, multi-isolate DO room throttling, emergency revocation & LR-R01 closure', async () => {
  test.setTimeout(120_000)
  const evalHost = 'queue-eval-synthetic.example.workers.dev'
  const evalOrigin = `https://${evalHost}`
  const accessSecret = randomSecret(32)
  const rotatedSecret = randomSecret(32)
  const recoverySecret = randomSecret(32)
  const turnstileSiteKey = '0x4AAAAAA_SYNTHETIC_SITE_KEY_' + 's'.repeat(12)
  const turnstileSecret = '0x4AAAAAA_SYNTHETIC_HOSTED_SECRET_KEY_' + 'd'.repeat(16)
  const usedTokens = new Set<string>()
  const staffKey = randomSecret(32)
  const guestBookingKey = randomSecret(32)
  const now = Date.now()
  const accessAuth = await createSyntheticAccessAuthority()
  const accessJwt = await accessAuth.sign()

  const commonBindings = {
    APP_MODE: 'evaluation',
    EVALUATION_ENABLED: 'true',
    EVALUATION_SUSPENDED: 'false',
    EVALUATION_ACCESS_MODE: 'closed',
    EVALUATION_EXTERNAL_ACCESS: 'required',
    EVALUATION_ACCESS_ISSUER: accessAuth.issuer,
    EVALUATION_ACCESS_AUDIENCE: accessAuth.audience,
    EVALUATION_ALLOWED_HOST: evalHost,
    APP_ORIGIN: evalOrigin,
    WEBAUTHN_RP_ID: evalHost,
    EVALUATION_MAX_BUSINESSES: '1',
    EVALUATION_SCHEDULER_ENABLED: 'false',
    EVALUATION_WS_ROOM_RATE_LIMIT: '3',
    TURNSTILE_SITE_KEY: turnstileSiteKey,
    TURNSTILE_SECRET_KEY: turnstileSecret,
    EVALUATION_ACCESS_SECRET: accessSecret,
  }

  const testOutbound = (request: Request) => {
    if (request.url === accessAuth.certsUrl) return Response.json({ keys: [accessAuth.jwk] })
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
  }

  const runtime = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1',
    port: 8799,
    workers: [
      {
        name: 'queue-eval-router',
        compatibilityDate: '2026-12-10',
        modules: true,
        script: `export default { fetch(req, env) {
          const target = req.headers.get('X-Test-Isolate')
          return (target === 'B' ? env.WORKER_B : target === 'C' ? env.WORKER_C :
            target === 'D' ? env.WORKER_D : env.WORKER_A).fetch(req);
        } }`,
        serviceBindings: {
          WORKER_A: 'queue-management-evaluation-test',
          WORKER_B: 'queue-management-evaluation-isolate-b',
          WORKER_C: 'queue-management-evaluation-isolate-c',
          WORKER_D: 'queue-management-evaluation-isolate-d',
        },
      },
      {
        name: 'queue-management-evaluation-test',
        compatibilityDate: '2026-12-10',
        modules: true,
        scriptPath: resolve('.wrangler/evaluation-fixture/evaluation-worker.js'),
        bindings: commonBindings,
        d1Databases: { DB: 'queue-evaluation-spec-db' },
        durableObjects: { QUEUE_ROOMS: { className: 'QueueInvalidationRoom', useSQLite: true } },
        assets: {
          directory: resolve('dist'),
          binding: 'ASSETS',
          routerConfig: { has_user_worker: true },
          run_worker_first: true,
          assetConfig: { not_found_handling: 'none' },
        },
        outboundService: testOutbound,
      },
      {
        name: 'queue-management-evaluation-isolate-b',
        compatibilityDate: '2026-12-10',
        modules: true,
        scriptPath: resolve('.wrangler/evaluation-fixture/evaluation-worker.js'),
        bindings: commonBindings,
        d1Databases: { DB: 'queue-evaluation-spec-db' },
        durableObjects: {
          QUEUE_ROOMS: { className: 'QueueInvalidationRoom', scriptName: 'queue-management-evaluation-test' },
        },
        outboundService: testOutbound,
      },
      {
        name: 'queue-management-evaluation-isolate-c',
        compatibilityDate: '2026-12-10',
        modules: true,
        scriptPath: resolve('.wrangler/evaluation-fixture/evaluation-worker.js'),
        bindings: { ...commonBindings, EVALUATION_ACCESS_SECRET: rotatedSecret },
        d1Databases: { DB: 'queue-evaluation-spec-db' },
        durableObjects: {
          QUEUE_ROOMS: { className: 'QueueInvalidationRoom', scriptName: 'queue-management-evaluation-test' },
        },
        outboundService: testOutbound,
      },
      {
        name: 'queue-management-evaluation-isolate-d',
        compatibilityDate: '2026-12-10',
        modules: true,
        scriptPath: resolve('.wrangler/evaluation-fixture/evaluation-worker.js'),
        bindings: { ...commonBindings, EVALUATION_ACCESS_SECRET: recoverySecret },
        d1Databases: { DB: 'queue-evaluation-spec-db' },
        durableObjects: {
          QUEUE_ROOMS: { className: 'QueueInvalidationRoom', scriptName: 'queue-management-evaluation-test' },
        },
        outboundService: testOutbound,
      },
    ],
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

    const callWorker = async (
      workerName: string,
      path: string,
      init: { method?: string; headers?: Record<string, string>; body?: unknown; omitAccess?: boolean } = {},
    ) => {
      const headers: Record<string, string> = { ...(init.headers ?? {}) }
      if (!init.omitAccess && !Object.keys(headers).some(k => k.toLowerCase() === 'cf-access-jwt-assertion')) {
        headers['Cf-Access-Jwt-Assertion'] = accessJwt
      }
      if (workerName === 'queue-management-evaluation-isolate-b') headers['X-Test-Isolate'] = 'B'
      if (workerName === 'queue-management-evaluation-isolate-c') headers['X-Test-Isolate'] = 'C'
      if (workerName === 'queue-management-evaluation-isolate-d') headers['X-Test-Isolate'] = 'D'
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
    const call = (path: string, init?: { method?: string; headers?: Record<string, string>; body?: unknown; omitAccess?: boolean }) =>
      callWorker('queue-management-evaluation-test', path, init)

    // 0. External Access assertion & alternate-hostname protection through real Workerd run_worker_first: true
    for (const unauthPath of ['/', '/product', '/favicon.svg', '/queue.webmanifest', '/api/health', '/api/v2/capabilities']) {
      expect((await call(unauthPath, { omitAccess: true })).status, unauthPath).toBe(403)
    }
    expect((await runtime.dispatchFetch('https://wrong-eval-host.example.workers.dev/api/health', {
      headers: { 'Cf-Access-Jwt-Assertion': accessJwt },
    })).status).toBe(503)

    // 1. Capabilities, generic Samayvo website routes (+ trailing slashes), real static dist assets & strict HE-01 deny
    const capRes = await call('/api/v2/capabilities')
    expect(capRes.status).toBe(200)
    expect(await capRes.json()).toMatchObject({ identity: true, mode: 'evaluation', closed: true, invitationRequired: true, invited: false })
    expect((await call('/robots.txt')).status).toBe(200)
    for (const route of ['/', '/product', '/product/', '/solutions', '/about', '/security', '/get-started', '/get-started/', '/eval-access', '/eval-access/']) {
      const pageRes = await call(route, { headers: { Accept: 'text/html' } })
      expect(pageRes.status, route).toBe(200)
      expect(pageRes.headers.get('Content-Security-Policy')).toContain('https://challenges.cloudflare.com')
      expect(pageRes.headers.get('X-Robots-Tag')).toBe('noindex, nofollow')
      expect(pageRes.headers.get('Cache-Control')).toBe('private, no-store')
    }
    const builtBundle = readdirSync(resolve('dist/assets')).find(f => f.startsWith('index-') && f.endsWith('.js'))!
    const jsAsset = await call(`/assets/${builtBundle}`)
    expect(jsAsset.status).toBe(200)
    expect(jsAsset.headers.get('X-Robots-Tag')).toBe('noindex, nofollow')
    expect(jsAsset.headers.get('X-Content-Type-Options')).toBe('nosniff')
    for (const staticPath of ['/favicon.svg', '/queue.webmanifest', '/queue-sw.js', '/queue-icon-192.png']) {
      expect((await call(staticPath)).status, staticPath).toBe(200)
    }
    expect((await call('/assets/nonexistent-bundle.js', { headers: { Accept: 'text/html' } })).status).toBe(404)
    for (const gated of ['/unknown-route', '/unknown-route/', '/workspace/', '/platform/', '/auth/signin', '/profile/synthetic-eval-studio', '/embed/synthetic-eval-studio']) {
      expect((await call(gated, { headers: { Accept: 'text/html' } })).status, gated).toBe(403)
    }
    expect((await call('/api/v2/public/synthetic-eval-studio/booking/catalog')).status).toBe(403)
    expect((await call('/api/v2/auth/signup/options', {
      headers: { 'X-Admission-Proof': 't-unauth:enroll' },
      body: { loginName: 'synthetic-outside' },
    })).status).toBe(403)

    // 2. Open maintainer gate session & issue single-use tester invitation -> tester gate session
    const opGateRes = await call('/api/v2/evaluation/gate', { headers: { 'X-Evaluation-Access': accessSecret }, body: {} })
    if (opGateRes.status !== 200) throw new Error(`opGateRes failed ${opGateRes.status}: ${await opGateRes.text()}`)
    expect(opGateRes.status).toBe(200)
    const opGateCookie = (opGateRes.headers.get('Set-Cookie') ?? '').split(';')[0]!

    const inviteRes = await call('/api/v2/evaluation/invitations', {
      headers: { 'X-Evaluation-Access': accessSecret },
      body: { audience: 'tester', label: 'Workerd Tester', ttlMinutes: 60, maxUses: 1 },
    })
    expect(inviteRes.status).toBe(201)
    const { id: inviteId, code: inviteCode } = await inviteRes.json() as { id: string; code: string }

    const redeem = (code: string, isolate = 'a') => callWorker('queue-management-evaluation-isolate-' + isolate,
      '/api/v2/evaluation/gate', { body: { code } })
    const contenders = await Promise.all([redeem(inviteCode), redeem(inviteCode, 'b')])
    expect(contenders.map(item => item.status).sort()).toEqual([200, 403])
    const testerGateRes = contenders.find(item => item.status === 200)!
    const testerGateCookie = (testerGateRes.headers.get('Set-Cookie') ?? '').split(';')[0]!
    const { sessionId: testerSessionId } = await testerGateRes.json() as { sessionId: string }
    const committed = (id: string) => db.prepare(`SELECT uses_count AS uses,
      (SELECT count(*) FROM evaluation_sessions WHERE invitation_id=i.id) AS sessions,
      (SELECT count(*) FROM evaluation_sessions WHERE invitation_id=i.id AND revoked_at IS NULL) AS active
      FROM evaluation_invitations i WHERE id=?`).bind(id).first()
    expect(await committed(inviteId)).toEqual({ uses: 1, sessions: 1, active: 1 })
    const issue = async (label: string, maxUses = 1) => {
      const response = await call('/api/v2/evaluation/invitations', {
        headers: { 'X-Evaluation-Access': accessSecret }, body: { audience: 'tester', label, maxUses },
      })
      expect(response.status).toBe(201)
      return await response.json() as { code: string; id: string }
    }
    const multi = await issue('Multiple uses', 2)
    const results = await Promise.all([redeem(multi.code), redeem(multi.code, 'b'), redeem(multi.code), redeem(multi.code, 'b')])
    expect(results.map(item => item.status).sort()).toEqual([200, 200, 403, 403])
    expect(await committed(multi.id)).toEqual({ uses: 2, sessions: 2, active: 2 })

    const rollback = await issue('Rollback fixture')
    await db.prepare(`CREATE TRIGGER reject_test_session BEFORE UPDATE OF uses_count ON evaluation_invitations
      WHEN NEW.label='Rollback fixture' BEGIN SELECT RAISE(ABORT,'synthetic transaction failure'); END`).run()
    expect((await redeem(rollback.code, 'b')).status).toBe(503)
    expect(await committed(rollback.id)).toEqual({ uses: 0, sessions: 0, active: 0 })
    await db.prepare('DROP TRIGGER reject_test_session').run()
    expect((await redeem(rollback.code)).status).toBe(200)
    expect(await committed(rollback.id)).toEqual({ uses: 1, sessions: 1, active: 1 })

    const raced = await issue('Concurrent invitation revoke')
    const [racedRedemption, racedRevocation] = await Promise.all([
      redeem(raced.code, 'b'),
      call('/api/v2/evaluation/invitations/' + raced.id, { method: 'DELETE', headers: { 'X-Evaluation-Access': accessSecret } }),
    ])
    expect(racedRevocation.status).toBe(200)
    expect([200, 403]).toContain(racedRedemption.status)
    const racedUses = Number(racedRedemption.status === 200)
    expect(await committed(raced.id)).toEqual({ uses: racedUses, sessions: racedUses, active: racedUses })
    expect((await redeem(raced.code, 'b')).status).toBe(403)

    // 3. Invited tester accesses catalog & checks in appointment; opens guest cookie & public display
    expect((await call('/api/v2/public/synthetic-eval-studio/booking/catalog', { headers: { Cookie: testerGateCookie } })).status).toBe(200)
    const checkInRes = await call('/api/v2/guest/appointments/appt-eval-1', {
      headers: { 'X-Booking-Key': guestBookingKey, 'Idempotency-Key': crypto.randomUUID(), Cookie: testerGateCookie },
      body: { operation: 'check-in', laneId: 'lane-eval-main' },
    })
    expect(checkInRes.status).toBe(200)
    const { id: linkedEntryId } = await checkInRes.json() as { id: string }

    const issueRes = await call('/api/v2/guest-access/appointment/appt-eval-1/issue', {
      headers: { 'X-Booking-Key': guestBookingKey, 'X-Admission-Proof': 't-issue-1:track', Cookie: testerGateCookie },
      body: {},
    })
    expect(issueRes.status).toBe(201)
    const { exchange } = await issueRes.json() as { exchange: string }

    const consumeRes = await call('/api/v2/guest-access/appointment/appt-eval-1/exchange', {
      headers: { 'X-Admission-Proof': 't-ex-1:track', Cookie: testerGateCookie },
      body: { exchange },
    })
    expect(consumeRes.status).toBe(204)
    const guestCookie = (consumeRes.headers.get('Set-Cookie') ?? '').split(';')[0]!
    expect(guestCookie).toContain('__Host-queue_guest_appointment_appt-eval-1=')

    // 4. HE-04 Shared Durable Object room limit across TWO Worker isolates (limit = 3 across both isolates)
    const openWs = (workerName: string, path: string, cookie: string) =>
      runtime.dispatchFetch(evalOrigin + path, {
        headers: {
          Upgrade: 'websocket',
          Origin: evalOrigin,
          'Sec-WebSocket-Protocol': 'queue-v1',
          'Cf-Access-Jwt-Assertion': accessJwt,
          Cookie: cookie,
          ...(workerName === 'queue-management-evaluation-isolate-b' ? { 'X-Test-Isolate': 'B' } : {}),
        },
      })

    expect((await openWs('queue-management-evaluation-test',
      '/api/v2/guest-access/appointment/appt-eval-1/queue/entry-eval-walkin-1/live',
      `${testerGateCookie}; ${guestCookie}`)).status).toBe(404)
    expect((await openWs('queue-management-evaluation-test',
      '/api/v2/public/synthetic-other-business/waiting/lane-eval-main/live', testerGateCookie)).status).toBe(404)

    const ws1 = await openWs('queue-management-evaluation-test', `/api/v2/guest-access/appointment/appt-eval-1/queue/${linkedEntryId}/live`, `${testerGateCookie}; ${guestCookie}`)
    expect(ws1.status).toBe(101)
    const sock1 = ws1.webSocket!
    sock1.accept()
    expect(await new Promise<string>(r => sock1.addEventListener('message', e => r(String(e.data)), { once: true }))).toContain('"ready"')

    // Isolate B connects #2 (public waiting room -> same DO room) & #3 (guest appointment WS) -> shared count reaches 3
    const ws2 = await openWs('queue-management-evaluation-isolate-b', '/api/v2/public/synthetic-eval-studio/waiting/lane-eval-main/live', testerGateCookie)
    expect(ws2.status).toBe(101)
    const sock2 = ws2.webSocket!
    sock2.accept()
    const ws3 = await openWs('queue-management-evaluation-isolate-b', `/api/v2/guest-access/appointment/appt-eval-1/queue/${linkedEntryId}/live`, `${testerGateCookie}; ${guestCookie}`)
    expect(ws3.status).toBe(101)
    const sock3 = ws3.webSocket!
    sock3.accept()
    // 4th burst attempt across Isolate A or B hits shared DO limit (3/min) -> 429
    const ws4 = await openWs('queue-management-evaluation-test', '/api/v2/public/synthetic-eval-studio/waiting/lane-eval-main/live', testerGateCookie)
    expect(ws4.status).toBe(429)

    const sock1Closed = new Promise<number>(r => sock1.addEventListener('close', e => r(e.code), { once: true }))
    const sock2Closed = new Promise<number>(r => sock2.addEventListener('close', e => r(e.code), { once: true }))

    // 5. LR-R01 compromised-link recovery immediately closes active guest socket (4001)
    const staffCookie = `__Host-queue_evaluation_session=${staffKey}`
    const recRes = await call('/api/v2/workspaces/biz-eval-studio/guest-recovery', {
      headers: { Cookie: `${opGateCookie}; ${staffCookie}` },
      body: {
        kind: 'appointment',
        visitId: 'appt-eval-1',
        recoveryMode: 'compromised-link',
        verificationMethod: 'in-person-id',
        verificationNote: 'Evaluation desk identity check #701',
      },
    })
    expect(recRes.status).toBe(201)
    expect(await sock1Closed).toBe(subscriptionRefreshCode)
    expect((await call('/api/v2/guest-access/appointment/appt-eval-1', { headers: { Cookie: `${testerGateCookie}; ${guestCookie}` } })).status).toBe(404)

    // 6. Reports export succeeds cleanly before suspension
    const today = new Date(now).toISOString().slice(0, 10)
    const xlsxRes = await call(`/api/v2/workspaces/biz-eval-studio/reports/export?format=xlsx&from=${today}&to=${today}`, {
      headers: { Cookie: `${opGateCookie}; ${staffCookie}` },
    })
    expect(xlsxRes.status).toBe(200)
    expect(xlsxRes.headers.get('Content-Type')).toContain('spreadsheetml.sheet')
    const pdfRes = await call(`/api/v2/workspaces/biz-eval-studio/reports/export?format=pdf&from=${today}&to=${today}`, {
      headers: { Cookie: `${opGateCookie}; ${staffCookie}` },
    })
    expect(pdfRes.status).toBe(200)
    expect(pdfRes.headers.get('Content-Type')).toContain('application/pdf')

    const publicLive = '/api/v2/public/synthetic-eval-studio/waiting/lane-eval-main/live'
    const closeCode = (socket: NonNullable<typeof ws1.webSocket>) =>
      new Promise<number>(resolve => socket.addEventListener('close', event => resolve(event.code), { once: true }))
    const openPublic = async (cookie: string) => {
      const response = await openWs('queue-management-evaluation-test', publicLive, cookie)
      expect(response.status).toBe(101)
      const socket = response.webSocket!
      socket.accept()
      return socket
    }
    const revokeSession = (sessionId: string) => call('/api/v2/evaluation/sessions/' + sessionId, {
      method: 'DELETE', headers: { 'X-Evaluation-Access': accessSecret },
    })

    // Force the actual Workerd object to hibernate, preserving its socket
    // attachments. The next event must rediscover and close the revoked session.
    const namespace = await runtime.getDurableObjectNamespace('QUEUE_ROOMS', 'queue-management-evaluation-test')
    const room = namespace.idFromName('biz-eval-studio:lane-eval-main')
    const hibernate = async () => {
      expect((await namespace.get(room).fetch('https://queue.internal/revalidate', { method: 'POST' })).status).toBe(204)
      await runtime.unsafeEvictDurableObject('queue-management-evaluation-test', 'QueueInvalidationRoom',
        { id: room.toString(), webSockets: 'hibernate' })
    }
    await hibernate()
    expect((await revokeSession(testerSessionId)).status).toBe(200)
    expect(await sock2Closed).toBe(subscriptionRefreshCode)
    expect((await openWs('queue-management-evaluation-test', publicLive, testerGateCookie)).status).toBe(403)

    const emergencyInvite = await issue('Emergency race')
    const [logoutGate, expiryGate] = results.filter(item => item.status === 200)
    const logoutCookie = logoutGate!.headers.get('Set-Cookie')!.split(';')[0]!
    const expiryCookie = expiryGate!.headers.get('Set-Cookie')!.split(';')[0]!
    const expiryState = await call('/api/v2/evaluation/gate', { headers: { Cookie: expiryCookie } })
    const { sessionId: expirySessionId } = await expiryState.json() as { sessionId: string }
    const expiryAt = Date.now() + 5_000
    await db.prepare('UPDATE evaluation_sessions SET expires_at=? WHERE session_id=?').bind(expiryAt, expirySessionId).run()
    const logoutSocket = await openPublic(logoutCookie)
    const logoutClosed = closeCode(logoutSocket)
    const expirySocket = await openPublic(expiryCookie)
    const expiryClosed = closeCode(expirySocket)
    expect((await call('/api/v2/evaluation/gate', { method: 'DELETE', headers: { Cookie: logoutCookie } })).status).toBe(204)
    expect(await logoutClosed).toBe(subscriptionRefreshCode)
    expect((await openWs('queue-management-evaluation-test', publicLive, logoutCookie)).status).toBe(403)
    expect(await expiryClosed).toBe(subscriptionRefreshCode)
    expect((await openWs('queue-management-evaluation-test', publicLive, expiryCookie)).status).toBe(403)

    const racingSession = await redeem((await issue('Concurrent socket')).code)
    const racingCookie = racingSession.headers.get('Set-Cookie')!.split(';')[0]!
    const { sessionId: racingId } = await racingSession.json() as { sessionId: string }
    const [racingSocket, racingRevoke] = await Promise.all([
      openWs('queue-management-evaluation-isolate-b', publicLive, racingCookie),
      revokeSession(racingId),
    ])
    expect(racingRevoke.status).toBe(200)
    expect([101, 403, 404]).toContain(racingSocket.status)
    if (racingSocket.webSocket) {
      const closed = closeCode(racingSocket.webSocket)
      racingSocket.webSocket.accept()
      expect(await closed).toBe(subscriptionRefreshCode)
    }
    expect((await openWs('queue-management-evaluation-test', publicLive, racingCookie)).status).toBe(403)

    // HE-06 and HA-02: honest outcomes on either side of the D1 commit order.
    await hibernate()
    const emergencySocket = await openPublic(opGateCookie)
    const emergencyClosed = closeCode(emergencySocket)
    const [revokeAllRes, emergencyRedemption] = await Promise.all([
      call('/api/v2/evaluation/sessions/revoke-all', { headers: { 'X-Evaluation-Access': accessSecret }, body: {} }),
      redeem(emergencyInvite.code, 'b'),
    ])
    expect(revokeAllRes.status).toBe(200)
    expect(await emergencyClosed).toBe(subscriptionRefreshCode)
    expect([200, 403]).toContain(emergencyRedemption.status)
    const emergencyUses = Number(emergencyRedemption.status === 200)
    expect(await committed(emergencyInvite.id)).toEqual({ uses: emergencyUses, sessions: emergencyUses, active: 0 })
    expect((await call('/api/v2/public/synthetic-eval-studio/booking/catalog', { headers: { Cookie: testerGateCookie } })).status).toBe(403)
    expect((await call('/api/v2/platform', { headers: { Cookie: `${opGateCookie}; ${staffCookie}` } })).status).toBe(403)
    const { generation } = await revokeAllRes.json() as { generation: number }
    const resume = (expected: number) => callWorker('queue-management-evaluation-isolate-c',
      '/api/v2/evaluation/sessions/resume', { headers: { 'X-Evaluation-Access': rotatedSecret }, body: { generation: expected } })
    expect((await resume(generation - 1)).status).toBe(409)
    const [resumed, staleIssue] = await Promise.all([
      resume(generation),
      call('/api/v2/evaluation/gate', { headers: { 'X-Evaluation-Access': accessSecret }, body: {} }),
    ])
    expect(resumed.status).toBe(200)
    expect(staleIssue.status).toBe(403)
    expect((await resume(generation)).status).toBe(409)
    expect((await redeem(emergencyInvite.code, 'c')).status).toBe(403)
    const rotatedGate = await callWorker('queue-management-evaluation-isolate-c', '/api/v2/evaluation/gate',
      { headers: { 'X-Evaluation-Access': rotatedSecret }, body: {} })
    expect(rotatedGate.status).toBe(200)
    const rotatedCookie = rotatedGate.headers.get('Set-Cookie')!.split(';')[0]!
    const { sessionId: rotatedSessionId } = await rotatedGate.json() as { sessionId: string }
    expect((await revokeSession(rotatedSessionId)).status).toBe(404)
    expect((await call('/api/v2/evaluation/sessions/revoke-all',
      { headers: { 'X-Evaluation-Access': accessSecret }, body: {} })).status).toBe(403)
    expect(await (await call('/api/v2/evaluation/invitations',
      { headers: { 'X-Evaluation-Access': accessSecret } })).json()).toEqual({ invitations: [], sessions: [] })
    const rotatedState = await callWorker('queue-management-evaluation-isolate-c', '/api/v2/evaluation/gate',
      { headers: { Cookie: rotatedCookie } })
    expect(await rotatedState.json()).toMatchObject({ invited: true, sessionId: rotatedSessionId })

    const secondSuspension = await callWorker('queue-management-evaluation-isolate-c',
      '/api/v2/evaluation/sessions/revoke-all', { headers: { 'X-Evaluation-Access': rotatedSecret }, body: {} })
    expect(secondSuspension.status).toBe(200)
    const secondFence = await secondSuspension.json() as { generation: number }
    expect((await call('/api/v2/evaluation/sessions/resume', {
      headers: { 'X-Evaluation-Access': accessSecret }, body: { generation: secondFence.generation },
    })).status).toBe(409)
    expect((await resume(secondFence.generation)).status).toBe(409)
    expect(await db.prepare('SELECT generation,suspended FROM evaluation_activation').first())
      .toEqual({ generation: secondFence.generation, suspended: 1 })
    const withRecoverySecret = { 'X-Evaluation-Access': recoverySecret }
    const recovered = await callWorker('queue-management-evaluation-isolate-d', '/api/v2/evaluation/sessions/resume',
      { headers: withRecoverySecret, body: { generation: secondFence.generation } })
    expect(recovered.status).toBe(200)
    const fresh = await callWorker('queue-management-evaluation-isolate-d', '/api/v2/evaluation/invitations',
      { headers: withRecoverySecret, body: { audience: 'tester', label: 'Quarantine fixture' } })
    expect(fresh.status).toBe(201)
    const quarantined = await fresh.json() as { code: string; id: string }
    await db.prepare('INSERT INTO restore_quarantine VALUES(1,?,?,?)').bind('test-epoch', 'a'.repeat(64), now).run()
    expect((await redeem(quarantined.code, 'd')).status).toBe(403)
    expect(await committed(quarantined.id)).toEqual({ uses: 0, sessions: 0, active: 0 })
  } finally {
    await runtime.dispose()
  }
})

test('HE-01, HE-02, HE-03 & CSP: real Chromium UI workflows with Turnstile widget retries/cancellation, passkey bootstrap, booking, walk-in, recovery & guest tracking', async ({ browser }) => {
  test.setTimeout(120_000)
  const evalHost = 'queue-eval-browser.example.workers.dev'
  const evalOrigin = `https://${evalHost}`
  const accessSecret = randomSecret(32)
  const bootstrapSecret = randomSecret(32)
  const bootstrapDigest = await digest(bootstrapSecret)
  const bootstrapExpiresAt = String(Date.now() + 900_000)
  const turnstileSiteKey = '0x4AAAAAA_SYNTHETIC_SITE_KEY_' + 'k'.repeat(12)
  const turnstileSecret = '0x4AAAAAA_SYNTHETIC_HOSTED_SECRET_KEY_' + 'm'.repeat(16)
  const verifiedActions: string[] = []
  const usedTokens = new Set<string>()
  const now = Date.now()
  const uiAccessAuth = await createSyntheticAccessAuthority('synthetic-eval-ui')
  const uiAccessJwt = await uiAccessAuth.sign('ui-tester@synthetic-eval.invalid')

  const runtime = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1',
    port: 8801,
    workers: [{
      name: 'queue-eval-ui-worker',
      compatibilityDate: '2026-12-10',
      modules: true,
      scriptPath: resolve('.wrangler/evaluation-fixture/evaluation-worker.js'),
      bindings: {
        APP_MODE: 'evaluation',
        EVALUATION_ENABLED: 'true',
        EVALUATION_SUSPENDED: 'false',
        EVALUATION_ACCESS_MODE: 'closed',
        EVALUATION_EXTERNAL_ACCESS: 'required',
        EVALUATION_ACCESS_ISSUER: uiAccessAuth.issuer,
        EVALUATION_ACCESS_AUDIENCE: uiAccessAuth.audience,
        EVALUATION_ALLOWED_HOST: evalHost,
        APP_ORIGIN: evalOrigin,
        WEBAUTHN_RP_ID: evalHost,
        EVALUATION_MAX_BUSINESSES: '1',
        EVALUATION_SCHEDULER_ENABLED: 'false',
        TURNSTILE_SITE_KEY: turnstileSiteKey,
        TURNSTILE_SECRET_KEY: turnstileSecret,
        EVALUATION_ACCESS_SECRET: accessSecret,
        EVALUATION_BOOTSTRAP_DIGEST: bootstrapDigest,
        EVALUATION_BOOTSTRAP_EXPIRES_AT: bootstrapExpiresAt,
      },
      d1Databases: { DB: 'queue-eval-ui-db' },
      durableObjects: { QUEUE_ROOMS: { className: 'QueueInvalidationRoom', useSQLite: true } },
      assets: {
        directory: resolve('dist'),
        binding: 'ASSETS',
        routerConfig: { has_user_worker: true },
        run_worker_first: true,
        assetConfig: { not_found_handling: 'none' },
      },
      outboundService(request: Request) {
        if (request.url === uiAccessAuth.certsUrl) return Response.json({ keys: [uiAccessAuth.jwk] })
        if (request.url !== 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
          return new Response('blocked_egress', { status: 403 })
        }
        return (async () => {
          const payload = await request.json() as { secret?: string; response?: string }
          const token = payload.response ?? ''
          const [, action] = token.split(':')
          const success = payload.secret === turnstileSecret && token.length >= 10 && !usedTokens.has(token)
          if (success) {
            usedTokens.add(token)
            if (action) verifiedActions.push(action)
          }
          return Response.json({ success, hostname: evalHost, action: action || 'sign-in', challenge_ts: new Date().toISOString() })
        })()
      },
    }],
  }))

  const operatorContext = await browser.newContext({ ignoreHTTPSErrors: true })
  const testerContext = await browser.newContext({ ignoreHTTPSErrors: true })

  // Local isolated Turnstile widget harness simulating Cloudflare's official explicit API (`api.js?render=explicit`),
  // including interactive expiry/error hooks and zero secret exposure.
  async function attachTurnstileHarness(context: BrowserContext, modeState: { mode: 'auto' | 'expire-once' | 'error-once' | 'network-fail-once' }) {
    await context.route('https://challenges.cloudflare.com/turnstile/v0/api.js*', async route => {
      if (modeState.mode === 'network-fail-once') {
        modeState.mode = 'auto'
        await route.abort('failed')
        return
      }
      const script = `
        (() => {
          let seq = 0;
          const instances = new Map();
          window.__turnstileBehavior = ${JSON.stringify(modeState.mode)};
          window.turnstile = {
            render(container, opts) {
              const id = 'w-' + (++seq);
              const el = typeof container === 'string' ? document.querySelector(container) : container;
              const box = document.createElement('div');
              box.setAttribute('data-synthetic-turnstile', opts.action || 'check');
              box.textContent = 'Synthetic local Turnstile simulation (' + (opts.action || '') + ')';
              if (el) el.appendChild(box);
              instances.set(id, { opts, box });
              const runCheck = () => {
                const mode = window.__turnstileBehavior;
                if (mode === 'expire-once') {
                  window.__turnstileBehavior = 'auto';
                  opts['expired-callback'] && opts['expired-callback']();
                  return;
                }
                if (mode === 'error-once') {
                  window.__turnstileBehavior = 'auto';
                  opts['error-callback'] && opts['error-callback']('local-sim-error');
                  return;
                }
                const tok = 'simtok_' + id + '_' + Date.now() + ':' + (opts.action || 'track');
                instances.get(id).token = tok;
                opts.callback && opts.callback(tok);
              };
              setTimeout(runCheck, 20);
              return id;
            },
            reset(id) {
              const entry = instances.get(id);
              if (!entry) return;
              const tok = 'simtok_' + id + '_retry_' + Date.now() + ':' + (entry.opts.action || 'track');
              entry.token = tok;
              setTimeout(() => entry.opts.callback && entry.opts.callback(tok), 20);
            },
            remove(id) {
              const entry = instances.get(id);
              if (entry && entry.box && entry.box.parentNode) entry.box.parentNode.removeChild(entry.box);
              instances.delete(id);
            },
            getResponse(id) { return instances.get(id)?.token; }
          };
        })();
      `
      await route.fulfill({ status: 200, contentType: 'application/javascript', body: script })
    })
  }

  try {
    const db = await runtime.getD1Database('DB', 'queue-eval-ui-worker')
    for (const migration of readdirSync('migrations').filter(name => /^\d{4}_.+\.sql$/.test(name)).sort()) {
      await db.batch(unstable_splitSqlQuery(readFileSync('migrations/' + migration, 'utf8')).map(sql => db.prepare(sql)))
    }
    const seedSqls = buildEvaluationFixtureStatements(now)
    await db.batch(seedSqls.map(sql => db.prepare(sql)))
    const open24x7 = JSON.stringify([0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, startMinute: 0, endMinute: 1440 })))
    await db.batch([
      db.prepare(`UPDATE queue_lane_policies SET weekly_hours=? WHERE business_id='biz-eval-studio'`).bind(open24x7),
      db.prepare(`UPDATE operation_calendars SET week=? WHERE business_id='biz-eval-studio'`).bind(open24x7),
    ])

    await mountHostedRoute(operatorContext, runtime, evalOrigin, uiAccessJwt)
    await mountHostedRoute(testerContext, runtime, evalOrigin, uiAccessJwt)
    const opBehavior: { mode: 'auto' | 'expire-once' | 'error-once' | 'network-fail-once' } = { mode: 'auto' }
    const testerBehavior: { mode: 'auto' | 'expire-once' | 'error-once' | 'network-fail-once' } = { mode: 'auto' }
    await attachTurnstileHarness(operatorContext, opBehavior)
    await attachTurnstileHarness(testerContext, testerBehavior)

    // --- 1. Uninvited UI route denials & CSP compliance check ---
    const opPage = await operatorContext.newPage()
    const cspErrors: string[] = []
    opPage.on('console', msg => { if (msg.text().includes('Content Security Policy')) cspErrors.push(msg.text()) })

    const deniedRes = await opPage.goto(evalOrigin + '/profile/synthetic-eval-studio')
    expect(deniedRes?.status()).toBe(403)
    expect(await opPage.textContent('h1')).toContain('Invitation required')
    expect(deniedRes?.headers()['content-security-policy']).toContain('https://challenges.cloudflare.com')

    // --- 2. Maintainer opens gate on /eval-access, registers passkey, completes UI bootstrap & creates tester invite ---
    const cdp = await operatorContext.newCDPSession(opPage)
    await cdp.send('WebAuthn.enable')
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    })

    await opPage.goto(evalOrigin + '/eval-access')
    await opPage.getByLabel('Maintainer operator access key').check()
    await opPage.getByLabel('Operator access key', { exact: true }).fill(accessSecret)
    await opPage.getByRole('button', { name: 'Open evaluation access' }).click()
    await expect(opPage.getByText('Active evaluation session:')).toBeVisible()

    // Enroll platform operator passkey (Turnstile 'enroll' runs automatically in dialog)
    await opPage.goto(evalOrigin + '/auth')
    await opPage.getByRole('button', { name: 'Create an account' }).click()
    await opPage.getByLabel('Account handle').fill('synthetic-platform-eval1')
    await opPage.getByRole('button', { name: 'Create passkey account' }).click()
    await opPage.waitForURL(evalOrigin + '/workspace')

    // Complete bootstrap via UI (/platform -> EvaluationBootstrapPanel -> passkey re-verify -> EvaluationInvitationsPanel)
    await opPage.goto(evalOrigin + '/platform')
    await expect(opPage.getByRole('heading', { name: 'Hosted evaluation bootstrap' })).toBeVisible()
    await opPage.getByLabel('One-time bootstrap authorization').fill(bootstrapSecret)
    await opPage.getByRole('button', { name: 'Complete platform bootstrap' }).click()
    await opPage.getByRole('button', { name: 'Verify passkey to activate platform authority' }).click()
    await expect(opPage.getByRole('heading', { name: 'Evaluation invitations and sessions' })).toBeVisible()

    // Issue single-use tester invitation code through the UI
    await opPage.getByLabel('Tester or session label').fill('Browser QA Reviewer')
    await opPage.getByRole('button', { name: 'Issue evaluation invitation' }).click()
    const issuedBanner = await opPage.locator('p[role="status"]:has-text("One-time invitation code") code').textContent()
    const inviteCode = issuedBanner?.trim() ?? ''
    expect(inviteCode.length).toBeGreaterThanOrEqual(16)

    // Verify onboarding (`onboard` action) enforces max_active=1 even with Turnstile check passing
    await opPage.goto(evalOrigin + '/workspace')
    await opPage.getByRole('button', { name: 'New business' }).click()
    await opPage.getByLabel('Business name').fill('Second Synthetic')
    await opPage.getByLabel('Business category').fill('Testing')
    await opPage.getByLabel('Public address slug').fill('synthetic-extra')
    await opPage.getByRole('button', { name: 'Create business' }).click()
    await expect(opPage.getByText('New business onboarding is paused by the pilot policy.')).toBeVisible()

    // Generate recovery code -> sign out -> recover access using 'recover' Turnstile action
    await opPage.getByRole('button', { name: 'Account security' }).click()
    await opPage.getByRole('button', { name: 'Generate recovery codes' }).click()
    await opPage.getByRole('button', { name: 'Replace recovery codes' }).click()
    const recoveryCode = (await opPage.locator('ul[aria-label="New recovery codes"] code').first().textContent())?.trim() ?? ''
    await opPage.getByRole('button', { name: 'Sign out', exact: true }).click()
    await opPage.waitForURL(evalOrigin + '/eval-access')
    expect((await opPage.goto(evalOrigin + '/auth'))?.status()).toBe(403)
    await opPage.goto(evalOrigin + '/eval-access')
    await opPage.getByLabel('Maintainer operator access key').check()
    await opPage.getByLabel('Operator access key', { exact: true }).fill(accessSecret)
    await opPage.getByRole('button', { name: 'Open evaluation access' }).click()
    await expect(opPage.getByText('Active evaluation session:')).toBeVisible()
    await opPage.goto(evalOrigin + '/auth')
    await opPage.getByRole('button', { name: 'Recover access' }).click()
    await opPage.getByLabel('Account handle').fill('synthetic-platform-eval1')
    await opPage.getByLabel('Recovery code').fill(recoveryCode)
    await opPage.getByRole('button', { name: 'Enroll replacement passkey' }).click()
    await expect(opPage.getByText('Replacement passkey enrolled.')).toBeVisible()

    // --- 3. Invited Tester UI Journey: Turnstile expired/network retry, cancel, booking, walk-in, waitlist, waiting & Guest Exchange ---
    const testerPage = await testerContext.newPage()
    testerPage.on('console', msg => { if (msg.text().includes('Content Security Policy')) cspErrors.push(msg.text()) })
    testerPage.on('pageerror', err => console.log('[testerPage pageerror]', err.stack || err.message))

    await testerPage.goto(evalOrigin + '/eval-access')
    await testerPage.getByLabel('Invitation code', { exact: true }).fill(inviteCode)
    await testerPage.getByRole('button', { name: 'Open evaluation access' }).click()
    await expect(testerPage.getByText('Active evaluation session:')).toBeVisible()

    // Script network failure on initial load -> accessible Retry verification -> clean load & slot lookup
    testerBehavior.mode = 'network-fail-once'
    await testerPage.goto(evalOrigin + '/profile/synthetic-eval-studio')
    await expect(testerPage.getByRole('heading', { name: 'Horizon Styling Studio (Synthetic Demo)' })).toBeVisible()

    await testerPage.getByLabel('Booking branch').selectOption({ index: 1 })
    await testerPage.getByLabel('Booking service').selectOption({ index: 1 })
    const tomorrowStr = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
    await testerPage.getByLabel(/Appointment date/).fill(tomorrowStr)
    await testerPage.getByRole('button', { name: 'Show available times' }).click()
    await expect(testerPage.getByRole('button', { name: 'Retry verification' })).toBeVisible()
    await testerPage.getByRole('button', { name: 'Retry verification' }).click()
    await expect(testerPage.locator('input[name="booking-time"]').first()).toBeVisible()

    // Waitlist enrollment (`waitlist` action)
    await testerPage.getByText('Join the waitlist for this service').click()
    await testerPage.getByLabel('Waitlist name').fill('Synthetic Waitlist Guest')
    await testerPage.locator('input[name="waitlist-opt-in"]').check()
    await testerPage.getByRole('button', { name: 'Join waitlist' }).click()
    await expect(testerPage.getByRole('link', { name: 'Open private waitlist' })).toBeVisible()

    // Book appointment (`reserve` action) with simulated Turnstile expired-callback + Retry verification
    await testerPage.locator('input[name="booking-time"]').first().check()
    await testerPage.getByLabel('Customer name').fill('Synthetic Tester Visitor')
    await testerPage.evaluate(() => {
      (window as unknown as { __turnstileBehavior: string }).__turnstileBehavior = 'expire-once'
    })
    await testerPage.getByRole('button', { name: 'Confirm booking' }).click()
    await expect(testerPage.getByRole('button', { name: 'Retry verification' })).toBeVisible()
    await testerPage.getByRole('button', { name: 'Retry verification' }).click()
    await expect(testerPage.getByRole('link', { name: 'Manage appointment' })).toBeVisible()
    const manageHref = await testerPage.getByRole('link', { name: 'Manage appointment' }).getAttribute('href')
    const apptMatch = /^\/appointment\/([^#]+)#key=(.+)$/.exec(manageHref ?? '')
    expect(apptMatch).not.toBeNull()
    const [, bookedApptId, bookedApptKey] = apptMatch!

    // Walk-in (`walk-in`) with Turnstile error + explicit cancellation, then clean retry
    const walkInLane = testerPage.getByLabel('Walk-in lane')
    if (await walkInLane.isVisible()) await walkInLane.selectOption({ index: 1 })
    await testerPage.getByLabel('Walk-in service').selectOption({ index: 1 })
    await testerPage.getByLabel('Visitor name').fill('Synthetic Walkin Guest')
    await testerPage.evaluate(() => {
      (window as unknown as { __turnstileBehavior: string }).__turnstileBehavior = 'error-once'
    })
    await testerPage.getByRole('button', { name: 'Join walk-in queue' }).click()
    await expect(testerPage.getByRole('button', { name: 'Retry verification' })).toBeVisible()
    await testerPage.getByRole('button', { name: 'Cancel verification' }).click()
    await expect(testerPage.getByText('Verification was cancelled before completion.')).toBeVisible()
    await testerPage.getByRole('button', { name: 'Join walk-in queue' }).click()
    await expect(testerPage.getByRole('link', { name: 'Open private queue pass' })).toBeVisible()

    // Guest Exchange UI in evaluation mode NEVER renders manual proof boxes & executes clean fresh 'track' Turnstile checks
    await testerPage.goto(`${evalOrigin}/guest-access/appointment/${bookedApptId}#key=${bookedApptKey}`)
    await expect(testerPage.getByLabel('Issue admission proof')).toHaveCount(0)
    await expect(testerPage.getByLabel('Exchange admission proof')).toHaveCount(0)
    await testerPage.getByRole('button', { name: 'Open private visit' }).click()
    await expect(testerPage.getByText('Private visit session opened on this device.')).toBeVisible()

    // Waiting Display (`public-estimate` action)
    await testerPage.goto(evalOrigin + '/waiting/synthetic-eval-studio/lane-eval-main')
    await expect(testerPage.getByRole('heading', { level: 1 })).toBeVisible()
    await expect(testerPage.getByText(/Estimated wait across current waiting visits|An estimated wait range/)).toBeVisible()

    // Ending evaluation session revokes server session -> profile immediately returns 403 on reload
    await testerPage.goto(evalOrigin + '/eval-access')
    await testerPage.getByRole('button', { name: 'End evaluation session' }).click()
    await expect(testerPage.getByText('Evaluation access session ended and revoked on server.')).toBeVisible()
    const afterLogout = await testerPage.goto(evalOrigin + '/profile/synthetic-eval-studio')
    expect(afterLogout?.status()).toBe(403)

    expect(cspErrors).toEqual([])
    expect(verifiedActions).toEqual(expect.arrayContaining(['enroll', 'sign-in', 'recover', 'onboard', 'slots', 'waitlist', 'reserve', 'walk-in', 'track', 'public-estimate']))
    expect(usedTokens.size).toBe(verifiedActions.length)
  } finally {
    await operatorContext.close()
    await testerContext.close()
    await runtime.dispose()
  }
})

import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { chromium } from '@playwright/test'
import { expect, it, vi } from 'vitest'
import { createTurnstileVerifier, isCloudflareTurnstileTestKey, isCloudflareTurnstileTestSiteKey } from '../../src/api/hosted-admission'
import { digest, randomSecret } from '../../src/identity/protocol'
import evaluationDefault, { createEvaluationWorker } from '../../src/infrastructure/cloudflare/evaluation-worker'
import {
  createEvaluationSocketAdmission,
  parseEvaluationConfig,
  type EvaluationBindings,
} from '../../src/infrastructure/cloudflare/evaluation-policy'
import production from '../../src/infrastructure/cloudflare/production-worker'
import { testSQLiteBinding } from '../fixtures/native-sqlite-d1'
import { buildEvaluationFixtureStatements } from '../fixtures/evaluation-fixture'

vi.mock('../../src/infrastructure/cloudflare/queue-room', () => ({ QueueInvalidationRoom: class {} }))

const evalHost = 'queue-eval-synthetic.example.workers.dev'
const evalOrigin = `https://${evalHost}`

function openMigratedDb() {
  const db = new DatabaseSync(':memory:')
  const migrations = new URL('../../migrations/', import.meta.url)
  db.exec('PRAGMA foreign_keys=ON')
  for (const file of readdirSync(migrations).filter(name => /^\d{4}_.+\.sql$/.test(name)).sort()) {
    db.exec(readFileSync(new URL(file, migrations), 'utf8'))
  }
  return db
}

async function prepareEvalHarness(overrides: Partial<EvaluationBindings> = {}, fetchVerdict?: (body: Record<string, string>) => Response) {
  const db = openMigratedDb()
  const context = { waitUntil(promise: Promise<unknown>) { void promise } } as ExecutionContext
  const accessSecret = randomSecret(32)
  const bootstrapSecret = randomSecret(32)
  const bootstrapDigest = await digest(bootstrapSecret)
  let now = Date.now()
  const bootstrapExpiresAt = String(now + 900_000)
  const turnstileSiteKey = '0x4AAAAAA_SYNTHETIC_SITE_KEY_' + 'a'.repeat(12)
  const turnstileSecret = '0x4AAAAAA_SYNTHETIC_HOSTED_SECRET_KEY_' + 'b'.repeat(16)
  const siteverifyFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    expect(String(input)).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify')
    const parsed = JSON.parse(String(init?.body)) as Record<string, string>
    if (fetchVerdict) return fetchVerdict(parsed)
    const token = parsed.response ?? ''
    const [, parsedAction] = token.split(':')
    return Response.json({
      success: true,
      hostname: evalHost,
      action: parsedAction || 'sign-in',
      challenge_ts: new Date(now).toISOString(),
    })
  })
  const worker = createEvaluationWorker({
    requireExternalAccess: false,
    fetchFn: siteverifyFetch as unknown as typeof fetch,
    clock: () => now,
  })
  const d1 = testSQLiteBinding(db)
  let queryCount = 0
  const instrumentedDb = {
    prepare(sql: string) {
      queryCount++
      return d1.prepare(sql)
    },
    batch(ops: D1PreparedStatement[]) {
      queryCount += ops.length
      return d1.batch(ops)
    },
  } as unknown as D1Database

  const env: EvaluationBindings = {
    APP_MODE: 'evaluation',
    EVALUATION_ENABLED: 'true',
    EVALUATION_SUSPENDED: 'false',
    EVALUATION_ACCESS_MODE: 'closed',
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
    DB: instrumentedDb,
    QUEUE_ROOMS: {} as EvaluationBindings['QUEUE_ROOMS'],
    ...overrides,
  }
  function send(
    path: string,
    opts: {
      method?: 'GET' | 'POST' | 'DELETE'
      body?: unknown
      origin?: string
      url?: string
      proof?: string
      gate?: string
      invite?: string
      bootstrap?: string
      cookie?: string
      key?: string
      accept?: string
      upgrade?: string
    } = {},
    customEnv: EvaluationBindings = env,
  ) {
    const method = opts.method ?? (opts.body === undefined ? 'GET' : 'POST')
    const headers = new Headers()
    if (method !== 'GET') headers.set('Origin', opts.origin ?? evalOrigin)
    if (opts.body !== undefined) headers.set('Content-Type', 'application/json')
    if (opts.proof) headers.set('X-Admission-Proof', opts.proof)
    if (opts.gate) headers.set('X-Evaluation-Access', opts.gate)
    if (opts.invite) headers.set('X-Evaluation-Invite', opts.invite)
    if (opts.bootstrap) headers.set('X-Bootstrap-Authorization', opts.bootstrap)
    if (opts.cookie) headers.set('Cookie', opts.cookie)
    if (opts.key) headers.set('Idempotency-Key', opts.key)
    if (opts.accept) headers.set('Accept', opts.accept)
    if (opts.upgrade) headers.set('Upgrade', opts.upgrade)
    return worker.fetch!(
      new Request((opts.url ?? evalOrigin) + path, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      }) as Parameters<NonNullable<typeof worker.fetch>>[0],
      customEnv,
      context,
    )
  }
  return {
    db,
    env,
    worker,
    send,
    siteverifyFetch,
    accessSecret,
    bootstrapSecret,
    bootstrapDigest,
    turnstileSiteKey,
    getNow: () => now,
    advanceTime: (ms: number) => { now += ms },
    resetQueries: () => { queryCount = 0 },
    getQueryCount: () => queryCount,
  }
}

it('keeps checked-in wrangler.evaluation.jsonc template fail-closed and rejects invalid/localhost/test secrets', async () => {
  const raw = readFileSync(new URL('../../wrangler.evaluation.jsonc', import.meta.url), 'utf8')
  const stripped = raw.replace(/^\s*\/\/.*$/gm, '')
  const parsed = JSON.parse(stripped) as { vars: Record<string, string>; name: string }
  expect(parsed.name).toBe('queue-management-evaluation')
  expect(parsed.vars.EVALUATION_ENABLED).toBe('false')
  expect(parsed.vars.EVALUATION_ACCESS_MODE).toBe('closed')
  expect(parsed.vars.TURNSTILE_SITE_KEY).toContain('PLACEHOLDER')
  expect(() => parseEvaluationConfig({ ...parsed.vars })).toThrow(/evaluation_disabled/)

  const h = await prepareEvalHarness()
  try {
    const defaultRes = await evaluationDefault.fetch!(
      new Request(evalOrigin + '/api/v2/capabilities') as Parameters<NonNullable<typeof evaluationDefault.fetch>>[0],
      { ...h.env, ...parsed.vars } as EvaluationBindings,
      { waitUntil() {} } as unknown as ExecutionContext,
    )
    expect(defaultRes.status).toBe(503)

    // Omitting external Access configuration in the default hosted entrypoint fails closed (503)
    const missingExternalRes = await evaluationDefault.fetch!(
      new Request(evalOrigin + '/api/health') as Parameters<NonNullable<typeof evaluationDefault.fetch>>[0],
      h.env,
      { waitUntil() {} } as unknown as ExecutionContext,
    )
    expect(missingExternalRes.status).toBe(503)
    expect(await missingExternalRes.json()).toEqual({ error: { code: 'evaluation_external_access_invalid' } })

    // Disabled evaluation configuration rejects /api/health BEFORE serving status
    const disabledHealthRes = await evaluationDefault.fetch!(
      new Request(evalOrigin + '/api/health') as Parameters<NonNullable<typeof evaluationDefault.fetch>>[0],
      { ...h.env, EVALUATION_ENABLED: 'false' },
      { waitUntil() {} } as unknown as ExecutionContext,
    )
    expect(disabledHealthRes.status).toBe(503)
    expect(await disabledHealthRes.json()).toEqual({ error: { code: 'evaluation_disabled' } })

    // Production Worker stays separate with identity off and cannot enter evaluation mode
    const prodCap = await production.fetch(
      new Request(evalOrigin + '/api/v2/capabilities') as Parameters<typeof production.fetch>[0],
      { APP_MODE: 'production', APP_ORIGIN: evalOrigin, DB: h.env.DB },
    )
    expect(await prodCap.json()).toEqual({ identity: false })

    // Missing or malformed evaluation settings (including dummy Turnstile site key or missing bootstrap expiry) fail closed
    const badVariants: Partial<EvaluationBindings>[] = [
      { APP_MODE: 'production' },
      { EVALUATION_ENABLED: 'false' },
      { EVALUATION_SUSPENDED: 'true' },
      { EVALUATION_ACCESS_MODE: 'open' },
      { EVALUATION_ALLOWED_HOST: 'localhost', APP_ORIGIN: 'https://localhost', WEBAUTHN_RP_ID: 'localhost' },
      { EVALUATION_ALLOWED_HOST: '127.0.0.1', APP_ORIGIN: 'https://127.0.0.1', WEBAUTHN_RP_ID: '127.0.0.1' },
      { APP_ORIGIN: 'http://' + evalHost },
      { WEBAUTHN_RP_ID: 'wrong-rp.workers.dev' },
      { EVALUATION_MAX_BUSINESSES: '2' },
      { TURNSTILE_SITE_KEY: '1x00000000000000000000AA' },
      { TURNSTILE_SITE_KEY: 'PLACEHOLDER_SITE_KEY' },
      { TURNSTILE_SECRET_KEY: '1x000000000000000000000AA' },
      { TURNSTILE_SECRET_KEY: 'too-short' },
      { EVALUATION_ACCESS_SECRET: 'short' },
      { EVALUATION_BOOTSTRAP_DIGEST: 'not-valid-digest' },
      { EVALUATION_BOOTSTRAP_EXPIRES_AT: undefined },
      { QUEUE_ROOMS: undefined },
    ]
    for (const variant of badVariants) {
      expect((await h.send('/api/v2/capabilities', {}, { ...h.env, ...variant })).status).toBe(503)
    }
    expect((await h.send('/api/v2/capabilities', { url: 'https://wrong-host.workers.dev' })).status).toBe(503)
  } finally { h.db.close() }
})

it('verifies Turnstile siteverify hostname, action, replay suppression, timeout and test-key prohibition', async () => {
  expect(isCloudflareTurnstileTestKey('1x0000000000000000000000000000000AA')).toBe(true)
  expect(isCloudflareTurnstileTestKey('2x0000000000000000000000000000000AA')).toBe(true)
  expect(isCloudflareTurnstileTestKey('3x0000000000000000000000000000000AA')).toBe(true)
  expect(isCloudflareTurnstileTestSiteKey('1x00000000000000000000AA')).toBe(true)
  expect(isCloudflareTurnstileTestSiteKey('2x00000000000000000000AB')).toBe(true)

  const prodVerifierDisallowingTestKey = createTurnstileVerifier({
    secret: '1x0000000000000000000000000000000AA',
    hostname: evalHost,
    allowTestKeys: false,
    fetchFn: vi.fn() as unknown as typeof fetch,
  })
  expect(await prodVerifierDisallowingTestKey.allows('sign-in', new Request(evalOrigin, {
    headers: { 'X-Admission-Proof': 'token-one' },
  }))).toBe(false)

  let mockResponse: () => Promise<Response> = async () => Response.json({
    success: true, hostname: evalHost, action: 'enroll', challenge_ts: new Date().toISOString(),
  })
  const fetchSpy = vi.fn(async () => mockResponse())
  const verifier = createTurnstileVerifier({
    secret: '0x4AAAAAA_SYNTHETIC_HOSTED_SECRET_KEY_' + 'c'.repeat(16),
    hostname: evalHost,
    allowTestKeys: false,
    fetchFn: fetchSpy as unknown as typeof fetch,
  })

  expect(await verifier.allows('enroll', new Request(evalOrigin))).toBe(false)
  expect(await verifier.allows('enroll', new Request(evalOrigin, { headers: { 'X-Admission-Proof': 'has space' } }))).toBe(false)
  expect(fetchSpy).not.toHaveBeenCalled()

  expect(await verifier.allows('enroll', new Request(evalOrigin, {
    headers: { 'X-Admission-Proof': 'valid-once-token', 'CF-Connecting-IP': '203.0.113.10' },
  }))).toBe(true)
  expect(fetchSpy).toHaveBeenCalledTimes(1)
  expect(await verifier.allows('enroll', new Request(evalOrigin, {
    headers: { 'X-Admission-Proof': 'valid-once-token' },
  }))).toBe(false)
  expect(fetchSpy).toHaveBeenCalledTimes(1)

  mockResponse = async () => Response.json({ success: true, hostname: 'evil.example', action: 'enroll' })
  expect(await verifier.allows('enroll', new Request(evalOrigin, { headers: { 'X-Admission-Proof': 'tok-bad-host' } }))).toBe(false)

  mockResponse = async () => Response.json({ success: true, hostname: evalHost, action: 'sign-in' })
  expect(await verifier.allows('enroll', new Request(evalOrigin, { headers: { 'X-Admission-Proof': 'tok-bad-action' } }))).toBe(false)

  mockResponse = async () => Response.json({ success: true, hostname: evalHost, action: 'enroll', challenge_ts: '2020-01-01T00:00:00Z' })
  expect(await verifier.allows('enroll', new Request(evalOrigin, { headers: { 'X-Admission-Proof': 'tok-stale' } }))).toBe(false)

  mockResponse = async () => new Response('down', { status: 502 })
  expect(await verifier.allows('enroll', new Request(evalOrigin, { headers: { 'X-Admission-Proof': 'tok-http-fail' } }))).toBe(false)

  mockResponse = async () => { throw new DOMException('timeout', 'TimeoutError') }
  expect(await verifier.allows('enroll', new Request(evalOrigin, { headers: { 'X-Admission-Proof': 'tok-timeout' } }))).toBe(false)
})

it('enforces HE-01 invitation boundary across all routes, HE-03 session expiry/revocation/rotation and HE-05 zero-DB unauthenticated rejection', async () => {
  const h = await prepareEvalHarness()
  try {
    for (const sql of buildEvaluationFixtureStatements(h.getNow())) h.db.exec(sql)

    // Uninvited requests execute ZERO D1 queries & ZERO Turnstile calls across EVERY route category
    const protectedRoutes: Array<{ path: string; method?: 'GET' | 'POST'; body?: unknown; accept?: string; upgrade?: string }> = [
      { path: '/api/v2/public/synthetic-eval-studio/booking/catalog' },
      { path: '/api/v2/public/synthetic-eval-studio/booking/slots?branchId=eval-main&serviceId=svc-eval-hair&from=0&to=100' },
      { path: '/api/v2/public/synthetic-eval-studio/booking/appointments', method: 'POST', body: {} },
      { path: '/api/v2/public/synthetic-eval-studio/walk-in' },
      { path: '/api/v2/public/synthetic-eval-studio/waiting/lane-eval-main' },
      { path: '/api/v2/public/synthetic-eval-studio/media/service/svc-eval-hair' },
      { path: '/api/v2/guest/appointments/appt-eval-1' },
      { path: '/api/v2/guest/queue/q-1' },
      { path: '/api/v2/guest-access/appointment/appt-eval-1/issue', method: 'POST', body: {} },
      { path: '/api/v2/guest-access/queue/q-1/live', upgrade: 'websocket' },
      { path: '/api/v2/workspaces' },
      { path: '/api/v2/workspaces/biz-eval-studio/reports/export?format=xlsx' },
      { path: '/api/v2/platform' },
      { path: '/api/v2/auth/signup/options', method: 'POST', body: { loginName: 'synthetic-stranger' } },
      { path: '/workspace', accept: 'text/html' },
      { path: '/platform', accept: 'text/html' },
      { path: '/profile/synthetic-eval-studio', accept: 'text/html' },
      { path: '/book/synthetic-eval-studio', accept: 'text/html' },
      { path: '/embed/synthetic-eval-studio', accept: 'text/html' },
      { path: '/appointment/appt-eval-1', accept: 'text/html' },
      { path: '/waiting/synthetic-eval-studio/lane-eval-main', accept: 'text/html' },
      { path: '/guest-access/appointment/appt-eval-1', accept: 'text/html' },
    ]
    h.resetQueries()
    for (const r of protectedRoutes) {
      const res = await h.send(r.path, { method: r.method, body: r.body, accept: r.accept, upgrade: r.upgrade, proof: 'tok-uninvited:enroll' })
      expect(res.status).toBe(403)
      expect(res.headers.get('Content-Security-Policy')).toContain('https://challenges.cloudflare.com')
      expect(res.headers.get('X-Frame-Options')).toBe('DENY')
    }
    expect(h.getQueryCount()).toBe(0)
    expect(h.siteverifyFetch).not.toHaveBeenCalled()

    // Capabilities works with 0 queries when uninvited, revealing public Turnstile site key and no private business details
    const uninvitedCaps = await h.send('/api/v2/capabilities')
    expect(uninvitedCaps.status).toBe(200)
    expect(await uninvitedCaps.json()).toMatchObject({
      identity: true,
      mode: 'evaluation',
      closed: true,
      invitationRequired: true,
      invited: false,
      role: null,
      turnstileSiteKey: h.turnstileSiteKey,
      bootstrapEnabled: true,
    })
    expect(h.getQueryCount()).toBe(0)

    // Operator opens gate -> receives random session token (NEVER raw accessSecret or deterministic hash of secret)
    const gateRes = await h.send('/api/v2/evaluation/gate', { method: 'POST', gate: h.accessSecret })
    expect(gateRes.status).toBe(200)
    const gateSetCookie = gateRes.headers.get('Set-Cookie') ?? ''
    expect(gateSetCookie).toContain('__Host-queue_eval_gate=')
    expect(gateSetCookie).toContain('HttpOnly')
    expect(gateSetCookie).toContain('Secure')
    expect(gateSetCookie).toContain('SameSite=Lax')
    const opGateCookie = gateSetCookie.split(';')[0]!
    expect(opGateCookie).not.toContain(h.accessSecret)
    expect(opGateCookie.split('=')[1]!).not.toBe(await digest(h.accessSecret))

    // Invited session passes catalog access cleanly using 1 gate check + 1 combined DB state query
    h.resetQueries()
    const catOk = await h.send('/api/v2/public/synthetic-eval-studio/booking/catalog', { cookie: opGateCookie })
    expect(catOk.status).toBe(200)

    // Maintainer issues a single-use tester invitation code
    const inviteCreate = await h.send('/api/v2/evaluation/invitations', {
      method: 'POST',
      gate: h.accessSecret,
      body: { audience: 'tester', label: 'QA Synthetic Reviewer', ttlMinutes: 60, maxUses: 1 },
    })
    expect(inviteCreate.status).toBe(201)
    const inviteBody = await inviteCreate.json() as { id: string; code: string }

    // Tester redeems code -> gets independent random session cookie; second redemption fails (maxUses=1)
    const testerGate = await h.send('/api/v2/evaluation/gate', { method: 'POST', body: { code: inviteBody.code } })
    expect(testerGate.status).toBe(200)
    const testerJson = await testerGate.json() as { sessionId: string; role: string }
    expect(testerJson.role).toBe('tester')
    const testerCookie = (testerGate.headers.get('Set-Cookie') ?? '').split(';')[0]!
    expect(testerCookie).not.toBe(opGateCookie)
    expect((await h.send('/api/v2/evaluation/gate', { method: 'POST', body: { code: inviteBody.code } })).status).toBe(403)

    // Tester session can access synthetic booking catalog & walk-ins, CANNOT call operator signup or issue invitations
    expect((await h.send('/api/v2/public/synthetic-eval-studio/booking/catalog', { cookie: testerCookie })).status).toBe(200)
    expect((await h.send('/api/v2/auth/signup/options', { cookie: testerCookie, proof: 't:enroll', body: { loginName: 'synthetic-x' } })).status).toBe(403)
    expect((await h.send('/api/v2/evaluation/invitations', { cookie: testerCookie })).status).toBe(403)

    // HE-03: Maintainer individually revokes tester session -> copied tester cookie fails immediately on server
    const revokeSess = await h.send('/api/v2/evaluation/sessions/' + testerJson.sessionId, { method: 'DELETE', gate: h.accessSecret })
    expect(revokeSess.status).toBe(200)
    expect((await h.send('/api/v2/public/synthetic-eval-studio/booking/catalog', { cookie: testerCookie })).status).toBe(403)

    // HE-03: Copied session fails when server-side clock passes 12h expiry (independent of client cookie Max-Age)
    h.advanceTime(12 * 3600_000 + 5_000)
    expect((await h.send('/api/v2/public/synthetic-eval-studio/booking/catalog', { cookie: opGateCookie })).status).toBe(403)

    // Re-open operator session, verify logout DELETE invalidates server session even if client retains copied cookie
    const gate2 = await h.send('/api/v2/evaluation/gate', { method: 'POST', gate: h.accessSecret })
    const opGate2 = (gate2.headers.get('Set-Cookie') ?? '').split(';')[0]!
    expect((await h.send('/api/v2/public/synthetic-eval-studio/booking/catalog', { cookie: opGate2 })).status).toBe(200)
    expect((await h.send('/api/v2/evaluation/gate', { method: 'DELETE', cookie: opGate2 })).status).toBe(204)
    expect((await h.send('/api/v2/public/synthetic-eval-studio/booking/catalog', { cookie: opGate2 })).status).toBe(403)

    // HE-03: Rotating EVALUATION_ACCESS_SECRET immediately invalidates existing active sessions without migration writes
    const gate3 = await h.send('/api/v2/evaluation/gate', { method: 'POST', gate: h.accessSecret })
    const opGate3 = (gate3.headers.get('Set-Cookie') ?? '').split(';')[0]!
    const rotatedEnv = { ...h.env, EVALUATION_ACCESS_SECRET: randomSecret(32) }
    expect((await h.send('/api/v2/public/synthetic-eval-studio/booking/catalog', { cookie: opGate3 }, rotatedEnv)).status).toBe(403)

    // HE-06: Emergency revoke-all invalidates all remaining active evaluation sessions & open invitations
    const inv2 = await (await h.send('/api/v2/evaluation/invitations', {
      method: 'POST', gate: h.accessSecret, body: { audience: 'customer', label: 'Active Cust', ttlMinutes: 60, maxUses: 2 },
    })).json() as { code: string }
    const gate4 = await h.send('/api/v2/evaluation/gate', { method: 'POST', body: { code: inv2.code } })
    const custCookie = (gate4.headers.get('Set-Cookie') ?? '').split(';')[0]!
    expect((await h.send('/api/v2/public/synthetic-eval-studio/booking/catalog', { cookie: custCookie })).status).toBe(200)
    const revokeAll = await h.send('/api/v2/evaluation/sessions/revoke-all', { method: 'POST', gate: h.accessSecret, body: {} })
    expect(revokeAll.status).toBe(200)
    expect((await revokeAll.json() as { revokedSessions: number }).revokedSessions).toBeGreaterThanOrEqual(2)
    expect((await h.send('/api/v2/public/synthetic-eval-studio/booking/catalog', { cookie: custCookie })).status).toBe(403)
    expect((await h.send('/api/v2/evaluation/gate', { method: 'POST', body: { code: inv2.code } })).status).toBe(403)
  } finally { h.db.close() }
})

it('enforces closed registration gate, hosted RP WebAuthn, expiring bootstrap, business limits and synthetic seed fixture', async () => {
  const h = await prepareEvalHarness()
  const browser = await chromium.launch()
  try {
    // Open operator gate
    const gateRes = await h.send('/api/v2/evaluation/gate', { method: 'POST', gate: h.accessSecret })
    expect(gateRes.status).toBe(200)
    const gateCookiePair = (gateRes.headers.get('Set-Cookie') ?? '').split(';')[0]!

    // Hostname-bound isolate socket limiter allows valid evaluation host without custom WS headers
    const sockLimit = createEvaluationSocketAdmission(evalHost, () => 10_000, 2)
    expect(await sockLimit.allows('socket', new Request(evalOrigin + '/api/v2/guest-access/queue/q1/live'))).toBe(true)
    expect(await sockLimit.allows('socket', new Request(evalOrigin + '/api/v2/guest-access/queue/q1/live'))).toBe(true)
    expect(await sockLimit.allows('socket', new Request(evalOrigin + '/api/v2/guest-access/queue/q1/live'))).toBe(false)
    expect(await sockLimit.allows('socket', new Request('https://wrong.example.workers.dev/api/v2/guest-access/queue/q1/live'))).toBe(false)

    // Register real passkey bound cleanly to evaluation HTTPS origin & RP ID
    const page = await browser.newPage()
    await page.route(evalOrigin + '/', route => route.fulfill({ contentType: 'text/html', body: '<title>Evaluation Host</title>' }))
    await page.goto(evalOrigin)
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('WebAuthn.enable')
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    })

    const chall = await h.send('/api/v2/auth/signup/options', {
      body: { loginName: 'synthetic-platform-eval1' },
      cookie: gateCookiePair,
      proof: 'p-enroll-1:enroll',
    })
    expect(chall.status).toBe(200)
    const { id, options } = await chall.json() as { id: string; options: Parameters<typeof PublicKeyCredential.parseCreationOptionsFromJSON>[0] }
    expect(options.rp.id).toBe(evalHost)
    const attestation = await page.evaluate(async opts => {
      const cred = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(opts) })
      if (!(cred instanceof PublicKeyCredential)) throw new Error('missing passkey')
      return cred.toJSON()
    }, options)
    const signup = await h.send('/api/v2/auth/signup/verify', {
      body: { id, response: attestation },
      cookie: gateCookiePair,
      proof: 'p-enroll-2:enroll',
    })
    expect(signup.status).toBe(201)
    const sessionCookie = (signup.headers.get('Set-Cookie') ?? '').split(';')[0]!
    expect(sessionCookie).toContain('__Host-queue_evaluation_session=')
    const allCookies = `${gateCookiePair}; ${sessionCookie}`

    // Hosted bootstrap fails on disabled digest, wrong secret, missing expiry, or expired secret; succeeds once, then refuses duplicate
    expect((await h.send('/api/v2/evaluation/bootstrap', { method: 'POST', cookie: allCookies, bootstrap: h.bootstrapSecret }, {
      ...h.env, EVALUATION_BOOTSTRAP_DIGEST: undefined, EVALUATION_BOOTSTRAP_EXPIRES_AT: undefined,
    })).status).toBe(404)
    expect((await h.send('/api/v2/evaluation/bootstrap', { method: 'POST', cookie: allCookies, bootstrap: 'wrong-secret-0000000000000000000' })).status).toBe(403)
    expect((await h.send('/api/v2/evaluation/bootstrap', { method: 'POST', cookie: allCookies, bootstrap: h.bootstrapSecret }, {
      ...h.env, EVALUATION_BOOTSTRAP_EXPIRES_AT: '1000',
    })).status).toBe(403)

    const bootOk = await h.send('/api/v2/evaluation/bootstrap', { method: 'POST', cookie: allCookies, bootstrap: h.bootstrapSecret })
    expect(bootOk.status).toBe(201)
    expect(await bootOk.json()).toMatchObject({ bootstrap: 'completed', role: 'operator', reverifyPasskey: true })
    expect((await h.send('/api/v2/evaluation/bootstrap', { method: 'POST', cookie: allCookies, bootstrap: h.bootstrapSecret })).status).toBe(409)

    // Pre-bootstrap session cannot invoke platform authority before passkey re-authentication
    expect((await h.send('/api/v2/platform', { cookie: allCookies })).status).toBe(404)

    // Re-authenticate via passkey bound to evalHost to obtain post-bootstrap operator authority
    const signInOpts = await h.send('/api/v2/auth/signin/options', { body: {}, cookie: gateCookiePair, proof: 'p-signin-1:sign-in' })
    expect(signInOpts.status).toBe(200)
    const { id: signId, options: authOpts } = await signInOpts.json() as {
      id: string; options: Parameters<typeof PublicKeyCredential.parseRequestOptionsFromJSON>[0]
    }
    expect(authOpts.rpId).toBe(evalHost)
    const assertion = await page.evaluate(async opts => {
      const cred = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(opts) })
      if (!(cred instanceof PublicKeyCredential)) throw new Error('missing assertion')
      return cred.toJSON()
    }, authOpts)
    const signInVerify = await h.send('/api/v2/auth/signin/verify', {
      body: { id: signId, response: assertion },
      cookie: gateCookiePair,
      proof: 'p-signin-2:sign-in',
    })
    expect(signInVerify.status).toBe(200)
    const operatorSession = (signInVerify.headers.get('Set-Cookie') ?? '').split(';')[0]!
    const opCookies = `${gateCookiePair}; ${operatorSession}`

    // Platform operator session reads platform state AND issues tester invitations without sharing permanent accessSecret
    expect((await h.send('/api/v2/platform', { cookie: opCookies })).status).toBe(200)
    expect((await h.send('/api/v2/evaluation/invitations', {
      method: 'POST', cookie: opCookies, body: { audience: 'tester', label: 'Operator-Issued Tester', ttlMinutes: 30, maxUses: 1 },
    })).status).toBe(201)

    const pilotRes = await h.send('/api/v2/platform', {
      cookie: opCookies,
      body: { action: 'pilot', open: 1, maximum: 1, reason: 'Open closed eval slot' },
    })
    expect(pilotRes.status).toBe(200)
    expect((await h.send('/api/v2/workspaces', {
      cookie: opCookies,
      proof: 'p-onboard-bad:onboard',
      key: crypto.randomUUID(),
      body: { name: 'Disallowed Real', category: 'Services', slug: 'real-business' },
    })).status).toBe(403)
    const bizRes = await h.send('/api/v2/workspaces', {
      cookie: opCookies,
      proof: 'p-onboard-ok:onboard',
      key: crypto.randomUUID(),
      body: { name: 'Synthetic Closed Studio', category: 'Services', slug: 'synthetic-closed-1' },
    })
    expect(bizRes.status).toBe(201)
    const onboardCookie = (bizRes.headers.get('Set-Cookie') ?? '').split(';')[0]!
    const afterOnboardCookies = onboardCookie ? `${gateCookiePair}; ${onboardCookie}` : opCookies
    expect((await h.send('/api/v2/workspaces', {
      cookie: afterOnboardCookies,
      proof: 'p-onboard-2:onboard',
      key: crypto.randomUUID(),
      body: { name: 'Second Studio', category: 'Services', slug: 'synthetic-closed-2' },
    })).status).toBe(409)

    await expect(h.worker.scheduled!({} as ScheduledController, h.env, { waitUntil() {} } as unknown as ExecutionContext))
      .rejects.toThrow(/evaluation_scheduler_disabled/)
    await expect(h.worker.scheduled!(
      {} as ScheduledController,
      { ...h.env, EVALUATION_SCHEDULER_ENABLED: 'true' },
      { waitUntil() {} } as unknown as ExecutionContext,
    )).resolves.toBeUndefined()

    const seedDb = openMigratedDb()
    try {
      for (const sql of buildEvaluationFixtureStatements()) seedDb.exec(sql)
      expect(seedDb.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(seedDb.prepare("SELECT slug FROM businesses WHERE id='biz-eval-studio'").get()).toEqual({ slug: 'synthetic-eval-studio' })
    } finally { seedDb.close() }
  } finally {
    await browser.close()
    h.db.close()
  }
})

it('enforces Worker-first marketing/static/unknown route policy in evaluation-worker and wrangler.evaluation.jsonc', async () => {
  const raw = readFileSync(new URL('../../wrangler.evaluation.jsonc', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '')
  const cfg = JSON.parse(raw) as { assets?: { run_worker_first?: unknown; not_found_handling?: unknown } }
  expect(cfg.assets?.run_worker_first).toBe(true)
  expect(cfg.assets?.not_found_handling).toBe('none')

  const assets: Fetcher = {
    async fetch(input) {
      const path = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url).pathname
      if (path === '/index.html') {
        return new Response('<!doctype html><div id="root"></div>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
      }
      if (path === '/favicon.svg') {
        return new Response('<svg/>', { status: 200, headers: { 'Content-Type': 'image/svg+xml' } })
      }
      if (path === '/assets/app-123.js') {
        return new Response('console.log(1)', {
          status: 200,
          headers: { 'Content-Type': 'application/javascript', 'Cache-Control': 'public, max-age=31536000, immutable' },
        })
      }
      if (path === '/queue.webmanifest' || path === '/queue-sw.js' || path === '/queue-icon-192.png') {
        return new Response('{}', { status: 200, headers: { 'Cache-Control': 'no-cache' } })
      }
      return new Response('Not Found', { status: 404 })
    },
  } as Fetcher

  const h = await prepareEvalHarness({ ASSETS: assets })
  try {
    // Generic marketing routes + trailing-slash variants + /eval-access serve HTML with evaluation CSP + noindex
    for (const path of ['/', '/product', '/product/', '/solutions', '/solutions/', '/about', '/about/', '/security', '/security/', '/get-started', '/get-started/', '/eval-access', '/eval-access/']) {
      const res = await h.send(path, { accept: 'text/html' })
      expect(res.status, path).toBe(200)
      expect(res.headers.get('X-Robots-Tag')).toBe('noindex, nofollow')
      expect(res.headers.get('Content-Security-Policy')).toContain('https://challenges.cloudflare.com')
      expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    }

    // Safe static assets preserve immutable/no-cache headers and add nosniff + noindex
    const jsRes = await h.send('/assets/app-123.js')
    expect(jsRes.status).toBe(200)
    expect(jsRes.headers.get('Cache-Control')).toContain('immutable')
    expect(jsRes.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(jsRes.headers.get('X-Robots-Tag')).toBe('noindex, nofollow')

    for (const staticPath of ['/favicon.svg', '/queue.webmanifest', '/queue-sw.js', '/queue-icon-192.png']) {
      const res = await h.send(staticPath)
      expect(res.status, staticPath).toBe(200)
      expect(res.headers.get('X-Robots-Tag')).toBe('noindex, nofollow')
    }
    expect((await h.send('/assets/missing.js')).status).toBe(404)

    // Unknown and protected SPA routes NEVER fall back to index.html without a valid gate cookie
    for (const gatedPath of ['/unknown-route', '/unknown-route/', '/workspace/', '/platform/', '/auth/signin']) {
      const htmlRes = await h.send(gatedPath, { accept: 'text/html' })
      expect(htmlRes.status, gatedPath).toBe(403)
      expect(await htmlRes.text()).toContain('Invitation required')
      const apiRes = await h.send(gatedPath)
      expect(apiRes.status).toBe(403)
    }

    // Invited gate unlocks SPA HTML for unknown & protected routes with evaluationSecurityHeaders
    const gateRes = await h.send('/api/v2/evaluation/gate', { method: 'POST', gate: h.accessSecret })
    const gateCookie = (gateRes.headers.get('Set-Cookie') ?? '').split(';')[0]!
    for (const spaPath of ['/workspace', '/workspace/', '/platform', '/unknown-route']) {
      const okHtml = await h.send(spaPath, { cookie: gateCookie, accept: 'text/html' })
      expect(okHtml.status, spaPath).toBe(200)
      expect(okHtml.headers.get('X-Robots-Tag')).toBe('noindex, nofollow')
    }
  } finally {
    h.db.close()
  }
})

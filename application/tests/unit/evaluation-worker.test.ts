import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { chromium } from '@playwright/test'
import { expect, it, vi } from 'vitest'
import { createTurnstileVerifier, isCloudflareTurnstileTestKey } from '../../src/api/hosted-admission'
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
      challenge_ts: new Date().toISOString(),
    })
  })
  const worker = createEvaluationWorker({ fetchFn: siteverifyFetch as unknown as typeof fetch })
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
    TURNSTILE_SECRET_KEY: turnstileSecret,
    EVALUATION_ACCESS_SECRET: accessSecret,
    EVALUATION_BOOTSTRAP_DIGEST: bootstrapDigest,
    DB: testSQLiteBinding(db),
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
      bootstrap?: string
      cookie?: string
      key?: string
    } = {},
    customEnv: EvaluationBindings = env,
  ) {
    const method = opts.method ?? (opts.body === undefined ? 'GET' : 'POST')
    const headers = new Headers()
    if (method !== 'GET') headers.set('Origin', opts.origin ?? evalOrigin)
    if (opts.body !== undefined) headers.set('Content-Type', 'application/json')
    if (opts.proof) headers.set('X-Admission-Proof', opts.proof)
    if (opts.gate) headers.set('X-Evaluation-Access', opts.gate)
    if (opts.bootstrap) headers.set('X-Bootstrap-Authorization', opts.bootstrap)
    if (opts.cookie) headers.set('Cookie', opts.cookie)
    if (opts.key) headers.set('Idempotency-Key', opts.key)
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
  return { db, env, worker, send, siteverifyFetch, accessSecret, bootstrapSecret, bootstrapDigest }
}

it('keeps checked-in wrangler.evaluation.jsonc template fail-closed and rejects invalid/localhost/test secrets', async () => {
  const raw = readFileSync(new URL('../../wrangler.evaluation.jsonc', import.meta.url), 'utf8')
  const stripped = raw.replace(/^\s*\/\/.*$/gm, '')
  const parsed = JSON.parse(stripped) as { vars: Record<string, string>; name: string }
  expect(parsed.name).toBe('queue-management-evaluation')
  expect(parsed.vars.EVALUATION_ENABLED).toBe('false')
  expect(parsed.vars.EVALUATION_ACCESS_MODE).toBe('closed')
  expect(() => parseEvaluationConfig({ ...parsed.vars })).toThrow(/evaluation_disabled/)

  const h = await prepareEvalHarness()
  try {
    // Checked-in template env fails closed on default worker entry
    const defaultRes = await evaluationDefault.fetch!(
      new Request(evalOrigin + '/api/v2/capabilities') as Parameters<NonNullable<typeof evaluationDefault.fetch>>[0],
      { ...h.env, ...parsed.vars } as EvaluationBindings,
      { waitUntil() {} } as unknown as ExecutionContext,
    )
    expect(defaultRes.status).toBe(503)

    // Production Worker stays separate with identity off and cannot enter evaluation mode
    const prodCap = await production.fetch(
      new Request(evalOrigin + '/api/v2/capabilities') as Parameters<typeof production.fetch>[0],
      { APP_MODE: 'production', APP_ORIGIN: evalOrigin, DB: h.env.DB },
    )
    expect(await prodCap.json()).toEqual({ identity: false })

    // Missing or malformed evaluation settings fail closed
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
      { TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA' },
      { TURNSTILE_SECRET_KEY: 'too-short' },
      { EVALUATION_ACCESS_SECRET: 'short' },
      { EVALUATION_BOOTSTRAP_DIGEST: 'not-valid-digest' },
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

  // Malformed or missing tokens fail before network call
  expect(await verifier.allows('enroll', new Request(evalOrigin))).toBe(false)
  expect(await verifier.allows('enroll', new Request(evalOrigin, { headers: { 'X-Admission-Proof': 'has space' } }))).toBe(false)
  expect(fetchSpy).not.toHaveBeenCalled()

  // Valid token passes once, then replay is rejected cleanly
  expect(await verifier.allows('enroll', new Request(evalOrigin, {
    headers: { 'X-Admission-Proof': 'valid-once-token', 'CF-Connecting-IP': '203.0.113.10' },
  }))).toBe(true)
  expect(fetchSpy).toHaveBeenCalledTimes(1)
  expect(await verifier.allows('enroll', new Request(evalOrigin, {
    headers: { 'X-Admission-Proof': 'valid-once-token' },
  }))).toBe(false)
  expect(fetchSpy).toHaveBeenCalledTimes(1)

  // Wrong hostname, wrong action, stale challenge_ts, failed HTTP and timeout fail closed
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

it('enforces closed registration gate, hosted RP WebAuthn, one-time platform bootstrap, business limits and synthetic seed fixture', async () => {
  const h = await prepareEvalHarness()
  const browser = await chromium.launch()
  try {
    // Closed access gate blocks unauthenticated internet signup and onboarding BEFORE Turnstile
    expect((await h.send('/api/v2/auth/signup/options', { body: { loginName: 'synthetic-stranger' }, proof: 't1:enroll' })).status).toBe(403)
    expect((await h.send('/api/v2/workspaces', { body: { name: 'Bad', slug: 'synthetic-bad' }, proof: 't2:onboard' })).status).toBe(403)
    expect(h.siteverifyFetch).not.toHaveBeenCalled()

    // Gate cookie issues SHA-256 digest cookie (never storing raw secret)
    const gateRes = await h.send('/api/v2/evaluation/gate', { method: 'POST', gate: h.accessSecret })
    expect(gateRes.status).toBe(200)
    const gateCookieHeader = gateRes.headers.get('Set-Cookie') ?? ''
    expect(gateCookieHeader).toContain('__Host-queue_eval_gate=')
    expect(gateCookieHeader).toContain('HttpOnly')
    expect(gateCookieHeader).toContain('Secure')
    expect(gateCookieHeader).not.toContain(h.accessSecret)
    const gateCookiePair = gateCookieHeader.split(';')[0]!

    // Hostname-bound socket rate limiter allows valid evaluation host without custom WS headers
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

    // Hosted bootstrap fails on missing secret, wrong secret, or expired secret; succeeds once cleanly, then refuses duplicate
    expect((await h.send('/api/v2/evaluation/bootstrap', { method: 'POST', cookie: allCookies, bootstrap: h.bootstrapSecret }, {
      ...h.env, EVALUATION_BOOTSTRAP_DIGEST: undefined,
    })).status).toBe(404)
    expect((await h.send('/api/v2/evaluation/bootstrap', { method: 'POST', cookie: allCookies, bootstrap: 'wrong-secret-0000000000000000000' })).status).toBe(403)
    expect((await h.send('/api/v2/evaluation/bootstrap', { method: 'POST', cookie: allCookies, bootstrap: h.bootstrapSecret }, {
      ...h.env, EVALUATION_BOOTSTRAP_EXPIRES_AT: '1000',
    })).status).toBe(403)

    const bootOk = await h.send('/api/v2/evaluation/bootstrap', { method: 'POST', cookie: allCookies, bootstrap: h.bootstrapSecret })
    expect(bootOk.status).toBe(201)
    expect(await bootOk.json()).toMatchObject({ bootstrap: 'completed', role: 'operator', reverifyPasskey: true })
    // Second bootstrap returns 409 conflict
    expect((await h.send('/api/v2/evaluation/bootstrap', { method: 'POST', cookie: allCookies, bootstrap: h.bootstrapSecret })).status).toBe(409)

    // Pre-bootstrap session cannot invoke platform authority before passkey re-authentication (granted_at > auth_at)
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

    // Platform reads pilot policy cleanly after passkey re-verification
    expect((await h.send('/api/v2/platform', { cookie: opCookies })).status).toBe(200)
    // Open pilot briefly via platform operator so 1 synthetic business can be created; second fails limit and non-synthetic slug fails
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
    // Exceeding max_active=1 rejects 2nd onboarding
    expect((await h.send('/api/v2/workspaces', {
      cookie: afterOnboardCookies,
      proof: 'p-onboard-2:onboard',
      key: crypto.randomUUID(),
      body: { name: 'Second Studio', category: 'Services', slug: 'synthetic-closed-2' },
    })).status).toBe(409)

    // Scheduled handler fails closed when disabled and reports 0 idle writes when enabled with nothing due
    await expect(h.worker.scheduled!({} as ScheduledController, h.env, { waitUntil() {} } as unknown as ExecutionContext))
      .rejects.toThrow(/evaluation_scheduler_disabled/)
    await expect(h.worker.scheduled!(
      {} as ScheduledController,
      { ...h.env, EVALUATION_SCHEDULER_ENABLED: 'true' },
      { waitUntil() {} } as unknown as ExecutionContext,
    )).resolves.toBeUndefined()

    // Seeding the full deterministic fixture into a fresh migrated DB passes PRAGMA foreign_key_check cleanly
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

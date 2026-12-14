import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { chromium } from '@playwright/test'
import { expect, it, vi } from 'vitest'
import candidate from '../../src/infrastructure/cloudflare/candidate-worker'
import { testSQLiteBinding } from '../fixtures/native-sqlite-d1'
import { digest, randomSecret } from '../../src/identity/protocol'

vi.mock('../../src/infrastructure/cloudflare/queue-room', () => ({ QueueInvalidationRoom: class {} }))

const origin = 'https://localhost:8795'
type Env = Parameters<typeof candidate.fetch>[1]
type CandidateRequest = Parameters<typeof candidate.fetch>[0]

function prepare() {
  const db = new DatabaseSync(':memory:')
  const migrations = new URL('../../migrations/', import.meta.url)
  db.exec('PRAGMA foreign_keys=ON')
  for (const file of readdirSync(migrations).filter(name => /^\d{4}_.+\.sql$/.test(name)).sort()) {
    db.exec(readFileSync(new URL(file, migrations), 'utf8'))
  }
  const context = { waitUntil(promise: Promise<unknown>) { void promise } } as ExecutionContext
  let verdict = true
  const verify = vi.fn(async (input: string, init: RequestInit) => {
    expect(input).toBe('https://admission.internal/verify')
    const { hostname, action } = JSON.parse(String(init.body))
    return Response.json({ hostname, action, success: verdict })
  })
  const env: Env = {
    DB: testSQLiteBinding(db), APP_MODE: 'candidate', APP_ORIGIN: origin, WEBAUTHN_RP_ID: 'localhost',
    CANDIDATE_AUTHORITY: 'isolated-local-review', QUEUE_ROOMS: {} as Env['QUEUE_ROOMS'],
    ADMISSION: { fetch: verify } as unknown as Fetcher,
  }
  function send(path: string, input: { body?: unknown; origin?: string; proof?: boolean; cookie?: string; url?: string; key?: string; bookingKey?: string } = {}, bindings = env) {
    const headers = new Headers({ Origin: input.origin ?? origin, 'Content-Type': 'application/json' })
    if (input.proof) headers.set('X-Admission-Proof', 'generated-local-provider-proof')
    if (input.cookie) headers.set('Cookie', input.cookie)
    if (input.key) headers.set('Idempotency-Key', input.key)
    if (input.bookingKey) headers.set('X-Booking-Key', input.bookingKey)
    return candidate.fetch(new Request((input.url ?? origin) + '/api/v2' + path, {
      method: input.body === undefined ? 'GET' : 'POST', headers, body: JSON.stringify(input.body),
    }) as CandidateRequest, bindings, context)
  }
  return { db, env, send, verify, deny: () => { verdict = false } }
}

it('fails closed for missing authority, provider, queue binding, HTTPS, RP ID, or wrong request origin', async () => {
  const f = prepare()
  try {
    for (const changes of [{ CANDIDATE_AUTHORITY: undefined }, { ADMISSION: undefined }, { QUEUE_ROOMS: undefined },
      { APP_ORIGIN: 'http://localhost:8795' }, { APP_ORIGIN: 'https://example.invalid' }, { WEBAUTHN_RP_ID: 'example.invalid' }]) {
      expect((await f.send('/capabilities', {}, { ...f.env, ...changes })).status).toBe(503)
    }
    expect((await f.send('/capabilities', { url: 'https://example.invalid' })).status).toBe(503)
    expect((await f.send('/auth/signup/options', { body: {}, origin: 'https://example.invalid', proof: true })).status).toBe(403)
    expect((await f.send('/auth/signup/options', { body: {} })).status).toBe(429)
    expect(f.verify).not.toHaveBeenCalled()
    f.deny()
    expect((await f.send('/auth/signup/options', { body: {}, proof: true })).status).toBe(429)
    expect(f.verify).toHaveBeenCalledTimes(1)
    f.db.exec("INSERT INTO restore_quarantine VALUES(1,'review',printf('%064d',0),0)")
    const quarantined = await f.send('/capabilities')
    expect(quarantined.status).toBe(503)
    expect(await quarantined.json()).toEqual({ error: { code: 'restore_quarantined' } })
  } finally { f.db.close() }
})

it('runs real browser WebAuthn over an isolated HTTPS origin and routes tenant, finance and platform authority', async () => {
  const f = prepare()
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.route(origin + '/', route => route.fulfill({ contentType: 'text/html', body: '<title>Candidate review</title>' }))
    await page.goto(origin)
    const session = await page.context().newCDPSession(page)
    await session.send('WebAuthn.enable')
    await session.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal',
      hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } })

    const challenge = await f.send('/auth/signup/options', { body: { loginName: 'candidate-owner' }, proof: true })
    expect(challenge.status).toBe(200)
    const { id, options } = await challenge.json() as { id: string; options: Parameters<typeof PublicKeyCredential.parseCreationOptionsFromJSON>[0] }
    const credential = await page.evaluate(async input => {
      const result = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(input) })
      if (!(result instanceof PublicKeyCredential)) throw new Error('Virtual registration did not complete')
      return result.toJSON()
    }, options)
    const payload = { body: { id, response: credential }, proof: true }
    const signup = await f.send('/auth/signup/verify', payload)
    expect(signup.status).toBe(201)
    const header = signup.headers.get('Set-Cookie') ?? ''
    expect(/^__Host-queue_candidate_session=/.test(header)).toBe(true)
    for (const attribute of ['Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/']) expect(header.includes(attribute)).toBe(true)
    expect(signup.headers.has('X-Local-D1-Usage')).toBe(false)
    let cookie = header.split(';')[0]!
    expect((await f.send('/auth/signup/verify', payload)).status).toBe(400)
    expect((await f.send('/account', { cookie })).status).toBe(200)
    expect((await f.send('/workspaces', { cookie })).status).toBe(200)
    const onboarding = await f.send('/workspaces', { cookie, proof: true, key: crypto.randomUUID(), body: {
      name: 'Candidate workspace', slug: 'candidate-workspace', category: 'Synthetic service', timezone: 'Asia/Kolkata',
      region: 'IN', description: '', address: '', website: '', social: '', map: '', email: '', phone: '',
      colour: '#185c40', layout: 'feature', publishContact: false,
    } })
    expect(onboarding.status).toBe(201)
    const { businessId } = await onboarding.json() as { businessId: string }
    const rotated = onboarding.headers.get('Set-Cookie')?.split(';')[0]
    expect(Boolean(rotated && rotated !== cookie)).toBe(true)
    expect((await f.send('/account', { cookie })).status).toBe(401)
    cookie = rotated!
    expect((await f.send(`/workspaces/${businessId}/finance/settings`, { cookie })).status).toBe(200)
    expect((await f.send('/workspaces/another/finance/settings', { cookie })).status).toBe(404)
    expect((await f.send('/platform', { cookie })).status).toBe(404)
    expect((await f.send('/public/missing/booking/catalog')).status).toBe(404)
    expect((await f.send('/demo/session', { cookie })).status).toBe(404)
    expect((await f.send('/account', { cookie: cookie.replace('__Host-queue_candidate_session', 'queue_local_session') })).status).toBe(401)
    f.db.exec("INSERT INTO businesses VALUES('legacy','legacy','active'); INSERT INTO platform_demo_allowlist VALUES('legacy')")
    expect((await f.send('/account', { cookie })).status).toBe(503)
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  } finally { await browser.close(); f.db.close() }
}, 25_000)

it('exchanges once, enforces visit scope, allows reopening and replaces or revokes guest device authority', async () => {
  const f = prepare()
  try {
    const oldKey = randomSecret(), otherKey = randomSecret()
    const soon = Date.now()+86_400_000
    f.db.exec(`INSERT INTO businesses VALUES('guest-tenant','guest-tenant','active');
      INSERT INTO business_profiles VALUES('guest-tenant','{"name":"Synthetic guest business","timezone":"UTC"}',1,1,0);
      INSERT INTO branches(business_id,id,display_name) VALUES('guest-tenant','main','Main');
      INSERT OR IGNORE INTO operation_branches(business_id,id,time_zone) VALUES('guest-tenant','main','UTC');
      INSERT INTO operation_staff(business_id,id,name,designation,bio,skills,specialisations,active)
        VALUES('guest-tenant','provider','Synthetic provider','','','[]','[]',1);
      INSERT INTO operation_services(business_id,id,name,description,mode,duration_minutes,before_minutes,after_minutes,
        price_minor,currency,notice_minutes,advance_minutes,instructions,questions,active)
        VALUES('guest-tenant','service','Synthetic service','','appointment',30,0,0,0,'INR',0,2880,'','[]',1);
      INSERT INTO operation_staff_branches VALUES('guest-tenant','provider','main');
      INSERT INTO operation_service_staff VALUES('guest-tenant','service','provider');
      INSERT INTO operation_service_branches VALUES('guest-tenant','service','main');`)
    const insert = f.db.prepare(`INSERT INTO appointments VALUES('guest-tenant',?,'main','service','provider',?,?,?,?,'2026-12-14',
      'confirmed','Synthetic visitor','','','{}',?,0,1)`)
    insert.run('first',soon,soon+1800000,soon,soon+1800000,await digest(oldKey))
    insert.run('second',soon+3600000,soon+5400000,soon+3600000,soon+5400000,await digest(otherKey))
    const make = '/guest-access/appointment/'
    const issue = async (id: string, bookingKey: string) => {
      const response = await f.send(make+id+'/issue',{body:{},proof:true,bookingKey})
      expect(response.status).toBe(201)
      return (await response.json() as {exchange:string}).exchange
    }
    const exchange = await issue('first',oldKey)
    expect((await f.send(make+'second/exchange',{body:{exchange},proof:true})).status).toBe(404)
    expect((await f.send(make+'first/exchange',{origin:'https://outside.invalid',body:{exchange},proof:true})).status).toBe(403)
    const contenders = await Promise.all(Array.from({length:2},()=>f.send(make+'first/exchange',{body:{exchange},proof:true})))
    expect(contenders.map(response=>response.status).sort()).toEqual([204,404])
    const header = contenders.find(response=>response.ok)?.headers.get('Set-Cookie') ?? ''
    expect(['Secure','HttpOnly','SameSite=Strict','Path=/'].every(attribute=>header.includes(attribute))).toBe(true)
    const cookie = header.split(';')[0]
    expect((await f.send(make+'first',{cookie})).status).toBe(200)
    expect((await f.send(make+'first',{cookie})).status).toBe(200)
    expect((await f.send(make+'second',{cookie})).status).toBe(404)
    expect((await f.send('/workspaces',{cookie})).status).toBe(401)
    const next = await issue('second',otherKey)
    const nextResponse = await f.send(make+'second/exchange',{body:{exchange:next},proof:true})
    expect(nextResponse.status).toBe(204)
    const both = cookie+'; '+nextResponse.headers.get('Set-Cookie')?.split(';')[0]
    expect((await f.send(make+'second',{cookie:both})).status).toBe(200)
    expect((await f.send(make+'first',{cookie:both})).status).toBe(200)
    const replacement = await issue('first',oldKey)
    expect((await f.send(make+'first',{cookie})).status).toBe(200)
    f.db.exec("UPDATE candidate_guest_pending_exchanges SET exchange_expires=0 WHERE visit_id='first'")
    expect((await f.send(make+'first/exchange',{body:{exchange:replacement},proof:true})).status).toBe(404)
    expect((await f.send(make+'first',{cookie})).status).toBe(200)
    const handoff = await issue('first',oldKey)
    const handoffResp = await f.send(make+'first/exchange',{body:{exchange:handoff},proof:true})
    expect(handoffResp.status).toBe(204)
    const newCookie = handoffResp.headers.get('Set-Cookie')?.split(';')[0] ?? ''
    expect((await f.send(make+'first',{cookie:newCookie})).status).toBe(200)
    expect((await f.send(make+'first',{cookie})).status).toBe(404)
    expect((await f.send(make+'second/revoke',{cookie:both,body:{}})).status).toBe(204)
    expect((await f.send(make+'second',{cookie:both})).status).toBe(404)
    expect((await f.send(make+'second/exchange',{body:{exchange:next},proof:true})).status).toBe(404)
  } finally { f.db.close() }
})

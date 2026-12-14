import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { approvedChallenge } from '../../src/api/hosted-admission'
import { LocalAdmission } from '../../src/api/public-admission'
import production from '../../src/infrastructure/cloudflare/production-worker'
import { attachment, queueSocketExpiry } from '../../src/infrastructure/cloudflare/queue-subscriptions'

vi.mock('../../src/infrastructure/cloudflare/queue-room',()=>({QueueInvalidationRoom:class {}}))

describe('Phase 12 defensive boundaries', () => {
  it('compiles a production Worker that denies local-mode bindings before reaching D1', async () => {
    const db = new Proxy({}, { get() { throw new Error('D1 must not be consulted') } }) as unknown as D1Database
    const request = new Request('http://localhost:8791/api/v2/capabilities') as Parameters<typeof production.fetch>[0]
    expect((await production.fetch(request, { APP_MODE: 'local', APP_ORIGIN: 'http://localhost:8791', DB: db })).status).toBe(503)
    expect((await production.fetch(request, { APP_ORIGIN: 'https://example.invalid', DB: db })).status).toBe(503)
    expect((await production.fetch(request, { APP_MODE: 'production', APP_ORIGIN: 'http://localhost:8791', DB: db })).status).toBe(503)
    const result = await production.fetch(request, { APP_MODE: 'production', DB: db })
    expect(await result.json()).toEqual({ identity: false })
    expect(result.headers.get('Cache-Control')).toBe('private, no-store')
    const finance = new Request('http://localhost:8791/api/v2/workspaces/demo/finance/subscription',
      { method: 'POST' }) as Parameters<typeof production.fetch>[0]
    const denied = await production.fetch(finance, { APP_MODE: 'production', DB: db })
    expect(denied.status).toBe(404)
    const guestSocket = new Request('https://approved.example.invalid/api/v2/guest-access/queue/abc/live',
      { headers: { Upgrade: 'websocket' } }) as Parameters<typeof production.fetch>[0]
    expect((await production.fetch(guestSocket, { APP_MODE: 'production', DB: db })).status).toBe(404)
    const scheduler = new Request('https://approved.example.invalid/api/v2/local-scheduler',
      { method: 'POST' }) as Parameters<typeof production.fetch>[0]
    expect((await production.fetch(scheduler, { APP_MODE: 'production', DB: db })).status).toBe(404)
  })

  it('enforces loopback and bounded per-action connections before socket creation', async () => {
    let now = 30_000
    const admission = new LocalAdmission(() => now)
    const local = new Request('http://localhost:8793/api/v2/capabilities')
    expect(await admission.allows('socket',new Request('https://example.invalid/api/v2/capabilities'))).toBe(false)
    for (let count = 0; count < 35; count++) expect(await admission.allows('socket', local)).toBe(true)
    expect(await admission.allows('socket', local)).toBe(false)
    expect(await admission.allows('track', local)).toBe(true)
    now += 60_000
    expect(await admission.allows('socket', local)).toBe(true)
  })

  it('matches hostname and action and fails closed for rejected, reused or unavailable assessment', async () => {
    const expected = { hostname: 'approved.example.invalid', action: 'reserve' }
    const assess = vi.fn<(token: string) => Promise<unknown>>()
      .mockResolvedValueOnce({ success: true, ...expected })
      .mockResolvedValueOnce({ success: false })
      .mockResolvedValueOnce({ success: true, ...expected, hostname: 'other.example.invalid' })
      .mockResolvedValueOnce({ success: true, ...expected, action: 'recover' })
      .mockRejectedValueOnce(new Error('Mock verifier offline'))
    for (const decision of [true, false, false, false, false]) {
      expect(await approvedChallenge('synthetic-token', expected, assess)).toBe(decision)
    }
    expect(await approvedChallenge('X'.repeat(2049), expected, assess)).toBe(false)
    expect(assess).toHaveBeenCalledTimes(5)
  })

  it('rejects legacy, malformed or cross-format hibernation attachments', () => {
    const expires = queueSocketExpiry(65_000)
    expect(expires).toBe(360_000)
    expect(attachment({ expires })).toBeUndefined()
    expect(attachment({ expires, businessId: 'a', laneId: 'b', kind: 'guest' })).toBeUndefined()
    expect(attachment({ expires, businessId: 'a', laneId: 'b', kind: 'public', rawToken: 'strip-before-use' }))
      .toEqual({ expires, businessId: 'a', laneId: 'b', kind: 'public' })
  })

  it('keeps workspace and private routes unframeable while isolating embed CSP to /embed/*', () => {
    const headers = readFileSync(new URL('../../public/_headers', import.meta.url), 'utf8')
    const rootBlock = headers.split('\n/embed/*')[0]!
    const embedBlock = headers.split('\n/embed/*')[1]!
    expect(rootBlock).toContain('X-Frame-Options: DENY')
    expect(rootBlock).toContain("frame-ancestors 'none'")
    expect(embedBlock).toContain('! X-Frame-Options')
    expect(embedBlock).toContain('frame-ancestors https: http://localhost:* http://127.0.0.1:*')
  })
})

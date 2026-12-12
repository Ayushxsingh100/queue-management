import { describe, expect, it } from 'vitest'
import { identifierKey, parseConfig, parseRename, trustedWriteOrigin } from '../../src/api/security'
import { createApp } from '../../src/api/app'
import { classifyHint } from '../../src/contracts/realtime'
import { privateCacheKey, VerifiedScope, type ScopeRequest } from '../../src/domain/scope'
import type { Diagnostic } from '../../src/observability/events'

const initial: ScopeRequest = { businessId: 'alpha', branchId: 'same', actorId: 'reader', permission: 'branch:read' }

describe('scope and command boundaries', () => {
  it('authenticates current grants and constructs an immutable tenant-scoped key', async () => {
    const scope = await VerifiedScope.verify({ grants: async () => true }, initial)
    const other = await VerifiedScope.verify({ grants: async () => true }, { ...initial, businessId: 'beta' })
    expect(scope).toBeDefined()
    expect(other).toBeDefined()
    if (!scope || !other) throw new Error('Scope missing')
    expect(Object.isFrozen(scope)).toBe(true)
    expect(privateCacheKey(scope, 1, 'branch')).not.toBe(privateCacheKey(other, 1, 'branch'))
    expect(privateCacheKey(scope, 1, 'branch')).not.toBe(privateCacheKey(scope, 2, 'branch'))
    expect(await VerifiedScope.verify({ grants: async () => false }, initial)).toBeUndefined()
  })

  it('validates bounded input and the idempotency header before a command', () => {
    expect(parseRename({ displayName: '  Service Room  ' })).toBe('Service Room')
    for (const value of [null, [], {}, { displayName: '' }, { displayName: 'A\u0000B' }, { displayName: 'a', businessId: 'beta' }]) {
      expect(parseRename(value)).toBeUndefined()
    }
    expect(identifierKey('valid-idempotency-example')).toBe(true)
    expect(identifierKey('short')).toBe(false)
  })

  it('rejects unsafe settings and cross-origin mutations', () => {
    expect(() => parseConfig('test', 'https://example.com')).toThrow()
    expect(() => parseConfig('production', 'https://user:password@example.com')).toThrow()
    expect(() => parseConfig('local', 'http://127.0.0.1:8791/path')).toThrow()
    const config = parseConfig('local', 'http://127.0.0.1:8791')
    const request = new Request('http://127.0.0.1:8791/api/private', { headers: { Origin: 'https://example.com' } })
    expect(trustedWriteOrigin(request, config)).toBe(false)
    expect(trustedWriteOrigin(new Request(request, { headers: { Origin: config.origin! } }), config)).toBe(true)
  })

  it('denies unauthenticated requests without querying the repository and redacts exceptions', async () => {
    let lookups = 0
    const diagnostics: Diagnostic[] = []
    const opts = {
      config: parseConfig('production', undefined),
      branches: {
        grants: async () => { lookups++; return true },
        read: async () => { throw new Error('sensitive-only-test-error') },
        rename: async () => { throw new Error('unexpected') },
      },
      diagnostic: (event: Diagnostic) => { diagnostics.push(event) },
    }
    const route = '/api/private/businesses/alpha/branches/north'
    const denied = await createApp({ ...opts, identity: { authenticate: async () => undefined } }).request(route)
    expect(denied.status).toBe(401)
    expect(lookups).toBe(0)
    const failed = await createApp({ ...opts, identity: { authenticate: async () => ({ userId: 'a' }) } }).request(route)
    expect(failed.status).toBe(503)
    expect(await failed.text()).not.toContain('sensitive-only-test-error')
    expect(diagnostics).toEqual([{ event: 'foundation_request_failed', requestId: failed.headers.get('x-request-id') }])
  })
})

it('distinguishes ignored, gap/updated and restore real-time hints', () => {
  const subscribed = { businessId: 'alpha', branchId: 'same', audience: 'staff' } as const
  const current = { restoreEpoch: 'epoch-a', eventVersion: 24 }
  expect(classifyHint(subscribed, current, { ...subscribed, cursor: current })).toBe('ignore')
  expect(classifyHint(subscribed, current, { ...subscribed, businessId: 'beta', cursor: { ...current, eventVersion: 26 } })).toBe('ignore')
  expect(classifyHint(subscribed, current, { ...subscribed, audience: 'public', cursor: { ...current, eventVersion: 26 } })).toBe('ignore')
  expect(classifyHint(subscribed, current, { ...subscribed, cursor: { ...current, eventVersion: 25 } })).toBe('refresh')
  expect(classifyHint(subscribed, current, { ...subscribed, cursor: { ...current, eventVersion: 21 } })).toBe('ignore')
  expect(classifyHint(subscribed, current, { ...subscribed, cursor: { restoreEpoch: 'epoch-b', eventVersion: 1 } })).toBe('reset')
  const pass = { ...subscribed, audience: 'pass', passScope: 'pass-a' } as const
  expect(classifyHint(pass, current, { ...pass, passScope: 'pass-b', cursor: { ...current, eventVersion: 26 } })).toBe('ignore')
})

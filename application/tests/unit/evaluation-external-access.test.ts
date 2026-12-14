import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { expect, it, vi } from 'vitest'
import { externalAccessVerifier } from '../../src/infrastructure/cloudflare/evaluation-external-access'

it('accepts only signed, live application assertions for the pinned Cloudflare issuer and audience', async () => {
  const issuer = 'https://synthetic-team.cloudflareaccess.com'
  const audience = 'a'.repeat(64)
  const now = 1_800_000_000
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const attacker = await generateKeyPair('RS256')
  const key = { ...await exportJWK(publicKey), alg: 'RS256', kid: 'synthetic-key' }
  const fetchKeys = vi.fn(async (input: string | URL | Request) =>
    String(input) === issuer + '/cdn-cgi/access/certs' ? Response.json({ keys: [key] }) : new Response(null, { status: 404 }))
  const verify = externalAccessVerifier({ issuer, audience }, fetchKeys, () => now * 1000)
  const sign = async (overrides: {
    iss?: string; aud?: string; exp?: number; nbf?: number; type?: string; key?: typeof privateKey
  } = {}) => new SignJWT({ type: overrides.type ?? 'app' })
    .setProtectedHeader({ alg: 'RS256', kid: key.kid })
    .setIssuer(overrides.iss ?? issuer)
    .setAudience(overrides.aud ?? audience)
    .setSubject('synthetic-infrastructure-user')
    .setIssuedAt(now - 1)
    .setNotBefore(overrides.nbf ?? now - 1)
    .setExpirationTime(overrides.exp ?? now + 120)
    .sign(overrides.key ?? privateKey)
  const request = (jwt: string) => new Request('https://synthetic-eval.example.workers.dev/', {
    headers: { 'Cf-Access-Jwt-Assertion': jwt, 'Cf-Access-Authenticated-User-Email': 'synthetic@evaluation.invalid' },
  })
  expect(await verify(request(''))).toBeUndefined()
  expect(fetchKeys).not.toHaveBeenCalled()
  expect(await verify(request(await sign()))).toBe((now + 120) * 1000)
  for (const claims of [
    { iss: 'https://other-team.cloudflareaccess.com' }, { aud: 'other-app' },
    { exp: now }, { nbf: now + 1 }, { type: 'org' }, { key: attacker.privateKey },
  ]) {
    expect(await verify(request(await sign(claims)))).toBeUndefined()
  }
  expect(fetchKeys).toHaveBeenCalledTimes(1)
  expect(String(fetchKeys.mock.calls[0]?.[0])).toBe(issuer + '/cdn-cgi/access/certs')
  expect(await externalAccessVerifier({ issuer, audience },
    async () => new Response(null, { status: 503 }), () => now * 1000)(request(await sign()))).toBeUndefined()
})

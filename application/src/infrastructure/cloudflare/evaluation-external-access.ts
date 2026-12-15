import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose'

export type ExternalAccess = Readonly<{ issuer: string; audience: string }>

export function externalAccessVerifier(
  config: ExternalAccess, fetcher?: typeof fetch, clock: () => number = Date.now,
) {
  const keys = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', config.issuer), {
    timeoutDuration: 2_000,
    cooldownDuration: 30_000,
    cacheMaxAge: 300_000,
    ...(fetcher && { [customFetch]: fetcher }),
  })
  return async (request: Request): Promise<number | undefined> => {
    const assertion = request.headers.get('Cf-Access-Jwt-Assertion')
    if (!assertion || assertion.length > 8192) return
    try {
      const { payload } = await jwtVerify(assertion, keys, {
        issuer: config.issuer,
        audience: config.audience,
        algorithms: ['RS256'],
        currentDate: new Date(clock()),
        requiredClaims: ['exp', 'iat', 'sub', 'type'],
      })
      if (payload.type === 'app' && typeof payload.exp === 'number' &&
          typeof payload.sub === 'string' && payload.sub.length > 0) return payload.exp * 1000
    } catch {
      // Authentication failure or an unreachable key endpoint both fail closed.
    }
  }
}

export type RuntimeConfig = Readonly<{ mode: 'production' | 'local' | 'test'; origin?: string }>

export function parseConfig(mode: unknown, value: unknown): RuntimeConfig {
  if (mode !== 'production' && mode !== 'local' && mode !== 'test') throw new Error('Invalid mode')
  if (value === undefined && mode === 'production') return Object.freeze({ mode })
  if (typeof value !== 'string' || value.length > 255) throw new Error('Invalid origin')
  const url = new URL(value)
  if (url.origin !== value || url.username || url.password ||
      (mode === 'production' ? url.protocol !== 'https:' : url.protocol !== 'http:' || !['127.0.0.1','localhost'].includes(url.hostname))) {
    throw new Error('Invalid origin')
  }
  return Object.freeze({ mode, origin: url.origin })
}

export function trustedWriteOrigin(request: Request, config: RuntimeConfig): boolean {
  return Boolean(config.origin && request.headers.get('Origin') === config.origin &&
    new URL(request.url).origin === config.origin && request.headers.get('Sec-Fetch-Site') !== 'cross-site')
}

export const securityHeaders: Readonly<Record<string, string>> = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'",
  'Cache-Control': 'private, no-store',
})

/**
 * Narrow Turnstile-compatible CSP and anti-indexing headers scoped strictly to isolated evaluation HTML documents
 * and evaluation Worker API responses. Keeps static production `_headers` and `securityHeaders` unchanged.
 */
export const evaluationSecurityHeaders: Readonly<Record<string, string>> = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; frame-src 'self' https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'",
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow',
})

export function isResourceId(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(value)
}

export function identifierKey(value: string): boolean {
  return /^[a-zA-Z0-9-]{16,64}$/.test(value)
}

export function parseRename(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value) ||
      Object.keys(value).length !== 1 || !('displayName' in value) || typeof value.displayName !== 'string') return
  const name = value.displayName.trim().normalize('NFC')
  if (name.length >= 1 && name.length <= 80 && !/[\p{Cc}\p{Cf}]/u.test(name)) return name
}

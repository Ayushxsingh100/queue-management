export const SECOND = 1000
export const MINUTE = 60 * SECOND
export const DAY = 24 * 60 * MINUTE
export const IDLE = 30 * MINUTE
export const SESSION_MAX = 12 * 60 * MINUTE
export const TOUCH_INTERVAL = 5 * MINUTE
export const FRESH = 5 * MINUTE
export const CEREMONY_TTL = 5 * MINUTE
export const LOCAL_COOKIE = 'queue_local_session'

export interface LocalIdentityConfig {
  origin: string
  rpId: string
}

export function loopbackConfig(mode: string, origin?: string, rpId?: string): LocalIdentityConfig | undefined {
  if (mode !== 'local' || rpId !== 'localhost' || !origin || !/^http:\/\/localhost:\d{2,5}$/.test(origin)) return
  if (new URL(origin).origin === origin) return { origin, rpId }
}

export function randomSecret(size = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(size)))
}

export function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), value => value.charCodeAt(0))
}

export async function digest(value: string): Promise<string> {
  return toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))))
}

export function validSecret(value: unknown, size = 43): value is string {
  return typeof value === 'string' && value.length === size && /^[A-Za-z0-9_-]+$/.test(value)
}

export function loginName(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  const normalized = value.trim().toLowerCase()
  if (/^[a-z][a-z0-9-]{2,31}$/.test(normalized)) return normalized
}

export interface VerificationAdapter {
  readonly enabled: boolean
  verifyToken(token: string, action: 'enroll' | 'recover' | 'onboard'): Promise<boolean>
}

// Hosted human and additional-factor verification remain gated. No external requests originate here.
export const disabledHostedVerification: VerificationAdapter = { enabled: false, async verifyToken() { return false } }

export class Rejected extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 429, readonly code: string) {
    super(code)
  }
}

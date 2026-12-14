import { digest } from '../identity/protocol'
import { type AdmissionAction, type AdmissionVerifier } from './public-admission'

/** Provider response boundary and Turnstile siteverify integration. */
export interface ChallengeAssessment {
  success: boolean
  hostname?: string
  action?: string
  challenge_ts?: string
  'error-codes'?: string[]
}

export type AssessChallenge = (token: string) => Promise<unknown>

const DEFAULT_SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const TURNSTILE_TEST_SECRET = /^[123]x0+AA$/
const TURNSTILE_TEST_SITE_KEY = /^[123]x0+[A-Za-z0-9]{2}$/

export function isCloudflareTurnstileTestKey(secret: unknown): boolean {
  return typeof secret === 'string' && TURNSTILE_TEST_SECRET.test(secret.trim())
}

export function isCloudflareTurnstileTestSiteKey(siteKey: unknown): boolean {
  return typeof siteKey === 'string' && TURNSTILE_TEST_SITE_KEY.test(siteKey.trim())
}

export async function approvedChallenge(
  token: unknown,
  expected: Readonly<{ hostname: string; action: string; maxAgeMs?: number; now?: number }>,
  assess: AssessChallenge,
) {
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048 || /[\p{Cc}\p{Cf}\s]/u.test(token)) return false
  try {
    const value = await assess(token)
    if (!value || typeof value !== 'object') return false
    const assessment = value as Partial<ChallengeAssessment>
    if (assessment.success !== true || assessment.hostname !== expected.hostname || assessment.action !== expected.action) {
      return false
    }
    if (assessment.challenge_ts !== undefined) {
      const issuedAt = Date.parse(assessment.challenge_ts)
      const now = expected.now ?? Date.now()
      const maxAge = expected.maxAgeMs ?? 300_000
      if (!Number.isFinite(issuedAt) || now - issuedAt > maxAge || issuedAt - now > 60_000) return false
    }
    return true
  } catch {
    return false
  }
}

export interface TurnstileVerifierOptions {
  secret: string
  hostname: string
  allowTestKeys?: boolean
  endpoint?: string
  timeoutMs?: number
  replayBound?: number
  maxAgeMs?: number
  clock?: () => number
  fetchFn?: typeof fetch
}

export function createTurnstileVerifier(options: TurnstileVerifierOptions): AdmissionVerifier {
  const secret = options.secret.trim()
  const allowTestKeys = options.allowTestKeys === true
  const validConfig = secret.length >= 16 &&
    !/[\p{Cc}\p{Cf}\s]/u.test(secret) &&
    (allowTestKeys || !isCloudflareTurnstileTestKey(secret)) &&
    options.hostname.length > 0 &&
    !options.hostname.includes('PLACEHOLDER')
  const endpoint = options.endpoint ?? DEFAULT_SITEVERIFY_URL
  const timeoutMs = options.timeoutMs ?? 4_000
  const replayBound = options.replayBound ?? 512
  const clock = options.clock ?? Date.now
  const seenDigests = new Set<string>()
  const fetchImpl = options.fetchFn ?? fetch

  return {
    async allows(action: AdmissionAction, request: Request) {
      if (!validConfig) return false
      let parsedUrl: URL
      try {
        parsedUrl = new URL(endpoint)
      } catch {
        return false
      }
      if (parsedUrl.protocol !== 'https:') return false
      const token = request.headers.get('X-Admission-Proof')
      if (typeof token !== 'string' || token.length === 0 || token.length > 2048 || /[\p{Cc}\p{Cf}\s]/u.test(token)) {
        return false
      }
      const tokenDigest = await digest(token)
      if (seenDigests.has(tokenDigest)) return false

      const remoteIp = request.headers.get('CF-Connecting-IP')?.trim()
      const payload: Record<string, string> = {
        secret,
        response: token,
        idempotency_key: crypto.randomUUID(),
      }
      if (remoteIp && remoteIp.length <= 64 && !/[\p{Cc}\p{Cf}\s]/u.test(remoteIp)) {
        payload.remoteip = remoteIp
      }

      const ok = await approvedChallenge(
        token,
        { hostname: options.hostname, action, maxAgeMs: options.maxAgeMs, now: clock() },
        async () => {
          const response = await fetchImpl(parsedUrl.href, {
            method: 'POST',
            redirect: 'manual',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(timeoutMs),
          })
          if (!response.ok) return undefined
          return response.json()
        },
      )
      if (!ok) return false
      if (seenDigests.size >= replayBound) {
        const oldest = seenDigests.values().next().value
        if (oldest !== undefined) seenDigests.delete(oldest)
      }
      seenDigests.add(tokenDigest)
      return true
    },
  }
}

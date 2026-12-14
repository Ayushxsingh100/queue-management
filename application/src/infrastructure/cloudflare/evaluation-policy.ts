import { approvedChallenge, createTurnstileVerifier, isCloudflareTurnstileTestKey } from '../../api/hosted-admission'
import { type AdmissionVerifier } from '../../api/public-admission'
import { and, DB_NOW, requireFresh, sessionGuard, type Session } from '../../identity/authority'
import { digest, validSecret } from '../../identity/protocol'
import { query, Store } from '../../persistence/d1/store'
import { runLocalScheduler, systemJobCapabilities } from '../../business/local-system-jobs'
import type { QueueInvalidationRoom } from './queue-room'

export interface EvaluationBindings {
  APP_MODE?: string
  EVALUATION_ENABLED?: string
  EVALUATION_SUSPENDED?: string
  EVALUATION_ACCESS_MODE?: string
  EVALUATION_ALLOWED_HOST?: string
  APP_ORIGIN?: string
  WEBAUTHN_RP_ID?: string
  EVALUATION_MAX_BUSINESSES?: string
  EVALUATION_SCHEDULER_ENABLED?: string
  TURNSTILE_SECRET_KEY?: string
  EVALUATION_ACCESS_SECRET?: string
  EVALUATION_BOOTSTRAP_DIGEST?: string
  EVALUATION_BOOTSTRAP_EXPIRES_AT?: string
  DB: D1Database
  QUEUE_ROOMS?: DurableObjectNamespace<QueueInvalidationRoom>
  ASSETS?: Fetcher
}

export interface EvaluationPolicy {
  origin: string
  rpId: string
  allowedHost: string
  maxBusinesses: number
  schedulerEnabled: boolean
  turnstileSecret: string
  accessSecret: string
  bootstrapDigest?: string
  bootstrapExpiresAt?: number
}

export class EvaluationPolicyError extends Error {
  constructor(readonly status: 403 | 404 | 409 | 503, readonly code: string) {
    super(code)
  }
}

const PRIVATE_OR_LOOPBACK_HOST =
  /^(?:localhost|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[0-1])(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2}|\[::1\])$/i

export function isDisallowedEvaluationHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase()
  return !host ||
    host.includes('placeholder') ||
    host.endsWith('.local') ||
    PRIVATE_OR_LOOPBACK_HOST.test(host) ||
    !host.includes('.')
}

export function parseEvaluationConfig(env: Partial<EvaluationBindings>): EvaluationPolicy {
  if (env.APP_MODE !== 'evaluation') throw new EvaluationPolicyError(503, 'evaluation_mode_required')
  if (env.EVALUATION_ENABLED !== 'true') throw new EvaluationPolicyError(503, 'evaluation_disabled')
  if (env.EVALUATION_SUSPENDED === 'true') throw new EvaluationPolicyError(503, 'evaluation_suspended')
  if (env.EVALUATION_ACCESS_MODE !== 'closed') throw new EvaluationPolicyError(503, 'evaluation_closed_mode_required')
  if (!env.DB || !env.QUEUE_ROOMS) throw new EvaluationPolicyError(503, 'evaluation_bindings_missing')

  const allowedHost = (env.EVALUATION_ALLOWED_HOST ?? '').trim().toLowerCase()
  if (isDisallowedEvaluationHost(allowedHost)) throw new EvaluationPolicyError(503, 'evaluation_host_invalid')

  if (typeof env.APP_ORIGIN !== 'string' || env.APP_ORIGIN.length > 255) {
    throw new EvaluationPolicyError(503, 'evaluation_origin_invalid')
  }
  let parsedOrigin: URL
  try {
    parsedOrigin = new URL(env.APP_ORIGIN)
  } catch {
    throw new EvaluationPolicyError(503, 'evaluation_origin_invalid')
  }
  if (parsedOrigin.origin !== env.APP_ORIGIN ||
      parsedOrigin.protocol !== 'https:' ||
      parsedOrigin.username || parsedOrigin.password ||
      parsedOrigin.port !== '' ||
      parsedOrigin.hostname.toLowerCase() !== allowedHost ||
      isDisallowedEvaluationHost(parsedOrigin.hostname)) {
    throw new EvaluationPolicyError(503, 'evaluation_origin_invalid')
  }

  if ((env.WEBAUTHN_RP_ID ?? '').trim().toLowerCase() !== allowedHost) {
    throw new EvaluationPolicyError(503, 'evaluation_rp_id_mismatch')
  }

  if (env.EVALUATION_MAX_BUSINESSES !== '1') {
    throw new EvaluationPolicyError(503, 'evaluation_business_cap_invalid')
  }

  const turnstileSecret = (env.TURNSTILE_SECRET_KEY ?? '').trim()
  if (turnstileSecret.length < 16 ||
      /placeholder/i.test(turnstileSecret) ||
      /[\p{Cc}\p{Cf}\s]/u.test(turnstileSecret) ||
      isCloudflareTurnstileTestKey(turnstileSecret)) {
    throw new EvaluationPolicyError(503, 'evaluation_turnstile_secret_invalid')
  }

  const accessSecret = (env.EVALUATION_ACCESS_SECRET ?? '').trim()
  if (accessSecret.length < 32 || /placeholder/i.test(accessSecret) || /[\p{Cc}\p{Cf}\s]/u.test(accessSecret)) {
    throw new EvaluationPolicyError(503, 'evaluation_access_secret_invalid')
  }

  let bootstrapDigest: string | undefined
  if (env.EVALUATION_BOOTSTRAP_DIGEST !== undefined && env.EVALUATION_BOOTSTRAP_DIGEST !== '') {
    if (!validSecret(env.EVALUATION_BOOTSTRAP_DIGEST)) {
      throw new EvaluationPolicyError(503, 'evaluation_bootstrap_digest_invalid')
    }
    bootstrapDigest = env.EVALUATION_BOOTSTRAP_DIGEST
  }

  let bootstrapExpiresAt: number | undefined
  if (env.EVALUATION_BOOTSTRAP_EXPIRES_AT !== undefined && env.EVALUATION_BOOTSTRAP_EXPIRES_AT !== '') {
    const parsed = Number(env.EVALUATION_BOOTSTRAP_EXPIRES_AT)
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new EvaluationPolicyError(503, 'evaluation_bootstrap_expiry_invalid')
    }
    bootstrapExpiresAt = parsed
  }

  return Object.freeze({
    origin: parsedOrigin.origin,
    rpId: allowedHost,
    allowedHost,
    maxBusinesses: 1,
    schedulerEnabled: env.EVALUATION_SCHEDULER_ENABLED === 'true',
    turnstileSecret,
    accessSecret,
    bootstrapDigest,
    bootstrapExpiresAt,
  })
}

export function timingSafeEqualAscii(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

export const EVALUATION_GATE_COOKIE = '__Host-queue_eval_gate'
export const EVALUATION_SESSION_COOKIE = '__Host-queue_evaluation_session'

export function readCookieValue(header: string | null, name: string): string | undefined {
  if (!header) return undefined
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx < 0) continue
    if (part.slice(0, idx).trim() === name) {
      try { return decodeURIComponent(part.slice(idx + 1).trim()) } catch { return undefined }
    }
  }
  return undefined
}

export async function verifyEvaluationOperatorGate(request: Request, policy: EvaluationPolicy): Promise<boolean> {
  const expectedDigest = await digest(policy.accessSecret)
  const headerSecret = request.headers.get('X-Evaluation-Access')
  if (typeof headerSecret === 'string' && headerSecret.length >= 32 && headerSecret.length <= 256) {
    const headerDigest = await digest(headerSecret)
    if (timingSafeEqualAscii(expectedDigest, headerDigest)) return true
  }
  const cookieDigest = readCookieValue(request.headers.get('Cookie'), EVALUATION_GATE_COOKIE)
  if (validSecret(cookieDigest) && timingSafeEqualAscii(expectedDigest, cookieDigest)) return true
  return false
}

export function createEvaluationSocketAdmission(
  allowedHost: string,
  clock: () => number = Date.now,
  maxPerMinute = 35,
): AdmissionVerifier {
  let windowUntil = 0
  let count = 0
  return {
    async allows(action, request) {
      if (action !== 'socket') return false
      let url: URL
      try { url = new URL(request.url) } catch { return false }
      if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== allowedHost) return false
      const now = clock()
      if (now >= windowUntil) {
        windowUntil = now + 60_000
        count = 1
        return true
      }
      if (count >= maxPerMinute) return false
      count++
      return true
    },
  }
}

export function createEvaluationAdmissionVerifier(
  policy: EvaluationPolicy,
  fetchFn?: typeof fetch,
  clock?: () => number,
): AdmissionVerifier {
  const siteverify = createTurnstileVerifier({
    secret: policy.turnstileSecret,
    hostname: policy.allowedHost,
    allowTestKeys: false,
    fetchFn,
    clock,
  })
  return {
    allows(action, request) {
      return siteverify.allows(action, request)
    },
  }
}

export { approvedChallenge }

export async function enforceEvaluationDatabaseState(db: D1Database, maxBusinesses: number) {
  if (await db.prepare('SELECT id FROM restore_quarantine WHERE id=1').first()) {
    throw new EvaluationPolicyError(503, 'restore_quarantined')
  }
  if (await db.prepare('SELECT business_id FROM platform_demo_allowlist LIMIT 1').first()) {
    throw new EvaluationPolicyError(503, 'evaluation_demo_disallowed')
  }
  if (await db.prepare("SELECT id FROM businesses WHERE slug NOT LIKE 'synthetic-%' LIMIT 1").first()) {
    throw new EvaluationPolicyError(503, 'evaluation_scope_violated')
  }
  const row = await db.prepare("SELECT count(*) AS n FROM businesses WHERE status='active'").first<{ n: number }>()
  if ((row?.n ?? 0) > maxBusinesses) {
    throw new EvaluationPolicyError(503, 'evaluation_business_limit_exceeded')
  }
}

export async function bootstrapEvaluationPlatform(
  store: Store,
  policy: EvaluationPolicy,
  session: Session,
  authorizationSecret: string | undefined,
  clock: () => number = Date.now,
) {
  if (!policy.bootstrapDigest) throw new EvaluationPolicyError(404, 'evaluation_bootstrap_disabled')
  const now = clock()
  if (policy.bootstrapExpiresAt !== undefined && now > policy.bootstrapExpiresAt) {
    throw new EvaluationPolicyError(403, 'evaluation_bootstrap_expired')
  }
  if (!authorizationSecret || authorizationSecret.length < 24 || authorizationSecret.length > 256) {
    throw new EvaluationPolicyError(403, 'evaluation_bootstrap_denied')
  }
  const presentedDigest = await digest(authorizationSecret)
  if (!timingSafeEqualAscii(policy.bootstrapDigest, presentedDigest)) {
    throw new EvaluationPolicyError(403, 'evaluation_bootstrap_denied')
  }
  try {
    requireFresh(session)
  } catch {
    throw new EvaluationPolicyError(403, 'fresh_session_required')
  }

  const auditId = crypto.randomUUID()
  const guard = and(
    sessionGuard(session, true),
    query(`NOT EXISTS(SELECT 1 FROM restore_quarantine)`),
    query(`NOT EXISTS(SELECT 1 FROM platform_bootstrap)`),
    query(`NOT EXISTS(SELECT 1 FROM businesses WHERE slug NOT LIKE 'synthetic-%')`),
    query(`NOT EXISTS(SELECT 1 FROM account_profiles WHERE login_name NOT LIKE 'synthetic-%')`),
    query(`EXISTS(SELECT 1 FROM users u JOIN account_profiles p ON p.user_id=u.id
      WHERE u.id=? AND u.status='active' AND p.login_name LIKE 'synthetic-platform-%'
        AND EXISTS(SELECT 1 FROM credentials c WHERE c.user_id=u.id AND c.revoked_at IS NULL))`, session.userId),
  )
  const applied = query(`EXISTS(SELECT 1 FROM platform_audit WHERE id=?)`, auditId)
  try {
    const outcomes = await store.batch([
      query(`INSERT INTO platform_audit SELECT ?,?,NULL,'platform.bootstrap','Hosted synthetic evaluation bootstrap',${DB_NOW} WHERE ${guard.text}`,
        auditId, session.userId, ...guard.values),
      query(`INSERT INTO platform_bootstrap SELECT 1,? WHERE ${applied.text}`, auditId, ...applied.values),
      query(`INSERT INTO platform_authorities SELECT ?,'operator',${DB_NOW},NULL WHERE ${applied.text}`, session.userId, ...applied.values),
      query(`INSERT INTO platform_pilot_policy(singleton,open,max_active,audit_id) SELECT 1,0,1,? WHERE ${applied.text}
        ON CONFLICT(singleton) DO UPDATE SET open=0,max_active=1,audit_id=excluded.audit_id`, auditId, ...applied.values),
    ])
    if (outcomes[0]?.meta.changes !== 1) {
      const done = await store.first<{ singleton: number }>(query(`SELECT singleton FROM platform_bootstrap WHERE singleton=1`))
      if (done) throw new EvaluationPolicyError(409, 'evaluation_bootstrap_completed')
      throw new EvaluationPolicyError(403, 'evaluation_bootstrap_ineligible')
    }
  } catch (error) {
    if (error instanceof EvaluationPolicyError) throw error
    if (error instanceof Error && /constraint|platform_immutable/i.test(error.message)) {
      throw new EvaluationPolicyError(409, 'evaluation_bootstrap_completed')
    }
    throw error
  }
  return { bootstrap: 'completed', role: 'operator', reverifyPasskey: true, auditId }
}

export async function runEvaluationSchedulerTick(
  env: Partial<EvaluationBindings>,
  maxCapabilitiesPerTick = 3,
) {
  const policy = parseEvaluationConfig(env)
  if (!policy.schedulerEnabled) {
    throw new EvaluationPolicyError(503, 'evaluation_scheduler_disabled')
  }
  await enforceEvaluationDatabaseState(env.DB!, policy.maxBusinesses)
  const store = new Store(env.DB!)
  const limit = Math.max(1, Math.min(3, maxCapabilitiesPerTick))
  const results = []
  for (const cap of systemJobCapabilities.slice(0, limit)) {
    const outcome = await runLocalScheduler(store, cap)
    results.push({ ...outcome, capability: cap })
  }
  return { executed: true, results }
}

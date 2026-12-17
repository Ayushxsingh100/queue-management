import { approvedChallenge, createTurnstileVerifier, isCloudflareTurnstileTestKey, isCloudflareTurnstileTestSiteKey } from '../../api/hosted-admission'
import { type AdmissionVerifier } from '../../api/public-admission'
import { and, DB_NOW, requireFresh, sessionGuard, type Session } from '../../identity/authority'
import { digest, randomSecret, validSecret } from '../../identity/protocol'
import { query, Store } from '../../persistence/d1/store'
import { runLocalScheduler, systemJobCapabilities } from '../../business/local-system-jobs'
import type { QueueInvalidationRoom } from './queue-room'
import type { ExternalAccess } from './evaluation-external-access'

export type EvaluationRole = 'operator' | 'tester' | 'customer'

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
  EVALUATION_WS_ROOM_RATE_LIMIT?: string
  TURNSTILE_SITE_KEY?: string
  TURNSTILE_SECRET_KEY?: string
  EVALUATION_ACCESS_SECRET?: string
  EVALUATION_EXTERNAL_ACCESS?: string
  EVALUATION_ACCESS_ISSUER?: string
  EVALUATION_ACCESS_AUDIENCE?: string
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
  roomSocketRateLimit?: number
  turnstileSiteKey: string
  turnstileSecret: string
  accessSecret: string
  externalAccess?: ExternalAccess
  bootstrapDigest?: string
  bootstrapExpiresAt?: number
}

export interface EvaluationGateSession {
  sessionId: string
  generation: number
  role: EvaluationRole
  label: string
  expiresAt: number
}

export class EvaluationPolicyError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 503, readonly code: string) {
    super(code)
  }
}

const PRIVATE_OR_LOOPBACK_HOST =
  /^(?:localhost|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[0-1])(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2}|\[::1\])$/i

export const DEFAULT_EVALUATION_SESSION_TTL_MS = 12 * 60 * 60 * 1000
export const MAX_EVALUATION_SESSION_TTL_MS = 12 * 60 * 60 * 1000
export const EVALUATION_GATE_COOKIE = '__Host-queue_eval_gate'
export const EVALUATION_SESSION_COOKIE = '__Host-queue_evaluation_session'

export function isDisallowedEvaluationHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase()
  return !host ||
    host.includes('placeholder') ||
    host.endsWith('.local') ||
    PRIVATE_OR_LOOPBACK_HOST.test(host) ||
    !host.includes('.')
}

export function parseEvaluationConfig(
  env: Partial<EvaluationBindings>,
  options: { requireExternalAccess?: boolean } = {},
): EvaluationPolicy {
  if (env.APP_MODE !== 'evaluation') throw new EvaluationPolicyError(503, 'evaluation_mode_required')
  if (env.EVALUATION_SUSPENDED === 'true') throw new EvaluationPolicyError(503, 'evaluation_suspended')
  if (env.EVALUATION_ENABLED !== 'true') throw new EvaluationPolicyError(503, 'evaluation_disabled')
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

  const turnstileSiteKey = (env.TURNSTILE_SITE_KEY ?? '').trim()
  if (turnstileSiteKey.length < 12 ||
      /placeholder/i.test(turnstileSiteKey) ||
      /[\p{Cc}\p{Cf}\s]/u.test(turnstileSiteKey) ||
      isCloudflareTurnstileTestSiteKey(turnstileSiteKey)) {
    throw new EvaluationPolicyError(503, 'evaluation_turnstile_site_key_invalid')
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

  const requireExternalAccess = options.requireExternalAccess !== false
  let externalAccess: ExternalAccess | undefined
  if (requireExternalAccess ||
      env.EVALUATION_EXTERNAL_ACCESS !== undefined ||
      env.EVALUATION_ACCESS_ISSUER !== undefined || env.EVALUATION_ACCESS_AUDIENCE !== undefined) {
    const issuer = env.EVALUATION_ACCESS_ISSUER ?? ''
    const audience = env.EVALUATION_ACCESS_AUDIENCE ?? ''
    if (env.EVALUATION_EXTERNAL_ACCESS !== 'required' ||
        !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/.test(issuer) ||
        !/^[a-f0-9]{64}$/.test(audience)) {
      throw new EvaluationPolicyError(503, 'evaluation_external_access_invalid')
    }
    externalAccess = { issuer, audience }
  }

  let roomSocketRateLimit: number | undefined
  if (env.EVALUATION_WS_ROOM_RATE_LIMIT !== undefined && env.EVALUATION_WS_ROOM_RATE_LIMIT !== '') {
    const parsed = Number(env.EVALUATION_WS_ROOM_RATE_LIMIT)
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1000) {
      throw new EvaluationPolicyError(503, 'evaluation_ws_rate_limit_invalid')
    }
    roomSocketRateLimit = parsed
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
  if (bootstrapDigest && bootstrapExpiresAt === undefined) {
    throw new EvaluationPolicyError(503, 'evaluation_bootstrap_expiry_required')
  }

  return Object.freeze({
    origin: parsedOrigin.origin,
    rpId: allowedHost,
    allowedHost,
    maxBusinesses: 1,
    schedulerEnabled: env.EVALUATION_SCHEDULER_ENABLED === 'true',
    roomSocketRateLimit,
    turnstileSiteKey,
    turnstileSecret,
    accessSecret,
    externalAccess,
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

export async function verifyMaintainerAccessHeader(request: Request, policy: EvaluationPolicy): Promise<boolean> {
  const headerSecret = request.headers.get('X-Evaluation-Access')
  if (typeof headerSecret !== 'string' || headerSecret.length < 32 || headerSecret.length > 256) return false
  const [expectedDigest, presentedDigest] = await Promise.all([digest(policy.accessSecret), digest(headerSecret)])
  return timingSafeEqualAscii(expectedDigest, presentedDigest)
}

export async function readEvaluationGateSession(
  db: D1Database,
  policy: EvaluationPolicy,
  request: Request,
  clock: () => number = Date.now,
): Promise<EvaluationGateSession | undefined> {
  const rawToken = readCookieValue(request.headers.get('Cookie'), EVALUATION_GATE_COOKIE)
  if (!validSecret(rawToken)) return undefined
  const [tokenDigest, accessDigest] = await Promise.all([digest(rawToken), digest(policy.accessSecret)])
  const now = clock()
  const row = await db.prepare(
    `SELECT s.session_id AS sessionId, s.role AS role, s.label AS label, s.expires_at AS expiresAt,
            s.activation_generation AS generation
     FROM evaluation_sessions s
     JOIN evaluation_activation a ON a.singleton=1 AND a.suspended=0
       AND a.generation=s.activation_generation AND a.access_secret_digest=s.access_secret_digest
     WHERE s.token_digest = ?
       AND s.revoked_at IS NULL
       AND s.expires_at > ?
       AND s.access_secret_digest = ?
       AND NOT EXISTS(SELECT 1 FROM restore_quarantine WHERE id = 1)`,
  ).bind(tokenDigest, now, accessDigest).first<EvaluationGateSession>()
  return row ?? undefined
}

export async function openEvaluationGateSession(
  store: Store,
  policy: EvaluationPolicy,
  request: Request,
  body: unknown,
  clock: () => number = Date.now,
  sessionTtlMs = DEFAULT_EVALUATION_SESSION_TTL_MS,
): Promise<EvaluationGateSession & { token: string; maxAgeSeconds: number }> {
  const now = clock()
  const ttlMs = Math.max(60_000, Math.min(MAX_EVALUATION_SESSION_TTL_MS, Math.trunc(sessionTtlMs)))
  const accessDigest = await digest(policy.accessSecret)

  const maintainer = await verifyMaintainerAccessHeader(request, policy)
  const bodyCode = typeof body === 'object' && body !== null && 'code' in body && typeof body.code === 'string'
    ? body.code.trim()
    : ''
  const inviteCode = bodyCode || (request.headers.get('X-Evaluation-Invite') ?? '').trim()
  if (!maintainer &&
      (inviteCode.length < 16 || inviteCode.length > 128 || /[\p{Cc}\p{Cf}\s]/u.test(inviteCode))) {
    throw new EvaluationPolicyError(403, 'evaluation_access_required')
  }

  const token = randomSecret(32)
  const tokenDigest = await digest(token)
  const sessionId = crypto.randomUUID()
  const expiresAt = now + ttlMs
  const insert = `INSERT INTO evaluation_sessions(
    token_digest, session_id, invitation_id, role, label, access_secret_digest, created_at, expires_at,
    activation_generation
  )`
  const active = `a.singleton=1 AND a.suspended=0 AND a.access_secret_digest=?
    AND NOT EXISTS(SELECT 1 FROM restore_quarantine)`
  const returning = ` RETURNING role, label, activation_generation AS generation`
  const statements = maintainer
    ? [
        initialiseActivation(accessDigest),
        query(`${insert}
          SELECT ?,?,NULL,'operator','Maintainer operator',a.access_secret_digest,?,?,a.generation
          FROM evaluation_activation a WHERE ${active}${returning}`,
        tokenDigest, sessionId, now, expiresAt, accessDigest),
      ]
    : [query(`${insert}
        SELECT ?,?,i.id,i.audience,i.label,a.access_secret_digest,?,?,a.generation
        FROM evaluation_invitations i JOIN evaluation_activation a
          ON a.generation=i.activation_generation AND a.access_secret_digest=i.access_secret_digest
        WHERE i.code_digest=? AND i.revoked_at IS NULL AND i.expires_at>max(?,${DB_NOW})
          AND i.uses_count<i.max_uses AND ${active}${returning}`,
      tokenDigest, sessionId, now, expiresAt, await digest(inviteCode), now, accessDigest)]
  // D1 commits the guarded insert and the invitation accounting trigger as one
  // write. A losing or rolled-back insert cannot consume an invitation.
  const outcomes = await store.batch(statements)
  const row = outcomes.at(-1)?.results[0] as Pick<EvaluationGateSession, 'role' | 'label' | 'generation'> | undefined
  if (!row) throw new EvaluationPolicyError(403, 'evaluation_access_required')
  return { ...row, token, sessionId, expiresAt, maxAgeSeconds: Math.floor(ttlMs / 1000) }
}

function initialiseActivation(accessDigest: string, suspended = 0) {
  return query(`INSERT INTO evaluation_activation(singleton,generation,access_secret_digest,suspended)
    SELECT 1,1,?,? WHERE NOT EXISTS(SELECT 1 FROM restore_quarantine)
    ON CONFLICT(singleton) DO NOTHING`, accessDigest, suspended)
}

function gateWriteGuard(gate: EvaluationGateSession) {
  return query(`EXISTS(SELECT 1 FROM evaluation_sessions s JOIN evaluation_activation a
    ON a.singleton=1 AND a.suspended=0 AND a.generation=s.activation_generation
    AND a.access_secret_digest=s.access_secret_digest
    WHERE s.session_id=? AND s.activation_generation=? AND s.revoked_at IS NULL AND s.expires_at>${DB_NOW})`,
  gate.sessionId, gate.generation)
}

export async function revokeCurrentEvaluationSession(
  store: Store,
  request: Request,
  clock: () => number = Date.now,
): Promise<string | undefined> {
  const rawToken = readCookieValue(request.headers.get('Cookie'), EVALUATION_GATE_COOKIE)
  if (!validSecret(rawToken)) return
  const tokenDigest = await digest(rawToken)
  const [outcome] = await store.batch([
    query(`UPDATE evaluation_sessions SET revoked_at=? WHERE token_digest=? AND revoked_at IS NULL
      RETURNING session_id AS sessionId`, clock(), tokenDigest),
  ])
  return (outcome?.results[0] as { sessionId: string } | undefined)?.sessionId
}

export async function createEvaluationInvitation(
  store: Store,
  policy: EvaluationPolicy,
  createdBy: string | null,
  input: unknown,
  clock: () => number = Date.now,
  gate?: EvaluationGateSession,
) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new EvaluationPolicyError(400, 'invalid_evaluation_invitation')
  }
  const fields = input as Record<string, unknown>
  const audience = fields.audience
  if (audience !== 'tester' && audience !== 'customer' && audience !== 'operator') {
    throw new EvaluationPolicyError(400, 'invalid_evaluation_invitation')
  }
  const rawLabel = typeof fields.label === 'string' ? fields.label.trim().normalize('NFC') : ''
  if (rawLabel.length < 2 || rawLabel.length > 80 || /[\p{Cc}\p{Cf}]/u.test(rawLabel)) {
    throw new EvaluationPolicyError(400, 'invalid_evaluation_invitation')
  }
  const ttlMinutes = typeof fields.ttlMinutes === 'number' ? fields.ttlMinutes : 120
  const maxUses = typeof fields.maxUses === 'number' ? fields.maxUses : 1
  if (!Number.isSafeInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 10_080 ||
      !Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 25) {
    throw new EvaluationPolicyError(400, 'invalid_evaluation_invitation')
  }
  const now = clock()
  const expiresAt = now + ttlMinutes * 60_000
  const id = crypto.randomUUID()
  const code = randomSecret(24)
  const [codeDigest, accessDigest] = await Promise.all([digest(code), digest(policy.accessSecret)])
  const guard = gate ? gateWriteGuard(gate) : query('1')
  const inserted = await store.batch([
    ...(!gate ? [initialiseActivation(accessDigest)] : []),
    query(
      `INSERT INTO evaluation_invitations(
         id, code_digest, audience, label, access_secret_digest, created_by, created_at, expires_at,
         max_uses, activation_generation
       )
       SELECT ?,?,?,?,?,?,?,?,?,a.generation FROM evaluation_activation a
       WHERE a.singleton=1 AND a.suspended=0 AND a.access_secret_digest=?
         AND NOT EXISTS(SELECT 1 FROM restore_quarantine) AND ${guard.text}`,
      id, codeDigest, audience, rawLabel, accessDigest, createdBy, now, expiresAt, maxUses, accessDigest, ...guard.values,
    ),
  ])
  if (inserted.at(-1)?.meta.changes !== 1) throw new EvaluationPolicyError(403, 'evaluation_access_required')
  return { id, code, audience, label: rawLabel, expiresAt, maxUses }
}

export async function listEvaluationAccessState(store: Store, policy: EvaluationPolicy) {
  const accessDigest = await digest(policy.accessSecret)
  const active = activeEvaluationControl(accessDigest)
  const [invitations, sessions] = await Promise.all([
    store.list<{
      id: string; audience: EvaluationRole; label: string; createdAt: number; expiresAt: number
      maxUses: number; usesCount: number; revokedAt: number | null
    }>(query(
      `SELECT id, audience, label, created_at AS createdAt, expires_at AS expiresAt,
              max_uses AS maxUses, uses_count AS usesCount, revoked_at AS revokedAt
       FROM evaluation_invitations
       WHERE access_secret_digest = ? AND ${active.text}
       ORDER BY created_at DESC LIMIT 50`,
      accessDigest, ...active.values,
    )),
    store.list<{
      sessionId: string; invitationId: string | null; role: EvaluationRole; label: string
      createdAt: number; expiresAt: number; revokedAt: number | null
    }>(query(
      `SELECT session_id AS sessionId, invitation_id AS invitationId, role, label,
              created_at AS createdAt, expires_at AS expiresAt, revoked_at AS revokedAt
       FROM evaluation_sessions
       WHERE access_secret_digest = ? AND ${active.text}
       ORDER BY created_at DESC LIMIT 50`,
      accessDigest, ...active.values,
    )),
  ])
  return { invitations, sessions }
}

function activeEvaluationControl(accessDigest: string) {
  return query(`EXISTS(SELECT 1 FROM evaluation_activation
    WHERE singleton=1 AND access_secret_digest=? AND suspended=0)`, accessDigest)
}

export async function revokeEvaluationInvitation(
  store: Store, policy: EvaluationPolicy, invitationId: string, clock: () => number = Date.now,
  gate?: EvaluationGateSession,
) {
  const accessDigest = await digest(policy.accessSecret)
  const guard = and(activeEvaluationControl(accessDigest), ...(gate ? [gateWriteGuard(gate)] : []))
  const outcomes = await store.batch([
    query(`UPDATE evaluation_invitations SET revoked_at=?
      WHERE id=? AND revoked_at IS NULL AND access_secret_digest=? AND ${guard.text}`,
    clock(), invitationId, accessDigest, ...guard.values),
  ])
  if (outcomes[0]?.meta.changes !== 1) throw new EvaluationPolicyError(404, 'evaluation_invitation_unavailable')
  return { id: invitationId, revoked: true }
}

export async function revokeEvaluationSessionById(
  store: Store, policy: EvaluationPolicy, sessionId: string, clock: () => number = Date.now,
  gate?: EvaluationGateSession,
) {
  const accessDigest = await digest(policy.accessSecret)
  const guard = and(activeEvaluationControl(accessDigest), ...(gate ? [gateWriteGuard(gate)] : []))
  const outcomes = await store.batch([
    query(`UPDATE evaluation_sessions SET revoked_at=?
      WHERE session_id=? AND revoked_at IS NULL AND access_secret_digest=? AND ${guard.text}`,
    clock(), sessionId, accessDigest, ...guard.values),
  ])
  if (outcomes[0]?.meta.changes !== 1) throw new EvaluationPolicyError(404, 'evaluation_session_unavailable')
  return { sessionId, revoked: true }
}

export async function revokeAllEvaluationSessions(
  store: Store, policy: EvaluationPolicy, clock: () => number = Date.now, gate?: EvaluationGateSession,
) {
  const now = clock()
  const accessDigest = await digest(policy.accessSecret)
  const adminGuard = gate ? gateWriteGuard(gate) : query('1')
  // A suspended digest cannot issue credentials. The sweep therefore updates
  // only the digest suspended here, or finds no live rows after an earlier sweep.
  const outcomes = await store.batch([
    initialiseActivation(accessDigest, 1),
    query(`UPDATE evaluation_activation SET generation=generation+1,suspended=1
      WHERE singleton=1 AND access_secret_digest=? AND ${adminGuard.text} RETURNING generation`,
    accessDigest, ...adminGuard.values),
    query(`UPDATE evaluation_invitations SET revoked_at=?
      WHERE revoked_at IS NULL AND access_secret_digest=?
        AND EXISTS(SELECT 1 FROM evaluation_activation WHERE singleton=1 AND suspended=1 AND access_secret_digest=?)`,
    now, accessDigest, accessDigest),
    query(`UPDATE evaluation_sessions SET revoked_at=?
      WHERE revoked_at IS NULL AND access_secret_digest=?
        AND EXISTS(SELECT 1 FROM evaluation_activation WHERE singleton=1 AND suspended=1 AND access_secret_digest=?)`,
    now, accessDigest, accessDigest),
  ])
  const activation = outcomes[1]?.results[0] as { generation: number } | undefined
  if (!activation) throw new EvaluationPolicyError(403, 'evaluation_access_required')
  return {
    generation: activation.generation,
    revokedInvitations: outcomes[2]?.meta.changes ?? 0,
    revokedSessions: outcomes[3]?.meta.changes ?? 0,
  }
}

export async function resumeEvaluation(store: Store, policy: EvaluationPolicy, expectedGeneration: number) {
  const accessDigest = await digest(policy.accessSecret)
  const [updated] = await store.batch([query(`UPDATE evaluation_activation
    SET suspended=0,generation=generation+1,access_secret_digest=?
    WHERE singleton=1 AND suspended=1 AND generation=? AND access_secret_digest<>?
      AND NOT EXISTS(SELECT 1 FROM evaluation_retired_secrets WHERE access_secret_digest=?)
      AND NOT EXISTS(SELECT 1 FROM restore_quarantine)
    RETURNING generation`, accessDigest, expectedGeneration, accessDigest, accessDigest)])
  const row = updated?.results[0] as { generation: number } | undefined
  if (!row) throw new EvaluationPolicyError(409, 'evaluation_activation_conflict')
  return row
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

/** Single-query database state invariant enforcement (only executed after gate validation). */
export async function enforceEvaluationDatabaseState(db: D1Database, maxBusinesses: number) {
  const row = await db.prepare(`
    SELECT
      EXISTS(SELECT 1 FROM restore_quarantine WHERE id=1) AS quarantined,
      EXISTS(SELECT 1 FROM platform_demo_allowlist) AS demoPresent,
      EXISTS(SELECT 1 FROM businesses WHERE slug NOT LIKE 'synthetic-%') AS nonSynthetic,
      (SELECT count(*) FROM businesses WHERE status='active') AS activeBusinesses
  `).first<{
    quarantined: number
    demoPresent: number
    nonSynthetic: number
    activeBusinesses: number
  }>()
  if (!row) throw new EvaluationPolicyError(503, 'evaluation_database_unavailable')
  if (row.quarantined) throw new EvaluationPolicyError(503, 'restore_quarantined')
  if (row.demoPresent) throw new EvaluationPolicyError(503, 'evaluation_demo_disallowed')
  if (row.nonSynthetic) throw new EvaluationPolicyError(503, 'evaluation_scope_violated')
  if (row.activeBusinesses > maxBusinesses) throw new EvaluationPolicyError(503, 'evaluation_business_limit_exceeded')
}

export async function bootstrapEvaluationPlatform(
  store: Store,
  policy: EvaluationPolicy,
  session: Session,
  authorizationSecret: string | undefined,
  gate: EvaluationGateSession,
  clock: () => number = Date.now,
) {
  if (!policy.bootstrapDigest) throw new EvaluationPolicyError(404, 'evaluation_bootstrap_disabled')
  if (policy.bootstrapExpiresAt === undefined) {
    throw new EvaluationPolicyError(503, 'evaluation_bootstrap_expiry_required')
  }
  const now = clock()
  if (now > policy.bootstrapExpiresAt) {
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
    gateWriteGuard(gate),
    query(`? >= ${DB_NOW}`, policy.bootstrapExpiresAt),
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
  options: { requireExternalAccess?: boolean } = {},
) {
  const policy = parseEvaluationConfig(env, options)
  if (!policy.schedulerEnabled) {
    throw new EvaluationPolicyError(503, 'evaluation_scheduler_disabled')
  }
  await enforceEvaluationDatabaseState(env.DB!, policy.maxBusinesses)
  const store = new Store(env.DB!)
  const accessDigest = await digest(policy.accessSecret)
  if (!await store.first(query('SELECT 1 FROM evaluation_activation WHERE singleton=1 AND suspended=0 AND access_secret_digest=?', accessDigest))) {
    throw new EvaluationPolicyError(503, 'evaluation_suspended')
  }
  const limit = Math.max(1, Math.min(3, maxCapabilitiesPerTick))
  const results = []
  for (const cap of systemJobCapabilities.slice(0, limit)) {
    const outcome = await runLocalScheduler(store, cap)
    results.push({ ...outcome, capability: cap })
  }
  return { executed: true, results }
}

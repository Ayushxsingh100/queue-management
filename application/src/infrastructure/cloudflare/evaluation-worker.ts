import { createApp } from '../../api/app'
import { createIdentityApi } from '../../api/identity'
import type { AdmissionVerifier } from '../../api/public-admission'
import { evaluationSecurityHeaders, parseConfig, trustedWriteOrigin } from '../../api/security'
import { readSession } from '../../identity/authority'
import { standardDiagnostics } from '../../observability/events'
import { D1BranchRepository } from '../../persistence/d1/branches'
import { Store } from '../../persistence/d1/store'
import {
  bootstrapEvaluationPlatform,
  createEvaluationAdmissionVerifier,
  createEvaluationInvitation,
  createEvaluationSocketAdmission,
  enforceEvaluationDatabaseState,
  EVALUATION_GATE_COOKIE,
  EVALUATION_SESSION_COOKIE,
  EvaluationPolicyError,
  listEvaluationAccessState,
  openEvaluationGateSession,
  parseEvaluationConfig,
  readCookieValue,
  readEvaluationGateSession,
  resumeEvaluation,
  revokeAllEvaluationSessions,
  revokeCurrentEvaluationSession,
  revokeEvaluationInvitation,
  revokeEvaluationSessionById,
  runEvaluationSchedulerTick,
  verifyMaintainerAccessHeader,
  type EvaluationBindings,
  type EvaluationGateSession,
} from './evaluation-policy'
import { isQueueLivePath, openQueueLive, queueNotifier, revalidateEvaluationRooms } from './queue-live'
import { QueueInvalidationRoom } from './queue-room'
import { externalAccessVerifier } from './evaluation-external-access'

export { QueueInvalidationRoom }

function fail(status: number, code: string) {
  return Response.json({ error: { code } }, { status, headers: evaluationSecurityHeaders })
}

function gateDeniedHtml() {
  const html = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Invitation required</title><main>' +
    '<h1>Invitation required</h1><p>This synthetic evaluation route is restricted to invited testers and operators.</p>' +
    '<p><a href="/eval-access">Open invitation access gate</a></p></main></html>'
  return new Response(html, {
    status: 403,
    headers: { ...evaluationSecurityHeaders, 'Content-Type': 'text/html; charset=utf-8' },
  })
}

function withEvaluationHeaders(response: Response): Response {
  const headers = new Headers(response.headers)
  for (const [name, value] of Object.entries(evaluationSecurityHeaders)) {
    headers.set(name, value)
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

const PUBLIC_GENERIC_SPA_PATHS = new Set([
  '/',
  '/product',
  '/solutions',
  '/about',
  '/security',
  '/get-started',
  '/eval-access',
  '/index.html',
])

function normalizeRoutePath(pathname: string): string {
  if (pathname === '/') return '/'
  const trimmed = pathname.replace(/\/+$/, '')
  return trimmed || '/'
}

function isSafeStaticAssetPath(pathname: string): boolean {
  return pathname.startsWith('/assets/') ||
    pathname === '/favicon.svg' ||
    pathname === '/queue.webmanifest' ||
    pathname === '/queue-sw.js' ||
    /^\/queue-icon-\d+\.png$/.test(pathname)
}

function withStaticAssetHeaders(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set('Referrer-Policy', 'no-referrer')
  headers.set('X-Robots-Tag', 'noindex, nofollow')
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

export interface EvaluationRuntimeHooks {
  admission?: AdmissionVerifier
  socketAdmission?: AdmissionVerifier
  fetchFn?: typeof fetch
  clock?: () => number
  roomRateLimit?: number
  /** Local test harnesses only; default hosted entrypoint always enforces external Access. */
  requireExternalAccess?: boolean
}

async function hasMaintainerAuthority(
  request: Request,
  env: EvaluationBindings,
  policy: ReturnType<typeof parseEvaluationConfig>,
  clock: () => number,
): Promise<{ store: Store; userId: string | null; gate?: EvaluationGateSession }> {
  const store = new Store(env.DB)
  if (await verifyMaintainerAccessHeader(request, policy)) {
    return { store, userId: null }
  }
  const gate = await readEvaluationGateSession(env.DB, policy, request, clock)
  if (!gate || gate.role !== 'operator') {
    throw new EvaluationPolicyError(403, 'evaluation_access_required')
  }
  const session = await readSession(store, readCookieValue(request.headers.get('Cookie'), EVALUATION_SESSION_COOKIE), true)
  if (!session) throw new EvaluationPolicyError(401, 'authentication_required')
  const operator = await env.DB.prepare(
    `SELECT 1 AS ok FROM platform_authorities
     WHERE user_id = ? AND role = 'operator' AND revoked_at IS NULL AND granted_at <= ?`,
  ).bind(session.userId, session.authAt).first<{ ok: number }>()
  if (!operator) throw new EvaluationPolicyError(403, 'platform_unavailable')
  return { store, userId: session.userId, gate }
}

/**
 * Isolated hosted synthetic evaluation composition.
 * Invitation-only access for operators and synthetic customers; server-enforced expiring gate sessions;
 * narrow Turnstile CSP on documents; D1 checks strictly ordered after gate verification; fail-closed suspension.
 */
export function createEvaluationWorker(hooks: EvaluationRuntimeHooks = {}): ExportedHandler<EvaluationBindings> {
  let cachedSocketKey = ''
  let cachedSocketAdmission: AdmissionVerifier | undefined
  let cachedTurnstileKey = ''
  let cachedTurnstileAdmission: AdmissionVerifier | undefined
  let cachedExternalKey = ''
  let cachedExternalVerifier: ReturnType<typeof externalAccessVerifier> | undefined
  const nowFn = hooks.clock ?? Date.now

  return {
    async fetch(request, env, context) {
      try {
        const policy = parseEvaluationConfig(env, { requireExternalAccess: hooks.requireExternalAccess ?? true })
        const config = parseConfig('production', policy.origin)
        const url = new URL(request.url)
        if (url.origin !== policy.origin) return fail(503, 'evaluation_origin_mismatch')
        let externalExpiry: number | undefined
        if (policy.externalAccess) {
          const key = policy.externalAccess.issuer + ':' + policy.externalAccess.audience
          if (key !== cachedExternalKey || !cachedExternalVerifier) {
            cachedExternalKey = key
            cachedExternalVerifier = externalAccessVerifier(policy.externalAccess, hooks.fetchFn, nowFn)
          }
          externalExpiry = await cachedExternalVerifier(request)
          if (externalExpiry === undefined) return fail(403, 'evaluation_external_access_required')
        }

        // Lightweight un-gated status/hygiene routes (0 D1 writes; 0 D1 reads when unauthenticated)
        if (url.pathname === '/robots.txt' && request.method === 'GET') {
          return new Response('User-agent: *\nDisallow: /\n', {
            status: 200,
            headers: { ...evaluationSecurityHeaders, 'Content-Type': 'text/plain; charset=utf-8' },
          })
        }

        if (url.pathname === '/api/health' && request.method === 'GET') {
          return Response.json({ status: 'ok', mode: 'evaluation' }, { headers: evaluationSecurityHeaders })
        }

        if (url.pathname === '/api/v2/capabilities' && request.method === 'GET') {
          const gate = readCookieValue(request.headers.get('Cookie'), EVALUATION_GATE_COOKIE)
            ? await readEvaluationGateSession(env.DB, policy, request, nowFn)
            : undefined
          const bootstrapReady = Boolean(
            policy.bootstrapDigest &&
            policy.bootstrapExpiresAt !== undefined &&
            nowFn() <= policy.bootstrapExpiresAt,
          )
          return Response.json(
            {
              identity: true,
              mode: 'evaluation',
              closed: true,
              invitationRequired: true,
              invited: Boolean(gate),
              role: gate?.role ?? null,
              label: gate?.label ?? null,
              expiresAt: gate?.expiresAt ?? null,
              turnstileSiteKey: policy.turnstileSiteKey,
              bootstrapEnabled: bootstrapReady,
            },
            { headers: evaluationSecurityHeaders },
          )
        }

        // Invitation / operator gate lifecycle routes
        if (url.pathname === '/api/v2/evaluation/gate') {
          if (request.method === 'GET') {
            const gate = await readEvaluationGateSession(env.DB, policy, request, nowFn)
            return Response.json(
              gate
                ? { invited: true, sessionId: gate.sessionId, role: gate.role, label: gate.label, expiresAt: gate.expiresAt }
                : { invited: false },
              { headers: evaluationSecurityHeaders },
            )
          }
          if (request.method !== 'POST' && request.method !== 'DELETE') return fail(404, 'route_unavailable')
          if (!trustedWriteOrigin(request, config)) return fail(403, 'origin_rejected')
          const store = new Store(env.DB)
          if (request.method === 'DELETE') {
            if (await revokeCurrentEvaluationSession(store, request, nowFn)) {
              await revalidateEvaluationRooms(env.DB, env.QUEUE_ROOMS)
            }
            const headers = new Headers(evaluationSecurityHeaders)
            headers.append('Set-Cookie', `${EVALUATION_GATE_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`)
            return new Response(null, { status: 204, headers })
          }
          const body = await request.json().catch(() => null)
          const opened = await openEvaluationGateSession(store, policy, request, body, nowFn)
          const headers = new Headers(evaluationSecurityHeaders)
          headers.append(
            'Set-Cookie',
            `${EVALUATION_GATE_COOKIE}=${opened.token}; Max-Age=${opened.maxAgeSeconds}; Path=/; HttpOnly; Secure; SameSite=Lax`,
          )
          return Response.json(
            { gate: 'authorized', sessionId: opened.sessionId, role: opened.role, label: opened.label, expiresAt: opened.expiresAt },
            { headers },
          )
        }

        // Maintainer-controlled invitation issuance, session revocation & emergency suspension of sessions/sockets
        if (url.pathname === '/api/v2/evaluation/invitations') {
          if (request.method !== 'GET' && request.method !== 'POST') return fail(404, 'route_unavailable')
          if (request.method === 'POST' && !trustedWriteOrigin(request, config)) return fail(403, 'origin_rejected')
          const { store, userId, gate } = await hasMaintainerAuthority(request, env, policy, nowFn)
          await enforceEvaluationDatabaseState(env.DB, policy.maxBusinesses)
          if (request.method === 'GET') {
            return Response.json(await listEvaluationAccessState(store, policy), { headers: evaluationSecurityHeaders })
          }
          const body = await request.json().catch(() => null)
          return Response.json(await createEvaluationInvitation(store, policy, userId, body, nowFn, gate), {
            status: 201,
            headers: evaluationSecurityHeaders,
          })
        }

        const revokeInviteMatch = /^\/api\/v2\/evaluation\/invitations\/([a-f0-9-]{36})$/i.exec(url.pathname)
        if (revokeInviteMatch && request.method === 'DELETE') {
          if (!trustedWriteOrigin(request, config)) return fail(403, 'origin_rejected')
          const { store, gate } = await hasMaintainerAuthority(request, env, policy, nowFn)
          return Response.json(await revokeEvaluationInvitation(store, policy, revokeInviteMatch[1]!, nowFn, gate), {
            headers: evaluationSecurityHeaders,
          })
        }

        const revokeSessionMatch = /^\/api\/v2\/evaluation\/sessions\/([a-f0-9-]{36})$/i.exec(url.pathname)
        if (revokeSessionMatch && request.method === 'DELETE') {
          if (!trustedWriteOrigin(request, config)) return fail(403, 'origin_rejected')
          const { store, gate } = await hasMaintainerAuthority(request, env, policy, nowFn)
          const revoked = await revokeEvaluationSessionById(store, policy, revokeSessionMatch[1]!, nowFn, gate)
          await revalidateEvaluationRooms(env.DB, env.QUEUE_ROOMS)
          return Response.json(revoked, {
            headers: evaluationSecurityHeaders,
          })
        }

        if (url.pathname === '/api/v2/evaluation/sessions/revoke-all' && request.method === 'POST') {
          if (!trustedWriteOrigin(request, config)) return fail(403, 'origin_rejected')
          const { store, gate } = await hasMaintainerAuthority(request, env, policy, nowFn)
          const revoked = await revokeAllEvaluationSessions(store, policy, nowFn, gate)
          await revalidateEvaluationRooms(env.DB, env.QUEUE_ROOMS)
          return Response.json(revoked, { headers: evaluationSecurityHeaders })
        }

        if (url.pathname === '/api/v2/evaluation/sessions/resume' && request.method === 'POST') {
          if (!trustedWriteOrigin(request, config)) return fail(403, 'origin_rejected')
          // A prior evaluation cookie cannot restart a suspended activation.
          if (!await verifyMaintainerAccessHeader(request, policy)) return fail(403, 'evaluation_access_required')
          const body = await request.json().catch(() => null) as { generation?: unknown } | null
          const generation = body?.generation
          if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) {
            return fail(400, 'invalid_evaluation_generation')
          }
          await enforceEvaluationDatabaseState(env.DB, policy.maxBusinesses)
          const result = await resumeEvaluation(new Store(env.DB), policy, generation)
          return Response.json(result, { headers: evaluationSecurityHeaders })
        }

        // Generic public landing / access page / non-sensitive shell documents (zero synthetic tenant data)
        if ((request.method === 'GET' || request.method === 'HEAD') && PUBLIC_GENERIC_SPA_PATHS.has(normalizeRoutePath(url.pathname))) {
          if (env.ASSETS) {
            const assetRes = await env.ASSETS.fetch(new Request(new URL('/index.html', url.origin), { method: request.method }))
            if (assetRes.ok) return withEvaluationHeaders(assetRes)
          }
        }

        // Non-sensitive static assets routed through default Worker-first asset handling
        if ((request.method === 'GET' || request.method === 'HEAD') && isSafeStaticAssetPath(url.pathname)) {
          if (env.ASSETS) {
            const assetRes = await env.ASSETS.fetch(request)
            if (assetRes.status === 404) return fail(404, 'asset_not_found')
            return withStaticAssetHeaders(assetRes)
          }
        }

        // HE-01 & HE-05: Enforce valid server-backed invitation session BEFORE database-state or Turnstile checks
        const gate = await readEvaluationGateSession(env.DB, policy, request, nowFn)
        if (!gate) {
          const isApiOrUpgrade = url.pathname.startsWith('/api/') ||
            request.headers.get('Upgrade')?.toLowerCase() === 'websocket' ||
            request.method !== 'GET'
          if (!isApiOrUpgrade && (request.headers.get('Accept') ?? '').includes('text/html')) {
            return gateDeniedHtml()
          }
          return fail(403, 'evaluation_access_required')
        }

        // Single-query tenant/quarantine/synthetic-scope validation runs only for gate-authorised traffic
        await enforceEvaluationDatabaseState(env.DB, policy.maxBusinesses)

        if (url.pathname === '/api/v2/evaluation/bootstrap') {
          if (request.method !== 'POST') return fail(404, 'route_unavailable')
          if (!trustedWriteOrigin(request, config)) return fail(403, 'origin_rejected')
          if (gate.role !== 'operator') return fail(403, 'evaluation_access_required')
          const store = new Store(env.DB)
          const session = await readSession(store, readCookieValue(request.headers.get('Cookie'), EVALUATION_SESSION_COOKIE), true)
          if (!session) return fail(401, 'authentication_required')
          const result = await bootstrapEvaluationPlatform(
            store,
            policy,
            session,
            request.headers.get('X-Bootstrap-Authorization') ?? undefined,
            gate,
            nowFn,
          )
          return Response.json(result, { status: 201, headers: evaluationSecurityHeaders })
        }

        // Closed operator registration & onboarding guards
        const isClosedOperatorAction =
          url.pathname.startsWith('/api/v2/auth/signup/') ||
          (url.pathname === '/api/v2/workspaces' && request.method === 'POST')
        if (isClosedOperatorAction) {
          if (!trustedWriteOrigin(request, config)) return fail(403, 'origin_rejected')
          if (gate.role !== 'operator') return fail(403, 'evaluation_access_required')
          if (url.pathname === '/api/v2/workspaces') {
            const payload = await request.clone().json().catch(() => null) as { slug?: unknown } | null
            const slug = typeof payload?.slug === 'string' ? payload.slug.trim().toLowerCase() : ''
            if (!slug.startsWith('synthetic-')) return fail(403, 'evaluation_synthetic_slug_required')
          }
        }

        if (url.pathname === '/api/v2' || url.pathname.startsWith('/api/v2/')) {
          const identity = { origin: policy.origin, rpId: policy.rpId }
          if (isQueueLivePath(url.pathname, true)) {
            if (!hooks.socketAdmission && (cachedSocketKey !== policy.allowedHost || !cachedSocketAdmission)) {
              cachedSocketKey = policy.allowedHost
              cachedSocketAdmission = createEvaluationSocketAdmission(policy.allowedHost, nowFn)
            }
            const wsRes = await openQueueLive(request, {
              db: env.DB,
              rooms: env.QUEUE_ROOMS,
              config: identity,
              context,
              admission: hooks.socketAdmission ?? cachedSocketAdmission,
              candidate: true,
              roomRateLimit: hooks.roomRateLimit ?? policy.roomSocketRateLimit,
              evaluation: { sessionId: gate.sessionId, generation: gate.generation },
              evaluationAccessExpiry: externalExpiry,
            })
            return wsRes.status === 101 ? wsRes : withEvaluationHeaders(wsRes)
          }
          if (!hooks.admission && (cachedTurnstileKey !== policy.turnstileSecret + ':' + policy.allowedHost || !cachedTurnstileAdmission)) {
            cachedTurnstileKey = policy.turnstileSecret + ':' + policy.allowedHost
            cachedTurnstileAdmission = createEvaluationAdmissionVerifier(policy, hooks.fetchFn, nowFn)
          }
          const admission = hooks.admission ?? cachedTurnstileAdmission!
          const apiRes = await createIdentityApi(
            env.DB,
            identity,
            standardDiagnostics,
            queueNotifier(env.DB, env.QUEUE_ROOMS, context),
            { admission, cookieName: EVALUATION_SESSION_COOKIE },
          ).fetch(request)
          if (apiRes.ok && request.method === 'POST' &&
              (url.pathname === '/api/v2/account/logout' || url.pathname === '/api/v2/account/logout-all')) {
            await revokeCurrentEvaluationSession(new Store(env.DB), request, nowFn)
            await revalidateEvaluationRooms(env.DB, env.QUEUE_ROOMS)
            const response = withEvaluationHeaders(apiRes)
            response.headers.append('Set-Cookie', `${EVALUATION_GATE_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`)
            return response
          }
          return withEvaluationHeaders(apiRes)
        }

        // Protected SPA HTML routes (only served when invited & not suspended, forcing narrow Turnstile CSP)
        if ((request.method === 'GET' || request.method === 'HEAD') && !url.pathname.startsWith('/app') && !url.pathname.startsWith('/api/')) {
          if (env.ASSETS) {
            const assetRes = await env.ASSETS.fetch(new Request(new URL('/index.html', url.origin), { method: request.method }))
            if (assetRes.ok) return withEvaluationHeaders(assetRes)
          }
        }

        const appRes = await createApp({
          config,
          branches: new D1BranchRepository(env.DB),
          identity: { authenticate: async () => undefined },
          diagnostic: standardDiagnostics,
        }).fetch(request)
        return withEvaluationHeaders(appRes)
      } catch (error) {
        if (error instanceof EvaluationPolicyError) return fail(error.status, error.code)
        return fail(503, 'service_unavailable')
      }
    },

    async scheduled(_controller, env) {
      await runEvaluationSchedulerTick(env, 3, { requireExternalAccess: hooks.requireExternalAccess ?? true })
    },
  }
}

export default createEvaluationWorker()

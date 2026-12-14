import { createApp } from '../../api/app'
import { createIdentityApi } from '../../api/identity'
import type { AdmissionVerifier } from '../../api/public-admission'
import { parseConfig, securityHeaders, trustedWriteOrigin } from '../../api/security'
import { readSession } from '../../identity/authority'
import { digest } from '../../identity/protocol'
import { standardDiagnostics } from '../../observability/events'
import { D1BranchRepository } from '../../persistence/d1/branches'
import { Store } from '../../persistence/d1/store'
import {
  bootstrapEvaluationPlatform,
  createEvaluationAdmissionVerifier,
  createEvaluationSocketAdmission,
  enforceEvaluationDatabaseState,
  EVALUATION_GATE_COOKIE,
  EVALUATION_SESSION_COOKIE,
  EvaluationPolicyError,
  parseEvaluationConfig,
  readCookieValue,
  runEvaluationSchedulerTick,
  verifyEvaluationOperatorGate,
  type EvaluationBindings,
} from './evaluation-policy'
import { isQueueLivePath, openQueueLive, queueNotifier } from './queue-live'
import { QueueInvalidationRoom } from './queue-room'

export { QueueInvalidationRoom }

function fail(status: number, code: string) {
  return Response.json({ error: { code } }, { status, headers: securityHeaders })
}

export interface EvaluationRuntimeHooks {
  admission?: AdmissionVerifier
  socketAdmission?: AdmissionVerifier
  fetchFn?: typeof fetch
  clock?: () => number
}

/**
 * Isolated hosted synthetic evaluation composition.
 * Fails closed unless explicit closed evaluation config, HTTPS origin/RP, Turnstile secret and gate secret are present.
 * Keep remote deployment, live payments, real PII and external notifications disabled until separate maintainer approval.
 */
export function createEvaluationWorker(hooks: EvaluationRuntimeHooks = {}): ExportedHandler<EvaluationBindings> {
  let cachedSocketKey = ''
  let cachedSocketAdmission: AdmissionVerifier | undefined
  let cachedTurnstileKey = ''
  let cachedTurnstileAdmission: AdmissionVerifier | undefined

  return {
    async fetch(request, env, context) {
      try {
        const policy = parseEvaluationConfig(env)
        const config = parseConfig('production', policy.origin)
        const url = new URL(request.url)
        if (url.origin !== policy.origin) return fail(503, 'evaluation_origin_mismatch')

        await enforceEvaluationDatabaseState(env.DB, policy.maxBusinesses)

        if (url.pathname === '/api/v2/capabilities' && request.method === 'GET') {
          return Response.json(
            { identity: true, mode: 'evaluation', closed: true },
            { headers: securityHeaders },
          )
        }

        if (url.pathname === '/api/v2/evaluation/gate') {
          if (request.method !== 'POST' && request.method !== 'DELETE') return fail(404, 'route_unavailable')
          if (!trustedWriteOrigin(request, config)) return fail(403, 'origin_rejected')
          if (request.method === 'DELETE') {
            const headers = new Headers(securityHeaders)
            headers.append('Set-Cookie', `${EVALUATION_GATE_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`)
            return new Response(null, { status: 204, headers })
          }
          if (!await verifyEvaluationOperatorGate(request, policy)) return fail(403, 'evaluation_access_required')
          const gateDigest = await digest(policy.accessSecret)
          const headers = new Headers(securityHeaders)
          headers.append('Set-Cookie', `${EVALUATION_GATE_COOKIE}=${gateDigest}; Max-Age=43200; Path=/; HttpOnly; Secure; SameSite=Strict`)
          return Response.json({ gate: 'authorized' }, { headers })
        }

        if (url.pathname === '/api/v2/evaluation/bootstrap') {
          if (request.method !== 'POST') return fail(404, 'route_unavailable')
          if (!trustedWriteOrigin(request, config)) return fail(403, 'origin_rejected')
          if (!await verifyEvaluationOperatorGate(request, policy)) return fail(403, 'evaluation_access_required')
          const store = new Store(env.DB)
          const session = await readSession(store, readCookieValue(request.headers.get('Cookie'), EVALUATION_SESSION_COOKIE), true)
          if (!session) return fail(401, 'authentication_required')
          const result = await bootstrapEvaluationPlatform(
            store,
            policy,
            session,
            request.headers.get('X-Bootstrap-Authorization') ?? undefined,
            hooks.clock,
          )
          return Response.json(result, { status: 201, headers: securityHeaders })
        }

        // Enforce closed operator registration/onboarding gate before Turnstile or WebAuthn handling.
        const isClosedOperatorAction =
          url.pathname.startsWith('/api/v2/auth/signup/') ||
          (url.pathname === '/api/v2/workspaces' && request.method === 'POST')
        if (isClosedOperatorAction) {
          if (!trustedWriteOrigin(request, config)) return fail(403, 'origin_rejected')
          if (!await verifyEvaluationOperatorGate(request, policy)) return fail(403, 'evaluation_access_required')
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
              cachedSocketAdmission = createEvaluationSocketAdmission(policy.allowedHost, hooks.clock)
            }
            return openQueueLive(request, {
              db: env.DB,
              rooms: env.QUEUE_ROOMS,
              config: identity,
              context,
              admission: hooks.socketAdmission ?? cachedSocketAdmission,
              candidate: true,
            })
          }
          if (!hooks.admission && (cachedTurnstileKey !== policy.turnstileSecret + ':' + policy.allowedHost || !cachedTurnstileAdmission)) {
            cachedTurnstileKey = policy.turnstileSecret + ':' + policy.allowedHost
            cachedTurnstileAdmission = createEvaluationAdmissionVerifier(policy, hooks.fetchFn, hooks.clock)
          }
          const admission = hooks.admission ?? cachedTurnstileAdmission!
          return createIdentityApi(
            env.DB,
            identity,
            standardDiagnostics,
            queueNotifier(env.DB, env.QUEUE_ROOMS, context),
            { admission, cookieName: EVALUATION_SESSION_COOKIE },
          ).fetch(request)
        }

        if (url.pathname === '/robots.txt' && request.method === 'GET') {
          return new Response('User-agent: *\nDisallow: /\n', {
            status: 200,
            headers: { ...securityHeaders, 'Content-Type': 'text/plain; charset=utf-8' },
          })
        }

        return createApp({
          config,
          branches: new D1BranchRepository(env.DB),
          identity: { authenticate: async () => undefined },
          diagnostic: standardDiagnostics,
        }).fetch(request)
      } catch (error) {
        if (error instanceof EvaluationPolicyError) return fail(error.status, error.code)
        return fail(503, 'service_unavailable')
      }
    },

    async scheduled(_controller, env) {
      await runEvaluationSchedulerTick(env)
    },
  }
}

export default createEvaluationWorker()

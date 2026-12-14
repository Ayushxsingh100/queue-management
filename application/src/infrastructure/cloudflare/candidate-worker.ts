import { createApp } from '../../api/app'
import { approvedChallenge } from '../../api/hosted-admission'
import { createIdentityApi } from '../../api/identity'
import type { AdmissionVerifier } from '../../api/public-admission'
import { parseConfig, securityHeaders } from '../../api/security'
import { standardDiagnostics } from '../../observability/events'
import { D1BranchRepository } from '../../persistence/d1/branches'
import { isQueueLivePath, openQueueLive, queueNotifier } from './queue-live'
import { QueueInvalidationRoom } from './queue-room'

export { QueueInvalidationRoom }

interface CandidateBindings {
  APP_MODE?: string
  APP_ORIGIN?: string
  WEBAUTHN_RP_ID?: string
  CANDIDATE_AUTHORITY?: string
  DB: D1Database
  QUEUE_ROOMS?: DurableObjectNamespace<QueueInvalidationRoom>
  ADMISSION?: Fetcher
}

function unavailable(code = 'service_unavailable') {
  return Response.json({ error: { code } }, { status: 503, headers: securityHeaders })
}

function providerAdmission(provider: Fetcher, hostname: string): AdmissionVerifier {
  return {
    allows(action, request) {
      return approvedChallenge(request.headers.get('X-Admission-Proof'), { hostname, action }, async token => {
        // The bound verifier receives only the short-lived proof and its expected context.
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          const deadline = new Promise<undefined>(resolve => { timer=setTimeout(() => resolve(undefined),2_000) })
          const assessment = provider.fetch('https://admission.internal/verify', {
            method: 'POST', redirect: 'manual',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, hostname, action }),
          }).then(response => response.ok ? response.json() : undefined)
          return await Promise.race([assessment,deadline])
        } finally { clearTimeout(timer) }
      })
    },
  }
}

/** Review-only composition. The shipping entry does not import this module. */
export default {
  async fetch(request, env, context) {
    try {
      if (env.APP_MODE !== 'candidate' || env.CANDIDATE_AUTHORITY !== 'isolated-local-review' ||
          !env.APP_ORIGIN || env.WEBAUTHN_RP_ID !== 'localhost' || !env.ADMISSION || !env.QUEUE_ROOMS || !env.DB) return unavailable()
      const config = parseConfig('production', env.APP_ORIGIN)
      const url = new URL(request.url)
      if (new URL(env.APP_ORIGIN).hostname !== 'localhost' || url.origin !== env.APP_ORIGIN) return unavailable()
      if (await env.DB.prepare('SELECT id FROM restore_quarantine WHERE id=1').first()) return unavailable('restore_quarantined')
      if (await env.DB.prepare('SELECT business_id FROM platform_demo_allowlist LIMIT 1').first()) return unavailable()

      if (url.pathname === '/api/v2' || url.pathname.startsWith('/api/v2/')) {
        const identity = { origin: env.APP_ORIGIN, rpId: env.WEBAUTHN_RP_ID }
        const admission = providerAdmission(env.ADMISSION, url.hostname)
        if (isQueueLivePath(url.pathname, true)) {
          return openQueueLive(request, { db: env.DB, rooms: env.QUEUE_ROOMS, config: identity, context, admission, candidate: true })
        }
        return createIdentityApi(env.DB, identity, standardDiagnostics, queueNotifier(env.DB, env.QUEUE_ROOMS, context),
          { admission, cookieName: '__Host-queue_candidate_session' }).fetch(request)
      }
      return createApp({ config, branches: new D1BranchRepository(env.DB),
        identity: { authenticate: async () => undefined }, diagnostic: standardDiagnostics }).fetch(request)
    } catch {
      return unavailable()
    }
  },
} satisfies ExportedHandler<CandidateBindings>

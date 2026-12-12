import { createApp } from '../../api/app'
import { createIdentityApi } from '../../api/identity'
import { parseConfig, securityHeaders } from '../../api/security'
import { loopbackConfig } from '../../identity/protocol'
import { standardDiagnostics } from '../../observability/events'
import { D1BranchRepository } from '../../persistence/d1/branches'

interface Bindings {
  DB: D1Database
  APP_MODE: 'production' | 'local'
  APP_ORIGIN?: string
  WEBAUTHN_RP_ID?: string
}

export default {
  fetch(request, env) {
    try {
      const config = parseConfig(env.APP_MODE, env.APP_ORIGIN)
      if (config.mode === 'test') throw new Error('Unsupported production mode')
      const path = new URL(request.url).pathname
      if (path === '/api/v2' || path.startsWith('/api/v2/')) {
        return createIdentityApi(env.DB, loopbackConfig(config.mode, config.origin, env.WEBAUTHN_RP_ID), standardDiagnostics).fetch(request)
      }
      return createApp({
        config,
        branches: new D1BranchRepository(env.DB),
        identity: { authenticate: async () => undefined },
        diagnostic: standardDiagnostics,
      }).fetch(request)
    } catch {
      const requestId = crypto.randomUUID()
      standardDiagnostics({ event: 'foundation_config_invalid', requestId })
      return Response.json({ error: { code: 'service_unavailable', requestId } }, { status: 503, headers: securityHeaders })
    }
  },
} satisfies ExportedHandler<Bindings>

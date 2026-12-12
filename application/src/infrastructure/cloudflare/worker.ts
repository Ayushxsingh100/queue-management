import { createApp } from '../../api/app'
import { parseConfig, securityHeaders } from '../../api/security'
import { standardDiagnostics } from '../../observability/events'
import { D1BranchRepository } from '../../persistence/d1/branches'

interface Bindings {
  DB: D1Database
  APP_MODE: 'production' | 'local'
  APP_ORIGIN?: string
}

export default {
  fetch(request, env) {
    try {
      const config = parseConfig(env.APP_MODE, env.APP_ORIGIN)
      if (config.mode === 'test') throw new Error('Unsupported production mode')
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

import { createApp } from '../../api/app'
import { parseConfig, securityHeaders } from '../../api/security'
import { standardDiagnostics } from '../../observability/events'
import { D1BranchRepository } from '../../persistence/d1/branches'

export { QueueInvalidationRoom } from './queue-room'

interface ProductionBindings {
  APP_MODE?: string
  APP_ORIGIN?: string
  DB: D1Database
}

/** No identity API or local fixture composition is linked into the production Worker. */
export default {
  fetch(request, env) {
    if (env.APP_MODE !== 'production') return unavailable()
    try {
      const config = parseConfig('production', env.APP_ORIGIN)
      const path = new URL(request.url).pathname
      if (path === '/api/v2/capabilities' && request.method === 'GET') {
        return Response.json({ identity: false }, { headers: securityHeaders })
      }
      return createApp({
        config,
        branches: new D1BranchRepository(env.DB),
        identity: { authenticate: async () => undefined },
        diagnostic: standardDiagnostics,
      }).fetch(request)
    } catch {
      return unavailable()
    }
  },
} satisfies ExportedHandler<ProductionBindings>

function unavailable() {
  return Response.json({ error: { code: 'service_unavailable' } }, { status: 503, headers: securityHeaders })
}

import { createApp } from '../../api/app'
import { createIdentityApi } from '../../api/identity'
import { parseConfig, securityHeaders } from '../../api/security'
import { loopbackConfig } from '../../identity/protocol'
import { standardDiagnostics } from '../../observability/events'
import { D1BranchRepository } from '../../persistence/d1/branches'
import { isQueueLivePath, openQueueLive, queueNotifier } from './queue-live'
import { QueueInvalidationRoom } from './queue-room'

export { QueueInvalidationRoom }

interface Bindings {
  DB: D1Database
  APP_MODE: 'production' | 'local'
  APP_ORIGIN?: string
  WEBAUTHN_RP_ID?: string
  QUEUE_ROOMS?: DurableObjectNamespace<QueueInvalidationRoom>
}

export default {
  async fetch(request, env, context) {
    try {
      const config = parseConfig(env.APP_MODE, env.APP_ORIGIN)
      if (config.mode === 'test') throw new Error('Unsupported production mode')
      const path = new URL(request.url).pathname
      if (path === '/api/v2' || path.startsWith('/api/v2/')) {
        const identity=loopbackConfig(config.mode, config.origin, env.WEBAUTHN_RP_ID)
        if (identity && await env.DB.prepare('SELECT id FROM restore_quarantine WHERE id=1').first()) {
          return Response.json({ error: { code: 'restore_quarantined' } }, { status: 503, headers: securityHeaders })
        }
        if (isQueueLivePath(path)) return openQueueLive(request,{db:env.DB,rooms:env.QUEUE_ROOMS,config:identity,context})
        return createIdentityApi(env.DB,identity,standardDiagnostics,
          identity ? queueNotifier(env.DB,env.QUEUE_ROOMS,context) : undefined).fetch(request)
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

import { createApp } from '../../src/api/app'
import { parseConfig } from '../../src/api/security'
import { standardDiagnostics } from '../../src/observability/events'
import { D1BranchRepository } from '../../src/persistence/d1/branches'

interface HarnessEnv { DB: D1Database; APP_MODE: string; APP_ORIGIN: string }

const syntheticActors = new Map([
  ['owner', 'fixture-owner'], ['reception', 'fixture-reception'], ['beta', 'fixture-beta'], ['revoked', 'fixture-revoked'],
])

export default {
  async fetch(request, env) {
    const config = parseConfig(env.APP_MODE, env.APP_ORIGIN)
    const url = new URL(request.url)
    if (config.mode !== 'test' || config.origin !== 'http://127.0.0.1:8792' || url.origin !== config.origin) {
      return new Response(null, { status: 404 })
    }

    if (url.pathname === '/api/_harness/counts' && request.method === 'GET') {
      const branch = url.searchParams.get('branch')
      if (branch !== 'north' && branch !== 'rollback') return new Response(null, { status: 400 })
      const { results } = await env.DB.prepare(`
        SELECT
          (SELECT count(*) FROM command_receipts WHERE business_id = 'alpha' AND branch_id = ?) AS receipts,
          (SELECT count(*) FROM audit_records WHERE business_id = 'alpha' AND branch_id = ?) AS audit,
          (SELECT count(*) FROM outbox WHERE business_id = 'alpha' AND branch_id = ?) AS outbox
      `).bind(branch, branch, branch).all()
      return Response.json(results[0])
    }

    return createApp({
      config,
      branches: new D1BranchRepository(env.DB),
      identity: {
        async authenticate(incoming) {
          const userId = syntheticActors.get(incoming.headers.get('X-Foundation-Test-Actor') ?? '')
          return userId ? Object.freeze({ userId }) : undefined
        },
      },
      diagnostic: standardDiagnostics,
    }).fetch(request)
  },
} satisfies ExportedHandler<HarnessEnv>

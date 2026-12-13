import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { renameBranch, type BranchRepository } from '../application/branches'
import type { IdentityResolver } from '../contracts/identity'
import { VerifiedScope, type Permission } from '../domain/scope'
import type { DiagnosticSink } from '../observability/events'
import { identifierKey, isResourceId, parseRename, securityHeaders, trustedWriteOrigin, type RuntimeConfig } from './security'

type ApiEnv = { Variables: { requestId: string } }
type FailureStatus = 400 | 401 | 403 | 404 | 409 | 413 | 415 | 503

function failure(c: Context<ApiEnv>, status: FailureStatus, code: string) {
  return c.json({ error: { code, requestId: c.var.requestId } }, status)
}

export function createApp(ports: {
  config: RuntimeConfig
  identity: IdentityResolver
  branches: BranchRepository
  diagnostic: DiagnosticSink
}) {
  const app = new Hono<ApiEnv>()
  const branchPath = '/api/private/businesses/:businessId/branches/:branchId'

  app.use('*', async (c, next) => {
    c.set('requestId', crypto.randomUUID())
    for (const [name, value] of Object.entries(securityHeaders)) c.header(name, value)
    c.header('X-Request-Id', c.var.requestId)
    await next()
  })

  async function resolve(c: Context<ApiEnv>, businessId: string, branchId: string, permission: Permission) {
    const principal = await ports.identity.authenticate(c.req.raw)
    if (!principal) return failure(c, 401, 'authentication_required')
    if (!isResourceId(businessId) || !isResourceId(branchId)) return failure(c, 404, 'resource_unavailable')
    const scope = await VerifiedScope.verify(ports.branches, { actorId: principal.userId, businessId, branchId, permission })
    return scope ?? failure(c, 404, 'resource_unavailable')
  }

  app.get('/api/health', c => c.json({ status: 'ok' }))
  app.get(branchPath, async c => {
    const scope = await resolve(c, c.req.param('businessId'), c.req.param('branchId'), 'branch:read')
    if (scope instanceof Response) return scope
    const branch = await ports.branches.read(scope)
    return branch ? c.json(branch) : failure(c, 404, 'resource_unavailable')
  })

  app.post(branchPath + '/settings', bodyLimit({
    maxSize: 2048, onError: c => failure(c, 413, 'request_too_large'),
  }), async c => {
    const principal = await resolve(c, c.req.param('businessId') ?? '', c.req.param('branchId') ?? '', 'branch:manage')
    if (principal instanceof Response) return principal
    if (!trustedWriteOrigin(c.req.raw, ports.config)) return failure(c, 403, 'origin_rejected')
    if (c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return failure(c, 415, 'json_required')
    }
    const key = c.req.header('Idempotency-Key') ?? ''
    const name = parseRename(await c.req.json<unknown>().catch(() => undefined))
    if (!identifierKey(key) || name === undefined) return failure(c, 400, 'invalid_command')
    const result = await renameBranch(ports.branches, principal, key, name)
    switch (result.kind) {
      case 'applied': case 'replayed':
        return c.json(result.branch, 200, { 'Idempotency-Replayed': String(result.kind === 'replayed') })
      case 'conflict':
        return failure(c, 409, 'command_conflict')
      case 'denied':
        return failure(c, 404, 'resource_unavailable')
    }
  })

  app.all('/app', c => failure(c, 401, 'authentication_required'))
  app.all('/app/*', c => failure(c, 401, 'authentication_required'))
  app.notFound(c => failure(c, 404, 'route_unavailable'))
  app.onError((_cause, c) => {
    ports.diagnostic({ event: 'foundation_request_failed', requestId: c.var.requestId })
    return failure(c, 503, 'service_unavailable')
  })
  return app
}

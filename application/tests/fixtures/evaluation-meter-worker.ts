import { createEvaluationWorker } from '../../src/infrastructure/cloudflare/evaluation-worker'
import type { EvaluationBindings } from '../../src/infrastructure/cloudflare/evaluation-policy'
import { QueueInvalidationRoom as Room } from '../../src/infrastructure/cloudflare/queue-room'

const metricHeader = 'X-Test-Evaluation-Metrics'
const empty = () => ({ bindingCalls: 0, statements: 0, rowsRead: 0, rowsWritten: 0 })
type Counts = ReturnType<typeof empty>

function meterD1(db: D1Database, counts: Counts) {
  const statements = new WeakMap<D1PreparedStatement, D1PreparedStatement>()
  function record(result: D1Result<unknown>) {
    if (typeof result.meta.rows_read !== 'number' || typeof result.meta.rows_written !== 'number') {
      throw new Error('Missing Workerd D1 row metadata')
    }
    counts.statements++
    counts.rowsRead += result.meta.rows_read
    counts.rowsWritten += result.meta.rows_written
  }
  function wrap(statement: D1PreparedStatement): D1PreparedStatement {
    const proxy = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      async all<T>() {
        counts.bindingCalls++
        const result = await statement.all<T>()
        record(result)
        return result
      },
      async first<T>() {
        counts.bindingCalls++
        const result = await statement.all<T>()
        record(result)
        return result.results[0] ?? null
      },
      raw() { throw new Error('Unmetered statement') },
      run() { throw new Error('Unmetered statement') },
    } as D1PreparedStatement
    statements.set(proxy, statement)
    return proxy
  }
  return {
    prepare: (sql: string) => wrap(db.prepare(sql)),
    async batch<T>(items: D1PreparedStatement[]) {
      counts.bindingCalls++
      const result = await db.batch<T>(items.map(item => statements.get(item)!))
      result.forEach(record)
      return result
    },
  } as D1Database
}

function withMetrics(response: Response, metrics: unknown) {
  const headers = new Headers(response.headers)
  headers.set(metricHeader, JSON.stringify(metrics))
  return new Response(response.body, { status: response.status, headers, webSocket: response.webSocket })
}

export class QueueInvalidationRoom extends Room {
  private readonly counts: Counts

  constructor(context: DurableObjectState, env: EvaluationBindings) {
    const counts = empty()
    super(context, { ...env, DB: meterD1(env.DB, counts) })
    this.counts = counts
  }

  async fetch(request: Request) {
    const before = { ...this.counts }
    const response = await super.fetch(request)
    return withMetrics(response, {
      bindingCalls: this.counts.bindingCalls - before.bindingCalls,
      statements: this.counts.statements - before.statements,
      rowsRead: this.counts.rowsRead - before.rowsRead,
      rowsWritten: this.counts.rowsWritten - before.rowsWritten,
    })
  }
}

let activeVerifierHook: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined
const cachedHandlers = new Map<string, ReturnType<typeof createEvaluationWorker>>()
function getHandler(externalRequired: boolean) {
  const key = externalRequired ? 'ext' : 'local'
  let handler = cachedHandlers.get(key)
  if (!handler) {
    handler = createEvaluationWorker({
      requireExternalAccess: externalRequired,
      fetchFn: ((input: string | URL | Request, init?: RequestInit) =>
        activeVerifierHook ? activeVerifierHook(input, init) : fetch(input, init)) as typeof fetch,
    })
    cachedHandlers.set(key, handler)
  }
  return handler
}

export default {
  async fetch(request: Parameters<NonNullable<ExportedHandler<EvaluationBindings>['fetch']>>[0],
    env: EvaluationBindings, ctx: ExecutionContext) {
    const workerD1 = empty(), roomD1 = empty()
    let roomRequests = 0, verifierRequests = 0
    const pending: Promise<unknown>[] = []
    const rooms = env.QUEUE_ROOMS!
    const meteredRooms = {
      idFromName: (name: string) => rooms.idFromName(name),
      get: (id: DurableObjectId) => ({
        async fetch(...args: Parameters<Fetcher['fetch']>) {
          roomRequests++
          const response = await rooms.get(id).fetch(...args)
          const metrics = JSON.parse(response.headers.get(metricHeader) ?? 'null') as Counts | null
          if (!metrics) throw new Error('Missing room metrics')
          roomD1.bindingCalls += metrics.bindingCalls
          roomD1.statements += metrics.statements
          roomD1.rowsRead += metrics.rowsRead
          roomD1.rowsWritten += metrics.rowsWritten
          return response
        },
      }),
    } as typeof rooms
    activeVerifierHook = async (input, init) => {
      verifierRequests++
      return fetch(input, init)
    }
    const handler = getHandler(env.EVALUATION_EXTERNAL_ACCESS === 'required')
    const response = await handler.fetch!(request, { ...env, DB: meterD1(env.DB, workerD1), QUEUE_ROOMS: meteredRooms },
      { ...ctx, waitUntil: (promise: Promise<unknown>) => { pending.push(promise) } })
    await Promise.all(pending)
    return withMetrics(response, { workerD1, roomD1, roomRequests, verifierRequests })
  },
}

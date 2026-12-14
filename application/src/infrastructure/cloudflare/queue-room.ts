import { DurableObject } from 'cloudflare:workers'
import { subscriptionEndedCode, subscriptionRefreshCode, type QueueCursor } from '../../contracts/realtime'
import { Store } from '../../persistence/d1/store'
import { digest } from '../../identity/protocol'
import { attachment, queueSocketExpiry, revalidateSubscriptions, type RoomSubscription } from './queue-subscriptions'

function isCursor(value: unknown): value is QueueCursor {
  return typeof value === 'object' && value !== null &&
    'restoreEpoch' in value && typeof value.restoreEpoch === 'string' && value.restoreEpoch.length <= 100 &&
    'eventVersion' in value && typeof value.eventVersion === 'number' &&
    Number.isSafeInteger(value.eventVersion) && value.eventVersion > 0
}

/** This room accepts only trusted worker subrequests and carries no customer data. */
export class QueueInvalidationRoom extends DurableObject<{
  DB: D1Database; APP_MODE?: string; EVALUATION_ENABLED?: string; EVALUATION_SUSPENDED?: string;
  EVALUATION_ACCESS_SECRET?: string
}> {
  private readonly connectAttempts: number[] = []

  private get evaluationDisabled() {
    return this.env.EVALUATION_SUSPENDED === 'true' || (this.env.APP_MODE === 'evaluation' &&
      (this.env.EVALUATION_ENABLED !== 'true' || !this.env.EVALUATION_ACCESS_SECRET))
  }

  private evaluationDigest() {
    return this.env.APP_MODE === 'evaluation' ? digest(this.env.EVALUATION_ACCESS_SECRET?.trim() ?? '') : undefined
  }

  private roomRateLimit(header: string | null): number {
    const parsed = Number(header)
    return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 1000 ? parsed : 30
  }

  private async closeAllForSuspension(): Promise<number> {
    let closed = 0
    for (const { socket } of this.activeSockets()) {
      socket.close(subscriptionRefreshCode, 'Evaluation suspended')
      closed++
    }
    return closed
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.origin !== 'https://queue.internal') return new Response(null, { status: 404 })
    const path = url.pathname
    if (path === '/suspend' && request.method === 'POST') {
      const closed = await this.closeAllForSuspension()
      return new Response(null, { status: 204, headers: { 'X-Queue-Closed': String(closed) } })
    }
    if (this.evaluationDisabled) {
      await this.closeAllForSuspension()
      return new Response(null, { status: 503 })
    }
    if (path === '/connect' && request.method === 'GET' && request.headers.get('Upgrade') === 'websocket') {
      const now = Date.now()
      const cutoff = now - 60_000
      while (this.connectAttempts.length > 0 && this.connectAttempts[0]! <= cutoff) this.connectAttempts.shift()
      if (this.connectAttempts.length >= this.roomRateLimit(request.headers.get('X-Queue-Room-Rate-Limit'))) {
        return new Response(null, { status: 429 })
      }
      this.connectAttempts.push(now)
      const subscription = attachment(this.connectionHeaders(request.headers))
      if (!subscription || Boolean(subscription.evaluation) !== (this.env.APP_MODE === 'evaluation')) {
        return new Response(null, { status: 400 })
      }
      // Serialize room admission with incoming revocation notifications. D1
      // still decides authority and every subsequent publish rechecks it.
      return this.ctx.blockConcurrencyWhile(async () => {
        const [checked] = await revalidateSubscriptions(new Store(this.env.DB), subscription, [subscription],
          await this.evaluationDigest())
        if (checked?.state !== 'active') return new Response(null, { status: 404 })
        subscription.expires = Math.min(subscription.expires, checked.guestExpires ?? Infinity,
          checked.evaluationExpires ?? Infinity)
        if (subscription.expires <= Date.now()) return new Response(null, { status: 404 })
        if (this.activeSockets().length >= 64) return new Response(null, { status: 429 })
        const pair = new WebSocketPair()
        this.ctx.acceptWebSocket(pair[1])
        pair[1].serializeAttachment(subscription)
        await this.scheduleExpiry()
        pair[1].send(JSON.stringify({ kind: 'ready' }))
        return new Response(null, { status: 101, webSocket: pair[0], headers: { 'Sec-WebSocket-Protocol': 'queue-v1' } })
      })
    }
    if (path === '/revalidate' && request.method === 'POST') {
      const sockets = this.activeSockets()
      if (!sockets.length) return new Response(null, { status: 204, headers: { 'X-Queue-Revalidated': '0' } })
      const { closed } = await this.revalidateSockets(sockets)
      return new Response(null, { status: 204, headers: { 'X-Queue-Revalidated': String(closed) } })
    }
    if (path !== '/publish' || request.method !== 'POST') return new Response(null, { status: 404 })
    const cursor: unknown = await request.json().catch(() => undefined)
    if (!isCursor(cursor)) return new Response(null, { status: 400 })
    const message = JSON.stringify({ kind: 'invalidate', cursor })
    let recipients = 0
    const sockets = this.activeSockets()
    if (!sockets.length) return new Response(null, { status: 204, headers: { 'X-Queue-Recipients': '0' } })
    const { active } = await this.revalidateSockets(sockets)
    for (const socket of active) {
      try { socket.send(message); recipients++ }
      catch { socket.close(1011, 'Reconnect') }
    }
    return new Response(null, { status: 204,headers:{'X-Queue-Recipients':String(recipients)} })
  }

  private async revalidateSockets(sockets: ReturnType<QueueInvalidationRoom['activeSockets']>) {
    const target = sockets[0]!.subscription
    const state = await revalidateSubscriptions(new Store(this.env.DB), target, sockets.map(entry => entry.subscription),
      await this.evaluationDigest())
    const byIndex = new Map(state.map(row => [row.index, row.state]))
    const active: WebSocket[] = []
    let closed = 0
    for (const [index, { socket, subscription }] of sockets.entries()) {
      if (socket.readyState !== WebSocket.OPEN) continue
      const scope = byIndex.get(index)
      if (subscription.expires <= Date.now() || scope !== 'active' ||
          subscription.businessId !== target.businessId || subscription.laneId !== target.laneId) {
        socket.close(scope === 'ended' ? subscriptionEndedCode : subscriptionRefreshCode, 'Refresh subscription')
        closed++
        continue
      }
      active.push(socket)
    }
    return { active, closed }
  }

  private connectionHeaders(headers: Headers) {
    const sessionId = headers.get('X-Queue-Evaluation-Session')
    const externalExpiry = headers.get('X-Queue-External-Access-Expiry')
    return {
      businessId: headers.get('X-Queue-Business'),
      laneId: headers.get('X-Queue-Lane'),
      kind: headers.get('X-Queue-Audience'),
      entryId: headers.get('X-Queue-Entry'),
      digest: headers.get('X-Queue-Digest'),
      authMode: headers.get('X-Queue-Auth-Mode') ?? 'legacy',
      visitKind: headers.get('X-Queue-Visit-Kind'),
      visitId: headers.get('X-Queue-Visit-Id'),
      evaluation: sessionId === null ? undefined : {
        sessionId, generation: Number(headers.get('X-Queue-Evaluation-Generation')),
      },
      expires: Math.min(queueSocketExpiry(Date.now()), externalExpiry === null ? Infinity : Number(externalExpiry)),
    }
  }

  private activeSockets(): { socket: WebSocket; subscription: RoomSubscription }[] {
    const now = Date.now()
    return this.ctx.getWebSockets().flatMap(socket => {
      if (socket.readyState !== WebSocket.OPEN) return []
      const subscription = attachment(socket.deserializeAttachment())
      if (subscription && subscription.expires > now &&
          Boolean(subscription.evaluation) === (this.env.APP_MODE === 'evaluation')) return [{ socket, subscription }]
      socket.close(subscriptionRefreshCode, 'Refresh subscription')
      return []
    })
  }

  private async scheduleExpiry() {
    const next = Math.min(...this.activeSockets().map(item => item.subscription.expires))
    if (!Number.isFinite(next)) return
    const scheduled = await this.ctx.storage.getAlarm()
    if (scheduled === null || next < scheduled) await this.ctx.storage.setAlarm(next)
  }

  async alarm(): Promise<void> {
    if (this.evaluationDisabled) {
      await this.closeAllForSuspension()
      return
    }
    await this.scheduleExpiry()
    if (this.env.APP_MODE === 'evaluation') {
      const sockets = this.activeSockets()
      if (sockets.length) await this.revalidateSockets(sockets)
    }
  }

  webSocketMessage(socket: WebSocket): void {
    if (this.evaluationDisabled) {
      void this.closeAllForSuspension()
      return
    }
    socket.close(1008, 'Receive-only subscription')
  }

  webSocketClose(socket: WebSocket, code: number): void {
    if (code !== 1006) socket.close()
  }

  webSocketError(socket: WebSocket): void { socket.close(1011, 'Reconnect') }
}

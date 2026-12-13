import { DurableObject } from 'cloudflare:workers'
import type { QueueCursor } from '../../contracts/realtime'

const socketLifetime = 5 * 60_000

function isCursor(value: unknown): value is QueueCursor {
  return typeof value === 'object' && value !== null &&
    'restoreEpoch' in value && typeof value.restoreEpoch === 'string' && value.restoreEpoch.length <= 100 &&
    'eventVersion' in value && typeof value.eventVersion === 'number' &&
    Number.isSafeInteger(value.eventVersion) && value.eventVersion > 0
}

/** This room accepts only trusted worker subrequests and carries no customer data. */
export class QueueInvalidationRoom extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname
    if (path === '/connect' && request.method === 'GET' && request.headers.get('Upgrade') === 'websocket') {
      const sockets = this.activeSockets()
      if (sockets.length >= 64) return new Response(null, { status: 429 })
      const pair = new WebSocketPair()
      this.ctx.acceptWebSocket(pair[1])
      pair[1].serializeAttachment({ expires: Date.now() + socketLifetime })
      pair[1].send(JSON.stringify({ kind: 'ready' }))
      return new Response(null, { status: 101, webSocket: pair[0], headers: { 'Sec-WebSocket-Protocol': 'queue-v1' } })
    }
    if (path !== '/publish' || request.method !== 'POST') return new Response(null, { status: 404 })
    const cursor: unknown = await request.json().catch(() => undefined)
    if (!isCursor(cursor)) return new Response(null, { status: 400 })
    const message = JSON.stringify({ kind: 'invalidate', cursor })
    let recipients=0
    for (const socket of this.activeSockets()) {
      try { socket.send(message);recipients++ }
      catch { socket.close(1011, 'Reconnect') }
    }
    return new Response(null, { status: 204,headers:{'X-Queue-Recipients':String(recipients)} })
  }

  private activeSockets() {
    const now = Date.now()
    return this.ctx.getWebSockets().filter(socket => {
      const attachment = socket.deserializeAttachment() as { expires: number } | null
      if (attachment && attachment.expires > now && socket.readyState === WebSocket.OPEN) return true
      if (socket.readyState === WebSocket.OPEN) socket.close(1000, 'Refresh subscription')
      return false
    })
  }

  webSocketMessage(socket: WebSocket): void { socket.close(1008, 'Receive-only subscription') }

  webSocketClose(socket: WebSocket, code: number): void {
    if (code !== 1006) socket.close()
  }

  webSocketError(socket: WebSocket): void { socket.close(1011, 'Reconnect') }
}

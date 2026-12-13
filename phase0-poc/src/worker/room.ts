import { DurableObject } from 'cloudflare:workers'

export class QueueRoom extends DurableObject {
  private readonly sql

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec('CREATE TABLE IF NOT EXISTS watermark (id INTEGER PRIMARY KEY, version INTEGER NOT NULL)')
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (pathname !== '/socket' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response(null, { status: 426 })
    }
    if (this.ctx.getWebSockets().length >= 24) return new Response(null, { status: 503 })

    const pair = new WebSocketPair()
    this.ctx.acceptWebSocket(pair[1])
    return new Response(null, { status: 101, webSocket: pair[0] })
  }

  publish(version: number): void {
    const newWatermark = this.sql.exec(
      `INSERT INTO watermark VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version
       WHERE excluded.version > watermark.version RETURNING version`, version,
    ).toArray()
    if (!newWatermark.length) return

    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(JSON.stringify({ type: 'invalidate', version }))
      } catch {
        // A client that misses this hint can retrieve its authoritative snapshot.
      }
    }
  }

  webSocketMessage(socket: WebSocket): void {
    socket.close(1008, 'Read-only connection')
  }
}

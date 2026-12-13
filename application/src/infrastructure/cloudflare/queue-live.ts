import { isResourceId, securityHeaders } from '../../api/security'
import { publishedBusiness } from '../../business/booking'
import { publicSlug } from '../../business/profile'
import { queueGuestTarget, type QueueNotifier } from '../../business/queue'
import { publicWaitingTarget } from '../../business/waiting-display'
import type { LocalIdentityConfig } from '../../identity/protocol'
import { query, Store } from '../../persistence/d1/store'
import type { QueueInvalidationRoom } from './queue-room'

type Rooms = DurableObjectNamespace<QueueInvalidationRoom>
type DeliveryTarget = { businessId: string; laneId: string }
const guestPath = /^\/api\/v2\/guest\/queue\/([a-z0-9-]{1,64})\/live$/
const publicPath = /^\/api\/v2\/public\/([a-z0-9-]{1,64})\/waiting\/([a-z0-9-]{1,64})\/live$/

export function isQueueLivePath(path: string) {
  return guestPath.test(path) || publicPath.test(path)
}

function stub(rooms: Rooms, target: DeliveryTarget) {
  return rooms.get(rooms.idFromName(target.businessId + ':' + target.laneId))
}

function unavailable(status = 404) {
  return new Response(null, { status, headers: securityHeaders })
}

export async function openQueueLive(request: Request, options: {
  db: D1Database; rooms?: Rooms; config?: LocalIdentityConfig; context: ExecutionContext
}) {
  const url = new URL(request.url)
  if (!options.config || !options.rooms || request.method !== 'GET' ||
      url.origin !== options.config.origin || request.headers.get('Origin') !== url.origin ||
      request.headers.get('Sec-Fetch-Site') === 'cross-site' || url.search ||
      request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return unavailable()
  const offered = (request.headers.get('Sec-WebSocket-Protocol') ?? '').split(',').map(value => value.trim())
  if (offered[0] !== 'queue-v1') return unavailable()
  const guest = guestPath.exec(url.pathname)
  const display = publicPath.exec(url.pathname)
  const store = new Store(options.db)
  try {
    let target: DeliveryTarget | undefined
    if (guest && offered.length === 2 && offered[1]?.startsWith('pass.') && isResourceId(guest[1]!)) {
      target = await queueGuestTarget(store, guest[1]!, offered[1].slice(5))
    }
    if (display && offered.length === 1 && isResourceId(display[2]!)) {
      const business = await publishedBusiness(store, publicSlug(display[1]!))
      target = await publicWaitingTarget(store, business, display[2]!)
    }
    if (!target) return unavailable()
    const response = await stub(options.rooms, target).fetch('https://queue.internal/connect', {
      headers: { Upgrade: 'websocket' },
    })
    if (response.status === 101) options.context.waitUntil(publishLane(options.db, options.rooms, target).catch(() => undefined))
    return response
  } catch { return unavailable() }
}

export function queueNotifier(db: D1Database, rooms: Rooms | undefined, context: ExecutionContext): QueueNotifier | undefined {
  if (!rooms) return
  return (businessId, lanes) => {
    context.waitUntil(Promise.allSettled([...new Set(lanes)].slice(0, 2).map(laneId => publishLane(db, rooms, { businessId, laneId }))))
  }
}

async function publishLane(db: D1Database, rooms: Rooms, target: DeliveryTarget) {
  const { businessId, laneId } = target
  const store = new Store(db)
  const cursor = await store.first<{ restoreEpoch: string; eventVersion: number }>(query(
    'SELECT q.epoch AS restoreEpoch,q.event_version AS eventVersion FROM queue_lanes q' +
    ' WHERE q.business_id=? AND q.id=? AND EXISTS(SELECT 1 FROM queue_outbox e WHERE' +
    ' e.business_id=q.business_id AND e.lane_id=q.id AND e.epoch=q.epoch AND e.delivered_at IS NULL)',
    businessId, laneId))
  if (!cursor) return
  const result = await stub(rooms, target).fetch('https://queue.internal/publish', {
    method: 'POST', body: JSON.stringify(cursor),
  })
  if (!result.ok) return
  // One hint covers the committed cursor. Limit maintenance writes and preserve later events.
  await store.batch([query(
    'UPDATE queue_outbox SET delivered_at=? WHERE business_id=? AND lane_id=? AND epoch=? AND delivered_at IS NULL' +
    ' AND event_version IN (SELECT event_version FROM queue_outbox WHERE business_id=? AND lane_id=? AND epoch=?' +
    ' AND event_version<=? AND delivered_at IS NULL ORDER BY event_version DESC LIMIT 32)',
    Date.now(), businessId, laneId, cursor.restoreEpoch, businessId, laneId, cursor.restoreEpoch, cursor.eventVersion)])
}

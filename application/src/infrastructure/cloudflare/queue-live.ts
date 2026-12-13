import { isResourceId, securityHeaders } from '../../api/security'
import { publishedBusiness } from '../../business/booking'
import { publicSlug } from '../../business/profile'
import { queueGuestTarget, type QueueNotifier } from '../../business/queue'
import { publicWaitingTarget } from '../../business/waiting-display'
import { digest, type LocalIdentityConfig } from '../../identity/protocol'
import { query, Store } from '../../persistence/d1/store'
import type { QueueInvalidationRoom } from './queue-room'
import { localAdmission, type AdmissionVerifier } from '../../api/public-admission'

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
  db: D1Database; rooms?: Rooms; config?: LocalIdentityConfig; context: ExecutionContext; admission?: AdmissionVerifier
}) {
  const url = new URL(request.url)
  if (!options.config || !options.rooms || request.method !== 'GET' ||
      url.origin !== options.config.origin || request.headers.get('Origin') !== url.origin ||
      request.headers.get('Sec-Fetch-Site') === 'cross-site' || url.search ||
      request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return unavailable()
  const offered = (request.headers.get('Sec-WebSocket-Protocol') ?? '').split(',').map(value => value.trim())
  if (offered[0] !== 'queue-v1') return unavailable()
  if (!await (options.admission ?? localAdmission).allows('socket',request)) return unavailable(429)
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
    const headers = new Headers({
      Upgrade: 'websocket',
      'X-Queue-Business': target.businessId,
      'X-Queue-Lane': target.laneId,
      'X-Queue-Audience': guest ? 'guest' : 'public',
    })
    if (guest) {
      headers.set('X-Queue-Entry', guest[1]!)
      headers.set('X-Queue-Digest', await digest(offered[1]!.slice(5)))
    }
    const response = await stub(options.rooms, target).fetch('https://queue.internal/connect', {
      headers,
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
    ' LEFT JOIN queue_publication_watermarks w ON w.business_id=q.business_id AND w.lane_id=q.id AND w.epoch=q.epoch'+
    ' WHERE q.business_id=? AND q.id=? AND q.event_version>coalesce(w.sent_version,0)',
    businessId, laneId))
  if (!cursor) return
  const result = await stub(rooms, target).fetch('https://queue.internal/publish', {
    method: 'POST', body: JSON.stringify(cursor),
  })
  if (!result.ok || Number(result.headers.get('X-Queue-Recipients'))<1) return
  // A monotone lane watermark acknowledges the whole prefix with one upsert.
  await store.batch([query(
    'INSERT INTO queue_publication_watermarks SELECT business_id,id,epoch,?,? FROM queue_lanes'+
    ' WHERE business_id=? AND id=? AND epoch=? AND event_version>=?'+
    ' ON CONFLICT(business_id,lane_id) DO UPDATE SET epoch=excluded.epoch,sent_version=excluded.sent_version,'+
    ' acknowledged_at=excluded.acknowledged_at WHERE epoch<>excluded.epoch OR sent_version<excluded.sent_version',
    cursor.eventVersion,Date.now(),businessId,laneId,cursor.restoreEpoch,cursor.eventVersion)])
}

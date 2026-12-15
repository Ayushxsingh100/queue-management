import { isResourceId, securityHeaders } from '../../api/security'
import { publishedBusiness } from '../../business/booking'
import { candidateSocketTarget, type GuestVisit } from '../../business/candidate-guest-access'
import { publicSlug } from '../../business/profile'
import { queueGuestTarget, type QueueNotifier } from '../../business/queue'
import { publicWaitingTarget } from '../../business/waiting-display'
import { digest, type LocalIdentityConfig } from '../../identity/protocol'
import { Store } from '../../persistence/d1/store'
import { query } from '../../persistence/d1/store'
import type { QueueInvalidationRoom } from './queue-room'
import type { EvaluationSocketAuthority } from './queue-subscriptions'
import { localAdmission, type AdmissionVerifier } from '../../api/public-admission'

type Rooms = DurableObjectNamespace<QueueInvalidationRoom>
type DeliveryTarget = { businessId: string; laneId: string; entryId?: string }
const guestPath = /^\/api\/v2\/guest\/queue\/([a-z0-9-]{1,64})\/live$/
const publicPath = /^\/api\/v2\/public\/([a-z0-9-]{1,64})\/waiting\/([a-z0-9-]{1,64})\/live$/
const candidateQueuePath = /^\/api\/v2\/guest-access\/queue\/([a-z0-9-]{1,64})\/live$/
const candidateAppointmentQueuePath = /^\/api\/v2\/guest-access\/appointment\/([a-z0-9-]{1,64})\/queue\/([a-z0-9-]{1,64})\/live$/

export function isQueueLivePath(path: string, candidate = false) {
  return guestPath.test(path) || publicPath.test(path) ||
    (candidate && (candidateQueuePath.test(path) || candidateAppointmentQueuePath.test(path)))
}

function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx < 0) continue
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim())
  }
  return undefined
}

function stub(rooms: Rooms, target: DeliveryTarget) {
  return rooms.get(rooms.idFromName(target.businessId + ':' + target.laneId))
}

function unavailable(status = 404) {
  return new Response(null, { status, headers: securityHeaders })
}

export async function openQueueLive(request: Request, options: {
  db: D1Database; rooms?: Rooms; config?: LocalIdentityConfig; context: ExecutionContext; admission?: AdmissionVerifier; candidate?: boolean; roomRateLimit?: number
  evaluation?: EvaluationSocketAuthority
  evaluationAccessExpiry?: number
}) {
  const url = new URL(request.url)
  if (!options.config || !options.rooms || request.method !== 'GET' ||
      url.origin !== options.config.origin || request.headers.get('Origin') !== url.origin ||
      request.headers.get('Sec-Fetch-Site') === 'cross-site' || url.search ||
      request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return unavailable()
  const offered = (request.headers.get('Sec-WebSocket-Protocol') ?? '').split(',').map(value => value.trim())
  if (offered[0] !== 'queue-v1') return unavailable()
  if (!await (options.admission ?? localAdmission).allows('socket', request)) return unavailable(429)
  const guest = guestPath.exec(url.pathname)
  const display = publicPath.exec(url.pathname)
  const candQueue = options.candidate ? candidateQueuePath.exec(url.pathname) : null
  const candApptQueue = options.candidate ? candidateAppointmentQueuePath.exec(url.pathname) : null
  const store = new Store(options.db)
  try {
    let target: DeliveryTarget | undefined
    let authMode: 'legacy' | 'candidate' = 'legacy'
    let visitKind: GuestVisit | undefined
    let visitId: string | undefined
    let secret: string | undefined
    if (guest && offered.length === 2 && offered[1]?.startsWith('pass.') && isResourceId(guest[1]!)) {
      secret = offered[1].slice(5)
      target = await queueGuestTarget(store, guest[1]!, secret)
      if (target) target = { ...target, entryId: guest[1]! }
    } else if (candQueue && offered.length === 1 && isResourceId(candQueue[1]!)) {
      authMode = 'candidate'
      visitKind = 'queue'
      visitId = candQueue[1]!
      secret = readCookie(request.headers.get('Cookie'), `__Host-queue_guest_queue_${visitId}`)
      target = await candidateSocketTarget(store, 'queue', visitId, secret)
    } else if (candApptQueue && offered.length === 1 && isResourceId(candApptQueue[1]!) && isResourceId(candApptQueue[2]!)) {
      authMode = 'candidate'
      visitKind = 'appointment'
      visitId = candApptQueue[1]!
      secret = readCookie(request.headers.get('Cookie'), `__Host-queue_guest_appointment_${visitId}`)
      target = await candidateSocketTarget(store, 'appointment', visitId, secret, candApptQueue[2]!)
    } else if (display && offered.length === 1 && isResourceId(display[2]!)) {
      const business = await publishedBusiness(store, publicSlug(display[1]!))
      target = await publicWaitingTarget(store, business, display[2]!)
    }
    if (!target) return unavailable()
    const isGuestAudience = Boolean(guest || candQueue || candApptQueue)
    const headers = new Headers({
      Upgrade: 'websocket',
      'X-Queue-Business': target.businessId,
      'X-Queue-Lane': target.laneId,
      'X-Queue-Audience': isGuestAudience ? 'guest' : 'public',
    })
    if (isGuestAudience && target.entryId && secret) {
      headers.set('X-Queue-Entry', target.entryId)
      headers.set('X-Queue-Digest', await digest(secret))
      headers.set('X-Queue-Auth-Mode', authMode)
      if (authMode === 'candidate' && visitKind && visitId) {
        headers.set('X-Queue-Visit-Kind', visitKind)
        headers.set('X-Queue-Visit-Id', visitId)
      }
    }
    if (typeof options.roomRateLimit === 'number') {
      headers.set('X-Queue-Room-Rate-Limit', String(options.roomRateLimit))
    }
    if (options.evaluation) {
      headers.set('X-Queue-Evaluation-Session', options.evaluation.sessionId)
      headers.set('X-Queue-Evaluation-Generation', String(options.evaluation.generation))
      if (options.evaluationAccessExpiry !== undefined) {
        headers.set('X-Queue-External-Access-Expiry', String(options.evaluationAccessExpiry))
      }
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
  return (businessId, lanes, forceRevalidate = false) => {
    context.waitUntil(Promise.allSettled([...new Set(lanes)].slice(0, 8).map(laneId =>
      publishLane(db, rooms, { businessId, laneId }, forceRevalidate))))
  }
}

export async function revalidateEvaluationRooms(db: D1Database, rooms: Rooms | undefined): Promise<void> {
  if (!rooms || typeof rooms.idFromName !== 'function') return
  const store = new Store(db)
  // Leave headroom under the Workers Free subrequest ceiling. Room expiry and
  // publish-time validation cover delivery failures and any lanes beyond this cap.
  const lanes = await store.list<{ business_id: string; id: string }>(
    query('SELECT business_id, id FROM queue_lanes ORDER BY business_id,id LIMIT 32'),
  )
  await Promise.allSettled(lanes.map(lane =>
    stub(rooms, { businessId: lane.business_id, laneId: lane.id }).fetch('https://queue.internal/revalidate', { method: 'POST' })))
}

async function publishLane(db: D1Database, rooms: Rooms, target: DeliveryTarget, forceRevalidate = false) {
  const { businessId, laneId } = target
  const store = new Store(db)
  const cursor = await store.first<{ restoreEpoch: string; eventVersion: number }>(query(
    'SELECT q.epoch AS restoreEpoch,q.event_version AS eventVersion FROM queue_lanes q' +
    ' LEFT JOIN queue_publication_watermarks w ON w.business_id=q.business_id AND w.lane_id=q.id AND w.epoch=q.epoch' +
    ' WHERE q.business_id=? AND q.id=? AND q.event_version>coalesce(w.sent_version,0)',
    businessId, laneId))
  if (!cursor) {
    if (forceRevalidate) await stub(rooms, target).fetch('https://queue.internal/revalidate', { method: 'POST' })
    return
  }
  const result = await stub(rooms, target).fetch('https://queue.internal/publish', {
    method: 'POST', body: JSON.stringify(cursor),
  })
  if (!result.ok || Number(result.headers.get('X-Queue-Recipients')) < 1) return
  // A monotone lane watermark acknowledges the whole prefix with one upsert.
  await store.batch([query(
    'INSERT INTO queue_publication_watermarks SELECT business_id,id,epoch,?,? FROM queue_lanes' +
    ' WHERE business_id=? AND id=? AND epoch=? AND event_version>=?' +
    ' ON CONFLICT(business_id,lane_id) DO UPDATE SET epoch=excluded.epoch,sent_version=excluded.sent_version,' +
    ' acknowledged_at=excluded.acknowledged_at WHERE epoch<>excluded.epoch OR sent_version<excluded.sent_version',
    cursor.eventVersion, Date.now(), businessId, laneId, cursor.restoreEpoch, cursor.eventVersion)])
}

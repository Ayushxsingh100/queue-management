import { isResourceId } from '../../api/security'
import { DB_NOW } from '../../identity/authority'
import { DAY, MINUTE, validSecret } from '../../identity/protocol'
import { query, type Store } from '../../persistence/d1/store'

export type RoomTarget = Readonly<{ businessId: string; laneId: string }>
export type RoomAudience = Readonly<{ kind: 'public' }> |
  Readonly<{ kind: 'guest'; entryId: string; digest: string }>
export type RoomSubscription = RoomTarget & RoomAudience & { expires: number }

export function attachment(value: unknown): RoomSubscription | undefined {
  if (!value || typeof value !== 'object' ||
      !('businessId' in value) || typeof value.businessId !== 'string' || !isResourceId(value.businessId) ||
      !('laneId' in value) || typeof value.laneId !== 'string' || !isResourceId(value.laneId) ||
      !('expires' in value) || typeof value.expires !== 'number' || !Number.isSafeInteger(value.expires) ||
      !('kind' in value)) return
  const base = { businessId: value.businessId, laneId: value.laneId, expires: value.expires }
  if (value.kind === 'public') return { ...base, kind: value.kind }
  if (value.kind === 'guest' && 'entryId' in value && typeof value.entryId === 'string' && isResourceId(value.entryId) &&
      'digest' in value && validSecret(value.digest)) return { ...base, kind: value.kind, entryId: value.entryId, digest: value.digest }
}

export function queueSocketExpiry(now: number) {
  // Group alarms per minute. A subscription has between four and five minutes of life.
  return Math.floor(now / MINUTE) * MINUTE + 5 * MINUTE
}

export type SubscriptionState = 'active' | 'detached' | 'ended'

export async function revalidateSubscriptions(store: Store, target: RoomTarget, audiences: readonly RoomAudience[]) {
  const bounded = audiences.slice(0, 64)
  return store.list<{ index: number; state: SubscriptionState; guestExpires: number | null }>(query(`
    WITH lane AS (
      SELECT l.business_id,l.id,l.branch_id,p.published,coalesce(d.enabled,0) AS display_enabled
      FROM queue_lanes l
      JOIN businesses b ON b.id=l.business_id AND b.status='active'
      JOIN operation_branches o ON o.business_id=l.business_id AND o.id=l.branch_id AND o.active=1
      JOIN business_profiles p ON p.business_id=l.business_id
      LEFT JOIN queue_waiting_displays d ON d.business_id=l.business_id AND d.lane_id=l.id
      WHERE l.business_id=? AND l.id=? AND NOT EXISTS(SELECT 1 FROM restore_quarantine)
    )
    SELECT CAST(request.key AS INTEGER) AS "index",
      CASE
        WHEN json_extract(request.value,'$.kind')='public' THEN
          CASE WHEN lane.published=1 AND lane.display_enabled=1 THEN 'active' ELSE 'detached' END
        WHEN e.id IS NULL OR e.joined_at<=${DB_NOW}-? THEN 'detached'
        WHEN e.status IN ('cancelled','completed','no-show') THEN 'ended'
        WHEN e.lane_id=lane.id AND e.branch_id=lane.branch_id THEN 'active'
        ELSE 'detached'
      END AS state,
      e.joined_at+? AS guestExpires
    FROM lane CROSS JOIN json_each(?) request
    LEFT JOIN queue_entries e
      ON e.business_id=lane.business_id AND e.id=json_extract(request.value,'$.entryId')
      AND e.guest_digest=json_extract(request.value,'$.digest')
  `,target.businessId,target.laneId,7*DAY,7*DAY,JSON.stringify(bounded)))
}

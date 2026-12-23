import { isResourceId } from '../../api/security'
import { directAppointmentProof, independentQueueProof } from '../../business/guest-provenance'
import { DB_NOW } from '../../identity/authority'
import { DAY, MINUTE, validSecret } from '../../identity/protocol'
import { query, type Query, type Store } from '../../persistence/d1/store'

export type RoomTarget = Readonly<{ businessId: string; laneId: string }>
export type RoomAudience = Readonly<{ kind: 'public' }> |
  Readonly<{
    kind: 'guest'
    entryId: string
    digest: string
    authMode?: 'legacy' | 'candidate'
    visitKind?: 'appointment' | 'queue'
    visitId?: string
  }>
export type EvaluationSocketAuthority = Readonly<{ sessionId: string; generation: number }>
type ScopedAudience = RoomAudience & { evaluation?: EvaluationSocketAuthority }
export type RoomSubscription = RoomTarget & ScopedAudience & { expires: number }

export function attachment(value: unknown): RoomSubscription | undefined {
  if (!value || typeof value !== 'object' ||
      !('businessId' in value) || typeof value.businessId !== 'string' || !isResourceId(value.businessId) ||
      !('laneId' in value) || typeof value.laneId !== 'string' || !isResourceId(value.laneId) ||
      !('expires' in value) || typeof value.expires !== 'number' || !Number.isSafeInteger(value.expires) ||
      !('kind' in value)) return
  let evaluation: EvaluationSocketAuthority | undefined
  if ('evaluation' in value && value.evaluation !== undefined) {
    const authority = value.evaluation
    if (!authority || typeof authority !== 'object' ||
        !('sessionId' in authority) || typeof authority.sessionId !== 'string' || !isResourceId(authority.sessionId) ||
        !('generation' in authority) || typeof authority.generation !== 'number' ||
        !Number.isSafeInteger(authority.generation) || authority.generation < 1) return
    evaluation = { sessionId: authority.sessionId, generation: authority.generation }
  }
  const base = { businessId: value.businessId, laneId: value.laneId, expires: value.expires, evaluation }
  if (value.kind === 'public') return { ...base, kind: value.kind }
  if (value.kind === 'guest' && 'entryId' in value && typeof value.entryId === 'string' && isResourceId(value.entryId) &&
      'digest' in value && validSecret(value.digest)) {
    const authMode = 'authMode' in value && value.authMode === 'candidate' ? 'candidate' as const : 'legacy' as const
    if (authMode === 'legacy') return { ...base, kind: value.kind, entryId: value.entryId, digest: value.digest, authMode }
    if ('visitKind' in value && (value.visitKind === 'appointment' || value.visitKind === 'queue') &&
        'visitId' in value && typeof value.visitId === 'string' && isResourceId(value.visitId)) {
      return { ...base, kind: value.kind, entryId: value.entryId, digest: value.digest, authMode, visitKind: value.visitKind, visitId: value.visitId }
    }
  }
}

export function queueSocketExpiry(now: number) {
  // Group alarms per minute. A subscription has between four and five minutes of life.
  return Math.floor(now / MINUTE) * MINUTE + 5 * MINUTE
}

export type SubscriptionState = 'active' | 'detached' | 'ended'

export async function revalidateSubscriptions(
  store: Store, target: RoomTarget, audiences: readonly ScopedAudience[], evaluationDigest?: string,
) {
  const bounded = audiences.slice(0, 64)
  const evaluationGuard = evaluationDigest === undefined ? '' : `
        WHEN NOT EXISTS(
          SELECT 1 FROM evaluation_sessions s JOIN evaluation_activation c
            ON c.singleton=1 AND c.suspended=0
            AND c.generation=s.activation_generation AND c.access_secret_digest=s.access_secret_digest
          WHERE s.session_id=json_extract(request.value,'$.evaluation.sessionId')
            AND s.activation_generation=json_extract(request.value,'$.evaluation.generation')
            AND s.access_secret_digest=? AND s.revoked_at IS NULL AND s.expires_at>${DB_NOW}
        ) THEN 'detached'`
  const evaluationExpiry = evaluationDigest === undefined ? 'NULL' : `(
    SELECT s.expires_at FROM evaluation_sessions s
    WHERE s.session_id=json_extract(request.value,'$.evaluation.sessionId')
  )`
  const q: Query = query(`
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
      CASE${evaluationGuard}
        WHEN json_extract(request.value,'$.kind')='public' THEN
          CASE WHEN lane.published=1 AND lane.display_enabled=1 THEN 'active' ELSE 'detached' END
        WHEN e.id IS NULL OR e.joined_at<=${DB_NOW}-? THEN 'detached'
        WHEN coalesce(json_extract(request.value,'$.authMode'),'legacy')='legacy' AND (
          NOT (${independentQueueProof}) OR EXISTS(
            SELECT 1 FROM guest_credential_states gs WHERE gs.business_id=lane.business_id
              AND (gs.legacy_proof_revoked=1 OR gs.fully_revoked=1)
              AND ((gs.kind='queue' AND gs.visit_id=e.id)
                OR (e.appointment_id IS NOT NULL AND gs.kind='appointment' AND gs.visit_id=e.appointment_id))
          )
          OR EXISTS(
            SELECT 1 FROM guest_credential_families gf WHERE gf.business_id=lane.business_id
              AND (gf.legacy_proof_revoked=1 OR gf.fully_revoked=1)
              AND gf.family_kind=CASE WHEN e.appointment_id IS NOT NULL THEN 'appointment' ELSE 'queue' END
              AND gf.family_visit_id=coalesce(e.appointment_id,e.id)
          )
        ) THEN 'detached'
        WHEN coalesce(json_extract(request.value,'$.authMode'),'legacy')='candidate' AND (
          g.session_digest IS NULL OR g.session_expires IS NULL OR g.session_expires<=${DB_NOW}
          OR (g.beneficiary_verified=0 AND ((g.kind='appointment' AND NOT (${directAppointmentProof}))
            OR (g.kind='queue' AND NOT (${independentQueueProof}))))
          OR EXISTS(SELECT 1 FROM guest_credential_states gs WHERE gs.business_id=g.business_id
            AND ((gs.kind=g.kind AND gs.visit_id=g.visit_id)
              OR (g.kind='appointment' AND gs.kind='queue' AND gs.visit_id=e.id)
              OR (g.kind='queue' AND e.appointment_id IS NOT NULL AND gs.kind='appointment' AND gs.visit_id=e.appointment_id))
            AND (gs.fully_revoked=1 OR (gs.kind=g.kind AND gs.visit_id=g.visit_id AND gs.generation>g.credential_generation)))
          OR EXISTS(SELECT 1 FROM guest_credential_families gf WHERE gf.business_id=g.business_id
            AND gf.family_kind=CASE WHEN e.appointment_id IS NOT NULL THEN 'appointment' ELSE 'queue' END
            AND gf.family_visit_id=coalesce(e.appointment_id,e.id)
            AND (gf.fully_revoked=1 OR gf.security_generation>g.family_security_generation))
          OR (g.kind='appointment' AND (a.id IS NULL OR a.branch_id<>e.branch_id OR e.appointment_id<>a.id))
        ) THEN 'detached'
        WHEN e.status IN ('cancelled','completed','no-show') THEN 'ended'
        WHEN e.lane_id=lane.id AND e.branch_id=lane.branch_id THEN 'active'
        ELSE 'detached'
      END AS state,
      CASE
        WHEN coalesce(json_extract(request.value,'$.authMode'),'legacy')='candidate' AND g.session_expires IS NOT NULL
          THEN min(e.joined_at+?, g.session_expires)
        ELSE e.joined_at+?
      END AS guestExpires,
      ${evaluationExpiry} AS evaluationExpires
    FROM lane CROSS JOIN json_each(?) request
    LEFT JOIN queue_entries e
      ON e.business_id=lane.business_id AND e.id=json_extract(request.value,'$.entryId')
      AND (coalesce(json_extract(request.value,'$.authMode'),'legacy')='candidate'
        OR e.guest_digest=json_extract(request.value,'$.digest'))
    LEFT JOIN candidate_guest_access g
      ON coalesce(json_extract(request.value,'$.authMode'),'legacy')='candidate'
      AND g.business_id=lane.business_id
      AND g.kind=json_extract(request.value,'$.visitKind')
      AND g.visit_id=json_extract(request.value,'$.visitId')
      AND g.session_digest=json_extract(request.value,'$.digest')
    LEFT JOIN appointments a
      ON g.kind='appointment' AND a.business_id=lane.business_id AND a.id=g.visit_id
  `, target.businessId, target.laneId, ...(evaluationDigest === undefined ? [] : [evaluationDigest]),
  7 * DAY, 7 * DAY, 7 * DAY, JSON.stringify(bounded))
  return store.list<{ index: number; state: SubscriptionState; guestExpires: number | null; evaluationExpires: number | null }>(q)
}

import { pendingNoShows } from './appointment-jobs'
import { waitlistSlotScope } from './booking'
import { currentReminder, generateUpcomingTurnNotifications } from './communications'
import { deliveryUpdate, inAppTransport } from '../domain/notifications'
import { DB_NOW } from '../identity/authority'
import { query, type Store } from '../persistence/d1/store'

export const systemJobCapabilities = [
  'appointment-no-show',
  'waitlist-match',
  'waitlist-expire',
  'waitlist-replace',
  'upcoming-turn',
  'customer-followup',
  'notification-fanout',
  'notification-dispatch',
  'queue-outbox-repair',
  'webhook-mock',
  'expired-record-maintenance',
] as const
export type SystemJobCapability = typeof systemJobCapabilities[number]

function capabilityFilter(capability: SystemJobCapability) {
  switch (capability) {
    case 'appointment-no-show':
      return `EXISTS(SELECT 1 FROM appointment_job_policy p WHERE p.business_id=b.business_id AND p.branch_id=b.id AND p.mark_no_show=1)`
    case 'waitlist-match':
    case 'waitlist-expire':
    case 'waitlist-replace':
      return `EXISTS(SELECT 1 FROM appointment_job_policy p WHERE p.business_id=b.business_id AND p.branch_id=b.id AND p.match_waitlist=1)
        AND EXISTS(SELECT 1 FROM business_profiles bp WHERE bp.business_id=t.id AND bp.published=1)`
    case 'upcoming-turn':
      return `EXISTS(SELECT 1 FROM queue_lanes l WHERE l.business_id=b.business_id AND l.branch_id=b.id AND l.status='open')`
    case 'customer-followup':
      return `EXISTS(SELECT 1 FROM communication_settings cs WHERE cs.business_id=t.id AND cs.followup_enabled=1)`
    case 'webhook-mock':
      return `EXISTS(SELECT 1 FROM local_webhook_endpoints w WHERE w.business_id=t.id AND w.mode<>'disabled')`
    default:
      return '1=1'
  }
}

function dueWorkCheck(capability: SystemJobCapability) {
  switch (capability) {
    case 'appointment-no-show':
      return `EXISTS(SELECT 1 FROM appointments a WHERE a.business_id=g.business_id AND a.branch_id=g.branch_id AND a.starts_at<${DB_NOW} AND ${pendingNoShows})`
    case 'waitlist-expire':
      return `EXISTS(SELECT 1 FROM booking_waitlist_offers o JOIN appointments a ON a.business_id=o.business_id AND a.id=o.cancelled_id
        WHERE o.business_id=g.business_id AND a.branch_id=g.branch_id AND o.accepted_id IS NULL AND o.expires_at<=${DB_NOW})`
    case 'waitlist-match':
    case 'waitlist-replace':
      return `EXISTS(SELECT 1 FROM appointments a WHERE a.business_id=g.business_id AND a.branch_id=g.branch_id
        AND a.status='cancelled' AND a.starts_at>${DB_NOW}+60000 AND a.starts_at<${DB_NOW}+604800000
        AND NOT EXISTS(SELECT 1 FROM booking_waitlist_offers o WHERE o.business_id=a.business_id AND o.cancelled_id=a.id
          AND (o.accepted_id IS NOT NULL OR o.expires_at>${DB_NOW}))
        AND (SELECT count(*) FROM booking_waitlist_offer_attempts h WHERE h.business_id=a.business_id AND h.cancelled_id=a.id)<3)`
    case 'upcoming-turn':
      return `EXISTS(SELECT 1 FROM queue_entries e JOIN queue_lanes l ON l.business_id=e.business_id AND l.id=e.lane_id
        JOIN communication_preferences p ON p.business_id=e.business_id AND p.visit_id=coalesce(e.appointment_id,e.id)
          AND p.kind=CASE WHEN e.appointment_id IS NULL THEN 'walk-in' ELSE 'appointment' END AND p.enabled=1
        WHERE e.business_id=g.business_id AND e.branch_id=g.branch_id AND e.status='waiting' AND l.status='open'
          AND NOT EXISTS(SELECT 1 FROM communication_outbox o WHERE o.business_id=e.business_id AND o.kind=p.kind
            AND o.visit_id=p.visit_id AND o.origin='upcoming:'||l.id||':'||l.epoch AND o.event='upcoming_turn'))`
    case 'customer-followup':
      return `EXISTS(SELECT 1 FROM communication_outbox o WHERE o.business_id=g.business_id AND o.event='post_service_followup' AND o.state='pending' AND o.due_at<=${DB_NOW})`
    case 'notification-fanout':
      return `EXISTS(SELECT 1 FROM communication_fanout f JOIN queue_lanes l ON l.business_id=f.business_id AND l.id=f.lane_id
        WHERE f.business_id=g.business_id AND l.branch_id=g.branch_id AND f.completed=0)`
    case 'notification-dispatch':
      return `EXISTS(SELECT 1 FROM communication_outbox o WHERE o.business_id=g.business_id AND o.state='pending' AND o.due_at<=${DB_NOW})`
    case 'queue-outbox-repair':
      return `EXISTS(SELECT 1 FROM queue_outbox o JOIN queue_lanes l ON l.business_id=o.business_id AND l.id=o.lane_id
        WHERE o.business_id=g.business_id AND l.branch_id=g.branch_id AND o.delivered_at IS NULL AND o.at<=${DB_NOW})`
    case 'webhook-mock':
      return `EXISTS(SELECT 1 FROM integration_event_outbox o WHERE o.business_id=g.business_id AND o.status='pending' AND o.due_at<=${DB_NOW}
        AND (o.lease_until IS NULL OR o.lease_until<=${DB_NOW}))`
    case 'expired-record-maintenance':
      return `(EXISTS(SELECT 1 FROM webauthn_challenges WHERE expires_at<=${DB_NOW})
        OR EXISTS(SELECT 1 FROM candidate_guest_pending_exchanges WHERE exchange_expires<=${DB_NOW}))`
  }
}

const baseOptedIn = (capability?: SystemJobCapability) =>
  `g.enabled=1 AND NOT EXISTS(SELECT 1 FROM restore_quarantine)
   AND EXISTS(SELECT 1 FROM businesses t JOIN operation_branches b ON b.business_id=t.id AND b.active=1
     WHERE t.id=g.business_id AND t.status='active' AND t.slug LIKE 'synthetic-%' AND b.id=g.branch_id
     ${capability ? `AND ${capabilityFilter(capability)}` : ''})`

export interface Claim {
  business_id: string
  branch_id: string
  capability: SystemJobCapability
  generation: number
  lease: string
}

export async function claimLocalJob(store: Store, capability?: SystemJobCapability, skipEmpty = true): Promise<Claim | undefined> {
  const candidates = capability ? [capability] : systemJobCapabilities
  for (const cap of candidates) {
    const workClause = skipEmpty ? `AND ${dueWorkCheck(cap)}` : ''
    if (skipEmpty) {
      const hasReady = await store.first<{ ok: number }>(query(
        `SELECT 1 AS ok FROM local_system_job_grants g
         WHERE g.capability=? AND ${baseOptedIn(cap)} AND g.next_at<=${DB_NOW}
           AND (g.lease_until IS NULL OR g.lease_until<=${DB_NOW}) ${workClause} LIMIT 1`, cap))
      if (!hasReady) continue
    }
    const claim = await store.first<Claim>(query(
      `UPDATE local_system_job_grants AS g
       SET generation=generation+1,lease=?,lease_until=${DB_NOW}+30000
       WHERE (g.business_id,g.branch_id,g.capability)=(SELECT g.business_id,g.branch_id,g.capability FROM local_system_job_grants g
         WHERE g.capability=? AND ${baseOptedIn(cap)} AND g.next_at<=${DB_NOW}
           AND (g.lease_until IS NULL OR g.lease_until<=${DB_NOW}) ${workClause}
         ORDER BY g.next_at,g.business_id,g.branch_id LIMIT 1)
       RETURNING business_id,branch_id,capability,generation,lease`, crypto.randomUUID(), cap))
    if (claim) return claim
  }
  return undefined
}

export async function finishLocalJob(store: Store, claim: Claim, outcome: 'completed' | 'retry' = 'completed'): Promise<boolean> {
  const cap = claim.capability
  const identity = [claim.business_id, claim.branch_id, cap, claim.generation] as const
  const fence = `g.business_id=? AND g.branch_id=? AND g.capability=? AND g.generation=? AND g.lease=? AND g.lease_until>${DB_NOW}`
  const proof = 'EXISTS(SELECT 1 FROM local_system_job_runs WHERE business_id=? AND branch_id=? AND capability=? AND generation=?)'
  const activeGrant = `EXISTS(SELECT 1 FROM local_system_job_grants g WHERE ${fence} AND ${baseOptedIn(cap)})`
  const workQueries: ReturnType<typeof query>[] = []

  if (outcome === 'completed') {
    if (cap === 'appointment-no-show') {
      const candidates = await store.list<{ id: string; version: number }>(query(
        `SELECT a.id,a.version FROM appointments a WHERE a.business_id=? AND a.branch_id=? AND a.starts_at<${DB_NOW}
         AND ${pendingNoShows} ORDER BY a.starts_at,a.id LIMIT 12`, claim.business_id, claim.branch_id))
      for (const candidate of candidates) {
        workQueries.push(
          query(`UPDATE appointments AS a SET status='no-show',version=version+1
            WHERE a.business_id=? AND a.branch_id=? AND a.id=? AND a.version=? AND ${pendingNoShows}
              AND ${proof} AND ${activeGrant}`,
          claim.business_id, claim.branch_id, candidate.id, candidate.version, ...identity, ...identity, claim.lease),
          query(`INSERT INTO appointment_events SELECT ?,?,?,'no-show',NULL,${DB_NOW} WHERE changes()=1`,
            claim.business_id, candidate.id, candidate.version + 1),
        )
      }
    } else if (cap === 'waitlist-expire') {
      workQueries.push(query(
        `DELETE FROM booking_waitlist_offers
         WHERE business_id=? AND cancelled_id IN (
           SELECT o.cancelled_id FROM booking_waitlist_offers o JOIN appointments a
             ON a.business_id=o.business_id AND a.id=o.cancelled_id
           WHERE o.business_id=? AND a.branch_id=? AND o.accepted_id IS NULL AND o.expires_at<=${DB_NOW}
           ORDER BY o.expires_at,o.cancelled_id LIMIT 32)
           AND ${proof} AND ${activeGrant}`,
        claim.business_id, claim.business_id, claim.branch_id, ...identity, ...identity, claim.lease))
    } else if (cap === 'waitlist-match' || cap === 'waitlist-replace') {
      const slot = await store.first<{ cancelledId: string; waitlistId: string; startsAt: number }>(query(
        `SELECT a.id AS cancelledId,w.id AS waitlistId,a.starts_at AS startsAt
         FROM appointments a
         JOIN booking_waitlist w ON w.business_id=a.business_id AND w.branch_id=a.branch_id AND w.service_id=a.service_id
         WHERE a.business_id=? AND a.branch_id=? AND a.status='cancelled'
           AND a.starts_at>${DB_NOW}+60000 AND a.starts_at<${DB_NOW}+604800000
           AND w.created_at>${DB_NOW}-604800000 AND ${waitlistSlotScope}
           AND NOT EXISTS(SELECT 1 FROM booking_waitlist_withdrawals x WHERE x.business_id=w.business_id AND x.waitlist_id=w.id)
           AND NOT EXISTS(SELECT 1 FROM booking_waitlist_offers o WHERE o.business_id=a.business_id AND o.cancelled_id=a.id
             AND (o.accepted_id IS NOT NULL OR o.expires_at>${DB_NOW}))
           AND NOT EXISTS(SELECT 1 FROM booking_waitlist_offers o WHERE o.business_id=w.business_id AND o.waitlist_id=w.id
             AND (o.accepted_id IS NOT NULL OR o.expires_at>${DB_NOW}))
           AND NOT EXISTS(SELECT 1 FROM booking_waitlist_offer_attempts h WHERE h.business_id=a.business_id
             AND h.cancelled_id=a.id AND h.waitlist_id=w.id)
           AND (SELECT count(*) FROM booking_waitlist_offer_attempts h WHERE h.business_id=a.business_id AND h.cancelled_id=a.id)<3
         ORDER BY a.starts_at,w.created_at,w.id LIMIT 1`, claim.business_id, claim.branch_id))
      if (slot) {
        workQueries.push(query(
          `INSERT INTO booking_waitlist_offers
           SELECT a.business_id,a.id,w.id,a.starts_at,min(a.starts_at,${DB_NOW}+900000),NULL
           FROM appointments a JOIN booking_waitlist w ON w.business_id=a.business_id
             AND w.branch_id=a.branch_id AND w.service_id=a.service_id
           WHERE a.business_id=? AND a.id=? AND w.id=? AND a.starts_at=? AND a.status='cancelled'
             AND a.starts_at>${DB_NOW}+60000 AND w.created_at>${DB_NOW}-604800000 AND ${waitlistSlotScope}
             AND NOT EXISTS(SELECT 1 FROM booking_waitlist_withdrawals x WHERE x.business_id=w.business_id AND x.waitlist_id=w.id)
             AND NOT EXISTS(SELECT 1 FROM booking_waitlist_offer_attempts h WHERE h.business_id=a.business_id
               AND h.cancelled_id=a.id AND h.waitlist_id=w.id)
             AND NOT EXISTS(SELECT 1 FROM booking_waitlist_offers o WHERE o.business_id=w.business_id AND o.waitlist_id=w.id
               AND (o.accepted_id IS NOT NULL OR o.expires_at>${DB_NOW}))
             AND (SELECT count(*) FROM booking_waitlist_offer_attempts h WHERE h.business_id=a.business_id AND h.cancelled_id=a.id)<3
             AND ${proof} AND ${activeGrant}
           ON CONFLICT(business_id,cancelled_id) DO UPDATE SET waitlist_id=excluded.waitlist_id,expires_at=excluded.expires_at
             WHERE booking_waitlist_offers.accepted_id IS NULL AND booking_waitlist_offers.expires_at<=${DB_NOW}`,
          claim.business_id, slot.cancelledId, slot.waitlistId, slot.startsAt, ...identity, ...identity, claim.lease))
      }
    } else if (cap === 'upcoming-turn') {
      // Check fence before executing upcoming-turn generation
      const fenced = await store.first(query(`SELECT 1 FROM local_system_job_grants g WHERE ${fence} AND ${baseOptedIn(cap)}`,
        ...identity, claim.lease))
      if (!fenced) return false
      await generateUpcomingTurnNotifications(store,claim.business_id,claim.branch_id,query(activeGrant,...identity,claim.lease))
    } else if (cap === 'notification-fanout') {
      const pending = await store.first<{ lane_id: string; epoch: string; event_version: number; event: string; event_at: number; cursor: string }>(query(
        `SELECT f.lane_id,f.epoch,f.event_version,f.event,f.event_at,f.cursor
         FROM communication_fanout f JOIN queue_lanes l ON l.business_id=f.business_id AND l.id=f.lane_id
         WHERE f.business_id=? AND l.branch_id=? AND f.completed=0 ORDER BY f.event_at,f.lane_id,f.epoch,f.event_version LIMIT 1`,
        claim.business_id, claim.branch_id))
      if (pending) {
        const rows = await store.list<{ id: string }>(query(
          `SELECT id FROM queue_entries WHERE business_id=? AND lane_id=? AND id>?
           AND status IN ('waiting','called') AND joined_at<=? ORDER BY id LIMIT 32`,
          claim.business_id, pending.lane_id, pending.cursor, pending.event_at))
        const end = rows.at(-1)?.id ?? pending.cursor
        workQueries.push(
          query(`INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,due_at,created_at)
            SELECT p.business_id,p.kind,p.visit_id,?,?,?,? FROM queue_entries e
            JOIN communication_preferences p ON p.business_id=e.business_id AND p.visit_id=coalesce(e.appointment_id,e.id)
              AND p.kind=CASE WHEN e.appointment_id IS NULL THEN 'walk-in' ELSE 'appointment' END
            JOIN queue_lanes l ON l.business_id=e.business_id AND l.id=e.lane_id AND l.epoch=?
            WHERE e.business_id=? AND e.lane_id=? AND e.id>? AND e.id<=? AND e.status IN ('waiting','called')
              AND e.joined_at<=? AND p.enabled=1 AND p.changed_at<=? AND ${proof} AND ${activeGrant}
            ON CONFLICT DO NOTHING`,
          `queue:${pending.lane_id}:${pending.epoch}:${pending.event_version}`, pending.event,
          pending.event_at, pending.event_at, pending.epoch, claim.business_id, pending.lane_id, pending.cursor, end,
          pending.event_at, pending.event_at, ...identity, ...identity, claim.lease),
          query(`UPDATE communication_fanout SET cursor=?,completed=?
            WHERE business_id=? AND lane_id=? AND epoch=? AND event_version=? AND cursor=? AND ${proof} AND ${activeGrant}`,
          end, Number(rows.length < 32), claim.business_id, pending.lane_id, pending.epoch, pending.event_version, pending.cursor,
          ...identity, ...identity, claim.lease),
        )
      }
    } else if (cap === 'notification-dispatch' || cap === 'customer-followup') {
      const eventFilter = cap === 'customer-followup' ? "AND event='post_service_followup'" : ''
      const due = await store.list<{ kind: string; visitId: string; origin: string; event: string; attempts: number }>(query(
        `SELECT kind,visit_id AS visitId,origin,event,attempts FROM communication_outbox
         WHERE business_id=? AND state='pending' AND due_at<=${DB_NOW} ${eventFilter}
         ORDER BY due_at,kind,visit_id,origin,event LIMIT 20`, claim.business_id))
      const consent = "EXISTS(SELECT 1 FROM communication_preferences p WHERE p.business_id=o.business_id AND p.kind=o.kind AND p.visit_id=o.visit_id AND p.enabled=1)"
      const currentUpcoming = "EXISTS(SELECT 1 FROM queue_entries e JOIN queue_lanes l ON l.business_id=e.business_id AND l.id=e.lane_id WHERE e.business_id=o.business_id AND coalesce(e.appointment_id,e.id)=o.visit_id AND e.status='waiting' AND l.status='open' AND o.origin='upcoming:'||l.id||':'||l.epoch)"
      const eligible = `(${consent} AND (o.event<>'appointment_reminder' OR ${currentReminder}) AND (o.event<>'upcoming_turn' OR ${currentUpcoming}))`
      for (const job of due) {
        const delivery = deliveryUpdate(inAppTransport.evaluate({ event: job.event, deliveryKey: JSON.stringify([claim.business_id, job.kind, job.visitId, job.origin, job.event]) }), job.attempts, Date.now())
        workQueries.push(query(
          `UPDATE communication_outbox AS o SET state=CASE WHEN NOT ${consent} THEN 'suppressed'
             WHEN (event='appointment_reminder' AND NOT ${currentReminder}) OR (event='upcoming_turn' AND NOT ${currentUpcoming}) THEN 'stale' ELSE ? END,
             recorded_at=CASE WHEN ?=1 AND ${eligible} THEN ${DB_NOW} ELSE NULL END,
             attempts=CASE WHEN ${eligible} THEN ? ELSE o.attempts END,due_at=?
           WHERE business_id=? AND kind=? AND visit_id=? AND origin=? AND event=? AND attempts=? AND state='pending'
             AND due_at<=${DB_NOW} AND ${proof} AND ${activeGrant}`,
          delivery.state, Number(delivery.state === 'recorded'), delivery.attempts, delivery.dueAt,
          claim.business_id, job.kind, job.visitId, job.origin, job.event, job.attempts, ...identity, ...identity, claim.lease))
      }
    } else if (cap === 'queue-outbox-repair') {
      workQueries.push(query(
        `UPDATE queue_outbox SET delivered_at=${DB_NOW}
         WHERE business_id=? AND delivered_at IS NULL AND at<=${DB_NOW}
           AND lane_id IN (SELECT id FROM queue_lanes WHERE business_id=? AND branch_id=?)
           AND ${proof} AND ${activeGrant}`,
        claim.business_id, claim.business_id, claim.branch_id, ...identity, ...identity, claim.lease))
    } else if (cap === 'webhook-mock') {
      workQueries.push(query(
        `UPDATE integration_event_outbox SET status=CASE WHEN status='pending' AND expires_at<=${DB_NOW} THEN 'expired' ELSE status END,
           lease=NULL,lease_until=NULL
         WHERE business_id=? AND status='pending' AND due_at<=${DB_NOW}
           AND (lease_until IS NULL OR lease_until<=${DB_NOW}) AND ${proof} AND ${activeGrant}`,
        claim.business_id, ...identity, ...identity, claim.lease))
    } else if (cap === 'expired-record-maintenance') {
      workQueries.push(
        query(`DELETE FROM webauthn_challenges WHERE expires_at<=${DB_NOW} AND ${proof} AND ${activeGrant}`,
          ...identity, ...identity, claim.lease),
        query(`DELETE FROM candidate_guest_pending_exchanges WHERE exchange_expires<=${DB_NOW} AND ${proof} AND ${activeGrant}`,
          ...identity, ...identity, claim.lease),
      )
    }
  }

  const results = await store.batch([
    query(`INSERT INTO local_system_job_runs SELECT ?,?,?,?,'system:local-scheduler',${DB_NOW},?
      WHERE ${activeGrant} ON CONFLICT DO NOTHING`, ...identity, outcome, ...identity, claim.lease),
    ...workQueries,
    query(`UPDATE local_system_job_grants AS g SET lease=NULL,lease_until=NULL,
      next_at=${DB_NOW}+CASE WHEN ?='completed' THEN 60000 ELSE 60000*(1 << min(failures,6)) END,
      failures=CASE WHEN ?='completed' THEN 0 ELSE min(8,failures+1) END WHERE ${fence} AND ${proof} AND ${baseOptedIn(cap)}`,
    outcome, outcome, ...identity, claim.lease, ...identity),
  ])
  return results[0]?.meta.changes === 1
}

export async function claimLocalNoShow(store: Store) {
  return claimLocalJob(store, 'appointment-no-show', false)
}

export async function finishLocalNoShow(store: Store, claim: Claim, outcome: 'completed' | 'retry' = 'completed') {
  return finishLocalJob(store, claim, outcome)
}

export async function runLocalScheduler(store: Store, capability?: SystemJobCapability) {
  const claim = await claimLocalJob(store, capability, true)
  if (!claim) return { claimed: false, completed: false, capability: capability ?? null }
  try {
    return { claimed: true, capability: claim.capability, completed: await finishLocalJob(store, claim) }
  } catch {
    await finishLocalJob(store, claim, 'retry').catch(() => undefined)
    return { claimed: true, capability: claim.capability, completed: false }
  }
}

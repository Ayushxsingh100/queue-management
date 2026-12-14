import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { rankWaitingCandidates, type QueueCandidate, type QueuePolicy } from '../domain/queue'
import { query, type Query, type Store } from '../persistence/d1/store'
import { bookingDay } from './availability'
import { flag, id, integer, text } from './operations-input'
import { workspaceGuard } from './profile'

type DisplayBranding = { accentColor?: string; headerLabel?: string; showProgress?: boolean }
type DisplayRow = {
  enabled: number
  announcement: string
  instructions: string
  delayMinutes: number | null
  brandingJson?: string
}

function parseBranding(raw: string | undefined): DisplayBranding {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return {
      ...(typeof parsed.accentColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(parsed.accentColor) ? { accentColor: parsed.accentColor } : {}),
      ...(typeof parsed.headerLabel === 'string' ? { headerLabel: parsed.headerLabel.slice(0, 80) } : {}),
      ...(typeof parsed.showProgress === 'boolean' ? { showProgress: parsed.showProgress } : {}),
    }
  } catch { return {} }
}

interface DisplayTarget {
  businessId: string
  laneId: string
  epoch: string
  eventVersion: number
}

const unavailable = () => new Rejected(404, 'waiting_display_unavailable')
const target = 'l.business_id AS businessId,l.id AS laneId,l.epoch,l.event_version AS eventVersion'
const publicDisplay = `
  FROM queue_lanes l JOIN queue_waiting_displays d ON d.business_id=l.business_id AND d.lane_id=l.id AND d.enabled=1
  JOIN businesses b ON b.id=l.business_id AND b.status='active'
  JOIN business_profiles p ON p.business_id=b.id AND p.published=1
  JOIN operation_branches o ON o.business_id=l.business_id AND o.id=l.branch_id AND o.active=1
  JOIN branches branch ON branch.business_id=l.business_id AND branch.id=l.branch_id
  WHERE l.business_id=? AND l.id=?`

export async function publicWaitingTarget(store: Store, business: string, laneId: string): Promise<DisplayTarget> {
  const row = await store.first<DisplayTarget>(query(`SELECT ${target} ${publicDisplay}`,business,id(laneId)))
  if (!row) throw unavailable()
  return row
}

export async function publicWaiting(store: Store, business: string, laneId: string) {
  const lane = id(laneId)
  const zone = await store.first<{ timeZone: string }>(query(`SELECT o.time_zone AS timeZone ${publicDisplay}`,business,lane))
  if (!zone) throw unavailable()
  const day = bookingDay(zone.timeZone, Date.now())
  const row = await store.first<{
    epoch: string; version: number; businessName: string; branchName: string; laneStatus: string
    mode: QueuePolicy['mode']; appointmentStreak: number; earlyMinutes: number; lateMinutes: number
    fairnessMinutes: number; burstLimit: number
    serving: string; waiting: string; announcement: string; instructions: string; delayMinutes: number | null; brandingJson: string
  }>(query(`
    SELECT l.epoch,l.event_version AS version,l.mode,l.appointment_streak AS appointmentStreak,
      coalesce((SELECT lp.early_minutes FROM queue_lane_policies lp WHERE lp.business_id=l.business_id AND lp.lane_id=l.id),10) AS earlyMinutes,
      coalesce((SELECT lp.late_minutes FROM queue_lane_policies lp WHERE lp.business_id=l.business_id AND lp.lane_id=l.id),15) AS lateMinutes,
      coalesce((SELECT lp.fairness_minutes FROM queue_lane_policies lp WHERE lp.business_id=l.business_id AND lp.lane_id=l.id),40) AS fairnessMinutes,
      coalesce((SELECT lp.burst_limit FROM queue_lane_policies lp WHERE lp.business_id=l.business_id AND lp.lane_id=l.id),2) AS burstLimit,
      json_extract(p.profile_json,'$.name') AS businessName,branch.display_name AS branchName,l.status AS laneStatus,
      d.announcement,d.instructions,d.delay_minutes AS delayMinutes,coalesce(d.branding_json,'{}') AS brandingJson,
      (SELECT json_group_array(token) FROM (
        SELECT token FROM queue_entries
        WHERE business_id=l.business_id AND lane_id=l.id AND local_day=? AND status IN ('called','serving')
        ORDER BY token LIMIT 12
      )) AS serving,
      (SELECT json_group_array(json_object(
        'id',e.id,'laneId',e.lane_id,'serviceId',e.service_id,'source',e.source,'token',e.token,
        'joinedAt',e.joined_at,'manualPriority',e.priority,'servicePriority',s.queue_priority,'manualOrder',e.manual_order,
        'durationMinutes',s.duration_minutes+s.before_minutes+s.after_minutes,
        'assignedStaffId',e.staff_id,'appointmentAt',a.starts_at
      )) FROM (
        SELECT * FROM queue_entries
        WHERE business_id=l.business_id AND lane_id=l.id AND local_day=? AND status='waiting'
        ORDER BY joined_at,id LIMIT 64
      ) e JOIN operation_services s ON s.business_id=e.business_id AND s.id=e.service_id
        LEFT JOIN appointments a ON a.business_id=e.business_id AND a.id=e.appointment_id) AS waiting
    ${publicDisplay} AND o.time_zone=?
  `,day,day,business,lane,zone.timeZone))
  if (!row) throw unavailable()
  const { delayMinutes, serving, waiting, mode, appointmentStreak, earlyMinutes, lateMinutes, fairnessMinutes, burstLimit, brandingJson, ...safe } = row
  const now = Date.now()
  const parsedWaiting = JSON.parse(waiting) as (QueueCandidate & { token: number })[]
  const tokenById = new Map(parsedWaiting.map(item => [item.id, item.token]))
  const ranked = rankWaitingCandidates(
    parsedWaiting.map(item => ({
      ...item,
      eligibleAt: item.appointmentAt == null ? item.joinedAt : Math.max(item.joinedAt, item.appointmentAt - earlyMinutes * 60_000),
      appointmentAt: item.appointmentAt ?? undefined,
      manualOrder: item.manualOrder ?? undefined,
      assignedStaffId: item.assignedStaffId ?? undefined,
    })),
    now,
    { mode, maxWalkInWaitMinutes: fairnessMinutes, appointmentGraceMinutes: lateMinutes, appointmentBurstLimit: burstLimit },
    appointmentStreak,
  )
  const upcoming = ranked.slice(0, 8).map(item => tokenById.get(item.id)!).filter((t): t is number => t != null)
  const parsedBranding = parseBranding(brandingJson)
  const hasCustomBranding = Boolean(
    parsedBranding.headerLabel ||
    (parsedBranding.accentColor && parsedBranding.accentColor.toLowerCase() !== '#0f766e') ||
    parsedBranding.showProgress === false,
  )
  // A fresh branch-local day starts a new board, without relabelling a prior day's tokens.
  return { ...safe, day, serving: JSON.parse(serving) as number[], upcoming,
    ...(hasCustomBranding ? { branding: parsedBranding } : {}),
    ...(delayMinutes === null ? {} : { delayMinutes }) }
}

export async function displayPreferences(store: Store, business: string, laneId: string, scope: Query) {
  const row = await store.first<DisplayRow>(query(`
    SELECT coalesce(d.enabled,0) AS enabled,coalesce(d.announcement,'') AS announcement,
      coalesce(d.instructions,'') AS instructions,d.delay_minutes AS delayMinutes,coalesce(d.branding_json,'{}') AS brandingJson
    FROM queue_lanes l
    LEFT JOIN queue_waiting_displays d ON d.business_id=l.business_id AND d.lane_id=l.id
    WHERE l.business_id=? AND l.id=? AND ${scope.text}
  `,business,id(laneId),...scope.values))
  if (!row) return
  const { brandingJson, ...rest } = row
  return { ...rest, enabled: Boolean(rest.enabled), branding: parseBranding(brandingJson) }
}

export async function setDisplay(store: Store, business: string, session: Session, input: Record<string, unknown>) {
  requireFresh(session)
  const lane = id(input.laneId)
  const version = integer(input.version,1,Number.MAX_SAFE_INTEGER)
  const enabled = flag(input.enabled)
  const announcement = text(input.announcement,200)
  const instructions = text(input.instructions,280)
  const delay = input.delayMinutes == null ? null : integer(input.delayMinutes,1,180)
  const rawBrand = typeof input.branding === 'object' && input.branding && !Array.isArray(input.branding)
    ? (input.branding as Record<string, unknown>) : {}
  const brandingJson = JSON.stringify({
    ...(typeof rawBrand.accentColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(rawBrand.accentColor) ? { accentColor: rawBrand.accentColor } : {}),
    ...(typeof rawBrand.headerLabel === 'string' && rawBrand.headerLabel.trim() ? { headerLabel: text(rawBrand.headerLabel, 80) } : {}),
    ...(typeof rawBrand.showProgress === 'boolean' ? { showProgress: rawBrand.showProgress } : {}),
  })
  const scope = workspaceGuard(session,business,'manager')
  const laneScope = query(`EXISTS(
    SELECT 1 FROM queue_lanes l JOIN operation_branches o ON o.business_id=l.business_id AND o.id=l.branch_id
    WHERE l.business_id=? AND l.id=? AND o.active=1
  )`,business,lane)
  const authority = and(scope,laneScope)
  const gate = and(authority,query('EXISTS(SELECT 1 FROM queue_lanes WHERE business_id=? AND id=? AND version=?)',business,lane,version))
  const applied = await guardedWrite(store,{ type:'queue.display.updated',actor:session.userId,business },gate,approved=>[
    query(`
      INSERT INTO queue_waiting_displays(business_id,lane_id,enabled,announcement,instructions,delay_minutes,branding_json)
      SELECT ?,?,?,?,?,?,? WHERE ${approved.text}
      ON CONFLICT(business_id,lane_id) DO UPDATE SET enabled=excluded.enabled,announcement=excluded.announcement,
        instructions=excluded.instructions,delay_minutes=excluded.delay_minutes,branding_json=excluded.branding_json
    `,business,lane,enabled,announcement,instructions,delay,brandingJson,...approved.values),
    query(`UPDATE queue_lanes SET version=version+1,event_version=event_version+1
      WHERE business_id=? AND id=? AND ${approved.text}`,business,lane,...approved.values),
    query(`
      INSERT INTO queue_events(business_id,lane_id,epoch,event_version,entry_id,kind,at)
      SELECT business_id,id,epoch,event_version,NULL,'display.updated',${DB_NOW}
      FROM queue_lanes WHERE business_id=? AND id=? AND ${approved.text}
    `,business,lane,...approved.values),
  ])
  if (applied) return
  if (!await store.first(query(`SELECT 1 WHERE ${authority.text}`,...authority.values))) throw unavailable()
  throw new Rejected(409,'queue_changed')
}

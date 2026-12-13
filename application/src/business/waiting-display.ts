import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Query, type Store } from '../persistence/d1/store'
import { bookingDay } from './availability'
import { flag, id, integer, text } from './operations-input'
import { workspaceGuard } from './profile'

type DisplayRow = {
  enabled: number
  announcement: string
  instructions: string
  delayMinutes: number | null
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
    serving: string; upcoming: string; announcement: string; instructions: string; delayMinutes: number | null
  }>(query(`
    SELECT l.epoch,l.event_version AS version,
      json_extract(p.profile_json,'$.name') AS businessName,branch.display_name AS branchName,l.status AS laneStatus,
      d.announcement,d.instructions,d.delay_minutes AS delayMinutes,
      (SELECT json_group_array(token) FROM (
        SELECT token FROM queue_entries
        WHERE business_id=l.business_id AND lane_id=l.id AND local_day=? AND status IN ('called','serving')
        ORDER BY token LIMIT 12
      )) AS serving,
      (SELECT json_group_array(token) FROM (
        SELECT token FROM queue_entries
        WHERE business_id=l.business_id AND lane_id=l.id AND local_day=? AND status='waiting'
        ORDER BY token LIMIT 8
      )) AS upcoming
    ${publicDisplay} AND o.time_zone=?
  `,day,day,business,lane,zone.timeZone))
  if (!row) throw unavailable()
  const { delayMinutes, serving, upcoming, ...safe } = row
  // A fresh branch-local day starts a new board, without relabelling a prior day's tokens.
  return { ...safe, day, serving: JSON.parse(serving) as number[], upcoming: JSON.parse(upcoming) as number[],
    ...(delayMinutes === null ? {} : { delayMinutes }) }
}

export async function displayPreferences(store: Store, business: string, laneId: string, scope: Query) {
  const row = await store.first<DisplayRow>(query(`
    SELECT coalesce(d.enabled,0) AS enabled,coalesce(d.announcement,'') AS announcement,
      coalesce(d.instructions,'') AS instructions,d.delay_minutes AS delayMinutes
    FROM queue_lanes l
    LEFT JOIN queue_waiting_displays d ON d.business_id=l.business_id AND d.lane_id=l.id
    WHERE l.business_id=? AND l.id=? AND ${scope.text}
  `,business,id(laneId),...scope.values))
  if (!row) return
  return { ...row, enabled: Boolean(row.enabled) }
}

export async function setDisplay(store: Store, business: string, session: Session, input: Record<string, unknown>) {
  requireFresh(session)
  const lane = id(input.laneId)
  const version = integer(input.version,1,Number.MAX_SAFE_INTEGER)
  const enabled = flag(input.enabled)
  const announcement = text(input.announcement,200)
  const instructions = text(input.instructions,280)
  const delay = input.delayMinutes == null ? null : integer(input.delayMinutes,1,180)
  const scope = workspaceGuard(session,business,'manager')
  const laneScope = query(`EXISTS(
    SELECT 1 FROM queue_lanes l JOIN operation_branches o ON o.business_id=l.business_id AND o.id=l.branch_id
    WHERE l.business_id=? AND l.id=? AND o.active=1
  )`,business,lane)
  const authority = and(scope,laneScope)
  const gate = and(authority,query('EXISTS(SELECT 1 FROM queue_lanes WHERE business_id=? AND id=? AND version=?)',business,lane,version))
  const applied = await guardedWrite(store,{ type:'queue.display.updated',actor:session.userId,business },gate,approved=>[
    query(`
      INSERT INTO queue_waiting_displays(business_id,lane_id,enabled,announcement,instructions,delay_minutes)
      SELECT ?,?,?,?,?,? WHERE ${approved.text}
      ON CONFLICT(business_id,lane_id) DO UPDATE SET enabled=excluded.enabled,announcement=excluded.announcement,
        instructions=excluded.instructions,delay_minutes=excluded.delay_minutes
    `,business,lane,enabled,announcement,instructions,delay,...approved.values),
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

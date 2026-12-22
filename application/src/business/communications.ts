import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Query, type Store } from '../persistence/d1/store'
import {
  approvedNotificationEvents,
  defaultNotificationTemplates,
  deliveryUpdate,
  inAppTransport,
  LocalEmailCapture,
  renderNotificationTemplate,
  validateNotificationTemplate,
  type LocalNotificationTransport,
  type NotificationEventType,
  type TemplateVariable,
} from '../domain/notifications'
import { rankWaitingCandidates, type QueueCandidate, type QueuePolicy } from '../domain/queue'
import { guestScope, vacantWaitlistCapacity, verifiedWaitlistVacancy } from './booking'
import { guestAccess } from './queue'
import { flag, integer, text } from './operations-input'
import { workspaceGuard, workspaceReadGuard } from './profile'

export type VisitKind = 'appointment' | 'walk-in'
const unavailable = () => new Rejected(404,'communication_unavailable')
const invalidTemplate = (code: string) => new Rejected(400, code)

async function visitAuthority(kind:VisitKind,visitId:string,key:string|undefined,verifiedScope?:Query) {
  if(kind==='appointment') {
    const scope=verifiedScope ?? await guestScope(visitId,key)
    return query('SELECT a.business_id AS businessId,a.id,a.status,a.version,a.starts_at AS startsAt'+
      ' FROM appointments a WHERE '+scope.text,...scope.values)
  }
  const scope=await guestAccess(visitId,key)
  return query('SELECT e.business_id AS businessId,e.id,e.status,e.version,NULL AS startsAt'+
    " FROM queue_entries e WHERE e.source='walk-in' AND "+scope.text,...scope.values)
}

type Visit = {businessId:string;id:string;status:string;version:number;startsAt:number|null}
type VisitPreference = {enabled:number}
const displayEvent=`CASE
  WHEN o.origin LIKE 'attendance:request:%' THEN 'attendance_requested'
  WHEN o.origin LIKE 'attendance:response:%' THEN 'attendance_responded'
  ELSE o.event END`

export async function guestCommunications(store:Store,kind:VisitKind,visitId:string,key:string|undefined,verifiedScope?:Query) {
  const authority=await visitAuthority(kind,visitId,key,verifiedScope)
  const visit=await store.first<Visit>(authority)
  if(!visit) throw unavailable()
  const current=query('EXISTS(SELECT 1 FROM ('+authority.text+') WHERE businessId=?)',...authority.values,visit.businessId)
  const pref=await store.first<VisitPreference>(query(
    'SELECT enabled FROM communication_preferences WHERE business_id=? AND kind=? AND visit_id=? AND '+current.text,
    visit.businessId,kind,visit.id,...current.values))
  const enabled=pref?.enabled===1
  const notices=enabled ? await store.list<{event:string;at:number}>(query(
    'SELECT '+displayEvent+' AS event,o.recorded_at AS at FROM communication_outbox o JOIN communication_preferences p USING(business_id,kind,visit_id)'+
    " WHERE o.business_id=? AND o.kind=? AND o.visit_id=? AND o.state='recorded' AND p.enabled=1 AND "+current.text+
    ' ORDER BY o.recorded_at DESC,o.created_at DESC LIMIT 20',visit.businessId,kind,visit.id,...current.values)) : []
  return {enabled,notices}
}

export async function changeCommunicationPreference(store:Store,kind:VisitKind,visitId:string,key:string|undefined,input:Record<string,unknown>,verifiedScope?:Query) {
  const enabled=flag(input.enabled)
  const authority=await visitAuthority(kind,visitId,key,verifiedScope)
  const visit=await store.first<Visit>(authority)
  if(!visit) throw unavailable()
  const current=query('EXISTS(SELECT 1 FROM ('+authority.text+') WHERE businessId=? AND version=?)',
    ...authority.values,visit.businessId,visit.version)
  const {businessId,id,status,version,startsAt}=visit
  const subject=[businessId,kind,id] as const
  const optedIn=and(current,query('EXISTS(SELECT 1 FROM communication_preferences WHERE business_id=? AND kind=? AND visit_id=? AND enabled=1)',...subject))
  const origin=kind==='walk-in' ? 'walk-in:admission' : 'appointment:'+version
  const initialEvent=kind==='walk-in' ? (status==='waiting' ? 'token_generated' : undefined) :
    status==='pending' ? 'booking_requested' : status==='confirmed' ? 'booking_confirmed' : undefined
  const result=await store.batch([
    query('INSERT INTO communication_preferences(business_id,kind,visit_id,appointment_id,entry_id,enabled,changed_at) '+
      'SELECT ?,?,?,?,?,?,'+DB_NOW+' WHERE '+current.text+' ON CONFLICT(business_id,kind,visit_id)'+
      ' DO UPDATE SET enabled=excluded.enabled,changed_at=excluded.changed_at WHERE enabled<>excluded.enabled',
      ...subject,kind==='appointment'?id:null,kind==='walk-in'?id:null,enabled,...current.values),
    ...(enabled && initialEvent ? [query('INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,due_at,created_at)'+
      ' SELECT ?,?,?,?,?,'+DB_NOW+','+DB_NOW+' WHERE '+optedIn.text+' ON CONFLICT DO NOTHING',
      ...subject,origin,initialEvent,...optedIn.values)] : []),
    ...(enabled && kind==='appointment' && status==='confirmed' && startsAt!==null ? [query(
      'INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,appointment_version,due_at,created_at)'+
      " SELECT ?,?,?,?,'appointment_reminder',?,max(?-3600000,"+DB_NOW+'),'+DB_NOW+
      ' WHERE ?>'+DB_NOW+'+900000 AND '+optedIn.text+' ON CONFLICT DO NOTHING',
      ...subject,origin,version,startsAt,startsAt,...optedIn.values)] : []),
    ...(!enabled ? [query("UPDATE communication_outbox SET state='suppressed' WHERE business_id=? AND kind=? AND visit_id=?"+
      " AND state='pending' AND "+current.text,...subject,...current.values)] : []),
  ])
  if(!result[0]?.meta.changes && !await store.first(query('SELECT 1 WHERE '+current.text,...current.values))) {
    throw new Rejected(409,'communication_changed')
  }
  return guestCommunications(store,kind,visitId,key,verifiedScope)
}

export async function communicationsDesk(store:Store,business:string,session:Session) {
  const scope=workspaceReadGuard(session,business,true)
  if(!await store.first(query('SELECT 1 WHERE '+scope.text,...scope.values))) throw unavailable()
  const [notices, settings, templates, waitlistHistory] = await Promise.all([
    store.list<{event:string;state:string;dueAt:number;attempts:number}>(query(
      'SELECT '+displayEvent+' AS event,state,due_at AS dueAt,attempts FROM communication_outbox o WHERE business_id=? AND '+scope.text+
      ' ORDER BY created_at DESC,event LIMIT 40',business,...scope.values)),
    store.first<{ upcomingTurnThreshold: number; followupEnabled: number; followupDelayMinutes: number; followupMessage: string }>(query(
      `SELECT upcoming_turn_threshold AS upcomingTurnThreshold,followup_enabled AS followupEnabled,
         followup_delay_minutes AS followupDelayMinutes,followup_message AS followupMessage
       FROM communication_settings WHERE business_id=? AND ${scope.text}`, business, ...scope.values)),
    store.list<{ channel: string; eventType: string; version: number; subject: string; body: string }>(query(
      `SELECT t.channel,t.event_type AS eventType,t.active_version AS version,r.subject,r.body
       FROM communication_templates t
       JOIN communication_template_revisions r ON r.business_id=t.business_id AND r.channel=t.channel
         AND r.event_type=t.event_type AND r.version=t.active_version
       WHERE t.business_id=? AND ${scope.text} ORDER BY t.channel,t.event_type`, business, ...scope.values)),
    store.list<{attempt:string;event:string;at:number;source:string;publishedAt:number|null;closedAt:number|null;active:number}>(query(
      `SELECT h.attempt_id AS attempt,h.event,h.at,h.source,n.published_at AS publishedAt,n.closed_at AS closedAt,
         CASE WHEN h.event='available' AND n.closed_at IS NULL AND n.published_at IS NOT NULL
           AND r.state='offered' AND r.expires_at>${DB_NOW} AND a.status='cancelled'
           AND ${verifiedWaitlistVacancy} AND ${vacantWaitlistCapacity}
           AND EXISTS(SELECT 1 FROM business_profiles p WHERE p.business_id=h.business_id AND p.published=1)
           AND EXISTS(SELECT 1 FROM booking_waitlist_offers o WHERE o.business_id=h.business_id
             AND o.cancelled_id=h.cancelled_id AND o.waitlist_id=h.waitlist_id AND o.accepted_id IS NULL
             AND o.expires_at=r.expires_at)
           AND NOT EXISTS(SELECT 1 FROM restore_quarantine)
           AND NOT EXISTS(SELECT 1 FROM booking_waitlist_withdrawals w
             WHERE w.business_id=h.business_id AND w.waitlist_id=h.waitlist_id)
           THEN 1 ELSE 0 END AS active
       FROM communication_waitlist_events h
       JOIN booking_waitlist_offer_receipts r USING(business_id,cancelled_id,generation,attempt_id)
       JOIN appointments a ON a.business_id=h.business_id AND a.id=h.cancelled_id
       LEFT JOIN communication_waitlist_native n ON n.business_id=h.business_id AND n.attempt_id=h.attempt_id
       WHERE h.business_id=? AND ${scope.text} ORDER BY h.at DESC,h.attempt_id,h.event LIMIT 40`,business,...scope.values)),
  ])
  return {
    notices,
    waitlistHistory,
    settings: settings ? { ...settings, followupEnabled: Boolean(settings.followupEnabled) }
      : { upcomingTurnThreshold: 2, followupEnabled: false, followupDelayMinutes: 60, followupMessage: '' },
    templates,
    approvedEvents: approvedNotificationEvents,
  }
}

export async function saveCommunicationSettings(
  store: Store,
  business: string,
  session: Session,
  input: Record<string, unknown>,
) {
  requireFresh(session)
  const scope = workspaceGuard(session, business, 'manager')
  const threshold = integer(input.upcomingTurnThreshold, 1, 10)
  const followupEnabled = flag(input.followupEnabled)
  const followupDelayMinutes = integer(input.followupDelayMinutes, 5, 10080)
  const followupMessage = text(input.followupMessage, 280)
  const done = await guardedWrite(
    store,
    { type: 'communications.settings.saved', actor: session.userId, business },
    scope,
    gate => [
      query(`INSERT INTO communication_settings SELECT ?,?,?,?,?,${DB_NOW} WHERE ${gate.text}
        ON CONFLICT(business_id) DO UPDATE SET upcoming_turn_threshold=excluded.upcoming_turn_threshold,
          followup_enabled=excluded.followup_enabled,followup_delay_minutes=excluded.followup_delay_minutes,
          followup_message=excluded.followup_message,updated_at=excluded.updated_at`,
      business, threshold, followupEnabled, followupDelayMinutes, followupMessage, ...gate.values),
    ],
  )
  if (!done) throw unavailable()
  return { upcomingTurnThreshold: threshold, followupEnabled: Boolean(followupEnabled), followupDelayMinutes, followupMessage }
}

export async function saveNotificationTemplate(
  store: Store,
  business: string,
  session: Session,
  input: Record<string, unknown>,
) {
  requireFresh(session)
  const scope = workspaceGuard(session, business, 'manager')
  const validated = validateNotificationTemplate(input.channel, input.eventType, input.subject, input.body)
  if (!validated.ok) throw invalidTemplate(validated.error)
  const current = await store.first<{ version: number }>(query(
    `SELECT coalesce(max(version),0) AS version FROM communication_template_revisions
     WHERE business_id=? AND channel=? AND event_type=? AND ${scope.text}`,
    business, validated.channel, validated.eventType, ...scope.values))
  if (!current && !await store.first(query(`SELECT 1 WHERE ${scope.text}`, ...scope.values))) throw unavailable()
  const nextVersion = (current?.version ?? 0) + 1
  const versionGate = and(scope, query(
    `coalesce((SELECT max(version) FROM communication_template_revisions
      WHERE business_id=? AND channel=? AND event_type=?),0)=?`,
    business, validated.channel, validated.eventType, nextVersion - 1))
  const saved = await guardedWrite(
    store,
    { type: 'communications.template.saved', actor: session.userId, business },
    versionGate,
    gate => [
      query(`INSERT INTO communication_template_revisions SELECT ?,?,?,?,?,?,?,${DB_NOW} WHERE ${gate.text}`,
        business, validated.channel, validated.eventType, nextVersion, validated.subject, validated.body, session.userId, ...gate.values),
      query(`INSERT INTO communication_templates SELECT ?,?,?,?,${DB_NOW} WHERE ${gate.text}
        ON CONFLICT(business_id,channel,event_type) DO UPDATE SET active_version=excluded.active_version,updated_at=excluded.updated_at`,
      business, validated.channel, validated.eventType, nextVersion, ...gate.values),
    ],
  )
  if (!saved) throw new Rejected(409, 'template_version_conflict')
  return { channel: validated.channel, eventType: validated.eventType, version: nextVersion, subject: validated.subject, body: validated.body }
}

export async function previewNotificationTemplate(
  store: Store,
  business: string,
  session: Session,
  input: Record<string, unknown>,
) {
  const scope = workspaceReadGuard(session, business, true)
  if (!await store.first(query('SELECT 1 WHERE ' + scope.text, ...scope.values))) throw unavailable()
  const channel = input.channel === 'email' ? 'email' : 'in-app'
  const eventType = String(input.eventType ?? '') as NotificationEventType
  const defaults = defaultNotificationTemplates[eventType]
  if (!defaults) throw invalidTemplate('invalid_event_type')
  const subject = input.subject !== undefined ? input.subject : defaults.subject
  const body = input.body !== undefined ? input.body : defaults.body
  const validated = validateNotificationTemplate(channel, eventType, subject, body)
  if (!validated.ok) throw invalidTemplate(validated.error)
  const sampleRaw = typeof input.variables === 'object' && input.variables !== null && !Array.isArray(input.variables)
    ? input.variables as Record<string, unknown> : {}
  const sample: Partial<Record<TemplateVariable, string>> = {
    customerName: String(sampleRaw.customerName ?? 'Asha Rao'),
    businessName: String(sampleRaw.businessName ?? 'Demo Studio'),
    branchName: String(sampleRaw.branchName ?? 'Main branch'),
    serviceName: String(sampleRaw.serviceName ?? 'Consultation'),
    token: String(sampleRaw.token ?? '12'),
    appointmentTime: String(sampleRaw.appointmentTime ?? '2026-12-15 10:30'),
    queuePosition: String(sampleRaw.queuePosition ?? '2'),
    amount: String(sampleRaw.amount ?? '500.00'),
    currency: String(sampleRaw.currency ?? 'INR'),
    paymentState: String(sampleRaw.paymentState ?? 'awaiting verification'),
  }
  return {
    ...renderNotificationTemplate({ subject: validated.subject, body: validated.body }, sample),
    variables: validated.variables,
    safe: true,
  }
}

export async function testEmailTemplateDelivery(
  store: Store,
  business: string,
  session: Session,
  input: Record<string, unknown>,
) {
  requireFresh(session)
  const scope = workspaceGuard(session, business, 'manager')
  if (!await store.first(query('SELECT 1 WHERE ' + scope.text, ...scope.values))) throw unavailable()
  const recipient = text(input.recipient, 120, true)
  const rendered = await previewNotificationTemplate(store, business, session, { ...input, channel: 'email' })
  const capture = new LocalEmailCapture()
  const key = `${business}:${String(input.eventType ?? '')}:${Date.now()}`
  const outcome = await capture.send({ key, recipient, subject: rendered.subject, text: rendered.body })
  return {
    captured: outcome === 'captured',
    outcome,
    externalDelivery: false,
    recipient,
    subject: rendered.subject,
    text: rendered.body,
  }
}

export async function generateUpcomingTurnNotifications(store: Store, business: string, branchId?: string,
  commitScope:Query=query('1'),laneId?:string,commands?:Query[]) {
  const settings = await store.first<{ threshold: number }>(query(
    `SELECT upcoming_turn_threshold AS threshold FROM communication_settings WHERE business_id=?`, business))
  const threshold = settings?.threshold ?? 2
  const lanes = await store.list<{
    id: string; epoch: string; mode: QueuePolicy['mode']; appointmentStreak: number
    earlyMinutes: number; lateMinutes: number; fairnessMinutes: number; burstLimit: number
  }>(query(
    `SELECT l.id,l.epoch,l.mode,l.appointment_streak AS appointmentStreak,
       coalesce(p.early_minutes,10) AS earlyMinutes,coalesce(p.late_minutes,15) AS lateMinutes,
       coalesce(p.fairness_minutes,40) AS fairnessMinutes,coalesce(p.burst_limit,2) AS burstLimit
     FROM queue_lanes l LEFT JOIN queue_lane_policies p ON p.business_id=l.business_id AND p.lane_id=l.id
     WHERE l.business_id=? AND l.status='open' AND (? IS NULL OR l.branch_id=?)
       AND (? IS NULL OR l.id=?) ORDER BY l.id LIMIT 16`,
    business, branchId ?? null, branchId ?? null,laneId??null,laneId??null))
  if (!lanes.length) return 0
  let queued = 0
  const now = Date.now()
  for (const lane of lanes) {
    const rows = await store.list<{
      id: string; kind: VisitKind; visitId: string; serviceId: string; source: 'appointment' | 'walk-in'
      joinedAt: number; priority: number; servicePriority: number; staffId: string | null; durationMinutes: number; appointmentAt: number | null
    }>(query(
      `SELECT e.id,CASE WHEN e.appointment_id IS NULL THEN 'walk-in' ELSE 'appointment' END AS kind,
         coalesce(e.appointment_id,e.id) AS visitId,e.service_id AS serviceId,e.source,e.joined_at AS joinedAt,
         e.priority,s.queue_priority AS servicePriority,e.staff_id AS staffId,
         s.duration_minutes+s.before_minutes+s.after_minutes AS durationMinutes,a.starts_at AS appointmentAt
       FROM queue_entries e
       JOIN operation_services s ON s.business_id=e.business_id AND s.id=e.service_id
       LEFT JOIN appointments a ON a.business_id=e.business_id AND a.id=e.appointment_id
       WHERE e.business_id=? AND e.lane_id=? AND e.status='waiting'
       ORDER BY e.joined_at,e.id LIMIT 64`, business, lane.id))
    if (!rows.length) continue
    const candidates: QueueCandidate[] = rows.map(row => ({
      id: row.id, laneId: lane.id, serviceId: row.serviceId, source: row.source, joinedAt: row.joinedAt,
      eligibleAt: row.appointmentAt == null ? row.joinedAt : Math.max(row.joinedAt, row.appointmentAt - lane.earlyMinutes * 60_000),
      appointmentAt: row.appointmentAt ?? undefined, manualPriority: row.priority, servicePriority: row.servicePriority,
      assignedStaffId: row.staffId ?? undefined, durationMinutes: row.durationMinutes,
    }))
    const ranked = rankWaitingCandidates(
      candidates,
      now,
      { mode: lane.mode, maxWalkInWaitMinutes: lane.fairnessMinutes, appointmentGraceMinutes: lane.lateMinutes, appointmentBurstLimit: lane.burstLimit },
      lane.appointmentStreak,
    )
    const approaching = new Set(ranked.slice(0, threshold).map(item => item.id))
    const eligible = rows.filter(row => approaching.has(row.id))
    if (!eligible.length) continue
    const origin = `upcoming:${lane.id}:${lane.epoch}`
    const stmts = eligible.map(row => query(
      `INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,due_at,created_at)
       SELECT ?,?,?,?,'upcoming_turn',${DB_NOW},${DB_NOW}
       WHERE ${commitScope.text} AND NOT EXISTS(SELECT 1 FROM restore_quarantine)
         AND EXISTS(SELECT 1 FROM businesses t WHERE t.id=? AND t.status='active')
         AND EXISTS(SELECT 1 FROM communication_preferences p WHERE p.business_id=? AND p.kind=? AND p.visit_id=? AND p.enabled=1)
         AND EXISTS(SELECT 1 FROM queue_entries e JOIN queue_lanes l ON l.business_id=e.business_id AND l.id=e.lane_id
           WHERE e.business_id=? AND e.id=? AND e.status='waiting' AND l.id=? AND l.epoch=? AND l.status='open')
       ON CONFLICT DO NOTHING`,
      business,row.kind,row.visitId,origin,...commitScope.values,business,business,row.kind,row.visitId,business,row.id,lane.id,lane.epoch))
    if(commands) {
      commands.push(...stmts)
      continue
    }
    const res = await store.batch(stmts)
    queued += res.reduce((sum, item) => sum + (item.meta.changes ?? 0), 0)
  }
  return queued
}

interface Pending {
  kind:VisitKind;visitId:string;origin:string;event:string;attempts:number
}

export const currentReminder = `EXISTS(SELECT 1 FROM appointments a
  JOIN operation_branches b ON b.business_id=a.business_id AND b.id=a.branch_id AND b.active=1
  LEFT JOIN appointment_reminder_policy p ON p.business_id=a.business_id AND p.branch_id=a.branch_id
  WHERE a.business_id=o.business_id AND a.id=o.visit_id AND a.version=o.appointment_version
    AND a.status='confirmed' AND a.starts_at>${DB_NOW}
    AND (o.origin LIKE 'reminder:manual:%' OR (o.origin LIKE 'reminder:24:%' AND p.day_before=1)
      OR (o.origin LIKE 'reminder:2:%' AND p.two_hours_before=1)
      OR EXISTS(SELECT 1 FROM appointment_attendance r WHERE r.business_id=a.business_id AND r.appointment_id=a.id
        AND r.revision=a.version AND ((o.origin='attendance:request:'||a.version AND r.expires_at>${DB_NOW} AND r.response IS NULL)
          OR (o.origin='attendance:response:'||a.version AND r.response IS NOT NULL)))
      OR (o.origin='appointment:'||o.appointment_version AND p.business_id IS NULL))
    AND NOT EXISTS(SELECT 1 FROM guest_credential_families f WHERE f.business_id=a.business_id AND f.family_kind='appointment'
      AND f.family_visit_id=a.id AND f.fully_revoked=1)
    AND NOT EXISTS(SELECT 1 FROM restore_quarantine))`
const currentUpcoming = "EXISTS(SELECT 1 FROM queue_entries e JOIN queue_lanes l ON l.business_id=e.business_id AND l.id=e.lane_id"+
  " WHERE e.business_id=o.business_id AND coalesce(e.appointment_id,e.id)=o.visit_id AND e.status='waiting' AND l.status='open'"+
  " AND o.origin='upcoming:'||l.id||':'||l.epoch)"

async function expandQueueNotice(store: Store, business: string, session: Session) {
  const scope = workspaceGuard(session, business, 'manager')
  const pending = await store.first<{ lane_id: string; epoch: string; event_version: number; event: string; event_at: number; cursor: string }>(query(
    `SELECT lane_id,epoch,event_version,event,event_at,cursor FROM communication_fanout
     WHERE business_id=? AND completed=0 AND ${scope.text} ORDER BY event_at,lane_id,epoch,event_version LIMIT 1`,
    business, ...scope.values))
  if (!pending) return
  const position = [business, pending.lane_id, pending.epoch, pending.event_version, pending.cursor] as const
  const slice = query(`SELECT id FROM queue_entries WHERE business_id=? AND lane_id=? AND id>?
    AND status IN ('waiting','called') AND joined_at<=? ORDER BY id LIMIT 32`,
  business, pending.lane_id, pending.cursor, pending.event_at)
  const rows = await store.list<{ id: string }>(slice)
  const end = rows.at(-1)?.id ?? pending.cursor
  const current = query(`EXISTS(SELECT 1 FROM communication_fanout
    WHERE business_id=? AND lane_id=? AND epoch=? AND event_version=? AND cursor=? AND completed=0)`, ...position)
  await guardedWrite(store, { type: 'communications.fanout.expanded', actor: session.userId, business }, and(scope, current), gate => [
    query(`INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,due_at,created_at)
      SELECT p.business_id,p.kind,p.visit_id,?,?,?,? FROM queue_entries e
      JOIN communication_preferences p ON p.business_id=e.business_id AND p.visit_id=coalesce(e.appointment_id,e.id)
        AND p.kind=CASE WHEN e.appointment_id IS NULL THEN 'walk-in' ELSE 'appointment' END
      JOIN queue_lanes l ON l.business_id=e.business_id AND l.id=e.lane_id AND l.epoch=?
      WHERE e.business_id=? AND e.lane_id=? AND e.id>? AND e.id<=? AND e.status IN ('waiting','called')
        AND e.joined_at<=? AND p.enabled=1 AND p.changed_at<=? AND ${gate.text}
      ON CONFLICT DO NOTHING`, `queue:${pending.lane_id}:${pending.epoch}:${pending.event_version}`, pending.event,
    pending.event_at, pending.event_at, pending.epoch, business, pending.lane_id, pending.cursor, end,
    pending.event_at, pending.event_at, ...gate.values),
    query(`UPDATE communication_fanout SET cursor=?,completed=?
      WHERE business_id=? AND lane_id=? AND epoch=? AND event_version=? AND cursor=? AND ${gate.text}`,
    end, Number(rows.length < 32), ...position, ...gate.values),
  ])
}

export async function processLocalCommunications(store:Store,business:string,session:Session,transport:LocalNotificationTransport=inAppTransport) {
  requireFresh(session)
  const scope=workspaceGuard(session,business,'manager')
  await expandQueueNotice(store, business, session)
  await generateUpcomingTurnNotifications(store,business,undefined,scope)
  const due=await store.list<Pending>(query(
    "SELECT kind,visit_id AS visitId,origin,event,attempts FROM communication_outbox WHERE business_id=? AND state='pending'"+
    ' AND due_at<='+DB_NOW+' AND '+scope.text+' ORDER BY due_at,kind,visit_id,origin,event LIMIT 20',business,...scope.values))
  if(!due.length) return communicationsDesk(store,business,session)
  const consent="EXISTS(SELECT 1 FROM communication_preferences p WHERE p.business_id=o.business_id AND p.kind=o.kind AND p.visit_id=o.visit_id AND p.enabled=1)"
  const eligible='('+consent+" AND (o.event<>'appointment_reminder' OR "+currentReminder+") AND (o.event<>'upcoming_turn' OR "+currentUpcoming+'))'
  const applicable=and(scope,query("EXISTS(SELECT 1 FROM communication_outbox WHERE business_id=? AND state='pending'"+
    ' AND due_at<='+DB_NOW+')',business))
  const applied=await guardedWrite(store,{type:'communications.local.processed',actor:session.userId,business},applicable,gate=>
    due.map(job=>{
      const delivery=deliveryUpdate(transport.evaluate({event:job.event,deliveryKey:JSON.stringify([business,job.kind,job.visitId,job.origin,job.event])}),
        job.attempts,Date.now())
      return query('UPDATE communication_outbox AS o SET state=CASE WHEN NOT '+consent+" THEN 'suppressed'"+
        " WHEN (event='appointment_reminder' AND NOT "+currentReminder+") OR (event='upcoming_turn' AND NOT "+currentUpcoming+") THEN 'stale' ELSE ? END,"+
        ' recorded_at=CASE WHEN ?=1 AND '+eligible+' THEN '+DB_NOW+' ELSE NULL END,'+
        ' attempts=CASE WHEN '+eligible+' THEN ? ELSE o.attempts END,due_at=?'+
        " WHERE business_id=? AND kind=? AND visit_id=? AND origin=? AND event=? AND attempts=? AND state='pending'"+
        ' AND due_at<='+DB_NOW+' AND '+gate.text,
        delivery.state,Number(delivery.state==='recorded'),delivery.attempts,delivery.dueAt,
        business,job.kind,job.visitId,job.origin,job.event,job.attempts,...gate.values)
    }))
  if(!applied && !await store.first(query('SELECT 1 WHERE '+scope.text,...scope.values))) throw unavailable()
  return communicationsDesk(store,business,session)
}

export const communicationNotificationAccess = { appointment: 'X-Booking-Key', 'walk-in': 'X-Queue-Key' } as const

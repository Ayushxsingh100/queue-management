import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { deliveryUpdate, inAppTransport, type LocalNotificationTransport } from '../domain/notifications'
import { guestScope } from './booking'
import { guestAccess } from './queue'
import { flag } from './operations-input'
import { workspaceGuard, workspaceReadGuard } from './profile'

export type VisitKind = 'appointment' | 'walk-in'
const unavailable = () => new Rejected(404,'communication_unavailable')

async function visitAuthority(kind:VisitKind,visitId:string,key:string|undefined) {
  if(kind==='appointment') {
    const scope=await guestScope(visitId,key)
    return query('SELECT a.business_id AS businessId,a.id,a.status,a.version,a.starts_at AS startsAt'+
      ' FROM appointments a WHERE '+scope.text,...scope.values)
  }
  const scope=await guestAccess(visitId,key)
  return query('SELECT e.business_id AS businessId,e.id,e.status,e.version,NULL AS startsAt'+
    " FROM queue_entries e WHERE e.source='walk-in' AND "+scope.text,...scope.values)
}

type Visit = {businessId:string;id:string;status:string;version:number;startsAt:number|null}
type VisitPreference = {enabled:number}

export async function guestCommunications(store:Store,kind:VisitKind,visitId:string,key:string|undefined) {
  const authority=await visitAuthority(kind,visitId,key)
  const visit=await store.first<Visit>(authority)
  if(!visit) throw unavailable()
  const current=query('EXISTS(SELECT 1 FROM ('+authority.text+') WHERE businessId=?)',...authority.values,visit.businessId)
  const pref=await store.first<VisitPreference>(query(
    'SELECT enabled FROM communication_preferences WHERE business_id=? AND kind=? AND visit_id=? AND '+current.text,
    visit.businessId,kind,visit.id,...current.values))
  const enabled=pref?.enabled===1
  const notices=enabled ? await store.list<{event:string;at:number}>(query(
    'SELECT o.event,o.recorded_at AS at FROM communication_outbox o JOIN communication_preferences p USING(business_id,kind,visit_id)'+
    " WHERE o.business_id=? AND o.kind=? AND o.visit_id=? AND o.state='recorded' AND p.enabled=1 AND "+current.text+
    ' ORDER BY o.recorded_at DESC,o.created_at DESC LIMIT 20',visit.businessId,kind,visit.id,...current.values)) : []
  return {enabled,notices}
}

export async function changeCommunicationPreference(store:Store,kind:VisitKind,visitId:string,key:string|undefined,input:Record<string,unknown>) {
  const enabled=flag(input.enabled)
  const authority=await visitAuthority(kind,visitId,key)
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
  return guestCommunications(store,kind,visitId,key)
}

export async function communicationsDesk(store:Store,business:string,session:Session) {
  const scope=workspaceReadGuard(session,business,true)
  if(!await store.first(query('SELECT 1 WHERE '+scope.text,...scope.values))) throw unavailable()
  return {notices:await store.list<{event:string;state:string;dueAt:number;attempts:number}>(query(
    'SELECT event,state,due_at AS dueAt,attempts FROM communication_outbox WHERE business_id=? AND '+scope.text+
    ' ORDER BY created_at DESC,event LIMIT 40',business,...scope.values))}
}

interface Pending {
  kind:VisitKind;visitId:string;origin:string;event:string;attempts:number
}

const currentReminder = "EXISTS(SELECT 1 FROM appointments a WHERE a.business_id=o.business_id AND a.id=o.visit_id"+
  " AND a.version=o.appointment_version AND a.status='confirmed' AND a.starts_at>"+DB_NOW+')'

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
  const due=await store.list<Pending>(query(
    "SELECT kind,visit_id AS visitId,origin,event,attempts FROM communication_outbox WHERE business_id=? AND state='pending'"+
    ' AND due_at<='+DB_NOW+' AND '+scope.text+' ORDER BY due_at,kind,visit_id,origin,event LIMIT 20',business,...scope.values))
  if(!due.length) return communicationsDesk(store,business,session)
  const consent="EXISTS(SELECT 1 FROM communication_preferences p WHERE p.business_id=o.business_id AND p.kind=o.kind AND p.visit_id=o.visit_id AND p.enabled=1)"
  const eligible='('+consent+" AND (o.event<>'appointment_reminder' OR "+currentReminder+'))'
  const applicable=and(scope,query("EXISTS(SELECT 1 FROM communication_outbox WHERE business_id=? AND state='pending'"+
    ' AND due_at<='+DB_NOW+')',business))
  const applied=await guardedWrite(store,{type:'communications.local.processed',actor:session.userId,business},applicable,gate=>
    due.map(job=>{
      const delivery=deliveryUpdate(transport.evaluate({event:job.event,deliveryKey:JSON.stringify([business,job.kind,job.visitId,job.origin,job.event])}),
        job.attempts,Date.now())
      return query('UPDATE communication_outbox AS o SET state=CASE WHEN NOT '+consent+" THEN 'suppressed'"+
        " WHEN event='appointment_reminder' AND NOT "+currentReminder+" THEN 'stale' ELSE ? END,"+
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

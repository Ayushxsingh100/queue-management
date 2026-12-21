import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Query, type Store } from '../persistence/d1/store'
import { appointmentGuard } from './operational-permissions'
import { integer } from './operations-input'
import { schedulingAssert } from './scheduling'

export interface AppointmentActionFence { gate:Query; receipt:Query }

export const attendanceStatus = `coalesce((SELECT CASE
  WHEN r.response IS NOT NULL THEN r.response
  WHEN r.expires_at<=${DB_NOW} THEN 'expired'
  ELSE 'awaiting' END
  FROM appointment_attendance r
  WHERE r.business_id=a.business_id AND r.appointment_id=a.id AND r.revision=a.version),'unrequested')`

const activeWorkflow = query(`a.status='confirmed' AND a.starts_at>${DB_NOW}
  AND EXISTS(SELECT 1 FROM operation_branches b WHERE b.business_id=a.business_id AND b.id=a.branch_id AND b.active=1)
  AND NOT EXISTS(SELECT 1 FROM restore_quarantine)`)

const conflict = () => new Rejected(409,'appointment_change_unavailable')

export async function requestAttendance(store:Store,business:string,appointment:string,session:Session,input:Record<string,unknown>) {
  requireFresh(session)
  const revision=integer(input.revision,1,Number.MAX_SAFE_INTEGER)
  const scope=and(query('a.business_id=? AND a.id=? AND a.version=?',business,appointment,revision),
    appointmentGuard(session,business,'appointment.confirm'),activeWorkflow)
  const applied=await guardedWrite(store,{type:'appointment.attendance.requested',actor:session.userId,business},
    query(`EXISTS(SELECT 1 FROM appointments a WHERE ${scope.text} AND a.starts_at>${DB_NOW}+1000
      AND ${attendanceStatus}='unrequested')`,...scope.values),gate=>[
      query(`INSERT INTO appointment_attendance(business_id,appointment_id,revision,requested_at,expires_at)
        SELECT a.business_id,a.id,a.version,${DB_NOW},min(a.starts_at,${DB_NOW}+86400000)
        FROM appointments a WHERE ${scope.text} AND ${gate.text} AND a.starts_at>${DB_NOW}+1000`,...scope.values,...gate.values),
    ])
  if (!applied) throw conflict()
  return {attendanceStatus:'awaiting'}
}

export async function respondToAttendance(store:Store,customerScope:Query,input:Record<string,unknown>,action?:AppointmentActionFence) {
  const response=input.response
  if (response!=='confirmed' && response!=='declined') throw new Rejected(400,'invalid_attendance_response')
  const revision=integer(input.revision,1,Number.MAX_SAFE_INTEGER)
  const scope=and(customerScope,activeWorkflow,query('a.version=?',revision),action?.gate ?? query('1'))
  const authorized=`EXISTS(SELECT 1 FROM appointments a WHERE a.business_id=r.business_id
    AND a.id=r.appointment_id AND ${scope.text})`
  const update=query(
    `UPDATE appointment_attendance AS r SET response=?,responded_at=${DB_NOW}
     WHERE r.revision=? AND r.response IS NULL AND r.expires_at>${DB_NOW} AND ${authorized} RETURNING response`,
  response,revision,...scope.values)
  if(action) {
    const results=await store.batch([update,action.receipt,schedulingAssert(query('changes()=1'))])
    if(results[0]?.results.length!==1) throw conflict()
    return {attendanceStatus:response}
  }
  const result=await store.first<{response:string}>(update)
  if (!result && !await store.first(query(`SELECT 1 FROM appointment_attendance r
    WHERE r.revision=? AND r.response=? AND ${authorized}`,revision,response,...scope.values))) throw conflict()
  return {attendanceStatus:response}
}

export async function requestManualReminder(store:Store,business:string,appointment:string,session:Session,input:Record<string,unknown>,key:string) {
  requireFresh(session)
  if (!/^[a-z0-9-]{16,56}$/.test(key)) throw new Rejected(400,'invalid_idempotency_key')
  const revision=integer(input.revision,1,Number.MAX_SAFE_INTEGER)
  const origin='reminder:manual:'+key
  const scope=and(query('a.business_id=? AND a.id=? AND a.version=?',business,appointment,revision),
    appointmentGuard(session,business,'appointment.confirm'),activeWorkflow)
  const subject=`FROM appointments a JOIN communication_preferences p ON p.business_id=a.business_id
    AND p.kind='appointment' AND p.visit_id=a.id AND p.enabled=1 WHERE ${scope.text}`
  const available=query(`EXISTS(SELECT 1 ${subject}) AND NOT EXISTS(SELECT 1 FROM communication_outbox
    WHERE business_id=? AND kind='appointment' AND visit_id=? AND event='appointment_reminder'
      AND (origin=? OR (origin LIKE 'reminder:manual:%' AND created_at>${DB_NOW}-900000)))`,
  ...scope.values,business,appointment,origin)
  const applied=await guardedWrite(store,{type:'appointment.reminder.requested',actor:session.userId,business},available,gate=>[
    query(`INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,appointment_version,due_at,created_at)
      SELECT a.business_id,'appointment',a.id,?,'appointment_reminder',a.version,${DB_NOW},${DB_NOW}
      ${subject} AND ${gate.text}`,origin,...scope.values,...gate.values),
  ])
  if (!applied && !await store.first(query(`SELECT 1 ${subject} AND EXISTS(SELECT 1 FROM communication_outbox
    WHERE business_id=a.business_id AND kind='appointment' AND visit_id=a.id AND origin=?
      AND event='appointment_reminder' AND appointment_version=a.version)`,...scope.values,origin))) throw conflict()
  return {accepted:true}
}

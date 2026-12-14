import { and, sessionGuard, type Session } from '../identity/authority'
import { query, type Query, type Value } from '../persistence/d1/store'
import { workspaceGuard } from './profile'

export const permissions = [
  'staff.manage','service.manage','schedule.manage','appointment.read','appointment.create','appointment.reschedule',
  'appointment.cancel','appointment.confirm','appointment.check-in','queue.walk-in','queue.read','queue.call','queue.serve',
  'queue.complete','queue.skip','queue.transfer','queue.reassign','queue.priority','queue.configure','crm.read','crm.edit',
  'analytics.read','crm.export','financial.access','membership.admin','ownership.admin','guest.recover',
] as const

export type OperationalPermission = typeof permissions[number]
const reception = new Set<OperationalPermission>([
  'appointment.read','appointment.create','appointment.reschedule','appointment.cancel','appointment.confirm',
  'appointment.check-in','queue.walk-in','queue.read','queue.call','queue.serve','queue.complete','queue.skip','queue.transfer',
  'guest.recover',
])
const employee = new Set<OperationalPermission>(['queue.read','queue.serve','queue.complete'])
const sensitive = new Set<OperationalPermission>([
  'staff.manage','service.manage','schedule.manage','queue.configure','queue.priority','queue.reassign',
  'crm.edit','crm.export','financial.access','membership.admin','ownership.admin','guest.recover',
])

export function permissionIsSensitive(permission:OperationalPermission) {
  return sensitive.has(permission)
}

type Resource = { branch:Query; staff?:Query; service?:Query }
export function operationalGuard(session:Session,business:string,permission:OperationalPermission,resource?:Resource,write=false) {
  if(permission==='financial.access') return query('0')
  const active=resource ? query('EXISTS(SELECT 1 FROM operation_branches ob WHERE ob.business_id=? AND ob.id='+resource.branch.text+
    ' AND ob.active=1)',business,...resource.branch.values) : query('1')
  if(write && sensitive.has(permission)) {
    if(resource && permission==='queue.configure') return and(workspaceGuard(session,business),sessionGuard(session,true),active,query(
      "EXISTS(SELECT 1 FROM memberships m WHERE m.business_id=? AND m.user_id=? AND m.role_id IN ('owner','administrator'))"+
      " OR EXISTS(SELECT 1 FROM branch_grants g WHERE g.business_id=? AND g.user_id=? AND g.role_id='branch-administrator' AND g.branch_id="+resource.branch.text+')',
      business,session.userId,business,session.userId,...resource.branch.values))
    return and(workspaceGuard(session,business,permission==='ownership.admin'?'owner':'manager'),active)
  }
  const grants:Query[]=[]
  if(resource && reception.has(permission)) grants.push(query(
    "m.role_id='receptionist' OR EXISTS(SELECT 1 FROM branch_grants g WHERE g.business_id=m.business_id AND g.user_id=m.user_id"+
    " AND g.role_id IN('receptionist','branch-administrator') AND g.branch_id="+resource.branch.text+')',...resource.branch.values))
  if(resource?.staff && employee.has(permission)) grants.push(query(
    "EXISTS(SELECT 1 FROM queue_active_staff_branch t JOIN operation_staff s ON s.business_id=t.business_id AND s.id=t.staff_id"+
    ' WHERE t.business_id=m.business_id AND s.user_id=m.user_id AND t.branch_id='+resource.branch.text+
    ' AND t.staff_id='+resource.staff.text+(resource.service ? ' AND EXISTS(SELECT 1 FROM operation_service_staff ss'+
      ' JOIN queue_active_service_branch sv ON sv.business_id=ss.business_id AND sv.service_id=ss.service_id'+
      ' WHERE ss.business_id=t.business_id AND ss.staff_id=t.staff_id AND sv.branch_id=t.branch_id'+
      ' AND ss.service_id='+resource.service.text+')' : '')+" AND (m.role_id='staff' OR EXISTS(SELECT 1 FROM branch_grants g"+
    " WHERE g.business_id=m.business_id AND g.user_id=m.user_id AND g.role_id='staff' AND g.branch_id=t.branch_id)))",
    ...resource.branch.values,...resource.staff.values,...(resource.service?.values ?? [])))
  const manager="m.role_id IN ('owner','administrator')"
  const clauses=[manager,...grants.map(grant=>'('+active.text+' AND ('+grant.text+'))')]
  const values:Value[]=grants.flatMap(grant=>[...active.values,...grant.values])
  return and(workspaceGuard(session,business),write ? active : query('1'),query(
    "EXISTS(SELECT 1 FROM memberships m WHERE m.business_id=? AND m.user_id=? AND m.status='active' AND ("+clauses.join(' OR ')+'))',
    business,session.userId,...values))
}

export function appointmentGuard(session:Session,business:string,permission:OperationalPermission) {
  return operationalGuard(session,business,permission,{branch:query('a.branch_id')},permission!=='appointment.read')
}

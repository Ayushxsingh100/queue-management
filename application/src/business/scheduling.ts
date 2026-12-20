import { and, DB_NOW, requireFresh, sessionGuard, type Session } from '../identity/authority'
import { isConstraint } from '../identity/passkeys'
import { Rejected } from '../identity/protocol'
import { query, type Query, type Store } from '../persistence/d1/store'
import { operationalGuard } from './operational-permissions'
import { id, integer, invalid, text } from './operations-input'

const allocationModes = ['selected', 'next', 'round-robin', 'workload'] as const
type Allocation = typeof allocationModes[number]
type Settings = { allocation: Allocation; suggestPublic: number }
const missing = () => new Rejected(404, 'scheduling_unavailable')
const conflict = () => new Rejected(409, 'scheduling_conflict')

export function schedulingAssert(predicate: Query) {
  return query('INSERT INTO scheduling_commit_guard(ok) SELECT CASE WHEN ' + predicate.text + ' THEN 1 ELSE 0 END', ...predicate.values)
}

function branchGuard(session: Session, business: string, branch: string, permission: 'schedule.manage' | 'appointment.create' | 'appointment.read' | 'appointment.cancel') {
  return operationalGuard(session, business, permission, { branch: query('?', branch) }, permission !== 'appointment.read')
}

function branchEnabled(business: string, branch: string) {
  return query('EXISTS(SELECT 1 FROM scheduling_branch_settings WHERE business_id=? AND branch_id=?)', business, branch)
}

export function schedulingSettings(store: Store, business: string, branch: string, scope: Query) {
  return store.first<Settings>(query(
    'SELECT allocation,suggest_public AS suggestPublic FROM scheduling_branch_settings WHERE business_id=? AND branch_id=? AND ' + scope.text,
    business, branch, ...scope.values,
  ))
}

export function schedulingAudit(event: string, session: Session, business: string, subject: string) {
  return query('INSERT INTO scheduling_audit VALUES(?,?,?,?,?,'+DB_NOW+')',crypto.randomUUID(),business,session.userId,event,subject)
}

async function commit(store: Store, scope: Query, commands: readonly Query[]) {
  try {
    await store.batch([schedulingAssert(scope), ...commands])
  } catch (error) {
    if (isConstraint(error, 'appointment_scheduling_stale')) throw missing()
    if (isConstraint(error, 'appointment_') || isConstraint(error, 'UNIQUE') || isConstraint(error, 'FOREIGN KEY')) throw conflict()
    throw error
  }
}

export async function schedulingDesk(store: Store, business: string, branch: string, session: Session, cursor?: string) {
  const scope = branchGuard(session, business, branch, 'schedule.manage')
  if (!await store.first(query('SELECT 1 WHERE ' + scope.text, ...scope.values))) throw missing()
  const after = cursor ? id(cursor) : ''
  const [settings, resources, requirements, groups] = await Promise.all([
    schedulingSettings(store, business, branch, scope),
    store.list<{ id:string; label:string; kind:string; active:number; nextReservedAt:number | null }>(query(
      'SELECT r.id,r.label,r.kind,r.active,(SELECT min(c.occupied_from) FROM scheduling_claims c WHERE c.business_id=r.business_id'
      + ' AND c.resource_id=r.id AND c.occupied_to>'+DB_NOW+') AS nextReservedAt FROM scheduling_resource_branches rb JOIN scheduling_resources r'
      + ' ON r.business_id=rb.business_id AND r.id=rb.resource_id WHERE rb.business_id=? AND rb.branch_id=? AND rb.resource_id>? AND '
      + scope.text + ' ORDER BY rb.resource_id LIMIT 51', business, branch, after, ...scope.values,
    )),
    store.list(query(
      'SELECT service_id AS serviceId,resource_id AS resourceId FROM scheduling_requirements WHERE business_id=? AND branch_id=? AND '
      + scope.text + ' ORDER BY service_id,resource_id LIMIT 50', business, branch, ...scope.values,
    )),
    store.list(query(
      'SELECT a.id,a.starts_at AS start,a.status,a.version,g.capacity,g.capacity-(SELECT count(*) FROM scheduling_seats s '
      + 'WHERE s.business_id=g.business_id AND s.appointment_id=g.appointment_id AND s.cancelled_at IS NULL) AS remaining '
      + 'FROM scheduling_groups g JOIN appointments a ON a.business_id=g.business_id AND a.id=g.appointment_id '
      + 'WHERE a.business_id=? AND a.branch_id=? AND a.starts_at>=' + DB_NOW + ' AND ' + scope.text + ' ORDER BY a.starts_at,a.id LIMIT 50',
      business, branch, ...scope.values,
    )),
  ])
  return { settings: settings ?? null, resources: resources.slice(0,50), requirements, groups,
    nextResource: resources.length > 50 ? resources[49]?.id : undefined }
}

export async function configureScheduling(store: Store, business: string, branch: string, session: Session, data: Record<string,unknown>) {
  requireFresh(session)
  const scope = and(branchGuard(session, business, branch, 'schedule.manage'),sessionGuard(session,true))
  const operation = data.operation
  if (operation === 'settings') {
    if (!allocationModes.includes(data.allocation as Allocation) || typeof data.suggestPublic !== 'boolean') return invalid()
    await commit(store, scope, [
      query('INSERT INTO scheduling_branch_settings VALUES(?,?,?,?) ON CONFLICT(business_id,branch_id) '
        + 'DO UPDATE SET allocation=excluded.allocation,suggest_public=excluded.suggest_public',
      business, branch, data.allocation as Allocation, Number(data.suggestPublic)),
      schedulingAudit('scheduling.branch.configure', session, business, branch),
    ])
    return
  }
  const enabled = and(scope, branchEnabled(business, branch))
  if (operation === 'resource.create') {
    const resource = id(data.resourceId), label = text(data.label,80,true), kind = text(data.kind,40,true)
    await commit(store, enabled, [
      query('INSERT INTO scheduling_resources VALUES(?,?,?,?,1)', business, resource, label, kind),
      query('INSERT INTO scheduling_resource_branches VALUES(?,?,?)', business, resource, branch),
      schedulingAudit('scheduling.resource.create', session, business, resource),
    ])
    return
  }
  if (operation === 'resource.share') {
    const resource = id(data.resourceId), source = id(data.sourceBranchId)
    await commit(store, and(enabled, branchGuard(session,business,source,'schedule.manage'), query(
      'EXISTS(SELECT 1 FROM scheduling_resource_branches rb JOIN scheduling_resources r ON r.business_id=rb.business_id AND r.id=rb.resource_id'
      + ' WHERE rb.business_id=? AND rb.resource_id=? AND rb.branch_id=? AND r.active=1)', business, resource, source,
    )), [
      query('INSERT INTO scheduling_resource_branches VALUES(?,?,?)', business, resource, branch),
      schedulingAudit('scheduling.resource.share', session, business, resource),
    ])
    return
  }
  if (operation === 'resource.retire' || operation === 'resource.activate') {
    const resource = id(data.resourceId)
    await commit(store, and(enabled, query(
      'EXISTS(SELECT 1 FROM scheduling_resource_branches WHERE business_id=? AND resource_id=? AND branch_id=?)',
      business, resource, branch,
    )), [
      query('UPDATE scheduling_resources SET active=? WHERE business_id=? AND id=?', Number(operation === 'resource.activate'), business, resource),
      schedulingAudit(operation === 'resource.activate' ? 'scheduling.resource.activate' : 'scheduling.resource.retire', session, business, resource),
    ])
    return
  }
  if (operation === 'resource.reassign') {
    const appointment=id(data.appointmentId), original=id(data.originalId), replacement=id(data.replacementId)
    const reason=text(data.reason,200,true)
    if (original===replacement) return invalid()
    const fromClaim=query('EXISTS(SELECT 1 FROM appointments a JOIN scheduling_claims c'
      +' ON c.business_id=a.business_id AND c.appointment_id=a.id'
      +' JOIN scheduling_requirements r ON r.business_id=a.business_id AND r.branch_id=a.branch_id AND r.service_id=a.service_id'
      +' AND r.resource_id=c.resource_id'
      +" WHERE a.business_id=? AND a.branch_id=? AND a.id=? AND c.resource_id=? AND a.status IN ('pending','confirmed') AND a.occupied_to>"+DB_NOW+')',
    business,branch,appointment,original)
    await commit(store,and(enabled,fromClaim),[
      query('INSERT INTO scheduling_resource_replacements VALUES(?,?,?,?)',business,appointment,original,replacement),
      query('DELETE FROM scheduling_claims WHERE business_id=? AND appointment_id=? AND resource_id=?',business,appointment,original),
      query('INSERT INTO scheduling_claims SELECT business_id,id,?,occupied_from,occupied_to FROM appointments WHERE business_id=? AND id=?',
        replacement,business,appointment),
      query('INSERT INTO scheduling_resource_change_events VALUES(?,?,?,?,?,?,?)',crypto.randomUUID(),business,appointment,session.userId,original,replacement,reason),
      schedulingAudit('scheduling.resource.reassign',session,business,appointment),
    ])
    return
  }

  if (operation === 'requirement.add' || operation === 'requirement.remove') {
    const resource = id(data.resourceId), service = id(data.serviceId)
    const exists = query('EXISTS(SELECT 1 FROM scheduling_requirements WHERE business_id=? AND branch_id=? AND service_id=? AND resource_id=?)',
      business, branch, service, resource)
    await commit(store, operation === 'requirement.add' ? enabled : and(enabled, exists), [
      operation === 'requirement.add'
        ? query('INSERT INTO scheduling_requirements VALUES(?,?,?,?)',business,branch,service,resource)
        : query('DELETE FROM scheduling_requirements WHERE business_id=? AND branch_id=? AND service_id=? AND resource_id=?',
          business,branch,service,resource),
      schedulingAudit(operation === 'requirement.add' ? 'scheduling.requirement.add' : 'scheduling.requirement.remove', session, business, service),
    ])
    return
  }
  if (operation === 'dependent.grant') {
    const grant = id(data.grantId), actor = id(data.actorId), beneficiary = id(data.beneficiaryId)
    const expires = integer(data.expiresAt, Date.now()+1, Date.now()+30*86400000)
    await commit(store, and(enabled, query(
      'EXISTS(SELECT 1 FROM crm_customers WHERE business_id=? AND id=? AND archived=0) AND '
      + "EXISTS(SELECT 1 FROM memberships WHERE business_id=? AND user_id=? AND status='active')",
      business, beneficiary, business, actor,
    )), [
      query("INSERT INTO scheduling_dependent_grants VALUES(?,?,?,?,?,?,NULL,'book')",business,grant,branch,actor,beneficiary,expires),
      schedulingAudit('scheduling.dependent.grant', session, business, grant),
    ])
    return
  }
  if (operation === 'dependent.revoke') {
    const grant = id(data.grantId)
    const pending = 'business_id=? AND id=? AND branch_id=? AND revoked_at IS NULL'
    await commit(store, and(enabled, query('EXISTS(SELECT 1 FROM scheduling_dependent_grants WHERE '+pending+')',business,grant,branch)), [
      query('UPDATE scheduling_dependent_grants SET revoked_at='+DB_NOW+' WHERE '+pending,business,grant,branch),
      schedulingAudit('scheduling.dependent.revoke', session, business, grant),
    ])
    return
  }
  return invalid()
}

export function dependentScope(business: string, branch: string, actor: string, grant: string) {
  return query('EXISTS(SELECT 1 FROM scheduling_dependent_grants g JOIN crm_customers c ON c.business_id=g.business_id AND c.id=g.beneficiary_id'
    + " WHERE g.business_id=? AND g.branch_id=? AND g.actor_id=? AND g.id=? AND g.action='book' AND c.archived=0"
    + ' AND g.revoked_at IS NULL AND g.expires_at>'+DB_NOW
    + ' AND NOT EXISTS(SELECT 1 FROM crm_active_merges x WHERE x.business_id=c.business_id AND x.source_id=c.id))', business,branch,actor,grant)
}

export async function dependentOptions(store: Store, business: string, branch: string, session: Session) {
  const scope = and(branchGuard(session,business,branch,'appointment.create'), branchEnabled(business,branch))
  return store.list(query('SELECT g.id,c.name FROM scheduling_dependent_grants g JOIN crm_customers c'
    + ' ON c.business_id=g.business_id AND c.id=g.beneficiary_id WHERE g.business_id=? AND g.branch_id=? AND g.actor_id=?'
    + ' AND g.revoked_at IS NULL AND g.expires_at>'+DB_NOW+' AND c.archived=0'
    + ' AND NOT EXISTS(SELECT 1 FROM crm_active_merges x WHERE x.business_id=c.business_id AND x.source_id=c.id)'
    + ' AND '+scope.text+' ORDER BY g.id LIMIT 50',
  business, branch, session.userId, ...scope.values))
}

export async function groupCommand(store: Store, business: string, branch: string, session: Session, data: Record<string,unknown>, key: string) {
  const appointment = id(data.appointmentId)
  const groupFilter = 'g.business_id=? AND g.appointment_id=? AND a.branch_id=?'
  const groupJoin = ' FROM scheduling_groups g JOIN appointments a ON a.business_id=g.business_id AND a.id=g.appointment_id WHERE '+groupFilter
  const manage = and(branchGuard(session,business,branch,'appointment.create'),
    query('EXISTS(SELECT 1'+groupJoin+')',business,appointment,branch))
  if (!await store.first(query('SELECT 1 WHERE '+manage.text,...manage.values))) throw missing()
  if (data.operation === 'capacity') {
    const capacity = integer(data.capacity,1,50)
    await commit(store,and(manage,query('EXISTS(SELECT 1'+groupJoin+" AND a.status IN ('pending','confirmed'))",business,appointment,branch)),[
      query('UPDATE scheduling_groups SET capacity=? WHERE business_id=? AND appointment_id=?',capacity,business,appointment),
      schedulingAudit('scheduling.group.capacity', session,business,appointment),
    ])
  } else if (data.operation === 'register') {
    const participant = id(data.participantKey)
    if (!/^[a-zA-Z0-9-]{16,64}$/.test(key)) return invalid()
    const replay = async () => {
      const row = await store.first<{ id:string; appointmentId:string; participantKey:string }>(query(
        'SELECT id,appointment_id AS appointmentId,participant_key AS participantKey FROM scheduling_seats WHERE business_id=? AND request_key=? AND '
        +manage.text,business,key,...manage.values))
      if (row && (row.appointmentId!==appointment || row.participantKey!==participant)) throw conflict()
      return row
    }
    const existing = await replay()
    if (existing) return { seatId:existing.id }
    const seat=crypto.randomUUID()
    try {
      await commit(store,manage,[
        query('INSERT INTO scheduling_seats VALUES(?,?,?,?,?,NULL)',business,appointment,seat,participant,key),
        schedulingAudit('scheduling.group.register',session,business,seat),
      ])
    } catch(error) {
      const existing=await replay()
      if (existing) return { seatId:existing.id }
      throw error
    }
    return { seatId:seat }
  } else if (data.operation === 'cancel-seat') {
    const seat = id(data.seatId), predicate = 'business_id=? AND appointment_id=? AND id=? AND cancelled_at IS NULL'
    await commit(store,and(manage,branchGuard(session,business,branch,'appointment.cancel'),
      query('EXISTS(SELECT 1 FROM scheduling_seats WHERE '+predicate+')',business,appointment,seat)),[
      query('UPDATE scheduling_seats SET cancelled_at='+DB_NOW+' WHERE '+predicate,business,appointment,seat),
      schedulingAudit('scheduling.group.cancel-seat',session,business,seat),
    ])
  } else return invalid()
  return { updated:true }
}

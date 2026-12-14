import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { digest, Rejected } from '../identity/protocol'
import { isConstraint } from '../identity/passkeys'
import { query, type Query, type Store, type Value } from '../persistence/d1/store'
import { bookingDay } from './availability'
import { workspaceGuard, workspaceReadGuard } from './profile'
import { flag, id, ids, integer, invalid, nullableId, schedule, strings, text, zone } from './operations-input'

const tables = { branch:'branches', staff:'operation_staff', service:'operation_services',
  category:'operation_categories', schedule:'operation_calendars', department:'operation_departments' } as const
type Kind = keyof typeof tables

function scoped(business: string, resource: string, table: string, extra = '') {
  return query(`EXISTS(SELECT 1 FROM ${table} WHERE business_id=? AND id=? ${extra})`, business, resource)
}
function requireActiveList(table: string, business: string, selected: string[]) {
  return selected.length ? query(`(SELECT count(*) FROM ${table} WHERE business_id=? AND active=1 AND id IN
    (SELECT value FROM json_each(?)))=?`, business, JSON.stringify(selected), selected.length) : query('1')
}

export async function management(store: Store, session: Session, business: string) {
  const scope = workspaceReadGuard(session,business,true)
  if (!await store.first(query(`SELECT 1 WHERE ${scope.text}`, ...scope.values))) throw new Rejected(404,'workspace_unavailable')
  return scope
}

export async function listOperations(store: Store, session: Session, business: string) {
  const scope = await management(store,session,business)
  const list = (select: string) => store.list<Record<string, unknown>>(query(select + ` AND ${scope.text} ORDER BY 1 LIMIT 101`,business,...scope.values))
  const defaultBranch = await store.first<{ timeZone: string }>(query(
    `SELECT o.time_zone AS timeZone FROM operation_defaults d
     JOIN operation_branches o ON o.business_id=d.business_id AND o.id=d.branch_id
     WHERE d.business_id=? AND ${scope.text}`, business, ...scope.values))
  const today = bookingDay(defaultBranch?.timeZone ?? 'UTC', Date.now())
  const [branches,staff,services,categories,members,rules,mediaUsage,departments,serviceCalendars,staffLeave] = await Promise.all([
    list(`SELECT b.id,b.display_name AS name,o.address,o.contact,o.time_zone AS timeZone,o.active,b.version,
      coalesce(d.branch_id=b.id,0) AS isDefault FROM operation_branches o JOIN branches b USING(business_id,id)
      LEFT JOIN operation_defaults d ON d.business_id=o.business_id WHERE o.business_id=?`),
    store.list<Record<string, unknown>>(query(`SELECT s.id,s.name,s.designation,s.bio,s.skills,s.specialisations,s.user_id AS userId,s.active,s.version,
      s.daily_booking_limit AS dailyBookingLimit,s.daily_token_limit AS dailyTokenLimit,s.workload_target AS workloadTarget,
      s.experience_years AS experienceYears,s.availability_status AS availabilityStatus,
      (SELECT em.visibility FROM entity_media em WHERE em.business_id=s.business_id AND em.kind='staff' AND em.entity_id=s.id) AS photoVisibility,
      (SELECT count(*) FROM appointments a WHERE a.business_id=s.business_id AND a.staff_id=s.id AND a.local_day=? AND a.status<>'cancelled') AS todayBookings,
      (SELECT count(*) FROM queue_entries qe WHERE qe.business_id=s.business_id AND qe.staff_id=s.id AND qe.local_day=? AND qe.status<>'cancelled') AS todayTokens,
      (SELECT json_group_array(branch_id) FROM operation_staff_branches a WHERE a.business_id=s.business_id AND a.staff_id=s.id) AS branchIds
      FROM operation_staff s WHERE s.business_id=? AND ${scope.text} ORDER BY 1 LIMIT 101`, today, today, business, ...scope.values)),
    list(`SELECT s.id,s.name,s.description,s.category_id AS categoryId,s.mode,s.duration_minutes AS durationMinutes,
      s.before_minutes AS beforeMinutes,s.after_minutes AS afterMinutes,s.price_minor AS priceMinor,s.currency,s.daily_limit AS dailyLimit,
      s.notice_minutes AS noticeMinutes,s.advance_minutes AS advanceMinutes,s.instructions,s.questions,s.active,s.version,
      s.queue_priority AS queuePriority,
      EXISTS(SELECT 1 FROM entity_media em WHERE em.business_id=s.business_id AND em.kind='service' AND em.entity_id=s.id) AS hasPhoto,
      (SELECT json_group_array(branch_id) FROM operation_service_branches a WHERE a.business_id=s.business_id AND a.service_id=s.id) AS branchIds,
      (SELECT json_group_array(staff_id) FROM operation_service_staff a WHERE a.business_id=s.business_id AND a.service_id=s.id) AS staffIds
      FROM operation_services s WHERE s.business_id=?`),
    list('SELECT id,name,active,version FROM operation_categories WHERE business_id=?'),
    list(`SELECT m.user_id AS userId,p.login_name AS loginName FROM memberships m JOIN users u ON u.id=m.user_id
      JOIN account_profiles p ON p.user_id=m.user_id WHERE m.business_id=? AND m.status='active' AND u.status='active'`),
    list(`SELECT id,scope,coalesce(branch_id,staff_id,'') AS scopeId,week,overrides,blocked,version FROM operation_calendars WHERE business_id=?`),
    store.first<{ bytes: number; objects: number }>(query(
      `SELECT coalesce((SELECT sum(length(png)) FROM business_media WHERE business_id=?),0)+
              coalesce((SELECT sum(byte_size) FROM business_media_blobs WHERE business_id=?),0) AS bytes,
              (SELECT count(*) FROM business_media_blobs WHERE business_id=?) AS objects
       WHERE ${scope.text}`, business, business, business, ...scope.values)),
    list(`SELECT id,branch_id AS branchId,name,active,version FROM operation_departments WHERE business_id=?`),
    list(`SELECT service_id AS serviceId,time_zone AS timeZone,weekly_json AS weekly,overrides_json AS overrides FROM service_calendars WHERE business_id=?`),
    list(`SELECT r.id,r.staff_id AS staffId,st.name AS staffName,r.starts_at AS startsAt,r.ends_at AS endsAt,r.reason,r.status,r.decided_at AS decidedAt
      FROM staff_leave_requests r JOIN operation_staff st ON st.business_id=r.business_id AND st.id=r.staff_id
      WHERE r.business_id=?`),
  ])
  const decode = (rows: Record<string, unknown>[], json: string[] = [], flags: string[] = []) => rows.map(row => {
    const output = { ...row }
    for (const key of json) output[key] = JSON.parse(String(row[key]))
    for (const key of flags) output[key] = Boolean(row[key])
    return output
  })
  return {
    canManage: true, branches: decode(branches,[],['active','isDefault']),
    staff: decode(staff,['branchIds','skills','specialisations'],['active']),
    services: decode(services,['branchIds','staffIds','questions'],['active','hasPhoto']),
    categories: decode(categories,[],['active']), members, rules: decode(rules,['week','overrides','blocked']),
    departments: decode(departments, [], ['active']),
    serviceCalendars: decode(serviceCalendars, ['weekly', 'overrides']),
    staffLeave,
    mediaQuota: { usedBytes: mediaUsage?.bytes ?? 0, limitBytes: 1_048_576, blobs: mediaUsage?.objects ?? 0 },
  }
}

export async function changeOperations(store: Store, session: Session, business: string, input: Record<string, unknown>, key?: string) {
  requireFresh(session)
  await management(store,session,business)
  const rawKind = input.kind
  if (typeof rawKind !== 'string' || !Object.hasOwn(tables,rawKind)) return invalid()
  const kind = rawKind as Kind
  if (key !== undefined && !/^[a-zA-Z0-9-]{16,64}$/.test(key)) return invalid()
  const fingerprint = key ? await digest(JSON.stringify(input)) : ''
  const existing = input.id !== undefined
  const resource = existing ? id(input.id) : crypto.randomUUID()
  const table = tables[kind]
  const writeScope = workspaceGuard(session,business,'manager')
  const checks = [writeScope]
  const receiptKey = [business,session.userId,key ?? ''] as const
  if (key) checks.push(query('NOT EXISTS(SELECT 1 FROM operation_receipts WHERE business_id=? AND actor_id=? AND request_key=?)',...receiptKey))
  if (existing) checks.push(scoped(business, resource, table, 'AND version=' + integer(input.version,1,1_000_000)))
  else if (kind !== 'branch' && kind !== 'schedule') {
    checks.push(query(`(SELECT count(*) FROM ${table} WHERE business_id=?)<50`,business))
  }
  let commands: (gate: Query) => Query[]
  const entity = (columns: Record<string, Value>, gate: Query) => {
    const keys = Object.keys(columns)
    const entries = Object.values(columns)
    return existing
      ? query(`UPDATE ${table} SET ${keys.map(key=>key+'=?').join(',')},version=version+1
        WHERE business_id=? AND id=? AND ${gate.text}`,...entries,business,resource,...gate.values)
      : query(`INSERT INTO ${table} (business_id,id,${keys.join(',')})
        SELECT ?,?,${keys.map(()=>'?').join(',')} WHERE ${gate.text}`,business,resource,...entries,...gate.values)
  }
  const associate = (name: string, owner: string, field: string, selected: string[], gate: Query) => [
    ...(existing ? [query(`DELETE FROM ${name} WHERE business_id=? AND ${owner}=? AND ${gate.text}`,business,resource,...gate.values)] : []),
    query(`INSERT INTO ${name}(business_id,${owner},${field}) SELECT ?,?,value FROM json_each(?) WHERE ${gate.text}`,
      business,resource,JSON.stringify(selected),...gate.values),
  ]
  switch (kind) {
    case 'branch': {
      const name = text(input.name,80,true), address = text(input.address,220), contact = text(input.contact,90)
      const timeZone = zone(input.timeZone), active = flag(input.active), makeDefault = flag(input.isDefault)
      if (!active && makeDefault) return invalid()
      if (!existing) checks.push(query('16>(SELECT count(*) FROM branches WHERE business_id=?)',business))
      if (!active) checks.push(query('NOT EXISTS(SELECT 1 FROM operation_defaults WHERE business_id=? AND branch_id=?)',business,resource))
      commands = gate => [
        entity({display_name:name},gate),
        query(`INSERT INTO operation_branches(business_id,id,address,contact,time_zone,active) SELECT ?,?,?,?,?,? WHERE ${gate.text}
          ON CONFLICT(business_id,id) DO UPDATE SET address=excluded.address,contact=excluded.contact,time_zone=excluded.time_zone,active=excluded.active`,
          business,resource,address,contact,timeZone,active,...gate.values),
        ...(active ? [query(`INSERT INTO operation_defaults SELECT ?,? WHERE ${gate.text}
          ON CONFLICT(business_id) DO UPDATE SET branch_id=excluded.branch_id WHERE ?=1`,
          business,resource,...gate.values,makeDefault)] : []),
      ]
      break
    }
    case 'department': {
      const branchId = id(input.branchId)
      checks.push(scoped(business, branchId, 'operation_branches', 'AND active=1'))
      const fields = { branch_id: branchId, name: text(input.name, 80, true), active: flag(input.active), created_at: Date.now() }
      commands = gate => [entity(fields, gate)]
      break
    }
    case 'category': {
      const fields = {name:text(input.name,80,true),active:flag(input.active)}
      commands = gate => [entity(fields,gate)]
      break
    }
    case 'staff': {
      const assigned = ids(input.branchIds)
      const user = nullableId(input.userId)
      if (user) checks.push(query(`EXISTS(SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id
        WHERE m.business_id=? AND m.user_id=? AND m.status='active' AND u.status='active')`,business,user))
      checks.push(requireActiveList('operation_branches',business,assigned))
      const dailyBookingLimit = input.dailyBookingLimit === undefined ? undefined :
        input.dailyBookingLimit === null ? null : integer(input.dailyBookingLimit,1,1000)
      const dailyTokenLimit = input.dailyTokenLimit === undefined ? undefined :
        input.dailyTokenLimit === null ? null : integer(input.dailyTokenLimit,1,1000)
      const workloadTarget = input.workloadTarget === undefined ? undefined :
        input.workloadTarget === null ? null : integer(input.workloadTarget,1,200)
      const experienceYears = input.experienceYears === undefined ? undefined :
        input.experienceYears === null ? null : integer(input.experienceYears,0,60)
      const availabilityStatus = input.availabilityStatus === undefined ? undefined :
        (input.availabilityStatus === 'available' || input.availabilityStatus === 'busy' || input.availabilityStatus === 'away')
          ? input.availabilityStatus : invalid()
      const fields = {user_id:user,name:text(input.name,80,true),designation:text(input.designation,80),
        bio:text(input.bio,600),skills:strings(input.skills,16,50),specialisations:strings(input.specialisations,16,50),active:flag(input.active),
        ...(dailyBookingLimit === undefined ? {} : { daily_booking_limit: dailyBookingLimit }),
        ...(dailyTokenLimit === undefined ? {} : { daily_token_limit: dailyTokenLimit }),
        ...(workloadTarget === undefined ? {} : { workload_target: workloadTarget }),
        ...(experienceYears === undefined ? {} : { experience_years: experienceYears }),
        ...(availabilityStatus === undefined ? {} : { availability_status: availabilityStatus })}
      commands = gate => [entity(fields,gate),...associate('operation_staff_branches','staff_id','branch_id',assigned,gate)]
      break
    }
    case 'service': {
      const branchIds = ids(input.branchIds), staffIds = ids(input.staffIds), categoryId = nullableId(input.categoryId)
      checks.push(requireActiveList('operation_branches',business,branchIds),requireActiveList('operation_staff',business,staffIds))
      if (categoryId) checks.push(scoped(business,categoryId,'operation_categories','AND active=1'))
      if (staffIds.length) checks.push(query(`NOT EXISTS(SELECT 1 FROM json_each(?) selected WHERE NOT EXISTS(
        SELECT 1 FROM operation_staff_branches sb WHERE sb.business_id=? AND sb.staff_id=selected.value
          AND sb.branch_id IN(SELECT value FROM json_each(?))))`,JSON.stringify(staffIds),business,JSON.stringify(branchIds)))
      const mode = input.mode
      if (mode !== 'appointment' && mode !== 'walk-in' && mode !== 'hybrid') return invalid()
      const currency = text(input.currency,3,true).toUpperCase()
      if (!/^[A-Z]{3}$/.test(currency)) return invalid()
      const notice = integer(input.noticeMinutes,0,43200)
      const fields = {category_id:categoryId,name:text(input.name,80,true),description:text(input.description,600),mode,
        duration_minutes:integer(input.durationMinutes,5,480),before_minutes:integer(input.beforeMinutes,0,120),
        after_minutes:integer(input.afterMinutes,0,120),price_minor:integer(input.priceMinor,0,100_000_000),currency,
        daily_limit:input.dailyLimit == null ? null : integer(input.dailyLimit,1,1000),notice_minutes:notice,
        advance_minutes:integer(input.advanceMinutes,notice+1,525600),instructions:text(input.instructions,600),
        questions:strings(input.questions,10,180),active:flag(input.active),
        ...(input.queuePriority===undefined ? {} : {queue_priority:integer(input.queuePriority,0,3)})}
      commands = gate => [entity(fields,gate),...associate('operation_service_branches','service_id','branch_id',branchIds,gate),
        ...associate('operation_service_staff','service_id','staff_id',staffIds,gate)]
      break
    }
    case 'schedule': {
      const scope = input.scope
      if (scope !== 'business' && scope !== 'branch' && scope !== 'staff') return invalid()
      const scopeId = scope === 'business' ? null : id(input.scopeId)
      if (scope === 'branch' && scopeId) checks.push(scoped(business,scopeId,'operation_branches'))
      if (scope === 'staff' && scopeId) checks.push(scoped(business,scopeId,'operation_staff'))
      const [week,overrides,blocked] = schedule(input)
      commands = gate => [entity({scope,branch_id:scope==='branch'?scopeId:null,staff_id:scope==='staff'?scopeId:null,
        week,overrides,blocked},gate)]
    }
  }
  try {
    const done = await guardedWrite(store,{type:'operations.'+kind+'.saved',actor:session.userId,business},
      and(...checks),gate=>[
        ...commands(gate),
        ...(key ? [query(`INSERT INTO operation_receipts SELECT ?,?,?,?,?,${DB_NOW} WHERE ${gate.text}`,
          ...receiptKey,fingerprint,resource,...gate.values)] : []),
      ])
    if (!done && key) {
      const prior = await store.first<{resource_id:string;fingerprint:string}>(query(`
        SELECT resource_id,fingerprint FROM operation_receipts WHERE business_id=? AND actor_id=? AND request_key=?
          AND ${writeScope.text}`,...receiptKey,...writeScope.values))
      if (prior?.fingerprint === fingerprint) return {id:prior.resource_id}
    }
    if (!done) throw new Rejected(409,'operation_conflict')
    return {id:resource}
  } catch (error) {
    if (isConstraint(error,'UNIQUE constraint failed') || isConstraint(error,'FOREIGN KEY constraint failed')) {
      throw new Rejected(409,'operation_conflict')
    }
    throw error
  }
}


export async function setStaffAvailabilityStatus(
  store: Store,
  session: Session,
  business: string,
  rawStaffId: string,
  status: unknown,
) {
  requireFresh(session)
  const staffId = id(rawStaffId)
  if (status !== 'available' && status !== 'busy' && status !== 'away') return invalid()
  const scope = and(
    workspaceReadGuard(session, business, false),
    query(`EXISTS(SELECT 1 FROM operation_staff st WHERE st.business_id=? AND st.id=? AND st.active=1 AND (
      st.user_id=? OR EXISTS(SELECT 1 FROM memberships m WHERE m.business_id=st.business_id AND m.user_id=?
        AND m.status='active' AND m.role_id IN ('owner','administrator'))
    ))`, business, staffId, session.userId, session.userId),
  )
  const done = await guardedWrite(
    store,
    { type: 'operations.staff.availability_updated', actor: session.userId, business },
    scope,
    gate => [
      query(`UPDATE operation_staff SET availability_status=?,version=version+1
        WHERE business_id=? AND id=? AND ${gate.text}`, status, business, staffId, ...gate.values),
    ],
  )
  if (!done) throw new Rejected(404, 'workspace_unavailable')
  return { staffId, availabilityStatus: status }
}

export async function saveServiceCalendar(
  store: Store,
  session: Session,
  business: string,
  rawServiceId: string,
  input: Record<string, unknown>,
) {
  requireFresh(session)
  const serviceId = id(rawServiceId)
  const timeZone = zone(input.timeZone)
  const [weekly, overrides] = schedule({ ...input, blocked: input.blocked ?? [] })
  const authority = and(
    workspaceGuard(session, business, 'manager'),
    scoped(business, serviceId, 'operation_services'),
  )
  const done = await guardedWrite(
    store,
    { type: 'operations.service_calendar.saved', actor: session.userId, business },
    authority,
    gate => [
      query(`INSERT INTO service_calendars(business_id,service_id,time_zone,weekly_json,overrides_json,updated_by,updated_at)
        SELECT ?,?,?,?,?,?,${DB_NOW} WHERE ${gate.text}
        ON CONFLICT(business_id,service_id) DO UPDATE SET
          time_zone=excluded.time_zone,weekly_json=excluded.weekly_json,overrides_json=excluded.overrides_json,
          updated_by=excluded.updated_by,updated_at=excluded.updated_at`,
      business, serviceId, timeZone, weekly, overrides, session.userId, ...gate.values),
      query(`UPDATE business_schedule_revision SET version=version+1 WHERE business_id=? AND ${gate.text}`, business, ...gate.values),
    ],
  )
  if (!done) throw new Rejected(404, 'workspace_unavailable')
  return { serviceId, timeZone, weekly: JSON.parse(weekly), overrides: JSON.parse(overrides) }
}

export async function requestStaffLeave(
  store: Store,
  session: Session,
  business: string,
  rawStaffId: string,
  input: Record<string, unknown>,
) {
  requireFresh(session)
  const staffId = id(rawStaffId)
  const startsAt = integer(input.startsAt, 0, 8_640_000_000_000_000)
  const endsAt = integer(input.endsAt, startsAt + 60_000, 8_640_000_000_000_000)
  const reason = text(input.reason, 200, true)
  if (reason.length < 3) return invalid()
  const scope = and(
    workspaceReadGuard(session, business, false),
    query(`EXISTS(SELECT 1 FROM operation_staff st WHERE st.business_id=? AND st.id=? AND st.active=1 AND (
      st.user_id=? OR EXISTS(SELECT 1 FROM memberships m WHERE m.business_id=st.business_id AND m.user_id=?
        AND m.status='active' AND m.role_id IN ('owner','administrator'))
    ))`, business, staffId, session.userId, session.userId),
  )
  const leaveId = crypto.randomUUID()
  const done = await guardedWrite(
    store,
    { type: 'operations.staff.leave_requested', actor: session.userId, business },
    scope,
    gate => [
      query(`INSERT INTO staff_leave_requests(business_id,id,staff_id,starts_at,ends_at,reason,status,created_by,created_at)
        SELECT ?,?,?,?,?,?,'pending',?,${DB_NOW} WHERE ${gate.text}`,
      business, leaveId, staffId, startsAt, endsAt, reason, session.userId, ...gate.values),
    ],
  )
  if (!done) throw new Rejected(404, 'workspace_unavailable')
  return { id: leaveId, staffId, startsAt, endsAt, reason, status: 'pending' }
}

export async function decideStaffLeave(
  store: Store,
  session: Session,
  business: string,
  rawLeaveId: string,
  input: Record<string, unknown>,
) {
  requireFresh(session)
  const leaveId = id(rawLeaveId)
  const status = input.status
  if (status !== 'approved' && status !== 'rejected' && status !== 'cancelled') return invalid()
  const gate = and(
    workspaceGuard(session, business, 'manager'),
    query(`EXISTS(SELECT 1 FROM staff_leave_requests WHERE business_id=? AND id=? AND status='pending')`, business, leaveId),
  )
  const done = await guardedWrite(
    store,
    { type: `operations.staff.leave_${status}`, actor: session.userId, business },
    gate,
    approved => [
      query(`UPDATE staff_leave_requests SET status=?,decided_by=?,decided_at=${DB_NOW}
        WHERE business_id=? AND id=? AND status='pending' AND ${approved.text}`,
      status, session.userId, business, leaveId, ...approved.values),
      ...(status === 'approved' ? [
        query(`UPDATE business_schedule_revision SET version=version+1 WHERE business_id=? AND ${approved.text}`, business, ...approved.values),
      ] : []),
    ],
  )
  if (!done) throw new Rejected(409, 'leave_decision_unavailable')
  return { id: leaveId, status }
}

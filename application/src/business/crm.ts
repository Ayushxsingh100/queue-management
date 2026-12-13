import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { isConstraint } from '../identity/passkeys'
import { Rejected } from '../identity/protocol'
import { query, type Query, type Store } from '../persistence/d1/store'
import { flag, id, integer, invalid, items, text } from './operations-input'
import { workspaceGuard, workspaceReadGuard } from './profile'

const unavailable=()=>new Rejected(404,'customer_unavailable')
const changed=()=>new Rejected(409,'customer_changed')
const day=86_400_000
const profileColumns='c.id,c.name,c.contact,c.notes,c.tags,c.communication_preference AS preference,c.archived,c.version'
type Profile={id:string;name:string;contact:string;notes:string;tags:string;preference:string;archived:number;version:number}
const customerProjection=(row:Profile)=>({...row,archived:Boolean(row.archived),tags:JSON.parse(row.tags) as string[]})
const customerScope=(business:string,customerId:string)=>query('c.business_id=? AND c.id=?',business,customerId)

async function canRead(store:Store,session:Session,business:string) {
  const scope=workspaceReadGuard(session,business,true)
  if(!await store.first(query('SELECT 1 WHERE '+scope.text,...scope.values))) throw unavailable()
  return scope
}

export async function listCustomers(store:Store,business:string,session:Session,params:URLSearchParams) {
  const scope=await canRead(store,session,business)
  const name=text(params.get('q') ?? undefined,70)
  const tag=text(params.get('tag') ?? undefined,30)
  const after=params.get('after') ? id(params.get('after')) : ''
  const archived=Number(params.get('archived')==='1')
  const segment=params.get('segment') ?? ''
  if(!['','new','returning','frequent','inactive','unvisited'].includes(segment))return invalid()
  const segmentSql=`CASE WHEN visit_total=0 THEN 'unvisited' WHEN last_visit<? THEN 'inactive'
    WHEN visit_total>=5 THEN 'frequent' WHEN visit_total>=2 THEN 'returning' ELSE 'new' END`
  const exporting=params.get('export')==='1'
  const limit=exporting ? 500 : 40
  const columns=exporting ? profileColumns.replace('c.notes','\'\' AS notes') : profileColumns
  const rows=await store.list<Profile & {segment:string}>(query(`
    WITH profiles AS (
      SELECT ${columns},(SELECT count(*) FROM crm_visit_links l JOIN crm_operational_visits v
        ON v.business_id=l.business_id AND v.kind=l.kind AND v.visit_id=l.visit_id
        WHERE l.business_id=c.business_id AND l.customer_id=c.id AND v.status='completed') AS visit_total,
      (SELECT max(v.happened_at) FROM crm_visit_links l JOIN crm_operational_visits v
        ON v.business_id=l.business_id AND v.kind=l.kind AND v.visit_id=l.visit_id
        WHERE l.business_id=c.business_id AND l.customer_id=c.id AND v.status='completed') AS last_visit
      FROM crm_customers c WHERE c.business_id=? AND c.archived=? AND c.id>? AND ${scope.text}
      AND (?='' OR instr(lower(c.name),lower(?))>0 OR instr(lower(c.contact),lower(?))>0)
      AND (?='' OR EXISTS(SELECT 1 FROM json_each(c.tags) WHERE lower(value)=lower(?)))
    ), classified AS (SELECT *,${segmentSql} AS segment FROM profiles)
    SELECT id,name,contact,notes,tags,preference,archived,version,segment FROM classified
    WHERE (?='' OR segment=?) ORDER BY id LIMIT ?`,
    business,archived,after,...scope.values,name,name,name,tag,tag,Date.now()-90*day,segment,segment,limit+1))
  return {customers:rows.slice(0,limit).map(customerProjection),next:rows.length>limit ? rows[limit-1]?.id : undefined}
}

export async function customerDetails(store:Store,business:string,session:Session,customerId:string) {
  const scope=await canRead(store,session,business)
  const match=and(scope,customerScope(business,customerId))
  const row=await store.first<Profile>(query('SELECT '+profileColumns+' FROM crm_customers c WHERE '+match.text,...match.values))
  if(!row) throw unavailable()
  const facts=and(scope,query('l.business_id=? AND l.customer_id=?',business,customerId))
  const joined=' FROM crm_visit_links l JOIN crm_operational_visits v ON v.business_id=l.business_id AND v.kind=l.kind AND v.visit_id=l.visit_id'
  const [history,total]=await Promise.all([
    store.list(query('SELECT v.kind,v.visit_id AS id,v.happened_at AS happenedAt,v.status,'+
      '(SELECT name FROM operation_services s WHERE s.business_id=v.business_id AND s.id=v.service_id) AS service'+
      joined+' WHERE '+facts.text+' ORDER BY v.happened_at DESC,v.visit_id LIMIT 40',...facts.values)),
    store.first<{completed:number;lastVisit:number|null}>(query(
      'SELECT count(*) AS completed,max(v.happened_at) AS lastVisit'+joined+
      " WHERE v.status='completed' AND "+facts.text,...facts.values)),
  ])
  return {customer:customerProjection(row),history,completed:total?.completed ?? 0,lastVisit:total?.lastVisit ?? null}
}

export async function visitCandidates(store:Store,business:string,session:Session,customerId:string,params:URLSearchParams) {
  const scope=await canRead(store,session,business)
  const name=text(params.get('q') ?? undefined,80,true)
  return {visits:await store.list(query('SELECT v.kind,v.visit_id AS id,v.name,v.happened_at AS happenedAt,v.status,'+
    ' (SELECT name FROM operation_services s WHERE s.business_id=v.business_id AND s.id=v.service_id) AS service'+
    ' FROM crm_operational_visits v WHERE v.business_id=? AND v.happened_at>? AND instr(lower(v.name),lower(?))>0 AND '+scope.text+
    ' AND EXISTS(SELECT 1 FROM crm_customers c WHERE c.business_id=v.business_id AND c.id=? AND c.archived=0)'+
    ' AND NOT EXISTS(SELECT 1 FROM crm_visit_links l WHERE l.business_id=v.business_id AND l.kind=v.kind AND l.visit_id=v.visit_id)'+
    ' ORDER BY v.happened_at DESC,v.visit_id LIMIT 20',business,Date.now()-31*day,name,...scope.values,customerId))}
}

export async function saveCustomer(store:Store,business:string,session:Session,input:Record<string,unknown>,key:string) {
  requireFresh(session)
  const scope=workspaceGuard(session,business,'manager')
  const name=text(input.name,120,true),contact=text(input.contact,160),notes=text(input.notes,800)
  const tags=JSON.stringify([...new Set(items(input.tags,12,item=>text(item,30,true)))])
  const archived=flag(input.archived)
  const preference=input.preference
  if(preference!=='none' && preference!=='in-app') return invalid()
  const creating=input.id===undefined
  if(creating && !/^[a-z0-9-]{16,54}$/.test(key)) return invalid()
  const customer=creating ? 'customer-'+key : id(input.id)
  const match=and(scope,customerScope(business,customer))
  const fields=[name,contact,notes,tags,preference,archived] as const
  const detail={type:creating?'crm.customer.created':'crm.customer.updated',actor:session.userId,business}
  if(creating) {
    const existing=await store.first<Profile>(query('SELECT '+profileColumns+' FROM crm_customers c WHERE '+match.text,...match.values))
    if(existing) {
      if(fields.every((value,index)=>value===[existing.name,existing.contact,existing.notes,existing.tags,existing.preference,existing.archived][index]))return {id:customer}
      throw changed()
    }
    const gate=and(scope,query('(SELECT count(*) FROM crm_customers WHERE business_id=?)<5000',business))
    try {
      if(!await guardedWrite(store,detail,gate,approved=>[query(
        'INSERT INTO crm_customers SELECT ?,?,?,?,?,?,?,?,1,'+DB_NOW+' WHERE '+approved.text,
        business,customer,...fields,...approved.values)])) throw changed()
    } catch(error) {
      if(isConstraint(error,'UNIQUE constraint failed')) throw changed()
      throw error
    }
  } else {
    const version=integer(input.version,1,Number.MAX_SAFE_INTEGER)
    const gate=and(scope,query('EXISTS(SELECT 1 FROM crm_customers WHERE business_id=? AND id=? AND version=?)',business,customer,version))
    if(!await guardedWrite(store,detail,gate,approved=>[query(
      'UPDATE crm_customers SET name=?,contact=?,notes=?,tags=?,communication_preference=?,archived=?,version=version+1,updated_at='+DB_NOW+
      ' WHERE business_id=? AND id=? AND '+approved.text,...fields,business,customer,...approved.values)])) throw changed()
  }
  return {id:customer}
}

export async function changeCustomerVisit(store:Store,business:string,session:Session,customerId:string,input:Record<string,unknown>) {
  requireFresh(session)
  const {kind,operation}=input
  const visit=id(input.visitId)
  if((kind!=='appointment' && kind!=='walk-in') || (operation!=='link' && operation!=='unlink')) return invalid()
  const linkKey=[business,kind,visit] as const
  const scope=workspaceGuard(session,business,'manager')
  const gateParts:Query[]=[scope,query('EXISTS(SELECT 1 FROM crm_customers WHERE business_id=? AND id=?'+
    (operation==='link' ? ' AND archived=0)' : ')'),business,customerId)]
  let command:(approved:Query)=>Query
  if(operation==='link') {
    gateParts.push(query('EXISTS(SELECT 1 FROM crm_operational_visits WHERE business_id=? AND kind=? AND visit_id=?)',...linkKey))
    gateParts.push(query('NOT EXISTS(SELECT 1 FROM crm_visit_links WHERE business_id=? AND kind=? AND visit_id=? AND customer_id<>?)',
      ...linkKey,customerId))
    command=approved=>query('INSERT INTO crm_visit_links SELECT ?,?,?,?,?,?,'+DB_NOW+' WHERE '+approved.text+
      ' ON CONFLICT(business_id,kind,visit_id) DO NOTHING',...linkKey,customerId,
      kind==='appointment'?visit:null,kind==='walk-in'?visit:null,...approved.values)
  } else {
    command=approved=>query('DELETE FROM crm_visit_links WHERE business_id=? AND kind=? AND visit_id=? AND customer_id=? AND '+approved.text,
      ...linkKey,customerId,...approved.values)
  }
  if(!await guardedWrite(store,{type:'crm.visit.'+operation,actor:session.userId,business},and(...gateParts),approved=>[command(approved)]))throw changed()
  if(operation==='link' && !await store.first(query(
    'SELECT 1 FROM crm_visit_links WHERE business_id=? AND kind=? AND visit_id=? AND customer_id=? AND '+scope.text,
    ...linkKey,customerId,...scope.values))) throw changed()
  return customerDetails(store,business,session,customerId)
}

import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Query, type Store } from '../persistence/d1/store'
import { guestScope } from './booking'
import { operationalGuard, type OperationalPermission } from './operational-permissions'
import { id, integer, invalid } from './operations-input'
import { workspaceGuard } from './profile'

const unavailable=()=>new Rejected(404,'document_unavailable')
const conflict=()=>new Rejected(409,'document_changed')
const live=query(`NOT EXISTS(SELECT 1 FROM restore_quarantine)
  AND EXISTS(SELECT 1 FROM operation_branches b WHERE b.business_id=a.business_id AND b.id=a.branch_id AND b.active=1)`)
const join=`FROM visit_document_coordination d JOIN appointments a
  ON a.business_id=d.business_id AND a.id=d.appointment_id AND a.branch_id=d.branch_id`
const consent=`EXISTS(SELECT 1 FROM communication_preferences p WHERE p.business_id=a.business_id
  AND p.kind='appointment' AND p.visit_id=a.id AND p.enabled=1)`

function staffScope(session:Session,business:string,visit:string,permission:OperationalPermission) {
  return and(query('a.business_id=? AND a.id=?',business,visit),live,
    operationalGuard(session,business,permission,{branch:query('a.branch_id')},permission!=='appointment.read'))
}

async function documents(store:Store,scope:Query,staff:boolean,access?:Query) {
  if(!await store.first(query('SELECT 1 FROM appointments a WHERE '+scope.text,...scope.values))) throw unavailable()
  const rows=await store.list(query(`SELECT d.id,d.state,d.revision,d.updated_at AS updatedAt,
    ${staff ? 'd.opaque_ref AS reference,d.category,' : ''}
    EXISTS(SELECT 1 FROM visit_document_reminders r WHERE r.business_id=d.business_id AND r.appointment_id=d.appointment_id
      AND r.document_id=d.id AND r.revision=d.revision AND d.state='available' AND ${consent}) AS reminder
    ${join} WHERE ${scope.text} ORDER BY d.updated_at DESC,d.id LIMIT 32`,...scope.values))
  const intents=access ? await store.list(query(`SELECT i.id,i.document_id AS documentId,
      CASE WHEN i.expires_at<=${DB_NOW} THEN 'expired'
        WHEN i.revision<>d.revision THEN 'revoked' ELSE i.state END AS state
    ${join} JOIN visit_document_intents i ON i.business_id=d.business_id AND i.appointment_id=d.appointment_id
      AND i.document_id=d.id WHERE ${access.text} ORDER BY i.expires_at DESC,i.id LIMIT 32`,...access.values)) : []
  return {documents:rows,intents}
}

export function staffDocuments(store:Store,business:string,visit:string,session:Session) {
  const scope=staffScope(session,business,visit,'appointment.read')
  return documents(store,scope,true,and(scope,workspaceGuard(session,business,'owner')))
}

function customerScope(guest:Query) {
  return and(guest,live,query(`NOT EXISTS(SELECT 1 FROM scheduling_dependent_bookings x
    WHERE x.business_id=a.business_id AND x.appointment_id=a.id)`))
}

export async function customerDocuments(store:Store,visit:string,key:string|undefined) {
  const scope=customerScope(await guestScope(visit,key))
  return documents(store,scope,false,scope)
}

export async function changeDocument(store:Store,business:string,visit:string,session:Session,data:Record<string,unknown>) {
  requireFresh(session)
  const operation=data.operation
  if(operation==='create') {
    const category=data.category
    if(category!=='administrative' && category!=='collection') return invalid()
    const doc=crypto.randomUUID()
    const scope=and(staffScope(session,business,visit,'queue.configure'),query(`(SELECT count(*) FROM visit_document_coordination d
      WHERE d.business_id=a.business_id AND d.appointment_id=a.id)<32 AND a.status NOT IN ('cancelled','no-show')`))
    const written=await guardedWrite(store,{type:'document.created',actor:session.userId,business},
      query('EXISTS(SELECT 1 FROM appointments a WHERE '+scope.text+')',...scope.values),gate=>[
        query(`INSERT INTO visit_document_coordination SELECT a.business_id,a.id,?,a.branch_id,?,?,'expected',1,${DB_NOW}
          FROM appointments a WHERE ${scope.text} AND ${gate.text}`,doc,crypto.randomUUID(),category,...scope.values,...gate.values),
      ])
    if(!written) throw unavailable()
    return {id:doc}
  }
  const doc=id(data.documentId),revision=integer(data.revision,1,Number.MAX_SAFE_INTEGER)
  if(operation!=='available' && operation!=='handed-off' && operation!=='withdrawn' && operation!=='rejected' && operation!=='remind') return invalid()
  const scope=and(staffScope(session,business,visit,operation==='handed-off' ? 'appointment.check-in' : 'queue.configure'),
    query('d.id=? AND d.revision=?',doc,revision),
    operation==='remind' ? query(`d.state='available' AND ${consent} AND NOT EXISTS(SELECT 1 FROM scheduling_dependent_bookings x
      WHERE x.business_id=a.business_id AND x.appointment_id=a.id) AND NOT EXISTS(SELECT 1 FROM visit_document_reminders r
        WHERE r.business_id=d.business_id AND r.appointment_id=d.appointment_id AND r.document_id=d.id AND r.revision=d.revision)`)
      : operation==='available' ? query("d.state='expected'")
      : operation==='handed-off' ? query("d.state='available' AND a.status NOT IN ('cancelled','no-show')")
      : query("d.state IN ('expected','available')"))
  const written=await guardedWrite(store,{type:'document.'+operation,actor:session.userId,business},
    query(`EXISTS(SELECT 1 ${join} WHERE ${scope.text})`,...scope.values),gate=>operation==='remind' ? [
      query(`INSERT INTO visit_document_reminders SELECT ?,?,?,?,${DB_NOW} WHERE ${gate.text}`,business,visit,doc,revision,...gate.values),
    ] : [
      query(`UPDATE visit_document_coordination SET state=?,revision=revision+1,updated_at=${DB_NOW}
        WHERE business_id=? AND appointment_id=? AND id=? AND revision=? AND ${gate.text}`,
      operation,business,visit,doc,revision,...gate.values),
    ])
  if(!written) throw conflict()
  return {id:doc}
}

export async function requestDocumentIntent(store:Store,visit:string,key:string|undefined,data:Record<string,unknown>) {
  const doc=id(data.documentId),revision=integer(data.revision,1,Number.MAX_SAFE_INTEGER)
  const authority=customerScope(await guestScope(visit,key))
  const result=await store.first(query(`INSERT INTO visit_document_intents
    SELECT d.business_id,d.appointment_id,d.id,d.revision,?,'requested',${DB_NOW}+900000
    ${join} WHERE d.id=? AND d.revision=? AND d.state='available' AND ${authority.text}
    ON CONFLICT DO NOTHING RETURNING id`,crypto.randomUUID(),doc,revision,...authority.values))
  if(!result) throw conflict()
  return {status:'requested',adapter:'disabled'}
}

export async function reviewDocumentIntent(store:Store,business:string,visit:string,session:Session,data:Record<string,unknown>) {
  requireFresh(session)
  const intent=id(data.intentId),state=data.state
  if(state!=='authorized' && state!=='denied' && state!=='revoked') return invalid()
  const scope=and(staffScope(session,business,visit,'queue.configure'),workspaceGuard(session,business,'owner'))
  const eligible=query(`EXISTS(SELECT 1 ${join} JOIN visit_document_intents i
    ON i.business_id=d.business_id AND i.appointment_id=d.appointment_id AND i.document_id=d.id
    WHERE i.id=? AND i.revision=d.revision AND i.expires_at>${DB_NOW} AND d.state='available'
    AND i.state=? AND ${scope.text})`,intent,state==='revoked'?'authorized':'requested',...scope.values)
  if(!await guardedWrite(store,{type:'document.access.'+state,actor:session.userId,business},eligible,gate=>[
    query(`UPDATE visit_document_intents SET state=? WHERE business_id=? AND appointment_id=? AND id=? AND ${gate.text}`,
      state,business,visit,intent,...gate.values),
  ])) throw conflict()
  return {status:state,adapter:'disabled'}
}

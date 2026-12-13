import { and, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { normaliseMessage } from '../domain/booking-assistant'
import { flag, id, invalid, items, text } from './operations-input'
import { workspaceGuard, workspaceReadGuard } from './profile'

export async function readAssistantConfiguration(store:Store,session:Session,business:string) {
  const guard=workspaceReadGuard(session,business,true)
  if (!await store.first(query('SELECT 1 WHERE '+guard.text,...guard.values))) throw new Rejected(404,'workspace_unavailable')
  const [services,branches]=await Promise.all([
    store.list<{id:string;aliases:string}>(query(`SELECT service_id AS id,aliases FROM assistant_service_aliases
      WHERE business_id=? AND ${guard.text} LIMIT 100`,business,...guard.values)),
    store.list<{id:string;showAddress:number}>(query(`SELECT branch_id AS id,show_address AS showAddress FROM assistant_branch_publication
      WHERE business_id=? AND ${guard.text} LIMIT 100`,business,...guard.values)),
  ])
  return {services:services.map(row=>({id:row.id,aliases:JSON.parse(row.aliases) as string[]})),branches}
}

export async function saveAssistantConfiguration(store:Store,session:Session,business:string,data:Record<string,unknown>) {
  requireFresh(session)
  const target=id(data.target)
  const kind=data.kind
  if (kind!=='service' && kind!=='branch') return invalid()
  const resourceTable=kind==='service'?'operation_services':'operation_branches'
  const guard=and(workspaceGuard(session,business,'manager'),
    query(`EXISTS(SELECT 1 FROM ${resourceTable} WHERE business_id=? AND id=? AND active=1)`,business,target))
  const aliases=kind==='service'?items(data.aliases,5,value=>normaliseMessage(text(value,45,true))):[]
  if (aliases.some(alias=>alias.length<2) || new Set(aliases).size!==aliases.length) return invalid()
  const value=kind==='service'?JSON.stringify(aliases):flag(data.showAddress)
  const table=kind==='service'?'assistant_service_aliases':'assistant_branch_publication'
  const column=kind==='service'?'service_id':'branch_id'
  const field=kind==='service'?'aliases':'show_address'
  if (!await guardedWrite(store,{type:'assistant.configuration.'+kind,actor:session.userId,business},guard,gate=>[
    query(`INSERT INTO ${table} SELECT ?,?,? WHERE ${gate.text}
      ON CONFLICT(business_id,${column}) DO UPDATE SET ${field}=excluded.${field}`,business,target,value,...gate.values),
  ])) throw new Rejected(404,'workspace_unavailable')
}

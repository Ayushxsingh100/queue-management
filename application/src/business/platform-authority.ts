import { and, DB_NOW, requireFresh, sessionGuard, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Query, type Store } from '../persistence/d1/store'

export function platformGuard(session:Session,write=false) {
  return and(sessionGuard(session,write),query(`EXISTS(SELECT 1 FROM platform_authorities p
    WHERE p.user_id=? AND p.revoked_at IS NULL AND p.granted_at<=?${write?" AND p.role='operator'":''})`,
  session.userId,session.authAt))
}
const denied=()=>new Rejected(404,'platform_unavailable')

export async function platformRead(store:Store,session:Session) {
  const guard=platformGuard(session)
  if (!await store.first(query('SELECT 1 WHERE '+guard.text,...guard.values))) throw denied()
  return guard
}

export async function platformWrite(store:Store,session:Session,target:string|null,action:string,reason:string,
  guard:Query,effects:(auditId:string,applied:Query)=>Query[]) {
  if (!await store.first(query('SELECT 1 WHERE '+platformGuard(session).text,...platformGuard(session).values))) throw denied()
  requireFresh(session)
  const scope=and(platformGuard(session,true),guard)
  const auditId=crypto.randomUUID()
  try {
    const outcome=await store.batch([
      query(`INSERT INTO platform_audit SELECT ?,?,?,?,?,${DB_NOW} WHERE ${scope.text}`,
        auditId,session.userId,target,action,reason,...scope.values),
      ...effects(auditId,query('EXISTS(SELECT 1 FROM platform_audit WHERE id=?)',auditId)),
    ])
    if (outcome[0]?.meta.changes!==1) throw new Rejected(409,'platform_state_conflict')
    return {id:auditId}
  } catch(error) {
    if (error instanceof Error && /constraint|platform_immutable/.test(error.message)) throw new Rejected(409,'platform_state_conflict')
    throw error
  }
}

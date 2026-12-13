import { afterEvent, and, audit, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { id, invalid } from './operations-input'
import { workspaceGuard } from './profile'

export async function changeCustomerMerge(store: Store, business: string, session: Session, customerId: string,
  input: Record<string, unknown>) {
  requireFresh(session)
  const { operation }=input
  if (input.confirmed!==true || (operation!=='merge' && operation!=='reverse')) return invalid()
  const permission=workspaceGuard(session,business,'manager')
  const auditId=crypto.randomUUID()
  const gate=afterEvent(auditId)
  let outcome: Awaited<ReturnType<Store['batch']>>
  try {
    if (operation==='merge') {
      const target=id(input.targetId)
      if (customerId===target) return invalid()
      const profiles=query('2=(SELECT count(*) FROM crm_customers WHERE business_id=? AND archived=0 AND id IN (?,?))',
        business,customerId,target)
      outcome=await store.batch([
        audit(auditId,'crm.customer.merged',session.userId,business,null,and(permission,profiles)),
        query('INSERT INTO crm_merge_history SELECT ?,?,?,?,? WHERE '+gate.text,
          business,auditId,customerId,target,auditId,...gate.values),
      ])
    } else {
      const mergeId=id(input.mergeId)
      const active=query('EXISTS(SELECT 1 FROM crm_active_merges WHERE business_id=? AND target_id=? AND id=?)',
        business,customerId,mergeId)
      outcome=await store.batch([
        audit(auditId,'crm.customer.merge-reversed',session.userId,business,null,and(permission,active)),
        query('INSERT INTO crm_merge_reversals SELECT ?,?,? WHERE '+gate.text,business,mergeId,auditId,...gate.values),
      ])
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('crm_merge_conflict')) throw new Rejected(409,'customer_changed')
    throw error
  }
  if (!outcome[0]?.meta.changes) throw new Rejected(404,'customer_unavailable')
  return {saved:true}
}

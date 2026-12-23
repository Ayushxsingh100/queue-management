import { afterEvent, and, audit, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { id, integer, invalid } from './operations-input'
import { workspaceGuard } from './profile'
import { operationalGuard } from './operational-permissions'

export const contactKey=(column:string)=>`lower(replace(replace(replace(replace(replace(trim(${column}),' ',''),'-',''),'(',''),')',''),'+',''))`
export const branchBound=(customer:string)=>`EXISTS(SELECT 1 FROM crm_visit_links l JOIN crm_operational_visits v
  USING(business_id,kind,visit_id) WHERE l.business_id=${customer}.business_id AND l.customer_id=${customer}.id
  AND v.branch_id=?) AND NOT EXISTS(SELECT 1 FROM crm_visit_links l JOIN crm_operational_visits v
  USING(business_id,kind,visit_id) WHERE l.business_id=${customer}.business_id AND l.customer_id=${customer}.id AND v.branch_id<>?)`

export async function duplicateCandidates(store:Store,business:string,customer:string,branch:string,session:Session) {
  const permission=and(workspaceGuard(session,business,'manager'),
    operationalGuard(session,business,'queue.configure',{branch:query('?',branch)},true),
    query('NOT EXISTS(SELECT 1 FROM restore_quarantine)'))
  return store.list(query(`SELECT c.id,c.name,c.version,t.version AS sourceVersion,'normalized-contact' AS basis
    FROM crm_customers t JOIN crm_customers c ON c.business_id=t.business_id AND c.id<>t.id
    WHERE t.business_id=? AND t.id=? AND c.archived=0 AND t.archived=0
      AND length(${contactKey('t.contact')})>=7 AND ${contactKey('c.contact')}=${contactKey('t.contact')}
      AND ${branchBound('t')} AND ${branchBound('c')} AND ${permission.text}
      AND NOT EXISTS(SELECT 1 FROM crm_active_merges m WHERE m.business_id=t.business_id AND m.source_id IN(t.id,c.id))
    ORDER BY c.id LIMIT 12`,business,customer,branch,branch,branch,branch,...permission.values))
}

export async function changeCustomerMerge(store: Store, business: string, session: Session, customerId: string,
  input: Record<string, unknown>) {
  requireFresh(session)
  const { operation }=input
  if (input.confirmed!==true || (operation!=='merge' && operation!=='reverse')) return invalid()
  const reviewed=input.branchId!==undefined
  if(!reviewed && (input.sourceVersion!==undefined || input.targetVersion!==undefined)) return invalid()
  const branch=reviewed ? id(input.branchId) : undefined
  const permission=and(workspaceGuard(session,business,'manager'),query('NOT EXISTS(SELECT 1 FROM restore_quarantine)'))
  const auditId=crypto.randomUUID()
  const gate=afterEvent(auditId)
  let outcome: Awaited<ReturnType<Store['batch']>>
  try {
    if (operation==='merge') {
      const target=id(input.targetId)
      if (customerId===target) return invalid()
      const base=query('2=(SELECT count(*) FROM crm_customers WHERE business_id=? AND archived=0 AND id IN (?,?))',
        business,customerId,target)
      const profiles=branch ? and(base,query(`EXISTS(SELECT 1 FROM crm_customers t JOIN crm_customers c
        ON c.business_id=t.business_id WHERE t.business_id=? AND t.id=? AND c.id=? AND t.version=? AND c.version=?
          AND ${branchBound('t')} AND ${branchBound('c')} AND ${contactKey('c.contact')}=${contactKey('t.contact')}
          AND length(${contactKey('t.contact')})>=7) AND NOT EXISTS(SELECT 1 FROM restore_quarantine)`,
        business,customerId,target,integer(input.sourceVersion,1,Number.MAX_SAFE_INTEGER),integer(input.targetVersion,1,Number.MAX_SAFE_INTEGER),
        branch,branch,branch,branch),operationalGuard(session,business,'queue.configure',{branch:query('?',branch)},true)) : base
      outcome=await store.batch([
        audit(auditId,'crm.customer.merged',session.userId,business,null,and(permission,profiles)),
        query('INSERT INTO crm_merge_history SELECT ?,?,?,?,? WHERE '+gate.text,
          business,auditId,customerId,target,auditId,...gate.values),
        ...(branch?[query(`INSERT INTO crm_reviewed_merge_scope SELECT ?,?,? WHERE ${gate.text}`,
          business,auditId,branch,...gate.values)]:[]),
      ])
    } else {
      const mergeId=id(input.mergeId)
      const active=query(`EXISTS(SELECT 1 FROM crm_active_merges m LEFT JOIN crm_reviewed_merge_scope s
        ON s.business_id=m.business_id AND s.merge_id=m.id
        WHERE m.business_id=? AND m.target_id=? AND m.id=? AND s.branch_id IS ?)`,
      business,customerId,mergeId,branch??null)
      const reversalScope=branch?and(permission,active,
        operationalGuard(session,business,'queue.configure',{branch:query('?',branch)},true)):and(permission,active)
      outcome=await store.batch([
        audit(auditId,'crm.customer.merge-reversed',session.userId,business,null,reversalScope),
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

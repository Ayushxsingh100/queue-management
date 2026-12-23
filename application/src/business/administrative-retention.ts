import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { flag, integer } from './operations-input'
import { operationalGuard } from './operational-permissions'

export async function retentionPreview(store:Store,business:string,branch:string,session:Session,input?:Record<string,unknown>) {
  const scope=and(query('NOT EXISTS(SELECT 1 FROM restore_quarantine)'),
    operationalGuard(session,business,'queue.configure',{branch:query('?',branch)},true))
  const key=[business,branch] as const
  const denied=()=>new Rejected(404,'retention_unavailable')
  if(input) {
    requireFresh(session)
    const days=integer(input.days,1,365),held=flag(input.held)
    if(!await guardedWrite(store,{type:'administrative.retention.configured',actor:session.userId,business},scope,gate=>[
      query(`INSERT INTO administrative_retention_policy SELECT ?,?,?,? WHERE ${gate.text}
        ON CONFLICT(business_id,branch_id) DO UPDATE SET minimum_days=excluded.minimum_days,held=excluded.held`,
      ...key,days,held,...gate.values),
    ])) throw denied()
  }
  const policy=await store.first<{days:number;held:number;cutoff:number}>(query(`SELECT coalesce(p.minimum_days,30) AS days,
    coalesce(p.held,1) AS held,${DB_NOW}-coalesce(p.minimum_days,30)*86400000 AS cutoff
    FROM (SELECT 1) LEFT JOIN administrative_retention_policy p ON p.business_id=? AND p.branch_id=?
    WHERE ${scope.text}`,...key,...scope.values))
  if(!policy) throw denied()
  const expired=await store.list(query(`SELECT expires_at FROM assistant_visit_reviews
    WHERE business_id=? AND branch_id=? AND consumed_at IS NULL AND expires_at<=? AND ${scope.text}
    ORDER BY expires_at LIMIT 16`,...key,policy.cutoff,...scope.values))
  return {days:policy.days,held:Boolean(policy.held),expiredCount:expired.length,eligibleCount:policy.held?0:expired.length,
    limit:16}
}

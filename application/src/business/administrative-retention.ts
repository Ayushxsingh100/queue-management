import { afterEvent, and, audit, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { flag, id, integer } from './operations-input'
import { operationalGuard } from './operational-permissions'
import { branchBound, contactKey } from './customer-merge'

export async function retentionPreview(store:Store,business:string,branch:string,session:Session,input?:Record<string,unknown>,params?:URLSearchParams) {
  const scope=and(query('NOT EXISTS(SELECT 1 FROM restore_quarantine)'),
    operationalGuard(session,business,'queue.configure',{branch:query('?',branch)},true))
  const key=[business,branch] as const
  const limit=16
  const draftCandidates=`d.state NOT IN ('review','confirmed','committed')
    AND NOT EXISTS(SELECT 1 FROM assistant_conversation_handoffs h WHERE h.business_id=d.business_id AND h.conversation_id=d.id)`
  const denied=()=>new Rejected(404,'retention_unavailable')
  if(input?.operation==='cleanup') {
    requireFresh(session)
    const gate=and(scope,query(`EXISTS(SELECT 1 FROM administrative_retention_policy p
      WHERE p.business_id=? AND p.branch_id=? AND p.held=0)`,...key))
    const event=crypto.randomUUID(),approved=afterEvent(event)
    const result=await store.batch([
      audit(event,'administrative.retention.drafts-cleaned',session.userId,business,null,gate),
      query(`DELETE FROM assistant_conversation_drafts WHERE (business_id,id) IN (
        SELECT d.business_id,d.id FROM assistant_conversation_drafts d JOIN administrative_retention_policy p
          ON p.business_id=d.business_id AND p.branch_id=d.branch_id AND p.held=0
        WHERE d.business_id=? AND d.branch_id=? AND ${draftCandidates}
          AND d.expires_at<=${DB_NOW}-p.minimum_days*86400000
        ORDER BY d.expires_at,d.id LIMIT ?) AND ${approved.text}`,...key,limit,...approved.values),
    ])
    if(!result[0]?.meta.changes) throw denied()
    return {removed:result[1]?.meta.changes??0}
  }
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
  const after=params?.get('after')
  const cursor=after===null || after===undefined ? query('1') : query('(d.expires_at,d.id)>(?,?)',
    integer(Number(params?.get('expiry')),-8_640_000_000_000_000,Number.MAX_SAFE_INTEGER),id(after))
  const conversationPage=store.list<{id:string;expiresAt:number}>(query(`SELECT d.id,d.expires_at AS expiresAt
    FROM assistant_conversation_drafts d WHERE d.business_id=? AND d.branch_id=? AND d.expires_at<=?
    AND ${draftCandidates} AND ${scope.text} AND ${cursor.text}
    ORDER BY d.expires_at,d.id LIMIT ?`,...key,policy.cutoff,...scope.values,...cursor.values,limit+1))
  const bounded=(source:string,values:readonly (string|number)[]=key)=>store.first<{n:number}>(query(
    `SELECT count(*) AS n FROM (SELECT 1 FROM ${source} AND ${scope.text} LIMIT ?)`,...values,...scope.values,limit))
  const [visitReviews,bookingReviews,conversations,intents,handoffs,prebooking,duplicates]=await Promise.all([
    bounded('assistant_visit_reviews WHERE business_id=? AND branch_id=? AND consumed_at IS NULL AND expires_at<=?', [...key,policy.cutoff]),
    bounded('assistant_booking_reviews WHERE business_id=? AND branch_id=? AND expires_at<=?', [...key,policy.cutoff]),
    conversationPage,
    bounded(`visit_document_intents i JOIN appointments a ON a.business_id=i.business_id AND a.id=i.appointment_id
      WHERE i.business_id=? AND a.branch_id=? AND i.expires_at<=?`,[...key,policy.cutoff]),
    bounded(`assistant_reception_requests WHERE business_id=? AND branch_id=? AND state IN ('pending','acknowledged') AND expires_at<=${DB_NOW}`),
    bounded(`assistant_conversation_handoffs WHERE business_id=? AND branch_id=? AND state IN ('pending','acknowledged') AND expires_at<=${DB_NOW}`),
    bounded(`crm_customers c WHERE c.business_id=? AND c.archived=0 AND length(${contactKey('c.contact')})>=7
      AND ${branchBound('c')}
      AND EXISTS(SELECT 1 FROM crm_customers other WHERE other.business_id=c.business_id AND other.id>c.id
        AND ${contactKey('other.contact')}=${contactKey('c.contact')} AND other.archived=0 AND ${branchBound('other')}
        AND NOT EXISTS(SELECT 1 FROM crm_active_merges m WHERE m.business_id=c.business_id AND m.source_id IN(c.id,other.id)))`,
    [business,branch,branch,branch,branch]),
  ])
  const expiredDrafts=Math.min(limit,conversations.length)
  const next=conversations.length>limit?conversations[limit-1]:undefined
  return {days:policy.days,held:Boolean(policy.held),expiredCount:visitReviews?.n??0,eligibleCount:policy.held?0:(visitReviews?.n??0),
    limit,bookingReviews:bookingReviews?.n??0,expiredIntents:intents?.n??0,
    expiredHandoffs:(handoffs?.n??0)+(prebooking?.n??0),eligibleDrafts:policy.held?0:expiredDrafts,
    expiredDrafts,nextDraftPage:next,unresolvedDuplicates:duplicates?.n??0,holdPending:Boolean(policy.held && expiredDrafts)}
}

import { afterEvent, and, audit, DB_NOW, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Query, type Store } from '../persistence/d1/store'
import { flag, integer, invalid, text } from './operations-input'
import { operationalGuard } from './operational-permissions'

export function reviewDestination(value:unknown) {
  const raw=text(value,280,true)
  // Only direct provider routes with an opaque provider ID are supported.
  // Exact patterns exclude userinfo, redirect arguments, credentials and fragments.
  if (/^https:\/\/search\.google\.com\/local\/writereview\?placeid=[A-Za-z0-9_-]{8,180}$/.test(raw) ||
      /^https:\/\/www\.google\.com\/maps\?cid=[0-9]{1,20}$/.test(raw)) return raw
  throw new Rejected(400,'invalid_review_destination')
}

const current=(session:Session,business:string,branch:string,write:boolean)=>and(
  operationalGuard(session,business,'queue.configure',{branch:query('?',branch)},write),
  query(`NOT EXISTS(SELECT 1 FROM restore_quarantine) AND EXISTS(SELECT 1 FROM operation_branches
    WHERE business_id=? AND id=? AND active=1)`,business,branch))

export async function branchReviewDestination(store:Store,business:string,branch:string,session:Session,input?:Record<string,unknown>) {
  const scope=current(session,business,branch,Boolean(input))
  const unavailable=()=>new Rejected(404,'review_destination_unavailable')
  if(input) {
    requireFresh(session)
    const revision=integer(input.revision,0,Number.MAX_SAFE_INTEGER-1)
    const enabled=flag(input.enabled)
    const destination=input.destination===undefined && !enabled ? null : reviewDestination(input.destination)
    if(!destination && revision===0) return invalid()
    const condition=and(scope,query(`coalesce((SELECT revision FROM branch_review_destinations WHERE business_id=? AND branch_id=?),0)=?`,
      business,branch,revision))
    const event=crypto.randomUUID(),gate=afterEvent(event)
    const [result]=await store.batch([
      audit(event,'care.review-destination.configured',session.userId,business,null,condition),
      query(`INSERT INTO branch_review_destinations
        SELECT ?,?,?,coalesce(?,(SELECT destination FROM branch_review_destinations WHERE business_id=? AND branch_id=?)),?
        WHERE ${gate.text} ON CONFLICT(business_id,branch_id) DO UPDATE
        SET revision=excluded.revision,destination=excluded.destination,enabled=excluded.enabled`,
      business,branch,revision+1,destination,business,branch,enabled,...gate.values),
      query(`INSERT INTO branch_review_destination_history SELECT business_id,branch_id,revision,destination,enabled,?
        FROM branch_review_destinations WHERE business_id=? AND branch_id=? AND ${gate.text}`,event,business,branch,...gate.values),
    ])
    if(!result?.meta.changes) throw new Rejected(409,'review_destination_changed')
  }
  const row=await store.first<{revision:number;destination:string|null;enabled:number}>(query(`SELECT coalesce(d.revision,0) AS revision,
    d.destination,coalesce(d.enabled,0) AS enabled FROM (SELECT 1) LEFT JOIN branch_review_destinations d
    ON d.business_id=? AND d.branch_id=? WHERE ${scope.text}`,business,branch,...scope.values))
  if(!row) throw unavailable()
  return {...row,enabled:Boolean(row.enabled)}
}

export function eligibleReviewDestination(store:Store,scope:Query) {
  return store.first<{destination:string;revision:number}>(query(`SELECT d.destination,d.revision FROM appointments a
    JOIN branch_review_destinations d ON d.business_id=a.business_id AND d.branch_id=a.branch_id AND d.enabled=1
    WHERE ${scope.text} AND a.ends_at>${DB_NOW}-2592000000 AND NOT EXISTS(
      SELECT 1 FROM appointment_review_choices r WHERE r.business_id=a.business_id AND r.appointment_id=a.id AND r.opted_out=1)`,
  ...scope.values))
}

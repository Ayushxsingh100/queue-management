import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Query, type Store } from '../persistence/d1/store'
import { guestScope } from './booking'
import { directAppointmentProof } from './guest-provenance'
import { operationalGuard } from './operational-permissions'
import { flag, id, integer, invalid } from './operations-input'
import { eligibleReviewDestination, reviewDestination } from './review-destinations'

const live=query(`NOT EXISTS(SELECT 1 FROM restore_quarantine) AND EXISTS(SELECT 1 FROM operation_branches b
  WHERE b.business_id=a.business_id AND b.id=a.branch_id AND b.active=1)`)
const eligible=query("a.status='completed'")
const consent=query(`EXISTS(SELECT 1 FROM communication_preferences p WHERE p.business_id=a.business_id
  AND p.visit_id=a.id AND p.kind='appointment' AND p.enabled=1)`)
const followups=`FROM appointment_followup_instructions f JOIN appointments a ON a.business_id=f.business_id
  AND a.id=f.appointment_id AND a.branch_id=f.branch_id AND a.version=f.appointment_revision`
const conflict=()=>new Rejected(409,'care_changed')
export const careOperation='care-followup'
export const careWorkKey='json_array(f.id,f.revision,c.changed_at)'
export const careDispatchSource=`${followups}
  JOIN communication_preferences c ON c.business_id=a.business_id AND c.kind='appointment' AND c.visit_id=a.id
  WHERE f.business_id=g.business_id AND f.branch_id=g.branch_id AND f.state='authorized'
    AND f.due_at<=${DB_NOW} AND f.expires_at>${DB_NOW} AND c.enabled=1 AND a.status='completed'
    AND ${directAppointmentProof}
    AND NOT EXISTS(SELECT 1 FROM guest_credential_families d WHERE d.business_id=a.business_id
      AND d.family_kind='appointment' AND d.family_visit_id=a.id AND d.fully_revoked=1)
    AND EXISTS(SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id AND u.status='active'
      WHERE m.business_id=f.business_id AND m.user_id=f.actor_id AND m.status='active'
        AND (m.role_id IN ('owner','administrator') OR EXISTS(SELECT 1 FROM branch_grants b
          WHERE b.business_id=m.business_id AND b.user_id=m.user_id AND b.branch_id=f.branch_id
            AND b.role_id='branch-administrator')))
    AND NOT EXISTS(SELECT 1 FROM appointment_followup_receipts r WHERE r.business_id=f.business_id
      AND r.appointment_id=f.appointment_id AND r.instruction_id=f.id AND r.revision=f.revision)`
const currentStaff=(session:Session,business:string,visit:string,write=false)=>and(live,eligible,
  query('a.business_id=? AND a.id=?',business,visit),
  operationalGuard(session,business,write?'queue.configure':'appointment.read',{branch:query('a.branch_id')},write))

async function currentGuest(visit:string,key:string|undefined) {
  return and(await guestScope(visit,key),live,eligible,consent)
}

function readFollowups(store:Store,scope:Query,staff:boolean) {
  return store.list(query(`SELECT f.id,f.revision,f.due_at AS dueAt,
    CASE WHEN f.state='authorized' AND f.expires_at<=${DB_NOW} THEN 'expired'
      WHEN f.state='authorized' AND f.due_at<=${DB_NOW} THEN 'due' ELSE f.state END AS state
    ${followups} WHERE ${scope.text} ${staff?'':`AND f.state<>'draft' AND (f.state<>'authorized'
      OR EXISTS(SELECT 1 FROM appointment_followup_receipts r WHERE r.business_id=f.business_id
        AND r.appointment_id=f.appointment_id AND r.instruction_id=f.id AND r.revision=f.revision))`}
    ORDER BY f.due_at DESC,f.id LIMIT 16`,...scope.values))
}

export function staffFollowups(store:Store,business:string,visit:string,session:Session) {
  return readFollowups(store,currentStaff(session,business,visit),true)
}

export async function changeStaffCare(store:Store,business:string,visit:string,session:Session,data:Record<string,unknown>) {
  requireFresh(session)
  const scope=currentStaff(session,business,visit,true)
  const operation=data.operation
  if(operation==='draft' || operation==='review-policy') {
    const followup=operation==='draft'
    const draft=crypto.randomUUID()
    const choice=followup ? integer(data.dueAt,Date.now()+60_000,Date.now()+90*86400000) : flag(data.enabled)
    const gate=followup ? and(scope,query(`(SELECT count(*) FROM appointment_followup_instructions f
      WHERE f.business_id=a.business_id AND f.appointment_id=a.id)<16`)) : scope
    if(!await guardedWrite(store,{type:'care.'+operation,actor:session.userId,business},
      query(`EXISTS(SELECT 1 FROM appointments a WHERE ${gate.text})`,...gate.values),approved=>followup ? [
        query(`INSERT INTO appointment_followup_instructions
          SELECT a.business_id,a.id,?,a.branch_id,a.version,?,?,'draft',1,? FROM appointments a
          WHERE ${gate.text} AND ${approved.text}`,draft,choice,choice+7*86400000,session.userId,...gate.values,...approved.values),
      ] : [
        query(`INSERT INTO branch_review_policy SELECT a.business_id,a.branch_id,? FROM appointments a
          WHERE ${gate.text} AND ${approved.text} ON CONFLICT(business_id,branch_id) DO UPDATE SET enabled=excluded.enabled`,
        choice,...gate.values,...approved.values),
      ])) throw conflict()
    return {saved:true}
  }
  if(operation!=='authorize' && operation!=='revoke') return invalid()
  const plan=id(data.id),revision=integer(data.revision,1,Number.MAX_SAFE_INTEGER)
  const phase=operation==='authorize' ? query(`f.state='draft' AND f.due_at>${DB_NOW}`) : query("f.state IN ('draft','authorized')")
  const permitted=and(scope,phase,query('f.id=? AND f.revision=?',plan,revision))
  if(!await guardedWrite(store,{type:'care.'+operation,actor:session.userId,business},
    query(`EXISTS(SELECT 1 ${followups} WHERE ${permitted.text})`,...permitted.values),gate=>[
      query(`UPDATE appointment_followup_instructions SET state=?,revision=revision+1,actor_id=?
        WHERE business_id=? AND appointment_id=? AND id=? AND ${gate.text}`,
      operation==='authorize'?'authorized':'revoked',session.userId,business,visit,plan,...gate.values),
    ])) throw conflict()
  return {saved:true}
}

const reviewEnabled=query(`EXISTS(SELECT 1 FROM branch_review_policy p WHERE p.business_id=a.business_id
  AND p.branch_id=a.branch_id AND p.enabled=1) AND a.ends_at>${DB_NOW}-2592000000
  AND NOT EXISTS(SELECT 1 FROM branch_review_destinations d WHERE d.business_id=a.business_id AND d.branch_id=a.branch_id)`)

export async function customerCare(store:Store,visit:string,key:string|undefined) {
  const scope=await currentGuest(visit,key)
  const [followup,invite,rebook,destination]=await Promise.all([readFollowups(store,scope,false),store.first<{optedOut:number}>(query(
    `SELECT coalesce(r.opted_out,0) AS optedOut FROM appointments a LEFT JOIN appointment_review_choices r
      ON r.business_id=a.business_id AND r.appointment_id=a.id WHERE ${scope.text} AND ${reviewEnabled.text}`,...scope.values)),
    store.first<{slug:string;branch:string;service:string}>(query(
      `SELECT b.slug,a.branch_id AS branch,a.service_id AS service FROM appointments a
        JOIN businesses b ON b.id=a.business_id JOIN business_profiles p ON p.business_id=a.business_id
        WHERE ${scope.text} AND p.published=1 AND coalesce(json_extract(p.profile_json,'$.operatingStatus'),'open')='open'
        AND EXISTS(SELECT 1 FROM appointment_eligibility e
          WHERE e.business_id=a.business_id AND e.branch_id=a.branch_id AND e.service_id=a.service_id)`,...scope.values)),
    eligibleReviewDestination(store,scope)])
  return {followup,reviewAvailable:Boolean(destination || (invite && !invite.optedOut)),
    reviewDestinationRevision:destination?.revision,rebook:rebook??null}
}

export async function respondCustomerCare(store:Store,visit:string,key:string|undefined,data:Record<string,unknown>) {
  const scope=await currentGuest(visit,key)
  if(data.operation==='review-open') {
    const revision=integer(data.revision,1,Number.MAX_SAFE_INTEGER)
    const destination=await eligibleReviewDestination(store,scope)
    if(!destination || destination.revision!==revision) throw conflict()
    return {destination:reviewDestination(destination.destination)}
  }
  if(data.operation==='review-opt-out') {
    const changed=await store.first(query(`INSERT INTO appointment_review_choices
      SELECT a.business_id,a.id,1,${DB_NOW} FROM appointments a WHERE ${scope.text} AND
      ((${reviewEnabled.text}) OR (a.ends_at>${DB_NOW}-2592000000 AND EXISTS(SELECT 1 FROM branch_review_destinations d
        WHERE d.business_id=a.business_id AND d.branch_id=a.branch_id AND d.enabled=1)))
      ON CONFLICT DO NOTHING RETURNING appointment_id`,...scope.values))
    if(!changed) throw conflict()
    return {saved:true}
  }
  if(data.operation!=='accepted' && data.operation!=='declined') return invalid()
  const plan=id(data.id),revision=integer(data.revision,1,Number.MAX_SAFE_INTEGER)
  const changed=await store.first(query(`UPDATE appointment_followup_instructions SET state=?,revision=revision+1
    WHERE (business_id,appointment_id,id) IN (SELECT f.business_id,f.appointment_id,f.id ${followups}
      WHERE f.id=? AND f.revision=? AND f.state='authorized' AND f.due_at<=${DB_NOW} AND f.expires_at>${DB_NOW}
      AND EXISTS(SELECT 1 FROM appointment_followup_receipts r WHERE r.business_id=f.business_id
        AND r.appointment_id=f.appointment_id AND r.instruction_id=f.id AND r.revision=f.revision)
      AND ${scope.text}) RETURNING id`,data.operation,plan,revision,...scope.values))
  if(!changed) throw conflict()
  return {saved:true}
}

import { and, DB_NOW, guardedWrite, requireFresh, sessionGuard, type Session } from '../identity/authority'
import { digest, randomSecret, Rejected, validSecret } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { guestScope } from './booking'
import { executeGuestAppointmentAction, issueGuestAppointmentAction } from './candidate-guest-access'
import { activeCustomerGrant } from './customer-family-authority'
import { flag, id, integer, invalid, text } from './operations-input'
import { operationalGuard } from './operational-permissions'

const safe=query('NOT EXISTS(SELECT 1 FROM restore_quarantine)')
const conflict=()=>new Rejected(409,'family_authority_changed')

export async function familyCustomerInvitations(store:Store,business:string,branch:string,session:Session,input?:Record<string,unknown>) {
  const scope=and(safe,operationalGuard(session,business,'queue.configure',{branch:query('?',branch)},Boolean(input)))
  const key=[business,branch] as const
  if(input?.operation==='invite' || input?.operation==='invite-verified-guardian') {
    requireFresh(session)
    const guardian=input.operation==='invite-verified-guardian'
    if(guardian && input.identityDecision!=='staff-verified') return invalid()
    const beneficiary=id(input.beneficiaryId),login=text(input.loginName,64,true).normalize('NFKC').toLowerCase()
    const hours=integer(input.hours,1,168),mayCancel=flag(input.mayCancel),mayReschedule=flag(input.mayReschedule)
    const code=randomSecret(),grant=crypto.randomUUID(),proof=await digest(code)
    const eligible=query(`EXISTS(SELECT 1 FROM crm_customers c JOIN crm_visit_links l
      ON l.business_id=c.business_id AND l.customer_id=c.id AND l.kind='appointment'
      JOIN appointments a ON a.business_id=l.business_id AND a.id=l.appointment_id
      WHERE c.business_id=? AND c.id=? AND c.archived=0 AND a.branch_id=?
      AND NOT EXISTS(SELECT 1 FROM crm_active_merges m WHERE m.business_id=c.business_id AND m.source_id=c.id))`,business,beneficiary,branch)
    const account=query(`SELECT u.id FROM users u JOIN account_profiles p ON p.user_id=u.id
      WHERE p.login_name=? AND u.status='active' AND (SELECT count(*) FROM customer_family_grants x
        WHERE x.business_id=? AND x.branch_id=? AND x.actor_id=u.id
          AND x.state IN ('invited','active') AND x.expires_at>${DB_NOW})<8`,login,...key)
    if(!await guardedWrite(store,{type:guardian?'family.customer.guardian-verified':'family.customer.invited',
      actor:session.userId,business,subject:grant},
      and(scope,eligible,query(`EXISTS(${account.text})`,...account.values)),gate=>[
        query(`INSERT INTO customer_family_grants SELECT ?,?,?,r.id,?,?,?,?,?,'invited',${DB_NOW}+?,${DB_NOW}
          FROM (${account.text}) r WHERE ${gate.text}`,business,grant,branch,beneficiary,session.userId,proof,
        mayCancel,mayReschedule,hours*3600000,...account.values,...gate.values),
      ])) throw conflict()
    return {id:grant,code}
  }
  if(input) {
    if(input.operation!=='revoke') return invalid()
    requireFresh(session)
    const grant=id(input.id)
    if(!await guardedWrite(store,{type:'family.customer.revoked',actor:session.userId,business,subject:grant},
      and(scope,query(`EXISTS(SELECT 1 FROM customer_family_grants WHERE business_id=? AND branch_id=? AND id=?
        AND state IN ('invited','active'))`,...key,grant)),gate=>[
        query(`UPDATE customer_family_grants SET state='revoked',changed_at=${DB_NOW}
          WHERE business_id=? AND branch_id=? AND id=? AND ${gate.text}`,...key,grant,...gate.values),
      ])) throw conflict()
  }
  return store.list(query(`SELECT id,beneficiary_id AS beneficiaryId,state,expires_at AS expiresAt,
    may_cancel AS mayCancel,may_reschedule AS mayReschedule FROM customer_family_grants
    WHERE business_id=? AND branch_id=? AND ${scope.text} ORDER BY changed_at DESC,id LIMIT 32`,...key,...scope.values))
}

export async function acceptCustomerFamilyGrant(store:Store,visit:string,key:string|undefined,input:Record<string,unknown>) {
  if(!validSecret(input.code) || typeof input.accept!=='boolean') return invalid()
  const scope=await guestScope(visit,key)
  const proof=await digest(input.code)
  const state=input.accept?'active':'rejected'
  const changed=await store.first(query(`UPDATE customer_family_grants AS g SET state=?,changed_at=${DB_NOW}
    WHERE g.state='invited' AND g.expires_at>${DB_NOW} AND g.proof_digest=?
    AND EXISTS(SELECT 1 FROM users u WHERE u.id=g.actor_id AND u.status='active')
    AND EXISTS(SELECT 1 FROM crm_customers c JOIN crm_visit_links l
      ON l.business_id=c.business_id AND l.customer_id=c.id AND l.kind='appointment'
      JOIN appointments a ON a.business_id=l.business_id AND a.id=l.appointment_id AND a.branch_id=g.branch_id
      WHERE c.business_id=g.business_id AND c.id=g.beneficiary_id AND c.archived=0
      AND NOT EXISTS(SELECT 1 FROM crm_active_merges m WHERE m.business_id=c.business_id AND m.source_id=c.id)
      AND ${scope.text}) RETURNING id`,state,proof,...scope.values))
  if(!changed) throw conflict()
  return {state}
}

const branchLive=`EXISTS(SELECT 1 FROM businesses b JOIN operation_branches br ON br.business_id=b.id AND br.active=1
  WHERE b.id=g.business_id AND b.status='active' AND br.id=g.branch_id)`
const grantCustomers=`FROM customer_family_grants g JOIN crm_customers c ON c.business_id=g.business_id AND c.id=g.beneficiary_id`

export async function customerFamilyOptions(store:Store,business:string,branch:string,session:Session) {
  const scope=and(safe,sessionGuard(session))
  return store.list(query(`SELECT g.id,c.name,g.may_cancel AS mayCancel,g.may_reschedule AS mayReschedule
    ${grantCustomers} WHERE g.business_id=? AND g.branch_id=? AND g.actor_id=?
    AND ${activeCustomerGrant} AND ${branchLive} AND ${scope.text}
    ORDER BY c.name,g.id LIMIT 16`,business,branch,session.userId,...scope.values))
}

export async function customerFamilyAppointments(store:Store,session:Session) {
  const scope=and(safe,sessionGuard(session))
  return store.list(query(`SELECT a.id,a.branch_id AS branchId,t.slug,a.service_id AS serviceId,s.name AS service,br.time_zone AS zone,
    a.starts_at AS start,a.status,a.version,g.may_cancel AS mayCancel,g.may_reschedule AS mayReschedule,
    CASE WHEN a.status='completed'
      AND EXISTS(SELECT 1 FROM business_profiles p WHERE p.business_id=a.business_id AND p.published=1
        AND coalesce(json_extract(p.profile_json,'$.operatingStatus'),'open')='open')
      AND EXISTS(SELECT 1 FROM appointment_eligibility e WHERE e.business_id=a.business_id
        AND e.branch_id=a.branch_id AND e.service_id=a.service_id) THEN g.id END AS rebookGrant
    ${grantCustomers} JOIN customer_family_bookings d ON d.business_id=g.business_id AND d.grant_id=g.id
    JOIN appointments a ON a.business_id=d.business_id AND a.id=d.appointment_id AND a.branch_id=g.branch_id
    JOIN businesses t ON t.id=a.business_id
    JOIN operation_branches br ON br.business_id=a.business_id AND br.id=a.branch_id AND br.active=1
    JOIN operation_services s ON s.business_id=a.business_id AND s.id=a.service_id
    WHERE g.actor_id=? AND ${activeCustomerGrant} AND ${branchLive} AND ${scope.text}
    ORDER BY a.starts_at DESC,a.id LIMIT 24`,session.userId,...scope.values))
}

export async function customerFamilyReview(store:Store,visit:string,session:Session,input:Record<string,unknown>,confirm:boolean) {
  requireFresh(session)
  const action=input.operation
  if(action!=='cancel' && action!=='reschedule') return invalid()
  const column=action==='cancel'?'may_cancel':'may_reschedule'
  const scope=and(safe,sessionGuard(session,true),query(`a.id=? AND EXISTS(SELECT 1 ${grantCustomers}
    JOIN customer_family_bookings d ON d.business_id=g.business_id AND d.grant_id=g.id
    WHERE d.business_id=a.business_id AND d.appointment_id=a.id AND g.branch_id=a.branch_id AND g.actor_id=?
    AND g.${column}=1 AND ${activeCustomerGrant} AND ${branchLive})`,visit,session.userId))
  const audience='family-customer:'+session.id
  return confirm ? executeGuestAppointmentAction(store,scope,audience,input) : issueGuestAppointmentAction(store,scope,audience,input)
}

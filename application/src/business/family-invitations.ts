import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { digest, randomSecret, Rejected, validSecret } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { guestScope } from './booking'
import { operationalGuard } from './operational-permissions'
import { id, integer, invalid } from './operations-input'

const conflict=()=>new Rejected(409,'family_invitation_changed')
const open=query('NOT EXISTS(SELECT 1 FROM restore_quarantine)')
const manager=(session:Session,business:string,branch:string)=>and(open,
  operationalGuard(session,business,'queue.configure',{branch:query('?',branch)},true))

export async function familyInvitations(store:Store,business:string,branch:string,session:Session) {
  const scope=manager(session,business,branch)
  return store.list(query(`SELECT id,actor_id AS actorId,beneficiary_id AS beneficiaryId,expires_at AS expiresAt,
    CASE WHEN expires_at<=${DB_NOW} AND state IN ('invited','active') THEN 'expired' ELSE state END AS state
    FROM crm_family_invitations WHERE business_id=? AND branch_id=? AND ${scope.text}
    ORDER BY changed_at DESC,id LIMIT 32`,business,branch,...scope.values))
}

export async function changeFamilyInvitation(store:Store,business:string,branch:string,session:Session,data:Record<string,unknown>) {
  requireFresh(session)
  const scope=manager(session,business,branch)
  if(data.operation==='invite'){
    const actor=id(data.actorId),beneficiary=id(data.beneficiaryId),hours=integer(data.hours,1,168)
    const code=randomSecret(), proof=await digest(code), invitation=crypto.randomUUID()
    const targets=query(`EXISTS(SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id AND u.status='active'
        WHERE m.business_id=? AND m.user_id=? AND m.status='active')
      AND EXISTS(SELECT 1 FROM crm_customers c JOIN crm_visit_links l ON l.business_id=c.business_id AND l.customer_id=c.id
        JOIN appointments a ON a.business_id=l.business_id AND a.id=l.appointment_id
        WHERE c.business_id=? AND c.id=? AND c.archived=0 AND a.branch_id=?)
      AND (SELECT count(*) FROM crm_family_invitations WHERE business_id=? AND branch_id=?
        AND actor_id=? AND expires_at>${DB_NOW} AND state IN ('invited','active'))<8`,
      business,actor,business,beneficiary,branch,business,branch,actor)
    if(!await guardedWrite(store,{type:'family.invited',actor:session.userId,business},and(scope,targets),gate=>[
      query(`INSERT INTO crm_family_invitations SELECT ?,?,?,?,?,?,?,'invited',${DB_NOW}+?,${DB_NOW} WHERE ${gate.text}`,
        business,invitation,branch,actor,beneficiary,session.userId,proof,hours*3600000,...gate.values),
    ])) throw conflict()
    return {id:invitation,code}
  }
  if(data.operation!=='revoke') return invalid()
  const invitation=id(data.invitationId)
  if(!await guardedWrite(store,{type:'family.revoked',actor:session.userId,business},and(scope,query(`EXISTS(
    SELECT 1 FROM crm_family_invitations WHERE business_id=? AND branch_id=? AND id=? AND state IN ('invited','active'))`,
    business,branch,invitation)),gate=>[
      query(`UPDATE crm_family_invitations SET state='revoked',changed_at=${DB_NOW}
        WHERE business_id=? AND branch_id=? AND id=? AND ${gate.text}`,business,branch,invitation,...gate.values),
      query(`UPDATE scheduling_dependent_grants SET revoked_at=${DB_NOW}
        WHERE business_id=? AND branch_id=? AND id=? AND revoked_at IS NULL AND ${gate.text}`,business,branch,invitation,...gate.values),
    ])) throw conflict()
  return {id:invitation}
}

export async function respondFamilyInvitation(store:Store,visit:string,key:string|undefined,data:Record<string,unknown>) {
  if(!validSecret(data.code) || (data.accept!==true && data.accept!==false)) return invalid()
  const proof=await digest(data.code)
  const guest=await guestScope(visit,key)
  const allowed=and(guest,open,query(`f.proof_digest=? AND f.state='invited' AND f.expires_at>${DB_NOW}
    AND NOT EXISTS(SELECT 1 FROM scheduling_dependent_bookings d WHERE d.business_id=a.business_id AND d.appointment_id=a.id)
    AND EXISTS(SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id AND u.status='active'
      WHERE m.business_id=f.business_id AND m.user_id=f.actor_id AND m.status='active')`,proof))
  const target=`FROM crm_family_invitations f JOIN crm_customers c ON c.business_id=f.business_id AND c.id=f.beneficiary_id AND c.archived=0
    JOIN crm_visit_links l ON l.business_id=f.business_id AND l.customer_id=f.beneficiary_id AND l.kind='appointment'
    JOIN appointments a ON a.business_id=l.business_id AND a.id=l.appointment_id AND a.branch_id=f.branch_id
    WHERE ${allowed.text}`
  const result=await store.batch([
    query(`UPDATE crm_family_invitations SET state=?,changed_at=${DB_NOW}
      WHERE (business_id,id) IN (SELECT f.business_id,f.id ${target}) RETURNING id`,
    data.accept?'active':'rejected',...allowed.values),
    ...(data.accept ? [query(`INSERT INTO scheduling_dependent_grants
      SELECT business_id,id,branch_id,actor_id,beneficiary_id,expires_at,NULL,'book'
      FROM crm_family_invitations WHERE proof_digest=? AND state='active' AND changes()=1`,proof)] : []),
  ])
  if(!result[0]?.results.length) throw conflict()
  return {state:data.accept?'active':'rejected'}
}

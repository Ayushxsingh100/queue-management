import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { guestScope } from './booking'
import { appointmentCredentialGeneration, appointmentSecurityGeneration, currentVisitRequest, type VerifiedAppointmentProof } from './guest-provenance'
import { id, integer, invalid } from './operations-input'
import { operationalGuard } from './operational-permissions'

const live=query('NOT EXISTS(SELECT 1 FROM restore_quarantine)')
const conflict=()=>new Rejected(409,'handoff_changed')
const source=`FROM assistant_reception_requests h JOIN appointments a ON a.business_id=h.business_id
  AND a.id=h.appointment_id AND a.branch_id=h.branch_id`
const eligible=`a.status NOT IN ('cancelled','no-show') AND ${currentVisitRequest('h')}`
const active=`h.state IN ('pending','acknowledged') AND h.expires_at>${DB_NOW} AND ${eligible}`
const state=`CASE WHEN h.state IN ('pending','acknowledged') THEN CASE
  WHEN h.expires_at<=${DB_NOW} THEN 'expired' WHEN NOT (${eligible}) THEN 'revoked' ELSE h.state END ELSE h.state END`

export async function guestHandoff(store:Store,visit:string,key:string|undefined,input?:Record<string,unknown>,verified?:VerifiedAppointmentProof) {
  const guest=and(verified?.scope??await guestScope(visit,key),live)
  const principal=verified?.requesterDigest??null
  if(input) {
    if(input.operation==='revoke') {
      const request=input.requestId===undefined?null:id(input.requestId)
      const changed=await store.first(query(`UPDATE assistant_reception_requests AS h SET state='revoked',revision=revision+1
        WHERE EXISTS(SELECT 1 FROM appointments a WHERE a.business_id=h.business_id AND a.id=h.appointment_id
          AND a.branch_id=h.branch_id AND ${active} AND ${guest.text})
        AND h.requester_digest IS ? AND (h.id=? OR (? IS NULL AND NOT EXISTS(SELECT 1 FROM assistant_reception_requests previous
          WHERE previous.business_id=h.business_id AND previous.appointment_id=h.appointment_id AND previous.id<>h.id)))
        RETURNING revision`,...guest.values,principal,request,request))
      if(!changed) throw conflict()
    } else {
      const reason=input.reason
      if(input.consent!==true || (reason!=='booking' && reason!=='availability' && reason!=='collection' && reason!=='administrative')) return invalid()
      const added=await store.first(query(`INSERT INTO assistant_reception_requests
        SELECT a.business_id,?,a.id,a.branch_id,?,'pending',1,${DB_NOW},${DB_NOW}+86400000,
          ${appointmentCredentialGeneration},${appointmentSecurityGeneration},?
        FROM appointments a WHERE ${guest.text} AND a.status NOT IN ('cancelled','no-show')
        AND NOT EXISTS(SELECT 1 FROM assistant_reception_requests h WHERE h.business_id=a.business_id
          AND h.appointment_id=a.id AND h.branch_id=a.branch_id AND ${active})
        AND (SELECT count(*) FROM (SELECT 1 FROM assistant_reception_requests previous
          WHERE previous.business_id=a.business_id AND previous.appointment_id=a.id AND previous.consent_at>${DB_NOW}-86400000 LIMIT 8))<8
        RETURNING revision`,crypto.randomUUID(),reason,principal,...guest.values))
      if(!added) throw conflict()
    }
  }
  return await store.first(query(`SELECT h.id AS requestId,${state} AS state ${source} WHERE ${guest.text} AND h.requester_digest IS ?
    ORDER BY (${active}) DESC,h.consent_at DESC,h.rowid DESC LIMIT 1`,...guest.values,principal)) ?? {state:null}
}

export async function branchHandoffs(store:Store,business:string,branch:string,session:Session,input?:Record<string,unknown>,before?:number) {
  const scope=and(live,operationalGuard(session,business,'appointment.confirm',{branch:query('?',branch)},true))
  const key=[business,branch] as const
  if(input) {
    requireFresh(session)
    const visit=id(input.visitId),revision=integer(input.revision,1,Number.MAX_SAFE_INTEGER)
    const request=input.requestId===undefined?null:id(input.requestId)
    const operation=input.operation
    if(operation!=='acknowledged' && operation!=='resolved') return invalid()
    const candidate=await store.first<{requestId:string}>(query(`SELECT h.id AS requestId ${source}
      WHERE h.business_id=? AND h.branch_id=? AND h.appointment_id=? AND h.revision=? AND h.state=?
      AND (h.id=? OR (? IS NULL AND NOT EXISTS(SELECT 1 FROM assistant_reception_requests other
        WHERE other.business_id=h.business_id AND other.appointment_id=h.appointment_id AND other.id<>h.id)))
      AND ${active} AND ${scope.text}`,...key,visit,revision,operation==='acknowledged'?'pending':'acknowledged',request,request,...scope.values))
    if(!candidate) throw conflict()
    const allowed=and(scope,query(`EXISTS(SELECT 1 ${source}
      WHERE h.business_id=? AND h.branch_id=? AND h.appointment_id=? AND h.id=? AND h.revision=? AND h.state=?
      AND ${active})`,...key,visit,candidate.requestId,revision,operation==='acknowledged'?'pending':'acknowledged'))
    if(!await guardedWrite(store,{type:'assistant.handoff.'+operation,actor:session.userId,business},allowed,gate=>[
      query(`UPDATE assistant_reception_requests SET state=?,revision=revision+1
        WHERE business_id=? AND branch_id=? AND id=? AND ${gate.text}`,operation,...key,candidate.requestId,...gate.values),
    ])) throw conflict()
  }
  return store.list(query(`SELECT h.id AS requestId,h.rowid AS cursor,h.appointment_id AS visitId,
    h.reason,h.revision,h.expires_at AS expiresAt,${state} AS state
    ${source} WHERE h.business_id=? AND h.branch_id=? AND h.rowid<? AND ${scope.text} ORDER BY h.rowid DESC LIMIT 32`,
  ...key,before??Number.MAX_SAFE_INTEGER,...scope.values))
}

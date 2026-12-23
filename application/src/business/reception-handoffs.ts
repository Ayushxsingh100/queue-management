import { and, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { guestScope } from './booking'
import { id, integer, invalid } from './operations-input'
import { operationalGuard } from './operational-permissions'

const live=query('NOT EXISTS(SELECT 1 FROM restore_quarantine)')
const conflict=()=>new Rejected(409,'handoff_changed')
const source=`FROM assistant_reception_handoffs h JOIN appointments a ON a.business_id=h.business_id
  AND a.id=h.appointment_id AND a.branch_id=h.branch_id`
const state=`CASE WHEN h.state IN ('pending','acknowledged') AND h.expires_at<=${DB_NOW} THEN 'expired' ELSE h.state END`

export async function guestHandoff(store:Store,visit:string,key:string|undefined,input?:Record<string,unknown>) {
  const guest=and(await guestScope(visit,key),live,query(`NOT EXISTS(SELECT 1 FROM scheduling_dependent_bookings d
    WHERE d.business_id=a.business_id AND d.appointment_id=a.id)`))
  if(input) {
    if(input.operation==='revoke') {
      const changed=await store.first(query(`UPDATE assistant_reception_handoffs AS h SET state='revoked',revision=revision+1
        WHERE h.state IN ('pending','acknowledged') AND EXISTS(SELECT 1 FROM appointments a
          WHERE a.business_id=h.business_id AND a.id=h.appointment_id AND ${guest.text}) RETURNING revision`,...guest.values))
      if(!changed) throw conflict()
    } else {
      const reason=input.reason
      if(input.consent!==true || (reason!=='booking' && reason!=='availability' && reason!=='collection' && reason!=='administrative')) return invalid()
      const added=await store.first(query(`INSERT INTO assistant_reception_handoffs
        SELECT a.business_id,a.id,a.branch_id,?,'pending',1,${DB_NOW},${DB_NOW}+86400000
        FROM appointments a WHERE ${guest.text} AND a.status NOT IN ('cancelled','no-show')
        ON CONFLICT DO NOTHING RETURNING revision`,reason,...guest.values))
      if(!added) throw conflict()
    }
  }
  return await store.first(query(`SELECT ${state} AS state ${source} WHERE ${guest.text}`,...guest.values)) ?? {state:null}
}

export async function branchHandoffs(store:Store,business:string,branch:string,session:Session,input?:Record<string,unknown>) {
  const scope=and(live,operationalGuard(session,business,'appointment.confirm',{branch:query('?',branch)},true))
  const key=[business,branch] as const
  if(input) {
    requireFresh(session)
    const visit=id(input.visitId),revision=integer(input.revision,1,Number.MAX_SAFE_INTEGER)
    const operation=input.operation
    if(operation!=='acknowledged' && operation!=='resolved') return invalid()
    const allowed=and(scope,query(`EXISTS(SELECT 1 ${source}
      WHERE h.business_id=? AND h.branch_id=? AND h.appointment_id=? AND h.revision=? AND h.state=?
      AND h.expires_at>${DB_NOW} AND a.status NOT IN ('cancelled','no-show'))`,...key,visit,revision,
      operation==='acknowledged'?'pending':'acknowledged'))
    if(!await guardedWrite(store,{type:'assistant.handoff.'+operation,actor:session.userId,business},allowed,gate=>[
      query(`UPDATE assistant_reception_handoffs SET state=?,revision=revision+1
        WHERE business_id=? AND branch_id=? AND appointment_id=? AND ${gate.text}`,operation,...key,visit,...gate.values),
    ])) throw conflict()
  }
  return store.list(query(`SELECT h.appointment_id AS visitId,h.reason,h.revision,h.expires_at AS expiresAt,${state} AS state
    ${source} WHERE h.business_id=? AND h.branch_id=? AND ${scope.text} ORDER BY h.expires_at DESC LIMIT 32`,...key,...scope.values))
}

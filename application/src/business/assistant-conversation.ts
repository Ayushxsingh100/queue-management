import { and, DB_NOW, guardedWrite, requireFresh, sessionGuard, type Session } from '../identity/authority'
import { digest, randomSecret, Rejected, validSecret } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { businessDate, interpretConversation, matchBookingNames, normaliseMessage, parseBookingRequest } from '../domain/booking-assistant'
import { catalog, createBooking, exactSlot, guestScope } from './booking'
import { activeCustomerGrant, familyCustomerBookingScope } from './customer-family-authority'
import { id, integer, invalid, items, nullableId, object, text } from './operations-input'
import { operationalGuard } from './operational-permissions'

const conflict=()=>new Rejected(409,'conversation_changed')
const absent=()=>new Rejected(404,'conversation_unavailable')
const live=`NOT EXISTS(SELECT 1 FROM restore_quarantine) AND EXISTS(SELECT 1 FROM operation_branches b
  JOIN businesses t ON t.id=b.business_id AND t.status='active' JOIN business_profiles p ON p.business_id=t.id AND p.published=1
  WHERE b.business_id=d.business_id AND b.id=d.branch_id AND b.active=1)`
const deadline=`min(d.absolute_expires_at,${DB_NOW}+1800000)`
const reviewIntent=`json_extract(d.structured,'$.intent')='booking'`
type Draft={id:string;branchId:string;locale:string;state:string;revision:number;turns:number;expiresAt:number;structured:string;zone:string;now:number}
const projection=`d.id,d.branch_id AS branchId,d.locale,d.state,d.revision,d.turns,d.expires_at AS expiresAt,d.structured,
  (SELECT b.time_zone FROM operation_branches b WHERE b.business_id=d.business_id AND b.id=d.branch_id) AS zone,${DB_NOW} AS now`
const project=({structured,now,...row}:Draft)=>({...row,selection:JSON.parse(structured) as Record<string,unknown>,referenceTime:now})

function bookingFields(input:Record<string,unknown>,branchId:string) {
  const fields=object(input.booking)
  if(!validSecret(fields.guestKey)) return invalid()
  const dependentGrantId=nullableId(fields.dependentGrantId)
  return {branchId,serviceId:id(fields.serviceId),staffId:id(fields.staffId),start:integer(fields.start,1,8_640_000_000_000_000),
    guestKey:fields.guestKey,dependentGrantId,customerName:dependentGrantId?'':text(fields.customerName,120,true),
    contact:dependentGrantId?'':text(fields.contact,200),notes:text(fields.notes,1000),answers:items(fields.answers??[],10,value=>text(value,350))}
}

async function rebookingScope(input:Record<string,unknown>,business:string,fields:ReturnType<typeof bookingFields>) {
  if(input.historyVisit===undefined) return {gate:query('1'),visit:null}
  const visit=id(input.historyVisit)
  const authority=fields.dependentGrantId
    ? query(`EXISTS(SELECT 1 FROM customer_family_bookings f WHERE f.business_id=a.business_id
      AND f.appointment_id=a.id AND f.grant_id=?)`,fields.dependentGrantId)
    : await guestScope(visit,typeof input.historyProof==='string'?input.historyProof:undefined)
  const gate=and(query(`a.id=? AND a.business_id=? AND a.branch_id=? AND a.service_id=? AND a.status='completed'`,
    visit,business,fields.branchId,fields.serviceId),authority)
  return {gate:query(`EXISTS(SELECT 1 FROM appointments a WHERE ${gate.text})`,...gate.values),visit}
}

export async function assistantConversation(store:Store,business:string,key:string|undefined,session:Session|undefined,
  input:Record<string,unknown>,conversation?:string):Promise<Record<string,unknown>> {
  if(!validSecret(key)) throw absent()
  const proof=await digest(key)
  const account=session?sessionGuard(session):query('1')
  const identity=and(query('d.business_id=? AND d.proof_digest=? AND d.actor_id IS ? AND d.session_id IS ?',
    business,proof,session?.userId??null,session?.id??null),account,query(live))
  const current=and(identity,query(`d.id=? AND d.expires_at>${DB_NOW} AND d.state<>'cancelled'`,conversation??null))
  if(!conversation) {
    const branch=id(input.branchId),locale=input.locale
    if(locale!=='en' && locale!=='hi' && locale!=='hinglish') return invalid()
    const draft=crypto.randomUUID()
    const result=await store.first(query(`INSERT INTO assistant_conversation_drafts
      SELECT d.business_id,d.branch_id,?,?,?,?,?,'identify','{}',1,0,${DB_NOW}+1800000,${DB_NOW}+7200000
      FROM (SELECT ? AS business_id,? AS branch_id) d WHERE ${live} AND ${account.text}
      AND (SELECT count(*) FROM (SELECT 1 FROM assistant_conversation_drafts x WHERE x.business_id=d.business_id
        AND x.branch_id=d.branch_id AND x.proof_digest=? AND x.expires_at>${DB_NOW} AND x.state NOT IN ('cancelled','committed') LIMIT 4))<4
      RETURNING id`,draft,proof,session?.userId??null,session?.id??null,locale,business,branch,...account.values,proof))
    if(!result) throw conflict()
    return assistantConversation(store,business,key,session,{},draft)
  }
  const row=await store.first<Draft>(query(`SELECT ${projection} FROM assistant_conversation_drafts d WHERE ${current.text}`,...current.values))
  if(!row) throw absent()
  const selectionState=project(row).selection
  const currentGrant=typeof selectionState.grantId==='string' ? selectionState.grantId : undefined
  const grantScope=currentGrant
    ? session ? familyCustomerBookingScope(business,row.branchId,currentGrant,session) : query('0')
    : query('1')
  if(currentGrant && input.operation!=='cancel' && !await store.first(query(`SELECT 1 WHERE ${grantScope.text}`,...grantScope.values))) throw absent()
  if(input.operation===undefined) {
    const handoff=await store.first(query(`SELECT h.id,h.revision,CASE WHEN h.state IN ('pending','acknowledged')
      AND h.expires_at<=${DB_NOW} THEN 'expired' ELSE h.state END AS state
      FROM assistant_conversation_handoffs h WHERE h.business_id=? AND h.conversation_id=?
      ORDER BY h.consent_at DESC,h.rowid DESC LIMIT 1`,business,conversation))
    const projected=project(row)
    if(row.state==='review'||row.state==='committed') {
      const {intent,serviceId,staffId,start,reviewExpires,appointmentId}=projected.selection
      return {...projected,selection:{intent,serviceId,staffId,start,reviewExpires,appointmentId},handoff:handoff??null}
    }
    return {...projected,handoff:handoff??null}
  }
  const revision=integer(input.revision,1,Number.MAX_SAFE_INTEGER)
  if(input.operation==='cancel') {
    const closed=await store.first(query(`UPDATE assistant_conversation_drafts AS d
      SET state='cancelled',structured='{}',revision=revision+1
      WHERE ${current.text} AND d.revision=? AND d.state NOT IN ('confirmed','committed') RETURNING revision`,...current.values,revision))
    if(!closed) throw conflict()
    return {id:conversation,state:'cancelled',revision:revision+1}
  }
  const guarded=and(current,grantScope,query(`d.revision=? AND d.turns<24 AND d.state NOT IN ('confirmed','committed')`,revision))
  if(input.operation==='review-booking') {
    if(!['select','clarify','review'].includes(row.state) || selectionState.intent!=='booking') throw conflict()
    const fields=bookingFields(input,row.branchId)
    if((selectionState.date && selectionState.date!==businessDate(fields.start,row.zone)) ||
      (selectionState.serviceId && selectionState.serviceId!==fields.serviceId) ||
      (selectionState.staffId && selectionState.staffId!==fields.staffId)) throw conflict()
    const grant=fields.dependentGrantId
    if((grant && !session) || (row.state==='review' && (grant??undefined)!==currentGrant)) throw conflict()
    const history=await rebookingScope(input,business,fields)
    const allowed=and(query(`EXISTS(SELECT 1 FROM assistant_conversation_drafts d WHERE ${guarded.text} AND ${reviewIntent})`,...guarded.values),
      grant && session ? familyCustomerBookingScope(business,row.branchId,grant,session) : query('1'),
      history.gate,
      query(`EXISTS(SELECT 1 FROM business_profiles WHERE business_id=? AND published=1
        AND coalesce(json_extract(profile_json,'$.operatingStatus'),'open')='open')`,business))
    const {gate}=await exactSlot(store,business,row.branchId,fields.serviceId,fields.staffId,fields.start,allowed)
    const proof=randomSecret()
    const {serviceId,staffId,start}=fields
    const selection=JSON.stringify({intent:'booking',serviceId,staffId,start,grantId:grant??undefined,
      date:selectionState.date,proof:await digest(proof),fingerprint:await digest(JSON.stringify(fields)),
      historyVisit:history.visit??undefined,
      reviewExpires:row.now+300000})
    const written=await store.first(query(`UPDATE assistant_conversation_drafts AS d SET structured=json_set(?,'$.scheduleRevision',
      coalesce((SELECT version FROM business_schedule_revision WHERE business_id=d.business_id),0)),
      state='review',turns=turns+1,revision=revision+1,expires_at=${deadline}
      WHERE ${guarded.text} AND ${reviewIntent} AND ${gate.text} RETURNING id`,selection,...guarded.values,...gate.values))
    if(!written) throw conflict()
    return {...await assistantConversation(store,business,key,session,{},conversation),confirmation:proof}
  }
  if(input.operation==='confirm-booking') {
    if((row.state!=='review' && row.state!=='committed') || !validSecret(input.confirmation)) throw conflict()
    const fields=bookingFields(input,row.branchId),grant=fields.dependentGrantId
    if(grant && !session) throw conflict()
    const history=await rebookingScope(input,business,fields)
    const proof=await digest(input.confirmation),fingerprint=await digest(JSON.stringify(fields))
    const bound=and(current,grantScope,history.gate,query(`(${reviewIntent} OR d.state='committed') AND d.state IN ('review','committed') AND d.revision IN (?,?)
      AND json_extract(d.structured,'$.proof')=? AND json_extract(d.structured,'$.fingerprint')=?
      AND json_extract(d.structured,'$.historyVisit') IS ?
      AND json_extract(d.structured,'$.reviewExpires')>${DB_NOW}`,revision,revision+1,proof,fingerprint,history.visit))
    if(!await store.first(query(`SELECT 1 FROM assistant_conversation_drafts d WHERE ${bound.text}`,...bound.values))) throw conflict()
    const fresh=and(bound,query(`d.state='review' AND d.revision=? AND json_extract(d.structured,'$.scheduleRevision')=
      coalesce((SELECT version FROM business_schedule_revision WHERE business_id=d.business_id),0)`,revision))
    return createBooking(store,business,fields,conversation,grant?session:undefined,undefined,
      query(`EXISTS(SELECT 1 FROM assistant_conversation_drafts d WHERE ${fresh.text})`,...fresh.values),Boolean(grant),
      appointment=>query(`UPDATE assistant_conversation_drafts AS d SET state='committed',revision=revision+1,
        structured=json_set(structured,'$.appointmentId',?) WHERE ${bound.text} AND d.state='review' AND d.revision=?`,
      appointment,...bound.values,revision))
  }
  if(input.operation==='handoff') {
    if(input.consent!==true) return invalid()
    const handoffId=crypto.randomUUID()
    const [result]=await store.batch([query(`INSERT INTO assistant_conversation_handoffs
      SELECT d.business_id,d.branch_id,?,d.id,'pending',1,${DB_NOW},min(d.expires_at,${DB_NOW}+1800000)
      FROM assistant_conversation_drafts d WHERE ${guarded.text}
      AND NOT EXISTS(SELECT 1 FROM assistant_conversation_handoffs h WHERE h.business_id=d.business_id
        AND h.conversation_id=d.id AND h.state IN ('pending','acknowledged') AND h.expires_at>${DB_NOW})
      AND (SELECT count(*) FROM assistant_conversation_handoffs h WHERE h.business_id=d.business_id AND h.conversation_id=d.id)<8
      `,handoffId,...guarded.values),
    query(`INSERT INTO assistant_conversation_handoff_summaries
      SELECT h.business_id,h.id,json_extract(d.structured,'$.intent'),json_extract(d.structured,'$.date'),
        json_extract(d.structured,'$.grantId')
      FROM assistant_conversation_handoffs h JOIN assistant_conversation_drafts d
        ON d.business_id=h.business_id AND d.id=h.conversation_id
      WHERE h.business_id=? AND h.id=? AND changes()=1`,business,handoffId)])
    if(result?.meta.changes!==1) throw conflict()
    return assistantConversation(store,business,key,session,{},conversation)
  }
  if(input.operation==='withdraw-handoff') {
    const request=id(input.requestId)
    const changed=await store.first(query(`UPDATE assistant_conversation_handoffs AS h SET state='revoked',revision=revision+1
      WHERE h.id=? AND h.expires_at>${DB_NOW} AND h.state IN ('pending','acknowledged') AND EXISTS(
        SELECT 1 FROM assistant_conversation_drafts d WHERE ${guarded.text} AND d.id=h.conversation_id AND d.business_id=h.business_id)
      RETURNING id`,request,...guarded.values))
    if(!changed) throw conflict()
    return assistantConversation(store,business,key,session,{},conversation)
  }
  let state:string
  let selection:Record<string,unknown>
  if(input.operation==='message') {
    const message=text(input.message,500,true)
    const parsed=interpretConversation(message,row.zone,row.now)
    const catalogResult=await catalog(store,business,row.branchId)
    const name=normaliseMessage(message)
    const choices=matchBookingNames(name,catalogResult.services,'service').slice(0,8).map(item=>({id:item.id,name:item.name}))
    const providers=matchBookingNames(name,catalogResult.staff,'staff').slice(0,8).map(item=>({id:item.id,name:item.name}))
    selection={...parsed,choices,providers}
    const needsSlot=['booking','availability','waitlist'].includes(parsed.intent??'')
    state=(!parsed.intent || (needsSlot && (parsed.dateIssue || parsed.timeIssue || choices.length>1 || providers.length>1)))?'clarify':'select'
  } else if(input.operation==='selection') {
    if(!['booking','availability','waitlist'].includes(String(selectionState.intent)) ||
      !['select','clarify','review'].includes(row.state)) return invalid()
    const service=id(input.serviceId),staff=nullableId(input.staffId),date=text(input.date,10,selectionState.intent!=='waitlist')
    const parsed=date ? parseBookingRequest('availability '+date,row.zone,row.now) : undefined
    const branchCatalog=await catalog(store,business,row.branchId)
    if((date && !parsed?.date) || !branchCatalog.services.some(item=>item.id===service) ||
      (staff && !branchCatalog.staff.some(item=>item.id===staff && item.serviceIds.includes(service)))) return invalid()
    selection={intent:selectionState.intent,serviceId:service,staffId:staff??undefined,date:parsed?.date}
    state='select'
  } else return invalid()
  const updated=await store.first(query(`UPDATE assistant_conversation_drafts AS d
    SET state=?,structured=?,turns=turns+1,revision=revision+1,expires_at=${deadline}
    WHERE ${guarded.text} RETURNING id`,state,JSON.stringify(selection),...guarded.values))
  if(!updated) throw conflict()
  return assistantConversation(store,business,key,session,{},conversation)
}

export async function conversationHandoffInbox(store:Store,business:string,branch:string,session:Session,
  input?:Record<string,unknown>,before=Number.MAX_SAFE_INTEGER) {
  const scope=and(operationalGuard(session,business,'appointment.confirm',{branch:query('?',branch)},true),query(live),
    query('h.business_id=? AND h.branch_id=?',business,branch))
  const source=`FROM assistant_conversation_handoffs h JOIN assistant_conversation_drafts d
    ON d.business_id=h.business_id AND d.id=h.conversation_id AND d.branch_id=h.branch_id
    LEFT JOIN assistant_conversation_handoff_summaries summary ON summary.business_id=h.business_id AND summary.handoff_id=h.id`
  const current=`d.expires_at>${DB_NOW} AND h.expires_at>${DB_NOW} AND d.state<>'cancelled'
    AND (summary.grant_id IS NULL OR EXISTS(SELECT 1 FROM customer_family_grants g
      JOIN crm_customers c ON c.business_id=g.business_id AND c.id=g.beneficiary_id
      WHERE g.business_id=h.business_id AND g.id=summary.grant_id AND g.branch_id=h.branch_id AND g.actor_id=d.actor_id
      AND ${activeCustomerGrant}))
    AND (d.actor_id IS NULL OR EXISTS(SELECT 1 FROM users u JOIN sessions s ON s.user_id=u.id
      WHERE u.id=d.actor_id AND u.status='active' AND s.public_id=d.session_id AND s.revoked_at IS NULL
      AND s.idle_until>${DB_NOW} AND s.expires_at>${DB_NOW}))`
  if(input) {
    requireFresh(session)
    const request=id(input.id),revision=integer(input.revision,1,Number.MAX_SAFE_INTEGER)
    const state=input.state
    if(state!=='acknowledged'&&state!=='resolved') return invalid()
    const condition=query(`EXISTS(SELECT 1 ${source} WHERE h.id=? AND h.revision=? AND h.state=? AND ${current}
      AND ${scope.text})`,request,revision,state==='acknowledged'?'pending':'acknowledged',...scope.values)
    if(!await guardedWrite(store,{type:'assistant.conversation-handoff.'+state,actor:session.userId,business},
      condition,gate=>[query(`UPDATE assistant_conversation_handoffs SET state=?,revision=revision+1
        WHERE business_id=? AND branch_id=? AND id=? AND ${gate.text}`,state,business,branch,request,...gate.values)])) throw conflict()
  }
  return store.list(query(`SELECT h.id,h.revision,h.rowid AS cursor,CASE WHEN h.state IN ('pending','acknowledged')
    AND NOT (${current}) THEN 'expired' ELSE h.state END AS state,h.expires_at AS expiresAt,
    CASE WHEN h.state IN ('pending','acknowledged') AND ${current} THEN summary.intent END AS intent,
    CASE WHEN h.state IN ('pending','acknowledged') AND ${current} THEN summary.requested_date END AS requestedDate ${source}
    WHERE ${scope.text} AND h.rowid<? ORDER BY h.rowid DESC LIMIT 32`,...scope.values,before))
}

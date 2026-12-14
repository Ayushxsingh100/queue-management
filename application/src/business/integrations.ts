import { abuseBudget, afterEvent, and, audit, DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { digest, randomSecret, Rejected, validSecret } from '../identity/protocol'
import { dispatchMock, isMockDestination, signWebhook } from '../domain/webhooks'
import { query, type Store } from '../persistence/d1/store'
import { choice, reason, resource } from './finance-authority'
import { workspaceGuard } from './profile'

const denied=()=>new Rejected(404,'integration_unavailable')
const entitled=(business:string)=>query(`EXISTS(SELECT 1 FROM platform_entitlements WHERE business_id=?
  AND effective=1 AND integration_feature=1)
  AND NOT EXISTS(SELECT 1 FROM platform_integration_policies p WHERE p.business_id=? AND p.integrations_enabled=0)`,business,business)

export async function integrationView(store:Store,session:Session,business:string) {
  const scope=workspaceGuard(session,business,'member')
  const guard=and(scope,query("EXISTS(SELECT 1 FROM memberships WHERE business_id=? AND user_id=? AND role_id='owner')",business,session.userId))
  if (!await store.first(query('SELECT 1 WHERE '+guard.text,...guard.values))) throw denied()
  const [credentials,endpoint,events,allowed]=await Promise.all([
    store.list(query('SELECT id,capability,expires_at,revoked_at FROM integration_credentials WHERE business_id=? AND '+guard.text+
      ' ORDER BY expires_at DESC LIMIT 30',business,...guard.values)),
    store.first(query('SELECT mode,generation FROM local_webhook_endpoints WHERE business_id=? AND '+guard.text,business,...guard.values)),
    store.list(query(`SELECT id,status,attempts,created_at FROM integration_event_outbox WHERE business_id=? AND ${guard.text}
      ORDER BY created_at DESC LIMIT 25`,business,...guard.values)),
    store.first(query('SELECT 1 WHERE '+and(guard,entitled(business)).text,...guard.values,...entitled(business).values)),
  ])
  return {credentials,endpoint,events,entitled:Boolean(allowed),externalDelivery:false}
}

export async function changeIntegration(store:Store,session:Session,business:string,data:Record<string,unknown>) {
  requireFresh(session)
  const action=choice(data.action,['issue','revoke','webhook','dispatch'])
  reason(data.reason)
  const owner=workspaceGuard(session,business,'owner')
  const access=and(owner,entitled(business))
  if (action==='dispatch') {
    if (!validSecret(data.secret)) throw new Rejected(400,'integration_key_required')
    return dispatchPending(store,session,business,data.secret)
  }
  if (action==='issue') {
    const limit=query(`4>(SELECT count(*) FROM integration_credentials WHERE business_id=? AND revoked_at IS NULL AND expires_at>${DB_NOW})`,business)
    const id=crypto.randomUUID(), secret=randomSecret(), hash=await digest(secret)
    if (!await guardedWrite(store,{type:'integration.issue',actor:session.userId,business},and(access,limit),gate=>[
      query(`INSERT INTO integration_credentials SELECT ?,?,?,'appointments.read',${DB_NOW}+86400000,NULL WHERE ${gate.text}`,
        business,id,hash,...gate.values),
    ])) throw denied()
    return {id,credential:'qi.'+id+'.'+secret}
  }
  if (action==='revoke') {
    const id=resource(data.credential)
    const exists=query('EXISTS(SELECT 1 FROM integration_credentials WHERE business_id=? AND id=? AND revoked_at IS NULL)',business,id)
    if (!await guardedWrite(store,{type:'integration.revoke',actor:session.userId,business},and(owner,exists),gate=>[
      query(`UPDATE integration_credentials SET revoked_at=${DB_NOW} WHERE business_id=? AND id=? AND ${gate.text}`,business,id,...gate.values),
    ])) throw denied()
    return {id}
  }
  const mode=choice(data.mode,['mock-accept','mock-retry','disabled'])
  if (!await guardedWrite(store,{type:'integration.endpoint.'+mode,actor:session.userId,business},mode==='disabled'?owner:access,gate=>[
    query(`INSERT INTO local_webhook_endpoints SELECT ?,?,1 WHERE ${gate.text}
      ON CONFLICT(business_id) DO UPDATE SET mode=excluded.mode,generation=local_webhook_endpoints.generation+1`,
    business,mode,...gate.values),
  ])) throw denied()
  return {mode}
}

export async function integrationAppointments(store:Store,authorization:string|undefined) {
  const match=/^Bearer qi\.([a-z0-9-]{36})\.([A-Za-z0-9_-]{43})$/.exec(authorization??'')
  if (!match || !validSecret(match[2])) throw denied()
  const id=match[1]!
  const key=await digest(match[2]!)
  const where=query(`EXISTS(SELECT 1 FROM integration_credentials k JOIN businesses b ON b.id=k.business_id
    JOIN platform_entitlements e ON e.business_id=k.business_id
    LEFT JOIN platform_integration_policies pol ON pol.business_id=k.business_id
    WHERE k.business_id=a.business_id AND k.id=? AND k.digest=? AND k.capability='appointments.read'
      AND k.revoked_at IS NULL AND k.expires_at>${DB_NOW} AND b.status='active' AND e.effective=1 AND e.integration_feature=1
      AND coalesce(pol.integrations_enabled,1)=1)`,id,key)
  const credential=await store.first<{business_id:string}>(query(`SELECT a.business_id FROM integration_credentials a
    WHERE a.id=? AND ${where.text}`,id,...where.values))
  if (!credential) throw denied()
  await abuseBudget(store,'integration-read',id,30)
  return store.list(query(`SELECT a.id,a.branch_id AS branchId,a.service_id AS serviceId,a.starts_at AS start,a.ends_at AS end,a.status
    FROM appointments a WHERE a.business_id=? AND ${where.text} ORDER BY a.starts_at DESC LIMIT 30`,credential.business_id,...where.values))
}

interface Claimed {id:string;body:string;generation:number;attempts:number;mode:string}
async function dispatchPending(store:Store,session:Session,business:string,secret:string) {
  const lease=crypto.randomUUID()
  const scope=and(workspaceGuard(session,business,'owner'),entitled(business),
    query("EXISTS(SELECT 1 FROM local_webhook_endpoints WHERE business_id=? AND mode<>'disabled')",business))
  const gate=afterEvent(lease)
  const claim=await store.batch([
    audit(lease,'integration.dispatch',session.userId,business,null,scope),
    query(`UPDATE integration_event_outbox SET status='expired',lease=NULL,lease_until=NULL
      WHERE business_id=? AND id IN(SELECT id FROM integration_event_outbox WHERE business_id=? AND status='pending'
        AND (expires_at<=${DB_NOW} OR generation<>(SELECT generation FROM local_webhook_endpoints WHERE business_id=?))
        ORDER BY due_at LIMIT 10) AND ${gate.text}`,business,business,business,...gate.values),
    query(`UPDATE integration_event_outbox SET lease=?,lease_until=${DB_NOW}+30000
      WHERE business_id=? AND id IN(SELECT id FROM integration_event_outbox WHERE business_id=? AND status='pending'
        AND due_at<=${DB_NOW} AND expires_at>${DB_NOW} AND (lease_until IS NULL OR lease_until<=${DB_NOW})
        AND generation=(SELECT generation FROM local_webhook_endpoints WHERE business_id=?)
        ORDER BY due_at,id LIMIT 10) AND ${gate.text}
      RETURNING id,body,generation,attempts,(SELECT mode FROM local_webhook_endpoints WHERE business_id=?) AS mode`,
    lease,business,business,business,...gate.values,business),
  ])
  if (claim[0]?.meta.changes!==1) throw denied()
  const events=(claim[2]?.results ?? []) as Claimed[]
  let recorded=0
  for (const event of events) {
    if (!isMockDestination(event.mode)) continue
    const timestamp=Math.floor(Date.now()/1000)
    const signature=await signWebhook(event.body,event.id,timestamp,secret)
    const outcome=await dispatchMock(event.mode,{id:event.id,body:event.body,timestamp,signature},secret)
    const attempt=event.attempts+1
    const next=outcome==='accepted'?'delivered':outcome==='permanent-failure'||attempt>=3?'failed':'pending'
    const canRecord=and(scope,query(`EXISTS(SELECT 1 FROM integration_event_outbox e JOIN local_webhook_endpoints w USING(business_id)
      WHERE e.business_id=? AND e.id=? AND e.generation=? AND w.generation=e.generation AND e.lease=? AND e.lease_until>${DB_NOW}
        AND e.expires_at>${DB_NOW} AND e.status='pending' AND e.attempts=?)`,business,event.id,event.generation,lease,event.attempts))
    const proof=await store.batch([
      query(`INSERT INTO integration_delivery_log SELECT ?,?,?,${DB_NOW},? WHERE ${canRecord.text}`,
      business,event.id,attempt,outcome,...canRecord.values),
      query(`UPDATE integration_event_outbox SET attempts=?,status=?,due_at=${DB_NOW}+?,lease=NULL,lease_until=NULL
        WHERE business_id=? AND id=? AND lease=? AND EXISTS(SELECT 1 FROM integration_delivery_log WHERE business_id=? AND event_id=? AND attempt=?)`,
      attempt,next,60000*2**(attempt-1),business,event.id,lease,business,event.id,attempt),
    ])
    recorded+=proof[0]?.meta.changes??0
  }
  return {claimed:events.length,recorded,externalDelivery:false}
}

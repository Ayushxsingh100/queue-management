import { and, DB_NOW, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { choice, gateStatement, integer, moneyLimit, reason, resource, submitFinance } from './finance-authority'
import { periodEnd } from './billing'
import { platformRead, platformWrite } from './platform-authority'
import { workspaceGuard } from './profile'
import { text } from './operations-input'

const actions=['approve-business','pause-public','resume-public','suspend-business','reactivate-business','pilot','announce','open-support',
  'close-support','draft-plan','publish-plan','retire-plan','approve-request','reject-request','suspend-access','maintenance'] as const
const day=86_400_000

export async function platformDashboard(store:Store,session:Session) {
  const guard=await platformRead(store,session)
  const filter=' AND '+guard.text
  const today=Date.now()-day
  const [businesses,counts,bookings,walkIns,plans,requests,audit,policy,notices,support]=await Promise.all([
    store.list(query(`SELECT b.id,b.slug,b.status,coalesce(p.published,0) AS published,coalesce(r.approved,0) AS approved,
      e.plan_id AS plan,e.effective_state AS subscription FROM businesses b
      LEFT JOIN business_profiles p ON p.business_id=b.id LEFT JOIN platform_business_review r ON r.business_id=b.id
      LEFT JOIN platform_entitlements e ON e.business_id=b.id WHERE 1=1 ${filter} ORDER BY b.slug LIMIT 100`,...guard.values)),
    store.first(query(`SELECT count(*) AS businesses,sum(status='active') AS active FROM businesses WHERE 1=1 ${filter}`,...guard.values)),
    store.first(query('SELECT count(*) AS n FROM appointments WHERE created_at>=?'+filter,today,...guard.values)),
    store.first(query("SELECT count(*) AS n FROM queue_entries WHERE source='walk-in' AND joined_at>=?"+filter,today,...guard.values)),
    store.list(query('SELECT * FROM commercial_catalog WHERE 1=1'+filter+' ORDER BY plan_id,version DESC LIMIT 50',...guard.values)),
    store.list(query("SELECT id,business_id,plan_id,plan_version,state FROM commercial_requests WHERE 1=1"+filter+" LIMIT 50",...guard.values)),
    store.list(query('SELECT id,action,reason,business_id,at FROM platform_audit WHERE 1=1'+filter+' ORDER BY at DESC LIMIT 50',...guard.values)),
    store.first(query('SELECT open,max_active FROM platform_pilot_policy WHERE singleton=1'+filter,...guard.values)),
    store.list(query('SELECT n.id,n.message,a.at FROM platform_announcements n JOIN platform_audit a USING(id) WHERE 1=1'+filter+
      ' ORDER BY a.at DESC LIMIT 20',...guard.values)),
    store.list(query('SELECT id,business_id,category,status FROM platform_support WHERE 1=1'+filter+' LIMIT 40',...guard.values)),
  ])
  return {businesses,counts,bookings,walkIns,plans,requests,audit,policy,notices,support,
    health:{database:'reachable',hostedMetrics:'unavailable',externalIntegrations:'disabled'}}
}

export async function changePlatform(store:Store,session:Session,data:Record<string,unknown>) {
  await platformRead(store,session)
  const action=choice(data.action,actions)
  const why=reason(data.reason)
  const always=query('1')
  if (action==='pilot') {
    const open=integer(data.open,0,1),maximum=integer(data.maximum,0,5)
    return platformWrite(store,session,null,action,why,always,(audit,gate)=>[
      query(`INSERT INTO platform_pilot_policy SELECT 1,?,?,? WHERE ${gate.text}
        ON CONFLICT(singleton) DO UPDATE SET open=excluded.open,max_active=excluded.max_active,audit_id=excluded.audit_id`,
      open,maximum,audit,...gate.values),
    ])
  }
  if (action==='announce') {
    const message=text(data.message,400,true)
    return platformWrite(store,session,null,action,why,always,(audit,gate)=>[
      gateStatement('INSERT INTO platform_announcements SELECT ?,?',[audit,message],gate),
    ])
  }
  if (action==='maintenance') {
    const task=choice(data.task,['expired-challenges','expired-sessions'])
    const due=task==='expired-challenges'?`SELECT id FROM webauthn_challenges WHERE expires_at<=${DB_NOW} ORDER BY expires_at LIMIT 30`:
      `SELECT token_digest FROM sessions WHERE expires_at<=${DB_NOW} ORDER BY expires_at LIMIT 30`
    const table=task==='expired-challenges'?'webauthn_challenges':'sessions'
    const key=task==='expired-challenges'?'id':'token_digest'
    return platformWrite(store,session,null,'maintenance.'+task,why,query('1'),(_audit,gate)=>[
      query(`DELETE FROM ${table} WHERE ${key} IN(${due}) AND ${gate.text}`,...gate.values),
    ])
  }
  if (action==='draft-plan'||action==='publish-plan'||action==='retire-plan') return changePlan(store,session,action,why,data)
  const target=resource(data.business)
  const tenant=query('EXISTS(SELECT 1 FROM businesses WHERE id=?)',target)
  if (action==='approve-request'||action==='reject-request'||action==='suspend-access') {
    return changeCommercialAccess(store,session,target,action,why,data)
  }
  if (action==='open-support') {
    const category=choice(data.category,['onboarding','operations','integration'])
    return platformWrite(store,session,target,action,why,tenant,(audit,gate)=>[
      gateStatement("INSERT INTO platform_support SELECT ?,?,?,'open'",[audit,target,category],gate),
    ])
  }
  if (action==='close-support') {
    const ticket=resource(data.ticket)
    const guard=query("EXISTS(SELECT 1 FROM platform_support WHERE id=? AND business_id=? AND status='open')",ticket,target)
    return platformWrite(store,session,target,action,why,guard,(_audit,gate)=>[
      query("UPDATE platform_support SET status='closed' WHERE id=? AND business_id=? AND "+gate.text,ticket,target,...gate.values),
    ])
  }
  if (action==='approve-business') return platformWrite(store,session,target,action,why,tenant,(audit,gate)=>[
    gateStatement('INSERT INTO platform_business_review SELECT ?,1,?',[target,audit],gate),
  ])
  const safeToSuspend=query(`NOT EXISTS(SELECT 1 FROM queue_entries WHERE business_id=? AND status IN ('waiting','called','serving'))
    AND NOT EXISTS(SELECT 1 FROM appointments WHERE business_id=? AND status IN ('checked-in','waiting','serving'))`,target,target)
  const approval=query('EXISTS(SELECT 1 FROM platform_business_review WHERE business_id=? AND approved=1)',target)
  const canReactivate=and(approval,query(`EXISTS(SELECT 1 FROM businesses WHERE id=? AND status='suspended')
    AND NOT EXISTS(SELECT 1 FROM platform_pilot_policy p WHERE p.singleton=1 AND
      (p.open=0 OR (SELECT count(*) FROM businesses WHERE status='active')>=p.max_active))`,target))
  const guard=and(tenant,action==='suspend-business'?safeToSuspend:action==='reactivate-business'?canReactivate:always)
  if (action==='resume-public') return platformWrite(store,session,target,action,why,approval,(_audit,gate)=>[
    query('DELETE FROM platform_public_holds WHERE business_id=? AND '+gate.text,target,...gate.values),
  ])
  return platformWrite(store,session,target,action,why,guard,(audit,gate)=>[
    action==='reactivate-business'?query("UPDATE businesses SET status='active' WHERE id=? AND "+gate.text,target,...gate.values):
      query('UPDATE business_profiles SET published=0,version=version+1,updated_at='+DB_NOW+
        ' WHERE business_id=? AND '+gate.text,target,...gate.values),
    ...(action==='suspend-business'?[query("UPDATE businesses SET status='suspended' WHERE id=? AND "+gate.text,target,...gate.values)]:[]),
    ...(action==='pause-public'||action==='suspend-business'?[query(
      `INSERT INTO platform_public_holds SELECT ?,? WHERE ${gate.text}
       ON CONFLICT(business_id) DO UPDATE SET audit_id=excluded.audit_id`,target,audit,...gate.values)]:[]),
  ])
}

async function changePlan(store:Store,session:Session,action:'draft-plan'|'publish-plan'|'retire-plan',why:string,data:Record<string,unknown>) {
  const plan=resource(data.plan)
  if (action==='draft-plan') {
    const name=text(data.name,65,true), description=text(data.description,240,true)
    if (!/^Draft /i.test(name)) throw new Rejected(400,'synthetic_plan_name_required')
    const payload=[name,description,choice(data.interval,['monthly','annual']),integer(data.price,0,moneyLimit),integer(data.trialDays,0,90),
      ...['staff','branch','service','booking'].map(key=>integer(data[key],0,1000)),
      ...['queue','analytics','integration'].map(key=>integer(data[key],0,1))]
    return platformWrite(store,session,null,action,why,query('1'),(audit,gate)=>[
      gateStatement('INSERT INTO commercial_plans SELECT ?, (SELECT coalesce(max(version),0)+1 FROM commercial_plans WHERE plan_id=?), '+
        [...payload,audit].map(()=>'?').join(','),[plan,plan,...payload,audit],gate),
    ])
  }
  const version=integer(data.version,1,1_000_000)
  const next=action==='publish-plan'?'published':'retired'
  return platformWrite(store,session,null,action,why,
    query('EXISTS(SELECT 1 FROM commercial_catalog WHERE plan_id=? AND version=? AND state=?)',plan,version,
      next==='published'?'draft':'published'),(audit,gate)=>[
      gateStatement('INSERT INTO commercial_plan_events SELECT ?,?,?,?',[plan,version,next,audit],gate),
    ])
}

async function changeCommercialAccess(store:Store,session:Session,business:string,
  action:'approve-request'|'reject-request'|'suspend-access',why:string,data:Record<string,unknown>) {
  if (action==='suspend-access') {
    const version=integer(data.version,1,1_000_000)
    const current=query('EXISTS(SELECT max(version) FROM commercial_access_periods WHERE business_id=? HAVING max(version)=?)',
      business,version)
    return platformWrite(store,session,business,action,why,current,(audit,gate)=>[
      query(`INSERT INTO commercial_access_periods
        SELECT business_id,version+1,NULL,plan_id,plan_version,'suspended',${DB_NOW},${DB_NOW}+1,?
        FROM commercial_access_periods WHERE business_id=? AND version=? AND ${gate.text}`,
      audit,business,version,...gate.values),
    ])
  }
  const request=resource(data.request)
  const choiceMode=action==='approve-request'?choice(data.mode,['trial','complimentary']):null
  const guard=and(
    query(`EXISTS(SELECT 1 FROM commercial_requests r JOIN commercial_catalog p ON p.plan_id=r.plan_id AND p.version=r.plan_version
      WHERE r.business_id=? AND r.id=? AND r.state='requested' AND (? IS NULL OR p.state='published')
        AND (? IS NOT 'trial' OR p.trial_days>0))`,business,request,choiceMode,choiceMode),
    choiceMode==='trial'?query("NOT EXISTS(SELECT 1 FROM commercial_access_periods WHERE business_id=? AND mode='trial')",business):query('1'),
  )
  const now=Date.now()
  return platformWrite(store,session,business,action,why,guard,(audit,gate)=>[
    ...(choiceMode?[query(`INSERT INTO commercial_access_periods
      SELECT r.business_id,(SELECT coalesce(max(version),0)+1 FROM commercial_access_periods WHERE business_id=r.business_id),
        r.id,r.plan_id,r.plan_version,?,?,CASE WHEN ?='trial' THEN ?+p.trial_days*?
          WHEN p.interval='monthly' THEN ? ELSE ? END,?
      FROM commercial_requests r JOIN commercial_plans p ON p.plan_id=r.plan_id AND p.version=r.plan_version
      WHERE r.business_id=? AND r.id=? AND ${gate.text}`,
    choiceMode,now,choiceMode,now,day,periodEnd(now,'monthly'),periodEnd(now,'annual'),audit,business,request,...gate.values)]:[]),
    query('UPDATE commercial_requests SET state=? WHERE business_id=? AND id=? AND '+gate.text,
      action==='approve-request'?'approved':'rejected',business,request,...gate.values),
  ])
}

export async function tenantPlans(store:Store,session:Session,business:string) {
  const guard=workspaceGuard(session,business)
  if (!await store.first(query('SELECT 1 WHERE '+guard.text,...guard.values))) throw new Rejected(404,'workspace_unavailable')
  const [plans,requests,effective]=await Promise.all([
    store.list(query(`SELECT plan_id,version,name,description,interval,price_minor,trial_days,staff_limit,branch_limit,service_limit,
      booking_limit,queue_feature,analytics_feature,integration_feature FROM commercial_catalog WHERE state='published'
      AND ${guard.text} ORDER BY plan_id,version DESC LIMIT 50`,...guard.values)),
    store.list(query(`SELECT id,plan_id,plan_version,state FROM commercial_requests WHERE business_id=?
      AND ${guard.text} ORDER BY id LIMIT 20`,business,...guard.values)),
    store.first(query(`SELECT * FROM platform_entitlements WHERE business_id=? AND ${guard.text}`,business,...guard.values)),
  ])
  return {plans,requests,effective}
}

export async function tenantPlanRequest(store:Store,session:Session,business:string,key:string,data:Record<string,unknown>) {
  const plan=resource(data.plan)
  const version=integer(data.version,1,1_000_000)
  const guard=and(workspaceGuard(session,business,'owner'),
    query("EXISTS(SELECT 1 FROM commercial_catalog WHERE plan_id=? AND version=? AND state='published')",plan,version))
  return submitFinance(store,{business,actor:session.userId,principal:session.userId,key,action:'request-commercial-plan',
    target:plan,reason:reason(data.reason)},guard,[version],(id,gate)=>[
    gateStatement("INSERT INTO commercial_requests(id,business_id,plan_id,plan_version) SELECT ?,?,?,?",[id,business,plan,version],gate),
  ])
}

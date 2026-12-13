import { and, DB_NOW, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { choice, financeGuard, gateStatement, integer, moneyLimit, reason, resource, submitFinance } from './finance-authority'

export function invoiceAmounts(unit: number, quantity: number, discount: number, taxBps: number) {
  const subtotal = integer(integer(unit,0,moneyLimit)*integer(quantity,1,1000),0,moneyLimit)
  const base = subtotal-integer(discount,0,subtotal)
  const tax = Math.floor((base*integer(taxBps,0,10000)+5000)/10000)
  return { subtotal,tax,total:integer(base+tax,0,moneyLimit) }
}

export async function invoiceCommand(store: Store, session: Session, business: string, key: string, data: Record<string,unknown>) {
  requireFresh(session)
  const stage = choice(data.stage,['draft','cancelled','issued'])
  const target = resource(data.target)
  const branch = query('(SELECT branch_id FROM finance_obligations WHERE business_id=? AND id=?)',business,target)
  const guard = and(financeGuard(session,business,'invoice.issue',branch,true),
    query('EXISTS(SELECT 1 FROM finance_obligations WHERE business_id=? AND id=?)',business,target))
  const discount = stage==='draft' ? integer(data.discount,0,moneyLimit) : 0
  const taxBps = stage==='draft' ? integer(data.taxBps,0,10000) : 0
  const expected = integer(data.version ?? (stage==='draft' ? 0 : 1),0,10000)
  const command = { business,actor:session.userId,principal:session.userId,key,action:'invoice-'+stage,target,reason:reason(data.reason) }
  return submitFinance(store,command,guard,[expected,discount,taxBps],(id,gate)=>stage==='draft' ? [
    query(`INSERT INTO finance_invoice_draft_revisions
      SELECT o.business_id,o.id,?,?,'draft',json_object('business',coalesce(json_extract(p.profile_json,'$.name'),b.slug),
        'customer',o.customer_name,'service',o.description,'quantity',1,'unitMinor',o.original_minor,'currency','INR'),
      o.original_minor,?,?,((o.original_minor-CAST(? AS INTEGER))*CAST(? AS INTEGER)+5000)/10000,
      o.original_minor-CAST(? AS INTEGER)+((o.original_minor-CAST(? AS INTEGER))*CAST(? AS INTEGER)+5000)/10000,${DB_NOW}
      FROM finance_obligations o JOIN business_profiles p ON p.business_id=o.business_id JOIN businesses b ON b.id=o.business_id
      WHERE o.business_id=? AND o.id=? AND ${gate.text}`,expected+1,id,discount,taxBps,discount,taxBps,discount,
      discount,taxBps,business,target,...gate.values),
  ] : stage==='cancelled' ? [
    gateStatement(`INSERT INTO finance_invoice_draft_revisions SELECT ?,?,?,?,'cancelled',
      d.document,d.subtotal_minor,d.discount_minor,d.tax_bps,d.tax_minor,d.total_minor,${DB_NOW}
      FROM (SELECT 1) LEFT JOIN finance_invoice_draft_revisions d ON d.business_id=? AND d.obligation_id=? AND d.version=?`,
    [business,target,expected+1,id,business,target,expected],gate),
  ] : [
    gateStatement(`INSERT INTO finance_invoices SELECT ?,?,?,'issued',
      (SELECT coalesce(max(number),0)+1 FROM finance_invoices WHERE business_id=?),
      d.document,d.subtotal_minor,d.discount_minor,d.tax_bps,d.tax_minor,d.total_minor,${DB_NOW}
      FROM (SELECT 1) LEFT JOIN finance_invoice_draft_revisions d ON d.business_id=? AND d.obligation_id=? AND d.version=? AND d.state='draft'
        AND d.version=(SELECT max(version) FROM finance_invoice_draft_revisions WHERE business_id=d.business_id AND obligation_id=d.obligation_id)`,
    [business,target,id,business,business,target,expected],gate),
  ])
}

export async function invoices(store: Store, session: Session, business: string, branch: string, target?: string) {
  const guard = financeGuard(session,business,'invoice.read',query('?',branch))
  if (!(await store.first(query('SELECT 1 WHERE '+guard.text,...guard.values)))) throw new Rejected(404,'financial_resource_unavailable')
  return store.list(query(`WITH documents AS (
    SELECT business_id,obligation_id,'issued' AS stage,number,document,at,subtotal_minor,discount_minor,tax_bps,tax_minor,total_minor,0 AS version
      FROM finance_invoices WHERE business_id=? AND stage='issued'
    UNION ALL
    SELECT r.business_id,r.obligation_id,CASE WHEN r.state='cancelled' THEN 'cancelled' WHEN EXISTS (
      SELECT 1 FROM finance_invoice_draft_revisions n WHERE n.business_id=r.business_id AND n.obligation_id=r.obligation_id AND n.version>r.version)
      THEN 'superseded' ELSE 'draft' END,NULL,r.document,r.at,r.subtotal_minor,r.discount_minor,r.tax_bps,r.tax_minor,r.total_minor,r.version
      FROM finance_invoice_draft_revisions r WHERE r.business_id=?)
    SELECT i.obligation_id AS obligationId,i.stage,i.version,i.number,i.document,i.at,i.subtotal_minor AS subtotalMinor,
    i.discount_minor AS discountMinor,i.tax_bps AS taxBps,i.tax_minor AS taxMinor,i.total_minor AS totalMinor,
    o.settled_minor AS acknowledgedMinor,o.refunded_minor AS refundedMinor,o.due_minor-o.settled_minor AS outstandingMinor
    FROM documents i JOIN finance_obligations o ON o.business_id=i.business_id AND o.id=i.obligation_id
    WHERE i.business_id=? AND o.branch_id=? AND (? IS NULL OR i.obligation_id=?) AND ${guard.text}
    ORDER BY i.number DESC,i.at DESC,i.version DESC LIMIT 50`,business,business,business,branch,target??null,target??null,...guard.values))
}

const subscriptionStates = ['trial','active','renewal-pending','grace-period','past-due','suspended','cancelled','expired'] as const
type State = typeof subscriptionStates[number]
const transitions: Record<State, readonly State[]> = {
  trial:['active','expired','cancelled'],active:['active','renewal-pending','cancelled','suspended'],
  'renewal-pending':['active','grace-period','past-due','cancelled'],
  'grace-period':['active','past-due','cancelled'],'past-due':['active','suspended','cancelled'],
  suspended:['active','cancelled'],cancelled:['active'],expired:['active'],
}
const day = 86_400_000

export function periodEnd(start: number, interval: 'monthly' | 'annual') {
  const date = new Date(start)
  const requestedDay = date.getUTCDate()
  date.setUTCDate(1)
  date.setUTCMonth(date.getUTCMonth()+(interval==='monthly' ? 1 : 12))
  const last = new Date(Date.UTC(date.getUTCFullYear(),date.getUTCMonth()+1,0)).getUTCDate()
  date.setUTCDate(Math.min(requestedDay,last))
  return date.getTime()
}

function planName(value: unknown) {
  if (typeof value !== 'string' || !/^Demo [a-z0-9 -]{2,50}$/i.test(value)) throw new Rejected(400,'synthetic_plan_name_required')
  return value
}

export async function subscriptionCommand(store: Store, session: Session, business: string, key: string, data: Record<string,unknown>) {
  requireFresh(session)
  const action = choice(data.action,['plan','period','request-plan'])
  const guard = and(financeGuard(session,business,'subscription.manage',undefined,true),
    query(`EXISTS(SELECT 1 FROM platform_demo_allowlist WHERE business_id=?)
      AND NOT EXISTS(SELECT 1 FROM commercial_access_periods WHERE business_id=?)`,business,business))
  if (!(await store.first(query('SELECT 1 WHERE '+guard.text,...guard.values)))) throw new Rejected(404,'financial_resource_unavailable')
  if (action==='plan') {
    const plan = resource(data.plan)
    const payload = [plan,planName(data.name),reason(data.description),choice(data.interval,['monthly','annual']),
      integer(data.amount,0,moneyLimit),integer(data.trialDays,0,90),...['staff','branch','service','booking'].map(n=>integer(data[n],0,1000)),
      ...['queue','analytics','integration'].map(n=>integer(data[n],0,1))] as const
    return submitFinance(store,{ business,actor:session.userId,principal:session.userId,key,action,target:plan,reason:reason(data.reason) },
      guard,payload,(id,gate)=>{
        const values=[business,plan,id,...payload.slice(1)]
        return [gateStatement('INSERT INTO platform_plan_versions SELECT '+values.map(()=>'?').join(','),values,gate)]
      })
  }
  const expected = integer(data.version,0,1000000000)
  const planId = resource(data.plan)
  const state = action==='period' ? choice(data.state,subscriptionStates) : null
  const plan = await store.first<{ interval:'monthly'|'annual'; trial_days:number }>(query(
    'SELECT interval,trial_days FROM platform_plan_versions WHERE business_id=? AND id=? AND '+guard.text,business,planId,...guard.values))
  const prior = await store.first<{ state:State; period_start:number; period_end:number; plan_id:string }>(query(
    'SELECT state,period_start,period_end,plan_id FROM platform_subscription_periods WHERE business_id=? AND version=?',business,expected))
  if (!plan || (expected!==0 && !prior)) throw new Rejected(404,'financial_resource_unavailable')
  if (action==='request-plan' && (!prior || prior.plan_id===planId || ['expired','cancelled'].includes(prior.state))) {
    throw new Rejected(409,'financial_state_conflict')
  }
  if (state && (prior ? !transitions[prior.state].includes(state) : !['trial','active'].includes(state))) {
    throw new Rejected(409,'financial_state_conflict')
  }
  if (state==='trial' && plan.trial_days===0) throw new Rejected(409,'financial_state_conflict')
  if (state==='expired' && prior && prior.period_end>Date.now()) throw new Rejected(409,'financial_state_conflict')
  if (action==='period' && prior && state!=='active' && prior.plan_id!==planId) throw new Rejected(409,'financial_state_conflict')
  const start = state==='active' ? Math.max(Date.now(),prior?.state==='active' && prior.plan_id===planId ? prior.period_end : 0) :
    prior?.period_start ?? Date.now()
  const end = state==='active' ? periodEnd(start,plan.interval) : state==='trial' ? start+plan.trial_days*day :
    state==='grace-period' ? Math.max(Date.now(),prior?.period_end ?? 0)+7*day : prior?.period_end ?? start+day
  return submitFinance(store,{ business,actor:session.userId,principal:session.userId,key,action,target:planId,reason:reason(data.reason) },
    guard,[expected,state],(id,gate)=>[gateStatement(
      'INSERT INTO platform_subscription_periods SELECT ?,?,?,?,?,?,?,?',
      [business,expected+1,id,action==='request-plan' && prior ? prior.plan_id : planId,
        action==='request-plan' ? planId : null,state??prior?.state??'expired',start,end],gate)])
}

export async function subscriptionView(store: Store, session: Session, business: string) {
  const guard = financeGuard(session,business,'subscription.manage')
  if (!(await store.first(query('SELECT 1 WHERE '+guard.text,...guard.values)))) throw new Rejected(404,'financial_resource_unavailable')
  const current = await store.first(query('SELECT * FROM platform_entitlements WHERE business_id=? AND '+guard.text,business,...guard.values))
  const plans = await store.list(query('SELECT * FROM platform_plan_versions WHERE business_id=? AND '+guard.text+' ORDER BY id LIMIT 50',business,...guard.values))
  const history = await store.list(query(`SELECT s.version,s.state,s.period_start,s.period_end,s.plan_id,s.proposed_plan_id,
    o.amount_minor AS obligationMinor FROM platform_subscription_periods s LEFT JOIN platform_subscription_obligations o
    ON o.business_id=s.business_id AND o.version=s.version WHERE s.business_id=? AND ${guard.text} ORDER BY s.version DESC LIMIT 50`,
  business,...guard.values))
  const demoEnabled=Boolean(await store.first(query(`SELECT 1 FROM platform_demo_allowlist WHERE business_id=? AND ${guard.text}
    AND NOT EXISTS(SELECT 1 FROM commercial_access_periods WHERE business_id=?)`,business,...guard.values,business)))
  return { current,plans,history,demoEnabled }
}

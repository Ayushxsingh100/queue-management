import { useEffect, useState, type FormEvent } from 'react'
import { Button, Input } from './components'
import { call, describeError } from './identity-client'
import { FinanceForm, inr, type FinanceSubmit } from './payment'

interface Invoice {
  obligationId:string; stage:'draft'|'issued'|'cancelled'|'superseded'; version:number; number:number|null; document:string; at:number;
  subtotalMinor:number; discountMinor:number; taxMinor:number; totalMinor:number; acknowledgedMinor:number;
  refundedMinor:number; outstandingMinor:number
}
interface Document { business:string;customer:string;service:string;quantity:number;unitMinor:number }

export function Invoices({ branchPath, revision, target, can, submit }: {
  branchPath:string;revision:number;target:string;can:(key:string)=>boolean;submit:FinanceSubmit
}) {
  const read=can('invoice.read')
  const [rows,setRows]=useState<Invoice[]>()
  const [selected,setSelected]=useState('')
  const [error,setError]=useState('')
  useEffect(()=>{
    if (!read) return
    const controller=new AbortController()
    void call<Invoice[]>(branchPath+'/invoices',{signal:controller.signal}).then(result=>{
      if (!controller.signal.aborted) {setRows(result);setError('')}
    }).catch((failure:unknown)=>{if (!controller.signal.aborted) setError(describeError(failure))})
    return ()=>controller.abort()
  },[branchPath,read,revision])
  const key=(invoice:Invoice)=>invoice.obligationId+':'+invoice.stage+':'+invoice.version
  const item=rows?.find(row=>key(row)===selected)
  const doc=item ? JSON.parse(item.document) as Document : undefined
  const mutate:FinanceSubmit=(data,_endpoint,confirmation)=>submit(data,'/invoices',confirmation)
  return <div className="finance-stack">
    <h3>Invoices</h3>
    {error && <p role="alert">{error}</p>}
    {!rows && !error && read && <p role="status">Loading invoices…</p>}
    {rows?.length===0 && <p>No invoice drafts or issued documents.</p>}
    {rows?.map(row=><Button type="button" key={key(row)} onClick={()=>setSelected(key(row))}>
      {row.stage==='issued' ? 'Invoice '+row.number : row.stage==='draft' ? 'Draft for '+row.obligationId :
        'Revision '+row.version+' · '+row.stage+' · '+row.obligationId} · {inr(row.totalMinor)}
    </Button>)}
    {item && doc && <article className="panel finance-print">
      <h4>{item.stage==='issued' ? 'Invoice '+item.number : 'Invoice revision '+item.version+' · '+item.stage}</h4>
      <p>Synthetic service invoice</p><p>{doc.business} · {new Date(item.at).toLocaleDateString()}</p>
      <p>Customer {doc.customer}</p><p>{doc.service} · Quantity {doc.quantity} · Unit price {inr(doc.unitMinor)}</p>
      <dl className="finance-metrics">
        <div><dt>Subtotal</dt><dd>{inr(item.subtotalMinor)}</dd></div>
        <div><dt>Discount</dt><dd>{inr(item.discountMinor)}</dd></div>
        <div><dt>Configured tax</dt><dd>{inr(item.taxMinor)}</dd></div>
        <div><dt>Invoice total</dt><dd>{inr(item.totalMinor)}</dd></div>
        <div><dt>Current acknowledged balance</dt><dd>{inr(item.acknowledgedMinor)}</dd></div>
        <div><dt>Current refunds</dt><dd>{inr(item.refundedMinor)}</dd></div>
        <div><dt>Current outstanding</dt><dd>{inr(item.outstandingMinor)}</dd></div>
      </dl>
      {item.stage==='issued' && <Button type="button" onClick={()=>window.print()}>Print or save as PDF</Button>}
      {item.stage==='draft' && can('invoice.issue') && <FinanceForm submit={mutate}
        action={f=>({stage:'issued',target:item.obligationId,version:item.version,reason:f.get('reason')})} label="Issue synthetic invoice"
        confirmation="Issue this invoice with an immutable reference and totals?">
        <Input id="issue-invoice-reason" label="Invoice issuance reason" name="reason" required minLength={3} />
      </FinanceForm>}
      {item.stage==='draft' && can('invoice.issue') && <FinanceForm submit={mutate}
        action={f=>({stage:'cancelled',target:item.obligationId,version:item.version,reason:f.get('reason')})}
        label="Cancel draft revision" confirmation="Cancel this draft and retain its history?">
        <Input id="cancel-invoice-reason" label="Cancellation reason" name="reason" required minLength={3} />
      </FinanceForm>}
    </article>}
    {can('invoice.issue') && <section className="panel">
      <h4>Draft an invoice</h4>
      <FinanceForm submit={mutate} action={f=>({stage:'draft',target:f.get('target'),version:Number(f.get('version')),discount:Number(f.get('discount')),
        taxBps:Number(f.get('tax')),reason:f.get('reason')})} label="Save invoice draft">
        <Input id="invoice-target" name="target" label="Obligation identifier" defaultValue={target} required />
        <Input key={selected} id="invoice-revision" name="version" label="Current revision (0 for first draft)" type="number" min={0}
          defaultValue={item?.stage==='issued' ? 0 : item?.version??0} required />
        <Input id="invoice-discount" name="discount" label="Discount (paise)" type="number" min={0} defaultValue={0} required />
        <Input id="invoice-tax" name="tax" label="Configured tax (basis points)" type="number" min={0} max={10000} defaultValue={0} required />
        <Input id="invoice-draft-reason" name="reason" label="Invoice draft reason" required minLength={3} />
      </FinanceForm>
    </section>}
  </div>
}

interface SubView {
  demoEnabled:boolean;
  current?:{ effective_state:string;version:number;plan_id:string;proposed_plan_id:string|null;period_end:number;
    staff_limit:number;branch_limit:number;service_limit:number;booking_limit:number;queue_feature:number;
    analytics_feature:number;integration_feature:number };
  plans:{id:string;name:string;price_minor:number;interval:string}[];
  history:{version:number;state:string;plan_id:string;obligationMinor:number|null}[];
}

export function Subscription({path,revision,submit}:{path:string;revision:number;submit:FinanceSubmit}) {
  const [view,setView]=useState<SubView>()
  const [error,setError]=useState('')
  useEffect(()=>{
    const controller=new AbortController()
    void call<SubView>(path+'/subscription',{signal:controller.signal}).then(value=>{
      if (!controller.signal.aborted) {setView(value);setError('')}
    }).catch((failure:unknown)=>{if (!controller.signal.aborted) setError(describeError(failure))})
    return ()=>controller.abort()
  },[path,revision])
  if (!view) return error?<p role="alert">{error}</p>:<p role="status">Loading subscription…</p>
  const mutate:FinanceSubmit=(data,_endpoint,confirmation)=>submit(data,'/subscription',confirmation)
  const fields=['staff','branch','service','booking','queue','analytics','integration']
  return <section className="finance-stack">
    <h3>Subscription and entitlements</h3>
    {view.current ? <div className="panel">
      <p>Effective status <strong>{view.current.effective_state}</strong></p>
      <p>Plan {view.current.plan_id} · Period ends {new Date(view.current.period_end).toLocaleDateString()}</p>
      {view.current.proposed_plan_id && <p>Requested plan {view.current.proposed_plan_id}</p>}
      <ul>
        <li>Staff {view.current.staff_limit} · Branches {view.current.branch_limit} · Services {view.current.service_limit}</li>
        <li>Appointments per local day {view.current.booking_limit}</li>
        <li>Walk-ins {view.current.queue_feature?'included':'excluded'}</li>
        <li>Advanced analytics {view.current.analytics_feature?'included':'excluded'} · Integrations {view.current.integration_feature?'included':'excluded'}</li>
      </ul>
    </div> : <p>No subscription configured. Existing operational defaults apply.</p>}
    {view.demoEnabled && view.plans.length>0 && <section className="panel">
      <h4>Record a subscription change</h4>
      <FinanceForm submit={mutate} label="Save subscription change" confirmation="Record this synthetic subscription change?"
        action={f=>({action:f.get('action'),plan:f.get('plan'),state:f.get('state'),version:view.current?.version??0,reason:f.get('reason')})}>
        <label className="phase-field">Change type<select className="ui-input" name="action">
          <option value="period">Lifecycle transition</option><option value="request-plan">Request a plan change</option>
        </select></label>
        <label className="phase-field">Demo plan<select className="ui-input" name="plan">
          {view.plans.map(p=><option key={p.id} value={p.id}>{p.name} · {inr(p.price_minor)} · {p.interval}</option>)}
        </select></label>
        <label className="phase-field">Subscription state<select className="ui-input" name="state">
          {['trial','active','renewal-pending','grace-period','past-due','suspended','cancelled','expired'].map(s=><option key={s}>{s}</option>)}
        </select></label>
        <Input id="subscription-reason" name="reason" label="Subscription change reason" required minLength={3} />
      </FinanceForm>
    </section>}
    {view.demoEnabled && <details className="panel"><summary>Create a demo plan</summary>
      <FinanceForm submit={mutate} label="Save demo plan" action={f=>({action:'plan',plan:f.get('plan'),name:f.get('name'),
        description:f.get('description'),interval:f.get('interval'),amount:Number(f.get('amount')),trialDays:Number(f.get('trialDays')),
        ...Object.fromEntries(fields.map(field=>[field,Number(f.get(field))])),reason:f.get('reason')})}>
        <Input id="plan-id" name="plan" label="Plan identifier" placeholder="demo-local" required />
        <Input id="plan-name" name="name" label="Display name" placeholder="Demo Local" required />
        <Input id="plan-description" name="description" label="Plan description" required minLength={3} />
        <label className="phase-field">Billing interval<select className="ui-input" name="interval">
          <option value="monthly">Monthly</option><option value="annual">Annual</option>
        </select></label>
        <Input id="plan-price" name="amount" label="Synthetic price (paise)" type="number" min={0} defaultValue={0} required />
        <Input id="plan-trial" name="trialDays" label="Trial days" type="number" min={0} max={90} defaultValue={14} required />
        {fields.map(field=><Input key={field} id={'plan-'+field} name={field}
          label={field.charAt(0).toUpperCase()+field.slice(1)+(fields.indexOf(field)<4?' limit':' entitlement (0 or 1)')}
          type="number" min={0} max={fields.indexOf(field)<4?1000:1} defaultValue={fields.indexOf(field)<4?20:1} required />)}
        <Input id="plan-reason" name="reason" label="Plan configuration reason" required minLength={3} />
      </FinanceForm>
    </details>}
    {view.history.length>0 && <ul>{view.history.map(h=><li key={h.version}>
      Version {h.version} · {h.state} · {h.plan_id}{h.obligationMinor!=null && ' · Synthetic obligation '+inr(h.obligationMinor)}
    </li>)}</ul>}
  </section>
}

interface Report { totals:Record<string,number>; dimensions:Record<string,[string,number][]>; reconciliation:[string,number][] }
const metricNames:Record<string,string>={
  booked:'Booked service value',invoiced:'Issued invoice value',outstanding:'Current outstanding for the selected cohort',
  receipts:'Gross recorded receipts',reversedReceipts:'Reversed receipts',refunds:'Recorded refunds',reversedRefunds:'Reversed refunds',
  acknowledged:'Merchant-acknowledged receipts after corrections',independentlyVerified:'Independently verified settlement',
  net:'Net recorded receipts',
}
export function FinancialReports({branchPath,can}:{branchPath:string;can:(key:string)=>boolean}) {
  const [report,setReport]=useState<Report>()
  const [filter,setFilter]=useState('')
  const [error,setError]=useState('')
  const [loading,setLoading]=useState(false)
  async function run(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields=new FormData(event.currentTarget)
    const range=new URLSearchParams()
    for (const field of ['from','to']) { const value=fields.get(field); if (typeof value==='string' && value) range.set(field,value) }
    setFilter(range.toString())
    if (!can('report.read')) return
    setLoading(true);setError('');setReport(undefined)
    try {setReport(await call<Report>(branchPath+'/report?'+range))}
    catch(failure) {setError(describeError(failure))}
    finally {setLoading(false)}
  }
  return <section className="panel">
    <h3>Financial reporting</h3>
    <form className="finance-form" onSubmit={e=>void run(e)}>
      <Input id="financial-from" name="from" label="Start date (UTC)" type="date" />
      <Input id="financial-to" name="to" label="End date, exclusive (UTC)" type="date" />
      <Button disabled={loading}>Apply financial date range</Button>
    </form>
    {can('report.export') && <a href={'/api/v2'+branchPath+'/report?format=csv&'+filter}>Download financial CSV</a>}
    {loading && <p role="status">Loading financial report…</p>}
    {error && <p role="alert">{error}</p>}
    {report && <>
      <dl className="finance-metrics">{Object.entries(report.totals).map(([metric,value])=>
        <div key={metric}><dt>{metricNames[metric]??metric}</dt><dd>{inr(value)}</dd></div>)}</dl>
      <h4>Reconciliation</h4>
      {report.reconciliation.length===0?<p>No evidence claims in this period.</p>:<ul>
        {report.reconciliation.map(([state,count])=><li key={state}>{state.replaceAll('-',' ')} · {count}</li>)}</ul>}
      {Object.entries(report.dimensions).map(([group,values])=><details key={group}>
        <summary>Net recorded receipts by {group}</summary>
        {values.length>0?<ul>{values.map(([id,value])=><li key={id}>{id} · {inr(value)}</li>)}</ul>:<p>No postings.</p>}
      </details>)}
    </>}
  </section>
}

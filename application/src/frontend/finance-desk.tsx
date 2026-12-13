import { useEffect, useState } from 'react'
import { Button, Input } from './components'
import { call, describeError, signInWithPasskey } from './identity-client'
import { FinanceForm, inr, useFinanceWrite, type FinanceSubmit } from './payment'
import { FinancialReports, Invoices, Subscription } from './finance-views'
import { CommercialPlans } from './commercial-plans'
import { IntegrationSettings } from './integration-settings'
import './finance.css'

interface Obligation {
  id:string; description:string; appointmentId:string|null; customerName:string;
  originalMinor:number; settledMinor:number; refundedMinor:number; outstandingMinor:number
}
interface Evidence { id:string; amountMinor:number; method:string; reference:string; state:string; version:number; source:string }
interface Refund { id:string; amountMinor:number; state:string; version:number }
interface Ledger { id:string; kind:string; amountMinor:number; reason:string }
interface Desk { obligations:Obligation[]; evidence?:Evidence[]; refunds?:Refund[]; ledger?:Ledger[] }
interface Settings {
  destination?:{ address:string; version:number }
  services:{ id:string; name:string; priceMinor:number; mode?:string; advanceMinor?:number }[]
}

function PaymentSettings({ path, branch, revision, submit }: {path:string;branch:string;revision:number;submit:FinanceSubmit}) {
  const [settings,setSettings]=useState<Settings>()
  const [error,setError]=useState('')
  useEffect(()=>{
    const controller=new AbortController()
    void call<Settings>(path+'/settings',{signal:controller.signal}).then(data=>{
      if (!controller.signal.aborted) {setSettings(data);setError('')}
    }).catch((failure:unknown)=>{if (!controller.signal.aborted) setError(describeError(failure))})
    return ()=>controller.abort()
  },[path,revision])
  if (!settings) return error?<p role="alert">{error}</p>:<p role="status">Loading payment settings…</p>
  return <div className="finance-stack">
    <section className="panel">
      <h3>Merchant destination</h3>
      <p>{settings.destination?.address || 'No synthetic UPI address configured.'}</p>
      <FinanceForm key={settings.destination?.version??0} submit={submit} label="Save payment destination"
        confirmation="Save this synthetic destination for future payment instructions?"
        action={form=>({action:'set-destination',address:form.get('address'),reason:form.get('reason')})}>
        <Input id="finance-address" label="Synthetic UPI address" name="address" defaultValue={settings.destination?.address} placeholder="demo-merchant@sandbox.invalid" />
        <Input id="destination-reason" label="Destination change reason" name="reason" required minLength={3} />
      </FinanceForm>
    </section>
    <section className="panel">
      <h3>Service payment policy</h3>
      {settings.services.length===0 ? <p>Create an INR-priced service in Operations first.</p> :
        <FinanceForm submit={submit} label="Save service payment policy" confirmation="Apply this payment policy to future visits?"
          action={form=>({action:'service-policy',target:form.get('service'),mode:form.get('mode'),amount:Number(form.get('amount')),
            reason:form.get('reason')})}>
          <label className="phase-field">Service<select className="ui-input" name="service">
            {settings.services.map(s=><option key={s.id} value={s.id}>{s.name} · {inr(s.priceMinor)} · {s.mode??'none'}</option>)}
          </select></label>
          <label className="phase-field">Payment mode<select className="ui-input" name="mode">
            <option value="none">No payment requirement</option><option value="pay-at-business">Pay at business</option>
            <option value="advance">Advance</option><option value="full">Full payment requested</option>
          </select></label>
          <Input id="finance-advance" label="Advance amount (paise)" name="amount" type="number" min={0} defaultValue={0} />
          <Input id="payment-policy-reason" label="Policy change reason" name="reason" required minLength={3} />
        </FinanceForm>}
    </section>
    <FinanceGrantSettings workspace={path.slice(0,-'/finance'.length)} branch={branch} submit={submit} />
  </div>
}

function FinanceGrantSettings({workspace,branch,submit}:{workspace:string;branch:string;submit:FinanceSubmit}) {
  const [members,setMembers]=useState<{userId:string;loginName:string;role:string|null;
    status:string;grants:{branchId:string;role:string}[]}[]>()
  const [error,setError]=useState('')
  useEffect(()=>{
    const controller=new AbortController()
    void call<{members:NonNullable<typeof members>}>(workspace+'/roster',{signal:controller.signal})
      .then(data=>{if (!controller.signal.aborted) setMembers(data.members)})
      .catch((failure:unknown)=>{if (!controller.signal.aborted) setError(describeError(failure))})
    return ()=>controller.abort()
  },[workspace])
  const eligible=members?.filter(m=>m.status==='active' && (m.role==='administrator' ||
    m.grants.some(g=>g.branchId===branch && g.role==='receptionist')))
  const [memberId,setMemberId]=useState('')
  const member=eligible?.find(m=>m.userId===memberId)
  const options=member?.role==='administrator' ? ['payment.read','payment.submit','payment.cash','payment.reconcile',
    'refund.request','refund.decide','invoice.read','invoice.issue','report.read','report.export'] : ['payment.cash']
  return <details className="panel"><summary>Manage branch financial permissions</summary>
    {error && <p role="alert">{error}</p>}
    {!members && !error && <p role="status">Loading eligible members…</p>}
    {eligible?.length===0 && <p>No active administrator or branch receptionist is eligible.</p>}
    {Boolean(eligible?.length) && <FinanceForm submit={submit} label="Save financial permission"
      confirmation="Change this member’s financial authority for the selected branch?"
      action={f=>({action:f.get('action'),target:memberId,branch,capability:f.get('capability'),reason:f.get('reason')})}>
      <label className="phase-field">Member<select className="ui-input" value={memberId} required onChange={e=>setMemberId(e.target.value)}>
        <option value="">Select a member</option>{eligible?.map(m=><option key={m.userId} value={m.userId}>{m.loginName}</option>)}
      </select></label>
      <label className="phase-field">Financial capability<select key={memberId} className="ui-input" name="capability">
        {options.map(option=><option key={option}>{option}</option>)}
      </select></label>
      <label className="phase-field">Permission change<select className="ui-input" name="action"><option>grant</option><option>revoke</option></select></label>
      <Input id="finance-grant-reason" label="Permission change reason" name="reason" required minLength={3} />
    </FinanceForm>}
  </details>
}

const evidenceTransitions:Record<string,string[]> = {
  submitted:['under-review','merchant-acknowledged','rejected'],
  'under-review':['merchant-acknowledged','rejected'],'merchant-acknowledged':['disputed'],
}
const refundTransitions:Record<string,string[]> = {
  requested:['under-review','rejected'],'under-review':['approved','rejected'],approved:['external-pending','rejected'],
  'external-pending':['merchant-recorded','rejected'],'merchant-recorded':['reversed'],
}
const statusLabel=(state:string)=>state.replaceAll('-',' ')

function VisitFinance({ view, can, submit, obligation }: {view:Desk;can:(key:string)=>boolean;submit:FinanceSubmit;obligation:Obligation}) {
  const target=obligation.id
  return <div className="finance-stack">
    <h3>{obligation.customerName} · {obligation.description}</h3>
    <dl className="finance-metrics">
      <div><dt>Service price at booking</dt><dd>{inr(obligation.originalMinor)}</dd></div>
      <div><dt>Merchant-acknowledged balance</dt><dd>{inr(obligation.settledMinor)}</dd></div>
      <div><dt>Outstanding</dt><dd>{inr(obligation.outstandingMinor)}</dd></div>
      <div><dt>Merchant-recorded refunds</dt><dd>{inr(obligation.refundedMinor)}</dd></div>
    </dl>
    <h4>Payment evidence</h4>
    {!view.evidence?.length && <p>No payment evidence submitted.</p>}
    {view.evidence?.map(e=><article className="panel" key={e.id}>
      <p>{e.reference} · {inr(e.amountMinor)} · {e.method} · {statusLabel(e.source)} · {statusLabel(e.state)}</p>
      {can('payment.reconcile') && Boolean(evidenceTransitions[e.state]?.length) &&
        <FinanceForm submit={submit} label="Save reconciliation" confirmation="Record this evidence decision?"
          action={f=>({action:'review',target,evidence:e.id,version:e.version+1,state:f.get('state'),reason:f.get('reason')})}>
          <label className="phase-field">Evidence decision<select className="ui-input" name="state">
            {evidenceTransitions[e.state]?.map(s=><option value={s} key={s}>{statusLabel(s)}</option>)}
          </select></label>
          <Input id={'evidence-reason-'+e.id} label="Reconciliation reason" name="reason" required minLength={3} />
        </FinanceForm>}
    </article>)}
    {can('payment.cash') && <details><summary>Record synthetic cash</summary><CashReceipt target={target} submit={submit} /></details>}
    {can('payment.submit') && <details><summary>Submit merchant evidence</summary>
      <FinanceForm submit={submit} label="Save merchant claim" action={f=>({action:'submit-evidence',target,method:'bank',
        amount:Number(f.get('amount')),reference:f.get('reference'),reason:f.get('reason')})}>
        <Input id="claim-amount" label="Claim amount (paise)" name="amount" type="number" min={1} required />
        <Input id="claim-reference" label="Synthetic bank reference" name="reference" placeholder="DEMO-EXAMPLE" required />
        <Input id="claim-reason" label="Claim reason" name="reason" required minLength={3} />
      </FinanceForm>
    </details>}
    <h4>Refunds</h4>
    {!view.refunds?.length && <p>No refund records.</p>}
    {can('refund.request') && obligation.settledMinor>0 && <FinanceForm submit={submit}
      label="Request synthetic refund" action={f=>({action:'request-refund',target,amount:Number(f.get('amount')),reason:f.get('reason')})}>
      <Input id="refund-amount" label="Refund amount (paise)" name="amount" type="number" min={1} max={obligation.settledMinor} required />
      <Input id="refund-reason" label="Refund request reason" name="reason" required minLength={3} />
    </FinanceForm>}
    {view.refunds?.map(r=><article className="panel" key={r.id}>
      <p>{inr(r.amountMinor)} · {statusLabel(r.state)}</p>
      {can('refund.decide') && Boolean(refundTransitions[r.state]?.length) &&
        <FinanceForm submit={submit} label="Save refund decision" confirmation="Record this refund decision?"
          action={f=>({action:'review-refund',target,refund:r.id,version:r.version,state:f.get('state'),reference:f.get('reference'),reason:f.get('reason')})}>
          <label className="phase-field">Refund decision<select className="ui-input" name="state">
            {refundTransitions[r.state]?.map(s=><option value={s} key={s}>{statusLabel(s)}</option>)}
          </select></label>
          {r.state==='external-pending' && <Input id={'refund-ref-'+r.id} label="Synthetic refund reference" name="reference" placeholder="DEMO-EXAMPLE" />}
          <Input id={'refund-reason-'+r.id} label="Refund decision reason" name="reason" required minLength={3} />
        </FinanceForm>}
    </article>)}
    <h4>Payment history</h4>
    {!view.ledger?.length && <p>No ledger postings.</p>}
    <ul>{view.ledger?.map(l=><li key={l.id}>{statusLabel(l.kind)} · {inr(l.amountMinor)} · {l.reason}
      {l.kind==='receipt' && can('payment.reconcile') && <details><summary>Reverse this receipt</summary>
        <FinanceForm submit={submit} label="Record receipt reversal" confirmation="Append a reversal of this receipt?"
          action={f=>({action:'reverse-receipt',target,ledger:l.id,reason:f.get('reason')})}>
          <Input id={'receipt-reversal-'+l.id} label="Receipt reversal reason" name="reason" required minLength={3} />
        </FinanceForm>
      </details>}
    </li>)}</ul>
    {can('payment.reconcile') && <details><summary>Adjust the outstanding charge</summary>
      <FinanceForm submit={submit} label="Record adjustment" confirmation="Append this adjustment to the ledger?"
        action={f=>({action:'adjust',target,amount:Number(f.get('amount')),reason:f.get('reason')})}>
        <Input id="adjust-minor" label="Signed adjustment (paise)" name="amount" type="number" required />
        <Input id="adjust-reason" label="Adjustment reason" name="reason" required minLength={3} />
      </FinanceForm>
    </details>}
  </div>
}

function CashReceipt({target,submit}:{target?:string;submit:FinanceSubmit}) {
  return <FinanceForm submit={submit} label="Record synthetic cash receipt" confirmation="Record the synthetic cash receipt?"
    action={f=>({action:'cash-receipt',target:target??f.get('target'),amount:Number(f.get('amount')),
      reference:f.get('reference'),reason:f.get('reason')})}>
    {!target && <Input id="cash-target" label="Obligation identifier" name="target" required />}
    <Input id="cash-amount" label="Cash amount (paise)" name="amount" type="number" min={1} required />
    <Input id="cash-reference" label="Synthetic cash reference" name="reference" placeholder="DEMO-EXAMPLE" required />
    <Input id="cash-reason" label="Receipt reason" name="reason" required minLength={3} />
  </FinanceForm>
}

export function FinanceDesk({ business, branch, capabilities }: {business:string;branch:string;capabilities:string[]}) {
  const can=(capability:string)=>capabilities.includes(capability)
  const path='/workspaces/'+business+'/finance'
  const branchPath=path+'/branch/'+branch
  const first=can('payment.read')?'payments':can('settings.manage')?'settings':can('payment.cash')?'cash':
    can('invoice.read')||can('invoice.issue')?'invoices':'reports'
  const [tab,setTab]=useState(first)
  const [visit,setVisit]=useState('')
  const [view,setView]=useState<Desk>()
  const [busy,setBusy]=useState(false)
  const [revision,setRevision]=useState(0)
  const [status,setStatus]=useState('')
  const [loadError,setLoadError]=useState('')
  const send=useFinanceWrite()
  useEffect(()=>{
    if (tab!=='payments') return
    const controller=new AbortController()
    void call<Desk>(branchPath+(visit?'/obligations/'+visit:''),{signal:controller.signal}).then(data=>{
      if (!controller.signal.aborted) {setView(data);setLoadError('')}
    }).catch((error:unknown)=>{if (!controller.signal.aborted) setLoadError(describeError(error))})
    return ()=>controller.abort()
  },[branchPath,visit,revision,tab])

  const submit:FinanceSubmit=async (data,endpoint='',confirmation)=>{
    if (busy || (confirmation && !window.confirm(confirmation))) return
    setBusy(true);setStatus('')
    try {
      await send(path+endpoint,data)
      setStatus('Financial record saved.')
      setRevision(n=>n+1)
    } catch(error) {setStatus(describeError(error))}
    finally {setBusy(false)}
  }

  async function authenticate() {
    setBusy(true);setStatus('')
    try {await signInWithPasskey();setStatus('Passkey verified.')}
    catch(error) {setStatus(describeError(error))}
    finally {setBusy(false)}
  }

  return <section aria-labelledby="finance-heading">
    <h2 id="finance-heading" className="phase-section-heading">Finance</h2>
    <p className="muted">Synthetic records only. Receipts and refunds are recorded locally.</p>
    <nav aria-label="Finance navigation" className="phase-actions">
      {can('payment.read') && <Button aria-pressed={tab==='payments'} onClick={()=>setTab('payments')}>Payment records</Button>}
      {can('payment.cash') && !can('payment.read') && <Button aria-pressed={tab==='cash'} onClick={()=>setTab('cash')}>Cash receipts</Button>}
      {can('settings.manage') && <Button aria-pressed={tab==='settings'} onClick={()=>setTab('settings')}>Payment settings</Button>}
      {(can('invoice.read')||can('invoice.issue')) && <Button aria-pressed={tab==='invoices'} onClick={()=>setTab('invoices')}>Invoices</Button>}
      {can('settings.manage') && <Button aria-pressed={tab==='subscription'} onClick={()=>setTab('subscription')}>Subscription</Button>}
      {can('settings.manage') && <Button aria-pressed={tab==='integrations'} onClick={()=>setTab('integrations')}>Integrations</Button>}
      {(can('report.read')||can('report.export')) && <Button aria-pressed={tab==='reports'} onClick={()=>setTab('reports')}>Financial reporting</Button>}
    </nav>
    <div className="phase-actions"><Button disabled={busy} onClick={()=>void authenticate()}>Verify finance passkey</Button></div>
    <p role="status" className="phase-feedback">{status}</p>
    <fieldset className="finance-fieldset" disabled={busy}>
      {tab==='settings' && <PaymentSettings path={path} branch={branch} revision={revision} submit={submit} />}
      {tab==='payments' && <>
        {loadError && <p role="alert">{loadError}</p>}
        {!view && !loadError && <p role="status">Loading payment records…</p>}
        {!visit && view && <section className="panel">
          <h3>Appointment and walk-in payments</h3>
          {view.obligations.length===0?<p>No payment obligations for this branch.</p>:<ul className="finance-stack">
            {view.obligations.map(o=><li key={o.id}><Button onClick={()=>{setView(undefined);setVisit(o.id)}}>
              {o.customerName} · {o.description} · {inr(o.outstandingMinor)} outstanding
            </Button></li>)}
          </ul>}
        </section>}
        {visit && <Button onClick={()=>{setView(undefined);setVisit('')}}>All payment records</Button>}
        {visit && view?.obligations[0] && <VisitFinance obligation={view.obligations[0]} view={view} can={can} submit={submit} />}
      </>}
      {tab==='cash' && <section className="panel"><h3>Record cash for this branch</h3><CashReceipt submit={submit} /></section>}
      {tab==='invoices' && <Invoices branchPath={branchPath} revision={revision} target={visit} can={can} submit={submit} />}
      {tab==='subscription' && <><CommercialPlans business={business}/><Subscription path={path} revision={revision} submit={submit} /></>}
      {tab==='integrations' && <IntegrationSettings business={business}/>}
      {tab==='reports' && <FinancialReports branchPath={branchPath} can={can} />}
    </fieldset>
  </section>
}

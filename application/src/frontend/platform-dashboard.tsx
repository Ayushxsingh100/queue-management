import { useEffect, useState, type FormEvent } from 'react'
import { Button, Input } from './components'
import { call, describeError, signInWithPasskey, write } from './identity-client'

type Business={id:string;slug:string;status:string;approved:number;published:number;plan?:string;subscription?:string}
type Plan={plan_id:string;version:number;name:string;state:string;interval:string;price_minor:number}
type Request={id:string;business_id:string;plan_id:string;plan_version:number;state:string}
type View={
  businesses:Business[];counts:{businesses:number;active:number|null};bookings:{n:number};walkIns:{n:number}
  plans:Plan[];requests:Request[];audit:{id:string;action:string;reason:string;at:number}[];
  notices:{id:string;message:string}[];support:{id:string;business_id:string;category:string;status:string}[]
  policy?:{open:number;max_active:number};health:{database:string;hostedMetrics:string;externalIntegrations:string}
}
const limits=['staff','branch','service','booking']
const features=['queue','analytics','integration']

export function PlatformDashboard() {
  const [view,setView]=useState<View>()
  const [error,setError]=useState('')
  const [notice,setNotice]=useState('')
  const [busy,setBusy]=useState(false)
  const [revision,setRevision]=useState(0)
  useEffect(()=>{
    const controller=new AbortController()
    void call<View>('/platform',{signal:controller.signal}).then(result=>{
      if (!controller.signal.aborted) {setView(result);setError('')}
    }).catch((failure:unknown)=>{
      if (!controller.signal.aborted) {setView(undefined);setError(describeError(failure))}
    })
    return ()=>controller.abort()
  },[revision])
  async function perform(data:Record<string,unknown>) {
    if (busy || !window.confirm('Record this platform operation?')) return
    setBusy(true);setNotice('')
    try {await write('/platform',data);setNotice('Platform operation recorded.');setRevision(n=>n+1)}
    catch(failure) {setNotice(describeError(failure))}
    finally {setBusy(false)}
  }
  function form(event:FormEvent<HTMLFormElement>,action:(fields:FormData)=>Record<string,unknown>) {
    event.preventDefault()
    void perform(action(new FormData(event.currentTarget)))
  }
  async function verify() {
    try {await signInWithPasskey();setNotice('Passkey verified.');setRevision(n=>n+1)}
    catch(failure) {setNotice(describeError(failure))}
  }
  return <div className="finance-stack">
    <h1 className="phase-title">Platform administration</h1>
    {!view && !error && <p role="status">Loading platform records…</p>}
    {error && <section className="panel"><p role="alert">{error}</p><a href="/auth">Sign in with a passkey</a></section>}
    {notice && <p role="status">{notice}</p>}
    {view && <fieldset disabled={busy} className="finance-fieldset finance-stack">
      <section className="panel">
        <h2>Usage and admission</h2>
        <p>{view.counts.businesses} businesses · {view.counts.active??0} active</p>
        <p>Last 24 hours: {view.bookings.n} bookings · {view.walkIns.n} walk-ins</p>
        <p>Database {view.health.database}. Hosted metrics {view.health.hostedMetrics}. External integrations {view.health.externalIntegrations}.</p>
        <Button type="button" onClick={()=>void verify()}>Verify platform passkey</Button>
        <form className="finance-form" onSubmit={event=>form(event,f=>({action:'pilot',maximum:Number(f.get('maximum')),
          open:Number(f.has('open')),reason:f.get('reason')}))}>
          <Input id="pilot-size" label="Active business cap" name="maximum" type="number" defaultValue={view.policy?.max_active??5} min={0} max={5} required />
          <label className="check"><input name="open" type="checkbox" defaultChecked={view.policy?.open===1} /> Allow new onboarding</label>
          <Input id="pilot-reason" label="Admission change reason" name="reason" required minLength={3} />
          <Button>Save pilot admission</Button>
        </form>
      </section>
      <section className="panel">
        <h2>Registered businesses</h2>
        {view.businesses.map(business=><details key={business.id}>
          <summary>{business.slug} · {business.status} · {business.approved?'approved':'pending review'}</summary>
          <p>Public booking {business.published?'enabled':'paused'} · Subscription {business.subscription??'unconfigured'}</p>
          <form className="finance-form" onSubmit={event=>form(event,f=>({action:f.get('action'),business:business.id,
            category:f.get('category'),reason:f.get('reason')}))}>
            <label className="phase-field">Business action<select name="action" className="ui-input">
              <option value="approve-business">Approve onboarding</option><option value="pause-public">Pause public booking</option>
              <option value="resume-public">Release the public booking hold</option>
              <option value="suspend-business">Suspend drained business</option><option value="reactivate-business">Reactivate approved business</option>
              <option value="open-support">Open a support record</option>
            </select></label>
            <label className="phase-field">Support category<select name="category" className="ui-input">
              <option value="operations">Operations</option><option value="onboarding">Onboarding</option><option value="integration">Integration</option>
            </select></label>
            <Input id={'business-reason-'+business.id} name="reason" label="Business action reason" required minLength={3}/>
            <Button>Record business decision</Button>
          </form>
        </details>)}
      </section>
      <section className="panel">
        <h2>Commercial plan administration</h2>
        <details><summary>Create a local draft plan</summary><form className="finance-form" onSubmit={event=>form(event,f=>({
          action:'draft-plan',plan:f.get('plan'),name:f.get('name'),description:f.get('description'),interval:f.get('interval'),
          price:Number(f.get('price')),trialDays:Number(f.get('trialDays')),reason:f.get('reason'),
          ...Object.fromEntries([...limits,...features].map(key=>[key,Number(f.get(key))])),
        }))}>
          <Input id="catalog-plan-id" name="plan" label="Commercial plan identifier" required />
          <Input id="catalog-plan-name" name="name" label="Draft display name" placeholder="Draft Local" required />
          <Input id="catalog-plan-description" name="description" label="Plan description" required minLength={3} />
          <label className="phase-field">Period<select className="ui-input" name="interval">
            <option value="monthly">Monthly</option><option value="annual">Annual</option>
          </select></label>
          <Input id="catalog-plan-price" type="number" name="price" label="Draft price (paise)" min={0} defaultValue={0} required />
          <Input id="catalog-plan-trial" type="number" name="trialDays" label="Trial days" min={0} max={90} defaultValue={14} required />
          {limits.map(key=><Input key={key} id={'catalog-limit-'+key} label={key+' limit'} name={key} type="number" min={0} max={1000} defaultValue={5} required />)}
          {features.map(key=><Input key={key} id={'catalog-feature-'+key} label={key+' entitlement (0 or 1)'} name={key} type="number" min={0} max={1} defaultValue={1} required />)}
          <Input id="catalog-plan-reason" name="reason" label="Plan definition reason" required minLength={3} />
          <Button>Save commercial draft</Button>
        </form></details>
        {view.plans.map(plan=><details key={plan.plan_id+':'+plan.version}>
          <summary>{plan.name} · v{plan.version} · {plan.state}</summary>
          <p>{plan.interval} · draft price {plan.price_minor} paise</p>
          {plan.state!=='retired' && <form className="finance-form" onSubmit={event=>form(event,f=>({
            action:plan.state==='draft'?'publish-plan':'retire-plan',plan:plan.plan_id,version:plan.version,reason:f.get('reason'),
          }))}><Input id={'plan-state-'+plan.plan_id+plan.version} name="reason" label="Plan decision reason" required minLength={3}/>
            <Button>{plan.state==='draft'?'Publish local plan version':'Retire plan version'}</Button></form>}
        </details>)}
      </section>
      <section className="panel">
        <h2>Business plan requests</h2>
        {!view.requests.length && <p>No plan requests.</p>}
        {view.requests.map(request=><details key={request.id}>
          <summary>{request.plan_id} · {request.state} · {request.business_id}</summary>
          {request.state==='requested' && <form className="finance-form" onSubmit={event=>form(event,f=>({
            action:f.get('action'),business:request.business_id,request:request.id,mode:f.get('mode'),reason:f.get('reason'),
          }))}>
            <label className="phase-field">Request decision<select className="ui-input" name="action">
              <option value="approve-request">Approve synthetic access</option><option value="reject-request">Reject request</option>
            </select></label>
            <label className="phase-field">Access type<select className="ui-input" name="mode">
              <option value="trial">Trial</option><option value="complimentary">Complimentary</option>
            </select></label>
            <Input id={'plan-request-'+request.id} name="reason" label="Request decision reason" required minLength={3} />
            <Button>Record plan request decision</Button>
          </form>}
        </details>)}
      </section>
      <section className="panel">
        <h2>Announcements and support</h2>
        <form className="finance-form" onSubmit={event=>form(event,f=>({action:'announce',message:f.get('message'),reason:f.get('reason')}))}>
          <Input id="platform-message" name="message" label="Platform announcement" maxLength={400} required />
          <Input id="platform-message-reason" name="reason" label="Announcement reason" minLength={3} required />
          <Button>Save announcement</Button>
        </form>
        <ul>{view.notices.map(item=><li key={item.id}>{item.message}</li>)}</ul>
        <ul>{view.support.map(item=><li key={item.id}>{item.business_id} · {item.category} · {item.status}</li>)}</ul>
      </section>
      <section className="panel">
        <h2>Platform audit</h2>
        <ul>{view.audit.map(item=><li key={item.id}>{new Date(item.at).toLocaleString()} · {item.action} · {item.reason}</li>)}</ul>
      </section>
    </fieldset>}
  </div>
}

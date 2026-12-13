import { useEffect,useState } from 'react'
import { Button,Input } from './components'
import { call,describeError } from './identity-client'
import { inr,useFinanceWrite } from './payment'

type Catalogue={ plans:{plan_id:string;version:number;name:string;price_minor:number;interval:string}[];
  requests:{id:string;plan_id:string;state:string}[];effective?:{plan_id:string;effective_state:string} }

export function CommercialPlans({business}:{business:string}) {
  const path='/workspaces/'+business+'/commercial-plans'
  const [catalogue,setCatalogue]=useState<Catalogue>()
  const [message,setMessage]=useState('')
  const [busy,setBusy]=useState(false)
  const send=useFinanceWrite()
  useEffect(()=>{
    const controller=new AbortController()
    void call<Catalogue>(path,{signal:controller.signal}).then(result=>{
      if (!controller.signal.aborted) setCatalogue(result)
    }).catch((error:unknown)=>{if (!controller.signal.aborted) setMessage(describeError(error))})
    return ()=>controller.abort()
  },[path])
  async function request(plan:string,version:number,reason:FormDataEntryValue|null) {
    if (busy) return
    setBusy(true);setMessage('')
    try {
      await send(path,{plan,version,reason})
      setCatalogue(await call<Catalogue>(path))
      setMessage('Plan request submitted for platform review.')
    } catch(error) {setMessage(describeError(error))}
    finally {setBusy(false)}
  }
  return <section className="panel">
    <h3>Platform plan options</h3>
    {message && <p role="status">{message}</p>}
    {!catalogue && !message && <p role="status">Loading plan options…</p>}
    {catalogue && <>
      {catalogue.effective && <p>Current access {catalogue.effective.plan_id} · {catalogue.effective.effective_state}</p>}
      {!catalogue.plans.length && <p>No local commercial plans have been published.</p>}
      {catalogue.plans.map(plan=><form className="finance-form" key={plan.plan_id+':'+plan.version} onSubmit={event=>{
        event.preventDefault()
        void request(plan.plan_id,plan.version,new FormData(event.currentTarget).get('reason'))
      }}>
        <p>{plan.name} · v{plan.version} · {plan.interval} · draft {inr(plan.price_minor)}</p>
        <Input id={'tenant-plan-'+plan.plan_id+plan.version} label="Plan request reason" name="reason" required minLength={3} />
        <Button disabled={busy}>Request platform plan</Button>
      </form>)}
      {catalogue.requests.map(item=><p key={item.id}>{item.plan_id} · {item.state}</p>)}
    </>}
  </section>
}

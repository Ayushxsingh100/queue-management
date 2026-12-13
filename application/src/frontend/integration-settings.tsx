import { useEffect,useState } from 'react'
import { Button,Input } from './components'
import { call,describeError,write } from './identity-client'
import { randomSecret } from '../identity/protocol'

type View={credentials:{id:string;capability:string;expires_at:number;revoked_at:number|null}[];
  endpoint?:{mode:string;generation:number};events:{id:string;status:string;attempts:number}[];entitled:boolean}
export function IntegrationSettings({business}:{business:string}) {
  const path='/workspaces/'+business+'/integrations'
  const [view,setView]=useState<View>()
  const [status,setStatus]=useState('')
  const [credential,setCredential]=useState('')
  const [busy,setBusy]=useState(false)
  const [version,setVersion]=useState(0)
  useEffect(()=>{
    const controller=new AbortController()
    void call<View>(path,{signal:controller.signal}).then(next=>{
      if (!controller.signal.aborted) setView(next)
    }).catch((error:unknown)=>{if (!controller.signal.aborted) setStatus(describeError(error))})
    return ()=>controller.abort()
  },[path,version])
  async function act(data:Record<string,unknown>) {
    if (busy || !window.confirm('Record this local integration operation?')) return
    setCredential('');setStatus('');setBusy(true)
    try {
      const result=await write<{credential?:string;recorded?:number}>(path,data)
      if (result.credential) setCredential(result.credential)
      setVersion(n=>n+1)
      setStatus(result.recorded===undefined?'Integration setting saved.':result.recorded+' synthetic deliveries recorded.')
    } catch(error) {setStatus(describeError(error))}
    finally {setBusy(false)}
  }
  return <div className="finance-stack">
    <h3>Local integrations</h3>
    <p className="muted">Outgoing webhooks use an isolated mock transport. Public integrations remain disabled.</p>
    {status && <p role="status">{status}</p>}
    {!view && !status && <p role="status">Loading integration records…</p>}
    {view && <>
      {!view.entitled && <p>No active plan grants integration access.</p>}
      {view.entitled && <form className="finance-form panel" onSubmit={event=>{
        event.preventDefault()
        void act({action:'issue',reason:new FormData(event.currentTarget).get('reason')})
      }}>
        <Input id="integration-reason" name="reason" label="Credential issuance reason" required minLength={3} />
        <Button disabled={busy}>Issue 24-hour test credential</Button>
      </form>}
      {credential && <section className="panel">
        <Input id="integration-secret-once" label="One-time integration credential" value={credential} readOnly />
        <Button type="button" onClick={()=>setCredential('')}>Hide credential</Button>
      </section>}
      <ul>{view.credentials.map(item=><li key={item.id}>
        {item.capability} · {item.id} · {item.revoked_at?'revoked':'expires '+new Date(item.expires_at).toLocaleString()}
        {item.revoked_at===null && <Button type="button" disabled={busy} onClick={()=>void act({
          action:'revoke',credential:item.id,reason:'Owner revoked the local test credential',
        })}>Revoke test credential</Button>}
      </li>)}</ul>
      <form className="finance-form panel" onSubmit={event=>{
        event.preventDefault()
        const fields=new FormData(event.currentTarget)
        void act({action:'webhook',mode:fields.get('mode'),reason:fields.get('reason')})
      }}>
        <label className="phase-field">Mock webhook mode<select className="ui-input" name="mode" key={view.endpoint?.generation}
          defaultValue={view.endpoint?.mode??'disabled'}>
          <option value="disabled">Disabled</option>
          {view.entitled && <><option value="mock-accept">Accept mock deliveries</option><option value="mock-retry">Retry mock deliveries</option></>}
        </select></label>
        <Input id="webhook-mode-reason" name="reason" label="Webhook setting reason" required minLength={3} />
        <Button disabled={busy}>Save webhook mode</Button>
      </form>
      {view.entitled && view.endpoint?.mode && view.endpoint.mode!=='disabled' &&
        <Button type="button" disabled={busy} onClick={()=>void act({
          action:'dispatch',secret:randomSecret(),reason:'Manual isolated dispatch',
        })}>Run bounded mock dispatch</Button>}
      <ul>{view.events.map(item=><li key={item.id}>{item.id} · {item.status} · {item.attempts} attempts</li>)}</ul>
    </>}
  </div>
}

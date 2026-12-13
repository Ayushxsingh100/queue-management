import { useEffect, useState } from 'react'
import { Button, Input } from './components'
import { call, describeError, write } from './identity-client'

type Entry={id:string;name:string}
type Settings={services:{id:string;aliases:string[]}[];branches:{id:string;showAddress:number}[]}

export function AssistantSettings({business,services,branches}:{business:string;services:Entry[];branches:Entry[]}) {
  const path='/workspaces/'+business+'/assistant-configuration'
  const [settings,setSettings]=useState<Settings>()
  const [open,setOpen]=useState(false)
  const [branch,setBranch]=useState('')
  const [service,setService]=useState('')
  const [revision,setRevision]=useState(0)
  const [feedback,setFeedback]=useState('')
  const [busy,setBusy]=useState(false)
  useEffect(()=>{
    if (!open) return
    const controller=new AbortController()
    void call<Settings>(path,{signal:controller.signal}).then(value=>{
      if (!controller.signal.aborted) setSettings(value)
    }).catch((error:unknown)=>{if (!controller.signal.aborted) setFeedback(describeError(error))})
    return ()=>controller.abort()
  },[path,revision,open])
  async function save(data:unknown) {
    if (busy) return
    setBusy(true);setFeedback('')
    try {await write(path,data);setRevision(n=>n+1);setFeedback('Assistant settings saved.')}
    catch(error) {setFeedback(describeError(error))}
    finally {setBusy(false)}
  }
  return <details className="panel" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>Public booking assistant settings</summary>
    {feedback && <p role="status">{feedback}</p>}
    {open && !settings && !feedback && <p role="status">Loading assistant settings…</p>}
    {open && settings && <>
      <form className="phase-form" onSubmit={event=>{
        event.preventDefault()
        const form=new FormData(event.currentTarget)
        void save({kind:'service',target:service,aliases:String(form.get('aliases')).split(',')
          .map(alias=>alias.trim()).filter(Boolean)})
      }}>
        <label className="phase-field">Service for aliases<select className="ui-input" required value={service} onChange={event=>setService(event.target.value)}>
          <option value="">Choose a service</option>{services.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        <Input key={service+':'+revision} id="assistant-aliases" name="aliases" label="Up to five public aliases, separated by commas"
          maxLength={229} defaultValue={settings.services.find(row=>row.id===service)?.aliases.join(', ')} />
        <Button disabled={busy}>Save service aliases</Button>
      </form>
      <form className="phase-form" onSubmit={event=>{
        event.preventDefault()
        const form=new FormData(event.currentTarget)
        void save({kind:'branch',target:branch,showAddress:form.has('show')})
      }}>
        <label className="phase-field">Branch to publish<select className="ui-input" required value={branch} onChange={event=>setBranch(event.target.value)}>
          <option value="">Choose a branch</option>{branches.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        <label className="check"><input key={branch+':'+revision} name="show" type="checkbox"
          defaultChecked={settings.branches.find(row=>row.id===branch)?.showAddress===1}/> Publish the branch’s configured address</label>
        <Button disabled={busy}>Save address visibility</Button>
      </form>
    </>}
  </details>
}

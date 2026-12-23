import { useState } from 'react'
import { Button } from './components'
import { call, describeError, write } from './identity-client'

export function GuestHandoff({path,secret}:{path:string;secret:string}) {
  const [state,setState]=useState<string|null>()
  const [feedback,setFeedback]=useState('')
  const [busy,setBusy]=useState(false)
  const headers={'X-Booking-Key':secret}
  async function run(body?:Record<string,unknown>) {
    setBusy(true);setFeedback('')
    try {setState((await (body?write<{state:string|null}>(path,body,'POST',headers):call<{state:string|null}>(path,{headers}))).state)}
    catch(error){setFeedback(describeError(error))}
    finally{setBusy(false)}
  }
  return <details className="mt-3" onToggle={event=>{if(event.currentTarget.open&&state===undefined&&!busy)void run()}}>
    <summary>Request receptionist assistance</summary>
    {feedback && <p role="status">{feedback}</p>}
    {state===null && <form className="booking-form" onSubmit={event=>{
      event.preventDefault()
      const data=new FormData(event.currentTarget)
      void run({reason:data.get('reason'),consent:data.has('consent')})
    }}>
      <label>Assistance topic <select className="ui-input" name="reason">
        <option value="booking">Booking</option><option value="availability">Availability</option>
        <option value="collection">Document collection</option><option value="administrative">Other administrative help</option>
      </select></label>
      <label><input name="consent" type="checkbox" required /> Share the topic and appointment reference with reception</label>
      <Button type="submit" disabled={busy}>Send assistance request</Button>
    </form>}
    {state && <p role="status">Reception request {state}.</p>}
    {state && ['pending','acknowledged'].includes(state) && <Button disabled={busy} onClick={()=>void run({operation:'revoke'})}>Withdraw request</Button>}
  </details>
}

type Handoff={visitId:string;reason:string;revision:number;state:string}
export function ReceptionInbox({business,branches}:{business:string;branches:{id:string;name:string}[]}) {
  const [branch,setBranch]=useState('')
  const [rows,setRows]=useState<Handoff[]>()
  const [feedback,setFeedback]=useState('')
  const [busy,setBusy]=useState(false)
  async function refresh(action?:Record<string,unknown>) {
    const path='/workspaces/'+encodeURIComponent(business)+'/handoffs/'+encodeURIComponent(branch)
    setBusy(true);setFeedback('')
    try {setRows(await (action?write<Handoff[]>(path,action):call<Handoff[]>(path)))}
    catch(error){setFeedback(describeError(error))}
    finally{setBusy(false)}
  }
  return <details className="mt-3">
    <summary>Reception assistance inbox</summary>
    <div className="booking-form">
      <label>Inbox branch <select className="ui-input" value={branch} onChange={event=>{setBranch(event.target.value);setRows(undefined)}}>
        <option value="">Select a branch</option>{branches.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <Button disabled={!branch||busy} onClick={()=>void refresh()}>Load requests</Button>
      {feedback && <p role="status">{feedback}</p>}
      {rows?.length===0 && <p>No requests in this branch.</p>}
      {rows?.map(row=><div key={row.visitId} className="booking-notice">
        <p>{row.reason} · {row.state}</p><p className="break-all">Appointment {row.visitId}</p>
        {row.state==='pending' && <Button disabled={busy} onClick={()=>void refresh({...row,operation:'acknowledged'})}>Acknowledge request</Button>}
        {row.state==='acknowledged' && <Button disabled={busy} onClick={()=>void refresh({...row,operation:'resolved'})}>Resolve request</Button>}
      </div>)}
    </div>
  </details>
}

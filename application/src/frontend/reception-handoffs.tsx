import { useState } from 'react'
import { Button } from './components'
import { call, describeError, write } from './identity-client'

export function GuestHandoff({path,secret}:{path:string;secret:string}) {
  const [state,setState]=useState<string|null>()
  const [requestId,setRequestId]=useState<string>()
  const [feedback,setFeedback]=useState('')
  const [busy,setBusy]=useState(false)
  const headers={'X-Booking-Key':secret}
  async function run(body?:Record<string,unknown>) {
    setBusy(true);setFeedback('')
    try {
      const result=await (body?write<{state:string|null;requestId?:string}>(path,body,'POST',headers):
        call<{state:string|null;requestId?:string}>(path,{headers}))
      setState(result.state);setRequestId(result.requestId)
    }
    catch(error){setFeedback(describeError(error))}
    finally{setBusy(false)}
  }
  return <details className="mt-3" onToggle={event=>{if(event.currentTarget.open&&state===undefined&&!busy)void run()}}>
    <summary>Request receptionist assistance</summary>
    {feedback && <p role="status">{feedback}</p>}
    {(state===null || (state && ['resolved','revoked','expired'].includes(state))) && <form key={requestId} className="booking-form" onSubmit={event=>{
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
    {state && ['pending','acknowledged'].includes(state) && <Button disabled={busy} onClick={()=>void run({operation:'revoke',requestId})}>Withdraw request</Button>}
  </details>
}

type Handoff={requestId:string;cursor:number;visitId:string;reason:string;revision:number;state:string}
type ConversationHandoff={id:string;cursor:number;revision:number;state:string;intent?:string;requestedDate?:string}
const intentLabels:Record<string,string>={
  booking:'Book an appointment',cancel:'Cancel an appointment',reschedule:'Reschedule an appointment',
  availability:'Check available times',visit:'View an appointment',waitlist:'Join the waitlist',
  queue:'Check queue status',family:'Family appointment help',reception:'Reception help',
  price:'Service price',hours:'Opening hours',branch:'Branch information',recommend:'Find a service',policy:'Booking policy',
}
export function ReceptionInbox({business,branches}:{business:string;branches:{id:string;name:string}[]}) {
  const [branch,setBranch]=useState('')
  const [rows,setRows]=useState<Handoff[]>()
  const [feedback,setFeedback]=useState('')
  const [busy,setBusy]=useState(false)
  const [conversations,setConversations]=useState<ConversationHandoff[]>()
  async function refresh(action?:Record<string,unknown>,cursor?:number) {
    const path='/workspaces/'+encodeURIComponent(business)+'/handoffs/'+encodeURIComponent(branch)
    setBusy(true);setFeedback('')
    try {
      const loaded=await (action?write<Handoff[]>(path,action):call<Handoff[]>(cursor?path+'?before='+cursor:path))
      setRows(previous=>cursor?[...(previous??[]),...loaded]:loaded)
      if(!cursor) setConversations(await call<ConversationHandoff[]>('/workspaces/'+encodeURIComponent(business)+'/conversation-handoffs/'+encodeURIComponent(branch)))
    }
    catch(error){setFeedback(describeError(error))}
    finally{setBusy(false)}
  }
  async function conversationAction(row:ConversationHandoff,state:string) {
    setBusy(true);setFeedback('')
    try{setConversations(await write<ConversationHandoff[]>('/workspaces/'+encodeURIComponent(business)+
      '/conversation-handoffs/'+encodeURIComponent(branch),{id:row.id,revision:row.revision,state}))}
    catch(error){setFeedback(describeError(error))}finally{setBusy(false)}
  }
  return <details className="mt-3">
    <summary>Reception assistance inbox</summary>
    <div className="booking-form">
      <label>Inbox branch <select className="ui-input" value={branch} onChange={event=>{setBranch(event.target.value);setRows(undefined);setConversations(undefined)}}>
        <option value="">Select a branch</option>{branches.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <Button disabled={!branch||busy} onClick={()=>void refresh()}>Load requests</Button>
      {feedback && <p role="status">{feedback}</p>}
      {rows?.length===0 && conversations?.length===0 && <p>No requests in this branch.</p>}
      {rows?.map(row=><div key={row.requestId} className="booking-notice">
        <p>{row.reason} · {row.state}</p><p className="break-all">Appointment {row.visitId}</p>
        {row.state==='pending' && <Button disabled={busy} onClick={()=>void refresh({...row,operation:'acknowledged'})}>Acknowledge request</Button>}
        {row.state==='acknowledged' && <Button disabled={busy} onClick={()=>void refresh({...row,operation:'resolved'})}>Resolve request</Button>}
      </div>)}
      {rows && rows.length>0 && rows.length%32===0 && <Button disabled={busy}
        onClick={()=>void refresh(undefined,rows.at(-1)?.cursor)}>Load older requests</Button>}
      {conversations?.map(row=><div key={row.id} className="booking-notice">
        <p>Pre-booking assistance · {row.state}</p>
        {row.intent && <p>{intentLabels[row.intent]}{row.requestedDate ? ' · '+row.requestedDate : ''}</p>}
        {row.state==='pending' && <Button disabled={busy} onClick={()=>void conversationAction(row,'acknowledged')}>Acknowledge assistance</Button>}
        {row.state==='acknowledged' && <Button disabled={busy} onClick={()=>void conversationAction(row,'resolved')}>Resolve assistance</Button>}
      </div>)}
    </div>
  </details>
}

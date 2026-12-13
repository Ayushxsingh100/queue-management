import { useEffect, useState } from 'react'
import { Button } from './components'
import { call, describeError, write } from './identity-client'

const labels: Record<string,string> = {
  booking_requested: 'Booking requested',
  booking_confirmed: 'Appointment confirmed',
  booking_rescheduled: 'Appointment rescheduled',
  booking_cancelled: 'Appointment cancelled',
  appointment_reminder: 'Appointment reminder',
  appointment_check_in: 'Check-in recorded',
  token_generated: 'Queue token created',
  turn_called: 'Your token was called',
  queue_paused: 'Queue paused',
  queue_delayed: 'Queue delay reported',
  visit_completed: 'Service completed',
  queue_cancelled: 'Queue visit cancelled',
}

type Feed = { enabled: boolean; notices: { event: string; at: number }[] }
type Desk = { notices: { event: string; state: string; dueAt: number; attempts: number }[] }
const date = (value:number) => new Intl.DateTimeFormat(undefined,{dateStyle:'short',timeStyle:'short'}).format(value)

export function VisitNotifications({ path, secret, header }: { path: string; secret: string; header: string }) {
  const [data, setData] = useState<Feed>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const [expanded, setExpanded] = useState(false)

  useEffect(()=>{
    if(!expanded) return
    const controller=new AbortController()
    void call<Feed>(path,{headers:{[header]:secret},signal:controller.signal}).then(result=>{
      if(!controller.signal.aborted) {setData(result);setError('')}
    }).catch((reason:unknown)=>{if(!controller.signal.aborted) {setData(undefined);setError(describeError(reason))}})
    return ()=>controller.abort()
  },[path,secret,header,revision,expanded])

  async function change(enabled:boolean) {
    setBusy(true)
    setError('')
    try {setData(await write<Feed>(path,{enabled},'PUT',{[header]:secret}))}
    catch(reason) {setError(describeError(reason))}
    finally {setBusy(false)}
  }

  return <details className="queue-display-settings mt-3" onToggle={event=>setExpanded(event.currentTarget.open)}>
    <summary>Visit notifications</summary>
    <div className="phase-form">
      {error && <p role="alert">{error}</p>}
      {expanded && !data && !error && <p role="status">Loading preferences…</p>}
      {data && <>
        <label className="queue-toggle"><input type="checkbox" checked={data.enabled} disabled={busy}
          onChange={event=>void change(event.target.checked)} /> Show updates on this visit page</label>
        <p className="muted">Updates appear here when the business processes them locally.</p>
        {data.enabled && data.notices.length > 0 && <ul className="queue-events">
          {data.notices.map(({event,at},index)=><li key={event+':'+at+':'+index}>{labels[event] ?? event} · {date(at)}</li>)}
        </ul>}
        {data.enabled && data.notices.length===0 && <p className="muted">No updates have been recorded.</p>}
        <Button type="button" onClick={()=>setRevision(value=>value+1)} disabled={busy}>Refresh notifications</Button>
      </>}
    </div>
  </details>
}

export function CommunicationsDesk({ business }: { business: string }) {
  const path='/workspaces/'+encodeURIComponent(business)+'/communications'
  const [data,setData]=useState<Desk>()
  const [feedback,setFeedback]=useState('')
  const [busy,setBusy]=useState(false)
  useEffect(()=>{
    const controller=new AbortController()
    void call<Desk>(path,{signal:controller.signal}).then(result=>{if(!controller.signal.aborted)setData(result)})
      .catch((reason:unknown)=>{if(!controller.signal.aborted)setFeedback(describeError(reason))})
    return ()=>controller.abort()
  },[path])
  async function process() {
    setFeedback('')
    setBusy(true)
    try {setData(await write<Desk>(path,{operation:'process-local'}))}
    catch(reason) {setFeedback(describeError(reason))}
    finally {setBusy(false)}
  }
  return <section className="panel" aria-labelledby="communications-heading">
    <h2 id="communications-heading" className="phase-section-heading">Visit notifications</h2>
    <p className="muted mt-2">Process up to 20 due updates for visits with customer consent.</p>
    <div className="mt-3"><Button type="button" disabled={busy || !data} onClick={()=>void process()}>
      {busy ? 'Processing…' : 'Process local notifications'}
    </Button></div>
    {feedback && <p role="alert" className="mt-2">{feedback}</p>}
    {data?.notices.length===0 && <p className="muted mt-2">No notification history for this business.</p>}
    {Boolean(data?.notices.length) && <ul className="queue-events mt-3" aria-label="Notification history">
      {data?.notices.map(({event,state,dueAt,attempts},index)=><li key={event+':'+dueAt+':'+index}>
        {labels[event] ?? event} · {state==='recorded' ? 'recorded in app' : state} · {date(dueAt)}
        {attempts > 1 && ' · '+attempts+' attempts'}
      </li>)}
    </ul>}
  </section>
}

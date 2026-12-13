import { useEffect, useState, type FormEvent } from 'react'
import { Button } from './components'
import { ApiFailure, call, describeError, write } from './identity-client'

type VisitKind = 'appointment' | 'queue'
type GuestVisit = {status:string; serviceName?:string; token?:number; start?:number; queuePassId?:string;
  estimate?:{min:number;max:number}|null}

export function GuestExchange({ kind, id }: { kind:VisitKind; id:string }) {
  const path=`/guest-access/${kind}/${encodeURIComponent(id)}`
  const secure=location.protocol==='https:' && location.hostname==='localhost'
  const [legacy,setLegacy]=useState(()=>new URLSearchParams(location.hash.slice(1)).get('key') ?? '')
  const [visit,setVisit]=useState<GuestVisit>()
  const [linked,setLinked]=useState<GuestVisit>()
  const [error,setError]=useState('')
  const [notice,setNotice]=useState('')
  const [busy,setBusy]=useState(false)
  const [ready,setReady]=useState(false)

  useEffect(()=>{
    if(!secure) return
    const controller=new AbortController()
    void call<GuestVisit>(path,{signal:controller.signal}).then(value=>{
      if(controller.signal.aborted) return
      if(location.hash) history.replaceState(history.state,'',location.pathname)
      setLegacy('');setVisit(value);setReady(true)
    }).catch(reason=>{
      if(controller.signal.aborted) return
      if(!(reason instanceof ApiFailure && reason.status===404)) setError(describeError(reason))
      setReady(true)
    })
    return ()=>controller.abort()
  },[path,secure])

  async function perform(task:()=>Promise<void>) {
    if(busy) return
    setBusy(true);setError('');setNotice('')
    try {await task()}
    catch(reason) {
      if(reason instanceof ApiFailure && reason.status===404) {
        setVisit(undefined);setLinked(undefined);setError('This visit session, link or exchange code is unavailable. Reopen the original private link to try again.')
      } else setError(describeError(reason))
    } finally {setBusy(false)}
  }

  function exchange(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields=new FormData(event.currentTarget)
    const key=String(fields.get('key') ?? '').trim()
    const issueProof=String(fields.get('issueProof') ?? '').trim()
    const exchangeProof=String(fields.get('exchangeProof') ?? '').trim()
    void perform(async()=>{
      const {exchange}=await write<{exchange:string}>(path+'/issue',{},'POST',{
        [kind==='appointment'?'X-Booking-Key':'X-Queue-Key']:key,'X-Admission-Proof':issueProof})
      await write(path+'/exchange',{exchange},'POST',{'X-Admission-Proof':exchangeProof})
      history.replaceState(history.state,'',location.pathname)
      setLegacy('');setVisit(await call<GuestVisit>(path));setNotice('Private visit session opened on this device.')
    })
  }

  return <section className="panel booking" aria-labelledby="secure-visit-heading">
    <h1 className="booking-heading" id="secure-visit-heading">Secure {kind==='appointment'?'appointment':'queue'} access</h1>
    {!secure && <p>The secure guest review is available only on the isolated HTTPS localhost candidate.</p>}
    {secure && !ready && <p role="status">Checking visit access…</p>}
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {secure && ready && !visit && <form className="booking-form" onSubmit={exchange} autoComplete="off">
      <p>Use the original visit credential to open this visit on this device. Opening it here revokes the previous device session for this visit.</p>
      <label className="phase-field">Original visit credential<input className="ui-input" name="key" type="password" defaultValue={legacy} required maxLength={43} /></label>
      <label className="phase-field">Issue admission proof<input className="ui-input" name="issueProof" type="password" required maxLength={2048} /></label>
      <label className="phase-field">Exchange admission proof<input className="ui-input" name="exchangeProof" type="password" required maxLength={2048} /></label>
      <Button disabled={busy}>Open private visit</Button>
      <p>If both your original credential and device session are lost, contact the business. A recovery channel must be verified before access can be restored.</p>
    </form>}
    {visit && <div className="booking-form">
      <p>{visit.serviceName} · {visit.status}{visit.token != null && <> · Token {visit.token}</>}</p>
      {visit.start!=null && <p>Appointment time {new Date(visit.start).toLocaleString()}</p>}
      {visit.estimate && <p>Estimated wait {visit.estimate.min}–{visit.estimate.max} minutes</p>}
      {linked && <p role="status">Queue token {linked.token} · {linked.status}{linked.estimate && <> · Estimated wait {linked.estimate.min}–{linked.estimate.max} minutes</>}</p>}
      {visit.queuePassId && <Button disabled={busy} onClick={()=>void perform(async()=>{
        setLinked(await call<GuestVisit>(path+'/queue/'+encodeURIComponent(visit.queuePassId!)))
      })}>Check linked queue</Button>}
      {kind==='appointment' && ['confirmed','pending'].includes(visit.status) && <details>
        <summary>Change appointment</summary>
        <form className="booking-form" onSubmit={event=>{
          event.preventDefault()
          const value=String(new FormData(event.currentTarget).get('time') ?? '')
          void perform(async()=>{setVisit(await write(path,{operation:'reschedule',start:Date.parse(value+'Z')}));setNotice('Appointment rescheduled.')})
        }}>
          <label className="phase-field">New appointment time (UTC)<input className="ui-input" type="datetime-local" name="time" required /></label>
          <Button disabled={busy}>Confirm reschedule</Button>
        </form>
        <Button disabled={busy} onClick={()=>{
          if(window.confirm('Cancel this appointment?')) void perform(async()=>{setVisit(await write(path,{operation:'cancel'}));setNotice('Appointment cancelled.')})
        }}>Cancel appointment</Button>
      </details>}
      <Button disabled={busy} onClick={()=>void perform(async()=>{setVisit(await call<GuestVisit>(path))})}>Refresh visit</Button>
      <Button disabled={busy} onClick={()=>void perform(async()=>{
        await write(path+'/revoke',{});setVisit(undefined);setLinked(undefined);setNotice('Private visit session revoked on this device.')
      })}>Revoke device access</Button>
    </div>}
  </section>
}

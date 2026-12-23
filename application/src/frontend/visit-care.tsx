import { useState } from 'react'
import { Button } from './components'
import { call, describeError, write } from './identity-client'

type Followup={id:string;revision:number;state:string;dueAt:number}
type Care={followup:Followup[];reviewAvailable?:boolean;reviewDestinationRevision?:number;rebook?:{slug:string;branch:string;service:string}|null}
export type RebookingAuthority={historyVisit:string;historyProof:string}|{historyVisit:string;grant:string}
export const rebookingKey=(slug:string)=>'samayvo:rebooking:'+slug

export function VisitCare({path,timeZone,secret}:{path:string;timeZone:string;secret?:string}) {
  const [data,setData]=useState<Care>()
  const [busy,setBusy]=useState(false)
  const [message,setMessage]=useState('')
  const headers=secret?{'X-Booking-Key':secret}:undefined
  const dates=new Intl.DateTimeFormat(undefined,{timeZone,dateStyle:'medium',timeStyle:'short'})
  async function run(operation?:Record<string,unknown>) {
    setBusy(true);setMessage('')
    try{
      if(operation?.operation==='review-open') {
        const {destination}=await write<{destination:string}>(path,operation,'POST',headers)
        window.location.assign(destination)
        return
      }
      if(operation) await write(path,operation,'POST',headers)
      if(secret) setData(await call<Care>(path,{headers}))
      else setData({followup:await call<Followup[]>(path)})
      if(operation) setMessage('Follow-up preferences updated.')
    } catch(error){setMessage(describeError(error))}
    finally{setBusy(false)}
  }
  return <details className="mt-3" onToggle={event=>{if(event.currentTarget.open&&!busy&&!data)void run()}}>
    <summary>Follow-up and feedback</summary>
    {message && <p role="status">{message}</p>}
    {busy && <p role="status">Updating visit follow-up…</p>}
    {data && <div className="booking-form">
      {data.followup.length===0 && <p>No follow-up is recorded.</p>}
      {!secret && <>
        <form className="booking-form" onSubmit={event=>{
          event.preventDefault()
          const date=String(new FormData(event.currentTarget).get('date')??'')
          void run({operation:'draft',dueAt:Date.parse(date+'T12:00:00Z')})
        }}>
          <label>Follow-up date (12:00 UTC) <input name="date" type="date" required className="ui-input" /></label>
          <Button type="submit" disabled={busy}>Draft administrative follow-up</Button>
        </form>
        <div className="booking-actions">
          <Button disabled={busy} onClick={()=>void run({operation:'review-policy',enabled:true})}>Enable neutral review invitations for this branch</Button>
          <Button disabled={busy} onClick={()=>void run({operation:'review-policy',enabled:false})}>Disable branch review invitations</Button>
        </div>
      </>}
      {data.followup.map(plan=><div key={plan.id} className="booking-notice">
        <p>{dates.format(plan.dueAt)} · {plan.state}</p>
        {secret && plan.state==='due' && <div className="booking-actions">
          <Button disabled={busy} onClick={()=>void run({...plan,operation:'accepted'})}>Accept follow-up</Button>
          <Button disabled={busy} onClick={()=>void run({...plan,operation:'declined'})}>Decline follow-up</Button>
        </div>}
        {!secret && plan.state==='draft' && <Button disabled={busy} onClick={()=>void run({...plan,operation:'authorize'})}>Authorize follow-up</Button>}
        {!secret && ['draft','authorized','due'].includes(plan.state) && <Button disabled={busy} onClick={()=>void run({...plan,operation:'revoke'})}>Revoke follow-up</Button>}
      </div>)}
      {data.rebook && <div className="booking-actions">
        <a href={'/profile/'+encodeURIComponent(data.rebook.slug)+'?'+new URLSearchParams({
          mode:'booking',branch:data.rebook.branch,service:data.rebook.service,rebook:'1'})}>Check availability for a new visit</a>
        {secret && <Button onClick={()=>{
          const target=data.rebook
          const historyVisit=path.split('/').at(-2)
          if(!target || !historyVisit) return
          const authority:RebookingAuthority={historyVisit,historyProof:secret}
          sessionStorage.setItem(rebookingKey(target.slug),JSON.stringify(authority))
          location.assign('/profile/'+encodeURIComponent(target.slug)+'?'+new URLSearchParams({
            mode:'booking',branch:target.branch,service:target.service,rebook:'verified',
          }))
        }}>Rebook from this verified visit</Button>}
      </div>}
      {data.reviewAvailable && <div className="booking-notice"><p>You can share an honest review of this visit.</p>
        {data.reviewDestinationRevision && <Button disabled={busy} onClick={()=>void run({
          operation:'review-open',revision:data.reviewDestinationRevision})}>Open approved review page</Button>}
        <Button disabled={busy} onClick={()=>void run({operation:'review-opt-out'})}>Hide review invitation</Button></div>}
    </div>}
  </details>
}

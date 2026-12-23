import { useState } from 'react'
import { branchTimeCandidates } from '../domain/availability'
import { Button } from './components'
import { call, describeError, write } from './identity-client'
import { rebookingKey, type RebookingAuthority } from './visit-care'

type Visit={id:string;branchId:string;slug:string;serviceId:string;service:string;zone:string;start:number;version:number;
  status:string;mayCancel:number;mayReschedule:number;rebookGrant?:string}
type Slot={start:number;staffId:string}
type Review={visit:Visit;operation:'cancel'|'reschedule';slot?:Slot;action:string}
const path='/account/family-appointments'
const date=(value:number,zone:string)=>new Intl.DateTimeFormat(undefined,{timeZone:zone,dateStyle:'medium',timeStyle:'short'}).format(value)

export function FamilyAppointments() {
  const [visits,setVisits]=useState<Visit[]>()
  const [review,setReview]=useState<Review>()
  const [options,setOptions]=useState<{visit:Visit;slots:Slot[]}>()
  const [status,setStatus]=useState('')
  const [busy,setBusy]=useState(false)
  async function act(work:()=>Promise<void>) {
    setBusy(true);setStatus('')
    try{await work()}catch(error){setStatus(describeError(error))}finally{setBusy(false)}
  }
  async function load(){setVisits(await call<Visit[]>(path))}
  async function inspect(visit:Visit,operation:Review['operation'],slot?:Slot) {
    const {action}=await write<{action:string}>(path+'/'+visit.id+'/review',{operation,revision:visit.version,...slot})
    setReview({visit,operation,slot,action})
  }
  return <section className="panel booking-form" aria-labelledby="family-visit-heading">
    <h2 className="phase-section-heading" id="family-visit-heading">Authorized family appointments</h2>
    <Button disabled={busy} onClick={()=>void act(load)}>Load family appointments</Button>
    {status && <p role="status">{status}</p>}
    {visits?.length===0 && <p>No appointments under an active family grant.</p>}
    {visits?.map(visit=><div className="booking-form" key={visit.id}>
      <p>{visit.service} · {date(visit.start,visit.zone)} · {visit.status}</p>
      {visit.rebookGrant && <Button disabled={busy} onClick={()=>{
        if(!visit.rebookGrant) return
        const authority:RebookingAuthority={historyVisit:visit.id,grant:visit.rebookGrant}
        sessionStorage.setItem(rebookingKey(visit.slug),JSON.stringify(authority))
        location.assign('/profile/'+encodeURIComponent(visit.slug)+'?'+new URLSearchParams({
          mode:'booking',branch:visit.branchId,service:visit.serviceId,rebook:'verified',
        }))
      }}>Rebook for this family beneficiary</Button>}
      {['pending','confirmed'].includes(visit.status) && <>
        {visit.mayCancel===1 && <Button disabled={busy} onClick={()=>void act(()=>inspect(visit,'cancel'))}>Review family cancellation</Button>}
        {visit.mayReschedule===1 && <form className="booking-form" onSubmit={event=>{
          event.preventDefault()
          const day=String(new FormData(event.currentTarget).get('date'))
          const [start]=branchTimeCandidates(day+'T00:00',visit.zone)
          if(start===undefined){setStatus('Choose a date with an unambiguous start.');return}
          const search=new URLSearchParams({branchId:visit.branchId,serviceId:visit.serviceId,from:String(start),to:String(start+86400000)})
          void act(async()=>{
            const result=await call<{slots:Slot[]}>('/public/'+encodeURIComponent(visit.slug)+'/booking/slots?'+search)
            setOptions({visit,slots:result.slots})
          })
        }}>
          <label>Replacement date in {visit.zone} <input className="ui-input" type="date" name="date" required /></label>
          <Button type="submit" disabled={busy}>Check current replacement times</Button>
        </form>}
      </>}
      {options?.visit.id===visit.id && (options.slots.length===0?<p>No available times.</p>:
        <ul className="phase-rows">{options.slots.map(slot=><li key={slot.start+'-'+slot.staffId}>
          <Button disabled={busy} onClick={()=>void act(()=>inspect(visit,'reschedule',slot))}>{date(slot.start,visit.zone)}</Button>
        </li>)}</ul>)}
    </div>)}
    {review && <div className="booking-notice" role="status">
      <p>{review.operation==='cancel'?'Cancel':'Reschedule'} {review.visit.service} · {date(review.visit.start,review.visit.zone)}</p>
      {review.slot && <p>New time {date(review.slot.start,review.visit.zone)}</p>}
      <Button disabled={busy} onClick={()=>setReview(undefined)}>Discard review</Button>
      <Button disabled={busy} onClick={()=>void act(async()=>{
        await write(path+'/'+review.visit.id+'/confirm',{operation:review.operation,revision:review.visit.version,action:review.action,...review.slot})
        setReview(undefined);setOptions(undefined);await load();setStatus('Family appointment updated.')
      })}>Confirm family appointment change</Button>
    </div>}
  </section>
}

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Button, Message } from './components'
import { call, describeError, write } from './identity-client'

interface Desk {
  settings: { allocation: string; suggestPublic: number } | null
  resources: { id: string; label: string; kind: string; active: number; nextReservedAt: number | null }[]
  requirements: { serviceId: string; resourceId: string }[]
  groups: { id: string; start: number; status: string; version: number; capacity: number; remaining: number }[]
  nextResource?: string
}
type Command = { operation: string; [field:string]: string | number | boolean }

function Field({ label, name, type = 'text' }: { label: string; name: string; type?: string }) {
  return <label className="booking-field"><span>{label}</span><input className="ui-input" name={name} type={type} required /></label>
}

export function AdvancedScheduling({ endpoint, branches }: { endpoint: string; branches: { id:string;name:string }[] }) {
  const [open, setOpen] = useState(false)
  const [branch, setBranch] = useState('')
  const [desk, setDesk] = useState<Desk>()
  const [revision, refresh] = useState(0)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef<{ fingerprint: string; key: string }>(undefined)
  const path=endpoint+'/scheduling/'+encodeURIComponent(branch)
  useEffect(() => {
    if (!open || !branch) return
    const controller=new AbortController()
    void call<Desk>(path,{signal:controller.signal}).then(result=>{
      if (!controller.signal.aborted) setDesk(result)
    }).catch(error=>{ if(!controller.signal.aborted) setNotice(describeError(error)) })
    return ()=>controller.abort()
  },[open,branch,path,revision])

  async function send(command: Command, group = false) {
    if (busy) return
    setBusy(true)
    setNotice('')
    try {
      if (group && command.operation==='register') {
        const fingerprint=JSON.stringify([path,command])
        if (pending.current?.fingerprint!==fingerprint) pending.current={fingerprint,key:crypto.randomUUID()}
      }
      const headers=group && command.operation==='register' && pending.current ? {'Idempotency-Key':pending.current.key} : undefined
      const result=await write<{seatId?:string}|undefined>(path+(group?'/groups':''),command,'POST',headers)
      if (headers) pending.current=undefined
      setNotice(result?.seatId ? 'Participant registered. Seat reference: '+result.seatId : 'Scheduling updated.')
      refresh(value=>value+1)
    } catch(error) { setNotice(describeError(error)) }
    finally { setBusy(false) }
  }
  function submit(event: FormEvent<HTMLFormElement>, operation: string, group = false) {
    event.preventDefault()
    const data=new FormData(event.currentTarget)
    const command:Command={operation}
    for (const [name,value] of data) if (typeof value==='string') command[name]=name==='capacity' ? Number(value) : value
    if (operation==='settings') command.suggestPublic=data.has('suggestPublic')
    if (operation==='dependent.grant') command.expiresAt=Date.parse(String(data.get('expiresAt')))
    void send(command,group)
  }

  return <section className="panel booking-list" aria-label="Advanced scheduling">
    <Button type="button" aria-expanded={open} onClick={()=>setOpen(value=>!value)}>Advanced scheduling</Button>
    {open && <>
      <label className="booking-field"><span>Scheduling branch</span>
        <select className="ui-input" value={branch} onChange={event=>{setBranch(event.target.value);setDesk(undefined);setNotice('')}}>
          <option value="">Choose a branch</option>
          {branches.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>
      {notice && <Message>{notice}</Message>}
      {branch && !desk && !notice && <p role="status">Loading scheduling configuration…</p>}
      {desk && <>
        <form className="booking-actions" key={branch+revision} onSubmit={event=>submit(event,'settings')}>
          <label className="booking-field"><span>Provider allocation</span>
            <select name="allocation" className="ui-input" defaultValue={desk.settings?.allocation??'selected'}>
              <option value="selected">Select a provider</option><option value="next">Next available</option>
              <option value="round-robin">Round robin</option><option value="workload">Workload aware</option>
            </select>
          </label>
          <label><input type="checkbox" name="suggestPublic" defaultChecked={Boolean(desk.settings?.suggestPublic)} /> Suggest this branch to customers</label>
          <Button disabled={busy} type="submit">Save allocation settings</Button>
        </form>
        {desk.settings && <>
          <h3>Shared resources</h3>
          <form className="booking-actions" onSubmit={event=>submit(event,'resource.create')}>
            <Field label="Resource reference" name="resourceId" /><Field label="Resource name" name="label" />
            <Field label="Resource type" name="kind" /><Button disabled={busy} type="submit">Add resource</Button>
          </form>
          <form className="booking-actions" onSubmit={event=>submit(event,'resource.share')}>
            <Field label="Shared resource reference" name="resourceId" /><Field label="Source branch reference" name="sourceBranchId" />
            <Button disabled={busy} type="submit">Share resource with this branch</Button>
          </form>
          <ul>{desk.resources.map(resource=><li key={resource.id}>{resource.label} · {resource.kind} · {resource.id}
            {resource.nextReservedAt != null && <> · Next reservation {new Date(resource.nextReservedAt).toISOString().slice(0,16).replace('T',' ')} UTC</>}{' '}
            <Button type="button" disabled={busy} onClick={()=>void send({operation:resource.active?'resource.retire':'resource.activate',resourceId:resource.id})}>
              {resource.active?'Retire':'Activate'} {resource.label}
            </Button></li>)}</ul>
          {desk.nextResource && <Button type="button" disabled={busy} onClick={()=>{
            setBusy(true)
            void call<Desk>(path+'?cursor='+encodeURIComponent(desk.nextResource!))
              .then(result=>setDesk(previous=>previous ? {...result,resources:[...previous.resources,...result.resources]} : result))
              .catch(error=>setNotice(describeError(error))).finally(()=>setBusy(false))
          }}>Load more resources</Button>}
          <form className="booking-actions" onSubmit={event=>submit(event,'requirement.add')}>
            <Field label="Service reference" name="serviceId" /><Field label="Required resource reference" name="resourceId" />
            <Button disabled={busy} type="submit">Require resource for service</Button>
          </form>
          <ul>{desk.requirements.map(item=><li key={item.serviceId+':'+item.resourceId}>{item.serviceId} · {item.resourceId}{' '}
            <Button type="button" disabled={busy} onClick={()=>void send({operation:'requirement.remove',...item})}>Remove requirement</Button>
          </li>)}</ul>
          <form className="booking-actions" onSubmit={event=>submit(event,'resource.reassign')}>
            <Field label="Appointment reference" name="appointmentId" /><Field label="Current resource reference" name="originalId" />
            <Field label="Replacement resource reference" name="replacementId" /><Field label="Reassignment reason" name="reason" />
            <Button disabled={busy} type="submit">Reassign resource</Button>
          </form>
          <details><summary>Dependent booking grants</summary>
            <form className="booking-actions" onSubmit={event=>submit(event,'dependent.grant')}>
              <Field label="Grant reference" name="grantId" /><Field label="Authorized account reference" name="actorId" />
              <Field label="Beneficiary reference" name="beneficiaryId" /><Field label="Access expiry" name="expiresAt" type="datetime-local" />
              <Button disabled={busy} type="submit">Grant booking access</Button>
            </form>
            <form className="booking-actions" onSubmit={event=>submit(event,'dependent.revoke')}>
              <Field label="Reference to revoke" name="grantId" /><Button disabled={busy} type="submit">Revoke booking access</Button>
            </form>
          </details>
          <h3>Group occurrences</h3>
          <ul>{desk.groups.map(group=><li key={group.id}>{new Date(group.start).toLocaleString()} · {group.status} · {group.remaining} of {group.capacity} seats remaining · {group.id}
            {['pending','confirmed'].includes(group.status) && <details><summary>Cancel this occurrence</summary>
              <Button type="button" disabled={busy} onClick={()=>{
                setBusy(true)
                void write(endpoint+'/appointments/'+encodeURIComponent(group.id),{operation:'cancel',version:group.version})
                  .then(()=>{setNotice('Group cancelled.');refresh(value=>value+1)})
                  .catch(error=>setNotice(describeError(error))).finally(()=>setBusy(false))
              }}>Confirm group cancellation</Button>
            </details>}
          </li>)}</ul>
          <form className="booking-actions" onSubmit={event=>submit(event,'capacity',true)}>
            <Field label="Occurrence reference" name="appointmentId" /><Field label="Maximum seats" name="capacity" type="number" />
            <Button disabled={busy} type="submit">Update capacity</Button>
          </form>
          <form className="booking-actions" onSubmit={event=>submit(event,'register',true)}>
            <Field label="Occurrence reference" name="appointmentId" /><Field label="Participant reference" name="participantKey" />
            <Button disabled={busy} type="submit">Register participant</Button>
          </form>
          <form className="booking-actions" onSubmit={event=>submit(event,'cancel-seat',true)}>
            <Field label="Occurrence reference" name="appointmentId" /><Field label="Seat reference" name="seatId" />
            <Button disabled={busy} type="submit">Cancel seat</Button>
          </form>
        </>}
      </>}
    </>}
  </section>
}

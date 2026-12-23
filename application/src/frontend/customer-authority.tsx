import { useState } from 'react'
import { Button } from './components'
import { call, describeError, write } from './identity-client'

type Candidate={id:string;name:string;version:number;sourceVersion:number}
type Invitation={id:string;actorId:string;beneficiaryId:string;state:string}
type Member={userId:string;loginName:string}
type Retention={days:number;held:boolean;expiredCount:number;eligibleCount:number;limit:number}

export function CustomerAuthority({business,customer,branches,onMerged}:{business:string;customer:string
  branches:{id:string;name:string}[];onMerged:(id:string)=>void}) {
  const base='/workspaces/'+encodeURIComponent(business)
  const profile=base+'/customers/'+encodeURIComponent(customer)
  const [branch,setBranch]=useState('')
  const [matches,setMatches]=useState<Candidate[]>()
  const [invites,setInvites]=useState<Invitation[]>()
  const [members,setMembers]=useState<Member[]>([])
  const [selected,setSelected]=useState('')
  const [code,setCode]=useState('')
  const [message,setMessage]=useState('')
  const [busy,setBusy]=useState(false)
  const [retention,setRetention]=useState<Retention>()
  const path=base+'/family/'+encodeURIComponent(branch)
  const retentionPath=base+'/retention/'+encodeURIComponent(branch)
  async function perform(operation:()=>Promise<void>) {
    setBusy(true);setMessage('')
    try{await operation()}catch(error){setMessage(describeError(error))}finally{setBusy(false)}
  }
  async function loadFamily() {
    const [items,roster]=await Promise.all([call<Invitation[]>(path),call<{members:Member[]}>(base+'/roster')])
    setInvites(items.filter(item=>item.beneficiaryId===customer));setMembers(roster.members)
  }
  return <details className="mt-4"><summary>Duplicate review and family invitations</summary>
    <div className="phase-form">
      <label>Review branch <select className="ui-input" value={branch} onChange={event=>{
        setBranch(event.target.value);setMatches(undefined);setInvites(undefined);setCode('');setSelected('');setRetention(undefined)
      }}><option value="">Select a branch</option>{branches.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <div className="booking-actions">
        <Button disabled={!branch||busy} onClick={()=>void perform(async()=>setMatches(await call<Candidate[]>(profile+'/duplicates/'+encodeURIComponent(branch))))}>Find possible duplicates</Button>
        <Button disabled={!branch||busy} onClick={()=>void perform(loadFamily)}>Load family invitations</Button>
        <Button disabled={!branch||busy} onClick={()=>void perform(async()=>setRetention(await call<Retention>(retentionPath)))}>Preview retention</Button>
      </div>
      {message && <p role="status">{message}</p>}
      {retention && <form key={JSON.stringify(retention)} className="phase-form" onSubmit={event=>{
        event.preventDefault()
        const form=new FormData(event.currentTarget)
        void perform(async()=>setRetention(await write<Retention>(retentionPath,{days:Number(form.get('days')),held:form.has('hold')})))
      }}>
        <p>{retention.expiredCount} expired review drafts in this preview · {retention.eligibleCount} eligible</p>
        <label>Minimum retention days <input name="days" type="number" min={1} max={365} defaultValue={retention.days} required className="ui-input" /></label>
        <label><input name="hold" type="checkbox" defaultChecked={retention.held} /> Hold all records</label>
        <Button type="submit" disabled={busy}>Save retention settings</Button>
      </form>}
      {matches?.length===0 && <p>No same-branch contact matches.</p>}
      {matches?.map(item=><div key={item.id}><p>{item.name} · Matching normalized contact</p>
        {selected===item.id ?
          <Button disabled={busy} onClick={()=>void perform(async()=>{
            await write(profile+'/merge',{operation:'merge',confirmed:true,targetId:item.id,branchId:branch,
              sourceVersion:item.sourceVersion,targetVersion:item.version})
            onMerged(item.id)
          })}>Confirm reviewed merge</Button> :
          <Button onClick={()=>setSelected(item.id)}>Review this match</Button>}
      </div>)}
      {invites && <>
        <form className="phase-form" onSubmit={event=>{
          event.preventDefault()
          const form=new FormData(event.currentTarget)
          void perform(async()=>{
            const result=await write<{code:string}>(path,{operation:'invite',actorId:form.get('actor'),
              beneficiaryId:customer,hours:Number(form.get('hours'))})
            setCode(result.code)
            await loadFamily()
          })
        }}>
          <label>Booking delegate <select className="ui-input" name="actor" required><option value="">Select a member</option>
            {members.map(item=><option key={item.userId} value={item.userId}>{item.loginName}</option>)}</select></label>
          <label>Expiry in hours <input name="hours" type="number" defaultValue={24} min={1} max={168} required className="ui-input" /></label>
          <Button type="submit" disabled={busy}>Create booking invitation</Button>
        </form>
        {code && <p className="booking-notice break-all">Share this code privately with the beneficiary for use on their appointment pass. <code>{code}</code></p>}
        {invites.map(item=><div key={item.id}><p>{members.find(person=>person.userId===item.actorId)?.loginName ?? 'Workspace member'} · {item.state}</p>
          {['active','invited'].includes(item.state) && <Button disabled={busy} onClick={()=>void perform(async()=>{
            await write(path,{operation:'revoke',invitationId:item.id});await loadFamily()
          })}>Revoke booking invitation</Button>}
        </div>)}
      </>}
    </div>
  </details>
}

export function FamilyInvitationResponse({path,secret}:{path:string;secret:string}) {
  const [status,setStatus]=useState('')
  const [busy,setBusy]=useState(false)
  return <details className="mt-3"><summary>Family booking invitation</summary>
    <form className="booking-form" onSubmit={event=>{
      event.preventDefault()
      const submitter=(event.nativeEvent as SubmitEvent).submitter
      const form=new FormData(event.currentTarget,submitter)
      setBusy(true)
      void write<{state:string}>(path,{code:form.get('code'),accept:form.get('decision')==='accept'},'POST',{'X-Booking-Key':secret})
        .then(result=>setStatus(result.state==='active'?'Limited booking permission approved.':'Booking invitation declined.'))
        .catch(error=>setStatus(describeError(error))).finally(()=>setBusy(false))
    }}>
      <label>Invitation code <input name="code" className="ui-input" autoComplete="off" required /></label>
      <div className="booking-actions">
        <Button type="submit" name="decision" value="accept" disabled={busy}>Accept booking permission</Button>
        <Button type="submit" name="decision" value="decline" disabled={busy}>Decline invitation</Button>
      </div>
      {status && <p role="status">{status}</p>}
    </form>
  </details>
}

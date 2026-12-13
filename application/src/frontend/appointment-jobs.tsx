import { useEffect,useState } from 'react'
import { Button } from './components'
import { call,describeError,write } from './identity-client'

interface Policy {noShow:number;waitlist:number}
export function AppointmentJobs({path}:{path:string}) {
  const [policy,setPolicy]=useState<Policy>()
  const [feedback,setFeedback]=useState('')
  const [busy,setBusy]=useState(false)
  useEffect(()=>{
    const abort=new AbortController()
    void call<Policy>(path,{signal:abort.signal}).then(result=>{
      if(!abort.signal.aborted)setPolicy(result)
    }).catch((error:unknown)=>{if(!abort.signal.aborted)setFeedback(describeError(error))})
    return ()=>abort.abort()
  },[path])

  async function save(data:FormData) {
    setBusy(true);setFeedback('')
    try {
      setPolicy(await write<Policy>(path,{noShow:data.has('noShow'),waitlist:data.has('waitlist')},'PUT'))
      setFeedback('Local job policy saved.')
    } catch(error) {setFeedback(describeError(error))}
    finally {setBusy(false)}
  }
  async function run() {
    if(!window.confirm('Run the enabled jobs for this branch?'))return
    setBusy(true);setFeedback('')
    try {
      const result=await write<{processed:boolean;noShowCandidates:number}>(path)
      setFeedback(result.processed?'Job run recorded. Refresh the appointment list to see any changes.':'No enabled jobs have work.')
    } catch(error) {setFeedback(describeError(error))}
    finally {setBusy(false)}
  }
  return <div className="mt-3">
    <h3 className="booking-subhead">Local appointment jobs</h3>
    <p className="muted">Jobs run when an authorised operator starts them. Waitlist offers appear on private passes and do not reserve the slot.</p>
    {feedback && <p role="status">{feedback}</p>}
    {policy && <form key={policy.noShow+':'+policy.waitlist} className="booking-form" onSubmit={event=>{
      event.preventDefault();void save(new FormData(event.currentTarget))
    }}>
      <label className="check"><input type="checkbox" name="noShow" defaultChecked={policy.noShow===1} /> Mark missed confirmed appointments after the arrival window</label>
      <label className="check"><input type="checkbox" name="waitlist" defaultChecked={policy.waitlist===1} /> Offer a cancelled slot to an eligible waitlist customer</label>
      <div className="phase-actions"><Button disabled={busy}>Save job policy</Button>
        <Button type="button" disabled={busy||!(policy.noShow||policy.waitlist)} onClick={()=>void run()}>Run local appointment jobs</Button></div>
    </form>}
  </div>
}

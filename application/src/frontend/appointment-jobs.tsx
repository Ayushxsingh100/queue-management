import { useEffect,useState } from 'react'
import { Button } from './components'
import { call,describeError,write } from './identity-client'

interface Policy {noShow:number;waitlist:number;reminder24?:number;reminder2?:number;eventInbox?:number}
interface RunRecord {id:string;state:string;reason?:string;attempts:number;dueAt:number;replayOf?:string}
interface RecurringRun {
  capability:string;operation:string;cycle:number;attempts:number;state:string;replayOf:number|null;replayable:number
  unresolvedLegacy?:number;reviewableLegacy?:number
}
export function AppointmentJobs({path}:{path:string}) {
  const [policy,setPolicy]=useState<Policy>()
  const [feedback,setFeedback]=useState('')
  const [busy,setBusy]=useState(false)
  const [runs,setRuns]=useState<RunRecord[]>()
  const [recurring,setRecurring]=useState<RecurringRun[]>()
  const [historyOpen,setHistoryOpen]=useState(false)
  const [loadingHistory,setLoadingHistory]=useState(false)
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
      setPolicy(await write<Policy>(path,{noShow:data.has('noShow'),waitlist:data.has('waitlist'),
        reminder24:data.has('reminder24'),reminder2:data.has('reminder2'),eventInbox:data.has('eventInbox')},'PUT'))
      setFeedback('Local job policy saved.')
    } catch(error) {setFeedback(describeError(error))}
    finally {setBusy(false)}
  }
  async function history() {
    setHistoryOpen(true);setLoadingHistory(true)
    try {
      const [events,cycles]=await Promise.all([call<RunRecord[]>(path+'/history'),call<RecurringRun[]>(path+'/recurring')])
      setRuns(events);setRecurring(cycles)
    }
    catch(error){setFeedback(describeError(error))}
    finally{setLoadingHistory(false)}
  }
  async function replay(jobId:string | RecurringRun) {
    setBusy(true);setFeedback('')
    try {
      if(typeof jobId==='string') await write(path+'/history/replay',{jobId})
      else await write(path+'/recurring/replay',{capability:jobId.capability,cycle:jobId.cycle})
      setFeedback('Linked replay queued.')
      await history()
    } catch(error){setFeedback(describeError(error))}
    finally{setBusy(false)}
  }
  async function reconcile(run:RecurringRun,reason:string) {
    setBusy(true);setFeedback('')
    try {
      await write(path+'/recurring/reconcile',{capability:run.capability,cycle:run.cycle,reason})
      setFeedback('Historical cycle reviewed.')
      await history()
    } catch(error){setFeedback(describeError(error))}
    finally{setBusy(false)}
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
    {policy && <form key={JSON.stringify(policy)} className="booking-form" onSubmit={event=>{
      event.preventDefault();void save(new FormData(event.currentTarget))
    }}>
      <label className="check"><input type="checkbox" name="noShow" defaultChecked={policy.noShow===1} /> Mark missed confirmed appointments after the arrival window</label>
      <label className="check"><input type="checkbox" name="waitlist" defaultChecked={policy.waitlist===1} /> Offer a cancelled slot to an eligible waitlist customer</label>
      <label className="check"><input type="checkbox" name="eventInbox" defaultChecked={policy.eventInbox===1} /> Allow local automation to place appointment events in the native inbox</label>
      <fieldset>
        <legend>Native appointment reminders</legend>
        <label className="check"><input type="checkbox" name="reminder24" defaultChecked={policy.reminder24===1} /> 24 hours before the appointment</label>
        <label className="check"><input type="checkbox" name="reminder2" defaultChecked={policy.reminder2===1} /> 2 hours before the appointment</label>
        {policy.reminder24===undefined && <p className="muted">Saving replaces the one-hour default for this branch.</p>}
      </fieldset>
      <div className="phase-actions"><Button type="submit" disabled={busy}>Save job policy</Button>
        <Button type="button" disabled={busy||!(policy.noShow||policy.waitlist||policy.reminder24!==undefined)} onClick={()=>void run()}>Run local appointment jobs</Button></div>
    </form>}
    {policy && <div className="mt-3">
      <Button type="button" disabled={loadingHistory} onClick={()=>void history()}>{historyOpen?'Refresh execution history':'Execution history'}</Button>
      {loadingHistory && <p role="status">Loading execution history…</p>}
      {historyOpen && runs?.length===0 && recurring?.length===0 && <p className="muted">No completed or failed runs yet.</p>}
      {historyOpen && runs && runs.length>0 && <ul className="queue-events">
        {runs.map(run=><li key={run.id}>
          {run.state.replaceAll('_',' ')} · {run.attempts} attempts{run.reason ? ' · '+run.reason.replaceAll('_',' ') : ''}
          {run.replayOf && ' · Linked replay'}
          {run.state==='dead_letter' && <Button type="button" disabled={busy} onClick={()=>void replay(run.id)}>Queue replay</Button>}
        </li>)}
      </ul>}
      {historyOpen && recurring && recurring.length>0 && <ul className="queue-events" aria-label="Recurring job history">
        {recurring.map(run=><li key={run.capability+':'+run.cycle}>
          {run.operation.replaceAll('-',' ')} · {run.state.replaceAll('_',' ')} · {run.attempts} attempts
          {run.replayOf!==null && ' · Linked replay'}
          {run.unresolvedLegacy===1 && ' · Historical work identity unavailable'}
          {run.replayable===1 && <Button type="button" disabled={busy} onClick={()=>void replay(run)}>Queue recurring job replay</Button>}
          {run.reviewableLegacy===1 && <form className="booking-form" onSubmit={event=>{
            event.preventDefault()
            void reconcile(run,String(new FormData(event.currentTarget).get('reason')??''))
          }}>
            <label>Review note <input className="ui-input" name="reason" required maxLength={160} /></label>
            <Button type="submit" disabled={busy}>Record historical review</Button>
          </form>}
        </li>)}
      </ul>}
    </div>}
  </div>
}

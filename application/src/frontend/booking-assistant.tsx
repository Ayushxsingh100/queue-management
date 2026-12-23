import { useState, type FormEvent } from 'react'
import { businessDate, matchBookingNames, messageLimit, parseBookingRequest, recommendServices, type Preference } from '../domain/booking-assistant'
import { Button } from './components'
import { AssistantVoice } from './assistant-voice'
import { call, describeError, write } from './identity-client'

export interface AssistantBranch { id: string; name: string; timeZone: string; address?: string; hours?: { weekday: number; startMinute: number; endMinute: number }[] }
export interface AssistantService { id: string; name: string; description?: string; categoryName?: string | null; branchIds: string[]; durationMinutes: number; priceMinor?: number; currency?: string; mode?: string; aliases?: string[] }
export interface AssistantStaff { id: string; name: string; branchIds: string[]; serviceIds: string[] }
export interface AssistantSelection {
  branchId: string; serviceId: string; staffId: string; date: string; preference?: Preference
  customerName?: string; contact?: string; notes?: string
}
interface Props {
  branches: AssistantBranch[]; services: AssistantService[]; staff: AssistantStaff[]; zone: string
  submit: (selection: AssistantSelection) => void; busy: boolean; queueLink: string
  conversationPath:string
  onConversation:(value:SavedConversation|undefined)=>void
}
export type SavedConversation={id:string;branchId:string;revision:number;key:string}
type Draft={id:string;branchId:string;revision:number;locale:string;state:string;selection:{intent?:string;date?:string;serviceId?:string;dateIssue?:string};
  handoff?:{id:string;state:string}|null}
const prompts={
  en:{save:'Save conversation',resume:'Resume saved conversation',assist:'Send to reception',consent:'Share this request with reception'},
  hi:{save:'बातचीत सहेजें',resume:'सहेजी गई बातचीत खोलें',assist:'रिसेप्शन को भेजें',consent:'यह अनुरोध रिसेप्शन से साझा करें'},
  hinglish:{save:'Conversation save karein',resume:'Saved conversation kholein',assist:'Reception ko bhejein',consent:'Is request ko reception se share karein'},
}
const dayLabels = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const clock = (minutes: number) => String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0')

export function BookingAssistant({ branches, services, staff, zone, submit, busy, queueLink,conversationPath,onConversation }: Props) {
  const [message, setMessage] = useState('')
  const [request, setRequest] = useState<ReturnType<typeof parseBookingRequest>>()
  const [branch, setBranch] = useState('')
  const [service, setService] = useState('')
  const [employee, setEmployee] = useState('')
  const [date, setDate] = useState('')
  const [customerName, setCustomerName] = useState('')
  const [contact, setContact] = useState('')
  const [notes, setNotes] = useState('')
  const [overrideTime, setOverrideTime] = useState(false)
  const [managementLink, setManagementLink] = useState('')
  const [linkError, setLinkError] = useState('')
  const [recommendations, setRecommendations] = useState<ReturnType<typeof recommendServices>>()
  const [saved,setSaved]=useState<SavedConversation>()
  const [draft,setDraft]=useState<Draft>()
  const [locale,setLocale]=useState<keyof typeof prompts>('en')
  const [consent,setConsent]=useState(false)
  const [dialogueBusy,setDialogueBusy]=useState(false)
  const [dialogueNotice,setDialogueNotice]=useState('')
  const storageKey='samayvo:conversation:'+conversationPath
  const selectedBranch = branches.find(item => item.id === branch)
  const matching = services.filter(item => !branch || item.branchIds.includes(branch))
  const employees = staff.filter(item => item.branchIds.includes(branch) && item.serviceIds.includes(service))
  const inBooking = request?.intent === 'booking' || request?.intent === 'availability'

  async function conversation(operation:'save'|'resume'|'handoff'|'withdraw-handoff') {
    setDialogueBusy(true);setDialogueNotice('')
    try {
      let handle=saved
      if(operation==='resume') {
        const remembered=sessionStorage.getItem(storageKey)
        if(!remembered) {setDialogueNotice('No saved conversation is available in this tab.');return}
        handle=JSON.parse(remembered) as SavedConversation
      }
      if(operation==='save') {
        const selectedBranch=branch || (branches.length===1?branches[0]?.id:'')
        if(!selectedBranch) {setDialogueNotice('Choose a branch before saving.');return}
        if(handle?.branchId!==selectedBranch) {
          const key=btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'')
          const created=await write<Draft>(conversationPath,{branchId:selectedBranch,locale},'POST',{'X-Conversation-Key':key})
          handle={id:created.id,branchId:created.branchId,revision:created.revision,key}
        }
      }
      if(!handle) return
      const headers={'X-Conversation-Key':handle.key},path=conversationPath+'/'+encodeURIComponent(handle.id)
      const result=operation==='resume' ? await call<Draft>(path,{headers}) : await write<Draft>(path,{
        operation:operation==='save'?'message':operation,revision:handle.revision,
        ...(operation==='save'?{message}:operation==='handoff'?{consent}:{requestId:draft?.handoff?.id}),
      },'POST',headers)
      const next={...handle,revision:result.revision}
      setDraft(result);setSaved(next);onConversation(next)
      sessionStorage.setItem(storageKey,JSON.stringify(next))
      if(operation==='resume') {
        setBranch(result.branchId);setService(result.selection.serviceId??'');setDate(result.selection.date??'')
        setEmployee('any')
        setLocale(result.locale as keyof typeof prompts)
        if(result.selection.intent==='booking'||result.selection.intent==='availability')
          setRequest({intent:result.selection.intent,message:'',extracted:{}})
      }
      setDialogueNotice(result.handoff?.state ? 'Reception request '+result.handoff.state+'.' :
        result.selection.dateIssue ? 'Choose an exact date to continue.' : 'Conversation '+result.state+'.')
    } catch(error){setDialogueNotice(describeError(error))}
    finally{setDialogueBusy(false)}
  }

  function interpret(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const result = parseBookingRequest(message, zone)
    setRequest(result); setOverrideTime(false); setLinkError('')
    setBranch(''); setService(''); setEmployee(''); setDate('')
    setRecommendations(undefined)
    if (!result.intent) return
    setCustomerName(result.extracted.customerName ?? '')
    setContact(result.extracted.contact ?? '')
    setNotes(result.extracted.notes ?? '')
    if (result.intent === 'recommend') {
      setRecommendations(recommendServices(message, services))
      return
    }
    const namedBranches = matchBookingNames(result.message, branches, 'branch')
    const matchedServices = matchBookingNames(result.message,
      namedBranches.length === 1 ? services.filter(item => item.branchIds.includes(namedBranches[0]!.id)) : services, 'service')
    const foundService = matchedServices.length === 1 ? matchedServices[0] : undefined
    const eligibleBranches = foundService ? branches.filter(item => foundService.branchIds.includes(item.id)) : branches
    const foundBranch = namedBranches.length === 1 ? namedBranches[0] : namedBranches.length === 0 && eligibleBranches.length === 1 ? eligibleBranches[0] : undefined
    const availableStaff = staff.filter(item => item.branchIds.includes(foundBranch?.id ?? '') && item.serviceIds.includes(foundService?.id ?? ''))
    const foundStaff = matchBookingNames(result.message, availableStaff, 'staff')
    setBranch(foundBranch?.id ?? ''); setService(foundService?.id ?? '')
    setEmployee(foundStaff.length === 1 ? foundStaff[0]!.id : foundStaff.length > 1 || /(?:^| )(with|saath|साथ)(?: |$)/u.test(result.message) ? '' : 'any')
    setDate(result.date ?? '')
  }

  function openManagement(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    let destination: URL
    try { destination = new URL(managementLink, location.origin) } catch { setLinkError('Use the private link from the appointment confirmation.'); return }
    if (destination.origin !== location.origin || !/^\/appointment\/[a-z0-9-]{1,64}$/.test(destination.pathname)
      || !/^[A-Za-z0-9_-]{43}$/.test(new URLSearchParams(destination.hash.slice(1)).get('key') ?? '')) {
      setLinkError('Use a private appointment link from this site.'); return
    }
    const action = request?.intent === 'cancel' ? 'cancel' : 'reschedule'
    location.assign(destination.pathname + '?assistant=' + action + destination.hash)
  }

  return (
    <details aria-label="Booking assistant">
      <summary>Use the booking assistant</summary>
      <div className="booking-form mt-2">
        <p className="muted text-sm">
          Ask about appointments, prices, recommendations or queue status in English, Hindi, or Hinglish. Deterministic local matching prepares your form; you always choose the slot and confirm.
        </p>
        <div className="phase-actions">
          {['Book an appointment', 'Recommend a service', 'Check service price', 'Opening hours', 'Booking policy', 'Walk-in queue'].map(suggestion => (
            <Button type="button" size="compact" key={suggestion} onClick={() => setMessage(suggestion)}>{suggestion}</Button>
          ))}
        </div>
        <form className="booking-form" onSubmit={interpret}>
          <label className="booking-field">
            <span>Your booking request</span>
            <textarea
              className="ui-input"
              value={message}
              maxLength={500}
              rows={2}
              required
              placeholder="Book a haircut with Rahul tomorrow at 11 AM"
              onChange={event => setMessage(event.target.value)}
            />
          </label>
          <div><Button type="submit" variant="primary">Interpret request</Button></div>
        </form>
        <div className="booking-form">
          <label>Conversation language <select className="ui-input" value={locale} onChange={event=>setLocale(event.target.value as keyof typeof prompts)}>
            <option value="en">English</option><option value="hi">हिन्दी</option><option value="hinglish">Hinglish</option>
          </select></label>
          <div className="booking-actions">
            <Button disabled={dialogueBusy||!message.trim()} onClick={()=>void conversation('save')}>{prompts[locale].save}</Button>
            <Button disabled={dialogueBusy} onClick={()=>void conversation('resume')}>{prompts[locale].resume}</Button>
          </div>
          {saved && <label><input type="checkbox" checked={consent} onChange={event=>setConsent(event.target.checked)} /> {prompts[locale].consent}</label>}
          {saved && (draft?.handoff && ['pending','acknowledged'].includes(draft.handoff.state)
            ? <Button disabled={dialogueBusy} onClick={()=>void conversation('withdraw-handoff')}>Withdraw reception request</Button>
            : <Button disabled={dialogueBusy||!consent} onClick={()=>void conversation('handoff')}>{prompts[locale].assist}</Button>)}
          {dialogueNotice && <p role="status">{dialogueNotice}</p>}
        </div>
        <AssistantVoice onTranscript={value => setMessage(value.slice(0, messageLimit))} />
        {request?.issue && (
          <p role="status" className="booking-notice">
            Try a booking, recommendation, availability, price, hours, branch, or queue request using up to {messageLimit} characters.
          </p>
        )}
        {request?.intent === 'recommend' && recommendations && (
          <div className="booking-notice" role="status">
            {recommendations.medicalSafetyBlocked ? <p>{recommendations.disclaimer}</p> :
              recommendations.recommendations.length === 0 ? <p>No published services match those terms or constraints.</p> : (
                <ul className="grid gap-3">
                  {recommendations.recommendations.map(rec => (
                    <li key={rec.service.id} className="grid gap-1">
                      <strong>
                        {rec.service.name} · {rec.service.durationMinutes} minutes ·{' '}
                        {typeof rec.service.priceMinor === 'number' && rec.service.currency
                          ? new Intl.NumberFormat('en-IN', { style: 'currency', currency: rec.service.currency }).format(rec.service.priceMinor / 100)
                          : 'Price unavailable'}
                      </strong>
                      <p className="muted">{rec.reasons.join(' · ')}</p>
                      <div>
                        <Button type="button" size="compact" onClick={() => {
                          const original = services.find(s => s.id === rec.service.id)
                          const eligibleBranch = branches.find(b => original?.branchIds.includes(b.id))
                          setRequest({ intent: 'booking', message: rec.service.name, extracted: {} })
                          setService(rec.service.id)
                          setBranch(eligibleBranch?.id ?? '')
                          setEmployee('any')
                        }}>Select {rec.service.name}</Button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
          </div>
        )}
        {request?.intent === 'policy' && (
          <div className="booking-notice" role="status">
            <p>Use your private appointment link to reschedule or cancel within branch policy, or review published branch contact details below.</p>
            <ul className="mt-2">{branches.map(item => <li key={item.id}><strong>{item.name}</strong>{item.address ? ` · ${item.address}` : ''} ({item.timeZone})</li>)}</ul>
          </div>
        )}
        {(request?.intent === 'cancel' || request?.intent === 'reschedule') && (
          <form className="booking-form" onSubmit={openManagement}>
            <p>Open your private appointment before {request.intent === 'cancel' ? 'cancelling it' : 'choosing a replacement slot'}.</p>
            <label className="booking-field">
              <span>Private appointment link</span>
              <input className="ui-input" value={managementLink} onChange={event => setManagementLink(event.target.value)} type="password" autoComplete="off" required maxLength={300} />
            </label>
            <div><Button type="submit" variant="primary">Open private appointment</Button></div>
            {linkError && <p role="alert">{linkError}</p>}
          </form>
        )}
        {request?.intent === 'queue' && (
          <p className="booking-notice">Walk-in availability depends on the branch’s live queue. <a className="text-link" href={queueLink}>View walk-in options</a></p>
        )}
        {request?.intent === 'price' && (
          <ul className="phase-rows">
            {(service ? services.filter(item => item.id === service) : services).map(item => (
              <li key={item.id}>
                <span>
                  {item.name} · {item.durationMinutes} minutes ·{' '}
                  <strong>
                    {typeof item.priceMinor === 'number' && item.currency
                      ? new Intl.NumberFormat('en-IN', { style: 'currency', currency: item.currency }).format(item.priceMinor / 100)
                      : 'Price unavailable'}
                  </strong>
                </span>
              </li>
            ))}
          </ul>
        )}
        {(request?.intent === 'hours' || request?.intent === 'branch') && (
          <ul className="grid gap-2">
            {(selectedBranch ? [selectedBranch] : branches).map(item => (
              <li key={item.id} className="booking-notice">
                <strong>{item.name}</strong>{item.address && ' · ' + item.address}
                {request.intent === 'hours' && (
                  <>
                    <p className="muted mt-1">Regular branch hours ({item.timeZone}). Check available times for special closures.</p>
                    {item.hours?.length ? (
                      <ul className="mt-2">
                        {item.hours.map((hour, index) => <li key={index}>{dayLabels[hour.weekday]} {clock(hour.startMinute)}–{clock(hour.endMinute)}</li>)}
                      </ul>
                    ) : <p className="muted">Regular hours are unavailable.</p>}
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
        {inBooking && (
          <form className="booking-form" onSubmit={event => {
            event.preventDefault()
            if (branch && service && employee && date) {
              submit({
                branchId: branch, serviceId: service, staffId: employee === 'any' ? '' : employee,
                date, preference: overrideTime ? undefined : request?.preference,
                customerName: customerName.trim() || undefined,
                contact: contact.trim() || undefined,
                notes: notes.trim() || undefined,
              })
            }
          }}>
            {request?.dateIssue && (
              <p role="status" className="booking-notice">
                {request.dateIssue === 'ambiguous' ? '“Kal” can mean yesterday or tomorrow. Select the date you intend.' : 'Select a valid upcoming date.'}
              </p>
            )}
            <div className="booking-grid">
              <label className="booking-field">
                <span>Assistant branch</span>
                <select className="ui-input" required value={branch} onChange={event => {
                  const id = event.target.value
                  setBranch(id); if (!services.some(s => s.id === service && s.branchIds.includes(id))) setService('')
                  setEmployee('any')
                }}>
                  <option value="">Choose a branch</option>
                  {branches.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>
              <label className="booking-field">
                <span>Assistant service</span>
                <select className="ui-input" required value={service} onChange={event => { setService(event.target.value); setEmployee('any') }}>
                  <option value="">Choose a service</option>
                  {matching.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>
              <label className="booking-field">
                <span>Assistant staff preference</span>
                <select className="ui-input" required value={employee} onChange={event => setEmployee(event.target.value)}>
                  <option value="">Choose a staff member or any</option>
                  <option value="any">Any available staff</option>
                  {employees.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>
              <label className="booking-field">
                <span>Assistant date ({zone})</span>
                <input className="ui-input" type="date" value={date} onChange={event => setDate(event.target.value)} min={businessDate(Date.now(), zone)} required />
              </label>
              <label className="booking-field">
                <span>Assistant customer name (optional)</span>
                <input className="ui-input" value={customerName} maxLength={100} onChange={event => setCustomerName(event.target.value)} />
              </label>
              <label className="booking-field">
                <span>Assistant contact (unverified, optional)</span>
                <input className="ui-input" value={contact} maxLength={120} onChange={event => setContact(event.target.value)} />
              </label>
              <label className="booking-field booking-wide">
                <span>Assistant notes (optional)</span>
                <input className="ui-input" value={notes} maxLength={200} onChange={event => setNotes(event.target.value)} />
              </label>
            </div>
            {request?.timeIssue && <p role="status">The requested time is unclear. Choose a time from the actual slots.</p>}
            {request?.preference && (
              <label className="check">
                <input type="checkbox" checked={overrideTime} onChange={event => setOverrideTime(event.target.checked)} /> Ignore the requested time preference
              </label>
            )}
            <div><Button type="submit" variant="primary" disabled={busy}>Find matching times</Button></div>
          </form>
        )}
      </div>
    </details>
  )
}

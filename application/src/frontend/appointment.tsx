import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ArrowRight, CalendarDays, Download, RefreshCw, X } from 'lucide-react'
import { Button, ConfirmDialog, EmptyState, Input, Message, SkeletonRows, Status, type Tone } from './components'
import { ApiFailure, call, describeError, write } from './identity-client'
import { AppointmentCheckInQr } from './queue-qr'
import { VisitNotifications, waitlistEventLabels } from './communications'
import { VisitDocuments } from './visit-documents'
import { rebookingKey, VisitCare, type RebookingAuthority } from './visit-care'
import { GuestHandoff } from './reception-handoffs'
import { FamilyInvitationResponse } from './customer-authority'
import { GuestPayment } from './payment'
import { AppointmentJobs } from './appointment-jobs'
import { AdvancedScheduling } from './advanced-scheduling'
import { BookingAssistant, type AssistantBranch, type AssistantService, type AssistantStaff, type AssistantSelection, type SavedConversation } from './booking-assistant'
import { branchTimeCandidates } from '../domain/availability'
import { timePreferenceDistance } from '../domain/booking-assistant'
import './appointments.css'

interface Branch extends AssistantBranch { businessZone?: string; closures?: string[] }
interface Service extends AssistantService { instructions?: string; hasPhoto?: boolean; questions: string[] }
type Staff = AssistantStaff & {
  designation?: string; specialisations?: string[]; experienceYears?: number
  availabilityStatus?: string; hasPublicPhoto?: boolean
}
interface Catalog { operatingStatus?: string; branches: Branch[]; services: Service[]; staff: Staff[] }
interface Slot { staffId: string; start: number; end: number }
interface Appointment {
  id: string; branchId: string; branchName?: string; staffId: string; staffName?: string; serviceId: string
  serviceName?: string; timeZone?: string; start: number; end: number; customerName?: string; contact?: string
  notes?: string; status: string; version?: number; answers?: string[]; checkedInAt?: number | null
  checkedIn?: boolean; delayMinutes?: number; delayNote?: string
  queuePassId?: string
  checkInWindow?: number | null
  attendanceStatus?: string
}
const dayRange = 86_400_000

function Field({ label, children, className = '' }: { label: string; children: ReactNode; className?: string }) {
  return <label className={'booking-field ' + className}><span>{label}</span>{children}</label>
}

function textStatus(status: string) {
  return status.replace(/[-_]/g, ' ')
}

function apptTone(status: string): Tone {
  switch (status) {
    case 'confirmed':
    case 'completed':
      return 'success'
    case 'checked-in':
    case 'serving':
    case 'called':
      return 'info'
    case 'pending':
    case 'waiting':
      return 'warning'
    case 'cancelled':
    case 'no-show':
      return 'danger'
    default:
      return 'neutral'
  }
}

function bookingError(error: unknown) {
  if (error instanceof ApiFailure) {
    if (error.code === 'availability_choose_provider') return 'Choose a provider to narrow this availability search.'
    if (error.code === 'availability_window_too_busy') return 'Choose a shorter availability window or a specific provider.'
    if (error.status === 409) return 'The selected time or appointment state has changed. Refresh before trying again.'
    if (error.status === 404) return 'This booking or appointment is unavailable.'
    if (error.status === 429) return 'Too many requests. Try again later.'
  }
  return describeError(error)
}

function localDate(now: number, zone: string) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(now))
  const value = (name: string) => parts.find(part => part.type === name)?.value
  return value('year') + '-' + value('month') + '-' + value('day')
}

function localDayBoundary(date: string, zone: string) {
  const reference = Date.parse(date + 'T00:00:00Z')
  let earlier = reference - dayRange
  let later = reference + dayRange
  while (later - earlier > 1000) {
    const middle = Math.floor((earlier + later) / 2000) * 1000
    if (localDate(middle, zone) < date) earlier = middle
    else later = middle
  }
  return later
}

function formattedDate(value: number, timeZone = 'UTC') {
  return new Intl.DateTimeFormat(undefined, { timeZone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
}

function formattedSlot(value: number, timeZone: string) {
  return new Intl.DateTimeFormat(undefined,{timeZone,month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'shortOffset'})
    .format(value)
}

function formattedTimeOnly(value: number, timeZone = 'UTC') {
  return new Intl.DateTimeFormat(undefined, { timeZone, timeStyle: 'short' }).format(new Date(value))
}

function randomKey() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function slotKey(slot: Slot) { return slot.staffId + ':' + slot.start }

function guestHref(id: string, key: string) {
  return '/appointment/' + encodeURIComponent(id) + '#key=' + encodeURIComponent(key)
}

interface BookingSelection { branch?: string; service?: string; rebooking?: boolean; verifiedRebooking?: boolean }
export function BookingForm({ slug, branch, service,rebooking,verifiedRebooking }: BookingSelection & { slug: string }) {
  return (
    <BookForm
      key={slug}
      endpoint={'/public/' + encodeURIComponent(slug) + '/booking'}
      guest
      branch={branch}
      service={service}
      rebooking={rebooking}
      verifiedRebooking={verifiedRebooking}
      historyKey={rebookingKey(slug)}
      assistantQueueLink={'/profile/' + encodeURIComponent(slug) + '?mode=walk-in'}
    />
  )
}

function BookForm({ endpoint, guest, onBooked, assistantQueueLink, allowGroup, rebooking,verifiedRebooking,historyKey,
  branch: initialBranch, service: initialService }:
  BookingSelection & { endpoint: string; guest: boolean; onBooked?: () => void; assistantQueueLink?: string; allowGroup?: boolean;historyKey?:string }) {
  const [catalog, setCatalog] = useState<Catalog>()
  const [branchId, setBranch] = useState('')
  const [serviceId, setService] = useState('')
  const [staffId, setStaff] = useState('')
  const [date, setDate] = useState('')
  const [selected, setSelected] = useState('')
  const [slots, setSlots] = useState<Slot[]>()
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [confirmation, setConfirmation] = useState<{ id: string; key?: string; status?: string; summary?: string }>()
  const [seriesId, setSeriesId] = useState('')
  const [waitlistLink, setWaitlistLink] = useState('')
  const [repeatMode, setRepeatMode] = useState('')
  const [repeatCount, setRepeatCount] = useState('2')
  const [customDates, setCustomDates] = useState('')
  const [confirmSeries, setConfirmSeries] = useState(false)
  const [customerName, setCustomerName] = useState('')
  const [contact, setContact] = useState('')
  const [notes, setNotes] = useState('')
  const [answers, setAnswers] = useState<string[]>([])
  const [advancedEnabled, setAdvancedEnabled] = useState(false)
  const [automaticAvailable, setAutomaticAvailable] = useState(false)
  const [automatic, setAutomatic] = useState(false)
  const [groupCapacity, setGroupCapacity] = useState('')
  const [dependentGrant, setDependentGrant] = useState('')
  const [overrideReason, setOverrideReason] = useState('')
  const [dependents, setDependents] = useState<{id:string;name:string}[]>([])
  const [familyOptions,setFamilyOptions]=useState<{id:string;name:string}[]>([])
  const [conversation,setConversation]=useState<SavedConversation>()
  const [history,setHistory]=useState<RebookingAuthority|undefined>(()=>{
    if(!verifiedRebooking || !historyKey) return
    try {
      const stored=sessionStorage.getItem(historyKey)
      if(stored) return JSON.parse(stored) as RebookingAuthority
    } catch { return undefined }
  })
  const historicalGrant=history && 'grant' in history ? history.grant : undefined
  const currentGrant=historicalGrant??dependentGrant
  const beneficiary = repeatMode ? undefined : (guest?familyOptions:dependents).find(item=>item.id===currentGrant)
  const [alternatives, setAlternatives] = useState<{id:string;name:string;timeZone:string;slots:Slot[]}[]>()
  const [nextBranch, setNextBranch] = useState<string>()
  const [currentWindow, setCurrentWindow] = useState<URLSearchParams>()
  const [nextCursor, setNextCursor] = useState<string>()
  const [editingStep1, setEditingStep1] = useState(false)
  const [reviewing, setReviewing] = useState(false)
  const [secureReview,setSecureReview]=useState(false)
  const [serverReviewed,setServerReviewed]=useState(false)
  const pending = useRef<{ fingerprint: string; key: string; guestKey?: string; review?:string; confirmation?:string;
    conversation?:SavedConversation }>(undefined)
  const confirmationRef = useRef<HTMLDivElement>(null)
  const waitlistFormRef = useRef<HTMLDetailsElement>(null)
  const [assistantWaitlist,setAssistantWaitlist]=useState<AssistantSelection>()
  const statusRef = useRef<HTMLParagraphElement>(null)
  const branch = catalog?.branches.find(item => item.id === branchId)
  const services = catalog?.services.filter(item => item.branchIds.includes(branchId)) ?? []
  const service = services.find(item => item.id === serviceId)
  const staff = catalog?.staff.filter(item => item.branchIds.includes(branchId) && item.serviceIds.includes(serviceId)) ?? []
  const selectedStaff = staff.find(item => item.id === staffId)
  const mediaBase = '/api/v2' + (guest ? endpoint.replace(/\/booking$/, '/media') : endpoint + '/media')
  const selectedSlot = slots?.find(slot => slotKey(slot) === selected)

  useEffect(() => {
    const controller = new AbortController()
    const fetchOptions = { signal: controller.signal }
    const catalogue = guest
      ? call<Catalog>(endpoint + '/catalog', fetchOptions)
      : call<Catalog>(endpoint + '/booking/catalog', fetchOptions)
    void catalogue.then(result => {
      if (controller.signal.aborted) return
      setCatalog(result)
      const preferred = result.services.find(item => item.id === initialService)
      const selectedBranch = result.branches.find(item => item.id === initialBranch) ??
        (!initialBranch ? result.branches.find(item => preferred?.branchIds.includes(item.id)) : undefined)
      if (selectedBranch) {
        setBranch(selectedBranch.id)
        if (preferred?.branchIds.includes(selectedBranch.id)) setService(preferred.id)
      }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setStatus(bookingError(error))
    })
    return () => controller.abort()
  }, [endpoint, guest, initialBranch, initialService])

  useEffect(() => {
    if (confirmation) {
      confirmationRef.current?.focus({ preventScroll: true })
      confirmationRef.current?.scrollIntoView({ behavior: 'auto', block: 'center' })
    }
  }, [confirmation])

  useEffect(()=>{
    if(assistantWaitlist && waitlistFormRef.current) {
      waitlistFormRef.current.open=true
      waitlistFormRef.current.querySelector('summary')?.focus()
    }
  },[assistantWaitlist])

  useEffect(() => {
    if (status) {
      statusRef.current?.focus({ preventScroll: true })
      statusRef.current?.scrollIntoView({ behavior: 'auto', block: 'center' })
    }
  }, [status])

  useEffect(() => {
    if (guest || !branchId) return
    const controller=new AbortController()
    void call<{id:string;name:string}[]>(endpoint+'/scheduling/'+encodeURIComponent(branchId)+'/dependents',{signal:controller.signal})
      .then(options=>{ if(!controller.signal.aborted) setDependents(options) })
      .catch(()=>{ if(!controller.signal.aborted) setDependents([]) })
    return ()=>controller.abort()
  }, [guest,endpoint,branchId])

  useEffect(()=>{
    if(!historicalGrant || !branchId) return
    const controller=new AbortController()
    void call<{id:string;name:string}[]>(endpoint+'/family/'+encodeURIComponent(branchId),{signal:controller.signal})
      .then(items=>{if(!controller.signal.aborted) setFamilyOptions(items)})
      .catch(()=>{if(!controller.signal.aborted) setFamilyOptions([])})
    return ()=>controller.abort()
  },[historicalGrant,branchId,endpoint])

  function resetSlots() {
    setSlots(undefined); setSelected(''); setStatus('')
    setAlternatives(undefined); setNextBranch(undefined); setNextCursor(undefined); setCurrentWindow(undefined)
    setAutomatic(false); setGroupCapacity(''); setDependentGrant(''); setOverrideReason('')
    setEditingStep1(false); setReviewing(false)
  }

  async function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    await loadSlots({ branchId, serviceId, staffId, date })
  }

  async function loadSlots(selection: AssistantSelection) {
    const b = catalog?.branches.find(item => item.id === selection.branchId)
    const s = catalog?.services.find(item => item.id === selection.serviceId && item.branchIds.includes(selection.branchId))
    if (!b || !s || !selection.date || busy) return
    const parsed = Date.parse(selection.date + 'T00:00:00Z')
    if (!Number.isFinite(parsed)) return
    setBranch(selection.branchId); setService(selection.serviceId); setStaff(selection.staffId); setDate(selection.date)
    if (selection.customerName) setCustomerName(selection.customerName)
    if (selection.contact) setContact(selection.contact)
    if (selection.notes) setNotes(selection.notes)
    setBusy(true); resetSlots(); setConfirmation(undefined)
    const query = new URLSearchParams({
      branchId: selection.branchId, serviceId: selection.serviceId, advanced:'1', from: String(localDayBoundary(selection.date, b.timeZone)),
      to: String(localDayBoundary(new Date(parsed + dayRange).toISOString().slice(0, 10), b.timeZone)),
    })
    if (selection.staffId) query.set('staffId', selection.staffId)
    try {
      const result = await call<{ slots: Slot[]; nextCursor?:string; automaticAllocation?:boolean; advancedScheduling?:boolean }>(endpoint + (guest ? '/slots?' : '/booking/slots?') + query)
      setCurrentWindow(query)
      setNextCursor(result.nextCursor)
      setAdvancedEnabled(Boolean(result.advancedScheduling))
      setAutomaticAvailable(Boolean(result.automaticAllocation) && !selection.staffId)
      const available = result.slots.filter(slot => localDate(slot.start, b.timeZone) === selection.date)
      const preference = selection.preference
      if (preference) {
        available.sort((a, bSlot) => timePreferenceDistance(a.start, b.timeZone, preference) -
          timePreferenceDistance(bSlot.start, b.timeZone, preference))
      }
      setSlots(available)
      setEditingStep1(false)
      setReviewing(false)
    } catch (error) { setStatus(bookingError(error)) }
    finally { setBusy(false) }
  }

  async function moreSlots() {
    if (!nextCursor || !currentWindow || busy) return
    setBusy(true)
    try {
      const page=new URLSearchParams(currentWindow)
      page.set('cursor',nextCursor)
      const result=await call<{slots:Slot[];nextCursor?:string}>(endpoint+(guest?'/slots?':'/booking/slots?')+page)
      setSlots(previous=>[...(previous??[]),...result.slots])
      setNextCursor(result.nextCursor)
    } catch(error) { setStatus(bookingError(error)) }
    finally { setBusy(false) }
  }
  async function findAlternatives(after?: string) {
    if (!guest || !currentWindow || busy) return
    setBusy(true)
    try {
      const window=new URLSearchParams(currentWindow)
      if (after) window.set('branchCursor',after)
      const result=await call<{branches:NonNullable<typeof alternatives>;nextBranch?:string}>(endpoint+'/alternatives?'+window,{},'slots')
      setAlternatives(previous=>after ? [...(previous??[]),...result.branches] : result.branches)
      setNextBranch(result.nextBranch)
    } catch(error) { setStatus(bookingError(error)) }
    finally { setBusy(false) }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selectedSlot || !service || !branch || busy) return
    if(verifiedRebooking && (!history || branchId!==initialBranch || serviceId!==initialService)) {
      setStatus('Open the verified visit again to rebook this service and branch.')
      return
    }
    if (currentGrant && !repeatMode && !beneficiary) {
      setStatus('The selected beneficiary is unavailable. Refresh the booking form.')
      return
    }
    const payload = {
      branchId, serviceId, staffId: selectedSlot.staffId, start: selectedSlot.start,
      ...(automatic && !repeatMode ? {allocationMode:'auto'} : {}),
      ...(!repeatMode && !guest && groupCapacity ? {groupCapacity:Number(groupCapacity)} : {}),
      ...(beneficiary ? {dependentGrantId:beneficiary.id} : {}),
      ...(!repeatMode && !guest && overrideReason.trim() ? {overrideReason:overrideReason.trim()} : {}),
      customerName: beneficiary?.name ?? customerName.trim(),
      contact: beneficiary ? '' : contact.trim(),
      notes: notes.trim(),
      answers: service.questions.map((_, index) => (answers[index] ?? '').trim()),
    }
    if (!payload.customerName) {
      setReviewing(false)
      setStatus('Enter your name to complete this booking.')
      return
    }
    const repeat = repeatMode
    const customDatesRaw = customDates.trim()
    const fingerprint = JSON.stringify([payload, repeat, repeatCount, customDatesRaw, secureReview,conversation?.id])
    if (pending.current?.fingerprint !== fingerprint) {
      pending.current = { fingerprint, key: crypto.randomUUID(), guestKey: randomKey() }
    }
    const submission = pending.current
    setBusy(true); setStatus(''); setConfirmation(undefined)
    try {
      if (repeat) {
        const seriesPath = guest ? endpoint + '/series' : endpoint + '/booking-series'
        let customStarts: number[] | undefined
        if (repeat === 'custom' && branch) {
          const clock = new Intl.DateTimeFormat('sv-SE', { timeZone: branch.timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).format(selectedSlot.start)
          const parsedDates = customDatesRaw.split(',').map(s => s.trim()).filter(Boolean)
          customStarts = parsedDates.map(d => branchTimeCandidates(`${d}T${clock}`, branch.timeZone)[0]).filter((t): t is number => typeof t === 'number')
          if (customStarts.length < 2 || customStarts.length > (guest ? 4 : 8)) {
            setStatus(`Provide between 2 and ${guest ? 4 : 8} comma-separated YYYY-MM-DD dates in ${branch.timeZone}.`)
            return
          }
        }
        const seriesPayload = {
          ...payload, rule: repeat,
          ...(customStarts ? { dates: customStarts, count: customStarts.length } : { count: Number(repeatCount) || 2 }),
          guestKey: submission.guestKey,
        }
        const preview = await write<{ occurrences: { available: boolean }[] }>(seriesPath, { ...seriesPayload, preview: true })
        if (preview.occurrences.some(item => !item.available)) {
          setStatus('Conflicting occurrence numbers: ' + preview.occurrences.flatMap((item, index) => item.available ? [] : [index + 1]).join(', ') + '. Choose another start or book sessions individually.')
          return
        }
        if (!confirmSeries) { setStatus('All occurrences are available. Select the series confirmation and submit to reserve them.'); return }
        const created = await write<{ series?: { id: string }; created: boolean }>(seriesPath, seriesPayload, 'POST', { 'Idempotency-Key': submission.key })
        if (!created.series) { setStatus('An occurrence changed. No appointments in the series were created.'); return }
        setSeriesId(created.series.id)
        setSlots(undefined)
        pending.current = undefined
        onBooked?.()
        return
      }
      const booking={...payload,guestKey:submission.guestKey}
      const historyInput=history?{historyVisit:history.historyVisit,historyProof:'historyProof' in history?history.historyProof:undefined}:{}
      const conversationPath=endpoint+'/conversation'
      const saved=guest && conversation?.branchId===branchId ? conversation : undefined
      if(guest && (saved || beneficiary || rebooking) && !submission.confirmation) {
        let draft=saved
        if(!draft) {
          const proof=randomKey()
          if(!proof) throw new Error('Unable to create a secure review')
          const created=await write<{id:string;revision:number}>(conversationPath,{branchId,locale:'en'},'POST',{'X-Conversation-Key':proof})
          const selected=await write<{revision:number}>(conversationPath+'/'+created.id,
            {operation:'message',revision:created.revision,message:'Book an appointment'},'POST',{'X-Conversation-Key':proof})
          draft={id:created.id,revision:selected.revision,key:proof,branchId}
        }
        const reviewed=await write<{revision:number;confirmation:string}>(conversationPath+'/'+draft.id,
          {operation:'review-booking',revision:draft.revision,booking,...historyInput},'POST',{'X-Conversation-Key':draft.key})
        submission.conversation={...draft,revision:reviewed.revision};submission.confirmation=reviewed.confirmation
        if(saved) setConversation(submission.conversation)
        setServerReviewed(true);setReviewing(true)
        setStatus('The server checked this selection. Confirm the displayed booking to reserve it.')
        return
      }
      if(!guest && secureReview && !submission.review) {
        const reviewed=await write<{review:string;confirmation:string}>(endpoint+'/booking/assistant-review',{booking})
        submission.review=reviewed.review;submission.confirmation=reviewed.confirmation
        setServerReviewed(true)
        setStatus('The server checked this selection. Confirm the displayed booking to reserve it.')
        return
      }
      const result = submission.conversation ? await write<{ id?: string; appointment?: Appointment; status?: string }>(conversationPath+'/'+submission.conversation.id,
        {operation:'confirm-booking',revision:submission.conversation.revision,booking,confirmation:submission.confirmation,...historyInput},
        'POST',{'X-Conversation-Key':submission.conversation.key},'reserve') : !guest && secureReview
        ? await write<{ id?: string; appointment?: Appointment; status?: string }>(endpoint+'/booking/assistant-confirm',
          {booking,review:submission.review,confirmation:submission.confirmation})
        : await write<{ id?: string; appointment?: Appointment; status?: string }>(endpoint + '/appointments',
          booking,'POST', { 'Idempotency-Key': submission.key })
      const appointment = result.appointment
      const id = result.id ?? appointment?.id
      if (!id) throw new Error('Missing appointment confirmation')
      setConfirmation({
        id,
        key: beneficiary ? undefined : submission.guestKey,
        status: result.status ?? appointment?.status,
        summary: `${service.name} · ${branch.name} · ${formattedDate(selectedSlot.start, branch.timeZone)}`,
      })
      pending.current = undefined
      if(history && historyKey) {
        sessionStorage.removeItem(historyKey)
        setHistory(undefined)
      }
      if(submission.conversation) setConversation(undefined)
      setServerReviewed(false)
      resetSlots()
      onBooked?.()
    } catch (error) {
      setStatus(bookingError(error))
      if (error instanceof ApiFailure && error.status < 500) {
        pending.current = undefined
        setServerReviewed(false)
        if (error.status === 409) {
          setSelected('')
          setSlots(undefined)
          setReviewing(false)
        }
      }
    } finally { setBusy(false) }
  }

  async function joinWaitlist(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!branch || !service || busy) return
    const data = new FormData(event.currentTarget)
    const guestKey = randomKey()
    if (!guestKey) return
    const preferredDay=String(data.get('waitlist-day')??'')
    const preferredFrom=String(data.get('waitlist-from')??'')
    const preferredUntil=String(data.get('waitlist-until')??'')
    const from=preferredFrom && preferredDay ? branchTimeCandidates(preferredDay+'T'+preferredFrom,branch.timeZone) : []
    const until=preferredUntil && preferredDay ? branchTimeCandidates(preferredDay+'T'+preferredUntil,branch.timeZone) : []
    if((preferredFrom || preferredUntil) && (from.length!==1 || until.length!==1 || from[0]!>=until[0]!)) {
      setStatus('Choose a date and two unambiguous times in the branch time zone, with the end after the start.')
      return
    }
    setBusy(true)
    try {
      const result = await write<{ id: string }>(endpoint + '/waitlist', {
        branchId, serviceId, guestKey,
        staffId:data.has('waitlist-provider')?staffId:undefined,
        day:preferredDay||undefined,preferredFrom:from[0],preferredUntil:until[0],
        customerName: String(data.get('waitlist-name') ?? ''), consent: data.has('waitlist-opt-in'),
      }, 'POST', { 'Idempotency-Key': crypto.randomUUID() })
      setWaitlistLink('/waitlist-pass/' + encodeURIComponent(result.id) + '#key=' + encodeURIComponent(guestKey))
    } catch (error) { setStatus(bookingError(error)) }
    finally { setBusy(false) }
  }

  async function cancelSeries() {
    if (!seriesId || busy) return
    setBusy(true)
    try {
      await call(endpoint + '/booking-series/' + encodeURIComponent(seriesId), { method: 'DELETE' })
      setSeriesId('')
      setStatus('Future eligible appointments in the series were cancelled.')
      onBooked?.()
    } catch (error) { setStatus(bookingError(error)) }
    finally { setBusy(false) }
  }

  const hasAvailableSlots = Boolean(slots && slots.length > 0)
  const step1Expanded = !hasAvailableSlots || editingStep1
  const step3Active = !step1Expanded && Boolean(selectedSlot) && !reviewing
  const step4Active = !step1Expanded && Boolean(selectedSlot) && reviewing
  const currentStep = confirmation ? 5 : step4Active ? 4 : step3Active ? 3 : !step1Expanded ? 2 : 1
  const slotStaffName = automatic ? 'Assigned when the appointment is booked' :
    selectedSlot ? (staff.find(item => item.id === selectedSlot.staffId)?.name ?? 'Available staff member') : ''

  return (
    <section className="panel grid gap-4" aria-labelledby={guest ? 'guest-booking-heading' : 'staff-booking-heading'}>
      <div className="sv-section-head" style={{ marginBottom: 0 }}>
        <div>
          <h2 className="booking-heading" id={guest ? 'guest-booking-heading' : 'staff-booking-heading'}>
            {guest ? 'Book an appointment' : 'Create an appointment'}
          </h2>
          {guest && <p className="muted text-sm">Follow each step to select a service, time, and review before confirming.</p>}
        </div>
      </div>

      {guest && (
        <div className="sv-booking-steps" aria-label="Booking progress">
          <span className="sv-booking-step" data-done={currentStep > 1} data-active={currentStep === 1}>1. Service &amp; date</span>
          <span className="sv-booking-step" data-done={currentStep > 2} data-active={currentStep === 2}>2. Time slot</span>
          <span className="sv-booking-step" data-done={currentStep > 3} data-active={currentStep === 3}>3. Your details</span>
          <span className="sv-booking-step" data-done={currentStep > 4} data-active={currentStep === 4}>4. Review</span>
          <span className="sv-booking-step" data-done={currentStep === 5 && confirmation?.status !== 'pending'} data-active={currentStep === 5}>
            5. {confirmation?.status === 'pending' ? 'Pending approval' : 'Confirmed'}
          </span>
        </div>
      )}

      {!catalog && !status && <SkeletonRows rows={3} />}
      {status && <p ref={statusRef} tabIndex={-1} role="alert" className="booking-notice">{status}</p>}
      {seriesId && (
        <div className="booking-notice">
          <p>Recurring series created.</p>
          <Button className="mt-2" type="button" disabled={busy} onClick={() => void cancelSeries()}>Cancel future series appointments</Button>
        </div>
      )}
      {waitlistLink && (
        <p className="booking-notice">
          <a className="text-link" href={waitlistLink}>Open private waitlist</a>
        </p>
      )}
      {confirmation && (() => {
        const isPending = confirmation.status === 'pending'
        return (
          <div
            ref={confirmationRef}
            tabIndex={-1}
            className="sv-message sv-booking-outcome"
            data-tone={isPending ? 'warning' : 'success'}
            role="status"
          >
            <div className="grid gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Status tone={isPending ? 'warning' : 'success'}>
                  {isPending ? 'Pending business approval' : 'Confirmed'}
                </Status>
                <strong>{isPending ? 'Appointment requested. The business will confirm it.' : 'Appointment saved.'}</strong>
              </div>
              {confirmation.summary && <p className="text-sm">{confirmation.summary}</p>}
              <p className="muted text-xs">
                {!confirmation.key
                  ? 'Use your account or ask reception to manage this family booking.'
                  : isPending
                  ? 'Your request is awaiting staff approval. No appointment slot is finalised until approved.'
                  : 'Keep your private link safe to view details, check in, export a calendar file, or reschedule.'}
              </p>
              <div className="sv-actions mt-1">
                {confirmation.key && (
                  <a className="sv-button sv-button--primary" href={guestHref(confirmation.id, confirmation.key)}>
                    Manage appointment <ArrowRight size={16} aria-hidden="true" />
                  </a>
                )}
                <Button
                  type="button"
                  onClick={() => {
                    setConfirmation(undefined)
                    resetSlots()
                    setEditingStep1(true)
                    setCustomerName('')
                    setContact('')
                    setNotes('')
                    setAnswers([])
                    setRepeatMode('')
                    setRepeatCount('2')
                    setCustomDates('')
                    setConfirmSeries(false)
                  }}
                >
                  Book another appointment
                </Button>
              </div>
            </div>
          </div>
        )
      })()}

      {catalog && catalog.operatingStatus === 'temporarily-closed' && (
        <Message tone="warning">This business is temporarily paused for new online bookings.</Message>
      )}
      {catalog && (!catalog.branches.length || !catalog.services.length) && (
        <p className="muted">No active booking services are configured.</p>
      )}
      {catalog && assistantQueueLink && (
        <BookingAssistant
          branches={catalog.branches}
          services={catalog.services}
          staff={catalog.staff}
          zone={catalog.branches[0]?.businessZone ?? catalog.branches[0]?.timeZone ?? 'UTC'}
          busy={busy}
          queueLink={assistantQueueLink}
          conversationPath={endpoint+'/conversation'} onConversation={setConversation}
          submit={selection => void loadSlots(selection)}
          chooseWaitlist={selection=>{
            resetSlots()
            setBranch(selection.branchId);setService(selection.serviceId);setStaff(selection.staffId);setDate(selection.date)
            setAssistantWaitlist(selection)
          }}
        />
      )}

      {!confirmation && catalog && catalog.branches.length > 0 && catalog.services.length > 0 && !step1Expanded && branch && service && (
        <div className="sv-selection-strip">
          <div>
            <span className="muted text-xs">Step 1 · Service &amp; date</span>
            <p className="text-sm font-medium mt-0.5">
              {service.name} · {branch.name} · {date}{selectedStaff ? ` · ${selectedStaff.name}` : ''}
            </p>
          </div>
          <Button type="button" size="compact" disabled={busy} onClick={() => { setEditingStep1(true); setReviewing(false) }}>
            Change service or date
          </Button>
        </div>
      )}

      {!confirmation && catalog && catalog.branches.length > 0 && catalog.services.length > 0 && step1Expanded && (
        <form className="booking-form" onSubmit={event => void check(event)}>
          <fieldset disabled={busy} className="booking-grid">
            <Field label="Booking branch">
              <select className="ui-input" required value={branchId} onChange={event => {
                setBranch(event.target.value); setService(''); setStaff(''); resetSlots()
              }}>
                <option value="">Choose a branch</option>
                {catalog.branches.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </Field>
            <Field label="Booking service">
              <select className="ui-input" required value={serviceId} disabled={!branch} onChange={event => {
                setService(event.target.value); setStaff(''); resetSlots()
              }}>
                <option value="">Choose a service</option>
                {services.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </Field>
            <Field label="Preferred staff member">
              <select className="ui-input" value={staffId} disabled={!service} onChange={event => {
                setStaff(event.target.value); resetSlots()
              }}>
                <option value="">Any available staff member</option>
                {staff.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </Field>
            <Field label={branch ? 'Appointment date (' + branch.timeZone + ')' : 'Appointment date'}>
              <input
                className="ui-input"
                type="date"
                required
                value={date}
                min={branch ? localDate(Date.now(), branch.timeZone) : undefined}
                onChange={event => { setDate(event.target.value); resetSlots() }}
              />
            </Field>
          </fieldset>
          <div>
            <Button type="submit" variant="primary" className="booking-primary" disabled={busy || !service || catalog.operatingStatus === 'temporarily-closed'}>
              Show available times
            </Button>
          </div>
          {branch && branch.closures && branch.closures.length > 0 && (
            <p className="muted text-sm">Upcoming branch closures: {branch.closures.join(', ')}</p>
          )}
          {service && (
            <div className="booking-notice flex flex-wrap gap-3 items-center">
              {service.hasPhoto && <img src={mediaBase + '/service/' + encodeURIComponent(service.id)} alt={service.name} width={120} height={90} style={{ borderRadius: 'var(--r1)' }} />}
              <div>
                {service.description && <p>{service.description}</p>}
                {service.instructions && <p className="muted text-sm mt-1">Preparation: {service.instructions}</p>}
              </div>
            </div>
          )}
          {selectedStaff && (
            <div className="booking-notice flex flex-wrap gap-3 items-center">
              {selectedStaff.hasPublicPhoto && <img src={mediaBase + '/staff/' + encodeURIComponent(selectedStaff.id)} alt={selectedStaff.name} width={64} height={64} style={{ borderRadius: '50%' }} />}
              <div>
                <p>
                  <strong>{selectedStaff.name}</strong>{selectedStaff.designation ? ' · ' + selectedStaff.designation : ''}
                  {typeof selectedStaff.experienceYears === 'number' && selectedStaff.experienceYears > 0 ? ` · ${selectedStaff.experienceYears} yrs experience` : ''}
                  {selectedStaff.availabilityStatus && selectedStaff.availabilityStatus !== 'active' ? ` · ${selectedStaff.availabilityStatus}` : ''}
                </p>
                {selectedStaff.specialisations && selectedStaff.specialisations.length > 0 && (
                  <p className="muted text-sm">Specialisations: {selectedStaff.specialisations.join(', ')}</p>
                )}
              </div>
            </div>
          )}
        </form>
      )}

      {!confirmation && slots && slots.length === 0 && (
        <p role="status" className="muted">No appointments are available for this date and selection.</p>
      )}

      {!confirmation && guest && slots?.length===0 && currentWindow && !alternatives && <Button type="button" disabled={busy} onClick={()=>void findAlternatives()}>Check other branches</Button>}
      {!confirmation && alternatives && <div aria-live="polite">
        {alternatives.length===0 && <p>{nextBranch ? 'No matching slot in these branches.' : 'No alternative branches have a matching slot.'}</p>}
        {alternatives.map(item=><div key={item.id}>
          <h3>{item.name}</h3>
          {item.slots.map(slot=><Button key={slotKey(slot)} type="button" disabled={busy}
            onClick={()=>void loadSlots({branchId:item.id,serviceId,staffId:slot.staffId,date:localDate(slot.start,item.timeZone)})}>
            Check {formattedSlot(slot.start,item.timeZone)} · {item.timeZone}
          </Button>)}
        </div>)}
        {nextBranch && <Button type="button" disabled={busy} onClick={()=>void findAlternatives(nextBranch)}>Check more branches</Button>}
      </div>}
      {!confirmation && guest && branch && service && !waitlistLink && (
        <details ref={waitlistFormRef}>
          <summary>Join the waitlist for this service</summary>
          <form className="booking-form mt-2" onSubmit={event => void joinWaitlist(event)}>
            <Field label="Waitlist name"><input name="waitlist-name" className="ui-input" required maxLength={120} /></Field>
            {staffId && <label className="check"><input name="waitlist-provider" type="checkbox" /> Only offer times with my selected provider</label>}
            <Field label={"Preferred date ("+branch.timeZone+")"}><input name="waitlist-day" type="date" className="ui-input"
              key={assistantWaitlist?.date} defaultValue={assistantWaitlist?.branchId===branchId && assistantWaitlist.serviceId===serviceId ? assistantWaitlist.date : ''} /></Field>
            <div className="booking-grid">
              <Field label="Preferred time from"><input name="waitlist-from" type="time" className="ui-input" /></Field>
              <Field label="Preferred time until"><input name="waitlist-until" type="time" className="ui-input" /></Field>
            </div>
            <label className="check">
              <input name="waitlist-opt-in" type="checkbox" required /> Show cancelled-slot offers on my private waitlist page
            </label>
            <div><Button type="submit" disabled={busy}>Join waitlist</Button></div>
          </form>
        </details>
      )}

      {!confirmation && !step1Expanded && branch && service && slots && slots.length > 0 && (
        <form className="booking-form" onSubmit={event => void submit(event)}>
          {automaticAvailable && selectedSlot && !repeatMode && !reviewing && <label className="booking-field">
            <span><input type="checkbox" checked={automatic} onChange={event=>{setAutomatic(event.target.checked);setOverrideReason('')}} /> Allocate an eligible provider when booking</span>
          </label>}
          {allowGroup && advancedEnabled && selectedSlot && !repeatMode && !reviewing && <Field label="Group capacity (optional, zero-price services)">
            <input className="ui-input" type="number" min="1" max="50" value={groupCapacity} onChange={event=>{setGroupCapacity(event.target.value);setDependentGrant('')}} />
          </Field>}
          {allowGroup && advancedEnabled && selectedSlot && !repeatMode && !reviewing && !automatic && <Field label="Manual allocation reason (optional)">
            <input className="ui-input" maxLength={200} value={overrideReason} onChange={event=>setOverrideReason(event.target.value)} />
          </Field>}
          {!guest && !!dependents.length && selectedSlot && !repeatMode && !reviewing && <Field label="Authorized beneficiary">
            <select className="ui-input" value={dependentGrant} onChange={event=>{setDependentGrant(event.target.value);setGroupCapacity('')}}>
              <option value="">No delegated beneficiary</option>
              {dependents.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </Field>}
          {verifiedRebooking && selectedSlot && <p role="status">{historicalGrant
            ? beneficiary?'Rebooking for '+beneficiary.name:'The family grant must be current to rebook.'
            : history?'Rebooking from your verified visit.':'Open the link from your verified visit again.'}</p>}
          {guest && selectedSlot && !repeatMode && !reviewing && !verifiedRebooking && <div className="booking-grid">
            <Button disabled={busy} onClick={()=>void call<{id:string;name:string}[]>(endpoint+'/family/'+encodeURIComponent(branchId))
              .then(items=>{setFamilyOptions(items);if(!items.length)setStatus('There are no active family booking grants for this branch.')})
              .catch((error:unknown)=>setStatus(bookingError(error)))}>Load authorized family profiles</Button>
            {familyOptions.length>0 && <Field label="Authorized family beneficiary"><select className="ui-input" value={dependentGrant}
              onChange={event=>setDependentGrant(event.target.value)}>
              <option value="">Book for yourself</option>{familyOptions.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
            </select></Field>}
          </div>}
          {!guest && selectedSlot && !repeatMode && !reviewing && !automatic && !groupCapacity && !overrideReason && <label className="booking-field">
            <input type="checkbox" checked={secureReview} onChange={event=>{setSecureReview(event.target.checked);setServerReviewed(false)}} />
            Use a server-checked booking review
          </label>}
          {reviewing && serverReviewed && <p role="status">Ready for confirmation</p>}
          {nextCursor && !reviewing && <Button type="button" disabled={busy} onClick={()=>void moreSlots()}>Load more times</Button>}

          {!reviewing && (
            <fieldset disabled={busy}>
              <legend className="booking-subhead">Available times ({branch.timeZone})</legend>
              <p className="muted text-xs mb-2">Choose an opening to continue to your details.</p>
              <div className="sv-slot-grid">
                {slots.map(slot => (
                  <label className="booking-slot" key={slotKey(slot)}>
                    <input
                      type="radio"
                      name="booking-time"
                      value={slotKey(slot)}
                      required
                      checked={selected === slotKey(slot)}
                      onChange={event => { setSelected(event.target.value); setReviewing(false) }}
                    />
                    <span>{formattedSlot(slot.start, branch.timeZone)} · {staff.find(item => item.id === slot.staffId)?.name ?? 'Available staff member'}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}

          {step3Active && selectedSlot && (
            <div className="booking-grid">
              <p className="booking-wide booking-notice">
                Selected appointment: <strong>{service.name}</strong> · {branch.name} · {formattedDate(selectedSlot.start, branch.timeZone)}
              </p>
              <Input
                id="booking-customer"
                label="Customer name"
                name="customerName"
                required
                maxLength={100}
                value={beneficiary?.name ?? customerName}
                readOnly={Boolean(beneficiary)}
                onChange={event => setCustomerName(event.target.value)}
              />
              {!beneficiary && <Input
                id="booking-contact"
                label="Contact (optional)"
                name="contact"
                maxLength={120}
                value={contact}
                onChange={event => setContact(event.target.value)}
              />}
              {service.questions.map((question, index) => (
                <Field key={index} label={question} className="booking-wide">
                  <input
                    className="ui-input"
                    name={'answer-' + index}
                    maxLength={400}
                    value={answers[index] ?? ''}
                    onChange={event => {
                      const val = event.target.value
                      setAnswers(prev => {
                        const next = [...prev]
                        next[index] = val
                        return next
                      })
                    }}
                  />
                </Field>
              ))}
              <Field label="Booking notes (optional)" className="booking-wide">
                <textarea
                  className="ui-input"
                  name="notes"
                  rows={3}
                  maxLength={500}
                  value={notes}
                  onChange={event => setNotes(event.target.value)}
                />
              </Field>
            </div>
          )}

          {step3Active && selectedSlot && !rebooking && (
            <details open={Boolean(repeatMode)}>
              <summary>Recurring or multi-session booking</summary>
              <div className="booking-grid mt-2">
                <Field label="Repeat">
                  <select name="repeat" className="ui-input" value={repeatMode} onChange={event => setRepeatMode(event.target.value)}>
                    <option value="">Once</option>
                    <option value="weekly">Weekly</option>
                    <option value="fortnightly">Fortnightly</option>
                    <option value="monthly">Monthly</option>
                    <option value="custom">Custom dates</option>
                  </select>
                </Field>
                {repeatMode !== 'custom' ? (
                  <Field label="Number of occurrences">
                    <input name="count" type="number" min="2" max={guest ? 4 : 8} value={repeatCount} onChange={event => setRepeatCount(event.target.value)} className="ui-input" />
                  </Field>
                ) : (
                  <Field label={`Custom dates (${branch.timeZone}, comma-separated YYYY-MM-DD)`} className="booking-wide">
                    <input
                      name="custom-dates"
                      className="ui-input"
                      value={customDates}
                      onChange={event => setCustomDates(event.target.value)}
                      placeholder={`${date}, ${localDate(selectedSlot.start + 7 * dayRange, branch.timeZone)}`}
                    />
                  </Field>
                )}
              </div>
              <label className="check mt-2">
                <input name="confirm-series" type="checkbox" checked={confirmSeries} onChange={event => setConfirmSeries(event.target.checked)} /> Confirm every available occurrence together
              </label>
            </details>
          )}

          {step4Active && selectedSlot && (
            <div className="sv-review-panel">
              <div>
                <h3 className="booking-subhead">Review appointment details</h3>
                <p className="muted text-xs">Confirm your details before submitting to {branch.name}.</p>
              </div>
              <dl className="booking-detail">
                <div><dt>Service</dt><dd>{service.name}</dd></div>
                <div><dt>Branch</dt><dd>{branch.name}</dd></div>
                <div><dt>Staff member</dt><dd>{slotStaffName}</dd></div>
                <div><dt>Date &amp; time ({branch.timeZone})</dt><dd>{formattedDate(selectedSlot.start, branch.timeZone)}</dd></div>
                <div><dt>Customer name</dt><dd>{beneficiary?.name ?? (customerName.trim() || '—')}</dd></div>
                {contact.trim() && <div><dt>Contact</dt><dd>{contact.trim()}</dd></div>}
                {notes.trim() && <div><dt>Notes</dt><dd>{notes.trim()}</dd></div>}
                {service.questions.map((question, index) => answers[index]?.trim() ? (
                  <div key={index}><dt>{question}</dt><dd>{answers[index].trim()}</dd></div>
                ) : null)}
              </dl>
            </div>
          )}

          {selectedSlot && (step3Active || step4Active) && (
            <div className="sv-actions">
              {step3Active && (
                <Button type="button" disabled={busy || (!beneficiary && !customerName.trim())} onClick={() => setReviewing(true)}>
                  Review booking
                </Button>
              )}
              {step4Active && (
                <Button type="button" disabled={busy} onClick={() => setReviewing(false)}>
                  Back to details
                </Button>
              )}
              <Button type="submit" variant="primary" className="booking-primary" disabled={busy || !selectedSlot}>
                {busy ? 'Saving appointment…' : 'Confirm booking'}
              </Button>
            </div>
          )}
        </form>
      )}
    </section>
  )
}

function escapeCalendar(text: string) {
  return text.replace(/\\/g, '\\\\').replace(/\r\n?|\n/g, '\\n').replace(/([;,])/g, '\\$1')
}

function iCalendarTime(time: number) {
  return new Date(time).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}

function foldCalendarLine(line: string) {
  const encoder = new TextEncoder()
  let bytes = 0
  let folded = ''
  for (const char of line) {
    const width = encoder.encode(char).length
    if (bytes + width > 75) {
      folded += '\r\n '
      bytes = 1
    }
    folded += char
    bytes += width
  }
  return folded
}

function exportCalendar(appointment: Appointment) {
  const calendar = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Samayvo Flow//Appointment//EN', 'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT', 'UID:' + escapeCalendar(appointment.id) + '@samayvo.invalid',
    'DTSTAMP:' + iCalendarTime(Date.now()), 'DTSTART:' + iCalendarTime(appointment.start),
    'DTEND:' + iCalendarTime(appointment.end), 'SUMMARY:' + escapeCalendar(appointment.serviceName ?? 'Appointment'),
    ...(appointment.branchName ? ['LOCATION:' + escapeCalendar(appointment.branchName)] : []),
    'STATUS:' + (appointment.status === 'pending' ? 'TENTATIVE' : 'CONFIRMED'),
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'DESCRIPTION:Appointment reminder', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR',
  ].map(foldCalendarLine).join('\r\n') + '\r\n'
  const href = URL.createObjectURL(new Blob([calendar], { type: 'text/calendar;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = href
  link.download = 'appointment.ics'
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(href), 1000)
}

function AppointmentDetail({ appointment, hideStatus = false }: { appointment: Appointment; hideStatus?: boolean }) {
  const zone = appointment.timeZone ?? 'UTC'
  return (
    <dl className="booking-detail">
      {!hideStatus && <div><dt>Status</dt><dd><Status tone={apptTone(appointment.status)}>{textStatus(appointment.status)}</Status></dd></div>}
      {appointment.attendanceStatus && <div><dt>Attendance</dt><dd>{textStatus(appointment.attendanceStatus)}</dd></div>}
      <div><dt>Date and time ({zone})</dt><dd>{formattedDate(appointment.start, zone)} – {formattedDate(appointment.end, zone)}</dd></div>
      {appointment.serviceName && <div><dt>Service</dt><dd>{appointment.serviceName}</dd></div>}
      {appointment.branchName && <div><dt>Branch</dt><dd>{appointment.branchName}</dd></div>}
      {appointment.staffName && <div><dt>Staff member</dt><dd>{appointment.staffName}</dd></div>}
      {(appointment.checkedIn || appointment.checkedInAt != null) && (
        <div><dt>Check-in</dt><dd>Checked in{appointment.checkedInAt ? ` (${formattedDate(appointment.checkedInAt, zone)})` : ''}</dd></div>
      )}
      {Boolean(appointment.delayMinutes) && (
        <div><dt>Reported delay</dt><dd>{appointment.delayMinutes} minutes{appointment.delayNote ? ` · ${appointment.delayNote}` : ''}</dd></div>
      )}
      {appointment.customerName && <div><dt>Customer</dt><dd>{appointment.customerName}</dd></div>}
      {appointment.contact && <div><dt>Contact</dt><dd>{appointment.contact}</dd></div>}
      {appointment.notes && <div><dt>Notes</dt><dd>{appointment.notes}</dd></div>}
      {appointment.answers && appointment.answers.some(Boolean) && (
        <div><dt>Service answers</dt><dd>{appointment.answers.filter(Boolean).join(' · ')}</dd></div>
      )}
      {typeof appointment.checkedInAt === 'number' && (
        <div><dt>Checked in at</dt><dd>{formattedDate(appointment.checkedInAt, zone)}</dd></div>
      )}
    </dl>
  )
}

function canCancel(appointment: Appointment) {
  return ['pending', 'confirmed'].includes(appointment.status)
}

function StaffVisitAssistant({path,appointment,onChanged}:{path:string;appointment:Appointment;onChanged:()=>void}) {
  const [intent,setIntent]=useState<'cancel'|'reschedule'>()
  const [review,setReview]=useState<{review:string;confirmation:string;operation:string;start:number;zone:string}>()
  const [message,setMessage]=useState('')
  const [busy,setBusy]=useState(false)
  async function interpret(input:string) {
    setIntent(undefined);setReview(undefined);setMessage('');setBusy(true)
    try {
      const result=await write<{intent?:string;issue?:string;dateIssue?:string;timeIssue?:string}>(path+'/interpret',{message:input})
      if(result.issue==='clinic-personnel') setMessage('Please contact qualified clinic personnel.')
      else if(result.intent==='cancel' || result.intent==='reschedule') {
        setIntent(result.intent)
        if(result.dateIssue||result.timeIssue) setMessage('Select an explicit date and time for review.')
      } else setMessage('Use this appointment’s assistant to review a cancellation or a new time.')
    } catch(error){setMessage(bookingError(error))}
    finally{setBusy(false)}
  }
  async function prepare(start?:number) {
    setBusy(true);setMessage('')
    try {setReview(await write(path+'/review',{operation:intent,revision:appointment.version,start}))}
    catch(error){setMessage(bookingError(error))}
    finally{setBusy(false)}
  }
  async function confirm() {
    if(!review)return
    setBusy(true);setMessage('')
    try {
      await write(path+'/confirm',{review:review.review,confirmation:review.confirmation})
      setMessage('Appointment change committed.');setReview(undefined);setIntent(undefined);onChanged()
    } catch(error){setMessage(bookingError(error));setReview(undefined)}
    finally{setBusy(false)}
  }
  return <details className="mt-3">
    <summary>Appointment assistant</summary>
    <form className="booking-form" onSubmit={event=>{
      event.preventDefault()
      const input=String(new FormData(event.currentTarget).get('request')??'')
      event.currentTarget.reset()
      void interpret(input)
    }}>
      <Field label="Booking request in English, Hindi or Hinglish"><input name="request" className="ui-input" required maxLength={500} /></Field>
      <Button type="submit" disabled={busy}>Interpret request</Button>
    </form>
    {message && <p role="status">{message}</p>}
    {intent==='cancel' && !review && <Button disabled={busy} onClick={()=>void prepare()}>Review cancellation</Button>}
    {intent==='reschedule' && !review && <RescheduleForm appointment={appointment} busy={busy} save={time=>void prepare(time)}
      close={()=>setIntent(undefined)} />}
    {review && <div className="booking-notice">
      <p>{review.operation==='cancel'?'Cancel':'Move'} {appointment.serviceName} at {appointment.branchName} to review time{' '}
        {new Intl.DateTimeFormat(undefined,{timeZone:review.zone,dateStyle:'medium',timeStyle:'short'}).format(review.start)}.</p>
      <Button disabled={busy} onClick={()=>void confirm()}>Confirm reviewed change</Button>
      <Button disabled={busy} onClick={()=>setReview(undefined)}>Back to selection</Button>
    </div>}
  </details>
}

function RescheduleForm({ appointment, busy, save, close }: {
  appointment: Appointment; busy: boolean; save: (start: number) => void; close: () => void
}) {
  const [time, setTime] = useState('')
  const [choice, setChoice] = useState<number>()
  const zone = appointment.timeZone ?? 'UTC'
  const candidates = branchTimeCandidates(time, zone)
  const start = candidates.length === 1 ? candidates[0] : choice
  const valid = start !== undefined && candidates.includes(start) && start > Date.now() && start !== appointment.start
  const zoneFormat = new Intl.DateTimeFormat(undefined, { timeZone: zone, timeZoneName: 'shortOffset', hour: 'numeric', minute: 'numeric' })

  return (
    <form className="booking-notice mt-3 grid gap-3" onSubmit={event => { event.preventDefault(); if (valid && !busy) save(start) }}>
      <Field label={'New local date and time (' + zone + ')'}>
        <input
          className="ui-input"
          type="datetime-local"
          required
          value={time}
          disabled={busy}
          onChange={event => { setTime(event.target.value); setChoice(undefined) }}
        />
      </Field>
      {time && !candidates.length && <p>This local time does not exist in the branch time zone.</p>}
      {candidates.length > 1 && (
        <Field label="Which occurrence?">
          <select
            className="ui-input"
            required
            value={choice ?? ''}
            disabled={busy}
            onChange={event => setChoice(event.target.value ? Number(event.target.value) : undefined)}
          >
            <option value="">Choose an offset</option>
            {candidates.map(t => <option value={t} key={t}>{zoneFormat.format(t)}</option>)}
          </select>
        </Field>
      )}
      <div className="booking-actions">
        <Button type="submit" variant="primary" disabled={busy || !valid}>Save new time</Button>
        <Button type="button" disabled={busy} onClick={close}>Go back</Button>
      </div>
    </form>
  )
}

const guestReviewCopy={
  en:{cancelTitle:'Review cancellation',moveTitle:'Review new appointment time',cancel:'Confirm cancellation',
    move:'Confirm reschedule',back:'Back',cancelled:'Cancellation confirmed.',moved:'New appointment time confirmed.',
    changed:'The reviewed change expired or is no longer available.',denied:'This appointment is unavailable.'},
  hi:{cancelTitle:'रद्द करने की समीक्षा',moveTitle:'नए समय की समीक्षा',cancel:'रद्द करने की पुष्टि करें',
    move:'नए समय की पुष्टि करें',back:'वापस',cancelled:'अपॉइंटमेंट रद्द कर दी गई।',moved:'नए समय की पुष्टि हो गई।',
    changed:'इस बदलाव की समय सीमा समाप्त हो गई है या यह अब उपलब्ध नहीं है।',denied:'यह अपॉइंटमेंट उपलब्ध नहीं है।'},
  hinglish:{cancelTitle:'Cancellation check karein',moveTitle:'Naya time check karein',cancel:'Cancellation confirm karein',
    move:'Naya time confirm karein',back:'Wapas',cancelled:'Appointment cancel ho gayi.',moved:'Naya time confirm ho gaya hai.',
    changed:'Reviewed change expire ho gaya hai ya ab available nahi hai.',denied:'Yeh appointment available nahi hai.'},
}

export function GuestAppointment({ id }: { id: string }) {
  const [key, setKey] = useState(() => new URLSearchParams(location.hash.slice(1)).get('key') ?? '')
  const [detail, setDetail] = useState<Appointment>()
  const [feedback, setFeedback] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<'cancel' | 'reschedule'>()
  const [assistantReview,setAssistantReview]=useState<{operation:'cancel'|'reschedule';revision:number;action:string;start?:number}>()
  const [receipt,setReceipt]=useState('')
  const query=new URLSearchParams(location.search)
  const assistantIntent=query.get('assistant')
  const language=query.get('lang')
  const reviewCopy=language==='hi'||language==='hinglish'?guestReviewCopy[language]:guestReviewCopy.en
  const fromAssistant=assistantIntent==='cancel' || assistantIntent==='reschedule'
  const reviewError=(error:unknown)=>error instanceof ApiFailure && error.status===409?reviewCopy.changed:
    error instanceof ApiFailure && [401,403,404,410].includes(error.status)?reviewCopy.denied:bookingError(error)
  const path = '/guest/appointments/' + encodeURIComponent(id)
  const checkInKey = useRef<string | undefined>(undefined)

  useEffect(() => {
    function updateKey() {
      setKey(new URLSearchParams(location.hash.slice(1)).get('key') ?? '')
      setDetail(undefined)
      setFeedback('')
      setConfirm(undefined)
      setAssistantReview(undefined)
      setReceipt('')
    }
    window.addEventListener('hashchange', updateKey)
    return () => window.removeEventListener('hashchange', updateKey)
  }, [])

  useEffect(() => {
    if (!key) return
    const controller = new AbortController()
    void call<Appointment>(path, { signal: controller.signal, headers: { 'X-Booking-Key': key } })
      .then(async result => {
        if (controller.signal.aborted) return
        setDetail(result)
        if (!fromAssistant || !canCancel(result) || result.start<=Date.now() || result.version===undefined) return
        if(assistantIntent==='reschedule') setConfirm('reschedule')
        else {
          const review={operation:'cancel' as const,revision:result.version}
          const {action}=await write<{action:string}>(path+'/assistant/review',review,'POST',{'X-Booking-Key':key})
          if(!controller.signal.aborted) setAssistantReview({...review,action})
        }
      })
      .catch((error: unknown) => {
        if(controller.signal.aborted) return
        if(fromAssistant && error instanceof ApiFailure && error.status===409) setFeedback(reviewCopy.changed)
        else if(fromAssistant && error instanceof ApiFailure && [401,403,404,410].includes(error.status)) setFeedback(reviewCopy.denied)
        else setFeedback(bookingError(error))
      })
    return () => controller.abort()
  }, [key, path, fromAssistant, assistantIntent,reviewCopy])

  async function prepareAssistantReview(operation:'cancel'|'reschedule',start?:number) {
    if(detail?.version===undefined || busy) return
    setBusy(true);setFeedback('');setReceipt('')
    try {
      const review={operation,revision:detail.version,start}
      const {action}=await write<{action:string}>(path+'/assistant/review',review,'POST',{'X-Booking-Key':key})
      setAssistantReview({...review,action})
    } catch(error) {setFeedback(reviewError(error))}
    finally {setBusy(false)}
  }

  async function commitAssistantReview() {
    if(!assistantReview || busy) return
    setBusy(true);setFeedback('')
    const headers={'X-Booking-Key':key}
    try {
      await write(path+'/assistant/confirm',assistantReview,'POST',headers)
      setAssistantReview(undefined);setConfirm(undefined)
      setReceipt(assistantReview.operation==='cancel'?reviewCopy.cancelled:reviewCopy.moved)
      setDetail(await call<Appointment>(path,{headers}))
    } catch(error) {
      setFeedback(reviewError(error))
      if(error instanceof ApiFailure && error.status<500) setAssistantReview(undefined)
    } finally {setBusy(false)}
  }

  async function update(operation: 'cancel' | 'reschedule', start?: number) {
    if (!detail || busy) return
    setBusy(true)
    setFeedback('')
    try {
      const result = await write<Appointment>(path, { operation, start }, 'POST', { 'X-Booking-Key': key })
      setDetail(result)
      setConfirm(undefined)
    } catch (error) { setFeedback(bookingError(error)) }
    finally { setBusy(false) }
  }

  async function checkIn() {
    if (!detail || busy) return
    setBusy(true)
    setFeedback('')
    checkInKey.current ??= crypto.randomUUID()
    try {
      const result = await write<{ id: string }>(path, { operation: 'check-in' }, 'POST', {
        'X-Booking-Key': key, 'Idempotency-Key': checkInKey.current,
      })
      setDetail({ ...detail, status: 'waiting', queuePassId: result.id })
    } catch (error) {
      setFeedback(error instanceof ApiFailure && error.status === 409
        ? 'Check-in is available within the lane’s arrival window when it is accepting visitors.'
        : bookingError(error))
    } finally { setBusy(false) }
  }

  async function respond(response:'confirmed'|'declined') {
    if (!detail || busy) return
    setBusy(true); setFeedback('')
    try {
      const result=await write<{attendanceStatus:string}>(path,{operation:'attendance',revision:detail.version,response},
        'POST',{'X-Booking-Key':key})
      setDetail({...detail,...result})
    } catch (error) {setFeedback(bookingError(error))}
    finally {setBusy(false)}
  }

  return (
    <section className="booking" aria-labelledby="guest-details-heading">
      <div className="panel grid gap-4">
        <div className="sv-section-head" style={{ marginBottom: 0 }}>
          <div>
            <h1 id="guest-details-heading" className="phase-title">Manage appointment</h1>
            {detail?.serviceName && <p className="muted mt-1">{detail.serviceName}{detail.branchName ? ` · ${detail.branchName}` : ''}</p>}
          </div>
          {detail && <Status tone={apptTone(detail.status)}>{textStatus(detail.status)}</Status>}
        </div>
        {!key && <Message tone="warning">Open the complete private link from your booking confirmation.</Message>}
        {key && !detail && !feedback && <p role="status" className="muted">Loading appointment…</p>}
        {feedback && <p role="alert" className="booking-notice">{feedback}</p>}
        {receipt && <p role="status" className="booking-notice">{receipt}</p>}
        {detail && (
          <>
            <AppointmentDetail appointment={detail} hideStatus />
            <div className="booking-actions">
              {detail.attendanceStatus==='awaiting' && <>
                <Button type="button" disabled={busy} onClick={()=>void respond('confirmed')}>Confirm attendance</Button>
                <Button type="button" disabled={busy} onClick={()=>void respond('declined')}>Decline attendance</Button>
              </>}
              {detail.status === 'confirmed' && detail.checkInWindow != null && Math.abs(detail.start - Date.now()) <= detail.checkInWindow * 60_000 && (
                <Button type="button" variant="primary" disabled={busy} onClick={() => void checkIn()}>Check in to queue</Button>
              )}
              {detail.queuePassId && (
                <a className="sv-button sv-button--primary" href={'/queue-pass/' + encodeURIComponent(detail.queuePassId) + '#key=' + encodeURIComponent(key)}>
                  Open private queue pass <ArrowRight size={16} aria-hidden="true" />
                </a>
              )}
              {canCancel(detail) && (
                <Button type="button" disabled={busy} onClick={() => exportCalendar(detail)}>
                  <Download size={15} aria-hidden="true" /> Download calendar file
                </Button>
              )}
              {canCancel(detail) && detail.start > Date.now() && !confirm && (
                <Button type="button" disabled={busy} onClick={() => setConfirm('reschedule')}>Reschedule appointment</Button>
              )}
              {canCancel(detail) && !confirm && (
                <Button type="button" variant="danger" disabled={busy} onClick={() => {
                  if(fromAssistant) void prepareAssistantReview('cancel')
                  else setConfirm('cancel')
                }}>Cancel appointment</Button>
              )}
            </div>
            {confirm === 'reschedule' && (
              <RescheduleForm appointment={detail} busy={busy} close={() => setConfirm(undefined)}
                save={start => void (fromAssistant?prepareAssistantReview('reschedule',start):update('reschedule',start))} />
            )}
            {confirm === 'cancel' && (
              <div className="booking-notice">
                <p>Cancel this appointment and release its reserved time?</p>
                <div className="booking-actions mt-2">
                  <Button type="button" variant="danger" disabled={busy} onClick={() => void update('cancel')}>Confirm cancellation</Button>
                  <Button type="button" disabled={busy} onClick={() => setConfirm(undefined)}>Keep appointment</Button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
      {detail && assistantReview && <ConfirmDialog open onOpenChange={open=>{if(!open && !busy)setAssistantReview(undefined)}}
        title={assistantReview.operation==='cancel'?reviewCopy.cancelTitle:reviewCopy.moveTitle}
        description={[detail.serviceName,detail.branchName,
          formattedDate(detail.start,detail.timeZone),'→',
          assistantReview.start===undefined?reviewCopy.cancel:formattedDate(assistantReview.start,detail.timeZone),
        ].filter(Boolean).join(' · ')}
        confirmLabel={assistantReview.operation==='cancel'?reviewCopy.cancel:reviewCopy.move}
        cancelLabel={reviewCopy.back} tone={assistantReview.operation==='cancel'?'danger':'primary'} busy={busy} onConfirm={commitAssistantReview} />}
      {detail?.status === 'confirmed' && key && <AppointmentCheckInQr privateLink={guestHref(id, key)} />}
      {detail && key && <VisitNotifications path={path + '/communications'} secret={key} header="X-Booking-Key" />}
      {detail && key && <VisitDocuments key={id} path={path+'/documents'} secret={key} />}
      {detail && key && <FamilyInvitationResponse path={path+'/family'} customerPath={path+'/family-customer'} secret={key} />}
      {detail && key && <GuestHandoff path={path+'/handoff'} secret={key} />}
      {detail?.status==='completed' && key && <VisitCare path={path+'/care'} timeZone={detail.timeZone??'UTC'} secret={key} />}
      {detail && key && <GuestPayment key={id + ':' + key} path={path + '/payment'} secret={key} header="X-Booking-Key" />}
    </section>
  )
}

export function Appointments({ id, canCreate = false, policyBranches }: {
  id: string; canCreate?: boolean; policyBranches?: { id: string; name: string }[]
}) {
  const base = '/workspaces/' + encodeURIComponent(id)
  const path = base + '/appointments'
  const [appointments, setAppointments] = useState<Appointment[]>()
  const [beforeCursor, setBeforeCursor] = useState<number>()
  const [nextBefore, setNextBefore] = useState<number>()
  const [activeId, setActiveId] = useState('')
  const [revision, setRevision] = useState(0)
  const [mode, setMode] = useState<'list' | 'day' | 'week'>('list')
  const [calendarDate, setCalendarDate] = useState(() => localDate(Date.now(), 'UTC'))
  const [filter, setFilter] = useState('all')
  const [staffFilter, setStaffFilter] = useState('all')
  const [busy, setBusy] = useState(false)
  const [creating, setCreating] = useState(false)
  const [confirm, setConfirm] = useState<'cancel' | 'confirm' | 'reschedule' | 'no-show'>()
  const [feedback, setFeedback] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    const queryString = beforeCursor ? '?before=' + encodeURIComponent(String(beforeCursor)) : ''
    void call<{ appointments: Appointment[]; nextBefore?: number }>(path + queryString, { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return
        setAppointments(result.appointments)
        setNextBefore(result.nextBefore)
      })
      .catch((error: unknown) => { if (!controller.signal.aborted) setFeedback(bookingError(error)) })
    return () => controller.abort()
  }, [path, revision, beforeCursor])

  const active = appointments?.find(item => item.id === activeId)
  const allStates = [...new Set(appointments?.map(item => item.status))]
  const allStaff = [...new Map((appointments ?? []).filter(a => a.staffName).map(a => [a.staffId, a.staffName!])).entries()]
  const firstDate = Date.parse(calendarDate + 'T00:00:00Z')
  const endDate = Number.isFinite(firstDate) ? new Date(firstDate + (mode === 'week' ? 7 : 1) * dayRange).toISOString().slice(0, 10) : ''
  const filtered = appointments?.filter(item => {
    if (filter !== 'all' && item.status !== filter) return false
    if (staffFilter !== 'all' && item.staffId !== staffFilter) return false
    if (mode === 'list') return true
    const date = localDate(item.start, item.timeZone ?? 'UTC')
    return date >= calendarDate && date < endDate
  }).sort((a, b) => a.start - b.start)

  async function update(start?: number) {
    if (!confirm || !active || !canCreate || busy) return
    setBusy(true); setFeedback('')
    try {
      const changed = await write<Appointment>(path + '/' + encodeURIComponent(active.id), { operation: confirm, start, version: active.version })
      setAppointments(previous => previous?.map(item => item.id === active.id ? { ...item, ...changed } : item))
      setConfirm(undefined)
      setRevision(value => value + 1)
    } catch (error) { setFeedback(bookingError(error)) }
    finally { setBusy(false) }
  }

  async function requestWorkflow(action:'attendance'|'reminder') {
    if (!active || !canCreate || busy) return
    setBusy(true);setFeedback('')
    try {
      await write(path+'/'+encodeURIComponent(active.id)+'/'+action,{revision:active.version},'POST',
        action==='reminder' ? {'Idempotency-Key':crypto.randomUUID()} : undefined)
      setFeedback(action==='attendance' ? 'Attendance confirmation requested.' : 'Reminder queued for the native inbox.')
      setRevision(value=>value+1)
    } catch(error) {setFeedback(bookingError(error))}
    finally {setBusy(false)}
  }

  const weekDays = Number.isFinite(firstDate)
    ? Array.from({ length: 7 }, (_, i) => new Date(firstDate + i * dayRange).toISOString().slice(0, 10))
    : []
  const shiftDate = (days: number) => {
    if (!Number.isFinite(firstDate)) return
    setCalendarDate(new Date(firstDate + days * dayRange).toISOString().slice(0, 10))
  }
  const formatDayLabel = (dayStr: string) =>
    new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
      .format(Date.parse(dayStr + 'T12:00:00Z'))
  const localHour = (time: number, zone = 'UTC') => Number(
    new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', hour: '2-digit' }).format(time)
  )
  const dayPeriods = [
    { key: 'morning', label: 'Morning · Before 12:00', test: (h: number) => h < 12 },
    { key: 'afternoon', label: 'Afternoon · 12:00–17:00', test: (h: number) => h >= 12 && h < 17 },
    { key: 'evening', label: 'Evening · After 17:00', test: (h: number) => h >= 17 },
  ]

  return (
    <div className="booking">
      <div className={active ? 'sv-workbench' : undefined} data-inspected={Boolean(active)}>
        <section className="panel booking-list sv-workbench-main" aria-labelledby="appointment-heading" style={active ? { border: 0, borderRadius: 0 } : undefined}>
          <div className="sv-section-head">
            <div>
              <h2 id="appointment-heading" className="booking-heading">Appointments</h2>
              <p className="muted text-sm">Day, week, and accessible list schedule backed by authoritative availability.</p>
            </div>
            <div className="booking-actions">
              {canCreate && (
                <Button type="button" variant="primary" aria-expanded={creating} onClick={() => setCreating(value => !value)}>
                  {creating ? 'Hide booking form' : 'New appointment'}
                </Button>
              )}
              <Button type="button" onClick={() => { setFeedback(''); setRevision(value => value + 1) }}>
                <RefreshCw size={15} aria-hidden="true" /> Reload appointments
              </Button>
            </div>
          </div>

          <div className="booking-grid mb-4">
            <Field label="Appointment view">
              <select className="ui-input" value={mode} onChange={event => setMode(event.target.value as typeof mode)}>
                <option value="list">Appointment list</option>
                <option value="day">Calendar day</option>
                <option value="week">Calendar week</option>
              </select>
            </Field>
            <Field label="Appointment status">
              <select className="ui-input" value={filter} onChange={event => setFilter(event.target.value)}>
                <option value="all">All statuses</option>
                {allStates.map(state => <option key={state} value={state}>{textStatus(state)}</option>)}
              </select>
            </Field>
            {allStaff.length > 0 && (
              <Field label="Staff filter">
                <select className="ui-input" value={staffFilter} onChange={event => setStaffFilter(event.target.value)}>
                  <option value="all">All staff</option>
                  {allStaff.map(([sid, sname]) => <option key={sid} value={sid}>{sname}</option>)}
                </select>
              </Field>
            )}
            {mode !== 'list' && (
              <Field label={mode === 'week' ? 'Start date (seven days)' : 'Calendar date'}>
                <input className="ui-input" type="date" value={calendarDate} onChange={event => setCalendarDate(event.target.value)} />
              </Field>
            )}
          </div>

          {mode !== 'list' && (
            <div className="sv-cal-toolbar" role="region" aria-label="Calendar navigation">
              <span className="text-sm font-medium">
                {mode === 'week' && weekDays[0] && weekDays[6]
                  ? `${formatDayLabel(weekDays[0])} – ${formatDayLabel(weekDays[6])}`
                  : formatDayLabel(calendarDate)}
                {filtered ? ` · ${filtered.length} ${filtered.length === 1 ? 'appointment' : 'appointments'}` : ''}
              </span>
              <div className="sv-actions">
                <Button type="button" size="compact" onClick={() => shiftDate(mode === 'week' ? -7 : -1)}>
                  Previous {mode === 'week' ? 'week' : 'day'}
                </Button>
                <Button type="button" size="compact" onClick={() => setCalendarDate(localDate(Date.now(), 'UTC'))}>
                  Today
                </Button>
                <Button type="button" size="compact" onClick={() => shiftDate(mode === 'week' ? 7 : 1)}>
                  Next {mode === 'week' ? 'week' : 'day'}
                </Button>
                <Button type="button" size="compact" onClick={() => setMode('list')}>
                  Accessible list view
                </Button>
              </div>
            </div>
          )}

          {feedback && <p role="alert" className="booking-notice mb-3">{feedback}</p>}
          {!appointments && !feedback && <SkeletonRows rows={4} />}
          {filtered && !filtered.length && (
            <EmptyState title="No appointments in this view" description="Adjust your date range, status, or staff filter, or create a new appointment." />
          )}

          {filtered && filtered.length > 0 && mode === 'week' && (
            <div className="sv-week-grid mb-4" aria-label="Weekly appointment grid">
              {weekDays.map(dayStr => {
                const items = filtered.filter(item => localDate(item.start, item.timeZone ?? 'UTC') === dayStr)
                return (
                  <div className="sv-week-day" key={dayStr}>
                    <div className="sv-week-day-head">
                      <span>
                        <CalendarDays size={13} style={{ display: 'inline', marginRight: '.25rem' }} aria-hidden="true" />
                        {formatDayLabel(dayStr)}
                      </span>
                      <span className="muted text-xs">{items.length}</span>
                    </div>
                    <ul className="sv-week-day-list">
                      {items.length === 0 ? (
                        <li className="muted text-xs p-1">No bookings</li>
                      ) : (
                        items.map(item => (
                          <li key={item.id}>
                            <button
                              type="button"
                              className="sv-cal-event"
                              data-status={item.status}
                              aria-pressed={activeId === item.id}
                              onClick={() => { setActiveId(item.id); setConfirm(undefined) }}
                            >
                              <time dateTime={new Date(item.start).toISOString()}>
                                {formattedTimeOnly(item.start, item.timeZone)} – {formattedTimeOnly(item.end, item.timeZone)}
                              </time>
                              <strong>{item.customerName || 'Visitor'}</strong>
                              <span className="muted">{item.serviceName ?? 'Appointment'}{item.staffName ? ` · ${item.staffName}` : ''} · {textStatus(item.status)}</span>
                            </button>
                          </li>
                        ))
                      )}
                    </ul>
                  </div>
                )
              })}
            </div>
          )}

          {filtered && filtered.length > 0 && mode === 'day' && (
            <div className="sv-day-periods mb-4" aria-label="Daily schedule by time block">
              {dayPeriods.map(period => {
                const items = filtered.filter(item => period.test(localHour(item.start, item.timeZone ?? 'UTC')))
                return (
                  <section className="sv-day-period" key={period.key} aria-label={period.label}>
                    <div className="sv-day-period-head">
                      <span>{period.label}</span>
                      <span className="muted">{items.length} {items.length === 1 ? 'visit' : 'visits'}</span>
                    </div>
                    {items.length === 0 ? (
                      <p className="sv-day-period-empty">No appointments scheduled in this time block.</p>
                    ) : (
                      <ul className="phase-rows">
                        {items.map(item => (
                          <li key={item.id}>
                            <div>
                              <strong>
                                {formattedTimeOnly(item.start, item.timeZone)} – {formattedTimeOnly(item.end, item.timeZone)} · {item.serviceName ?? 'Appointment'}
                              </strong>
                              <p className="muted">
                                {item.customerName || 'Visitor'} · {item.branchName}
                                {item.staffName ? ` · ${item.staffName}` : ''}
                              </p>
                              <p className="booking-status">{textStatus(item.status)}</p>
                            </div>
                            <Button
                              type="button"
                              size="compact"
                              aria-pressed={activeId === item.id}
                              onClick={() => { setActiveId(item.id); setConfirm(undefined) }}
                            >
                              View details
                            </Button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                )
              })}
            </div>
          )}

          {filtered && filtered.length > 0 && mode === 'list' && (
            <ul className="phase-rows">
              {filtered.map(item => (
                <li key={item.id}>
                  <div>
                    <strong>{item.serviceName ?? 'Appointment'}</strong>
                    <p className="muted">
                      {formattedDate(item.start, item.timeZone)} · {item.branchName} · {item.customerName}
                      {item.staffName ? ` · ${item.staffName}` : ''}
                    </p>
                    <p className="booking-status">{textStatus(item.status)}</p>
                  </div>
                  <Button
                    type="button"
                    size="compact"
                    aria-pressed={activeId === item.id}
                    onClick={() => { setActiveId(item.id); setConfirm(undefined) }}
                  >
                    View details
                  </Button>
                </li>
              ))}
            </ul>
          )}

          <div className="booking-actions mt-4">
            {beforeCursor !== undefined && <Button type="button" onClick={() => setBeforeCursor(undefined)}>Latest appointments</Button>}
            {nextBefore !== undefined && <Button type="button" onClick={() => setBeforeCursor(nextBefore)}>Older appointments</Button>}
          </div>
        </section>

        {active && (
          <section className={active ? 'sv-inspector p-5' : 'panel'} aria-labelledby="staff-appointment-heading">
            <div className="sv-detail-head" style={{ paddingInline: 0, paddingTop: 0 }}>
              <h3 className="booking-heading" id="staff-appointment-heading">Appointment details</h3>
              <Button variant="quiet" className="icon-button" aria-label="Close appointment details" onClick={() => { setActiveId(''); setConfirm(undefined) }}>
                <X aria-hidden="true" />
              </Button>
            </div>
            <div className="mt-3"><AppointmentDetail appointment={active} /></div>
            <div className="booking-actions mt-4">
              {canCreate && active.status==='confirmed' && active.start>Date.now() && <>
                {active.attendanceStatus==='unrequested' && <Button type="button" disabled={busy}
                  onClick={()=>void requestWorkflow('attendance')}>Request attendance confirmation</Button>}
                <Button type="button" disabled={busy} onClick={()=>void requestWorkflow('reminder')}>Queue reminder</Button>
              </>}
              {canCancel(active) && <Button type="button" onClick={() => exportCalendar(active)}>Download calendar file</Button>}
              {canCreate && !confirm && active.status === 'pending' && (
                <Button type="button" variant="primary" disabled={busy} onClick={() => setConfirm('confirm')}>Confirm appointment</Button>
              )}
              {canCreate && !confirm && active.status === 'confirmed' && active.start < Date.now() && (
                <Button type="button" disabled={busy} onClick={() => setConfirm('no-show')}>Mark missed appointment</Button>
              )}
              {canCreate && !confirm && canCancel(active) && active.start > Date.now() && (
                <Button type="button" disabled={busy} onClick={() => setConfirm('reschedule')}>Reschedule appointment</Button>
              )}
              {canCreate && !confirm && canCancel(active) && (
                <Button type="button" variant="danger" disabled={busy} onClick={() => setConfirm('cancel')}>Cancel appointment</Button>
              )}
            </div>
            {confirm === 'reschedule' && (
              <RescheduleForm appointment={active} busy={busy} close={() => setConfirm(undefined)} save={start => void update(start)} />
            )}
            {confirm && confirm !== 'reschedule' && (
              <div className="booking-notice mt-3">
                <p>
                  {confirm === 'cancel'
                    ? 'Cancel this appointment and release its reserved time?'
                    : confirm === 'no-show'
                      ? 'Mark the appointment as missed if its grace period has ended?'
                      : 'Confirm this pending appointment?'}
                </p>
                <div className="booking-actions mt-2">
                  <Button type="button" variant={confirm === 'cancel' ? 'danger' : 'primary'} disabled={busy} onClick={() => void update()}>
                    {confirm === 'cancel' ? 'Confirm cancellation' : 'Confirm status change'}
                  </Button>
                  <Button type="button" disabled={busy} onClick={() => setConfirm(undefined)}>Go back</Button>
                </div>
              </div>
            )}
            {canCreate && ['pending', 'confirmed', 'checked-in', 'waiting'].includes(active.status) && (
              <form className="booking-form mt-4" onSubmit={event => {
                event.preventDefault()
                const form = new FormData(event.currentTarget)
                void write(path + '/' + encodeURIComponent(active.id) + '/delay', {
                  delayMinutes: Number(form.get('delayMinutes')),
                  note: String(form.get('note') ?? '').trim(),
                }).then(() => { setFeedback('Appointment delay notice recorded.'); setRevision(v => v + 1) })
                  .catch((error: unknown) => setFeedback(bookingError(error)))
              }}>
                <div className="booking-grid">
                  <Field label="Delay (minutes)">
                    <input className="ui-input" name="delayMinutes" type="number" min="0" max="240" defaultValue={active.delayMinutes ?? 15} required />
                  </Field>
                  <Field label="Delay note (optional)">
                    <input className="ui-input" name="note" maxLength={200} defaultValue={active.delayNote ?? ''} />
                  </Field>
                </div>
                <div><Button type="submit" disabled={busy}>Record delay</Button></div>
              </form>
            )}
            {active.status === 'cancelled' && active.start > Date.now() && <WaitlistDesk key={active.id} endpoint={base} appointment={active} />}
            <VisitDocuments key={'documents-'+active.id} path={path+'/'+encodeURIComponent(active.id)+'/documents'} />
            {active.status==='completed' && <VisitCare key={'care-'+active.id} path={path+'/'+encodeURIComponent(active.id)+'/care'}
              timeZone={active.timeZone??'UTC'} />}
            {canCancel(active) && <StaffVisitAssistant key={'assistant-'+active.id} appointment={active}
              path={path+'/'+encodeURIComponent(active.id)+'/assistant'} onChanged={()=>setRevision(value=>value+1)} />}
          </section>
        )}
      </div>

      {creating && canCreate && <BookForm endpoint={base} guest={false} allowGroup={Boolean(policyBranches?.length)} onBooked={() => setRevision(value => value + 1)} />}
      {!!policyBranches?.length && <AdvancedScheduling endpoint={base} branches={policyBranches} />}
      {!!policyBranches?.length && <BookingPolicyEditor endpoint={base} branches={policyBranches} />}
      {canCreate && <GuestRecoveryPanel endpoint={base} />}
      {canCreate && <SeriesManagerPanel endpoint={base} onChanged={() => setRevision(value => value + 1)} />}
    </div>
  )
}

type SlotOffer = { id: string; start: number; expiresAt: number; appointmentId?: string | null; attempt?:string }
export function WaitlistPass({ id }: { id: string }) {
  const key = new URLSearchParams(location.hash.slice(1)).get('key') ?? ''
  const path = '/guest/waitlist/' + encodeURIComponent(id)
  const [offers, setOffers] = useState<SlotOffer[]>()
  const [history, setHistory] = useState<{ event: string; at: number; attempt: string }[]>([])
  const [withdrawn, setWithdrawn] = useState(false)
  const [confirmWithdrawal, setConfirmWithdrawal] = useState(false)
  const [questions, setQuestions] = useState<string[]>([])
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const attempts = useRef(new Map<string, string>())

  useEffect(() => {
    if (!key) return
    const controller = new AbortController()
    void call<{ offers: SlotOffer[]; questions: string[]; withdrawn: boolean; history: typeof history }>(path, { signal: controller.signal, headers: { 'X-Booking-Key': key } })
      .then(result => {
        if (!controller.signal.aborted) {
          setOffers(result.offers); setQuestions(result.questions); setWithdrawn(result.withdrawn); setHistory(result.history); setError('')
        }
      })
      .catch((reason: unknown) => { if (!controller.signal.aborted) { setOffers(undefined); setHistory([]); setError(bookingError(reason)) } })
    return () => controller.abort()
  }, [path, key, revision])

  useEffect(() => {
    const expiry = Math.min(...(offers ?? []).filter(offer => !offer.appointmentId).map(offer => offer.expiresAt))
    if (!Number.isFinite(expiry)) return
    const timer = setTimeout(() => {
      setOffers(current => current?.filter(offer => offer.appointmentId || offer.expiresAt > Date.now()))
      setRevision(value => value + 1)
    }, Math.max(0, expiry - Date.now()))
    return () => clearTimeout(timer)
  }, [offers])

  async function withdraw() {
    if (busy || withdrawn) return
    setBusy(true); setError('')
    try {
      await write(path + '/withdraw', {}, 'POST', { 'X-Booking-Key': key })
      setWithdrawn(true); setConfirmWithdrawal(false); setRevision(value => value + 1)
    } catch (reason) { setError(bookingError(reason)) }
    finally { setBusy(false) }
  }

  async function accept(event: FormEvent<HTMLFormElement>, offer: SlotOffer) {
    event.preventDefault()
    if (busy) return
    const data = new FormData(event.currentTarget)
    const answers = questions.map((_, index) => String(data.get('answer-' + index) ?? '').trim())
    const fingerprint = JSON.stringify([offer.id, offer.attempt, offer.expiresAt, answers])
    const attempt = attempts.current.get(fingerprint) ?? crypto.randomUUID()
    attempts.current.set(fingerprint, attempt)
    setBusy(true); setError('')
    try {
      await write(path, { offerId: offer.id, attempt:offer.attempt, expiresAt: offer.expiresAt, answers }, 'POST',
        { 'X-Booking-Key': key, 'Idempotency-Key': attempt })
      setRevision(value => value + 1)
    } catch (reason) { setError(bookingError(reason)) }
    finally { setBusy(false) }
  }

  return (
    <section className="panel booking" aria-labelledby="private-waitlist">
      <h1 id="private-waitlist" className="phase-title">Your waitlist</h1>
      {!key && <Message tone="warning">Open the complete private waitlist link.</Message>}
      {error && <p role="alert" className="booking-notice">{error}</p>}
      {key && <div><Button type="button" disabled={busy} onClick={() => setRevision(value => value + 1)}>Check for offers</Button></div>}
      {withdrawn && <p role="status" className="booking-notice">You left the waitlist. Any appointment you already accepted is unchanged.</p>}
      {offers?.length === 0 && !withdrawn && <p className="muted">No active offers. Check back later.</p>}
      {offers && !withdrawn && (confirmWithdrawal ? (
        <div className="booking-notice">
          <p>Leave the waitlist and decline any outstanding offers?</p>
          <div className="booking-actions mt-2">
            <Button type="button" variant="danger" disabled={busy} onClick={() => void withdraw()}>Confirm leaving waitlist</Button>
            <Button type="button" disabled={busy} onClick={() => setConfirmWithdrawal(false)}>Stay on waitlist</Button>
          </div>
        </div>
      ) : (
        <div><Button type="button" variant="danger" disabled={busy} onClick={() => setConfirmWithdrawal(true)}>Leave waitlist</Button></div>
      ))}
      {offers?.map(offer => (
        <div key={offer.id} className="booking-notice">
          <p><strong>Appointment at {formattedDate(offer.start)}</strong></p>
          {offer.appointmentId ? (
            <a className="text-link mt-2" href={guestHref(offer.appointmentId, key)}>Manage accepted appointment</a>
          ) : (
            !withdrawn && (
              <form className="booking-form mt-2" onSubmit={event => void accept(event, offer)}>
                <p>Offer expires at {formattedDate(offer.expiresAt)}. Availability is checked when you accept.</p>
                {questions.map((question, index) => (
                  <Field key={index} label={question}><input className="ui-input" name={'answer-' + index} maxLength={350} /></Field>
                ))}
                <div><Button type="submit" variant="primary" disabled={busy || offer.expiresAt <= Date.now()}>Accept this appointment</Button></div>
              </form>
            )
          )}
        </div>
      ))}
      {history.length > 0 && (
        <details className="mt-3">
          <summary>Offer history</summary>
          <ul className="queue-events">
            {history.map(({ event, at, attempt }) => (
              <li key={attempt + ':' + event}>{waitlistEventLabels[event] ?? event} · {formattedDate(at)}</li>
            ))}
          </ul>
        </details>
      )}
    </section>
  )
}

function WaitlistDesk({ endpoint, appointment }: { endpoint: string; appointment: Appointment }) {
  const [result, setResult] = useState<{ id: string; name: string }[]>()
  const [canReconcile, setCanReconcile] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [busy, setBusy] = useState(false)
  async function load() {
    setBusy(true)
    try {
      const data = await call<{ customers: { id: string; name: string }[]; canReconcile: boolean }>(
        endpoint + '/waitlist/' + encodeURIComponent(appointment.id))
      setResult(data.customers); setCanReconcile(data.canReconcile)
    }
    catch (error) { setFeedback(bookingError(error)) }
    finally { setBusy(false) }
  }
  async function offer(waitlistId: string) {
    setBusy(true)
    try {
      await write(endpoint + '/waitlist', { cancelledId: appointment.id, waitlistId })
      setFeedback('Offer posted to the selected visitor’s private waitlist for up to 15 minutes.')
      setResult(undefined)
    } catch (error) { setFeedback(bookingError(error)) }
    finally { setBusy(false) }
  }
  async function reconcile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const reason = String(new FormData(event.currentTarget).get('reason') ?? '').trim()
    setBusy(true); setFeedback('')
    try {
      await write(endpoint + '/waitlist/reconcile', { cancelledId: appointment.id, reason })
      await load()
      setFeedback('Availability verified. You can now post an offer to an eligible visitor.')
    } catch (error) { setFeedback(bookingError(error)) }
    finally { setBusy(false) }
  }
  return (
    <details className="mt-3">
      <summary>Offer this cancelled slot</summary>
      <div className="booking-actions mt-2"><Button type="button" disabled={busy} onClick={() => void load()}>Find opted-in visitors</Button></div>
      {feedback && <p role="status" className="mt-2">{feedback}</p>}
      {result?.length === 0 && <p className="mt-2 muted">No matching waitlist entries.</p>}
      {canReconcile && <form className="booking-form mt-2" onSubmit={event => void reconcile(event)}>
        <Field label="Reason for verifying this historical vacancy">
          <input className="ui-input" name="reason" required maxLength={160} />
        </Field>
        <div><Button disabled={busy} size="compact">Verify historical vacancy</Button></div>
      </form>}
      {result?.length ? (
        <ul className="phase-rows mt-2">
          {result.map(customer => (
            <li key={customer.id}>
              <span>{customer.name}</span>
              <Button type="button" size="compact" disabled={busy} onClick={() => void offer(customer.id)}>Post private offer</Button>
            </li>
          ))}
        </ul>
      ) : null}
    </details>
  )
}

type BranchPolicy = { approval: 'manual' | 'automatic'; cancellationNotice: number; reschedulingNotice: number }
function BookingPolicyEditor({ endpoint, branches }: { endpoint: string; branches: { id: string; name: string }[] }) {
  const [branch, setBranch] = useState('')
  const [settings, setSettings] = useState<BranchPolicy>()
  const [feedback, setFeedback] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!branch) return
    const controller = new AbortController()
    void call<BranchPolicy>(endpoint + '/booking-policy/' + encodeURIComponent(branch), { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setSettings(data) })
      .catch((error: unknown) => { if (!controller.signal.aborted) setFeedback(bookingError(error)) })
    return () => controller.abort()
  }, [endpoint, branch])
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    setBusy(true); setFeedback('')
    try {
      setSettings(await write<BranchPolicy>(endpoint + '/booking-policy', {
        branchId: branch, approval: data.get('approval'),
        cancellationNotice: Number(data.get('cancellation')), reschedulingNotice: Number(data.get('rescheduling')),
      }))
      setFeedback('Booking policy saved.')
    } catch (error) { setFeedback(bookingError(error)) }
    finally { setBusy(false) }
  }
  return (
    <details className="panel">
      <summary>Booking policy</summary>
      <div className="booking-grid mt-3">
        <Field label="Policy branch">
          <select className="ui-input" value={branch} onChange={event => {
            setBranch(event.target.value); setSettings(undefined); setFeedback('')
          }}>
            <option value="">Select a branch</option>
            {branches.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </Field>
        {feedback && <p role="status">{feedback}</p>}
      </div>
      {settings && (
        <form key={branch} className="booking-form mt-3" onSubmit={event => void save(event)}>
          <Field label="Appointment approval">
            <select className="ui-input" name="approval" defaultValue={settings.approval}>
              <option value="manual">Manager or receptionist approval</option>
              <option value="automatic">Automatic when available</option>
            </select>
          </Field>
          <div className="booking-grid">
            <Field label="Guest cancellation notice (minutes)">
              <input className="ui-input" name="cancellation" type="number" min="0" max="10080" defaultValue={settings.cancellationNotice} required />
            </Field>
            <Field label="Guest rescheduling notice (minutes)">
              <input className="ui-input" name="rescheduling" type="number" min="0" max="10080" defaultValue={settings.reschedulingNotice} required />
            </Field>
          </div>
          <div><Button type="submit" variant="primary" disabled={busy}>Save booking policy</Button></div>
        </form>
      )}
      {branch && <AppointmentJobs key={branch} path={endpoint + '/appointment-jobs/' + encodeURIComponent(branch)} />}
    </details>
  )
}

interface RecoveryEvent { id: string; kind: string; visitId: string; verificationMethod: string; recoveryMode?: string; verificationNote: string; status: string; expiresAt: number; createdAt: number }
interface RecoveryState { kind: string; visitId: string; generation: number; legacyProofRevoked: boolean; fullyRevoked: boolean; recoveryMode: string }
function GuestRecoveryPanel({ endpoint }: { endpoint: string }) {
  const [events, setEvents] = useState<RecoveryEvent[]>()
  const [states, setStates] = useState<RecoveryState[]>()
  const [issued, setIssued] = useState<{ recoveryId: string; exchange: string; verificationMethod: string; recoveryMode?: string; legacyProofRevoked?: boolean }>()
  const [feedback, setFeedback] = useState('')
  const [busy, setBusy] = useState(false)

  async function loadHistory() {
    setBusy(true); setFeedback('')
    try {
      const res = await call<{ events: RecoveryEvent[]; states?: RecoveryState[] }>(endpoint + '/guest-recovery')
      setEvents(res.events)
      setStates(res.states ?? [])
    } catch (error) { setFeedback(bookingError(error)) }
    finally { setBusy(false) }
  }

  async function submitAction(form: HTMLFormElement, pathSuffix: '' | '/restore') {
    const data = new FormData(form)
    setBusy(true); setFeedback(''); setIssued(undefined)
    try {
      const res = await write<{ recoveryId: string; exchange: string; verificationMethod: string; recoveryMode?: string; legacyProofRevoked?: boolean }>(
        endpoint + '/guest-recovery' + pathSuffix,
        {
          kind: String(data.get('kind')),
          visitId: String(data.get('visitId')).trim(),
          verificationMethod: String(data.get('verificationMethod')),
          recoveryMode: String(data.get('recoveryMode') ?? 'lost-device'),
          verificationNote: String(data.get('verificationNote')).trim(),
        },
      )
      setIssued(res)
      setFeedback(pathSuffix === '/restore' ? 'Guest access restored with fresh exchange.' : 'Staff-verified recovery exchange issued.')
      await loadHistory()
    } catch (error) { setFeedback(bookingError(error)) }
    finally { setBusy(false) }
  }

  async function revoke(kind: string, visitId: string) {
    setBusy(true); setFeedback('')
    try {
      await write(endpoint + '/guest-recovery/revoke', { kind, visitId })
      setIssued(undefined)
      setFeedback('Full guest credential access revoked.')
      await loadHistory()
    } catch (error) { setFeedback(bookingError(error)) }
    finally { setBusy(false) }
  }

  return (
    <details className="panel" onToggle={event => { if (event.currentTarget.open && !events) void loadHistory() }}>
      <summary>Staff-assisted guest credential recovery</summary>
      <form className="booking-form mt-2" onSubmit={event => { event.preventDefault(); void submitAction(event.currentTarget, '') }}>
        <div className="booking-grid">
          <Field label="Visit type">
            <select name="kind" className="ui-input" defaultValue="appointment">
              <option value="appointment">Appointment</option><option value="queue">Queue visit</option>
            </select>
          </Field>
          <Field label="Visit ID"><input name="visitId" className="ui-input" required maxLength={80} /></Field>
          <Field label="Recovery policy mode">
            <select name="recoveryMode" className="ui-input" defaultValue="lost-device">
              <option value="lost-device">Lost device (revoke old session)</option>
              <option value="compromised-link">Compromised link (revoke original URL + sessions)</option>
            </select>
          </Field>
          <Field label="Identity verification method">
            <select name="verificationMethod" className="ui-input" defaultValue="in-person-id">
              <option value="in-person-id">In-person ID check</option>
              <option value="branch-reference-check">Branch reference check</option>
              <option value="verified-callback-log">Verified callback log</option>
            </select>
          </Field>
          <Field label="Verification note" className="booking-wide">
            <input name="verificationNote" className="ui-input" required minLength={5} maxLength={240} placeholder="Recorded staff check evidence" />
          </Field>
        </div>
        <div className="booking-actions">
          <Button type="submit" variant="primary" disabled={busy}>Issue recovery exchange</Button>
          <Button type="button" disabled={busy} onClick={event => {
            const form = event.currentTarget.form
            if (form?.reportValidity()) void submitAction(form, '/restore')
          }}>Restore revoked access</Button>
          <Button type="button" variant="danger" disabled={busy} onClick={event => {
            const form = event.currentTarget.form
            if (!form) return
            const d = new FormData(form)
            const visitId = String(d.get('visitId') ?? '').trim()
            if (visitId) void revoke(String(d.get('kind')), visitId)
          }}>Revoke all visit access</Button>
          <Button type="button" disabled={busy} onClick={() => void loadHistory()}>Refresh recovery log</Button>
        </div>
      </form>
      {feedback && <p role="status" className="mt-2">{feedback}</p>}
      {issued && (
        <div className="booking-notice mt-2" role="status">
          <p>Recovery exchange (5-minute validity · {issued.recoveryMode ?? 'lost-device'}{issued.legacyProofRevoked ? ' · original link permanently revoked' : ''}): <code>{issued.exchange}</code></p>
        </div>
      )}
      {states && states.length > 0 && (
        <ul className="phase-rows mt-2">
          {states.map(st => (
            <li key={`${st.kind}:${st.visitId}`}>
              <span>{st.kind} · {st.visitId} · gen {st.generation} · {st.recoveryMode}{st.legacyProofRevoked ? ' · original revoked' : ''}{st.fullyRevoked ? ' · fully revoked' : ''}</span>
            </li>
          ))}
        </ul>
      )}
      {events && events.length > 0 && (
        <ul className="phase-rows mt-3">
          {events.map(item => (
            <li key={item.id}>
              <span>{item.kind} · {item.visitId} · {item.recoveryMode ?? 'lost-device'} · {item.verificationMethod} · {item.status}</span>
              {item.status === 'issued' && <Button type="button" size="compact" disabled={busy} onClick={() => void revoke(item.kind, item.visitId)}>Revoke</Button>}
            </li>
          ))}
        </ul>
      )}
    </details>
  )
}

function SeriesManagerPanel({ endpoint, onChanged }: { endpoint: string; onChanged: () => void }) {
  const [seriesId, setSeriesId] = useState('')
  const [preview, setPreview] = useState<{ start: number; available: boolean }[]>()
  const [feedback, setFeedback] = useState('')
  const [busy, setBusy] = useState(false)

  async function shift(event: FormEvent<HTMLFormElement>, previewOnly: boolean) {
    event.preventDefault()
    if (!seriesId.trim() || busy) return
    const shiftMinutes = Number(new FormData(event.currentTarget).get('shiftMinutes'))
    setBusy(true); setFeedback('')
    try {
      const res = await write<{ updated?: boolean; occurrences?: { start: number; available: boolean }[] }>(
        endpoint + '/booking-series/' + encodeURIComponent(seriesId.trim()),
        { shiftMinutes, preview: previewOnly },
        'PATCH',
      )
      setPreview(res.occurrences)
      if (!previewOnly && res.updated) {
        setFeedback('Remaining future occurrences in series shifted.')
        onChanged()
      } else if (previewOnly) {
        setFeedback(res.occurrences?.every(o => o.available) ? 'All future occurrences are available to shift.' : 'One or more shifted occurrences conflict.')
      }
    } catch (error) { setFeedback(bookingError(error)) }
    finally { setBusy(false) }
  }

  return (
    <details className="panel">
      <summary>Recurring series bulk management</summary>
      <form className="booking-form mt-2" onSubmit={event => void shift(event, true)}>
        <div className="booking-grid">
          <Field label="Series ID"><input className="ui-input" value={seriesId} onChange={event => setSeriesId(event.target.value)} required maxLength={80} /></Field>
          <Field label="Shift future sessions (minutes)"><input className="ui-input" type="number" name="shiftMinutes" defaultValue={60} min={-43200} max={43200} required /></Field>
        </div>
        <div className="booking-actions">
          <Button type="submit" disabled={busy}>Preview bulk shift</Button>
          <Button type="button" variant="primary" disabled={busy || !seriesId.trim()} onClick={event => {
            const form = event.currentTarget.form
            if (form) void shift({ preventDefault() {}, currentTarget: form } as FormEvent<HTMLFormElement>, false)
          }}>Apply bulk shift</Button>
        </div>
      </form>
      {feedback && <p role="status" className="mt-2">{feedback}</p>}
      {preview && (
        <ul className="phase-rows mt-2">
          {preview.map((occ, idx) => (
            <li key={idx}>
              <span>Occurrence {idx + 1} · {formattedDate(occ.start)} · {occ.available ? 'available' : 'conflict'}</span>
            </li>
          ))}
        </ul>
      )}
    </details>
  )
}

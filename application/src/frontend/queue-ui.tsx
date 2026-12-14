import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Button } from './components'
import { ApiFailure, call, describeError, write } from './identity-client'
import { useQueueLive } from './use-queue-live'
import './queue-ui.css'
import { QueueQr } from './queue-qr'
import { VisitNotifications } from './communications'
import { GuestPayment } from './payment'
import { VisitFeedback } from './visit-feedback'

interface Named { id: string; name: string; active?: boolean }
interface Branch extends Named { timeZone?: string }
interface Staff extends Named { branchIds?: string[]; availability?: string; availabilityStatus?: string }
interface Service extends Named { branchIds?: string[]; staffIds?: string[]; mode?: string }
interface DisplaySettings { enabled: boolean; announcement?: string; instructions?: string; delayMinutes?: number | null; branding?: { accentColor?: string; headerLabel?: string; showProgress?: boolean } }
type QueueAccess='manager'|'branch-administrator'|'receptionist'|'employee'
interface Lane extends Named {
  arrivalMinutes?:number;earlyMinutes?:number;lateMinutes?:number;fairnessMinutes?:number;burstLimit?:number
  latePolicy?:'allow-grace'|'demote-walkin'|'manual-triage'|'auto-noshow'
  weeklyHours?:string|null; departmentId?:string|null
  branchId: string; status: string; version: number; mode?: string; serviceId?: string; staffId?: string; dailyLimit?: number
  display?: DisplaySettings
}
interface Entry {
  id: string; laneId: string; customerName?: string; source: string; status: string; token: number; day: string
  displayToken?: string | null; originToken?: number | null; position?: number | null; manualOrder?: number | null
  serviceId: string; staffId?: string; version: number; priority?: number; estimate?: { min: number; max: number } | null
}
interface QueueBreak { id: string; laneId: string; startsAt: number; endsAt: number; reason: string }
interface QueueEvent { laneId: string; entryId?: string; version: number; status: string; at: number; reason?: string }
interface ConsolidationBatch { id: string; sourceLaneId: string; destinationLaneId: string; movedCount: number; createdAt: number }
interface Catalog { lanes: Lane[]; branches: Branch[]; services: Service[]; departments?: Named[] }
interface Dashboard extends Catalog { entries: Entry[]; staff: Staff[]; events: QueueEvent[]; appointments?: Appointment[]; access?:QueueAccess; consolidations?: ConsolidationBatch[]; breaks?: QueueBreak[] }
interface Pass { id: string; token: number; day: string; status: string; displayToken?: string | null }
interface GuestPass extends Pass {
  branchName?: string; businessName?: string; serviceName?: string; ahead?: number; position?: number | null; totalWaiting?: number
  estimate?: { min: number; max: number } | null; checkedIn?: boolean; checkedInAt?: number; lateArrival?: boolean
  appointmentId?: string | null
  appointmentAt?: number | null
  epoch: string; version: number; laneId?: string; laneStatus: string; serving: number[]; canCancel?: boolean; assignedStaffName?: string
  plannedServiceMinutes?: number; estimatedStart?: { earliest:number; latest:number } | null
}
interface WaitingSnapshot {
  businessName: string; branchName: string; laneStatus: string; serving: number[]; upcoming: number[]
  announcement?: string; instructions?: string; delayMinutes?: number | null; epoch: string; version: number
  branding?: { accentColor?: string; headerLabel?: string; showProgress?: boolean }
  estimate?: {min:number;max:number}|null
}
interface Appointment {
  id: string; branchId: string; serviceId: string; staffId: string; customerName?: string; status: string; start: number
}
type Command = { operation: string; laneId?: string; entryId?: string; version?: number; [field: string]: unknown }

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="queue-field">{label}{children}</label>
}

function words(value: string) { return value.replaceAll(/[-_]/g, ' ') }

function queueError(error: unknown) {
  if (error instanceof ApiFailure) {
    if (error.status === 409) return 'The queue changed or the requested action is unavailable. Refresh before trying again.'
    if (error.status === 404) return 'This queue or entry is unavailable.'
    if (error.status === 429) return 'Too many requests. Try again later.'
  }
  return describeError(error)
}

function generateGuestKey() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function offeringsForLane(services: Service[], lane: Lane) {
  return services.filter(service => service.active !== false && (!service.mode || service.mode !== 'appointment') &&
    (!service.branchIds || service.branchIds.includes(lane.branchId)) && (!lane.serviceId || lane.serviceId === service.id))
}

function JoinForm({ path, lane, services, internal, onJoined, initialService }: {
  path: string; lane: Lane; services: Service[]; internal?: boolean; onJoined?: () => void; initialService?: string
}) {
  const [serviceId, setServiceId] = useState(initialService ?? '')
  const [customerName, setCustomerName] = useState('')
  const [feedback, setFeedback] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmation, setConfirmation] = useState<{ pass: Pass; guestKey: string }>()
  const attempt = useRef<{ input: string; guestKey: string; requestKey: string } | undefined>(undefined)
  const offerings = offeringsForLane(services, lane)
  const selected = offerings.find(service => service.id === serviceId) ?? (offerings.length === 1 ? offerings[0] : undefined)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selected || !customerName.trim() || busy || lane.status !== 'open') return
    setBusy(true)
    setFeedback('')
    const data = { operation: internal ? 'join' : undefined, laneId: lane.id, serviceId: selected.id, customerName: customerName.trim() }
    const input = JSON.stringify(data)
    if (attempt.current?.input !== input) attempt.current = { input, guestKey: generateGuestKey(), requestKey: crypto.randomUUID() }
    const { guestKey, requestKey } = attempt.current
    try {
      const pass = await write<Pass>(path, { ...data, guestKey }, 'POST', { 'Idempotency-Key': requestKey })
      setConfirmation({ pass, guestKey })
      onJoined?.()
    } catch (error) { setFeedback(queueError(error)) }
    finally { setBusy(false) }
  }

  if (confirmation) {
    const { pass, guestKey } = confirmation
    return <div className="queue-message mt-3" role="status">
      <p>Queue token <strong>{pass.token}</strong> · {pass.day} · <span className="queue-state">{words(pass.status)}</span></p>
      <div className="queue-actions mt-2">
        <a className="text-link" href={'/queue-pass/' + encodeURIComponent(pass.id) + '#key=' + encodeURIComponent(guestKey)}>Open private queue pass</a>
        <Button type="button" onClick={() => { setConfirmation(undefined); setCustomerName(''); attempt.current = undefined }}>Register another visitor</Button>
      </div>
    </div>
  }
  if (lane.status !== 'open') return <p className="muted mt-3">This queue is currently {words(lane.status)}.</p>
  if (!offerings.length) return <p className="muted mt-3">No walk-in services are available in this lane.</p>
  return <form className="queue-form mt-3" onSubmit={event => void submit(event)}>
    <div className="queue-fields">
      <Field label="Walk-in service">
        <select className="ui-input" value={selected?.id ?? ''} onChange={event => setServiceId(event.target.value)} disabled={busy} required>
          <option value="">Select a service</option>
          {offerings.map(service => <option key={service.id} value={service.id}>{service.name}</option>)}
        </select>
      </Field>
      <Field label="Visitor name">
        <input className="ui-input" required maxLength={120} value={customerName} autoComplete="name" disabled={busy}
          onChange={event => setCustomerName(event.target.value)} />
      </Field>
    </div>
    {feedback && <p role="alert" className="queue-message">{feedback}</p>}
    <div><Button type="submit" disabled={busy || !selected || !customerName.trim()}>{busy ? 'Registering…' : 'Join walk-in queue'}</Button></div>
  </form>
}

export function WalkIn({ slug, branch, service }: { slug: string; branch?: string; service?: string }) {
  const heading = useId()
  const path = '/public/' + encodeURIComponent(slug) + '/walk-in'
  const [data, setData] = useState<Catalog>()
  const [laneId, setLaneId] = useState('')
  const [feedback, setFeedback] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    void call<Catalog>(path, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setData(result) })
      .catch((error: unknown) => { if (!controller.signal.aborted) setFeedback(queueError(error)) })
    return () => controller.abort()
  }, [path])

  const lanes = data?.lanes.filter(lane=>(!branch || lane.branchId===branch) &&
    (!service || offeringsForLane(data.services,lane).some(item=>item.id===service))) ?? []
  const lane = lanes.find(item => item.id === laneId) ?? (lanes.length === 1 ? lanes[0] : undefined)
  return <section className="panel queue-ui" aria-labelledby={heading}>
    <h2 id={heading} className="queue-heading">Join a walk-in queue</h2>
    {!data && !feedback && <p role="status" className="muted mt-3">Loading walk-in queues…</p>}
    {feedback && <p role="alert" className="queue-message mt-3">{feedback}</p>}
    {data && !lanes.length && <p className="muted mt-3">No walk-in queues are available now.</p>}
    {data && lanes.length > 0 && <div className="mt-3">
      <Field label="Walk-in lane">
        <select className="ui-input" value={lane?.id ?? ''} onChange={event => setLaneId(event.target.value)}>
          <option value="">Select a lane</option>
          {lanes.map(item => <option key={item.id} value={item.id}>{data.branches.find(branch => branch.id === item.branchId)?.name} · {item.name}</option>)}
        </select>
      </Field>
      {lane && <JoinForm key={lane.id} path={path} lane={lane} services={data.services} initialService={service} />}
    </div>}
  </section>
}

const laneActions: Readonly<Record<string, string[]>> = { open: ['pause', 'close'], paused: ['resume', 'close'], closed: ['reopen'] }
const entryActions: Readonly<Record<string, string[]>> = {
  waiting: ['call', 'skip', 'no-show', 'cancel', 'transfer'], called: ['serve', 'return', 'skip', 'no-show', 'cancel'],
  serving: ['complete'], skipped: ['recall', 'cancel'], 'no-show': ['return'],
}
const actionLabels: Readonly<Record<string, string>> = {
  call: 'Call', serve: 'Start service', complete: 'Complete', skip: 'Skip', recall: 'Recall', cancel: 'Cancel',
  pause: 'Pause lane', resume: 'Resume lane', close: 'Close lane', reopen: 'Reopen lane', transfer: 'Transfer',
  'no-show': 'Mark no-show', return: 'Return to queue',
}

function LaneForm({ branches, services, staff, departments = [], busy, submit }: {
  branches: Branch[]; services: Service[]; staff: Staff[]; departments?: (Named & { branchId?: string })[]; busy: boolean; submit: (command: Command) => Promise<boolean>
}) {
  const [branchId, setBranchId] = useState('')
  const [serviceId, setServiceId] = useState('')
  const branch = branches.find(item => item.id === branchId) ?? (branches.length === 1 ? branches[0] : undefined)
  const service = services.find(item => item.id === serviceId)
  const branchDepts = departments.filter(d => !d.branchId || d.branchId === branch?.id)

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!branch) return
    const form = event.currentTarget
    const data = new FormData(form)
    const name = String(data.get('name') ?? '').trim()
    if (!name) return
    const limit = data.get('dailyLimit')
    if (await submit({ operation: 'lane', branchId: branch.id, name, mode: data.get('mode'),
      departmentId: data.get('departmentId') || undefined,
      serviceId: serviceId || undefined, staffId: data.get('staffId') || undefined,
      dailyLimit: limit ? Number(limit) : undefined })) { form.reset(); setServiceId('') }
  }

  return <form className="queue-form mt-3" onSubmit={event => void save(event)}>
    <div className="queue-fields">
      <Field label="Lane name"><input className="ui-input" name="name" maxLength={100} required /></Field>
      <Field label="Lane branch">
        <select className="ui-input" value={branch?.id ?? ''} required onChange={event => { setBranchId(event.target.value); setServiceId('') }}>
          <option value="">Select a branch</option>
          {branches.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </Field>
      {branchDepts.length > 0 && <Field label="Department (optional)">
        <select className="ui-input" name="departmentId" disabled={!branch}>
          <option value="">All departments</option>
          {branchDepts.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
      </Field>}
      <Field label="Queue ordering">
        <select className="ui-input" name="mode" defaultValue="balanced">
          <option value="balanced">Balanced</option><option value="fcfs">First come, first served</option>
          <option value="appointment-priority">Appointment priority</option>
        </select>
      </Field>
      <Field label="Daily token limit (optional)"><input className="ui-input" type="number" name="dailyLimit" min="1" /></Field>
      <Field label="Lane service (optional)">
        <select className="ui-input" value={serviceId} onChange={event => setServiceId(event.target.value)} disabled={!branch}>
          <option value="">All eligible services</option>
          {services.filter(item => item.active !== false && (!item.branchIds || item.branchIds.includes(branch?.id ?? '')))
            .map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </Field>
      <Field label="Lane staff member (optional)">
        <select className="ui-input" key={(branch?.id ?? '') + serviceId} name="staffId" disabled={!branch}>
          <option value="">Any eligible staff</option>
          {staff.filter(item => item.active !== false && (!item.branchIds || item.branchIds.includes(branch?.id ?? '')) &&
              (!service?.staffIds || service.staffIds.includes(item.id))).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </Field>
    </div>
    <div><Button type="submit" disabled={busy || !branch}>Create lane</Button></div>
  </form>
}

function CheckIn({ lane, branch, appointments, busy, submit }: {
  lane: Lane; branch?: Branch; appointments?: Appointment[]; busy: boolean; submit: (command: Command) => Promise<boolean>
}) {
  const [appointmentId, setAppointmentId] = useState('')
  const eligible = appointments?.filter(item => item.status === 'confirmed' && item.branchId === lane.branchId &&
    (!lane.serviceId || item.serviceId === lane.serviceId) && (!lane.staffId || lane.staffId === item.staffId))
  return <form className="queue-form mt-3" onSubmit={event => {
    event.preventDefault()
    if (appointmentId) void submit({ operation: 'check-in', appointmentId, laneId: lane.id }).then(ok => { if (ok) setAppointmentId('') })
  }}>
    <Field label={eligible ? 'Confirmed appointment' : 'Appointment ID'}>
      {eligible ? <select className="ui-input" required value={appointmentId} onChange={event => setAppointmentId(event.target.value)}>
        <option value="">Select an appointment</option>
        {eligible.map(item => <option key={item.id} value={item.id}>
          {item.customerName} · {new Intl.DateTimeFormat(undefined, { timeZone: branch?.timeZone, dateStyle: 'short', timeStyle: 'short' }).format(item.start)}
        </option>)}
      </select> : <input className="ui-input" required value={appointmentId}
        onChange={event => setAppointmentId(event.target.value.trim())} />}
    </Field>
    <div><Button type="submit" disabled={busy || !appointmentId}>Check in appointment</Button></div>
  </form>
}

function QueueEntry({ entry, lane, data, staffId, busy, submit, access }: {
  entry: Entry; lane: Lane; data: Dashboard; staffId: string; busy: boolean; submit: (command: Command) => Promise<boolean>;access:QueueAccess
}) {
  const [pending, setPending] = useState('')
  const [targetLaneId, setTargetLaneId] = useState('')
  const targets = data.lanes.filter(item => item.id !== lane.id && item.branchId === lane.branchId && item.status === 'open' &&
    (!item.serviceId || item.serviceId === entry.serviceId) && (!item.staffId || !entry.staffId || item.staffId === entry.staffId))
  const actions = (entryActions[entry.status] ?? []).filter(action =>
    (access!=='employee' || ['serve','complete'].includes(action)) &&
    !(action === 'return' && entry.status === 'no-show' && entry.source === 'appointment') &&
    ((action !== 'call' && action !== 'serve') || lane.status === 'open') && (action !== 'transfer' || targets.length > 0))
  const staff = data.staff.find(item => item.id === entry.staffId)
  async function apply(operation: string) {
    if (await submit({ operation, laneId: lane.id, entryId: entry.id, version: entry.version,
      targetLaneId: operation === 'transfer' ? targetLaneId : undefined,
      staffId: operation === 'call' ? staffId || undefined : undefined })) setPending('')
  }

  return <li className="queue-entry">
    <div className="queue-entry-info">
      <span className="queue-token" aria-label={'Token ' + (entry.displayToken ?? entry.token)}>{entry.displayToken ?? entry.token}</span>
      <div><strong>{entry.customerName || 'Visitor'}</strong>
        <p className="muted">{data.services.find(item => item.id === entry.serviceId)?.name}
          {' · '}{words(entry.source)}{staff && ' · ' + staff.name}
          {entry.position != null && entry.status === 'waiting' && ` · Position #${entry.position}`}</p>
        {entry.status === 'waiting' && entry.estimate !== undefined && <p className="muted">
          {entry.estimate ? 'Estimated wait ' + entry.estimate.min + '–' + entry.estimate.max + ' minutes' : 'Wait estimate unavailable'}
        </p>}
      </div>
      <span className="queue-state">{words(entry.status)}</span>
    </div>
    {actions.length > 0 && <div className="queue-actions">
      {actions.map(action => <Button key={action} type="button" disabled={busy} onClick={() => {
        if (action === 'cancel' || action === 'transfer') setPending(action)
        else void apply(action)
      }}>{actionLabels[action]}</Button>)}
    </div>}
    {pending && <div className="queue-message">
      {pending === 'transfer' ? <Field label="Destination lane">
        <select className="ui-input" value={targetLaneId} onChange={event => setTargetLaneId(event.target.value)} disabled={busy}>
          <option value="">Select destination</option>{targets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </Field> : <p>Cancel token {entry.token}?</p>}
      <div className="queue-actions mt-2">
        <Button type="button" disabled={busy || (pending === 'transfer' && !targetLaneId)} onClick={() => void apply(pending)}>
          {pending === 'transfer' ? 'Confirm transfer' : 'Confirm cancellation'}
        </Button>
        <Button type="button" disabled={busy} onClick={() => setPending('')}>Go back</Button>
      </div>
    </div>}
    {access==='manager' && entry.status==='waiting' && <details className="queue-display-settings">
      <summary>Priority and assignment</summary>
      <form className="queue-actions mt-2" onSubmit={event=>{
        event.preventDefault()
        const form=new FormData(event.currentTarget)
        void submit({operation:'priority',laneId:lane.id,entryId:entry.id,version:entry.version,
          priority:Number(form.get('priority')),reason:form.get('reason')})
      }}>
        <Field label="Manual priority"><input name="priority" type="number" min="0" max="100" required className="ui-input" defaultValue={entry.priority ?? 0} /></Field>
        <Field label="Reason"><input name="reason" maxLength={160} className="ui-input" required /></Field>
        <Button disabled={busy}>Save priority</Button>
      </form>
      <form className="queue-actions mt-2" onSubmit={event => {
        event.preventDefault()
        const form = new FormData(event.currentTarget)
        void submit({ operation: 'reorder', laneId: lane.id, entryId: entry.id, version: entry.version,
          manualOrder: Number(form.get('manualOrder')), reason: form.get('reason') })
      }}>
        <Field label="Manual ordinal position"><input name="manualOrder" type="number" min="1" max="1000" required className="ui-input" defaultValue={entry.manualOrder ?? entry.position ?? 1} /></Field>
        <Field label="Position note"><input name="reason" maxLength={160} className="ui-input" required /></Field>
        <Button disabled={busy}>Save ordinal position</Button>
      </form>
      {!lane.staffId && <form className="queue-actions mt-2" onSubmit={event=>{
        event.preventDefault()
        const selected=new FormData(event.currentTarget).get('assigned')
        void submit({operation:'reassign',laneId:lane.id,entryId:entry.id,version:entry.version,staffId:selected || null})
      }}>
        <Field label="Assign staff"><select name="assigned" className="ui-input" defaultValue={entry.staffId ?? ''}>
          {entry.source==='walk-in' && <option value="">Automatic assignment</option>}
          {data.staff.filter(item=>(!item.branchIds || item.branchIds.includes(lane.branchId)) &&
            data.services.find(service=>service.id===entry.serviceId)?.staffIds?.includes(item.id)).map(item=>
            <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></Field><Button disabled={busy}>Save assignment</Button>
      </form>}
    </details>}
  </li>
}

function DisplayForm({ lane, slug, busy, submit }: {
  lane: Lane; slug?: string; busy: boolean; submit: (command: Command) => Promise<boolean>
}) {
  const display = lane.display
  const [saved, setSaved] = useState(false)
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    const delay = values.get('delay')
    setSaved(false)
    setSaved(await submit({ operation: 'display', laneId: lane.id, version: lane.version,
      enabled: values.has('enabled'), announcement: String(values.get('announcement') ?? '').trim(),
      instructions: String(values.get('instructions') ?? '').trim(), delayMinutes: delay ? Number(delay) : null,
      branding: {
        accentColor: String(values.get('accentColor') ?? '').trim() || undefined,
        headerLabel: String(values.get('headerLabel') ?? '').trim() || undefined,
        showProgress: values.has('showProgress'),
      } }))
  }
  const href = slug && display?.enabled ? '/waiting/' + encodeURIComponent(slug) + '/' + encodeURIComponent(lane.id) : undefined

  return <details className="queue-display-settings">
    <summary>Waiting room display</summary>
    <form className="queue-form mt-3" key={JSON.stringify(display)} onSubmit={event => void save(event)} onChange={() => setSaved(false)}>
      <label className="queue-toggle"><input type="checkbox" name="enabled" defaultChecked={display?.enabled} /> Enable public display</label>
      <Field label="Display header label (optional)"><input className="ui-input" name="headerLabel" maxLength={80} defaultValue={display?.branding?.headerLabel ?? ''} /></Field>
      <Field label="Display accent colour"><input className="ui-input" type="color" name="accentColor" defaultValue={display?.branding?.accentColor ?? '#0f766e'} /></Field>
      <label className="queue-toggle"><input type="checkbox" name="showProgress" defaultChecked={display?.branding?.showProgress ?? true} /> Show live progress meter</label>
      <Field label="Announcement"><textarea className="ui-input" name="announcement" rows={2} maxLength={200} defaultValue={display?.announcement} /></Field>
      <Field label="Visitor instructions"><textarea className="ui-input" name="instructions" rows={2} maxLength={280} defaultValue={display?.instructions} /></Field>
      <Field label="Expected delay in minutes (optional)">
        <input className="ui-input" name="delay" type="number" min={1} max={180} defaultValue={display?.delayMinutes ?? ''} />
      </Field>
      <div className="queue-actions">
        <Button type="submit" disabled={busy}>Save display settings</Button>
        {href && <a className="text-link" href={href} target="_blank" rel="noopener noreferrer">Open public waiting display</a>}
      </div>
      {saved && <p role="status" className="muted">Display settings saved.</p>}
    </form>
  </details>
}

function QueuePolicyForm({lane,busy,submit}:{lane:Lane;busy:boolean;submit:(command:Command)=>Promise<boolean>}) {
  const [error,setError]=useState('')
  const days=['Sun','Mon','Tue','Wed','Thu','Fri','Sat']
  const toTime=(value:number)=>String(Math.floor(value/60)).padStart(2,'0')+':'+String(value%60).padStart(2,'0')
  const hours=(lane.weeklyHours ? JSON.parse(lane.weeklyHours) as {weekday:number;startMinute:number;endMinute:number}[] : [])
    .map(window=>days[window.weekday]+' '+toTime(window.startMinute)+'-'+toTime(window.endMinute)).join('\n')
  const fields=[
    ['arrivalMinutes','Check-in window (minutes)',lane.arrivalMinutes ?? 30,1,90],
    ['earlyMinutes','Early call eligibility (minutes)',lane.earlyMinutes ?? 10,0,90],
    ['lateMinutes','Late priority grace (minutes)',lane.lateMinutes ?? 15,0,90],
    ['fairnessMinutes','Walk-in fairness threshold (minutes)',lane.fairnessMinutes ?? 40,5,240],
    ['burstLimit','Appointment burst limit',lane.burstLimit ?? 2,1,10],
  ] as const
  return <details className="queue-display-settings"><summary>Queue policy</summary>
    <form className="queue-form mt-3" key={lane.version} onSubmit={event=>{
      event.preventDefault()
      const form=new FormData(event.currentTarget)
      const daily=form.get('dailyLimit')
      const raw=String(form.get('weeklyHours') ?? '').trim()
      const weekly=raw ? raw.split(/\r?\n/).map(item=>/^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (\d\d):([0-5]\d)-(\d\d):([0-5]\d)$/.exec(item.trim())) : []
      if(weekly.some(item=>!item)) {setError('Use one interval per line, for example Mon 09:00-17:00.');return}
      setError('')
      void submit({operation:'policy',laneId:lane.id,version:lane.version,mode:form.get('mode'),latePolicy:form.get('latePolicy'),
        weeklyHours:raw ? weekly.map(item=>({weekday:days.indexOf(item![1]!),startMinute:Number(item![2])*60+Number(item![3]),
          endMinute:Number(item![4])*60+Number(item![5])})) : null,
        dailyLimit:daily?Number(daily):null,...Object.fromEntries(fields.map(([key])=>[key,Number(form.get(key))]))})
    }}>
      <div className="queue-fields">
        <Field label="Queue ordering"><select className="ui-input" name="mode" defaultValue={lane.mode ?? 'balanced'}>
          <option value="balanced">Balanced</option><option value="fcfs">First come, first served</option>
          <option value="appointment-priority">Appointment priority</option></select></Field>
        <Field label="Late arrival rule"><select className="ui-input" name="latePolicy" defaultValue={lane.latePolicy ?? 'allow-grace'}>
          <option value="allow-grace">Allow within grace period</option>
          <option value="demote-walkin">Demote to walk-in priority</option>
          <option value="manual-triage">Staff manual triage</option>
          <option value="auto-noshow">Eligible for no-show cutoff</option>
        </select></Field>
        {fields.map(([key,label,initial,min,max])=><Field key={key} label={label}>
          <input className="ui-input" type="number" name={key} defaultValue={initial} min={min} max={max} required /></Field>)}
        <Field label="Daily token limit"><input className="ui-input" type="number" name="dailyLimit" min="1" max="1000" defaultValue={lane.dailyLimit ?? ''} /></Field>
      </div>
      <Field label="Lane hours in branch time"><textarea name="weeklyHours" className="ui-input" rows={3} maxLength={650}
        placeholder="Mon 09:00-17:00" defaultValue={hours} /></Field>
      <p className="muted">Leave empty to use the regular staff and branch calendars.</p>
      {error && <p role="alert">{error}</p>}
      <div><Button disabled={busy}>Save queue policy</Button></div>
    </form>
  </details>
}

function LaneBreakPanel({ lane, breaks, busy, submit }: {
  lane: Lane; breaks: QueueBreak[]; busy: boolean; submit: (command: Command) => Promise<boolean>
}) {
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [reason, setReason] = useState('')
  const [error, setError] = useState('')
  const now = Date.now()
  const active = breaks.filter(item => item.endsAt > now)

  async function addBreak(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const startsAt = Date.parse(from + 'Z')
    const endsAt = Date.parse(to + 'Z')
    if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt) || endsAt <= startsAt) {
      setError('Enter valid break start and end times (UTC).')
      return
    }
    setError('')
    if (await submit({ operation: 'break', laneId: lane.id, version: lane.version, startsAt, endsAt, reason: reason.trim() })) {
      setFrom(''); setTo(''); setReason('')
    }
  }

  return <details className="queue-display-settings">
    <summary>One-off lane breaks ({active.length})</summary>
    <div className="queue-form mt-3">
      {active.length > 0 && <ul className="queue-events">
        {active.map(item => <li key={item.id}>
          <span>{new Date(item.startsAt).toISOString().slice(0, 16)}–{new Date(item.endsAt).toISOString().slice(0, 16)} · {item.reason}</span>
          <Button type="button" disabled={busy} onClick={() => void submit({ operation: 'end-break', laneId: lane.id, breakId: item.id, version: lane.version })}>End break</Button>
        </li>)}
      </ul>}
      <form className="queue-form" onSubmit={event => void addBreak(event)}>
        <div className="queue-fields">
          <Field label="Break start (UTC)"><input className="ui-input" type="datetime-local" required value={from} onChange={e => setFrom(e.target.value)} /></Field>
          <Field label="Break end (UTC)"><input className="ui-input" type="datetime-local" required value={to} onChange={e => setTo(e.target.value)} /></Field>
          <Field label="Break reason"><input className="ui-input" maxLength={160} required value={reason} onChange={e => setReason(e.target.value)} /></Field>
        </div>
        {error && <p role="alert">{error}</p>}
        <div><Button type="submit" disabled={busy}>Schedule lane break</Button></div>
      </form>
    </div>
  </details>
}

function LanePanel({ data, lane, path, slug, busy, reload, submit, access }: {
  data: Dashboard; lane: Lane; path: string; slug?: string; busy: boolean; reload: () => void; submit: (command: Command) => Promise<boolean>;access:QueueAccess
}) {
  const [staffId, setStaffId] = useState(lane.staffId ?? '')
  const [view, setView] = useState<'active' | 'all'>('active')
  const [form, setForm] = useState<'walk-in' | 'appointment'>()
  const branch = data.branches.find(item => item.id === lane.branchId)
  const entries = data.entries.filter(item => item.laneId === lane.id && (view === 'all' || Boolean(entryActions[item.status])))
  const staff = data.staff.filter(item => item.active !== false && (!item.branchIds || item.branchIds.includes(lane.branchId)))
  const laneEvents = data.events.filter(item => item.laneId === lane.id).slice(0, 20)
  const upcoming = data.appointments?.filter(item => item.branchId === lane.branchId && item.start > Date.now() &&
    item.status === 'confirmed' && (!lane.serviceId || lane.serviceId === item.serviceId) && (!lane.staffId || lane.staffId === item.staffId))
    .sort((a, b) => a.start - b.start).slice(0, 10)
  const timeFormat = new Intl.DateTimeFormat(undefined, { timeZone: branch?.timeZone, dateStyle: 'short', timeStyle: 'short' })

  return <div className="queue-form mt-3">
    <div className="queue-lane-title"><strong>{lane.name}</strong><span className="queue-state">{words(lane.status)}</span></div>
    <div className="queue-actions">
      {(access==='manager' || access==='branch-administrator') && (laneActions[lane.status] ?? []).map(operation => <Button key={operation} type="button" disabled={busy}
        onClick={() => void submit({ operation, laneId: lane.id, version: lane.version })}>{actionLabels[operation]}</Button>)}
      {access!=='employee' && <><Button type="button" disabled={busy || lane.status !== 'open'} aria-expanded={form === 'walk-in'}
        onClick={() => setForm(value => value === 'walk-in' ? undefined : 'walk-in')}>Register walk-in</Button>
      <Button type="button" disabled={busy || lane.status !== 'open'} aria-expanded={form === 'appointment'}
        onClick={() => setForm(value => value === 'appointment' ? undefined : 'appointment')}>Appointment check-in</Button></>}
    </div>
    {form === 'walk-in' && <JoinForm path={path} lane={lane} services={data.services} internal onJoined={reload} />}
    {form === 'appointment' && lane.status === 'open' && <CheckIn lane={lane} branch={branch} appointments={data.appointments} busy={busy} submit={submit} />}
    <div className="queue-fields">
      {access==='manager' && <Field label="Serving staff member">
        <select className="ui-input" value={staffId} disabled={Boolean(lane.staffId) || busy} onChange={event => setStaffId(event.target.value)}>
          <option value="">Automatic assignment</option>{staff.map(item => <option key={item.id} value={item.id}>
            {item.name}{item.availability && ' · ' + words(item.availability)}
          </option>)}
        </select>
      </Field>}
      <Field label="Queue entries"><select className="ui-input" value={view} onChange={event => setView(event.target.value as typeof view)}>
        <option value="active">Active entries</option><option value="all">All entries</option>
      </select></Field>
    </div>
    {access!=='employee' && <div><Button type="button" disabled={busy || lane.status !== 'open' || !entries.some(item => item.status === 'waiting')}
      onClick={() => void submit({ operation: 'next', laneId: lane.id, staffId: staffId || undefined, version: lane.version })}>Call next visitor</Button></div>}
    {entries.length ? <ul className="queue-list" aria-label="Queue entries">
      {entries.map(entry => <QueueEntry key={entry.id} entry={entry} lane={lane} data={data} staffId={staffId} busy={busy} submit={submit} access={access} />)}
    </ul> : <p className="muted">No entries in this view.</p>}
    {upcoming && <details>
      <summary>Upcoming appointments ({upcoming.length})</summary>
      {upcoming.length ? <ul className="queue-events">
        {upcoming.map(item => <li key={item.id}>
          <time dateTime={new Date(item.start).toISOString()}>{timeFormat.format(item.start)}</time>
          {' · '}{item.customerName || 'Visitor'}{' · '}{data.services.find(service => service.id === item.serviceId)?.name}
        </li>)}
      </ul> : <p className="muted mt-2">No upcoming confirmed appointments in this lane.</p>}
    </details>}
    {laneEvents.length > 0 && <details>
      <summary>Recent queue activity</summary>
      <ul className="queue-events">
        {laneEvents.map((event, index) => <li key={event.laneId + ':' + (event.entryId ?? '') + ':' + event.version + ':' + index}>
          <time dateTime={new Date(event.at).toISOString()}>{new Date(event.at).toLocaleString()}</time>
          {' · '}{words(event.reason || event.status)}
        </li>)}
      </ul>
    </details>}
    {(access==='manager' || access==='branch-administrator') && <QueuePolicyForm lane={lane} busy={busy} submit={submit} />}
    {(access==='manager' || access==='branch-administrator') && <LaneBreakPanel lane={lane} breaks={data.breaks?.filter(b => b.laneId === lane.id) ?? []} busy={busy} submit={submit} />}
    {access==='manager' && <DisplayForm lane={lane} slug={slug} busy={busy} submit={submit} />}
  </div>
}

function ConsolidationPanel({ path, data, busy, onConsolidated }: {
  path: string; data: Dashboard; busy: boolean; onConsolidated: () => void
}) {
  const [sourceId, setSourceId] = useState('')
  const [destId, setDestId] = useState('')
  const [preview, setPreview] = useState<{
    compatible: boolean; reasons: string[]; movedCount: number; activeClaims: number; skippedCount: number
    sourceLane: { id: string; name: string; version: number }
    destinationLane: { id: string; name: string; version: number }
    entries: { entryId: string; sourceToken: number; destinationToken: number; displayToken: string; customerName: string }[]
  }>()
  const [status, setStatus] = useState('')
  const [working, setWorking] = useState(false)
  const activeLanes = data.lanes.filter(l => l.status !== 'closed')
  const sameBranchDest = activeLanes.filter(l => l.id !== sourceId && (!sourceId || l.branchId === activeLanes.find(s => s.id === sourceId)?.branchId))

  async function runPreview() {
    if (!sourceId || !destId || working || busy) return
    setWorking(true); setStatus(''); setPreview(undefined)
    try {
      const res = await call<NonNullable<typeof preview>>(
        `${path}/consolidate/preview?source=${encodeURIComponent(sourceId)}&destination=${encodeURIComponent(destId)}`,
      )
      setPreview(res)
    } catch (error) { setStatus(queueError(error)) }
    finally { setWorking(false) }
  }

  async function confirmConsolidation() {
    if (!preview?.compatible || working || busy) return
    setWorking(true); setStatus('')
    try {
      const res = await write<{ movedCount: number }>(path + '/consolidate', {
        sourceLaneId: preview.sourceLane.id,
        destinationLaneId: preview.destinationLane.id,
        sourceVersion: preview.sourceLane.version,
        destinationVersion: preview.destinationLane.version,
      }, 'POST', { 'Idempotency-Key': crypto.randomUUID() })
      setPreview(undefined)
      setSourceId(''); setDestId('')
      setStatus(`Consolidated ${res.movedCount} waiting entries and closed source lane.`)
      onConsolidated()
    } catch (error) { setStatus(queueError(error)) }
    finally { setWorking(false) }
  }

  if (activeLanes.length < 2 && !status && !(data.consolidations?.length)) return null
  return <details className="queue-display-settings mt-3" open={Boolean(status) || undefined}>
    <summary>Consolidate compatible lanes</summary>
    <div className="queue-form mt-3">
      {activeLanes.length >= 2 && <>
        <div className="queue-fields">
          <Field label="Source lane (will close)">
            <select className="ui-input" value={sourceId} onChange={e => { setSourceId(e.target.value); setPreview(undefined) }}>
              <option value="">Select source lane</option>
              {activeLanes.map(l => <option key={l.id} value={l.id}>{l.name} ({l.mode})</option>)}
            </select>
          </Field>
          <Field label="Destination lane">
            <select className="ui-input" value={destId} onChange={e => { setDestId(e.target.value); setPreview(undefined) }}>
              <option value="">Select destination lane</option>
              {sameBranchDest.map(l => <option key={l.id} value={l.id}>{l.name} ({l.mode})</option>)}
            </select>
          </Field>
        </div>
        <div><Button type="button" disabled={!sourceId || !destId || working || busy} onClick={() => void runPreview()}>
          Preview consolidation
        </Button></div>
      </>}
      {status && <p role="status">{status}</p>}
      {preview && <div className="queue-message">
        <p><strong>{preview.compatible ? 'Compatible for consolidation' : 'Incompatible lanes'}</strong> · {preview.movedCount} waiting to move · {preview.activeClaims} active claims · {preview.skippedCount} skipped</p>
        {!preview.compatible && <ul className="mt-2">{preview.reasons.map(r => <li key={r}>{words(r)}</li>)}</ul>}
        {preview.compatible && preview.entries.length > 0 && <ul className="mt-2">
          {preview.entries.map(e => <li key={e.entryId}>
            {e.customerName}: original #{e.sourceToken} → {e.displayToken} (dest #{e.destinationToken})
          </li>)}
        </ul>}
        {preview.compatible && <div className="mt-2">
          <Button type="button" disabled={working || busy} onClick={() => void confirmConsolidation()}>Confirm lane consolidation</Button>
        </div>}
      </div>}
      {Boolean(data.consolidations?.length) && <ul className="queue-events mt-2">
        {data.consolidations!.map(c => <li key={c.id}>Consolidated {c.movedCount} entries ({c.sourceLaneId} → {c.destinationLaneId})</li>)}
      </ul>}
    </div>
  </details>
}

export function QueueDashboard({ id, slug, businessName, access='manager' }: { id: string; slug?: string; businessName?: string;access?:QueueAccess }) {
  const path = '/workspaces/' + encodeURIComponent(id) + '/queue'
  const heading = useId()
  const [data, setData] = useState<Dashboard>()
  const [laneId, setLaneId] = useState('')
  const [creating, setCreating] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const attempt = useRef<{ input: string; key: string } | undefined>(undefined)

  useEffect(() => {
    const controller = new AbortController()
    const readPath=laneId ? path+'?lane='+encodeURIComponent(laneId) : path
    void call<Dashboard>(readPath, { signal: controller.signal }).then(async result => {
      if (controller.signal.aborted) return
      setData(result)
      if (result.appointments) return
      const book = await call<{ appointments: Appointment[] }>(path.replace(/\/queue$/, '/appointments'), { signal: controller.signal }).catch(() => undefined)
      if (!controller.signal.aborted && book) setData({ ...result, appointments: book.appointments })
    }).catch((error: unknown) => { if (!controller.signal.aborted) setFeedback(queueError(error)) })
    return () => controller.abort()
  }, [path, laneId, revision])
  const lane = data?.lanes.find(item => item.id === laneId) ?? data?.lanes[0]

  function reload() { setRevision(value => value + 1) }
  async function submit(command: Command) {
    if (busy) return false
    setBusy(true)
    setFeedback('')
    const input = JSON.stringify(command)
    if (attempt.current?.input !== input) attempt.current = { input, key: crypto.randomUUID() }
    try {
      await write(path, command, 'POST', { 'Idempotency-Key': attempt.current.key })
      attempt.current = undefined
      reload()
      return true
    } catch (error) {
      setFeedback(queueError(error))
      if (error instanceof ApiFailure && error.status === 409) reload()
      return false
    } finally { setBusy(false) }
  }

  return <><section className="panel queue-ui" aria-labelledby={heading}>
    <h2 id={heading} className="queue-heading">Hybrid queue</h2>
    <div className="queue-actions mt-2">
      {data && access==='manager' && <Button type="button" disabled={busy} aria-expanded={creating} onClick={() => setCreating(value => !value)}>
        {creating ? 'Hide lane form' : 'New queue lane'}
      </Button>}
      <Button type="button" disabled={busy} onClick={() => { setFeedback(''); reload() }}>Refresh queue</Button>
    </div>
    {feedback && <p className="queue-message mt-3" role="alert">{feedback}</p>}
    {!data && !feedback && <p className="muted mt-3" role="status">Loading your queue…</p>}
    {data && creating && <LaneForm branches={data.branches.filter(item => item.active !== false)} services={data.services} staff={data.staff} departments={data.departments} busy={busy} submit={submit} />}
    {data && !lane && <p className="muted mt-3">There are no queue lanes yet.</p>}
    {data && lane && <div className="mt-3">
      <Field label="Queue lane"><select className="ui-input" value={lane.id} onChange={event => setLaneId(event.target.value)}>
        {data.lanes.map(item => <option key={item.id} value={item.id}>{data.branches.find(branch => branch.id === item.branchId)?.name} · {item.name}</option>)}
      </select></Field>
      <LanePanel key={lane.id} data={data} lane={lane} path={path} slug={slug} busy={busy} reload={reload} submit={submit} access={data.access??access} />
      {access === 'manager' && <ConsolidationPanel path={path} data={data} busy={busy} onConsolidated={reload} />}
    </div>}
  </section>
    {slug && businessName && data && <QueueQr slug={slug} businessName={businessName}
      lanes={data.lanes} branches={data.branches} services={data.services} />}
  </>
}

function PrivateVisitName({ path, accessKey }: { path: string; accessKey: string }) {
  const [name,setName]=useState('')
  const [loading,setLoading]=useState(false)
  const [error,setError]=useState(false)
  async function reveal() {
    if(name) { setName(''); return }
    setLoading(true); setError(false)
    try {
      const details=await call<{customerName:string}>(path+'/details',{headers:{'X-Queue-Key':accessKey}})
      setName(details.customerName)
    } catch { setError(true) }
    finally { setLoading(false) }
  }
  return <div>
    <Button type="button" disabled={loading} aria-expanded={Boolean(name)} onClick={()=>void reveal()}>
      {name ? 'Hide customer name' : 'Show customer name'}
    </Button>
    {name && <p>Customer name <strong>{name}</strong></p>}
    {error && <p role="status">Customer name is unavailable.</p>}
  </div>
}

export function QueuePass({ id }: { id: string }) {
  const [key, setKey] = useState(() => new URLSearchParams(location.hash.slice(1)).get('key') ?? '')
  const [feedback, setFeedback] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const path = '/guest/queue/' + encodeURIComponent(id)
  const { data: detail, error, loading, connection, refresh } = useQueueLive<GuestPass>(path, key, Boolean(key))

  useEffect(() => {
    function updateKey() {
      setKey(new URLSearchParams(location.hash.slice(1)).get('key') ?? '')
      setFeedback('')
      setConfirm(false)
    }
    window.addEventListener('hashchange', updateKey)
    return () => window.removeEventListener('hashchange', updateKey)
  }, [])

  async function cancel() {
    if (busy || !key || !detail?.canCancel) return
    setBusy(true)
    setFeedback('')
    try {
      await write(path, { operation: 'cancel' }, 'POST', { 'X-Queue-Key': key })
      setConfirm(false)
      refresh()
    } catch (error) { setFeedback(queueError(error)); refresh() }
    finally { setBusy(false) }
  }

  return <section className="panel queue-ui" aria-labelledby="queue-pass-heading">
    <h1 id="queue-pass-heading" className="queue-heading">Your queue pass</h1>
    {!key && <p className="muted mt-3">Open the complete private link from your queue confirmation.</p>}
    {key && loading && <p role="status" className="muted mt-3">Updating your queue pass…</p>}
    {(feedback || Boolean(error)) && <p role="alert" className="queue-message mt-3">{feedback || queueError(error)}</p>}
    {detail && key && <div className="queue-form mt-3">
      <p>{[detail.businessName, detail.branchName, detail.serviceName].filter(Boolean).join(' · ')}</p>
      <div className="queue-lane-title" aria-live="polite"><p>Token <strong>{detail.displayToken ?? detail.token}</strong> · {detail.day}</p>
        <span className="queue-state">{words(detail.status)}</span>
      </div>
      {detail.laneStatus && detail.laneStatus !== 'open' && <p className="queue-message">This queue is {words(detail.laneStatus)}.</p>}
      {detail.status === 'called' && <p className="queue-message" role="status">Your token has been called.</p>}
      {detail.position != null && detail.status === 'waiting' && <p>Queue position <strong>#{detail.position}</strong>{detail.totalWaiting ? ` of ${detail.totalWaiting}` : ''}</p>}
      {detail.totalWaiting != null && detail.position != null && detail.status === 'waiting' && (
        <progress value={Math.max(1, detail.totalWaiting - detail.position + 1)} max={Math.max(1, detail.totalWaiting)} aria-label="Queue progress" />
      )}
      {detail.checkedIn && <p>Check-in status: <strong>Checked in</strong>{detail.checkedInAt ? ` · ${new Date(detail.checkedInAt).toLocaleTimeString()}` : ''}</p>}
      {detail.lateArrival && <p role="status" className="queue-message">Checked in after appointment grace window; lane late-arrival rules apply.</p>}
      {detail.ahead !== undefined && detail.ahead !== null && detail.status === 'waiting' && <p>People ahead <strong>{detail.ahead}</strong></p>}
      {detail.status === 'waiting' && (detail.estimate ? <p>Estimated wait <strong>{detail.estimate.min}–{detail.estimate.max} minutes</strong></p> :
        <p className="muted">Wait estimate unavailable.</p>)}
      {detail.status === 'waiting' && detail.estimatedStart && <p>Estimated service start <strong>{new Intl.DateTimeFormat(undefined,
        {timeStyle:'short'}).formatRange(detail.estimatedStart.earliest,detail.estimatedStart.latest)}</strong></p>}
      {detail.plannedServiceMinutes != null && <p>Planned service duration <strong>{detail.plannedServiceMinutes} minutes</strong></p>}
      <PrivateVisitName key={id} path={path} accessKey={key}/>
      <p>Now serving <strong>{detail.serving?.length ? detail.serving.join(', ') : 'No token'}</strong></p>
      {detail.assignedStaffName && <p>Staff member <strong>{detail.assignedStaffName}</strong></p>}
      {detail.appointmentAt != null && <p>Appointment <time dateTime={new Date(detail.appointmentAt).toISOString()}>
        {new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'}).format(detail.appointmentAt)}</time></p>}
      {detail.appointmentId && <a className="text-link"
        href={'/appointment/' + encodeURIComponent(detail.appointmentId) + '#key=' + encodeURIComponent(key)}>View appointment details</a>}
      {detail.status === 'waiting' && detail.ahead != null && detail.ahead <= 1 && !['closed','paused'].includes(detail.laneStatus ?? '') &&
        <p role="status">Your turn is approaching.</p>}
      {connection === 'fallback' && <p className="muted">Live connection interrupted. Queue status refreshes periodically.</p>}
      {detail.canCancel && !confirm && <div><Button type="button" disabled={busy} onClick={() => setConfirm(true)}>Leave queue</Button></div>}
      {detail.canCancel && confirm && <div className="queue-message">
        <p>Cancel your token and leave this queue?</p>
        <div className="queue-actions mt-2">
          <Button type="button" disabled={busy} onClick={() => void cancel()}>Confirm leaving queue</Button>
          <Button type="button" disabled={busy} onClick={() => setConfirm(false)}>Keep token</Button>
        </div>
      </div>}
    </div>}
    {key && <div className="mt-3"><Button type="button" disabled={loading || busy} onClick={() => { setFeedback(''); refresh() }}>Refresh queue pass</Button>{typeof Notification !== 'undefined' && <Button type="button" onClick={() => { void Notification.requestPermission().then(res => setFeedback(`Open-page browser notifications: ${res} (fires only while page stays open).`)) }}>Enable open-page alerts</Button>}</div>}
    {key && detail && !detail.appointmentId && <VisitNotifications path={path+'/communications'} secret={key} header="X-Queue-Key" />}
    {key && detail?.status==='completed' && !detail.appointmentId &&
      <GuestPayment key={id+':'+key} path={path+'/payment'} secret={key} header="X-Queue-Key" />}
    {key && detail?.status==='completed' &&
      <VisitFeedback key={id+':'+key} path={path+'/feedback'} secret={key} />}
  </section>
}

function DisplayTokens({ title, tokens, empty }: { title: string; tokens: number[]; empty: string }) {
  return <div className="waiting-card">
    <h2>{title}</h2>
    {tokens.length > 0 ? <ul className="waiting-tokens" aria-label={title}>
      {tokens.map(token => <li key={token}>{token}</li>)}
    </ul> : <p className="muted">{empty}</p>}
  </div>
}

export function WaitingDisplay({ slug, laneId }: { slug: string; laneId: string }) {
  const path = '/public/' + encodeURIComponent(slug) + '/waiting/' + encodeURIComponent(laneId)
  const { data, error, loading, connection, refresh } = useQueueLive<WaitingSnapshot>(path,undefined,true,true)
  return <section className="panel queue-ui waiting-display" aria-labelledby="waiting-heading" style={data?.branding?.accentColor ? { borderTop: `4px solid ${data.branding.accentColor}` } : undefined}>
    <header className="waiting-heading">
      <div>
        <h1 id="waiting-heading" className="queue-heading">{data?.branding?.headerLabel || data?.businessName || 'Waiting room'}</h1>
        {data?.branchName && <p className="muted">{data.branchName}</p>}
      </div>
      {data?.laneStatus && <p className="queue-state waiting-state">{words(data.laneStatus)}</p>}
    </header>
    {loading && <p role="status" className="muted mt-3">Loading waiting room…</p>}
    {Boolean(error) && <p role="alert" className="queue-message mt-3">{queueError(error)}</p>}
    {data && <div className="queue-form mt-3">
      <p aria-live="polite">{data.estimate && !error && connection==='live'
        ? `Estimated wait across current waiting visits: ${data.estimate.min}–${data.estimate.max} minutes.`
        : 'An estimated wait range is currently unavailable.'}</p>
      <div className="waiting-grid" aria-live="polite">
        <DisplayTokens title="Now serving" tokens={data.serving} empty="No token is being served." />
        <DisplayTokens title="Waiting tokens" tokens={data.upcoming} empty="No tokens are waiting." />
      </div>
      {(data.announcement || data.instructions || data.delayMinutes != null) && <div className="waiting-message">
        {data.announcement && <p><strong>{data.announcement}</strong></p>}
        {data.delayMinutes != null && <p>Reported delay <strong>{data.delayMinutes} minutes</strong></p>}
        {data.instructions && <p>{data.instructions}</p>}
      </div>}
    </div>}
    <div className="queue-actions mt-3">
      <Button type="button" disabled={loading} onClick={refresh}>Refresh waiting display</Button>
      {connection === 'fallback' && !error && <p className="muted">Reconnecting to live updates…</p>}
    </div>
  </section>
}

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Plus, RefreshCw } from 'lucide-react'
import { Button, EmptyState, Input, Message, SkeletonRows, Status } from './components'
import { ApiFailure, call, describeError, write } from './identity-client'
import { AssistantSettings } from './assistant-settings'
import { IndustryTemplate } from './industry-template'
import './operations.css'

interface Versioned { id: string; version: number }
interface Named extends Versioned { name: string; active: boolean }
interface Branch extends Named { address: string; contact: string; timeZone: string; isDefault: boolean }
interface Department extends Named { branchId: string }
interface StaffLeaveRow { id: string; staffId: string; staffName: string; startsAt: number; endsAt: number; reason: string; status: string }
interface ServiceCalendarRow { serviceId: string; timeZone: string; weekly: (Window & { weekday: number })[]; overrides: { date: string; windows: Window[] }[] }
interface Staff extends Named {
  designation: string; bio: string; skills: string[]; specialisations: string[]
  userId: string | null; branchIds: string[]
  dailyBookingLimit?: number | null; dailyTokenLimit?: number | null; workloadTarget?: number | null
  experienceYears?: number | null; availabilityStatus?: 'available' | 'busy' | 'away'
  photoVisibility?: 'public' | 'private' | null; todayBookings?: number; todayTokens?: number
}
interface Service extends Named {
  description: string; categoryId: string | null; mode: 'appointment' | 'walk-in' | 'hybrid'
  durationMinutes: number; beforeMinutes: number; afterMinutes: number; priceMinor: number; currency: string
  dailyLimit: number | null; noticeMinutes: number; advanceMinutes: number; instructions: string; queuePriority?: number
  questions: string[]; branchIds: string[]; staffIds: string[]; hasPhoto?: boolean
}
interface Window { startMinute: number; endMinute: number }
interface Rule extends Versioned {
  scope: 'business' | 'branch' | 'staff'; scopeId: string
  week: (Window & { weekday: number })[]
  overrides: { date: string; windows: Window[] }[]
  blocked: { start: number; end: number }[]
}
interface OperationsView {
  branches: Branch[]; staff: Staff[]; categories: Named[]; services: Service[]; departments?: Department[]
  serviceCalendars?: ServiceCalendarRow[]; staffLeave?: StaffLeaveRow[]
  members: { userId: string; loginName: string }[]; rules: Rule[]; canManage: boolean
  mediaQuota?: { usedBytes: number; limitBytes: number; blobs: number }
}
type Entity = 'branch' | 'staff' | 'service' | 'category' | 'department'
type Pane = Entity | 'schedule'
const entities: Record<Entity, { plural: string; singular: string; data: 'branches' | 'staff' | 'services' | 'categories' | 'departments' }> = {
  branch: { plural: 'Branches', singular: 'branch', data: 'branches' },
  department: { plural: 'Departments', singular: 'department', data: 'departments' },
  staff: { plural: 'Staff', singular: 'staff profile', data: 'staff' },
  service: { plural: 'Services', singular: 'service', data: 'services' },
  category: { plural: 'Categories', singular: 'category', data: 'categories' },
}
const panes: { id: Pane; name: string }[] = [
  { id: 'branch', name: 'Branches' },
  { id: 'department', name: 'Departments' },
  { id: 'staff', name: 'Staff' },
  { id: 'service', name: 'Services' },
  { id: 'category', name: 'Categories' },
  { id: 'schedule', name: 'Hours and availability' },
]
const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const modes = { appointment: 'Appointment only', 'walk-in': 'Walk-in only', hybrid: 'Appointments and walk-ins' }

function Field({ label, children, wide = false }: { label: string; children: ReactNode; wide?: boolean }) {
  return <label className={'operations-field' + (wide ? ' operations-wide' : '')}><span>{label}</span>{children}</label>
}

function TextArea({ label, name, value, maxLength = 1500 }: { label: string; name: string; value?: string; maxLength?: number }) {
  return (
    <Field label={label} wide>
      <textarea className="ui-input" rows={3} name={name} defaultValue={value} maxLength={maxLength} />
    </Field>
  )
}

function Choices({ title, name, items, selected = [] }: {
  title: string; name: string; items: { id: string; name: string; active?: boolean }[]; selected?: string[]
}) {
  return (
    <fieldset className="operations-fieldset operations-wide">
      <legend>{title}</legend>
      {items.length === 0 && <p className="muted operations-hint">No eligible records are available.</p>}
      <div className="flex flex-wrap gap-3">
        {items.map(item => (
          <label key={item.id} className="operations-choice">
            <input name={name} type="checkbox" value={item.id} defaultChecked={selected.includes(item.id)}
              disabled={item.active === false && !selected.includes(item.id)} />
            {item.name}{item.active === false && ' (inactive)'}
          </label>
        ))}
      </div>
    </fieldset>
  )
}

function BranchFields({ item, defaultZone }: { item?: Branch; defaultZone: string }) {
  return (
    <>
      <Input id="ops-branch-timezone" label="IANA timezone" name="timeZone" defaultValue={item?.timeZone || defaultZone} required maxLength={65} />
      <Input id="ops-branch-address" label="Branch address" name="address" defaultValue={item?.address} maxLength={220} />
      <Input id="ops-branch-contact" label="Branch contact" name="contact" defaultValue={item?.contact} maxLength={90} />
      <label className="operations-choice"><input type="checkbox" name="isDefault" defaultChecked={item?.isDefault} /> Default branch</label>
    </>
  )
}

function NumericField({ label, name, value, min = 0, max, required = true }: {
  label: string; name: string; value?: number; min?: number; max: number; required?: boolean
}) {
  return <Field label={label}><input className="ui-input" type="number" name={name} min={min} max={max} step={1} defaultValue={value} required={required} /></Field>
}

function StaffFields({ item, view }: { item?: Staff; view: OperationsView }) {
  return (
    <>
      <Input id="ops-staff-designation" label="Designation" name="designation" defaultValue={item?.designation} maxLength={80} />
      <Field label="Associated account">
        <select className="ui-input" name="userId" defaultValue={item?.userId ?? ''}>
          <option value="">No associated account</option>
          {view.members.map(member => <option key={member.userId} value={member.userId}>{member.loginName}</option>)}
        </select>
      </Field>
      <NumericField label="Daily booking limit (branch-local day, optional)" name="dailyBookingLimit" min={1} max={1000} required={false} value={item?.dailyBookingLimit ?? undefined} />
      <NumericField label="Daily token limit across lanes (optional)" name="dailyTokenLimit" min={1} max={1000} required={false} value={item?.dailyTokenLimit ?? undefined} />
      <NumericField label="Workload target (daily balancing, optional)" name="workloadTarget" min={1} max={200} required={false} value={item?.workloadTarget ?? undefined} />
      <NumericField label="Experience (years, optional)" name="experienceYears" min={0} max={60} required={false} value={item?.experienceYears ?? undefined} />
      <Field label="Live availability status">
        <select className="ui-input" name="availabilityStatus" defaultValue={item?.availabilityStatus ?? 'available'}>
          <option value="available">Available</option>
          <option value="busy">Busy</option>
          <option value="away">Away</option>
        </select>
      </Field>
      <Input id="ops-staff-skills" label="Skills (comma-separated)" name="skills" defaultValue={item?.skills.join(', ')} maxLength={300} />
      <Input id="ops-staff-specialisations" label="Specialisations (comma-separated)" name="specialisations" defaultValue={item?.specialisations.join(', ')} maxLength={300} />
      <TextArea label="Biography" name="bio" value={item?.bio} maxLength={600} />
      <Choices title="Assigned branches" name="branchIds" items={view.branches} selected={item?.branchIds} />
    </>
  )
}

function ServiceFields({ item, view }: { item?: Service; view: OperationsView }) {
  return (
    <>
      <Field label="Category">
        <select className="ui-input" name="categoryId" defaultValue={item?.categoryId ?? ''}>
          <option value="">Uncategorised</option>
          {view.categories.map(category => (
            <option key={category.id} value={category.id} disabled={!category.active && item?.categoryId !== category.id}>
              {category.name}{!category.active && ' (inactive)'}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Service mode">
        <select className="ui-input" name="mode" defaultValue={item?.mode ?? 'hybrid'}>
          {Object.entries(modes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </Field>
      <NumericField label="Duration (minutes)" name="durationMinutes" min={5} max={480} value={item?.durationMinutes ?? 30} />
      <NumericField label="Buffer before (minutes)" name="beforeMinutes" max={120} value={item?.beforeMinutes ?? 0} />
      <NumericField label="Buffer after (minutes)" name="afterMinutes" max={120} value={item?.afterMinutes ?? 0} />
      <NumericField label="Price (minor units)" name="priceMinor" max={100000000} value={item?.priceMinor ?? 0} />
      <Field label="Currency (three-letter code)">
        <input className="ui-input" name="currency" required pattern="[A-Za-z]{3}" maxLength={3} defaultValue={item?.currency ?? 'INR'} />
      </Field>
      <NumericField label="Daily booking limit (optional)" name="dailyLimit" min={1} max={1000} required={false} value={item?.dailyLimit ?? undefined} />
      <NumericField label="Queue service priority (0–3)" name="queuePriority" min={0} max={3} value={item?.queuePriority ?? 0} />
      <NumericField label="Minimum notice (minutes)" name="noticeMinutes" max={43200} value={item?.noticeMinutes ?? 60} />
      <NumericField label="Advance window (minutes)" name="advanceMinutes" min={1} max={525600} value={item?.advanceMinutes ?? 43200} />
      <TextArea label="Description" name="description" value={item?.description} maxLength={600} />
      <TextArea label="Service instructions" name="instructions" value={item?.instructions} maxLength={600} />
      <TextArea label="Booking questions (one per line)" name="questions" value={item?.questions.join('\n')} />
      <Choices title="Available branches" name="branchIds" items={view.branches} selected={item?.branchIds} />
      <Choices title="Eligible staff" name="staffIds" items={view.staff} selected={item?.staffIds} />
    </>
  )
}

function readForm(kind: Entity, form: FormData) {
  const string = (key: string) => String(form.get(key) ?? '').trim()
  const strings = (key: string, separator: string) => string(key).split(separator).map(value => value.trim()).filter(Boolean)
  const ids = (key: string) => form.getAll(key).map(String)
  const shared = { kind, name: string('name'), active: form.has('active') }
  if (kind === 'branch') return {
    ...shared, address: string('address'), contact: string('contact'),
    timeZone: string('timeZone'), isDefault: form.has('isDefault'),
  }
  if (kind === 'staff') return {
    ...shared, designation: string('designation'), bio: string('bio'),
    skills: strings('skills', ','), specialisations: strings('specialisations', ','),
    userId: string('userId') || null, branchIds: ids('branchIds'),
    dailyBookingLimit: string('dailyBookingLimit') ? Number(string('dailyBookingLimit')) : null,
    dailyTokenLimit: string('dailyTokenLimit') ? Number(string('dailyTokenLimit')) : null,
    workloadTarget: string('workloadTarget') ? Number(string('workloadTarget')) : null,
    experienceYears: string('experienceYears') ? Number(string('experienceYears')) : null,
    availabilityStatus: string('availabilityStatus') || 'available',
  }
  if (kind === 'department') return { ...shared, branchId: string('branchId') }
  if (kind === 'service') return {
    ...shared, description: string('description'), categoryId: string('categoryId') || null, mode: string('mode'),
    durationMinutes: Number(string('durationMinutes')), beforeMinutes: Number(string('beforeMinutes')),
    afterMinutes: Number(string('afterMinutes')), priceMinor: Number(string('priceMinor')), currency: string('currency').toUpperCase(),
    dailyLimit: string('dailyLimit') ? Number(string('dailyLimit')) : null, noticeMinutes: Number(string('noticeMinutes')),
    queuePriority: Number(string('queuePriority')),
    advanceMinutes: Number(string('advanceMinutes')), instructions: string('instructions'),
    questions: strings('questions', '\n'), branchIds: ids('branchIds'), staffIds: ids('staffIds'),
  }
  return shared
}

function itemDetails(kind: Entity, item: Named, view: OperationsView): string {
  if (kind === 'branch') {
    const branch = item as Branch
    return [branch.isDefault ? 'Default branch' : '', branch.timeZone, branch.address].filter(Boolean).join(' · ')
  }
  if (kind === 'staff') {
    const staff = item as Staff
    const limitText = staff.dailyBookingLimit ? `Today ${staff.todayBookings ?? 0}/${staff.dailyBookingLimit} bookings` : undefined
    return [
      staff.designation,
      staff.experienceYears != null ? `${staff.experienceYears} yrs exp` : '',
      staff.availabilityStatus ? `Status: ${staff.availabilityStatus}` : '',
      limitText,
      staff.photoVisibility ? `Photo (${staff.photoVisibility})` : '',
      ...view.branches.filter(branch => staff.branchIds.includes(branch.id)).map(branch => branch.name),
    ].filter(Boolean).join(' · ')
  }
  if (kind === 'service') {
    const service = item as Service
    const category = view.categories.find(candidate => candidate.id === service.categoryId)
    return [modes[service.mode], service.durationMinutes + ' min', service.hasPhoto ? 'Has photo' : '', category?.name].filter(Boolean).join(' · ')
  }
  return ''
}

function EntityPhotoManager({ business, kind, entity, onChanged }: {
  business: string; kind: 'staff' | 'service'; entity: Staff | Service; onChanged: () => void
}) {
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [rev, setRev] = useState(0)
  const mediaPath = `/workspaces/${encodeURIComponent(business)}/media/${kind}/${encodeURIComponent(entity.id)}`
  const hasPhoto = kind === 'staff' ? Boolean((entity as Staff).photoVisibility) : Boolean((entity as Service).hasPhoto)
  const visibility = kind === 'staff' ? ((entity as Staff).photoVisibility ?? 'private') : 'public'

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const formData = new FormData(event.currentTarget)
    const file = formData.get('photo')
    if (!(file instanceof File) || !file.size || file.type !== 'image/png') {
      setStatus('Choose a valid PNG image.')
      return
    }
    const vis = kind === 'staff' ? String(formData.get('visibility') ?? 'private') : 'public'
    setBusy(true); setStatus('')
    try {
      await call(mediaPath, { method: 'PUT', body: file, headers: { 'Content-Type': 'image/png', 'X-Media-Visibility': vis } })
      setRev(r => r + 1); setStatus('Photograph saved.'); onChanged()
    } catch (error) { setStatus(describeError(error)) }
    finally { setBusy(false) }
  }

  async function remove() {
    setBusy(true); setStatus('')
    try {
      await call(mediaPath, { method: 'DELETE' })
      setRev(r => r + 1); setStatus('Photograph removed.'); onChanged()
    } catch (error) { setStatus(describeError(error)) }
    finally { setBusy(false) }
  }

  async function toggleVisibility(next: 'public' | 'private') {
    setBusy(true); setStatus('')
    try {
      await write(`/workspaces/${encodeURIComponent(business)}/media/staff/${encodeURIComponent(entity.id)}/visibility`, { visibility: next })
      setStatus(`Staff photograph visibility set to ${next}.`); onChanged()
    } catch (error) { setStatus(describeError(error)) }
    finally { setBusy(false) }
  }

  return (
    <section className="operations-fieldset mt-4" aria-label={kind + ' photograph'}>
      <h4 className="font-semibold text-sm">{kind === 'staff' ? 'Employee photograph' : 'Service photograph'}</h4>
      <p className="operations-hint muted">
        PNG only. {kind === 'staff' ? 'Up to 256 × 256 and 16 KiB. Private by default.' : 'Up to 320 × 240 and 24 KiB.'}
      </p>
      {hasPhoto && (
        <div className="mt-2">
          <img src={'/api/v2' + mediaPath + '?v=' + rev} alt={entity.name + ' photograph'} style={{ maxWidth: '96px', maxHeight: '96px', borderRadius: '6px' }} />
          {kind === 'staff' && (
            <div className="operations-actions mt-2">
              <Button type="button" size="compact" disabled={busy} onClick={() => void toggleVisibility(visibility === 'public' ? 'private' : 'public')}>
                {visibility === 'public' ? 'Make photograph private' : 'Publish photograph'}
              </Button>
            </div>
          )}
        </div>
      )}
      <form className="operations-form mt-2" onSubmit={e => void upload(e)}>
        <Input id={'entity-photo-' + entity.id} label="Upload PNG photograph" name="photo" type="file" accept="image/png" required />
        {kind === 'staff' && (
          <Field label="Initial visibility">
            <select name="visibility" className="ui-input" defaultValue={visibility}>
              <option value="private">Private (workspace only)</option>
              <option value="public">Public (visible on booking page)</option>
            </select>
          </Field>
        )}
        <div className="operations-actions">
          <Button type="submit" size="compact" disabled={busy}>Save photograph</Button>
          {hasPhoto && <Button type="button" size="compact" variant="danger" disabled={busy} onClick={() => void remove()}>Remove photograph</Button>}
        </div>
      </form>
      {status && <p role="status" className="operations-hint mt-2">{status}</p>}
    </section>
  )
}

function EntityPane({ businessId, kind, view, busy, save, reload }: {
  businessId: string; kind: Entity; view: OperationsView; busy: boolean; save: (payload: unknown) => Promise<boolean>; reload: () => void
}) {
  const { plural, singular, data } = entities[kind]
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('all')
  const [editing, setEditing] = useState<string>()
  const [creating, setCreating] = useState(false)
  const entries = view[data] ?? []
  const editable = entries.find(item => item.id === editing)
  const filtered = entries.filter(item =>
    (item.name + ' ' + itemDetails(kind, item, view)).toLowerCase().includes(search.trim().toLowerCase()) &&
    (status === 'all' || item.active === (status === 'active')),
  )
  function close() { setCreating(false); setEditing(undefined) }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const payload = readForm(kind, new FormData(event.currentTarget))
    if (await save(editable ? { ...payload, id: editable.id, version: editable.version } : payload)) close()
  }

  return (
    <div className="grid gap-4">
      <section className="panel" aria-labelledby="ops-entities-heading">
        <header className="operations-heading">
          <div><h3 className="phase-section-heading" id="ops-entities-heading">{plural}</h3></div>
          {view.canManage && (
            <Button type="button" variant="primary" onClick={() => { setEditing(undefined); setCreating(true) }}>
              <Plus size={16} aria-hidden="true" /> Add {singular}
            </Button>
          )}
        </header>
        <div className="operations-filters">
          <div className="operations-search">
            <Input id="ops-search" label={'Search ' + plural.toLowerCase()} type="search" value={search} onChange={event => setSearch(event.target.value)} />
          </div>
          <Field label="Record status">
            <select className="ui-input" value={status} onChange={event => setStatus(event.target.value)}>
              <option value="all">All records</option>
              <option value="active">Active</option>
              <option value="inactive">Inactive</option>
            </select>
          </Field>
        </div>
        {filtered.length === 0 ? (
          <EmptyState
            title={entries.length ? 'No records match these filters.' : `No ${plural.toLowerCase()} configured`}
            description="Create a record or clear the current search filter."
          />
        ) : (
          <ul className="phase-rows">
            {filtered.map(item => (
              <li key={item.id}>
                <div>
                  <div className="operations-title-row">
                    <strong>{item.name}</strong>
                    <Status tone={item.active ? 'success' : 'neutral'}>{item.active ? 'Active' : 'Inactive'}</Status>
                  </div>
                  {itemDetails(kind, item, view) && <p className="operations-details muted mt-1">{itemDetails(kind, item, view)}</p>}
                </div>
                {view.canManage && (
                  <Button type="button" size="compact" aria-label={'Edit ' + item.name} onClick={() => { setCreating(false); setEditing(item.id) }}>
                    Edit
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {view.canManage && (creating || editable) && (
        <section className="panel" aria-labelledby="ops-edit-heading">
          <div className="sv-section-head">
            <h3 id="ops-edit-heading" className="phase-section-heading">{creating ? 'Add ' + singular : 'Edit ' + editable?.name}</h3>
          </div>
          <form className="operations-form" key={editable ? editable.id + '-' + editable.version : 'new'} onSubmit={event => void submit(event)}>
            <div className="operations-grid">
              <Input
                id="ops-record-name"
                label={kind === 'staff' ? 'Staff name' : kind === 'branch' ? 'Branch name' : kind === 'service' ? 'Service name' : kind === 'department' ? 'Department name' : 'Category name'}
                name="name"
                required
                maxLength={80}
                defaultValue={editable?.name}
              />
              <label className="operations-choice"><input name="active" type="checkbox" defaultChecked={editable?.active ?? true} /> Active</label>
              {kind === 'department' && (
                <Field label="Branch">
                  <select className="ui-input" name="branchId" required defaultValue={(editable as Department | undefined)?.branchId ?? view.branches[0]?.id ?? ''}>
                    <option value="">Choose a branch</option>
                    {view.branches.filter(b => b.active).map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
                  </select>
                </Field>
              )}
              {kind === 'branch' && (
                <BranchFields item={editable as Branch | undefined} defaultZone={view.branches.find(branch => branch.isDefault)?.timeZone ?? 'UTC'} />
              )}
              {kind === 'staff' && <StaffFields item={editable as Staff | undefined} view={view} />}
              {kind === 'service' && <ServiceFields item={editable as Service | undefined} view={view} />}
            </div>
            {kind === 'branch' && <p className="operations-hint muted">Set a branch inactive to archive it and retain its history.</p>}
            <div className="operations-actions">
              <Button type="submit" variant="primary" className="operations-primary" disabled={busy}>Save {singular}</Button>
              <Button type="button" onClick={close} disabled={busy}>Cancel</Button>
            </div>
          </form>
          {editable && (kind === 'staff' || kind === 'service') && (
            <EntityPhotoManager business={businessId} kind={kind} entity={editable as Staff | Service} onChanged={reload} />
          )}
        </section>
      )}
    </div>
  )
}

type Scope = Rule['scope']
type TimeEntry = { key: string; from: string; to: string }
type WeekEntry = TimeEntry & { weekday: string }
type OverrideEntry = TimeEntry & { date: string; closed: boolean }

const splitClock = (minute: number) => String(Math.floor(minute / 60)).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0')
const utcEntry = (time: number) => new Date(time).toISOString().slice(0, 16)
const rowKey = () => crypto.randomUUID()
const editableWindow = (window?: Window): TimeEntry => ({
  key: rowKey(), from: splitClock(window?.startMinute ?? 540), to: splitClock(window?.endMinute ?? 1020),
})
function minuteOfDay(value: string, end = false) {
  if (end && value === '24:00') return 1440
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new Error('Enter each time as HH:MM, for example 09:00.')
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3))
}
function buildWindow(row: TimeEntry): Window {
  const startMinute = minuteOfDay(row.from)
  const endMinute = minuteOfDay(row.to, true)
  if (startMinute === endMinute) throw new Error('Choose different start and end times. Use 24:00 for midnight at the end of the day.')
  return { startMinute, endMinute }
}
function applyOverride(overrides: Map<string, Window[]>, row: OverrideEntry) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date)) throw new Error('Choose a date for each holiday or special-hours entry.')
  const previous = overrides.get(row.date)
  if (row.closed ? previous !== undefined : previous?.length === 0) {
    throw new Error('A closed date cannot contain another holiday or opening interval.')
  }
  overrides.set(row.date, row.closed ? [] : [...previous ?? [], buildWindow(row)])
}

function TimeFields({ row, onChange, disabled = false }: {
  row: TimeEntry; onChange: (value: { from?: string; to?: string }) => void; disabled?: boolean
}) {
  return (
    <>
      <Field label="From (HH:MM)">
        <input className="ui-input" value={row.from} disabled={disabled} required pattern="[0-9]{2}:[0-9]{2}" onChange={event => onChange({ from: event.target.value })} />
      </Field>
      <Field label="To (HH:MM)">
        <input className="ui-input" value={row.to} disabled={disabled} required pattern="[0-9]{2}:[0-9]{2}" onChange={event => onChange({ to: event.target.value })} />
      </Field>
    </>
  )
}

function ScheduleForm({ scope, scopeId, rule, busy, save }: {
  scope: Scope; scopeId: string; rule?: Rule; busy: boolean; save: (payload: unknown) => Promise<boolean>
}) {
  const [week, setWeek] = useState<WeekEntry[]>(() => rule?.week.map(window =>
    ({ ...editableWindow(window), weekday: String(window.weekday) })) ?? [])
  const [overrides, setOverrides] = useState<OverrideEntry[]>(() => rule?.overrides.flatMap<OverrideEntry>(({ date, windows }) =>
    windows.length ? windows.map(window => ({ ...editableWindow(window), date, closed: false }))
      : [{ ...editableWindow(), date, closed: true }]) ?? [])
  const [blocked, setBlocked] = useState<TimeEntry[]>(() => rule?.blocked.map(interval =>
    ({ key: rowKey(), from: utcEntry(interval.start), to: utcEntry(interval.end) })) ?? [])
  const [error, setError] = useState('')

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    try {
      const result = new Map<string, Window[]>()
      for (const row of overrides) applyOverride(result, row)
      const payload = {
        kind: 'schedule', scope, scopeId,
        ...(rule ? { id: rule.id, version: rule.version } : {}),
        week: week.map(row => ({ ...buildWindow(row), weekday: Number(row.weekday) })),
        overrides: [...result.entries()].map(([date, windows]) => ({ date, windows })),
        blocked: blocked.map(row => {
          const start = Date.parse(row.from + 'Z'), end = Date.parse(row.to + 'Z')
          if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error('Each unavailable interval needs an end after its start.')
          return { start, end }
        }),
      }
      await save(payload)
    } catch (exception) {
      setError(exception instanceof Error ? exception.message : 'Schedule could not be saved.')
    }
  }

  return (
    <form className="operations-form" onSubmit={event => void submit(event)}>
      <fieldset className="operations-fieldset" disabled={busy}>
        <legend>Weekly hours</legend>
        <p className="operations-hint muted">Times use the schedule’s timezone. An end before its start closes the next morning.</p>
        {week.length === 0 && <p className="muted operations-hint">No weekly intervals.</p>}
        {week.map((row, index) => {
          const update = (value: Partial<WeekEntry>) => setWeek(rows => rows.map(entry => entry.key === row.key ? { ...entry, ...value } : entry))
          return (
            <div className="operations-rule" key={row.key}>
              <Field label="Day">
                <select className="ui-input" value={row.weekday} onChange={event => update({ weekday: event.target.value })}>
                  {days.map((day, value) => <option key={day} value={value}>{day}</option>)}
                </select>
              </Field>
              <TimeFields row={row} onChange={update} />
              <Button type="button" size="compact" aria-label={'Remove weekly interval ' + (index + 1)}
                onClick={() => setWeek(rows => rows.filter(entry => entry.key !== row.key))}>Remove</Button>
            </div>
          )
        })}
        <div><Button type="button" size="compact" onClick={() => setWeek(rows => [...rows, { ...editableWindow(), weekday: '1' }])}>Add weekly interval</Button></div>
      </fieldset>

      <fieldset className="operations-fieldset" disabled={busy}>
        <legend>Holidays and special opening hours</legend>
        <p className="operations-hint muted">A date replaces that day’s usual hours. Use another row for each additional interval.</p>
        {overrides.map((row, index) => {
          const update = (value: Partial<OverrideEntry>) => setOverrides(rows => rows.map(entry => entry.key === row.key ? { ...entry, ...value } : entry))
          return (
            <div className="operations-rule" key={row.key}>
              <div>
                <Field label="Local date"><input className="ui-input" type="date" value={row.date} required onChange={event => update({ date: event.target.value })} /></Field>
                <label className="operations-choice"><input type="checkbox" checked={row.closed} onChange={event => update({ closed: event.target.checked })} /> Closed all day</label>
              </div>
              <TimeFields row={row} onChange={update} disabled={row.closed} />
              <Button type="button" size="compact" aria-label={'Remove date exception ' + (index + 1)}
                onClick={() => setOverrides(rows => rows.filter(entry => entry.key !== row.key))}>Remove</Button>
            </div>
          )
        })}
        <div><Button type="button" size="compact" onClick={() => setOverrides(rows => [...rows, { ...editableWindow(), date: '', closed: true }])}>Add date exception</Button></div>
      </fieldset>

      <fieldset className="operations-fieldset" disabled={busy}>
        <legend>Breaks, leave and temporary closures</legend>
        <p className="operations-hint muted">Enter exact dates and times in UTC for one-off unavailable intervals.</p>
        {blocked.map((row, index) => {
          const update = (value: Partial<TimeEntry>) => setBlocked(rows => rows.map(entry => entry.key === row.key ? { ...entry, ...value } : entry))
          return (
            <div className="operations-rule" key={row.key}>
              <Field label="Unavailable from (UTC)"><input className="ui-input" type="datetime-local" required value={row.from} onChange={event => update({ from: event.target.value })} /></Field>
              <Field label="Unavailable to (UTC)"><input className="ui-input" type="datetime-local" required value={row.to} onChange={event => update({ to: event.target.value })} /></Field>
              <Button type="button" size="compact" aria-label={'Remove unavailable interval ' + (index + 1)}
                onClick={() => setBlocked(rows => rows.filter(entry => entry.key !== row.key))}>Remove</Button>
            </div>
          )
        })}
        <div><Button type="button" size="compact" onClick={() => setBlocked(rows => [...rows, { key: rowKey(), from: '', to: '' }])}>Add unavailable interval</Button></div>
      </fieldset>

      {error && <p className="operations-status" role="alert">{error}</p>}
      <div><Button type="submit" variant="primary" className="operations-primary" disabled={busy}>Save schedule</Button></div>
    </form>
  )
}

function SchedulePane({ view, busy, save }: { view: OperationsView; busy: boolean; save: (payload: unknown) => Promise<boolean> }) {
  const [scope, setScope] = useState<Scope>('business')
  const [resource, setResource] = useState('')
  const resources = scope === 'staff' ? view.staff : scope === 'branch' ? view.branches : []
  const rule = view.rules.find(candidate => candidate.scope === scope && (candidate.scopeId ?? '') === resource)
  return (
    <section className="panel" aria-labelledby="ops-hours-heading">
      <h3 id="ops-hours-heading" className="phase-section-heading">Hours and availability</h3>
      <div className="operations-filters">
        <Field label="Calendar type">
          <select className="ui-input" value={scope} onChange={event => { setScope(event.target.value as Scope); setResource('') }}>
            <option value="business">Business hours</option>
            <option value="branch">Branch hours</option>
            <option value="staff">Staff schedule</option>
          </select>
        </Field>
        {scope !== 'business' && (
          <Field label={scope === 'branch' ? 'Branch' : 'Staff member'}>
            <select className="ui-input" value={resource} onChange={event => setResource(event.target.value)}>
              <option value="">Choose a record</option>
              {resources.map(item => <option value={item.id} key={item.id}>{item.name}{item.active ? '' : ' (inactive)'}</option>)}
            </select>
          </Field>
        )}
      </div>
      {(scope === 'business' || resource) && (view.canManage ? (
        <ScheduleForm key={[scope, resource, rule?.version].join('-')} scope={scope} scopeId={resource} rule={rule} busy={busy} save={save} />
      ) : rule ? (
        <div className="operations-grid">
          <div>
            <h4>Weekly hours</h4>
            <ul>{rule.week.map((time, index) => <li key={index}>{days[time.weekday]} · {splitClock(time.startMinute)}–{splitClock(time.endMinute)}</li>)}</ul>
          </div>
          <div>
            <h4>Exceptions</h4>
            <p>{rule.overrides.length} date overrides · {rule.blocked.length} unavailable intervals</p>
          </div>
        </div>
      ) : (
        <p className="operations-empty muted">No schedule has been configured.</p>
      ))}
    </section>
  )
}

type AvailableSlot = { staffId: string; start: number; end: number }
const maxPreviewWindow = 7 * 24 * 60 * 60 * 1000

function AvailabilityPreview({ path, view }: { path: string; view: OperationsView }) {
  const [branchId, setBranchId] = useState('')
  const [serviceId, setServiceId] = useState('')
  const [staffId, setStaffId] = useState('')
  const [result, setResult] = useState<AvailableSlot[]>()
  const [previewZone, setPreviewZone] = useState('UTC')
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const branches = view.branches.filter(branch => branch.active)
  const selectedBranch = branches.find(branch => branch.id === branchId)
  const services = view.services.filter(service => service.active && service.mode !== 'walk-in' && service.branchIds.includes(branchId))
  const selectedService = services.find(service => service.id === serviceId)
  const staff = view.staff.filter(person => person.active && person.branchIds.includes(branchId) && selectedService?.staffIds.includes(person.id))
  const dateLabel = new Intl.DateTimeFormat(undefined, { timeZone: previewZone, dateStyle: 'medium', timeStyle: 'short' })

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setResult(undefined); setStatus('')
    const data = new FormData(event.currentTarget)
    const from = Date.parse(String(data.get('from')) + 'Z')
    const to = Date.parse(String(data.get('to')) + 'Z')
    if (!selectedBranch || !selectedService || !Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
      setStatus('Choose a branch and service and enter a time range that ends after its start.')
      return
    }
    if (to - from > maxPreviewWindow) {
      setStatus('Choose a range of seven days or less.')
      return
    }
    const params = new URLSearchParams({ branchId, serviceId, from: String(from), to: String(to) })
    if (staffId) params.set('staffId', staffId)
    setBusy(true)
    try {
      const res = await call<{ slots: AvailableSlot[] }>(path + '/availability?' + params)
      setPreviewZone(selectedBranch.timeZone)
      setResult(res.slots)
    } catch (exception) { setStatus(describeError(exception)) }
    finally { setBusy(false) }
  }

  return (
    <section className="panel" aria-labelledby="ops-preview-heading">
      <h3 id="ops-preview-heading" className="phase-section-heading">Availability preview</h3>
      <p className="operations-hint muted mt-1">Preview eligible staff and configured hours for an appointment service.</p>
      <form className="operations-form mt-3" onSubmit={event => void search(event)}>
        <fieldset className="operations-grid" disabled={busy}>
          <Field label="Active branch">
            <select className="ui-input" value={branchId} required onChange={event => { setBranchId(event.target.value); setServiceId(''); setStaffId(''); setResult(undefined) }}>
              <option value="">Choose a branch</option>
              {branches.map(branch => <option value={branch.id} key={branch.id}>{branch.name}</option>)}
            </select>
          </Field>
          <Field label="Appointment service">
            <select className="ui-input" value={serviceId} required onChange={event => { setServiceId(event.target.value); setStaffId(''); setResult(undefined) }}>
              <option value="">Choose a service</option>
              {services.map(service => <option value={service.id} key={service.id}>{service.name}</option>)}
            </select>
          </Field>
          <Field label="Eligible staff member">
            <select className="ui-input" value={staffId} onChange={event => { setStaffId(event.target.value); setResult(undefined) }}>
              <option value="">Any eligible staff member</option>
              {staff.map(person => <option value={person.id} key={person.id}>{person.name}</option>)}
            </select>
          </Field>
          <div aria-hidden="true" />
          <Field label="Search from (UTC)"><input className="ui-input" required type="datetime-local" name="from" /></Field>
          <Field label="Search to (UTC)"><input className="ui-input" required type="datetime-local" name="to" /></Field>
        </fieldset>
        <div><Button type="submit" variant="primary" className="operations-primary" disabled={busy || !selectedService}>{busy ? 'Checking availability…' : 'Check availability'}</Button></div>
      </form>
      {status && <p role="alert" className="operations-status mt-3">{status}</p>}
      {result && (result.length ? (
        <>
          <p role="status" className="operations-hint muted mt-3">{result.length} available times · {previewZone}</p>
          <ul className="phase-rows mt-2">
            {result.map((slot, index) => (
              <li key={slot.staffId + '-' + slot.start + '-' + index}>
                <span>{view.staff.find(person => person.id === slot.staffId)?.name ?? 'Eligible staff member'}</span>
                <span>{dateLabel.formatRange(new Date(slot.start), new Date(slot.end))}</span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p role="status" className="operations-empty muted mt-3">No availability in this time range.</p>
      ))}
    </section>
  )
}

function ServiceCalendarPanel({ businessId, view, busy, reload }: {
  businessId: string; view: OperationsView; busy: boolean; reload: () => void
}) {
  const services = view.services.filter(s => s.active)
  const [serviceId, setServiceId] = useState(services[0]?.id ?? '')
  const existing = view.serviceCalendars?.find(c => c.serviceId === serviceId)
  const [timeZone, setTimeZone] = useState(existing?.timeZone ?? view.branches[0]?.timeZone ?? 'UTC')
  const [week, setWeek] = useState<WeekEntry[]>(() => existing?.weekly.map(w => ({ ...editableWindow(w), weekday: String(w.weekday) })) ?? [])
  const [status, setStatus] = useState('')
  const [saving, setSaving] = useState(false)

  function selectService(id: string) {
    setServiceId(id)
    const next = view.serviceCalendars?.find(c => c.serviceId === id)
    setTimeZone(next?.timeZone ?? view.branches[0]?.timeZone ?? 'UTC')
    setWeek(next?.weekly.map(w => ({ ...editableWindow(w), weekday: String(w.weekday) })) ?? [])
    setStatus('')
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!serviceId || busy || saving) return
    setSaving(true); setStatus('')
    try {
      await write('/workspaces/' + encodeURIComponent(businessId) + '/services/' + encodeURIComponent(serviceId) + '/calendar', {
        timeZone: timeZone.trim() || 'UTC',
        week: week.map(row => ({ ...buildWindow(row), weekday: Number(row.weekday) })),
        overrides: existing?.overrides ?? [],
      }, 'POST')
      setStatus('Service availability calendar saved.')
      reload()
    } catch (error) { setStatus(describeError(error)) }
    finally { setSaving(false) }
  }

  if (!services.length) return null
  return (
    <section className="panel" aria-labelledby="ops-service-cal-heading">
      <h3 id="ops-service-cal-heading" className="phase-section-heading">Service availability schedules</h3>
      <div className="operations-filters">
        <Field label="Service schedule">
          <select className="ui-input" value={serviceId} onChange={e => selectService(e.target.value)}>
            {services.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </Field>
        <Field label="Timezone"><input className="ui-input" value={timeZone} onChange={e => setTimeZone(e.target.value)} maxLength={64} /></Field>
      </div>
      {view.canManage ? (
        <form className="operations-form mt-3" onSubmit={e => void submit(e)}>
          <fieldset className="operations-fieldset" disabled={busy || saving}>
            <legend>Service weekly hours</legend>
            {week.map((row, index) => {
              const update = (v: Partial<WeekEntry>) => setWeek(rows => rows.map(r => r.key === row.key ? { ...r, ...v } : r))
              return (
                <div className="operations-rule" key={row.key}>
                  <Field label="Day">
                    <select className="ui-input" value={row.weekday} onChange={e => update({ weekday: e.target.value })}>
                      {days.map((d, val) => <option key={d} value={val}>{d}</option>)}
                    </select>
                  </Field>
                  <TimeFields row={row} onChange={update} />
                  <Button type="button" size="compact" aria-label={'Remove service interval ' + (index + 1)}
                    onClick={() => setWeek(rows => rows.filter(r => r.key !== row.key))}>Remove</Button>
                </div>
              )
            })}
            <div><Button type="button" size="compact" onClick={() => setWeek(rows => [...rows, { ...editableWindow(), weekday: '1' }])}>Add service interval</Button></div>
          </fieldset>
          {status && <p role="status" className="operations-status">{status}</p>}
          <div><Button type="submit" variant="primary" className="operations-primary" disabled={busy || saving}>{saving ? 'Saving…' : 'Save service calendar'}</Button></div>
        </form>
      ) : (
        <p className="muted mt-2">
          {existing?.weekly.length ? existing.weekly.map(w => `${days[w.weekday]} ${splitClock(w.startMinute)}–${splitClock(w.endMinute)}`).join(', ') : 'Uses branch and staff hours.'}
        </p>
      )}
    </section>
  )
}

function StaffLeavePanel({ businessId, view, busy, reload }: {
  businessId: string; view: OperationsView; busy: boolean; reload: () => void
}) {
  const activeStaff = view.staff.filter(s => s.active)
  const [staffId, setStaffId] = useState(activeStaff[0]?.id ?? '')
  const [startsAt, setStartsAt] = useState('')
  const [endsAt, setEndsAt] = useState('')
  const [reason, setReason] = useState('')
  const [status, setStatus] = useState('')
  const [saving, setSaving] = useState(false)
  const leaves = view.staffLeave ?? []

  async function requestLeave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!staffId || busy || saving) return
    const start = Date.parse(startsAt + 'Z')
    const end = Date.parse(endsAt + 'Z')
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      setStatus('Enter valid leave start and end times (UTC).')
      return
    }
    setSaving(true); setStatus('')
    try {
      await write('/workspaces/' + encodeURIComponent(businessId) + '/staff/' + encodeURIComponent(staffId) + '/leave', {
        startsAt: start, endsAt: end, reason: reason.trim(),
      }, 'POST')
      setStartsAt(''); setEndsAt(''); setReason('')
      setStatus('Leave request recorded.')
      reload()
    } catch (error) { setStatus(describeError(error)) }
    finally { setSaving(false) }
  }

  async function decide(leaveId: string, decision: 'approved' | 'rejected') {
    if (busy || saving) return
    setSaving(true); setStatus('')
    try {
      await write('/workspaces/' + encodeURIComponent(businessId) + '/staff/leave/' + encodeURIComponent(leaveId) + '/decide', { status: decision }, 'POST')
      setStatus(`Leave request ${decision}.`)
      reload()
    } catch (error) { setStatus(describeError(error)) }
    finally { setSaving(false) }
  }

  return (
    <section className="panel" aria-labelledby="ops-leave-heading">
      <h3 id="ops-leave-heading" className="phase-section-heading">Staff leave requests</h3>
      {activeStaff.length > 0 && (
        <form className="operations-form mt-3" onSubmit={e => void requestLeave(e)}>
          <div className="operations-grid">
            <Field label="Staff member">
              <select className="ui-input" value={staffId} onChange={e => setStaffId(e.target.value)} required>
                {activeStaff.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </Field>
            <Field label="Leave starts (UTC)"><input className="ui-input" type="datetime-local" value={startsAt} onChange={e => setStartsAt(e.target.value)} required /></Field>
            <Field label="Leave ends (UTC)"><input className="ui-input" type="datetime-local" value={endsAt} onChange={e => setEndsAt(e.target.value)} required /></Field>
            <Field label="Leave reason"><input className="ui-input" value={reason} onChange={e => setReason(e.target.value)} maxLength={200} required minLength={3} /></Field>
          </div>
          {status && <p role="status" className="operations-status">{status}</p>}
          <div><Button type="submit" variant="primary" className="operations-primary" disabled={busy || saving}>{saving ? 'Submitting…' : 'Submit leave request'}</Button></div>
        </form>
      )}
      {leaves.length > 0 && (
        <ul className="phase-rows mt-3">
          {leaves.map(l => (
            <li key={l.id}>
              <span>
                <strong>{l.staffName}</strong> · {new Date(l.startsAt).toISOString().slice(0, 16)}–{new Date(l.endsAt).toISOString().slice(0, 16)} · {l.reason} · <em>{l.status}</em>
              </span>
              {view.canManage && l.status === 'pending' && (
                <span className="operations-actions">
                  <Button type="button" size="compact" variant="primary" disabled={busy || saving} onClick={() => void decide(l.id, 'approved')}>Approve</Button>
                  <Button type="button" size="compact" variant="danger" disabled={busy || saving} onClick={() => void decide(l.id, 'rejected')}>Reject</Button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

export function Operations({ id }: { id: string }) {
  const [pane, setPane] = useState<Pane>('branch')
  const [snapshot, setSnapshot] = useState<{ id: string; data: OperationsView }>()
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState('')
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const pending = useRef<{ path: string; fingerprint: string; key: string }>(undefined)
  const path = '/workspaces/' + encodeURIComponent(id) + '/operations'
  const view = snapshot?.id === id ? snapshot.data : undefined

  useEffect(() => {
    const controller = new AbortController()
    void call<OperationsView>(path, { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) { setSnapshot({ id, data }); setError('') } })
      .catch(exception => {
        if (controller.signal.aborted) return
        setSnapshot(undefined)
        setError(describeError(exception))
      })
    return () => controller.abort()
  }, [id, path, revision])

  async function save(payload: unknown) {
    if (busy) return false
    setBusy(true); setFeedback('')
    const fingerprint = JSON.stringify(payload)
    if (pending.current?.path !== path || pending.current.fingerprint !== fingerprint) {
      pending.current = { path, fingerprint, key: crypto.randomUUID() }
    }
    try {
      await write(path, payload, 'POST', { 'Idempotency-Key': pending.current.key })
      pending.current = undefined
      setRevision(value => value + 1)
      setFeedback('Changes saved.')
      return true
    } catch (exception) {
      if (exception instanceof ApiFailure && exception.status < 500) pending.current = undefined
      if (exception instanceof ApiFailure && exception.status === 409) {
        setFeedback('There is a conflict with a current record. Check the latest records before saving again.')
      } else {
        setFeedback(describeError(exception))
      }
      return false
    } finally { setBusy(false) }
  }

  return (
    <div className="operations" aria-busy={busy}>
      <section className="panel" aria-labelledby="operations-heading">
        <header className="operations-heading">
          <div>
            <h2 id="operations-heading" className="phase-section-heading">Business operations</h2>
            <p className="muted text-sm">Manage locations, staff, services and working schedules.</p>
          </div>
          <Button type="button" disabled={busy} onClick={() => setRevision(value => value + 1)}>
            <RefreshCw size={15} aria-hidden="true" /> Reload records
          </Button>
        </header>
        {view && (
          <nav aria-label="Operations sections" className="sv-segments mt-4">
            {panes.map(choice => (
              <Button
                key={choice.id}
                type="button"
                size="compact"
                aria-pressed={pane === choice.id}
                onClick={() => { setPane(choice.id); setFeedback('') }}
              >
                {choice.name}
              </Button>
            ))}
          </nav>
        )}
      </section>

      {error && <Message tone="danger">{error}</Message>}
      {!view && !error && <SkeletonRows rows={4} />}
      {feedback && <p className="operations-status" role="status">{feedback}</p>}

      {view && (pane === 'schedule' ? (
        <>
          <SchedulePane view={view} busy={busy} save={save} />
          <ServiceCalendarPanel businessId={id} view={view} busy={busy} reload={() => setRevision(v => v + 1)} />
          <StaffLeavePanel businessId={id} view={view} busy={busy} reload={() => setRevision(v => v + 1)} />
          <AvailabilityPreview key={id} path={path} view={view} />
        </>
      ) : (
        <EntityPane key={pane} businessId={id} kind={pane} view={view} busy={busy} save={save} reload={() => setRevision(v => v + 1)} />
      ))}

      {view?.mediaQuota && (
        <p className="muted text-xs">
          Tenant media storage used: {view.mediaQuota.usedBytes} / {view.mediaQuota.limitBytes} bytes ({view.mediaQuota.blobs} unique blobs)
        </p>
      )}
      {view?.canManage && (pane === 'branch' || pane === 'service') && (
        <AssistantSettings
          business={id}
          branches={view.branches.filter(branch => branch.active)}
          services={view.services.filter(service => service.active)}
        />
      )}
      {view?.canManage && pane === 'branch' && <IndustryTemplate business={id} />}
    </div>
  )
}

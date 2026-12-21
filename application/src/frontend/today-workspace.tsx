import * as Dialog from '@radix-ui/react-dialog'
import {
  ArrowRight,
  CalendarDays,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Button, ConfirmDialog, EmptyState, Field, Message, Modal, ModalClose, SkeletonRows, type Tone } from './components'
import { ApiFailure, call, describeError, write } from './identity-client'
import './today-workspace.css'

type QueueAccess = 'manager' | 'branch-administrator' | 'receptionist' | 'employee'

interface QueueBranch { id: string; name: string; timeZone?: string; active?: boolean }
interface QueueService { id: string; name: string; branchIds?: string[]; staffIds?: string[]; mode?: string; durationMinutes?: number; active?: boolean }
interface QueueStaff { id: string; name: string; branchIds?: string[]; active?: boolean }
interface QueueLane { id: string; name: string; branchId: string; status: string; version: number; serviceId?: string; staffId?: string }
interface QueueEntry {
  id: string; laneId: string; customerName?: string; source: string; status: string
  token: number; day: string; displayToken?: string | null; position?: number | null
  serviceId: string; staffId?: string; version: number; estimate?: { min: number; max: number } | null
  createdAt?: number; arrivedAt?: number; calledAt?: number; servedAt?: number; completedAt?: number
}
interface QueueDashboardPayload {
  lanes: QueueLane[]; branches: QueueBranch[]; services: QueueService[]; staff: QueueStaff[]
  entries: QueueEntry[]; access?: QueueAccess
}
interface AppointmentRecord {
  id: string; branchId: string; branchName?: string; staffId: string; staffName?: string
  serviceId: string; serviceName?: string; timeZone?: string; start: number; end: number
  customerName?: string; contact?: string; notes?: string; status: string; version?: number
  checkedInAt?: number | null; queuePassId?: string
  attendanceStatus?: string; delayMinutes?: number | null; delayNote?: string | null
}
type AppointmentOperation = 'confirm' | 'cancel' | 'no-show' | 'attendance' | 'reminder'

type UnifiedStatus =
  | 'In service'
  | 'Called'
  | 'Checked in'
  | 'Waiting'
  | 'Scheduled'
  | 'Pending'
  | 'Completed'
  | 'Skipped'
  | 'No-show'
  | 'Cancelled'

interface TodayVisit {
  key: string
  kind: 'Appointment' | 'Walk-in'
  date: string
  sortTime: string
  sortMs: number
  tokenLabel: string
  visitorName: string
  serviceName: string
  durationMinutes: number
  staffName: string
  branchName: string
  branchId: string
  status: UnifiedStatus
  rawStatus: string
  queueEntry?: QueueEntry
  queueLane?: QueueLane
  appointment?: AppointmentRecord
  estimate?: { min: number; max: number } | null
  position?: number | null
}

const filterOptions = ['All statuses', 'In service', 'Waiting', 'Called', 'Checked in', 'Scheduled', 'Pending', 'Completed'] as const
type StatusFilter = typeof filterOptions[number]

const statusToneMap: Record<UnifiedStatus, Tone> = {
  'In service': 'success',
  Called: 'info',
  'Checked in': 'info',
  Waiting: 'warning',
  Scheduled: 'neutral',
  Pending: 'warning',
  Completed: 'neutral',
  Skipped: 'warning',
  'No-show': 'danger',
  Cancelled: 'danger',
}

function localYmd(ms: number, zone = 'UTC') {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date(ms))
    const get = (t: string) => parts.find(p => p.type === t)?.value ?? ''
    return `${get('year')}-${get('month')}-${get('day')}`
  } catch {
    return new Date(ms).toISOString().slice(0, 10)
  }
}

function localHm(ms: number, zone = 'UTC') {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(new Date(ms))
  } catch {
    return new Date(ms).toISOString().slice(11, 16)
  }
}

function shiftYmd(ymd: string, delta: number) {
  const d = new Date(Date.parse(ymd + 'T12:00:00Z') + delta * 86_400_000)
  return d.toISOString().slice(0, 10)
}

function formatDayHeading(ymd: string, short = false) {
  const ms = Date.parse(ymd + 'T12:00:00Z')
  if (!Number.isFinite(ms)) return ymd
  return new Intl.DateTimeFormat(undefined, {
    timeZone: 'UTC',
    weekday: short ? 'short' : 'long',
    day: 'numeric',
    month: short ? 'short' : 'long',
  }).format(new Date(ms))
}

function mapQueueStatus(status: string): UnifiedStatus {
  switch (status) {
    case 'serving': return 'In service'
    case 'called': return 'Called'
    case 'waiting': return 'Waiting'
    case 'completed': return 'Completed'
    case 'skipped': return 'Skipped'
    case 'no-show': return 'No-show'
    case 'cancelled': return 'Cancelled'
    default: return 'Waiting'
  }
}

function mapAppointmentStatus(status: string): UnifiedStatus {
  switch (status) {
    case 'pending': return 'Pending'
    case 'confirmed': return 'Scheduled'
    case 'checked-in': return 'Checked in'
    case 'waiting': return 'Waiting'
    case 'called': return 'Called'
    case 'serving': return 'In service'
    case 'completed': return 'Completed'
    case 'no-show': return 'No-show'
    case 'cancelled': return 'Cancelled'
    default: return 'Scheduled'
  }
}

function randomGuestKey() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function VisitStatusLabel({ status }: { status: UnifiedStatus }) {
  return (
    <span className="visit-status" data-tone={statusToneMap[status]} data-status={status}>
      <span aria-hidden="true" />
      {status}
    </span>
  )
}

function TodayInspectorContent({
  visit,
  lanes,
  zone,
  busy,
  onQueueOp,
  onApptOp,
  onCheckInAppt,
}: {
  visit: TodayVisit
  lanes: QueueLane[]
  zone: string
  busy: boolean
  onQueueOp: (lane: QueueLane, entry: QueueEntry, operation: string) => Promise<void>
  onApptOp: (appt: AppointmentRecord, operation: AppointmentOperation) => Promise<void>
  onCheckInAppt: (appt: AppointmentRecord, laneId: string) => Promise<void>
}) {
  const [confirmState, setConfirmState] = useState<{ title: string; description: string; confirmLabel: string; tone?: 'primary' | 'danger'; run: () => Promise<void> }>()
  const openLanes = lanes.filter(l => l.branchId === visit.branchId && l.status === 'open')
  const [checkInLaneId, setCheckInLaneId] = useState(openLanes[0]?.id ?? '')

  const entry = visit.queueEntry
  const lane = visit.queueLane
  const appt = visit.appointment

  const initials = visit.visitorName.split(' ').filter(Boolean).slice(0, 2).map(p => p[0]?.toUpperCase() ?? '').join('') || 'V'

  const renderPrimaryQueueAction = () => {
    if (!entry || !lane) return null
    if (entry.status === 'waiting' && lane.status === 'open') {
      return (
        <Button variant="primary" disabled={busy} onClick={() => setConfirmState({
          title: 'Call this visitor?',
          description: `${visit.visitorName} (${visit.tokenLabel}) will move to Called in ${lane.name}.`,
          confirmLabel: 'Confirm call',
          run: () => onQueueOp(lane, entry, 'call'),
        })}>
          Call visitor <ArrowRight aria-hidden="true" />
        </Button>
      )
    }
    if (entry.status === 'called' && lane.status === 'open') {
      return (
        <Button variant="primary" disabled={busy} onClick={() => void onQueueOp(lane, entry, 'serve')}>
          Start service <ArrowRight aria-hidden="true" />
        </Button>
      )
    }
    if (entry.status === 'serving') {
      return (
        <Button variant="primary" disabled={busy} onClick={() => setConfirmState({
          title: 'Complete this visit?',
          description: `${visit.visitorName} (${visit.tokenLabel}) will be marked Completed.`,
          confirmLabel: 'Confirm completion',
          run: () => onQueueOp(lane, entry, 'complete'),
        })}>
          Complete visit <ArrowRight aria-hidden="true" />
        </Button>
      )
    }
    if (entry.status === 'skipped') {
      return (
        <Button variant="primary" disabled={busy} onClick={() => void onQueueOp(lane, entry, 'recall')}>
          Recall visitor <ArrowRight aria-hidden="true" />
        </Button>
      )
    }
    return null
  }

  return (
    <>
      <div className="selected-visitor">
        <span className="avatar" aria-hidden="true">{initials}</span>
        <div>
          <h3>{visit.visitorName}</h3>
          <div className="visitor-meta">
            <span className="token-label">{visit.tokenLabel}</span>
            <VisitStatusLabel status={visit.status} />
          </div>
        </div>
      </div>

      <dl className="sv-detail-list">
        <div><dt>Service</dt><dd>{visit.serviceName}</dd></div>
        <div><dt>Duration</dt><dd>{visit.durationMinutes} min</dd></div>
        <div><dt>Branch</dt><dd>{visit.branchName}</dd></div>
      </dl>

      <dl className="sv-detail-list">
        {appt && <div><dt>Scheduled</dt><dd>{localHm(appt.start, appt.timeZone ?? zone)}</dd></div>}
        {entry?.arrivedAt && <div><dt>Arrived</dt><dd>{localHm(entry.arrivedAt, zone)}</dd></div>}
        {entry?.calledAt && <div><dt>Called</dt><dd>{localHm(entry.calledAt, zone)}</dd></div>}
        {entry?.servedAt && <div><dt>Service started</dt><dd>{localHm(entry.servedAt, zone)}</dd></div>}
        {entry?.completedAt && <div><dt>Completed</dt><dd>{localHm(entry.completedAt, zone)}</dd></div>}
        {visit.estimate && visit.status === 'Waiting' && (
          <div><dt>Est. future wait</dt><dd>{visit.estimate.min}–{visit.estimate.max} min</dd></div>
        )}
        {visit.position != null && visit.status === 'Waiting' && (
          <div><dt>Queue position</dt><dd>#{visit.position}</dd></div>
        )}
      </dl>

      <dl className="sv-detail-list">
        <div><dt>Assigned staff</dt><dd>{visit.staffName}</dd></div>
        <div><dt>Origin</dt><dd>{visit.kind}</dd></div>
        {lane && <div><dt>Queue lane</dt><dd>{lane.name}</dd></div>}
        {appt?.attendanceStatus && <div><dt>Attendance</dt><dd>{appt.attendanceStatus}</dd></div>}
        {Boolean(appt?.delayMinutes) && <div><dt>Operational delay</dt>
          <dd>{appt?.delayMinutes} minutes{appt?.delayNote && ' · '+appt.delayNote}</dd></div>}
      </dl>

      <div className="sv-detail-actions">
        {renderPrimaryQueueAction()}
        {entry && lane && ['waiting', 'called'].includes(entry.status) && (
          <div className="sv-actions">
            <Button size="compact" disabled={busy} onClick={() => void onQueueOp(lane, entry, 'skip')}>Skip</Button>
            <Button size="compact" disabled={busy} onClick={() => void onQueueOp(lane, entry, 'no-show')}>Mark no-show</Button>
            <Button size="compact" variant="danger" disabled={busy} onClick={() => setConfirmState({
              title: 'Cancel queue visit?',
              description: `Remove ${visit.visitorName} (${visit.tokenLabel}) from ${lane.name}?`,
              confirmLabel: 'Confirm cancellation',
              tone: 'danger',
              run: () => onQueueOp(lane, entry, 'cancel'),
            })}>Cancel</Button>
          </div>
        )}

        {!entry && appt && appt.status === 'pending' && (
          <Button variant="primary" disabled={busy} onClick={() => void onApptOp(appt, 'confirm')}>
            Confirm appointment <ArrowRight aria-hidden="true" />
          </Button>
        )}

        {!entry && appt && appt.status === 'confirmed' && openLanes.length > 0 && (
          <div className="grid gap-2">
            {openLanes.length > 1 && (
              <Field label="Check-in lane">
                <select className="ui-input" value={checkInLaneId} onChange={e => setCheckInLaneId(e.target.value)}>
                  {openLanes.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
                </select>
              </Field>
            )}
            <Button variant="primary" disabled={busy || !checkInLaneId} onClick={() => void onCheckInAppt(appt, checkInLaneId)}>
              Check in to queue <ArrowRight aria-hidden="true" />
            </Button>
          </div>
        )}

        {!entry && appt && ['pending', 'confirmed'].includes(appt.status) && (
          <div className="sv-actions">
            {appt.status==='confirmed' && appt.start>Date.now() && <>
              {appt.attendanceStatus==='unrequested' && <Button size="compact" disabled={busy}
                onClick={()=>void onApptOp(appt,'attendance')}>Request attendance</Button>}
              <Button size="compact" disabled={busy} onClick={()=>void onApptOp(appt,'reminder')}>Queue reminder</Button>
            </>}
            {appt.status === 'confirmed' && appt.start < Date.now() && (
              <Button size="compact" disabled={busy} onClick={() => void onApptOp(appt, 'no-show')}>Mark missed</Button>
            )}
            <Button size="compact" variant="danger" disabled={busy} onClick={() => setConfirmState({
              title: 'Cancel appointment?',
              description: `Cancel ${visit.visitorName}’s scheduled ${visit.serviceName} appointment?`,
              confirmLabel: 'Confirm cancellation',
              tone: 'danger',
              run: () => onApptOp(appt, 'cancel'),
            })}>Cancel appointment</Button>
          </div>
        )}
      </div>

      {confirmState && (
        <ConfirmDialog
          open
          onOpenChange={open => { if (!open) setConfirmState(undefined) }}
          title={confirmState.title}
          description={confirmState.description}
          confirmLabel={confirmState.confirmLabel}
          tone={confirmState.tone}
          busy={busy}
          onConfirm={async () => {
            await confirmState.run()
            setConfirmState(undefined)
          }}
        />
      )}
    </>
  )
}

export function TodayWorkspace({
  businessId,
  branchId,
  canManageAppointments,
  onNavigate,
}: {
  businessId: string
  branchId: string
  canManageAppointments: boolean
  onNavigate: (tab: 'queue' | 'appointments' | 'operations') => void
}) {
  const [queueData, setQueueData] = useState<QueueDashboardPayload>()
  const [appointments, setAppointments] = useState<AppointmentRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [announcement, setAnnouncement] = useState('')
  const [revision, setRevision] = useState(0)

  const branchZone = useMemo(() => {
    const activeBranch = queueData?.branches.find(b => b.id === branchId) ?? queueData?.branches[0]
    return activeBranch?.timeZone || 'UTC'
  }, [queueData, branchId])

  const todayYmd = localYmd(Date.now(), branchZone)
  const [day, setDay] = useState(() => localYmd(Date.now(), 'UTC'))
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('All statuses')
  const [tool, setTool] = useState<'search' | 'filter'>()
  const [selectedKey, setSelectedKey] = useState<string>()
  const [sheetOpen, setSheetOpen] = useState(false)
  const [mobile, setMobile] = useState(() => typeof window !== 'undefined' && window.matchMedia('(max-width: 64rem)').matches)

  // New visit modal state
  const [adding, setAdding] = useState(false)
  const [newKind, setNewKind] = useState<'Walk-in' | 'Appointment'>('Walk-in')
  const [newName, setNewName] = useState('')
  const [newContact, setNewContact] = useState('')
  const [newLaneId, setNewLaneId] = useState('')
  const [newServiceId, setNewServiceId] = useState('')
  const [newApptTime, setNewApptTime] = useState('')
  const [newError, setNewError] = useState('')
  const newVisitAttempt = useRef<{ fingerprint: string; key: string } | undefined>(undefined)

  const selectionTrigger = useRef<HTMLButtonElement | null>(null)
  const inspectorHeading = useRef<HTMLHeadingElement>(null)
  const sheetHeading = useRef<HTMLHeadingElement>(null)
  const timelineHeading = useRef<HTMLHeadingElement>(null)
  const visitorInput = useRef<HTMLInputElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const filterInput = useRef<HTMLSelectElement>(null)
  const toolTrigger = useRef<HTMLButtonElement>(null)

  const reload = useCallback(() => setRevision(r => r + 1), [])

  useEffect(() => {
    const controller = new AbortController()
    const base = '/workspaces/' + encodeURIComponent(businessId)
    setLoading(true)
    Promise.all([
      call<QueueDashboardPayload>(base + '/queue', { signal: controller.signal }),
      canManageAppointments
        ? call<{ appointments: AppointmentRecord[] }>(base + '/appointments', { signal: controller.signal }).catch(() => ({ appointments: [] }))
        : Promise.resolve({ appointments: [] }),
    ])
      .then(([q, a]) => {
        if (controller.signal.aborted) return
        setQueueData(q)
        setAppointments(a.appointments)
        setError('')
        const zone = (q.branches.find(b => b.id === branchId) ?? q.branches[0])?.timeZone || 'UTC'
        setDay(prev => (prev === localYmd(Date.now(), 'UTC') ? localYmd(Date.now(), zone) : prev))
      })
      .catch(err => {
        if (!controller.signal.aborted) setError(describeError(err))
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [businessId, branchId, canManageAppointments, revision])

  useEffect(() => {
    const media = matchMedia('(max-width: 64rem)')
    const onChange = () => {
      setMobile(media.matches)
      if (!media.matches) setSheetOpen(false)
    }
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [])

  useEffect(() => {
    if (tool === 'search') searchInput.current?.focus()
    if (tool === 'filter') filterInput.current?.focus()
  }, [tool])

  const openLanes = useMemo(
    () => (queueData?.lanes ?? []).filter(l => (!branchId || l.branchId === branchId) && l.status === 'open'),
    [queueData, branchId],
  )

  const visits = useMemo<TodayVisit[]>(() => {
    if (!queueData) return []
    const laneMap = new Map(queueData.lanes.map(l => [l.id, l]))
    const branchMap = new Map(queueData.branches.map(b => [b.id, b]))
    const serviceMap = new Map(queueData.services.map(s => [s.id, s]))
    const staffMap = new Map(queueData.staff.map(s => [s.id, s]))

    const list: TodayVisit[] = []
    const linkedAppointmentIds = new Set<string>()

    for (const entry of queueData.entries) {
      const lane = laneMap.get(entry.laneId)
      if (!lane || (branchId && lane.branchId !== branchId)) continue
      const b = branchMap.get(lane.branchId)
      const zone = b?.timeZone || branchZone
      const entryDate = entry.day || localYmd(entry.arrivedAt ?? entry.createdAt ?? Date.now(), zone)
      const timeMs = entry.servedAt ?? entry.arrivedAt ?? entry.createdAt ?? Date.now()
      const svc = serviceMap.get(entry.serviceId)
      const stf = entry.staffId ? staffMap.get(entry.staffId) : undefined
      list.push({
        key: 'q:' + entry.id,
        kind: entry.source === 'appointment' ? 'Appointment' : 'Walk-in',
        date: entryDate,
        sortTime: localHm(timeMs, zone),
        sortMs: timeMs,
        tokenLabel: entry.displayToken ?? `${entry.source === 'appointment' ? 'A' : 'W'}-${entry.token}`,
        visitorName: entry.customerName || 'Visitor',
        serviceName: svc?.name ?? 'Service',
        durationMinutes: svc?.durationMinutes ?? 30,
        staffName: stf?.name ?? 'Automatic assignment',
        branchName: b?.name ?? lane.branchId,
        branchId: lane.branchId,
        status: mapQueueStatus(entry.status),
        rawStatus: entry.status,
        queueEntry: entry,
        queueLane: lane,
        estimate: entry.estimate,
        position: entry.position,
      })
    }

    for (const appt of appointments) {
      if (branchId && appt.branchId !== branchId) continue
      if (appt.queuePassId && queueData.entries.some(e => e.id === appt.queuePassId)) {
        linkedAppointmentIds.add(appt.id)
        continue
      }
      if (linkedAppointmentIds.has(appt.id)) continue
      const zone = appt.timeZone || branchZone
      list.push({
        key: 'a:' + appt.id,
        kind: 'Appointment',
        date: localYmd(appt.start, zone),
        sortTime: localHm(appt.start, zone),
        sortMs: appt.start,
        tokenLabel: 'APT-' + appt.id.slice(0, 4).toUpperCase(),
        visitorName: appt.customerName || 'Scheduled visitor',
        serviceName: appt.serviceName ?? serviceMap.get(appt.serviceId)?.name ?? 'Appointment',
        durationMinutes: Math.max(5, Math.round((appt.end - appt.start) / 60_000)),
        staffName: appt.staffName ?? staffMap.get(appt.staffId)?.name ?? 'Assigned staff',
        branchName: appt.branchName ?? branchMap.get(appt.branchId)?.name ?? appt.branchId,
        branchId: appt.branchId,
        status: mapAppointmentStatus(appt.status),
        rawStatus: appt.status,
        appointment: appt,
      })
    }

    return list
  }, [queueData, appointments, branchId, branchZone])

  const daily = useMemo(() => visits.filter(v => v.date === day), [visits, day])

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    return daily
      .filter(v =>
        (statusFilter === 'All statuses' || v.status === statusFilter) &&
        (!q || [v.visitorName, v.tokenLabel, v.serviceName, v.kind, v.staffName].some(s => s.toLowerCase().includes(q))),
      )
      .sort((a, b) => a.sortTime.localeCompare(b.sortTime) || a.tokenLabel.localeCompare(b.tokenLabel))
  }, [daily, statusFilter, query])

  const selected = visible.find(v => v.key === selectedKey) ?? (!mobile ? visible.find(v => v.status !== 'Completed') ?? visible[0] : undefined)
  const desktopInspector = !mobile && Boolean(selected)

  const waitingVisits = daily.filter(v => v.status === 'Waiting')
  const avgElapsed = useMemo(() => {
    const timed = waitingVisits.filter(v => v.queueEntry?.arrivedAt)
    if (!timed.length) return undefined
    const now = Date.now()
    const totalMin = timed.reduce((acc, v) => acc + Math.max(0, Math.round((now - (v.queueEntry?.arrivedAt ?? now)) / 60_000)), 0)
    return Math.round(totalMin / timed.length)
  }, [waitingVisits])

  const metrics = [
    { label: 'Waiting', value: waitingVisits.length },
    { label: 'In service', value: daily.filter(v => v.status === 'In service').length },
    { label: 'Completed', value: daily.filter(v => v.status === 'Completed').length },
    { label: 'Avg elapsed wait', value: avgElapsed ?? '—', unit: avgElapsed === undefined ? undefined : 'min' },
  ]

  async function runQueueOperation(lane: QueueLane, entry: QueueEntry, operation: string) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await write(
        `/workspaces/${encodeURIComponent(businessId)}/queue`,
        { operation, laneId: lane.id, entryId: entry.id, version: entry.version },
        'POST',
        { 'Idempotency-Key': crypto.randomUUID() },
      )
      setAnnouncement(`${entry.customerName || 'Visitor'} updated (${operation}).`)
      reload()
      requestAnimationFrame(() => (mobile ? sheetHeading : inspectorHeading).current?.focus())
    } catch (err) {
      setError(err instanceof ApiFailure && err.status === 409 ? 'The queue changed concurrently. Timeline refreshed.' : describeError(err))
      reload()
    } finally {
      setBusy(false)
    }
  }

  async function runApptOperation(appt: AppointmentRecord, operation: AppointmentOperation) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const path=`/workspaces/${encodeURIComponent(businessId)}/appointments/${encodeURIComponent(appt.id)}`
      if(operation==='attendance' || operation==='reminder') {
        await write(path+'/'+operation,{revision:appt.version},'POST',operation==='reminder' ?
          {'Idempotency-Key':crypto.randomUUID()} : undefined)
        setAnnouncement(operation==='attendance'?'Attendance confirmation requested.':'Reminder queued.')
      } else {
        await write(path,{operation,version:appt.version})
        setAnnouncement(`${appt.customerName || 'Appointment'} marked ${operation}.`)
      }
      reload()
    } catch (err) {
      setError(describeError(err))
      reload()
    } finally {
      setBusy(false)
    }
  }

  async function checkInAppointment(appt: AppointmentRecord, targetLaneId: string) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await write(
        `/workspaces/${encodeURIComponent(businessId)}/queue`,
        { operation: 'check-in', appointmentId: appt.id, laneId: targetLaneId },
        'POST',
        { 'Idempotency-Key': crypto.randomUUID() },
      )
      setAnnouncement(`${appt.customerName || 'Visitor'} checked in to queue.`)
      reload()
    } catch (err) {
      setError(describeError(err))
      reload()
    } finally {
      setBusy(false)
    }
  }

  async function submitNewVisit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !newName.trim() || !newServiceId) return
    setBusy(true)
    setNewError('')
    const effectiveLaneId = newLaneId || openLanes[0]?.id || ''
    const payload =
      newKind === 'Walk-in'
        ? {
            operation: 'join',
            laneId: effectiveLaneId,
            serviceId: newServiceId,
            customerName: newName.trim(),
            guestKey: randomGuestKey(),
          }
        : {
            branchId,
            serviceId: newServiceId,
            staffId: queueData?.staff.find(s => !s.branchIds || s.branchIds.includes(branchId))?.id ?? '',
            start: Date.parse(newApptTime + 'Z'),
            customerName: newName.trim(),
            contact: newContact.trim(),
            notes: '',
            answers: [],
            guestKey: randomGuestKey(),
          }
    const fingerprint = JSON.stringify([newKind, payload.customerName, newServiceId, effectiveLaneId, newApptTime])
    if (newVisitAttempt.current?.fingerprint !== fingerprint) {
      newVisitAttempt.current = { fingerprint, key: crypto.randomUUID() }
    }
    try {
      if (newKind === 'Walk-in') {
        if (!effectiveLaneId) throw new Error('Select an open walk-in lane first.')
        await write(`/workspaces/${encodeURIComponent(businessId)}/queue`, payload, 'POST', {
          'Idempotency-Key': newVisitAttempt.current.key,
        })
        setAnnouncement(`Added walk-in for ${newName.trim()}.`)
      } else {
        if (!Number.isFinite((payload as { start: number }).start)) throw new Error('Choose a valid appointment time.')
        await write(`/workspaces/${encodeURIComponent(businessId)}/appointments`, payload, 'POST', {
          'Idempotency-Key': newVisitAttempt.current.key,
        })
        setAnnouncement(`Booked appointment for ${newName.trim()}.`)
      }
      newVisitAttempt.current = undefined
      setNewName('')
      setNewContact('')
      setAdding(false)
      reload()
    } catch (err) {
      setNewError(err instanceof Error && !('status' in (err as object)) ? err.message : describeError(err))
    } finally {
      setBusy(false)
    }
  }

  function returnFocus() {
    const trigger = selectionTrigger.current
    requestAnimationFrame(() => {
      if (trigger?.isConnected) trigger.focus()
      else timelineHeading.current?.focus()
    })
  }

  const nowTime = localHm(Date.now(), branchZone)
  const planned = visible.filter(v => !['Completed', 'Cancelled', 'No-show'].includes(v.status))
  const completed = visible.filter(v => ['Completed', 'Cancelled', 'No-show'].includes(v.status))
  const markerIndex = day === todayYmd ? planned.findIndex(v => v.sortTime >= nowTime) : -1
  const upcomingIndex = planned.reduce((start, v, idx) => {
    const isUpcoming = (v.status === 'Scheduled' || v.status === 'Pending') && (day > todayYmd || (day === todayYmd && v.sortTime >= nowTime))
    return isUpcoming ? start : idx + 1
  }, 0)

  const renderRow = (visit: TodayVisit) => {
    const isSelected = selected?.key === visit.key && (!mobile || sheetOpen)
    return (
      <tr key={visit.key} data-visit-row data-selected={isSelected}>
        <td className="visit-time">
          <time dateTime={visit.sortTime}>{visit.sortTime}</time>
        </td>
        <td className="token-column">
          <span className="token-label">{visit.tokenLabel}</span>
        </td>
        <td className="visitor-cell">
          <button
            type="button"
            className="visit-select"
            aria-pressed={isSelected}
            onClick={event => {
              selectionTrigger.current = event.currentTarget
              setSelectedKey(visit.key)
              if (mobile) setSheetOpen(true)
            }}
          >
            <strong>{visit.visitorName}</strong>
            <span className="desktop-source">{visit.kind}</span>
            <span className="compact-source">{visit.tokenLabel} · {visit.kind}</span>
            <span className="compact-service">{visit.serviceName} · {visit.durationMinutes} min</span>
          </button>
        </td>
        <td className="service-column">{visit.serviceName}</td>
        <td className="duration-column">{visit.durationMinutes} min</td>
        <td className="status-column"><VisitStatusLabel status={visit.status} /></td>
      </tr>
    )
  }

  const branchServices = (queueData?.services ?? []).filter(s => s.active !== false && (!s.branchIds || s.branchIds.includes(branchId)))

  return (
    <div className="today-page">
      <div className="sv-page-head">
        <div>
          <h1>Today</h1>
          <p>{formatDayHeading(day)} · {branchZone}</p>
        </div>
        <div className="sv-page-actions">
          <Button variant="quiet" onClick={reload} disabled={loading || busy}>
            <RefreshCw size={16} aria-hidden="true" /> Refresh
          </Button>
          {canManageAppointments && (
            <Modal
              open={adding}
              onOpenChange={open => {
                setAdding(open)
                setNewError('')
                if (open) {
                  setNewLaneId(openLanes[0]?.id ?? '')
                  setNewServiceId(branchServices[0]?.id ?? '')
                }
              }}
              title="New visit"
              description="Register a walk-in token or schedule a new appointment directly against live branch capacity."
              initialFocus={visitorInput}
              trigger={
                <Button variant="primary">
                  <Plus size={16} aria-hidden="true" /> New visit
                </Button>
              }
            >
              <form className="sv-form mt-4" onSubmit={e => void submitNewVisit(e)}>
                <div className="sv-segments" role="group" aria-label="Visit type">
                  <Button size="compact" aria-pressed={newKind === 'Walk-in'} onClick={() => setNewKind('Walk-in')}>
                    Walk-in
                  </Button>
                  <Button size="compact" aria-pressed={newKind === 'Appointment'} onClick={() => setNewKind('Appointment')}>
                    Appointment
                  </Button>
                </div>
                <Field label="Visitor name">
                  <input
                    ref={visitorInput}
                    className="ui-input"
                    required
                    maxLength={100}
                    value={newName}
                    onChange={e => setNewName(e.target.value)}
                  />
                </Field>
                <Field label="Service">
                  <select className="ui-input" required value={newServiceId} onChange={e => setNewServiceId(e.target.value)}>
                    <option value="">Choose a service</option>
                    {branchServices.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </Field>
                {newKind === 'Walk-in' ? (
                  <Field label="Open walk-in lane">
                    <select className="ui-input" required value={newLaneId} onChange={e => setNewLaneId(e.target.value)}>
                      <option value="">Choose a lane</option>
                      {openLanes.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
                    </select>
                  </Field>
                ) : (
                  <div className="sv-form-grid">
                    <Field label="Appointment time (UTC)">
                      <input className="ui-input" type="datetime-local" required value={newApptTime} onChange={e => setNewApptTime(e.target.value)} />
                    </Field>
                    <Field label="Contact (optional)">
                      <input className="ui-input" maxLength={120} value={newContact} onChange={e => setNewContact(e.target.value)} />
                    </Field>
                  </div>
                )}
                {newError && <Message tone="danger" title="Could not create visit">{newError}</Message>}
                <div className="dialog-actions">
                  <ModalClose asChild><Button>Cancel</Button></ModalClose>
                  <Button variant="primary" type="submit" disabled={busy || !newServiceId}>
                    {busy ? 'Saving…' : newKind === 'Walk-in' ? 'Issue walk-in token' : 'Book appointment'}
                  </Button>
                </div>
              </form>
            </Modal>
          )}
        </div>
      </div>

      <p role="status" className="visually-hidden">{announcement}</p>
      {error && <div className="px-6 pb-4"><Message tone="danger" title="Workspace sync issue">{error}</Message></div>}

      <div className="today-workbench-wrap">
        <div className="today-workbench-grid" data-inspected={Boolean(desktopInspector)}>
          <section className="today-timeline-pane" aria-labelledby="timeline-heading">
            <dl className="today-metrics" aria-label="Daily operations">
              {metrics.map(m => (
                <div key={m.label}>
                  <dt>{m.label}</dt>
                  <dd>{m.value}{m.unit && <small> {m.unit}</small>}</dd>
                </div>
              ))}
            </dl>

            <div className="today-toolbar">
              <div className="day-controls" role="group" aria-label="Timeline day">
                <Button variant="quiet" className="icon-button" aria-label="Previous day" onClick={() => setDay(shiftYmd(day, -1))}>
                  <ChevronLeft aria-hidden="true" />
                </Button>
                <Button variant="quiet" onClick={() => setDay(todayYmd)} aria-label={formatDayHeading(day, true) + ' · Return to today'}>
                  <CalendarDays size={16} aria-hidden="true" />
                  {formatDayHeading(day, true)}
                </Button>
                <Button variant="quiet" className="icon-button" aria-label="Next day" onClick={() => setDay(shiftYmd(day, 1))}>
                  <ChevronRight aria-hidden="true" />
                </Button>
              </div>
              <div className="utility-controls">
                <Button
                  variant="quiet"
                  className="icon-button"
                  aria-label="Search visits"
                  aria-expanded={tool === 'search'}
                  onClick={e => { toolTrigger.current = e.currentTarget; setTool(tool === 'search' ? undefined : 'search') }}
                >
                  <Search aria-hidden="true" />
                </Button>
                <Button
                  variant="quiet"
                  aria-label="Filter visits"
                  aria-expanded={tool === 'filter'}
                  onClick={e => { toolTrigger.current = e.currentTarget; setTool(tool === 'filter' ? undefined : 'filter') }}
                >
                  <SlidersHorizontal size={16} aria-hidden="true" />
                  <span>{statusFilter === 'All statuses' ? 'Filter' : statusFilter}</span>
                </Button>
              </div>
            </div>

            {(tool || query || statusFilter !== 'All statuses') && (
              <div
                className="refine-visits"
                onKeyDown={e => {
                  if (e.key !== 'Escape' || !tool) return
                  e.preventDefault()
                  setTool(undefined)
                  toolTrigger.current?.focus()
                }}
              >
                {tool === 'search' && (
                  <label className="search-field">
                    <Search aria-hidden="true" />
                    <span className="visually-hidden">Search visits</span>
                    <input
                      ref={searchInput}
                      type="search"
                      value={query}
                      placeholder="Visitor, token, service or staff"
                      onChange={e => setQuery(e.target.value)}
                    />
                  </label>
                )}
                {tool === 'filter' && (
                  <Field label="Visit status">
                    <select ref={filterInput} className="ui-input" value={statusFilter} onChange={e => setStatusFilter(e.target.value as StatusFilter)}>
                      {filterOptions.map(o => <option key={o}>{o}</option>)}
                    </select>
                  </Field>
                )}
                {query && tool !== 'search' && (
                  <Button variant="quiet" size="compact" onClick={() => setQuery('')}>Clear search · {query}</Button>
                )}
              </div>
            )}

            <div className="timeline-caption">
              <h2 id="timeline-heading" ref={timelineHeading} tabIndex={-1}>Visit timeline</h2>
              <p>Chronological order (independent of queue dispatch priority)</p>
            </div>

            {loading && !queueData && <div className="px-6 pb-6"><SkeletonRows rows={5} /></div>}

            {!loading && planned.length > 0 && (
              <table className="timeline-table">
                <caption className="visually-hidden">Active and scheduled visits in time order</caption>
                <thead>
                  <tr>
                    <th scope="col">Time</th>
                    <th scope="col" className="token-column">Token</th>
                    <th scope="col">Visitor</th>
                    <th scope="col" className="service-column">Service</th>
                    <th scope="col" className="duration-column">Duration</th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {planned.map((visit, index) => (
                    <Fragment key={visit.key}>
                      {day === todayYmd && index === markerIndex && (
                        <tr className="now-marker">
                          <td colSpan={6}>
                            <div>
                              <time dateTime={nowTime}>{nowTime}</time>
                              <span />
                              <strong>Now ({branchZone})</strong>
                            </div>
                          </td>
                        </tr>
                      )}
                      {index === upcomingIndex && upcomingIndex < planned.length && (
                        <tr className="visit-group"><th colSpan={6}>Upcoming</th></tr>
                      )}
                      {renderRow(visit)}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            )}

            {!loading && visible.length === 0 && (
              <div className="today-empty">
                {daily.length > 0 ? (
                  <EmptyState
                    title="No matching visits"
                    description="Adjust or clear your search and status filter to view today’s visits."
                    action={<Button onClick={() => { setQuery(''); setStatusFilter('All statuses') }}>Clear filters</Button>}
                  />
                ) : (
                  <EmptyState
                    title="No visits on this date"
                    description="Register a walk-in, book an appointment, or open Live Queue and Operations to configure lanes and services."
                    action={
                      <div className="sv-actions">
                        <Button variant="secondary" onClick={() => onNavigate('queue')}>Open Live queue</Button>
                        {canManageAppointments && <Button variant="quiet" onClick={() => onNavigate('operations')}>Operations setup</Button>}
                      </div>
                    }
                  />
                )}
              </div>
            )}

            {completed.length > 0 && (
              <details className="today-history">
                <summary>
                  <span>Completed &amp; closed <small className="muted">{completed.length}</small></span>
                  <ChevronDown size={16} aria-hidden="true" />
                </summary>
                <table className="timeline-table">
                  <caption className="visually-hidden">Completed visits in time order</caption>
                  <tbody>{completed.map(renderRow)}</tbody>
                </table>
              </details>
            )}
          </section>

          {desktopInspector && selected && (
            <aside className="today-inspector-pane" aria-label="Selected visit details">
              <div className="sv-detail-head">
                <h2 ref={inspectorHeading} tabIndex={-1}>Selected visit</h2>
                <Button
                  variant="quiet"
                  className="icon-button"
                  aria-label="Close visit details"
                  onClick={() => { setSelectedKey(undefined); returnFocus() }}
                >
                  <X aria-hidden="true" />
                </Button>
              </div>
              <TodayInspectorContent
                visit={selected}
                lanes={queueData?.lanes ?? []}
                zone={branchZone}
                busy={busy}
                onQueueOp={runQueueOperation}
                onApptOp={runApptOperation}
                onCheckInAppt={checkInAppointment}
              />
            </aside>
          )}
        </div>
      </div>

      {mobile && selected && sheetOpen && (
        <Dialog.Root
          open
          onOpenChange={open => {
            setSheetOpen(open)
            if (!open) returnFocus()
          }}
        >
          <Dialog.Portal>
            <Dialog.Overlay className="sv-overlay" />
            <Dialog.Content className="sv-sheet" aria-describedby={undefined}>
              <div className="sv-detail-head">
                <Dialog.Title asChild>
                  <h2 ref={sheetHeading} tabIndex={-1}>Selected visit</h2>
                </Dialog.Title>
                <Dialog.Close asChild>
                  <Button variant="quiet" className="icon-button" aria-label="Close visit details">
                    <X aria-hidden="true" />
                  </Button>
                </Dialog.Close>
              </div>
              <TodayInspectorContent
                visit={selected}
                lanes={queueData?.lanes ?? []}
                zone={branchZone}
                busy={busy}
                onQueueOp={runQueueOperation}
                onApptOp={runApptOperation}
                onCheckInAppt={checkInAppointment}
              />
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </div>
  )
}

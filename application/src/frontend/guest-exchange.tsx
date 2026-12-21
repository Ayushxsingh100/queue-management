import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrowRight, RefreshCw, ShieldCheck } from 'lucide-react'
import { Button, Message, Status } from './components'
import { ApiFailure, call, describeError, write } from './identity-client'
import { getRuntimeCapabilities, type RuntimeCapabilities } from './turnstile-client'
import { useQueueLive } from './use-queue-live'
import { VisitNotifications } from './communications'

type VisitKind = 'appointment' | 'queue'
type GuestVisit = {
  id?: string
  laneId?: string
  epoch?: string
  version?: number
  status: string
  attendanceStatus?: string
  serviceName?: string
  token?: number
  displayToken?: string | null
  position?: number | null
  totalWaiting?: number
  start?: number
  queuePassId?: string
  estimate?: { min: number; max: number } | null
}
type LiveQueueSnapshot = GuestVisit & { epoch: string; version: number }

export function GuestExchange({ kind, id }: { kind: VisitKind; id: string }) {
  const path = `/guest-access/${kind}/${encodeURIComponent(id)}`
  const [caps, setCaps] = useState<RuntimeCapabilities>()
  const isEvaluation = caps?.mode === 'evaluation'
  const secure = location.protocol === 'https:' && (location.hostname === 'localhost' || isEvaluation)
  const [legacy, setLegacy] = useState(() => new URLSearchParams(location.hash.slice(1)).get('key') ?? '')
  const [visit, setVisit] = useState<GuestVisit>()
  const [linkedId, setLinkedId] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [ready, setReady] = useState(false)
  const pendingAction=useRef<{request:string;value:string}|undefined>(undefined)

  useEffect(() => {
    let active = true
    void getRuntimeCapabilities().then(value => { if (active) setCaps(value) })
    return () => { active = false }
  }, [])

  const queueLiveEnabled = secure && ready && Boolean(visit) && (kind === 'queue' || Boolean(linkedId))
  const queueEndpoint = kind === 'queue' ? path : `${path}/queue/${encodeURIComponent(linkedId)}`
  const liveQueue = useQueueLive<LiveQueueSnapshot>(
    queueEndpoint,
    undefined,
    queueLiveEnabled,
    false,
    { livePath: `${queueEndpoint}/live`, cookieAuth: true },
  )

  useEffect(() => {
    if (!secure) return
    const controller = new AbortController()
    void call<GuestVisit>(path, { signal: controller.signal }).then(value => {
      if (controller.signal.aborted) return
      if (location.hash) history.replaceState(history.state, '', location.pathname)
      setLegacy('')
      setVisit(value)
      setReady(true)
    }).catch(reason => {
      if (controller.signal.aborted) return
      if (!(reason instanceof ApiFailure && reason.status === 404)) setError(describeError(reason))
      setReady(true)
    })
    return () => controller.abort()
  }, [path, secure])

  async function perform(task: () => Promise<void>) {
    if (busy) return
    setBusy(true); setError(''); setNotice('')
    try { await task() } catch (reason) {
      if (reason instanceof ApiFailure && reason.status === 404) {
        setVisit(undefined); setLinkedId(''); setError('This visit session, link or exchange code is unavailable. Reopen the original private link to try again.')
      } else setError(describeError(reason))
    } finally { setBusy(false) }
  }

  async function changeAppointment(operation:'cancel'|'reschedule'|'attendance',revision:number|undefined,start?:number,
    response?:'confirmed'|'declined') {
    const payload={operation,revision,start,response}
    const request=JSON.stringify([path,payload])
    if(pendingAction.current?.request!==request) {
      const {action}=await write<{action:string}>(path+'/action',payload)
      pendingAction.current={request,value:action}
    }
    try {
      await write(path,{...payload,action:pendingAction.current.value})
      pendingAction.current=undefined
      setVisit(await call<GuestVisit>(path))
      setNotice(operation==='attendance'?'Attendance response recorded.':operation==='cancel'?'Appointment cancelled.':'Appointment rescheduled.')
    } catch(error) {
      if(error instanceof ApiFailure) pendingAction.current=undefined
      throw error
    }
  }

  function exchange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const key = String(fields.get('key') ?? '').trim()
    const issueProof = String(fields.get('issueProof') ?? '').trim()
    const exchangeProof = String(fields.get('exchangeProof') ?? '').trim()
    void perform(async () => {
      if (key) {
        const issueHeaders: Record<string, string> = {
          [kind === 'appointment' ? 'X-Booking-Key' : 'X-Queue-Key']: key,
          ...(issueProof ? { 'X-Admission-Proof': issueProof } : {}),
        }
        const { exchange: issued } = await write<{ exchange: string }>(path + '/issue', {}, 'POST', issueHeaders, 'track')
        const exchangeHeaders = exchangeProof ? { 'X-Admission-Proof': exchangeProof } : undefined
        await write(path + '/exchange', { exchange: issued }, 'POST', exchangeHeaders, 'track')
      } else {
        const exchangeHeaders = exchangeProof ? { 'X-Admission-Proof': exchangeProof } : undefined
        await write(path + '/exchange', { exchange: String(fields.get('recoveryCode') ?? '').trim() }, 'POST', exchangeHeaders, 'track')
      }
      history.replaceState(history.state, '', location.pathname)
      setLegacy('')
      setVisit(await call<GuestVisit>(path))
      setNotice('Private visit session opened on this device.')
    })
  }

  const activeQueue = kind === 'queue' ? (liveQueue.data ?? visit) : liveQueue.data

  return (
    <section className="panel booking" aria-labelledby="secure-visit-heading">
      <div className="sv-section-head" style={{ marginBottom: 0 }}>
        <div>
          <h1 className="phase-title" id="secure-visit-heading">Secure {kind === 'appointment' ? 'appointment' : 'queue'} access</h1>
          <p className="muted mt-1 text-sm">Device-bound private visit access with generation-fenced credentials.</p>
        </div>
        <Status tone="info"><ShieldCheck size={14} aria-hidden="true" /> Protected</Status>
      </div>

      {!caps && <p role="status">Checking security policy…</p>}
      {caps && !secure && (
        <Message tone="warning">The secure guest review requires HTTPS on the configured evaluation or local candidate host.</Message>
      )}
      {secure && !ready && <p role="status">Checking visit access…</p>}
      {error && <p role="alert" className="booking-notice">{error}</p>}
      {notice && <p role="status" className="booking-notice">{notice}</p>}

      {secure && ready && !visit && (
        <form className="booking-form" onSubmit={exchange} autoComplete="off">
          <p className="muted">
            Use the original visit credential or a staff-issued recovery code to open this visit on this device. An existing device session remains active until the new exchange succeeds, then transfers atomically.
          </p>
          <label className="phase-field">
            <span>Original visit credential</span>
            <input className="ui-input" name="key" type="password" defaultValue={legacy} maxLength={43} />
          </label>
          <label className="phase-field">
            <span>Staff recovery exchange code (if credential lost)</span>
            <input className="ui-input" name="recoveryCode" type="password" maxLength={43} />
          </label>
          {!isEvaluation && (
            <div className="booking-grid">
              <label className="phase-field">
                <span>Issue admission proof</span>
                <input className="ui-input" name="issueProof" type="password" maxLength={2048} />
              </label>
              <label className="phase-field">
                <span>Exchange admission proof</span>
                <input className="ui-input" name="exchangeProof" type="password" required maxLength={2048} />
              </label>
            </div>
          )}
          <div>
            <Button variant="primary" type="submit" disabled={busy}>
              Open private visit <ArrowRight size={16} aria-hidden="true" />
            </Button>
          </div>
          <p className="muted text-sm">If both your original credential and device session are lost, contact the business for reviewed staff-assisted recovery.</p>
        </form>
      )}

      {visit && (
        <div className="booking-form">
          <dl className="sv-detail-list" style={{ marginInline: 0 }}>
            <div><dt>Service &amp; status</dt><dd>{visit.serviceName} · {visit.status}</dd></div>
            {kind==='appointment' && visit.attendanceStatus && <div><dt>Attendance</dt><dd>{visit.attendanceStatus}</dd></div>}
            {(activeQueue?.displayToken ?? activeQueue?.token ?? visit.token) != null && (
              <div><dt>Token</dt><dd><span className="token-label">{activeQueue?.displayToken ?? activeQueue?.token ?? visit.token}</span></dd></div>
            )}
            {visit.start != null && <div><dt>Appointment time</dt><dd>{new Date(visit.start).toLocaleString()}</dd></div>}
            {activeQueue?.position != null && activeQueue.status === 'waiting' && (
              <div><dt>Position in queue</dt><dd><strong>Queue position #{activeQueue.position}{activeQueue.totalWaiting ? ` of ${activeQueue.totalWaiting}` : ''}</strong></dd></div>
            )}
            {(activeQueue?.estimate ?? visit.estimate) && (
              <div><dt>Estimated wait</dt><dd>{(activeQueue?.estimate ?? visit.estimate)!.min}–{(activeQueue?.estimate ?? visit.estimate)!.max} minutes</dd></div>
            )}
          </dl>

          {kind==='appointment' && visit.attendanceStatus==='awaiting' && <div className="booking-actions">
            {(['confirmed','declined'] as const).map(response=><Button key={response} type="button" disabled={busy}
              onClick={()=>void perform(()=>changeAppointment('attendance',visit.version,undefined,response))}>
              {response==='confirmed'?'Confirm attendance':'Decline attendance'}</Button>)}
          </div>}

          {queueLiveEnabled && <p role="status" className="muted text-sm">Live tracking: {liveQueue.connection}</p>}
          {kind === 'appointment' && visit.queuePassId && !linkedId && (
            <div>
              <Button variant="primary" disabled={busy} onClick={() => setLinkedId(visit.queuePassId!)}>
                Open live queue tracking
              </Button>
            </div>
          )}
          {linkedId && liveQueue.data && (
            <p role="status" className="booking-notice">
              Queue token {liveQueue.data.displayToken ?? liveQueue.data.token} · {liveQueue.data.status}
              {liveQueue.data.position != null && liveQueue.data.status === 'waiting' && ` · Position #${liveQueue.data.position}`}
              {liveQueue.data.estimate && ` · Estimated wait ${liveQueue.data.estimate.min}–${liveQueue.data.estimate.max} minutes`}
            </p>
          )}

          {kind === 'appointment' && ['confirmed', 'pending'].includes(visit.status) && (
            <details>
              <summary>Change appointment</summary>
              <div className="grid gap-3">
                <form className="booking-form" onSubmit={event => {
                  event.preventDefault()
                  const value = String(new FormData(event.currentTarget).get('time') ?? '')
                  void perform(()=>changeAppointment('reschedule',visit.version,Date.parse(value+'Z')))
                }}>
                  <label className="phase-field">
                    <span>New appointment time (UTC)</span>
                    <input className="ui-input" type="datetime-local" name="time" required />
                  </label>
                  <div><Button type="submit" variant="primary" disabled={busy}>Confirm reschedule</Button></div>
                </form>
                <div className="booking-actions">
                  {visit.status === 'confirmed' && !visit.queuePassId && (
                    <Button disabled={busy} onClick={() => void perform(async () => {
                      await write(path, { operation: 'check-in' }, 'POST', { 'Idempotency-Key': crypto.randomUUID() })
                      setVisit(await call<GuestVisit>(path))
                      setNotice('Checked in to queue.')
                    })}>Check in to queue</Button>
                  )}
                  <Button variant="danger" disabled={busy} onClick={() => {
                    if (window.confirm('Cancel this appointment?')) void perform(()=>changeAppointment('cancel',visit.version))
                  }}>Cancel appointment</Button>
                </div>
              </div>
            </details>
          )}

          {kind==='appointment' && <VisitNotifications key={visit.attendanceStatus} path={path+'/communications'} />}
          <details>
            <summary>Switch to another device</summary>
            <form className="booking-form mt-2" onSubmit={event => {
              event.preventDefault()
              const issueProof = String(new FormData(event.currentTarget).get('switchProof') ?? '').trim()
              void perform(async () => {
                const headers = issueProof ? { 'X-Admission-Proof': issueProof } : undefined
                const res = await write<{ exchange: string }>(path + '/issue', {}, 'POST', headers, 'track')
                setNotice(`Transfer code (5-minute validity): ${res.exchange}`)
              })
            }}>
              {!isEvaluation && (
                <label className="phase-field">
                  <span>Issue admission proof</span>
                  <input className="ui-input" name="switchProof" type="password" required maxLength={2048} />
                </label>
              )}
              <div><Button type="submit" disabled={busy}>Create transfer code</Button></div>
            </form>
          </details>

          <div className="booking-actions">
            <Button disabled={busy} onClick={() => void perform(async () => {
              setVisit(await call<GuestVisit>(path))
              if (queueLiveEnabled) liveQueue.refresh()
            })}>
              <RefreshCw size={15} aria-hidden="true" /> Refresh visit
            </Button>
            <Button variant="danger" disabled={busy} onClick={() => void perform(async () => {
              await write(path + '/revoke', {}); setVisit(undefined); setLinkedId(''); setNotice('Private visit session revoked on this device.')
            })}>Revoke device access</Button>
          </div>
        </div>
      )}
    </section>
  )
}

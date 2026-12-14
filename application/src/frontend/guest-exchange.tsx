import { useEffect, useState, type FormEvent } from 'react'
import { Button } from './components'
import { ApiFailure, call, describeError, write } from './identity-client'
import { getRuntimeCapabilities, type RuntimeCapabilities } from './turnstile-client'
import { useQueueLive } from './use-queue-live'

type VisitKind = 'appointment' | 'queue'
type GuestVisit = {
  id?: string
  laneId?: string
  epoch?: string
  version?: number
  status: string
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

  return <section className="panel booking" aria-labelledby="secure-visit-heading">
    <h1 className="booking-heading" id="secure-visit-heading">Secure {kind === 'appointment' ? 'appointment' : 'queue'} access</h1>
    {!caps && <p role="status">Checking security policy…</p>}
    {caps && !secure && <p>The secure guest review requires HTTPS on the configured evaluation or local candidate host.</p>}
    {secure && !ready && <p role="status">Checking visit access…</p>}
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {secure && ready && !visit && <form className="booking-form" onSubmit={exchange} autoComplete="off">
      <p>Use the original visit credential or a staff-issued recovery code to open this visit on this device. An existing device session remains active until the new exchange succeeds, then transfers atomically.</p>
      <label className="phase-field">Original visit credential<input className="ui-input" name="key" type="password" defaultValue={legacy} maxLength={43} /></label>
      <label className="phase-field">Staff recovery exchange code (if credential lost)<input className="ui-input" name="recoveryCode" type="password" maxLength={43} /></label>
      {!isEvaluation && <>
        <label className="phase-field">Issue admission proof<input className="ui-input" name="issueProof" type="password" maxLength={2048} /></label>
        <label className="phase-field">Exchange admission proof<input className="ui-input" name="exchangeProof" type="password" required maxLength={2048} /></label>
      </>}
      <Button disabled={busy}>Open private visit</Button>
      <p>If both your original credential and device session are lost, contact the business for reviewed staff-assisted recovery.</p>
    </form>}
    {visit && <div className="booking-form">
      <p>{visit.serviceName} · {visit.status}{(activeQueue?.displayToken ?? activeQueue?.token ?? visit.token) != null && <> · Token {activeQueue?.displayToken ?? activeQueue?.token ?? visit.token}</>}</p>
      {visit.start != null && <p>Appointment time {new Date(visit.start).toLocaleString()}</p>}
      {activeQueue?.position != null && activeQueue.status === 'waiting' && (
        <p>Queue position <strong>#{activeQueue.position}</strong>{activeQueue.totalWaiting ? ` of ${activeQueue.totalWaiting}` : ''}</p>
      )}
      {(activeQueue?.estimate ?? visit.estimate) && (
        <p>Estimated wait {(activeQueue?.estimate ?? visit.estimate)!.min}–{(activeQueue?.estimate ?? visit.estimate)!.max} minutes</p>
      )}
      {queueLiveEnabled && <p role="status" className="muted">Live tracking: {liveQueue.connection}</p>}
      {kind === 'appointment' && visit.queuePassId && !linkedId && <Button disabled={busy} onClick={() => setLinkedId(visit.queuePassId!)}>
        Open live queue tracking
      </Button>}
      {linkedId && liveQueue.data && <p role="status">
        Queue token {liveQueue.data.displayToken ?? liveQueue.data.token} · {liveQueue.data.status}
        {liveQueue.data.position != null && liveQueue.data.status === 'waiting' && ` · Position #${liveQueue.data.position}`}
        {liveQueue.data.estimate && ` · Estimated wait ${liveQueue.data.estimate.min}–${liveQueue.data.estimate.max} minutes`}
      </p>}
      {kind === 'appointment' && ['confirmed', 'pending'].includes(visit.status) && <details>
        <summary>Change appointment</summary>
        <form className="booking-form" onSubmit={event => {
          event.preventDefault()
          const value = String(new FormData(event.currentTarget).get('time') ?? '')
          void perform(async () => { setVisit(await write(path, { operation: 'reschedule', start: Date.parse(value + 'Z') })); setNotice('Appointment rescheduled.') })
        }}>
          <label className="phase-field">New appointment time (UTC)<input className="ui-input" type="datetime-local" name="time" required /></label>
          <Button disabled={busy}>Confirm reschedule</Button>
        </form>
        {visit.status === 'confirmed' && !visit.queuePassId && <Button disabled={busy} onClick={() => void perform(async () => {
          await write(path, { operation: 'check-in' }, 'POST', { 'Idempotency-Key': crypto.randomUUID() })
          setVisit(await call<GuestVisit>(path))
          setNotice('Checked in to queue.')
        })}>Check in to queue</Button>}
        <Button disabled={busy} onClick={() => {
          if (window.confirm('Cancel this appointment?')) void perform(async () => { setVisit(await write(path, { operation: 'cancel' })); setNotice('Appointment cancelled.') })
        }}>Cancel appointment</Button>
      </details>}
      <details>
        <summary>Switch to another device</summary>
        <form className="booking-form" onSubmit={event => {
          event.preventDefault()
          const issueProof = String(new FormData(event.currentTarget).get('switchProof') ?? '').trim()
          void perform(async () => {
            const headers = issueProof ? { 'X-Admission-Proof': issueProof } : undefined
            const res = await write<{ exchange: string }>(path + '/issue', {}, 'POST', headers, 'track')
            setNotice(`Transfer code (5-minute validity): ${res.exchange}`)
          })
        }}>
          {!isEvaluation && (
            <label className="phase-field">Issue admission proof<input className="ui-input" name="switchProof" type="password" required maxLength={2048} /></label>
          )}
          <Button disabled={busy}>Create transfer code</Button>
        </form>
      </details>
      <Button disabled={busy} onClick={() => void perform(async () => {
        setVisit(await call<GuestVisit>(path))
        if (queueLiveEnabled) liveQueue.refresh()
      })}>Refresh visit</Button>
      <Button disabled={busy} onClick={() => void perform(async () => {
        await write(path + '/revoke', {}); setVisit(undefined); setLinkedId(''); setNotice('Private visit session revoked on this device.')
      })}>Revoke device access</Button>
    </div>}
  </section>
}

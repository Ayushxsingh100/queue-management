import { useEffect, useState, type FormEvent } from 'react'
import { Button, EmptyState, Message, Status } from './components'
import { call, describeError, write } from './identity-client'

const labels: Record<string, string> = {
  booking_requested: 'Booking requested',
  booking_confirmed: 'Appointment confirmed',
  booking_rescheduled: 'Appointment rescheduled',
  booking_cancelled: 'Appointment cancelled',
  appointment_reminder: 'Appointment reminder',
  attendance_requested: 'Attendance confirmation requested',
  attendance_responded: 'Attendance response recorded',
  appointment_check_in: 'Check-in recorded',
  token_generated: 'Queue token created',
  turn_called: 'Your token was called',
  upcoming_turn: 'Your turn is approaching',
  queue_paused: 'Queue paused',
  queue_delayed: 'Queue delay reported',
  visit_completed: 'Service completed',
  queue_cancelled: 'Queue visit cancelled',
  post_service_followup: 'Post-service follow-up and feedback invitation',
  waitlist_offer: 'Cancelled slot offer available',
  payment_claim_submitted: 'Customer payment claim recorded (unverified pending merchant check)',
  payment_reconciled: 'Payment reconciled by business',
  payment_claim_rejected: 'Payment claim rejected by business',
  payment_balance_due: 'Outstanding payment balance',
  refund_requested: 'Refund requested',
  refund_completed: 'Recorded refund completed',
}

type Feed = { enabled: boolean; notices: { event: string; at: number }[] }
type CommsSettings = {
  upcomingTurnThreshold: number
  followupEnabled: boolean
  followupDelayMinutes: number
  followupMessage: string
}
type TemplateItem = { channel: 'in-app' | 'email'; eventType: string; version: number; subject: string; body: string }
export const waitlistEventLabels: Record<string, string> = {
  created: 'Offer created', available: 'Offer posted', expired: 'Offer expired', withdrawn: 'Recipient withdrew',
  revoked: 'Offer revoked', accepted: 'Offer accepted', forwarded: 'Offer forwarded',
}
type Desk = {
  notices: { event: string; state: string; dueAt: number; attempts: number }[]
  settings?: CommsSettings
  templates?: TemplateItem[]
  approvedEvents?: string[]
  waitlistHistory?: { event: string; at: number; source: string; publishedAt: number | null; closedAt: number | null; active: number }[]
}
const date = (value: number) => new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' }).format(value)

export function VisitNotifications({ path, secret, header }: { path: string; secret?: string; header?: string }) {
  const [data, setData] = useState<Feed>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    if (!expanded) return
    const controller = new AbortController()
    void call<Feed>(path, { headers: header && secret ? { [header]: secret } : undefined, signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) { setData(result); setError('') }
    }).catch((reason: unknown) => { if (!controller.signal.aborted) { setData(undefined); setError(describeError(reason)) } })
    return () => controller.abort()
  }, [path, secret, header, revision, expanded])

  async function change(enabled: boolean) {
    setBusy(true); setError('')
    try { setData(await write<Feed>(path, { enabled }, 'PUT', header && secret ? { [header]: secret } : undefined)) }
    catch (reason) { setError(describeError(reason)) }
    finally { setBusy(false) }
  }

  return (
    <details className="mt-3" onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>Visit notifications</summary>
      <div className="phase-form mt-2">
        {error && <p role="alert">{error}</p>}
        {expanded && !data && !error && <p role="status">Loading preferences…</p>}
        {data && (
          <>
            <label className="queue-toggle">
              <input type="checkbox" checked={data.enabled} disabled={busy} onChange={event => void change(event.target.checked)} />
              Show updates on this visit page
            </label>
            <p className="muted text-sm">Updates appear here when the business processes them locally.</p>
            {data.enabled && data.notices.length > 0 && (
              <ul className="queue-events">
                {data.notices.map(({ event, at }, index) => <li key={event + ':' + at + ':' + index}>{labels[event] ?? event} · {date(at)}</li>)}
              </ul>
            )}
            {data.enabled && data.notices.length === 0 && <p className="muted">No updates have been recorded.</p>}
            <div><Button type="button" size="compact" onClick={() => setRevision(value => value + 1)} disabled={busy}>Refresh notifications</Button></div>
          </>
        )}
      </div>
    </details>
  )
}

export function CommunicationsDesk({ business }: { business: string }) {
  const path = '/workspaces/' + encodeURIComponent(business) + '/communications'
  const [data, setData] = useState<Desk>()
  const [feedback, setFeedback] = useState('')
  const [busy, setBusy] = useState(false)
  const [channel, setChannel] = useState<'in-app' | 'email'>('in-app')
  const [eventType, setEventType] = useState('upcoming_turn')
  const [subject, setSubject] = useState('')
  const [body, setBody] = useState('')
  const [recipient, setRecipient] = useState('customer@sandbox.invalid')
  const [preview, setPreview] = useState<{ subject: string; body: string; externalDelivery?: boolean; captured?: boolean; outcome?: string }>()

  useEffect(() => {
    const controller = new AbortController()
    void call<Desk>(path, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return
      setData(result)
      const current = result.templates?.find(t => t.channel === 'in-app' && t.eventType === 'upcoming_turn')
      if (current) { setSubject(current.subject); setBody(current.body) }
    })
      .catch((reason: unknown) => { if (!controller.signal.aborted) setFeedback(describeError(reason)) })
    return () => controller.abort()
  }, [path])

  function selectTemplate(nextChannel: 'in-app' | 'email', nextEvent: string) {
    setChannel(nextChannel); setEventType(nextEvent); setPreview(undefined)
    const found = data?.templates?.find(t => t.channel === nextChannel && t.eventType === nextEvent)
    setSubject(found?.subject ?? ''); setBody(found?.body ?? '')
  }

  async function process() {
    setFeedback(''); setBusy(true)
    try { setData(await write<Desk>(path, { operation: 'process-local' })) }
    catch (reason) { setFeedback(describeError(reason)) }
    finally { setBusy(false) }
  }

  async function saveSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setBusy(true); setFeedback('')
    try {
      await write(path + '/settings', {
        upcomingTurnThreshold: Number(form.get('upcomingTurnThreshold')),
        followupEnabled: form.has('followupEnabled'),
        followupDelayMinutes: Number(form.get('followupDelayMinutes')),
        followupMessage: String(form.get('followupMessage') ?? ''),
      }, 'PUT')
      setData(await call<Desk>(path))
      setFeedback('Notification thresholds and follow-up policy saved.')
    } catch (reason) { setFeedback(describeError(reason)) }
    finally { setBusy(false) }
  }

  async function saveTemplate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true); setFeedback('')
    try {
      await write(path + '/templates', { channel, eventType, subject, body })
      setData(await call<Desk>(path))
      setFeedback('Notification template version saved.')
    } catch (reason) { setFeedback(describeError(reason)) }
    finally { setBusy(false) }
  }

  async function previewTemplate() {
    setBusy(true); setFeedback('')
    try {
      const rendered = await write<{ subject: string; body: string }>(path + '/templates/preview', {
        channel, eventType,
        ...(subject.trim() ? { subject } : {}),
        ...(body.trim() ? { body } : {}),
      })
      setPreview(rendered)
    } catch (reason) { setFeedback(describeError(reason)) }
    finally { setBusy(false) }
  }

  async function runTestEmail() {
    setBusy(true); setFeedback('')
    try {
      const result = await write<{ captured: boolean; outcome: string; externalDelivery: boolean; subject: string; text: string }>(
        path + '/templates/test-email',
        { eventType, recipient, ...(subject.trim() ? { subject } : {}), ...(body.trim() ? { body } : {}) },
      )
      setPreview({ subject: result.subject, body: result.text, captured: result.captured, outcome: result.outcome, externalDelivery: result.externalDelivery })
      setFeedback('Synthetic email preview captured locally (external email delivery disabled).')
    } catch (reason) { setFeedback(describeError(reason)) }
    finally { setBusy(false) }
  }

  const eventsList = data?.approvedEvents ?? Object.keys(labels)
  return (
    <div className="grid gap-4">
      <Message tone="info" title="Local synthetic communications">
        In-app updates require customer opt-in. External SMS, email, and WhatsApp transports remain disabled in this local release.
      </Message>

      <section className="panel" aria-labelledby="communications-heading">
        <div className="sv-section-head">
          <div>
            <h2 id="communications-heading" className="phase-section-heading">Visit notifications</h2>
            <p className="muted text-sm">Process up to 20 due updates for visits with customer consent.</p>
          </div>
          <Button type="button" variant="primary" disabled={busy || !data} onClick={() => void process()}>
            {busy ? 'Processing…' : 'Process local notifications'}
          </Button>
        </div>
        {feedback && <p role="alert" className="booking-notice mb-3">{feedback}</p>}
        {data?.notices.length === 0 ? (
          <EmptyState title="No notification history" description="Due notifications for opted-in visits appear here once processed." />
        ) : (
          <ul className="queue-events" aria-label="Notification history">
            {data?.notices.map(({ event, state, dueAt, attempts }, index) => (
              <li key={event + ':' + dueAt + ':' + index}>
                <span>{labels[event] ?? event} · {state === 'recorded' ? 'recorded in app' : state} · {date(dueAt)}{attempts > 1 && ' · ' + attempts + ' attempts'}</span>
                <Status tone={state === 'recorded' ? 'success' : state === 'failed' ? 'danger' : 'neutral'}>{state === 'recorded' ? 'recorded in app' : state}</Status>
              </li>
            ))}
          </ul>
        )}
      </section>

      {data?.waitlistHistory && data.waitlistHistory.length > 0 && (
        <section className="panel" aria-labelledby="waitlist-communications-heading">
          <h3 id="waitlist-communications-heading" className="phase-section-heading">Waitlist notification history</h3>
          <ul className="queue-events">
            {data.waitlistHistory.map(({ event, at, source }, index) => (
              <li key={event + ':' + at + ':' + index}>
                {waitlistEventLabels[event] ?? event} · {date(at)}{source === 'upgrade' && ' · imported status'}
              </li>
            ))}
          </ul>
        </section>
      )}

      {data?.settings && (
        <section className="panel" aria-labelledby="comms-settings-heading">
          <div className="sv-section-head">
            <h3 id="comms-settings-heading" className="phase-section-heading">Upcoming-turn &amp; follow-up rules</h3>
          </div>
          <form className="phase-form" key={JSON.stringify(data.settings)} onSubmit={event => void saveSettings(event)}>
            <div className="sv-form-grid">
              <label className="phase-field">
                <span>Upcoming-turn alert threshold (waiting positions ahead)</span>
                <input className="ui-input" type="number" name="upcomingTurnThreshold" min={1} max={10} defaultValue={data.settings.upcomingTurnThreshold} required />
              </label>
              <label className="phase-field">
                <span>Follow-up delay after completion (minutes)</span>
                <input className="ui-input" type="number" name="followupDelayMinutes" min={5} max={10080} defaultValue={data.settings.followupDelayMinutes} required />
              </label>
            </div>
            <label className="check">
              <input type="checkbox" name="followupEnabled" defaultChecked={data.settings.followupEnabled} /> Enable opt-in post-service follow-up invitations
            </label>
            <label className="phase-field">
              <span>Custom follow-up prompt (optional)</span>
              <input className="ui-input" name="followupMessage" maxLength={280} defaultValue={data.settings.followupMessage} />
            </label>
            <div><Button type="submit" variant="primary" disabled={busy}>Save notification rules</Button></div>
          </form>
        </section>
      )}

      {data && (
        <section className="panel" aria-labelledby="comms-templates-heading">
          <div className="sv-section-head">
            <h3 id="comms-templates-heading" className="phase-section-heading">Notification &amp; email templates</h3>
          </div>
          <form className="phase-form" onSubmit={event => void saveTemplate(event)}>
            <div className="sv-form-grid">
              <label className="phase-field">
                <span>Channel</span>
                <select className="ui-input" value={channel} onChange={event => selectTemplate(event.target.value as 'in-app' | 'email', eventType)}>
                  <option value="in-app">In-app notice</option>
                  <option value="email">Local email template (sandbox preview)</option>
                </select>
              </label>
              <label className="phase-field">
                <span>Event type</span>
                <select className="ui-input" value={eventType} onChange={event => selectTemplate(channel, event.target.value)}>
                  {eventsList.map(ev => <option key={ev} value={ev}>{labels[ev] ?? ev}</option>)}
                </select>
              </label>
            </div>
            <label className="phase-field">
              <span>Template subject (allowlisted variables like {'{{customerName}}'}, {'{{serviceName}}'}, {'{{token}}'})</span>
              <input className="ui-input" value={subject} maxLength={160} onChange={event => setSubject(event.target.value)} required placeholder="Subject" />
            </label>
            <label className="phase-field">
              <span>Template body</span>
              <textarea className="ui-input" value={body} rows={3} maxLength={1200} onChange={event => setBody(event.target.value)} required placeholder="Safe text template body" />
            </label>
            {channel === 'email' && (
              <label className="phase-field">
                <span>Synthetic sandbox recipient</span>
                <input className="ui-input" value={recipient} maxLength={120} onChange={event => setRecipient(event.target.value)} />
              </label>
            )}
            <div className="phase-actions">
              <Button type="submit" variant="primary" disabled={busy}>Save template version</Button>
              <Button type="button" disabled={busy} onClick={() => void previewTemplate()}>Preview template</Button>
              {channel === 'email' && <Button type="button" disabled={busy} onClick={() => void runTestEmail()}>Test synthetic email capture</Button>}
            </div>
          </form>
          {preview && (
            <div className="booking-notice mt-3" role="status">
              <p><strong>Rendered preview:</strong> {preview.subject}</p>
              <p className="mt-1">{preview.body}</p>
              {preview.outcome && <p className="muted mt-1">Local capture outcome: {preview.outcome} · External delivery: {preview.externalDelivery ? 'enabled' : 'disabled'}</p>}
            </div>
          )}
          {Boolean(data.templates?.length) && (
            <ul className="queue-events mt-3" aria-label="Configured templates">
              {data.templates?.map(item => <li key={item.channel + ':' + item.eventType}>{item.channel} · {item.eventType} · v{item.version}</li>)}
            </ul>
          )}
        </section>
      )}
    </div>
  )
}

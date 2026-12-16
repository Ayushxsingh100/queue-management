import { useEffect, useState } from 'react'
import { Button, Input, Message, SkeletonRows, Status } from './components'
import { call, describeError } from './identity-client'
import { inr, useFinanceWrite } from './payment'

type InvoiceRow = { id: string; invoiceNumber: string; periodVersion: number; status: string; planName: string; totalMinor: number; currency: string; issuedAt: number | null }
type PaymentRow = { id: string; invoiceId: string | null; periodVersion: number; amountMinor: number; currency: string; method: string; reference: string; status: string; recordedAt: number }
type RequestRow = { id: string; plan_id: string; plan_version?: number; state: string; actionKind?: string; note?: string }
type PeriodRow = { version: number; planId: string; planName: string; mode: string; periodStart: number; periodEnd: number }
type Catalogue = {
  plans: { plan_id: string; version: number; name: string; price_minor: number; interval: string }[]
  requests: RequestRow[]; periods?: PeriodRow[]; effective?: { plan_id: string; plan_version?: number; effective_state: string }
  invoices?: InvoiceRow[]; payments?: PaymentRow[]
}

export function CommercialPlans({ business }: { business: string }) {
  const path = '/workspaces/' + business + '/commercial-plans'
  const [catalogue, setCatalogue] = useState<Catalogue>()
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const send = useFinanceWrite()

  useEffect(() => {
    const controller = new AbortController()
    void call<Catalogue>(path, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setCatalogue(result)
    }).catch((error: unknown) => { if (!controller.signal.aborted) setMessage(describeError(error)) })
    return () => controller.abort()
  }, [path])

  async function request(plan: string, version: number, reason: FormDataEntryValue | null, actionKind = 'new') {
    if (busy) return
    setBusy(true); setMessage('')
    try {
      await send(path, { plan, version, actionKind, reason })
      setCatalogue(await call<Catalogue>(path))
      setMessage(`Commercial ${actionKind} request submitted for platform review.`)
    } catch (error) { setMessage(describeError(error)) }
    finally { setBusy(false) }
  }

  const activePeriod = catalogue?.periods?.find(p => p.mode !== 'suspended')
  return (
    <section className="panel grid gap-4">
      <div className="sv-section-head" style={{ marginBottom: 0 }}>
        <div>
          <h3 className="phase-section-heading">Platform plan options</h3>
          <p className="muted text-sm">Synthetic commercial evaluation plans; no real billing is active.</p>
        </div>
        {catalogue?.effective && (
          <Status tone="info">{catalogue.effective.plan_id} · {catalogue.effective.effective_state}</Status>
        )}
      </div>

      {message && <Message tone="neutral">{message}</Message>}
      {!catalogue && !message && <SkeletonRows rows={3} />}

      {catalogue && (
        <>
          {catalogue.effective && <p>Current access <strong>{catalogue.effective.plan_id}</strong> · {catalogue.effective.effective_state}</p>}
          {activePeriod && (
            <form className="finance-form" onSubmit={event => {
              event.preventDefault()
              void request(activePeriod.planId, catalogue.effective?.plan_version ?? 1, new FormData(event.currentTarget).get('reason'), 'cancel')
            }}>
              <Input id="cancel-plan-reason" label="Cancellation reason" name="reason" required minLength={3} />
              <Button type="submit" variant="danger" disabled={busy}>Request subscription cancellation</Button>
            </form>
          )}
          {!catalogue.plans.length && <p className="muted">No local commercial plans have been published.</p>}
          {catalogue.plans.map(plan => (
            <form className="finance-form booking-notice" key={plan.plan_id + ':' + plan.version} onSubmit={event => {
              event.preventDefault()
              const formData = new FormData(event.currentTarget)
              const kind = String(formData.get('actionKind') ?? 'new')
              void request(plan.plan_id, plan.version, formData.get('reason'), kind)
            }}>
              <p><strong>{plan.name}</strong> · v{plan.version} · {plan.interval} · draft {inr(plan.price_minor)}</p>
              <div className="sv-form-grid">
                {activePeriod && (
                  <label className="phase-field">
                    <span>Change type</span>
                    <select className="ui-input" name="actionKind" defaultValue="upgrade">
                      <option value="upgrade">Upgrade plan</option>
                      <option value="downgrade">Downgrade plan</option>
                      <option value="new">Switch / new period</option>
                    </select>
                  </label>
                )}
                <Input id={'tenant-plan-' + plan.plan_id + plan.version} label="Plan request reason" name="reason" required minLength={3} />
              </div>
              <div><Button type="submit" variant="primary" disabled={busy}>{activePeriod ? 'Submit plan change request' : 'Request platform plan'}</Button></div>
            </form>
          ))}

          {catalogue.requests.length > 0 && (
            <div>
              <h4 className="phase-section-heading mb-2">Commercial requests</h4>
              <ul>{catalogue.requests.map(item => <li key={item.id}>{item.plan_id} · {item.actionKind ?? 'new'} · {item.state}{item.note ? ` (${item.note})` : ''}</li>)}</ul>
            </div>
          )}
          {catalogue.periods && catalogue.periods.length > 0 && (
            <div>
              <h4 className="phase-section-heading mb-2">Subscription period history</h4>
              <ul>{catalogue.periods.map(p => <li key={p.version}>v{p.version} · {p.planName ?? p.planId} · {p.mode} · {new Date(p.periodStart).toLocaleDateString()}–{new Date(p.periodEnd).toLocaleDateString()}</li>)}</ul>
            </div>
          )}
          {catalogue.invoices && catalogue.invoices.length > 0 && (
            <div>
              <h4 className="phase-section-heading mb-2">Synthetic platform subscription invoices (read-only)</h4>
              <ul>{catalogue.invoices.map(inv => <li key={inv.id}>{inv.invoiceNumber} · {inv.planName} · {inv.status} · {inr(inv.totalMinor)}</li>)}</ul>
            </div>
          )}
          {catalogue.payments && catalogue.payments.length > 0 && (
            <div>
              <h4 className="phase-section-heading mb-2">Recorded platform subscription settlements</h4>
              <ul>{catalogue.payments.map(pay => <li key={pay.id}>{pay.reference} · {pay.method} · {pay.status} · {inr(pay.amountMinor)}</li>)}</ul>
            </div>
          )}
        </>
      )}
    </section>
  )
}

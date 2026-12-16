import { useEffect, useState, type FormEvent } from 'react'
import { KeyRound, ShieldAlert } from 'lucide-react'
import { Button, Input, Message, SkeletonRows, Status } from './components'
import { EvaluationBootstrapPanel, EvaluationInvitationsPanel } from './evaluation-gate'
import { call, describeError, signInWithPasskey, write } from './identity-client'
import { getRuntimeCapabilities, type RuntimeCapabilities } from './turnstile-client'

type Business = {
  id: string; slug: string; status: string; approved: number; published: number; plan?: string; subscription?: string
  periodVersion?: number; periodEnd?: number; invoicedMinor?: number; settledMinor?: number; unappliedMinor?: number
  onboardingProgress?: { stepsDone: number; totalSteps: number }
}
type Plan = { plan_id: string; version: number; name: string; state: string; interval: string; price_minor: number }
type Request = { id: string; business_id: string; plan_id: string; plan_version: number; state: string; action_kind?: string; note?: string }
type SubInvoice = {
  id: string; businessId: string; slug: string; invoiceNumber: string; periodKind: string; periodVersion: number
  status: string; planId: string; planName: string; subtotalMinor: number; discountMinor: number; taxBps: number
  taxMinor: number; totalMinor: number; currency: string; issuedAt: number | null; createdAt: number
}
type SubPayment = {
  id: string; businessId: string; slug: string; invoiceId: string | null; periodVersion: number; amountMinor: number
  currency: string; method: string; reference: string; status: string; reversesPaymentId: string | null; recordedAt: number
}
type MessagingUsage = {
  localEventsTotal: number; pending: number; recorded: number; suppressed: number; stale: number
  failed: number; retriedAttempts: number; fanoutPending: number; externalDeliveryEnabled: boolean
}
type IntegrationPolicy = {
  businessId: string; slug: string; integrationsEnabled: boolean; allowedCapabilities: string[]
  webhookMode: string; activeCredentials: number; revokedCredentials: number; pendingEvents: number; deliveredEvents: number; failedEvents: number
}
type View = {
  businesses: Business[]; pagination?: { limit: number; offset: number; total: number }
  counts: { businesses: number; active: number | null }; bookings: { n: number }; walkIns: { n: number }
  plans: Plan[]; requests: Request[]; audit: { id: string; action: string; reason: string; at: number }[]
  notices: { id: string; message: string; expiresAt?: number | null }[]
  support: { id: string; business_id: string; category: string; status: string; resolutionNote?: string | null }[]
  subscriptionInvoices?: SubInvoice[]; subscriptionPayments?: SubPayment[]; messagingUsage?: MessagingUsage; integrations?: IntegrationPolicy[]
  policy?: { open: number; max_active: number }; health: { database: string; hostedMetrics: string; externalIntegrations: string }
}

const limits = ['staff', 'branch', 'service', 'booking']
const features = ['queue', 'analytics', 'integration']

export function PlatformDashboard() {
  const [view, setView] = useState<View>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const [searchQ, setSearchQ] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [offset, setOffset] = useState(0)
  const [showDraft, setShowDraft] = useState(false)
  const [openIntegration, setOpenIntegration] = useState<string | null>(null)
  const [caps, setCaps] = useState<RuntimeCapabilities>()

  useEffect(() => {
    document.title = 'Platform administration · Samayvo Flow'
    let current = true
    void getRuntimeCapabilities().then(c => { if (current) setCaps(c) })
    return () => { current = false }
  }, [revision])

  useEffect(() => {
    const controller = new AbortController()
    const params = new URLSearchParams({ limit: '25', offset: String(offset) })
    if (searchQ.trim()) params.set('q', searchQ.trim())
    if (statusFilter) params.set('status', statusFilter)
    void call<View>('/platform?' + params, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) { setView(result); setError('') }
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) { setView(undefined); setError(describeError(failure)) }
    })
    return () => controller.abort()
  }, [revision, searchQ, statusFilter, offset])

  async function perform(data: Record<string, unknown>) {
    if (busy || !window.confirm('Record this platform operation?')) return
    setBusy(true); setNotice('')
    try { await write('/platform', data); setNotice('Platform operation recorded.'); setRevision(n => n + 1) }
    catch (failure) { setNotice(describeError(failure)) }
    finally { setBusy(false) }
  }

  function form(event: FormEvent<HTMLFormElement>, action: (fields: FormData) => Record<string, unknown>) {
    event.preventDefault()
    void perform(action(new FormData(event.currentTarget)))
  }

  async function verify() {
    try { await signInWithPasskey(); setNotice('Passkey verified.'); setRevision(n => n + 1) }
    catch (failure) { setNotice(describeError(failure)) }
  }

  return (
    <div className="finance-stack">
      <div className="sv-page-head" style={{ paddingInline: 0 }}>
        <div>
          <h1 className="phase-title">Platform administration</h1>
          <p className="muted">Isolated operator authority for business approvals, pilot capacity, synthetic billing, and platform audit.</p>
        </div>
        {view && (
          <Button type="button" onClick={() => void verify()}>
            <KeyRound size={15} aria-hidden="true" /> Verify platform passkey
          </Button>
        )}
      </div>

      {!view && !error && <SkeletonRows rows={5} />}
      {error && (
        <section className="panel grid gap-3">
          <Message tone="danger" title="Platform authority required">{error}</Message>
          <div><a className="sv-button sv-button--primary" href="/auth">Sign in with a passkey</a></div>
        </section>
      )}
      {caps?.mode === 'evaluation' && caps.bootstrapEnabled && !view && (
        <EvaluationBootstrapPanel onBootstrapped={() => setRevision(n => n + 1)} />
      )}
      {notice && <Message tone="neutral">{notice}</Message>}
      {view && caps?.mode === 'evaluation' && <EvaluationInvitationsPanel />}

      {view && (
        <>
          <nav aria-label="Platform administration sections" className="sv-segments">
            <a className="sv-button sv-button--compact sv-button--secondary" href="#platform-usage">Usage &amp; admission</a>
            <a className="sv-button sv-button--compact sv-button--secondary" href="#platform-businesses">Businesses</a>
            <a className="sv-button sv-button--compact sv-button--secondary" href="#platform-plans">Commercial plans</a>
            <a className="sv-button sv-button--compact sv-button--secondary" href="#platform-requests">Plan requests</a>
            <a className="sv-button sv-button--compact sv-button--secondary" href="#platform-invoices">Billing &amp; invoices</a>
            {view.messagingUsage && <a className="sv-button sv-button--compact sv-button--secondary" href="#platform-messaging">Messaging</a>}
            {view.integrations && <a className="sv-button sv-button--compact sv-button--secondary" href="#platform-integrations">Integrations</a>}
            <a className="sv-button sv-button--compact sv-button--secondary" href="#platform-announcements">Announcements &amp; support</a>
            <a className="sv-button sv-button--compact sv-button--secondary" href="#platform-audit">Audit log</a>
          </nav>
          <fieldset disabled={busy} className="finance-fieldset finance-stack">
            <section id="platform-usage" className="panel grid gap-4">
              <div className="sv-section-head" style={{ marginBottom: 0 }}>
                <h2 className="phase-section-heading">Usage and admission</h2>
              <Status tone={view.policy?.open === 1 ? 'success' : 'warning'}>
                {view.policy?.open === 1 ? 'Onboarding open' : 'Onboarding paused'}
              </Status>
            </div>
            <dl className="finance-metrics">
              <div><dt>Registered businesses</dt><dd>{view.counts.businesses}</dd></div>
              <div><dt>Active businesses</dt><dd>{view.counts.active ?? 0}</dd></div>
              <div><dt>24h bookings</dt><dd>{view.bookings.n}</dd></div>
              <div><dt>24h walk-ins</dt><dd>{view.walkIns.n}</dd></div>
            </dl>
            <p className="muted text-sm">
              Database {view.health.database}. Hosted metrics {view.health.hostedMetrics}. External integrations {view.health.externalIntegrations}.
            </p>
            <form className="finance-form" onSubmit={event => form(event, f => ({
              action: 'pilot', maximum: Number(f.get('maximum')), open: Number(f.has('open')), reason: f.get('reason'),
            }))}>
              <div className="sv-form-grid">
                <Input id="pilot-size" label="Active business cap" name="maximum" type="number" defaultValue={view.policy?.max_active ?? 5} min={0} max={5} required />
                <Input id="pilot-reason" label="Admission change reason" name="reason" required minLength={3} />
              </div>
              <label className="check"><input name="open" type="checkbox" defaultChecked={view.policy?.open === 1} /> Allow new onboarding</label>
              <Button type="submit" variant="primary">Save pilot admission</Button>
            </form>
          </section>

          <section id="platform-businesses" className="panel grid gap-4">
            <div className="sv-section-head" style={{ marginBottom: 0 }}>
              <div>
                <h2 className="phase-section-heading">Registered businesses</h2>
                {view.pagination && <p className="muted text-sm">Showing {view.businesses.length} of {view.pagination.total} matching businesses</p>}
              </div>
            </div>
            <div className="sv-form-grid">
              <Input id="platform-biz-search" label="Search businesses by slug" value={searchQ} onChange={e => { setOffset(0); setSearchQ(e.target.value) }} />
              <label className="phase-field">
                <span>Status filter</span>
                <select className="ui-input" value={statusFilter} onChange={e => { setOffset(0); setStatusFilter(e.target.value) }}>
                  <option value="">All statuses</option>
                  <option value="active">Active</option>
                  <option value="suspended">Suspended</option>
                </select>
              </label>
            </div>
            {view.pagination && view.pagination.total > view.pagination.limit && (
              <div className="booking-actions">
                <Button type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - (view.pagination?.limit ?? 25)))}>Previous page</Button>
                <Button type="button" disabled={offset + (view.pagination?.limit ?? 25) >= view.pagination.total} onClick={() => setOffset(offset + (view.pagination?.limit ?? 25))}>Next page</Button>
              </div>
            )}
            <div className="grid gap-2">
              {view.businesses.map(business => (
                <details key={business.id}>
                  <summary>{business.slug} · {business.status} · {business.approved ? 'approved' : 'pending review'}</summary>
                  <div className="grid gap-3">
                    <p className="muted text-sm">
                      Public booking {business.published ? 'enabled' : 'paused'} · Subscription {business.subscription ?? 'unconfigured'}
                      {business.onboardingProgress ? ` · Onboarding ${business.onboardingProgress.stepsDone}/${business.onboardingProgress.totalSteps} milestones` : ''}
                    </p>
                    <form className="finance-form" onSubmit={event => form(event, f => ({
                      action: f.get('action'), business: business.id, category: f.get('category'), reason: f.get('reason'),
                    }))}>
                      <div className="sv-form-grid">
                        <label className="phase-field">
                          <span>Business action</span>
                          <select name="action" className="ui-input">
                            <option value="approve-business">Approve onboarding</option>
                            <option value="pause-public">Pause public booking</option>
                            <option value="resume-public">Release the public booking hold</option>
                            <option value="suspend-business">Suspend drained business</option>
                            <option value="reactivate-business">Reactivate approved business</option>
                            <option value="open-support">Open a support record</option>
                          </select>
                        </label>
                        <label className="phase-field">
                          <span>Support category</span>
                          <select name="category" className="ui-input">
                            <option value="operations">Operations</option>
                            <option value="onboarding">Onboarding</option>
                            <option value="integration">Integration</option>
                          </select>
                        </label>
                      </div>
                      <Input id={'business-reason-' + business.id} name="reason" label="Business action reason" required minLength={3} />
                      <Button type="submit" variant="primary">Record business decision</Button>
                    </form>
                  </div>
                </details>
              ))}
            </div>
          </section>

          <section id="platform-plans" className="panel grid gap-4">
            <h2 className="phase-section-heading">Commercial plan administration</h2>
            <details>
              <summary>Create a local draft plan</summary>
              <form className="finance-form" onSubmit={event => form(event, f => ({
                action: 'draft-plan', plan: f.get('plan'), name: f.get('name'), description: f.get('description'), interval: f.get('interval'),
                price: Number(f.get('price')), trialDays: Number(f.get('trialDays')), reason: f.get('reason'),
                ...Object.fromEntries([...limits, ...features].map(key => [key, Number(f.get(key))])),
              }))}>
                <div className="sv-form-grid">
                  <Input id="catalog-plan-id" name="plan" label="Commercial plan identifier" required />
                  <Input id="catalog-plan-name" name="name" label="Draft display name" placeholder="Draft Local" required />
                  <Input id="catalog-plan-description" name="description" label="Plan description" required minLength={3} />
                  <label className="phase-field">
                    <span>Period</span>
                    <select className="ui-input" name="interval"><option value="monthly">Monthly</option><option value="annual">Annual</option></select>
                  </label>
                  <Input id="catalog-plan-price" type="number" name="price" label="Draft price (paise)" min={0} defaultValue={0} required />
                  <Input id="catalog-plan-trial" type="number" name="trialDays" label="Trial days" min={0} max={90} defaultValue={14} required />
                  {limits.map(key => <Input key={key} id={'catalog-limit-' + key} label={key + ' limit'} name={key} type="number" min={0} max={1000} defaultValue={5} required />)}
                  {features.map(key => <Input key={key} id={'catalog-feature-' + key} label={key + ' entitlement (0 or 1)'} name={key} type="number" min={0} max={1} defaultValue={1} required />)}
                </div>
                <Input id="catalog-plan-reason" name="reason" label="Plan definition reason" required minLength={3} />
                <Button type="submit" variant="primary">Save commercial draft</Button>
              </form>
            </details>
            {view.plans.map(plan => (
              <details key={plan.plan_id + ':' + plan.version}>
                <summary>{plan.name} · v{plan.version} · {plan.state}</summary>
                <div className="grid gap-3">
                  <p>{plan.interval} · draft price {plan.price_minor} paise</p>
                  {plan.state !== 'retired' && (
                    <form className="finance-form" onSubmit={event => form(event, f => ({
                      action: plan.state === 'draft' ? 'publish-plan' : 'retire-plan', plan: plan.plan_id, version: plan.version, reason: f.get('reason'),
                    }))}>
                      <Input id={'plan-state-' + plan.plan_id + plan.version} name="reason" label="Plan decision reason" required minLength={3} />
                      <Button type="submit" variant="primary">{plan.state === 'draft' ? 'Publish local plan version' : 'Retire plan version'}</Button>
                    </form>
                  )}
                </div>
              </details>
            ))}
          </section>

          <section id="platform-requests" className="panel grid gap-4">
            <h2 className="phase-section-heading">Business plan requests</h2>
            {!view.requests.length && <p className="muted">No plan requests.</p>}
            {view.requests.map(request => (
              <details key={request.id}>
                <summary>{request.plan_id} · {request.state} · {request.action_kind ?? 'new'} · {request.business_id}</summary>
                <div className="grid gap-3">
                  {request.note && <p className="muted">{request.note}</p>}
                  {request.state === 'requested' && (
                    <form className="finance-form" onSubmit={event => form(event, f => ({
                      action: f.get('action'), business: request.business_id, request: request.id, mode: f.get('mode'), reason: f.get('reason'),
                    }))}>
                      <div className="sv-form-grid">
                        <label className="phase-field">
                          <span>Request decision</span>
                          <select className="ui-input" name="action">
                            <option value="approve-request">Approve synthetic access</option>
                            <option value="reject-request">Reject request</option>
                          </select>
                        </label>
                        <label className="phase-field">
                          <span>Access type</span>
                          <select className="ui-input" name="mode">
                            <option value="trial">Trial</option>
                            <option value="complimentary">Complimentary</option>
                          </select>
                        </label>
                      </div>
                      <Input id={'plan-request-' + request.id} name="reason" label="Request decision reason" required minLength={3} />
                      <Button type="submit" variant="primary">Record plan request decision</Button>
                    </form>
                  )}
                </div>
              </details>
            ))}
          </section>

          <section id="platform-invoices" className="panel grid gap-4">
            <div className="sv-section-head" style={{ marginBottom: 0 }}>
              <div>
                <h2 className="phase-section-heading">Platform subscription invoices and payments (synthetic)</h2>
                <p className="muted text-sm">Platform-to-business billing obligations remain local synthetic records only. Statutory GST and live charging remain disabled.</p>
              </div>
              <Status tone="warning"><ShieldAlert size={14} aria-hidden="true" /> Synthetic billing</Status>
            </div>
            <div className="grid gap-1 text-sm">
              {view.businesses.map(business => {
                const invoiced = business.invoicedMinor ?? 0
                const settled = business.settledMinor ?? 0
                const outstanding = Math.max(0, invoiced - settled)
                const inGrace = business.subscription === 'grace' || (typeof business.periodEnd === 'number' && business.periodEnd > Date.now() && outstanding > 0)
                return (
                  <p key={'mon-' + business.id}>
                    <strong>{business.slug}</strong> · {business.subscription ?? 'unconfigured'} · invoiced {invoiced} paise · settled {settled} paise · outstanding {outstanding} paise
                    {(business.unappliedMinor ?? 0) > 0 ? ` · unapplied credit ${business.unappliedMinor} paise` : ''}{inGrace ? ' · grace/due period' : ''}
                  </p>
                )
              })}
            </div>
            <div className="finance-stack">
              <div>
                <Button type="button" aria-expanded={showDraft} onClick={() => setShowDraft(v => !v)}>
                  Create synthetic subscription invoice draft
                </Button>
              </div>
              {showDraft && (
                <form className="finance-form booking-notice" onSubmit={event => form(event, f => ({
                  action: 'create-subscription-invoice',
                  business: f.get('business'),
                  periodVersion: Number(f.get('periodVersion')),
                  discountMinor: Number(f.get('discountMinor')),
                  taxBps: Number(f.get('taxBps')),
                  reason: f.get('reason'),
                }))}>
                  <div className="sv-form-grid">
                    <label className="phase-field">
                      <span>Business</span>
                      <select name="business" className="ui-input">
                        {view.businesses.map(b => <option key={b.id} value={b.id}>{b.slug}</option>)}
                      </select>
                    </label>
                    <Input id="sub-inv-period" label="Subscription period version" name="periodVersion" type="number" min={1} defaultValue={1} required />
                    <Input id="sub-inv-discount" label="Discount (paise)" name="discountMinor" type="number" min={0} defaultValue={0} required />
                    <Input id="sub-inv-tax" label="Synthetic tax (bps)" name="taxBps" type="number" min={0} max={10000} defaultValue={0} required />
                  </div>
                  <Input id="sub-inv-reason" label="Draft invoice reason" name="reason" required minLength={3} />
                  <Button type="submit" variant="primary">Create draft invoice</Button>
                </form>
              )}
            </div>
            {view.subscriptionInvoices?.map(inv => (
              <details key={inv.id}>
                <summary>{inv.invoiceNumber} · {inv.slug} · {inv.status} · {inv.totalMinor} paise ({inv.currency})</summary>
                <div className="grid gap-3">
                  <p>{inv.planName} · period v{inv.periodVersion} · subtotal {inv.subtotalMinor} · discount {inv.discountMinor} · tax {inv.taxMinor}</p>
                  {inv.status === 'draft' && (
                    <>
                      <form className="finance-form" onSubmit={event => form(event, f => ({
                        action: 'issue-subscription-invoice', business: inv.businessId, invoiceId: inv.id, reason: f.get('reason'),
                      }))}>
                        <Input id={'issue-inv-' + inv.id} label="Issue reason" name="reason" required minLength={3} />
                        <Button type="submit" variant="primary">Issue synthetic invoice</Button>
                      </form>
                      <form className="finance-form" onSubmit={event => form(event, f => ({
                        action: 'correct-subscription-invoice', business: inv.businessId, invoiceId: inv.id,
                        discountMinor: Number(f.get('discountMinor')), taxBps: Number(f.get('taxBps')), reason: f.get('reason'),
                      }))}>
                        <div className="sv-form-grid">
                          <Input id={'corr-disc-' + inv.id} label="Revised discount (paise)" name="discountMinor" type="number" min={0} defaultValue={inv.discountMinor} required />
                          <Input id={'corr-tax-' + inv.id} label="Revised synthetic tax (bps)" name="taxBps" type="number" min={0} max={10000} defaultValue={inv.taxBps} required />
                        </div>
                        <Input id={'corr-reason-' + inv.id} label="Draft correction reason" name="reason" required minLength={3} />
                        <Button type="submit">Correct draft amounts</Button>
                      </form>
                    </>
                  )}
                  {(inv.status === 'draft' || inv.status === 'issued') && (
                    <form className="finance-form" onSubmit={event => form(event, f => ({
                      action: 'void-subscription-invoice', business: inv.businessId, invoiceId: inv.id, reason: f.get('reason'),
                    }))}>
                      <Input id={'void-inv-' + inv.id} label="Void reason" name="reason" required minLength={3} />
                      <Button type="submit" variant="danger">Void invoice</Button>
                    </form>
                  )}
                  {inv.status === 'issued' && (
                    <form className="finance-form" onSubmit={event => form(event, f => ({
                      action: 'record-subscription-payment', business: inv.businessId, invoiceId: inv.id, periodVersion: inv.periodVersion,
                      amountMinor: Number(f.get('amountMinor')), method: f.get('method'), reference: f.get('reference'), reason: f.get('reason'),
                    }))}>
                      <div className="sv-form-grid">
                        <Input id={'pay-amt-' + inv.id} label="Payment amount (paise)" name="amountMinor" type="number" min={1} defaultValue={Math.max(1, inv.totalMinor)} required />
                        <label className="phase-field">
                          <span>Method</span>
                          <select name="method" className="ui-input">
                            <option value="synthetic-upi">Synthetic UPI</option>
                            <option value="synthetic-bank">Synthetic Bank</option>
                            <option value="waived">Waived</option>
                            <option value="trial-credit">Trial credit</option>
                          </select>
                        </label>
                        <Input id={'pay-ref-' + inv.id} label="Settlement reference" name="reference" required minLength={3} />
                        <Input id={'pay-reason-' + inv.id} label="Settlement note" name="reason" required minLength={3} />
                      </div>
                      <Button type="submit" variant="primary">Record synthetic settlement</Button>
                    </form>
                  )}
                </div>
              </details>
            ))}
            {view.subscriptionPayments?.map(pay => (
              <details key={pay.id}>
                <summary>Payment {pay.reference} · {pay.slug} · {pay.amountMinor} paise · {pay.status}</summary>
                {pay.status === 'recorded' && (
                  <form className="finance-form" onSubmit={event => form(event, f => ({
                    action: 'reverse-subscription-payment', business: pay.businessId, paymentId: pay.id, reason: f.get('reason'),
                  }))}>
                    <Input id={'rev-pay-' + pay.id} label="Reversal reason" name="reason" required minLength={3} />
                    <Button type="submit" variant="danger">Reverse synthetic settlement</Button>
                  </form>
                )}
              </details>
            ))}
          </section>

          {view.messagingUsage && (
            <section id="platform-messaging" className="panel grid gap-2">
              <h2 className="phase-section-heading">Messaging usage monitoring</h2>
              <p className="text-sm">
                Local events: {view.messagingUsage.localEventsTotal} · pending {view.messagingUsage.pending} · recorded in-app {view.messagingUsage.recorded} · suppressed {view.messagingUsage.suppressed} · stale {view.messagingUsage.stale} · failed {view.messagingUsage.failed} · retries {view.messagingUsage.retriedAttempts} · fanout pending {view.messagingUsage.fanoutPending}
              </p>
              <p className="muted text-sm">External email, SMS, and push/WhatsApp transports remain {view.messagingUsage.externalDeliveryEnabled ? 'enabled' : 'disabled'}.</p>
            </section>
          )}

          {view.integrations && (
            <section id="platform-integrations" className="panel grid gap-3">
              <h2 className="phase-section-heading">Tenant integration configuration oversight</h2>
              {view.integrations.map(row => (
                <article key={row.businessId} className="finance-stack">
                  <h3>
                    <Button type="button" size="compact" aria-expanded={openIntegration === row.businessId} onClick={() => setOpenIntegration(cur => cur === row.businessId ? null : row.businessId)}>
                      {row.slug} · {row.integrationsEnabled ? 'enabled' : 'disabled'} · webhook {row.webhookMode} · {row.activeCredentials} active keys
                    </Button>
                  </h3>
                  {openIntegration === row.businessId && (
                    <div className="booking-notice grid gap-3">
                      <p className="text-sm">Capabilities: {row.allowedCapabilities.join(', ')} · Revoked keys: {row.revokedCredentials} · Events pending {row.pendingEvents}, delivered {row.deliveredEvents}, failed {row.failedEvents}</p>
                      <form className="finance-form" onSubmit={event => form(event, f => ({
                        action: 'set-tenant-integration',
                        business: row.businessId,
                        enabled: f.has('enabled'),
                        capabilities: String(f.get('capabilities') ?? '').split(',').map(s => s.trim()).filter(Boolean),
                        revokeAll: f.has('revokeAll'),
                        reason: f.get('reason'),
                      }))}>
                        <label className="check"><input type="checkbox" name="enabled" defaultChecked={row.integrationsEnabled} /> Integrations allowed for tenant</label>
                        <Input id={'int-caps-' + row.businessId} label="Capability scopes (comma-separated)" name="capabilities" defaultValue={row.allowedCapabilities.join(', ')} required />
                        <label className="check"><input type="checkbox" name="revokeAll" /> Revoke all active integration credentials</label>
                        <Input id={'int-reason-' + row.businessId} label="Integration policy reason" name="reason" required minLength={3} />
                        <Button type="submit" variant="primary">Save integration policy</Button>
                      </form>
                    </div>
                  )}
                </article>
              ))}
            </section>
          )}

          <section id="platform-announcements" className="panel grid gap-4">
            <h2 className="phase-section-heading">Announcements and support</h2>
            <form className="finance-form" onSubmit={event => form(event, f => ({ action: 'announce', message: f.get('message'), reason: f.get('reason') }))}>
              <div className="sv-form-grid">
                <Input id="platform-message" name="message" label="Platform announcement" maxLength={400} required />
                <Input id="platform-message-reason" name="reason" label="Announcement reason" minLength={3} required />
              </div>
              <Button type="submit" variant="primary">Save announcement</Button>
            </form>
            {view.notices.length > 0 && (
              <ul className="phase-rows">
                {view.notices.map(item => (
                  <li key={item.id}>
                    <span>{item.message}</span>
                    <div className="booking-actions">
                      <Button type="button" size="compact" disabled={busy} onClick={() => void perform({ action: 'expire-announcement', announcementId: item.id, reason: 'Expire announcement' })}>
                        Archive notice
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {view.support.length > 0 && (
              <ul className="phase-rows">
                {view.support.map(item => (
                  <li key={item.id}>
                    <div>
                      <strong>{item.category}</strong> · <Status tone={item.status === 'open' ? 'warning' : 'neutral'}>{item.status}</Status>
                      <p className="muted text-xs mt-1">{item.business_id}{item.resolutionNote ? ` · ${item.resolutionNote}` : ''}</p>
                    </div>
                    {item.status === 'open' && (
                      <form className="finance-form" onSubmit={event => form(event, f => ({ action: 'close-support', business: item.business_id, ticket: item.id, reason: f.get('reason') }))}>
                        <Input id={'close-sup-' + item.id} name="reason" label="Support resolution note" required minLength={3} />
                        <Button type="submit" size="compact">Close support ticket</Button>
                      </form>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section id="platform-audit" className="panel grid gap-3">
            <h2 className="phase-section-heading">Platform audit</h2>
            {view.audit.length === 0 ? (
              <p className="muted text-sm">No platform audit entries recorded yet.</p>
            ) : (
              <ul className="phase-rows">
                {view.audit.map(item => (
                  <li key={item.id}>
                    <div>
                      <strong>{item.action}</strong>
                      <p className="muted text-sm">{item.reason}</p>
                    </div>
                    <time className="muted text-xs" dateTime={new Date(item.at).toISOString()}>{new Date(item.at).toLocaleString()}</time>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </fieldset>
        </>
      )}
    </div>
  )
}

import {
  BarChart3,
  Bell,
  Building2,
  CalendarDays,
  Check,
  ChevronRight,
  Clock3,
  KeyRound,
  Layers,
  LogOut,
  Menu,
  Plus,
  Radio,
  Settings,
  Shield,
  UserPlus,
  Users,
  Wallet,
  X,
} from 'lucide-react'
import { lazy, Suspense, useEffect, useState, type FormEvent } from 'react'
import { Appointments, BookingForm, GuestAppointment, WaitlistPass } from './appointment'
import { BookingWidget } from './booking-widget'
import { CommunicationsDesk } from './communications'
import { AppearanceButton, Button, Input, Message, ProductMark, SkeletonRows } from './components'
import { CustomerScreen, OperationsReport } from './customer-ops'
import { ReceptionInbox } from './reception-handoffs'
import { useAppearance } from './design/theme'
import { EvaluationGateScreen } from './evaluation-gate'
import { FinanceDesk } from './finance-desk'
import './finance.css'
import { GuestExchange } from './guest-exchange'
import { call, describeError, signInWithPasskey, write } from './identity-client'
import { Operations } from './operations'
import { QueueDashboard, QueuePass, WaitingDisplay, WalkIn } from './queue-ui'

const PlatformDashboard = lazy(() => import('./platform-dashboard').then(m => ({ default: m.PlatformDashboard })))
import { TodayWorkspace } from './today-workspace'
import { TurnstileAdmissionHost } from './turnstile-admission'
import { getRuntimeCapabilities, type RuntimeCapabilities } from './turnstile-client'
import { AccountScreen, AuthScreen } from './workspace-access'
import { Members } from './workspace-members'
import {
  isAuthenticationFailure,
  ProfileCard,
  ProfileEditor,
  ProfileFields,
  profileValues,
  type ProfileSettings,
  type PublicProfile,
} from './workspace-profile'

interface Workspace { businessId: string; slug: string; name: string; role: string | null }
interface WorkspaceDetail {
  slug: string; role: string | null; published: boolean; preview: PublicProfile
  settings?: ProfileSettings; branches: { id: string; name: string }[]
  delegated?: string[]
}

export type WorkspaceTab =
  | 'today'
  | 'queue'
  | 'appointments'
  | 'customers'
  | 'members'
  | 'operations'
  | 'reports'
  | 'finance'
  | 'settings'
  | 'communications'
  | 'account'
  | 'create'
  | 'accept'

function useCapabilities() {
  const [caps, setCaps] = useState<RuntimeCapabilities>()
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let current = true
    void getRuntimeCapabilities(tick > 0)
      .then(value => { if (current) setCaps(value) })
      .catch(() => { if (current) setCaps({ identity: false }) })
    return () => { current = false }
  }, [tick])
  return { caps, refreshCaps: () => setTick(n => n + 1) }
}

export function LocalWorkspaceLink() {
  const { caps } = useCapabilities()
  if (!caps?.identity) return null
  if (caps.mode === 'evaluation' && !caps.invited) return <a href="/eval-access">Evaluation access</a>
  return <a href="/workspace">Workspace</a>
}

function BusinessOnboardingForm({
  busy,
  onSubmit,
}: {
  busy: boolean
  onSubmit: (event: FormEvent<HTMLFormElement>) => void
}) {
  const [step, setStep] = useState<1 | 2>(1)
  return (
    <section className="sv-panel" aria-labelledby="create-business-heading">
      <div className="sv-section-head">
        <div>
          <h1 id="create-business-heading" className="phase-title">Create a business</h1>
          <p className="muted mt-1">New workspaces start unpublished so you can configure branches, services, and hours before going live.</p>
        </div>
        <div className="sv-segments" role="group" aria-label="Onboarding step">
          <Button size="compact" aria-pressed={step === 1} onClick={() => setStep(1)}>1. Identity &amp; contact</Button>
          <Button size="compact" aria-pressed={step === 2} onClick={() => setStep(2)}>2. Appearance &amp; launch</Button>
        </div>
      </div>
      <form className="phase-form mt-4" onSubmit={onSubmit}>
        <div style={{ display: step === 1 ? 'block' : 'none' }}>
          <ProfileFields create section="identity" />
          <div className="sv-actions mt-4">
            <Button variant="primary" type="submit" disabled={busy}>
              {busy ? 'Creating business…' : 'Create business'}
            </Button>
            <Button variant="secondary" onClick={() => setStep(2)}>
              Continue to appearance <ChevronRight size={16} aria-hidden="true" />
            </Button>
          </div>
        </div>
        <div style={{ display: step === 2 ? 'block' : 'none' }}>
          <ProfileFields create section="presentation" />
          <Message tone="info" title="Next steps after creation" className="mt-4">
            Once created, add branches, services, staff, and opening hours under Services, then publish your public profile when ready.
          </Message>
          <div className="sv-actions mt-4">
            <Button variant="secondary" onClick={() => setStep(1)}>Back</Button>
            <Button variant="primary" type="submit" disabled={busy}>
              {busy ? 'Creating business…' : 'Create business'}
            </Button>
          </div>
        </div>
      </form>
    </section>
  )
}

function WorkspaceScreen({
  appearance,
  toggleAppearance,
  isEvaluation,
}: {
  appearance: 'light' | 'dark'
  toggleAppearance: () => void
  isEvaluation: boolean
}) {
  const [identity, setIdentity] = useState<{ loginName: string }>()
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [active, setActive] = useState('')
  const [detail, setDetail] = useState<WorkspaceDetail>()
  const [branch, setBranch] = useState('')
  const [tab, setTab] = useState<WorkspaceTab>(()=>location.pathname==='/account'?'account':'today')
  const [settingsSection, setSettingsSection] = useState<'profile' | 'notifications' | 'account'>('profile')
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [status, setStatus] = useState('')
  const [statusTone, setStatusTone] = useState<'neutral' | 'success' | 'danger'>('neutral')
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const [key, setKey] = useState(() => crypto.randomUUID())
  const [finance, setFinance] = useState<{ scope: string; capabilities: string[] }>()

  const financeScope = active + '/' + branch
  const capabilities = finance?.scope === financeScope ? finance.capabilities : []

  useEffect(() => {
    if (!active || !branch) return
    const controller = new AbortController()
    void call<string[]>('/workspaces/' + active + '/finance/branch/' + branch + '/capabilities', { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setFinance({ scope: active + '/' + branch, capabilities: result }) })
      .catch(() => { if (!controller.signal.aborted) setFinance(undefined) })
    return () => controller.abort()
  }, [active, branch, revision])

  function signOut() {
    void getRuntimeCapabilities(true).then(caps => {
      location.assign(caps.mode === 'evaluation' && !caps.invited ? '/eval-access' : '/auth')
    }).catch(() => location.assign('/auth'))
  }

  const refresh = () => setRevision(value => value + 1)

  useEffect(() => {
    let current = true
    void Promise.all([call<{ loginName: string }>('/session'), call<Workspace[]>('/workspaces')])
      .then(([account, results]) => {
        if (!current) return
        setIdentity(account)
        setWorkspaces(results)
        setActive(currentId => results.some(result => result.businessId === currentId) ? currentId : results[0]?.businessId ?? '')
      }).catch(error => {
        if (!current) return
        if (isAuthenticationFailure(error)) signOut()
        else { setStatusTone('danger'); setStatus(describeError(error)) }
      })
    return () => { current = false }
  }, [revision])

  useEffect(() => {
    let current = true
    if (active) {
      void call<WorkspaceDetail>('/workspaces/' + active).then(result => {
        if (!current) return
        setDetail(result)
        setBranch(previous => result.branches.some(option => option.id === previous) ? previous : result.branches[0]?.id ?? '')
      }).catch(error => {
        if (!current) return
        setDetail(undefined); setStatusTone('danger'); setStatus(describeError(error))
      })
    }
    return () => { current = false }
  }, [active, revision])

  useEffect(() => {
    const names: Record<WorkspaceTab, string> = {
      today: 'Today',
      queue: 'Live queue',
      appointments: 'Calendar',
      customers: 'Customers',
      members: 'Team',
      operations: 'Services & Operations',
      reports: 'Insights',
      finance: 'Finance',
      settings: 'Settings',
      communications: 'Notifications',
      account: 'Account security',
      create: 'New business',
      accept: 'Accept invitation',
    }
    document.title = `${names[tab]} · Samayvo Flow`
  }, [tab])

  async function perform(task: () => Promise<void>) {
    setBusy(true); setStatus(''); setStatusTone('neutral')
    try { await task() } catch (error) { setStatusTone('danger'); setStatus(describeError(error)) }
    finally { setBusy(false) }
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = profileValues(event.currentTarget)
    void perform(async () => {
      const created = await write<{ businessId: string }>('/workspaces', data, 'POST', { 'Idempotency-Key': key })
      setKey(crypto.randomUUID())
      setActive(created.businessId)
      setDetail(undefined)
      setTab('today')
      setStatusTone('success')
      setStatus('Business workspace created.')
      refresh()
    })
  }

  function accept(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    void perform(async () => {
      const result = await write<{ businessId: string }>('/invitations/accept', {
        code: data.get('code'), confirmed: data.has('confirmed'),
      })
      form.reset()
      setActive(result.businessId)
      setDetail(undefined)
      setTab('today')
      setStatusTone('success')
      setStatus('Invitation accepted.')
      refresh()
    })
  }

  if (!identity) {
    return (
      <div className="sv-consumer-main">
        <p role="status" className="phase-feedback">{status || 'Loading workspace…'}</p>
      </div>
    )
  }

  const manager = detail?.role === 'owner' || detail?.role === 'administrator'
  const receptionist = detail?.delegated?.some(role => role === 'receptionist' || role === 'branch-administrator') ?? false
  const branchAdmin = detail?.delegated?.includes('branch-administrator') ?? false
  const queueAccess = manager || receptionist || (detail?.delegated?.includes('staff') ?? false)
  const isEmployeeOnly = !manager && !receptionist && (detail?.delegated?.includes('staff') ?? false)

  const currentWorkspace = workspaces.find(w => w.businessId === active)
  const currentBranchObj = detail?.branches.find(b => b.id === branch)
  const initials = (currentWorkspace?.name ?? 'S').slice(0, 1).toUpperCase()

  const selectTab = (next: WorkspaceTab) => {
    setTab(next)
    setMobileMenuOpen(false)
    setStatus('')
  }

  return (
    <div className="sv-shell">
      <aside className="sv-sidebar" aria-label="Workspace" data-expanded={mobileMenuOpen}>
        <div className="sv-sidebar-head">
          <a href="/" aria-label="Samayvo Flow home">
            <ProductMark />
          </a>
          <div className="flex items-center gap-1">
            <AppearanceButton appearance={appearance} onToggle={toggleAppearance} />
            <Button
              variant="quiet"
              className="icon-button sv-mobile-menu-btn"
              aria-label="Toggle navigation"
              aria-expanded={mobileMenuOpen}
              onClick={() => setMobileMenuOpen(open => !open)}
            >
              {mobileMenuOpen ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}
            </Button>
          </div>
        </div>

        <div className="sv-sidebar-collapsible">
          {workspaces.length > 0 && (
            <div className="sv-branch-box">
              <div className="sv-branch-box-row">
                <span className="sv-branch-avatar" aria-hidden="true">{initials}</span>
                <div className="min-w-0">
                  <strong>{currentWorkspace?.name ?? 'Business workspace'}</strong>
                  <small>{currentBranchObj?.name ?? (detail?.role ?? 'Member')}</small>
                </div>
              </div>
              {workspaces.length > 1 && (
                <label className="sv-field">
                  <span className="visually-hidden">Active business</span>
                  <select
                    aria-label="Active business"
                    className="sv-branch-select"
                    value={active}
                    onChange={event => {
                      setActive(event.target.value)
                      setDetail(undefined)
                      setStatus('')
                      setTab(prev => (prev === 'create' || prev === 'accept' ? 'today' : prev))
                    }}
                  >
                    {workspaces.map(workspace => (
                      <option key={workspace.businessId} value={workspace.businessId}>{workspace.name}</option>
                    ))}
                  </select>
                </label>
              )}
              {detail && detail.branches.length > 1 && (
                <label className="sv-field">
                  <span className="visually-hidden">Active branch</span>
                  <select
                    aria-label="Active branch"
                    className="sv-branch-select"
                    value={branch}
                    onChange={event => setBranch(event.target.value)}
                  >
                    {detail.branches.map(option => (
                      <option key={option.id} value={option.id}>{option.name}</option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          )}

          <nav className="sv-nav" aria-label="Workspace navigation">
            {active && queueAccess && (
              <button type="button" aria-pressed={tab === 'today'} onClick={() => selectTab('today')}>
                <Clock3 size={17} aria-hidden="true" /> Today
              </button>
            )}
            {active && queueAccess && (
              <button type="button" aria-pressed={tab === 'queue'} onClick={() => selectTab('queue')}>
                <Radio size={17} aria-hidden="true" /> Live queue
              </button>
            )}
            {active && (manager || receptionist) && (
              <button type="button" aria-pressed={tab === 'appointments'} onClick={() => selectTab('appointments')}>
                <CalendarDays size={17} aria-hidden="true" /> Calendar
              </button>
            )}
            {active && manager && (
              <button type="button" aria-pressed={tab === 'customers'} onClick={() => selectTab('customers')}>
                <Users size={17} aria-hidden="true" /> Customers
              </button>
            )}
            {active && manager && (
              <button type="button" aria-pressed={tab === 'members'} onClick={() => selectTab('members')}>
                <Shield size={17} aria-hidden="true" /> Team
              </button>
            )}
            {active && manager && (
              <button type="button" aria-pressed={tab === 'operations'} onClick={() => selectTab('operations')}>
                <Layers size={17} aria-hidden="true" /> Services
              </button>
            )}
            {active && manager && (
              <button type="button" aria-pressed={tab === 'reports'} onClick={() => selectTab('reports')}>
                <BarChart3 size={17} aria-hidden="true" /> Insights
              </button>
            )}
            {active && capabilities.length > 0 && (
              <button type="button" aria-pressed={tab === 'finance'} onClick={() => selectTab('finance')}>
                <Wallet size={17} aria-hidden="true" /> Finance
              </button>
            )}
            {active && (
              <button type="button" aria-pressed={tab === 'settings'} onClick={() => selectTab('settings')}>
                <Settings size={17} aria-hidden="true" /> Settings
              </button>
            )}

            <div className="sv-nav-group">
              <span className="sv-nav-caption">Account &amp; Workspaces</span>
              {manager && active && (
                <button type="button" aria-pressed={tab === 'communications'} onClick={() => selectTab('communications')}>
                  <Bell size={17} aria-hidden="true" /> Notifications
                </button>
              )}
              <button type="button" aria-pressed={tab === 'account'} onClick={() => selectTab('account')}>
                <KeyRound size={17} aria-hidden="true" /> Account security
              </button>
              <button type="button" aria-pressed={tab === 'create'} onClick={() => selectTab('create')}>
                <Plus size={17} aria-hidden="true" /> New business
              </button>
              <button type="button" aria-pressed={tab === 'accept'} onClick={() => selectTab('accept')}>
                <UserPlus size={17} aria-hidden="true" /> Accept invitation
              </button>
              {isEvaluation && (
                <a href="/eval-access">
                  <Shield size={17} aria-hidden="true" /> Evaluation access
                </a>
              )}
            </div>
          </nav>

          <div className="sv-sidebar-foot">
            <div className="sv-account-chip">
              <span className="avatar" style={{ width: '2rem', height: '2rem', fontSize: '.75rem' }} aria-hidden="true">
                {identity.loginName.slice(0, 2).toUpperCase()}
              </span>
              <div className="min-w-0">
                <strong className="block truncate">{identity.loginName}</strong>
                <small className="muted">{detail?.role ?? (isEmployeeOnly ? 'Staff' : 'Account')}</small>
              </div>
            </div>
            <div className="sv-actions">
              <Button
                variant="quiet"
                size="compact"
                disabled={busy}
                onClick={() => void perform(async () => {
                  await signInWithPasskey()
                  setStatusTone('success')
                  setStatus('Passkey verified. Continue with your current task.')
                })}
              >
                Verify passkey
              </Button>
              <Button
                variant="quiet"
                size="compact"
                className="sign-out"
                onClick={() => void perform(async () => { await write('/account/logout'); signOut() })}
              >
                <LogOut size={15} aria-hidden="true" /> Sign out
              </Button>
            </div>
          </div>
        </div>
      </aside>

      <main id="main-content" tabIndex={-1} className="sv-main-column">
        {status && (
          <div className="px-6 pt-4">
            <Message tone={statusTone}>{status}</Message>
          </div>
        )}

        {tab === 'account' && (
          <div className="sv-content">
            <div className="sv-page-head" style={{ paddingInline: 0 }}>
              <div><h1>Account security</h1><p>Signed in as {identity.loginName}.</p></div>
            </div>
            <AccountScreen onSignOut={signOut} />
          </div>
        )}

        {tab === 'create' && (
          <div className="sv-content">
            <div className="sv-page-head" style={{ paddingInline: 0 }}>
              <div><h1>New business</h1><p>Set up a new local business workspace.</p></div>
            </div>
            <BusinessOnboardingForm busy={busy} onSubmit={create} />
          </div>
        )}

        {tab === 'accept' && (
          <div className="sv-content">
            <div className="sv-page-head" style={{ paddingInline: 0 }}>
              <div><h1>Accept invitation</h1><p>Join an existing business workspace using a one-time invitation code.</p></div>
            </div>
            <section className="sv-panel">
              <form className="phase-form" onSubmit={accept}>
                <Input id="invite-code" label="Invitation code" name="code" type="password" autoComplete="off" required maxLength={43} />
                <label className="check">
                  <input type="checkbox" name="confirmed" required /> I want to join the business named by my inviter
                </label>
                <Button variant="primary" type="submit" disabled={busy}>Accept invitation</Button>
              </form>
            </section>
          </div>
        )}

        {tab === 'today' && active && detail && queueAccess && (
          <TodayWorkspace
            key={active + ':' + branch}
            businessId={active}
            branchId={branch}
            canManageAppointments={manager || receptionist}
            onNavigate={dest => selectTab(dest)}
          />
        )}

        {tab === 'today' && active && detail && !queueAccess && (
          <div className="sv-content grid gap-4">
            <div className="sv-page-head" style={{ paddingInline: 0 }}>
              <div><h1>{detail.preview.name}</h1><p>Signed in as {identity.loginName}.</p></div>
            </div>
            <Message tone="info" title="Branch-scoped member">
              Your current role grants access to Settings and Account security. Contact your business owner or administrator for operational queue permissions.
            </Message>
            {detail.branches.length > 0 && (
              <section className="sv-panel">
                <label htmlFor="branch-picker" className="phase-field">Authorised branch
                  <select id="branch-picker" className="ui-input workspace-picker" value={branch} onChange={event => setBranch(event.target.value)}>
                    {detail.branches.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
                  </select>
                </label>
              </section>
            )}
            <ProfileCard profile={detail.preview} mediaBase={'/api/v2/workspaces/' + encodeURIComponent(active) + '/media'} preview />
          </div>
        )}

        {tab === 'members' && detail && manager && (
          <div className="sv-content">
            <div className="sv-page-head" style={{ paddingInline: 0 }}>
              <div><h1>Team</h1><p>Manage members, branch permissions, invitations, and membership audit history.</p></div>
            </div>
            <Members key={active} id={active} owner={detail.role === 'owner'} loginName={identity.loginName} branches={detail.branches} refreshWorkspace={refresh} />
          </div>
        )}

        {tab === 'operations' && active && manager && (
          <div className="sv-content">
            <div className="sv-page-head" style={{ paddingInline: 0 }}>
              <div><h1>Services &amp; Operations</h1><p>Configure branches, departments, staff profiles, services, and operating schedules.</p></div>
            </div>
            <Operations key={active} id={active} />
          </div>
        )}

        {tab === 'appointments' && active && (manager || receptionist) && (
          <div className="sv-content">
            <div className="sv-page-head" style={{ paddingInline: 0 }}>
              <div><h1>Calendar</h1><p>Manage scheduled appointments, rescheduling, recurring series, and branch booking policy.</p></div>
            </div>
            <Appointments key={active} id={active} canCreate policyBranches={manager ? detail?.branches : undefined} />
            <ReceptionInbox key={'reception-'+active} business={active} branches={detail?.branches??[]} />
          </div>
        )}

        {tab === 'queue' && active && queueAccess && (
          <div className="sv-content">
            <div className="sv-page-head" style={{ paddingInline: 0 }}>
              <div>
                <h1>{isEmployeeOnly ? 'Staff station' : 'Live queue'}</h1>
                <p>{isEmployeeOnly ? 'Serve your assigned visitors and update queue state.' : 'Authoritative hybrid queue dispatch, overrides, lane policy, and waiting displays.'}</p>
              </div>
            </div>
            <QueueDashboard
              key={active}
              id={active}
              access={manager ? 'manager' : branchAdmin ? 'branch-administrator' : receptionist ? 'receptionist' : 'employee'}
              slug={manager && detail?.published ? detail.slug : undefined}
              businessName={detail?.preview.name}
            />
          </div>
        )}

        {tab === 'communications' && active && manager && (
          <div className="sv-content">
            <div className="sv-page-head" style={{ paddingInline: 0 }}>
              <div><h1>Notifications</h1><p>In-app visit notifications, thresholds, and local template previews.</p></div>
            </div>
            <CommunicationsDesk key={active} business={active} />
          </div>
        )}

        {tab === 'customers' && active && manager && (
          <div className="sv-content">
            <div className="sv-page-head" style={{ paddingInline: 0 }}>
              <div><h1>Customers</h1><p>Search customer profiles, inspect visit history, link visits, and manage merges.</p></div>
            </div>
            <CustomerScreen key={active} business={active} branches={detail?.branches} />
          </div>
        )}

        {tab === 'reports' && active && manager && (
          <div className="sv-content">
            <div className="sv-page-head" style={{ paddingInline: 0 }}>
              <div><h1>Insights</h1><p>Observed visit volume, wait metrics, staff utilisation, and CSV/XLSX/PDF exports.</p></div>
            </div>
            <OperationsReport key={active} business={active} />
          </div>
        )}

        {tab === 'finance' && detail && (
          <div className="sv-content">
            <div className="sv-page-head" style={{ paddingInline: 0 }}>
              <div><h1>Finance</h1><p>Synthetic payment obligations, reconciliation, invoices, commercial plans, and financial reports.</p></div>
            </div>
            {detail.branches.length > 1 && (
              <div className="sv-panel mb-4">
                <label className="phase-field">Finance branch
                  <select className="ui-input" value={branch} onChange={event => setBranch(event.target.value)}>
                    {detail.branches.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
                  </select>
                </label>
              </div>
            )}
            {capabilities.length > 0 ? (
              <FinanceDesk key={financeScope} business={active} branch={branch} capabilities={capabilities} />
            ) : (
              <Message tone="neutral" title="Finance unavailable">Finance is unavailable for this branch with your current permissions.</Message>
            )}
          </div>
        )}

        {tab === 'settings' && active && detail && (
          <div className="sv-content">
            <div className="sv-page-head" style={{ paddingInline: 0 }}>
              <div>
                <h1>Settings</h1>
                <p>{currentWorkspace?.name} · {detail.published ? 'Published profile' : 'Unpublished draft'}</p>
              </div>
              <div className="sv-segments" role="group" aria-label="Settings section">
                <Button size="compact" aria-pressed={settingsSection === 'profile'} onClick={() => setSettingsSection('profile')}>
                  Profile &amp; branding
                </Button>
                {manager && (
                  <Button size="compact" aria-pressed={settingsSection === 'notifications'} onClick={() => setSettingsSection('notifications')}>
                    Notifications
                  </Button>
                )}
                <Button size="compact" aria-pressed={settingsSection === 'account'} onClick={() => setSettingsSection('account')}>
                  Account security
                </Button>
              </div>
            </div>

            {settingsSection === 'profile' && (
              <>
                {detail.branches.length > 0 && (
                  <section className="sv-panel mb-4">
                    <label htmlFor="branch-picker" className="phase-field">Authorised branch
                      <select id="branch-picker" className="ui-input workspace-picker" value={branch} onChange={event => setBranch(event.target.value)}>
                        {detail.branches.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
                      </select>
                    </label>
                  </section>
                )}
                {manager && detail.published && <div className="mb-4"><BookingWidget key={detail.slug} slug={detail.slug} /></div>}
                {detail.settings ? (
                  <ProfileEditor key={active} id={active} settings={detail.settings} published={detail.published} preview={detail.preview} refresh={refresh} />
                ) : (
                  <section className="sv-panel">
                    <h2 className="phase-section-heading">{detail.preview.name}</h2>
                    <p className="muted mt-2">Your role does not grant business profile editing.</p>
                  </section>
                )}
              </>
            )}

            {settingsSection === 'notifications' && manager && <CommunicationsDesk key={active} business={active} />}
            {settingsSection === 'account' && <AccountScreen onSignOut={signOut} />}
          </div>
        )}

        {!active && !['account', 'create', 'accept'].includes(tab) && (
          <div className="sv-content">
            <div className="sv-page-head" style={{ paddingInline: 0 }}>
              <div><h1>Business workspace</h1><p>Signed in as {identity.loginName}.</p></div>
            </div>
            <section className="sv-panel">
              <h2 className="phase-section-heading">No businesses yet</h2>
              <p className="muted mt-2">Create a business or accept an invitation to get started.</p>
              <div className="sv-actions mt-4">
                <Button variant="primary" onClick={() => selectTab('create')}>
                  <Plus size={16} aria-hidden="true" /> Create a business
                </Button>
                <Button variant="secondary" onClick={() => selectTab('accept')}>
                  <Check size={16} aria-hidden="true" /> Accept invitation
                </Button>
              </div>
            </section>
          </div>
        )}

        {active && !detail && !status && (
          <div className="sv-content">
            <div className="sv-panel mt-6"><p role="status">Loading business…</p></div>
          </div>
        )}
      </main>
    </div>
  )
}

export function PhaseTwo({ brand }: { brand: string }) {
  const path = location.pathname
  const { appearance, toggleAppearance } = useAppearance()
  const exchange = /^\/guest-access\/(appointment|queue)\/([a-z0-9-]{1,64})\/?$/.exec(path)
  const branchPage = /^\/(book|embed)\/([a-z0-9-]+)(?:\/b\/([a-z0-9-]+))?\/?$/.exec(path)
  const embedded = branchPage?.[1] === 'embed'
  const slug = path.startsWith('/profile/') ? path.slice('/profile/'.length).replace(/\/$/, '') : branchPage?.[2]
  const guestId = /^\/appointment\/([a-z0-9-]+)\/?$/.exec(path)?.[1]
  const queueId = /^\/queue-pass\/([a-z0-9-]+)\/?$/.exec(path)?.[1]
  const waiting = /^\/waiting\/([a-z0-9-]+)\/([a-z0-9-]+)\/?$/.exec(path)
  const waitlistId = /^\/waitlist-pass\/([a-z0-9-]+)\/?$/.exec(path)?.[1]
  const query = new URLSearchParams(location.search)
  const mode = embedded ? 'booking' : query.get('mode')
  const bookingTarget = { branch: branchPage?.[3] ?? query.get('branch') ?? undefined, service: query.get('service') ?? undefined,
    rebooking:query.get('rebook')==='1' || query.get('rebook')==='verified',verifiedRebooking:query.get('rebook')==='verified' }
  const { caps, refreshCaps } = useCapabilities()
  const available = caps?.identity
  const isEvaluation = caps?.mode === 'evaluation'
  const evalGateOpen = !isEvaluation || Boolean(caps?.invited)
  const evalAccessRoute = path === '/eval-access' || path.startsWith('/eval-access/')
  const [profile, setProfile] = useState<PublicProfile>()
  const [error, setError] = useState('')

  useEffect(() => {
    if (!slug || available !== true || !evalGateOpen) return
    let current = true
    void call<PublicProfile>('/public/' + encodeURIComponent(slug))
      .then(result => { if (current) { setProfile(result); document.title = `${result.name} · ${brand}` } })
      .catch(() => { if (current) setError('This business profile is unavailable.') })
    return () => { current = false }
  }, [slug, available, evalGateOpen, brand])

  const isAuthOrGate = path.startsWith('/auth') || evalAccessRoute || (isEvaluation && !evalGateOpen)
  const isPlatform = path === '/platform'
  const isWorkspace = !exchange && !queueId && !guestId && !waitlistId && !waiting && !slug && !isAuthOrGate && !isPlatform
  const isWaitingDisplay = Boolean(waiting)

  // Authenticated workspace handles its own full-height sidebar shell
  if (available && (!isEvaluation || (!evalAccessRoute && evalGateOpen)) && isWorkspace) {
    return (
      <>
        <a className="skip" href="#main-content">Skip to content</a>
        <WorkspaceScreen appearance={appearance} toggleAppearance={toggleAppearance} isEvaluation={isEvaluation} />
        <TurnstileAdmissionHost />
      </>
    )
  }

  // Dedicated high-contrast dark waiting-room display
  if (available && (!isEvaluation || evalGateOpen) && isWaitingDisplay && waiting) {
    return (
      <div className="sv-waiting-kiosk">
        <a className="skip" href="#main-content">Skip to content</a>
        <main id="main-content" tabIndex={-1}>
          <WaitingDisplay slug={waiting[1]!} laneId={waiting[2]!} />
        </main>
        <TurnstileAdmissionHost />
      </div>
    )
  }

  return (
    <div className="sv-consumer-shell">
      <a className="skip" href="#main-content">Skip to content</a>
      {!embedded && (
        <header className="sv-consumer-header">
          <a href="/" className="sv-site-brand" aria-label={brand}>
            <ProductMark />
          </a>
          <div className="sv-actions">
            {isPlatform && <span className="sv-platform-badge"><Building2 size={13} aria-hidden="true" /> Platform admin</span>}
            {isEvaluation && (
              <a className="sv-button sv-button--quiet sv-button--compact" href="/eval-access">
                Evaluation access
              </a>
            )}
            <AppearanceButton appearance={appearance} onToggle={toggleAppearance} />
            {isPlatform && (
              <a className="sv-button sv-button--secondary sv-button--compact" href="/workspace">
                Workspace
              </a>
            )}
          </div>
        </header>
      )}

      <main id="main-content" tabIndex={-1} className={`sv-consumer-main${isPlatform ? ' sv-consumer-main--wide' : ''}`}>
        {available === undefined && <p role="status" className="phase-feedback">Loading…</p>}
        {available === false && (
          <section className="sv-panel auth-panel">
            <h1 className="phase-title">Workspace unavailable</h1>
            <p className="muted mt-3">Identity and business profiles are available only at the configured local address.</p>
            <div className="mt-4"><a className="sv-button sv-button--secondary" href="/">Return to Samayvo</a></div>
          </section>
        )}
        {available && evalAccessRoute && !isEvaluation && (
          <section className="sv-panel auth-panel" aria-labelledby="eval-inactive-heading">
            <h1 id="eval-inactive-heading" className="phase-title">Evaluation gate inactive</h1>
            <p className="muted mt-3">Invitation-only evaluation gating applies only in hosted synthetic evaluation mode.</p>
            <div className="mt-4"><a className="sv-button sv-button--secondary" href="/workspace">Open workspace</a></div>
          </section>
        )}
        {available && isEvaluation && evalAccessRoute && <EvaluationGateScreen capabilities={caps} onUpdated={refreshCaps} />}
        {available && isEvaluation && !evalAccessRoute && !evalGateOpen && (
          <EvaluationGateScreen capabilities={caps} restrictedNotice onUpdated={refreshCaps} />
        )}
        {available && (!isEvaluation || (!evalAccessRoute && evalGateOpen)) && (
          exchange ? <GuestExchange kind={exchange[1] === 'queue' ? 'queue' : 'appointment'} id={exchange[2]!} /> :
          queueId ? <QueuePass key={queueId} id={queueId} /> :
          guestId ? <GuestAppointment key={guestId} id={guestId} /> :
          waitlistId ? <WaitlistPass key={waitlistId} id={waitlistId} /> :
          slug ? (
            profile ? (
              <div className="grid gap-6">
                {!embedded && <ProfileCard profile={profile} mediaBase={'/api/v2/public/' + slug + '/media/'} />}
                {embedded && <h1 className="phase-title">{profile.name}</h1>}
                {mode !== 'walk-in' && <BookingForm slug={slug} {...bookingTarget} />}
                {!embedded && mode !== 'booking' && <WalkIn slug={slug} {...bookingTarget} />}
                {!embedded && (mode === 'booking' || mode === 'walk-in') && (
                  <div>
                    <a className="text-link" href={'/profile/' + encodeURIComponent(slug)}>View all booking &amp; walk-in options</a>
                  </div>
                )}
              </div>
            ) : (
              <Message tone={error ? 'danger' : 'neutral'}>
                {error || 'Loading business profile…'}
              </Message>
            )
          ) : path.startsWith('/auth') ? <AuthScreen /> :
            path === '/platform' ? (
              <Suspense fallback={<SkeletonRows rows={5} />}>
                <PlatformDashboard />
              </Suspense>
            ) : null
        )}
      </main>

      {!embedded && (
        <footer className="sv-consumer-footer">
          <span>Powered by Samayvo Flow · Less waiting. Better service.</span>
          <a href="/">About Samayvo</a>
        </footer>
      )}
      <TurnstileAdmissionHost />
    </div>
  )
}

import { CalendarDays, ChevronLeft } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { Button, Input } from './components'
import { AccountScreen, AuthScreen } from './workspace-access'
import { Members } from './workspace-members'
import { Operations } from './operations'
import { Appointments, BookingForm, GuestAppointment, WaitlistPass } from './appointment'
import { GuestExchange } from './guest-exchange'
import { QueueDashboard, QueuePass, WaitingDisplay, WalkIn } from './queue-ui'
import { CommunicationsDesk } from './communications'
import { CustomerScreen, OperationsReport } from './customer-ops'
import { FinanceDesk } from './finance-desk'
import { PlatformDashboard } from './platform-dashboard'
import { BookingWidget } from './booking-widget'
import { EvaluationGateScreen } from './evaluation-gate'
import { TurnstileAdmissionHost } from './turnstile-admission'
import { getRuntimeCapabilities, type RuntimeCapabilities } from './turnstile-client'
import './finance.css'
import { ProfileCard, ProfileEditor, ProfileFields, profileValues, isAuthenticationFailure, type ProfileSettings, type PublicProfile } from './workspace-profile'
import { call, describeError, signInWithPasskey, write } from './identity-client'

interface Workspace { businessId: string; slug: string; name: string; role: string | null }
interface WorkspaceDetail {
  slug: string; role: string | null; published: boolean; preview: PublicProfile
  settings?: ProfileSettings; branches: { id: string; name: string }[]
  delegated?: string[]
}

function useCapabilities() {
  const [caps, setCaps] = useState<RuntimeCapabilities>()
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let current = true
    void getRuntimeCapabilities(tick > 0).then(value => { if (current) setCaps(value) })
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

function WorkspaceScreen() {
  const [identity, setIdentity] = useState<{ loginName: string }>()
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [active, setActive] = useState('')
  const [detail, setDetail] = useState<WorkspaceDetail>()
  const [branch, setBranch] = useState('')
  const [tab, setTab] = useState<'workspace' | 'account' | 'members' | 'create' | 'accept' | 'operations' | 'appointments' |
    'queue' | 'communications' | 'customers' | 'reports' | 'finance'>('workspace')
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const [key, setKey] = useState(() => crypto.randomUUID())
  const [finance,setFinance] = useState<{ scope:string; capabilities:string[] }>()
  const financeScope=active+'/'+branch
  const capabilities=finance?.scope===financeScope ? finance.capabilities : []
  useEffect(()=>{
    if (!active || !branch) return
    const controller=new AbortController()
    void call<string[]>('/workspaces/'+active+'/finance/branch/'+branch+'/capabilities',{signal:controller.signal})
      .then(result=>{if (!controller.signal.aborted) setFinance({scope:active+'/'+branch,capabilities:result})})
      .catch(()=>{if (!controller.signal.aborted) setFinance(undefined)})
    return ()=>controller.abort()
  },[active,branch,revision])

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
        setIdentity(account); setWorkspaces(results)
        setActive(currentId => results.some(result => result.businessId === currentId) ? currentId : results[0]?.businessId ?? '')
      }).catch(error => {
        if (!current) return
        if (isAuthenticationFailure(error)) signOut()
        else setStatus(describeError(error))
      })
    return () => { current = false }
  }, [revision])

  useEffect(() => {
    let current = true
    if (active) {
      void call<WorkspaceDetail>('/workspaces/' + active).then(result => {
        if (!current) return
        setDetail(result); setBranch(previous => result.branches.some(option => option.id === previous) ?
          previous : result.branches[0]?.id ?? '')
      }).catch(error => {
        if (!current) return
        setDetail(undefined); setStatus(describeError(error))
      })
    }
    return () => { current = false }
  }, [active, revision])

  async function perform(task: () => Promise<void>) {
    setBusy(true); setStatus('')
    try { await task() } catch (error) { setStatus(describeError(error)) } finally { setBusy(false) }
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = profileValues(event.currentTarget)
    void perform(async () => {
      const created = await write<{ businessId: string }>('/workspaces', data, 'POST', { 'Idempotency-Key': key })
      setKey(crypto.randomUUID()); setActive(created.businessId); setDetail(undefined); setTab('workspace'); refresh()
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
      form.reset(); setActive(result.businessId); setDetail(undefined); setTab('workspace'); refresh()
    })
  }

  if (!identity) return <p role="status" className="phase-feedback">{status || 'Loading workspace…'}</p>
  const manager = detail?.role === 'owner' || detail?.role === 'administrator'
  const receptionist=detail?.delegated?.some(role=>role==='receptionist' || role==='branch-administrator') ?? false
  const branchAdmin=detail?.delegated?.includes('branch-administrator') ?? false
  const queueAccess=manager || receptionist || detail?.delegated?.includes('staff')
  return (
    <>
      <header className="hero phase-hero">
        <h1>Business workspace</h1>
        <p>Signed in as {identity.loginName}.</p>
        {workspaces.length > 0 && <label className="phase-field mt-5" htmlFor="workspace-picker">Active business
          <select className="ui-input workspace-picker" id="workspace-picker" value={active} onChange={event => {
            setActive(event.target.value); setDetail(undefined); setStatus(''); setTab('workspace')
          }}>{workspaces.map(workspace => <option key={workspace.businessId} value={workspace.businessId}>{workspace.name}</option>)}</select>
        </label>}
      </header>
      <nav className="phase-actions workspace-tabs" aria-label="Workspace navigation">
        <Button aria-pressed={tab === 'workspace'} onClick={() => setTab('workspace')}>Profile</Button>
        {manager && <Button aria-pressed={tab === 'members'} onClick={() => setTab('members')}>Members</Button>}
        {manager && <Button aria-pressed={tab === 'operations'} onClick={() => setTab('operations')}>Operations</Button>}
        {(manager || receptionist) && <Button aria-pressed={tab === 'appointments'} onClick={() => setTab('appointments')}>Appointments</Button>}
        {queueAccess && <Button aria-pressed={tab === 'queue'} onClick={() => setTab('queue')}>Queue</Button>}
        {manager && <Button aria-pressed={tab === 'communications'} onClick={() => setTab('communications')}>Notifications</Button>}
        {manager && <Button aria-pressed={tab === 'customers'} onClick={() => setTab('customers')}>Customers</Button>}
        {manager && <Button aria-pressed={tab === 'reports'} onClick={() => setTab('reports')}>Reports</Button>}
        {capabilities.length>0 && <Button aria-pressed={tab === 'finance'} onClick={() => setTab('finance')}>Finance</Button>}
        <Button aria-pressed={tab === 'account'} onClick={() => setTab('account')}>Account security</Button>
        <Button aria-pressed={tab === 'create'} onClick={() => setTab('create')}>New business</Button>
        <Button aria-pressed={tab === 'accept'} onClick={() => setTab('accept')}>Accept invitation</Button>
        <Button className="sign-out" onClick={() => void perform(async () => { await write('/account/logout'); signOut() })}>Sign out</Button>
      </nav>
      <div className="phase-actions"><Button disabled={busy} onClick={()=>void perform(async()=>{
        await signInWithPasskey()
        setStatus('Passkey verified. Continue with your current task.')
      })}>Verify passkey again</Button></div>
      <p role="status" className="phase-feedback">{status}</p>
      {tab === 'account' && <AccountScreen onSignOut={signOut} />}
      {tab === 'create' && <section className="panel">
        <h2 className="phase-section-heading">Create a business</h2>
        <p className="muted mt-2">The business profile starts unpublished.</p>
        <form className="phase-form" onSubmit={create}><ProfileFields create /><Button disabled={busy}>Create business</Button></form>
      </section>}
      {tab === 'accept' && <section className="panel">
        <h2 className="phase-section-heading">Accept an invitation</h2>
        <form className="phase-form" onSubmit={accept}>
          <Input id="invite-code" label="Invitation code" name="code" type="password" autoComplete="off" required maxLength={43} />
          <label className="check"><input type="checkbox" name="confirmed" required /> I want to join the business named by my inviter</label>
          <Button disabled={busy}>Accept invitation</Button>
        </form>
      </section>}
      {tab === 'members' && detail && manager && <Members key={active} id={active} owner={detail.role === 'owner'}
        loginName={identity.loginName} branches={detail.branches} refreshWorkspace={refresh} />}
      {tab === 'operations' && active && manager && <Operations key={active} id={active} />}
      {tab === 'appointments' && active && (manager || receptionist) && <Appointments key={active} id={active} canCreate
        policyBranches={manager ? detail?.branches : undefined} />}
      {tab === 'queue' && active && queueAccess && <QueueDashboard key={active} id={active}
        access={manager?'manager':branchAdmin?'branch-administrator':receptionist?'receptionist':'employee'}
        slug={manager && detail?.published ? detail.slug : undefined} businessName={detail?.preview.name} />}
      {tab === 'communications' && active && manager && <CommunicationsDesk key={active} business={active} />}
      {tab === 'customers' && active && manager && <CustomerScreen key={active} business={active} />}
      {tab === 'reports' && active && manager && <OperationsReport key={active} business={active} />}
      {tab === 'finance' && detail && <>
        {detail.branches.length>1 && <label className="phase-field">Finance branch
          <select className="ui-input" value={branch} onChange={event=>setBranch(event.target.value)}>
            {detail.branches.map(option=><option key={option.id} value={option.id}>{option.name}</option>)}
          </select>
        </label>}
        {capabilities.length>0 ? <FinanceDesk key={financeScope} business={active} branch={branch} capabilities={capabilities}/> :
          <p>Finance is unavailable for this branch.</p>}
      </>}
      {tab === 'workspace' && !active &&
        <section className="panel"><h2 className="phase-section-heading">No businesses yet</h2><p className="muted mt-2">Create a business or accept an invitation to get started.</p></section>}
      {tab === 'workspace' && active && !detail && !status && <p role="status">Loading business…</p>}
      {tab === 'workspace' && detail && <>
        {manager && detail.published && <BookingWidget key={detail.slug} slug={detail.slug} />}
        {detail.branches.length > 0 && <section className="panel">
          <label htmlFor="branch-picker" className="phase-field">Authorised branch
            <select id="branch-picker" className="ui-input workspace-picker" value={branch} onChange={event => setBranch(event.target.value)}>
              {detail.branches.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
            </select>
          </label>
        </section>}
        {detail.settings ? <ProfileEditor key={active} id={active} settings={detail.settings} published={detail.published}
          preview={detail.preview} refresh={refresh} /> : <section className="panel"><h2 className="phase-section-heading">{detail.preview.name}</h2>
          <p className="muted mt-2">Your role does not grant business profile editing.</p></section>}
      </>}
    </>
  )
}

export function PhaseTwo({ brand }: { brand: string }) {
  const path = location.pathname
  const exchange = /^\/guest-access\/(appointment|queue)\/([a-z0-9-]{1,64})\/?$/.exec(path)
  const branchPage = /^\/(book|embed)\/([a-z0-9-]+)(?:\/b\/([a-z0-9-]+))?\/?$/.exec(path)
  const embedded = branchPage?.[1] === 'embed'
  const slug = path.startsWith('/profile/') ? path.slice('/profile/'.length).replace(/\/$/,'') : branchPage?.[2]
  const guestId = /^\/appointment\/([a-z0-9-]+)\/?$/.exec(path)?.[1]
  const queueId = /^\/queue-pass\/([a-z0-9-]+)\/?$/.exec(path)?.[1]
  const waiting = /^\/waiting\/([a-z0-9-]+)\/([a-z0-9-]+)\/?$/.exec(path)
  const waitlistId=/^\/waitlist-pass\/([a-z0-9-]+)\/?$/.exec(path)?.[1]
  const query = new URLSearchParams(location.search)
  const mode = embedded ? 'booking' : query.get('mode')
  const bookingTarget = { branch: branchPage?.[3] ?? query.get('branch') ?? undefined, service: query.get('service') ?? undefined }
  const { caps, refreshCaps } = useCapabilities()
  const available = caps?.identity
  const isEvaluation = caps?.mode === 'evaluation'
  const evalGateOpen = !isEvaluation || Boolean(caps?.invited)
  const evalAccessRoute = path === '/eval-access' || path.startsWith('/eval-access/')
  const [profile, setProfile] = useState<PublicProfile>()
  const [error, setError] = useState('')
  useEffect(() => {
    try {
      const saved = localStorage.getItem('queue-theme')
      if (saved === 'dark' || saved === 'light') document.documentElement.dataset.theme = saved
    } catch { /* browser preference can be unavailable */ }
    if (!slug || available !== true || !evalGateOpen) return
    let current = true
    void call<PublicProfile>('/public/' + encodeURIComponent(slug))
      .then(result => { if (current) { setProfile(result); document.title = result.name } })
      .catch(() => { if (current) setError('This business profile is unavailable.') })
    return () => { current = false }
  }, [slug, available, evalGateOpen])

  return (
    <div className="phase-layout">
      <a className="skip" href="#main-content">Skip to content</a>
      {!embedded && <header className="phase-top"><a href="/" className="brand"><span className="brand-icon"><CalendarDays size={22} aria-hidden /></span>{brand}</a>
        <div className="phase-actions">{isEvaluation && <a className="phase-back" href="/eval-access">Evaluation access</a>}<Button onClick={() => {
          const current = document.documentElement.dataset.theme ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
          const next = current === 'dark' ? 'light' : 'dark'
          document.documentElement.dataset.theme = next
          try { localStorage.setItem('queue-theme', next) } catch { /* browser preference is optional */ }
        }}>Toggle theme</Button><a className="phase-back" href="/"><ChevronLeft size={17} aria-hidden /> Overview</a></div></header>}
      <main id="main-content" tabIndex={-1} className="phase-main">
        {available === undefined && <p role="status">Loading…</p>}
        {available === false && <section className="panel"><h1 className="phase-title">Workspace unavailable</h1>
          <p className="muted mt-3">Identity and business profiles are available only at the configured local address.</p></section>}
        {available && isEvaluation && evalAccessRoute && <EvaluationGateScreen capabilities={caps} onUpdated={refreshCaps} />}
        {available && isEvaluation && !evalAccessRoute && !evalGateOpen && (
          <EvaluationGateScreen capabilities={caps} restrictedNotice onUpdated={refreshCaps} />
        )}
        {available && (!isEvaluation || (!evalAccessRoute && evalGateOpen)) && (exchange ? <GuestExchange kind={exchange[1]==='queue'?'queue':'appointment'} id={exchange[2]!} /> :
          queueId ? <QueuePass key={queueId} id={queueId} /> : guestId ? <GuestAppointment key={guestId} id={guestId} /> :
          waitlistId ? <WaitlistPass key={waitlistId} id={waitlistId} /> : waiting ? <WaitingDisplay slug={waiting[1]!} laneId={waiting[2]!} /> : slug ? profile ? <>
          {!embedded && <ProfileCard profile={profile} mediaBase={'/api/v2/public/' + slug + '/media/'} />}
          {embedded && <h1 className="phase-title">{profile.name}</h1>}
          {mode !== 'walk-in' && <BookingForm slug={slug} {...bookingTarget} />}
          {!embedded && mode !== 'booking' && <WalkIn slug={slug} {...bookingTarget} />}
          {!embedded && (mode === 'booking' || mode === 'walk-in') && <a className="text-link" href={'/profile/' + encodeURIComponent(slug)}>View all booking options</a>}
        </>
          : <p role="status">{error || 'Loading business profile…'}</p>
          : path.startsWith('/auth') ? <AuthScreen /> : path==='/platform' ? <PlatformDashboard /> : <WorkspaceScreen />)}
      </main>
      <TurnstileAdmissionHost />
    </div>
  )
}

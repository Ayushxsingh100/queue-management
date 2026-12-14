import { Activity, ArrowUpRight, CalendarDays, CircleHelp, LayoutGrid, Palette } from 'lucide-react'
import { Component, StrictMode, useEffect, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { Button, Input, PreferencesDialog } from './components'
import { LocalWorkspaceLink, PhaseTwo } from './phase2'
import { registerQueueOffline } from './queue-pwa'
import './style.css'

type Theme = 'system' | 'light' | 'dark'
type Health = 'loading' | 'ready' | 'unavailable'

const brand = import.meta.env.VITE_APP_NAME?.trim() || 'Queue workspace'
const themes: readonly Theme[] = ['system', 'light', 'dark']

function initialTheme(): Theme {
  try {
    const saved = localStorage.getItem('queue-theme')
    return saved === 'light' || saved === 'dark' ? saved : 'system'
  } catch { return 'system' }
}

function useAppearance() {
  const [theme, setTheme] = useState<Theme>(initialTheme)
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try { localStorage.setItem('queue-theme', theme) } catch { /* theme still applies in this window */ }
  }, [theme])
  return { theme, setTheme }
}

class ShellBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }

  render() {
    if (this.state.failed) return (
      <main className="error-page">
        <h1>Workspace unavailable</h1>
        <p>Reload to try again.</p>
        <Button onClick={() => location.reload()}>Reload page</Button>
      </main>
    )
    return this.props.children
  }
}

function ServiceStatus() {
  const [health, setHealth] = useState<Health>('loading')
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    async function check() {
      try {
        const response = await fetch('/api/health', { signal: controller.signal, cache: 'no-store' })
        const value: { status?: string } = response.ok ? await response.json() : {}
        if (!controller.signal.aborted) setHealth(value.status === 'ok' ? 'ready' : 'unavailable')
      } catch {
        if (!controller.signal.aborted) setHealth('unavailable')
      }
    }
    void check()
    return () => controller.abort()
  }, [revision])
  return (
    <section className="panel flex flex-col gap-5" aria-labelledby="service-heading">
      <div className="flex items-start gap-3">
        <span className="feature-icon"><Activity size={20} aria-hidden /></span>
        <div>
          <h2 className="text-base font-semibold" id="service-heading">Service status</h2>
          <p className="muted mt-1 text-sm">Connection to the foundation API.</p>
        </div>
      </div>
      <div className="status-line">
        <p role="status" className={'status status-' + health}>
          {health === 'loading' ? 'Checking connection…' : health === 'ready' ? 'API reachable' : 'API unavailable'}
        </p>
        <Button disabled={health === 'loading'} onClick={() => {
          setHealth('loading')
          setRevision(current => current + 1)
        }}>Check again</Button>
      </div>
    </section>
  )
}

function Shell() {
  const { theme, setTheme } = useAppearance()
  const about = location.pathname.replace(/\/$/, '') === '/about'
  useEffect(() => { document.title = (about ? 'About' : 'Overview') + ' · ' + brand }, [about])
  return (
    <>
      <a className="skip" href="#main-content">Skip to content</a>
      <div className="workspace">
        <aside className="sidebar" aria-label="Workspace">
          <a className="brand" href="/">
            <span className="brand-icon"><CalendarDays size={22} aria-hidden /></span>
            {brand}
          </a>
          <nav aria-label="Main navigation">
            <a href="/" aria-current={!about ? 'page' : undefined}><LayoutGrid size={18} aria-hidden /> Overview</a>
            <a href="/about" aria-current={about ? 'page' : undefined}><CircleHelp size={18} aria-hidden /> About</a>
            <LocalWorkspaceLink />
          </nav>
          <PreferencesDialog trigger={<Button className="preferences"><Palette size={18} aria-hidden /> Appearance</Button>}>
            <fieldset className="mt-6 grid gap-2">
              <legend className="mb-2 text-sm font-medium">Theme</legend>
              {themes.map(value => (
                <label className="theme-option" key={value}>
                  <input type="radio" name="theme" checked={theme === value} onChange={() => setTheme(value)} />
                  {value[0]?.toUpperCase() + value.slice(1)}
                </label>
              ))}
            </fieldset>
            <div className="mt-5"><Input label="Workspace name" id="display-workspace-name" readOnly value={brand} /></div>
          </PreferencesDialog>
        </aside>
        <main id="main-content" tabIndex={-1} className="main-content">
          <header className="hero">
            <p className="eyebrow">{import.meta.env.DEV ? 'Local development' : 'Application foundation'}</p>
            <h1>{about ? 'About this workspace' : 'Workspace overview'}</h1>
            <p>{about
              ? 'This release establishes the application shell and local service connection.'
              : 'Check the service connection and adjust your workspace appearance.'}</p>
          </header>
          {about ? (
            <section className="panel" aria-labelledby="availability-heading">
              <h2 className="text-base font-semibold" id="availability-heading">Feature availability</h2>
              <p className="muted mt-2">Business records, booking and queue controls are unavailable in this foundation release.</p>
              <a className="text-link mt-4" href="/">Back to overview <ArrowUpRight size={14} aria-hidden /></a>
            </section>
          ) : (
            <div className="cards">
              <ServiceStatus />
              <section className="panel" aria-labelledby="activity-heading">
                <h2 className="text-base font-semibold" id="activity-heading">Workspace activity</h2>
                <p className="muted mt-3">No activity to display. Business operations become available in later releases.</p>
              </section>
            </div>
          )}
        </main>
      </div>
    </>
  )
}

const root = document.getElementById('root')
if (!root) throw new Error('Application root missing')
const phaseTwoPath = /^\/(auth|workspace|profile|book|embed|appointment|queue-pass|waiting|waitlist-pass|platform|guest-access|eval-access)(\/|$)/.test(location.pathname)
registerQueueOffline()
createRoot(root).render(<StrictMode><ShellBoundary>{phaseTwoPath ? <PhaseTwo brand={brand} /> : <Shell />}</ShellBoundary></StrictMode>)

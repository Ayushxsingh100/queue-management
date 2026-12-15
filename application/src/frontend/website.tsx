import {
  Activity,
  ArrowRight,
  Building2,
  CalendarDays,
  CheckCircle2,
  Clock3,
  Layers,
  Lock,
  Menu,
  Monitor,
  Palette,
  ShieldCheck,
  Sparkles,
  Users,
  X,
} from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { AppearanceButton, Button, CompanyWordmark, Input, Message, PreferencesDialog, ProductMark, Status } from './components'
import { themes, type Appearance, type Theme } from './design/theme'
import previewLight from './design/assets/today-preview-light.png'
import previewDark from './design/assets/today-preview-dark.png'
import type { RuntimeCapabilities } from './turnstile-client'
import './website.css'

type Health = 'loading' | 'ready' | 'unavailable'
export type SiteRoute = '/' | '/product' | '/solutions' | '/about' | '/security' | '/get-started'

const siteNav: { path: SiteRoute; label: string }[] = [
  { path: '/product', label: 'Product' },
  { path: '/solutions', label: 'Solutions' },
  { path: '/about', label: 'About' },
  { path: '/security', label: 'Security' },
  { path: '/get-started', label: 'Get started' },
]

export function isWebsiteRoute(pathname: string): SiteRoute | undefined {
  const clean = pathname === '/' ? '/' : pathname.replace(/\/$/, '')
  if (clean === '/' || clean === '/product' || clean === '/solutions' || clean === '/about' || clean === '/security' || clean === '/get-started') {
    return clean
  }
  return undefined
}

function ServiceStatus({ compact = false }: { compact?: boolean }) {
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
    <div className="sv-status-panel" aria-labelledby="service-heading">
      <div className="sv-status-row">
        <div className="flex items-start gap-3">
          <Activity size={20} className="sv-editorial-icon" aria-hidden="true" />
          <div>
            <h2 className="text-base font-semibold" id="service-heading">
              Local service connection
            </h2>
            <p className="muted text-sm">
              {compact ? 'Runtime check against /api/health.' : 'Checks whether the local or evaluation Worker API is reachable from this browser.'}
            </p>
          </div>
        </div>
        <Button
          variant="secondary"
          disabled={health === 'loading'}
          onClick={() => {
            setHealth('loading')
            setRevision(current => current + 1)
          }}
        >
          Check again
        </Button>
      </div>
      <div className="sv-status-row">
        <p role="status" className={`status status-${health}`}>
          {health === 'loading' ? 'Checking connection…' : health === 'ready' ? 'API reachable' : 'API unavailable'}
        </p>
        <Status tone={health === 'ready' ? 'success' : health === 'unavailable' ? 'danger' : 'neutral'}>
          {health === 'loading' ? 'Checking' : health === 'ready' ? 'Connected' : 'Unavailable'}
        </Status>
      </div>
    </div>
  )
}

function PrimaryAvailabilityCta({ caps }: { caps?: RuntimeCapabilities }) {
  if (!caps?.identity) {
    return (
      <a className="sv-button sv-button--primary" href="/product">
        Explore Samayvo Flow <ArrowRight aria-hidden="true" />
      </a>
    )
  }
  if (caps.mode === 'evaluation' && !caps.invited) {
    return (
      <a className="sv-button sv-button--primary" href="/eval-access">
        Open evaluation access <ArrowRight aria-hidden="true" />
      </a>
    )
  }
  return (
    <a className="sv-button sv-button--primary" href="/workspace">
      Open workspace <ArrowRight aria-hidden="true" />
    </a>
  )
}

function HomePage({ caps, appearance }: { caps?: RuntimeCapabilities; appearance: Appearance }) {
  return (
    <>
      <section className="sv-hero">
        <div className="sv-site-container">
          <span className="sv-hero-eyebrow">
            <ProductMark compact /> Samayvo Flow · Make time matter
          </span>
          <h1>Good service begins with time.</h1>
          <p className="sv-hero-lead">
            Appointments, queues and customer experiences. One thoughtfully designed workspace built with Quiet Control —
            less waiting, better service.
          </p>
          <div className="sv-hero-cta">
            <PrimaryAvailabilityCta caps={caps} />
            <a className="sv-button sv-button--secondary" href="/get-started">
              Access &amp; availability
            </a>
          </div>
          <figure className="sv-hero-figure">
            <img
              src={appearance === 'dark' ? previewDark : previewLight}
              alt="Samayvo Flow Today workspace showing active visits, chronological timeline, metrics strip, and integrated visit inspector"
              width={1440}
              height={900}
            />
            <figcaption>
              <span>Samayvo Flow · Today workspace with integrated visit inspector</span>
              <span>Synthetic local preview data · Pre-launch</span>
            </figcaption>
          </figure>
        </div>
      </section>

      <section className="sv-site-section sv-site-section--surface" aria-labelledby="capabilities-heading">
        <div className="sv-site-container">
          <div className="sv-section-intro">
            <h2 id="capabilities-heading">Calm operational control from arrival to completion</h2>
            <p>
              Every part of Samayvo Flow shares one chronological model and authoritative dispatch state — replacing fragmented
              clipboards, noisy dashboards, and guesswork.
            </p>
          </div>
          <div className="sv-editorial-grid">
            <article className="sv-editorial-item">
              <Clock3 className="sv-editorial-icon" aria-hidden="true" />
              <h3>Today workspace</h3>
              <p>Active visits, scheduled appointments, and walk-ins in one chronological surface with an edge-aligned visit inspector.</p>
            </article>
            <article className="sv-editorial-item">
              <Layers className="sv-editorial-icon" aria-hidden="true" />
              <h3>Hybrid queue engine</h3>
              <p>Deterministic fairness across appointments and walk-ins with branch-scoped dispatch, priority audits, and lane consolidation.</p>
            </article>
            <article className="sv-editorial-item">
              <CalendarDays className="sv-editorial-icon" aria-hidden="true" />
              <h3>Appointment planning</h3>
              <p>Day, week, and accessible list schedules backed by real staff availability, service buffers, holidays, and leave rules.</p>
            </article>
            <article className="sv-editorial-item">
              <Monitor className="sv-editorial-icon" aria-hidden="true" />
              <h3>Waiting-room displays</h3>
              <p>High-contrast dark room boards broadcasting live tokens and aggregate wait ranges over WebSockets without exposing personal details.</p>
            </article>
            <article className="sv-editorial-item">
              <Users className="sv-editorial-icon" aria-hidden="true" />
              <h3>Consumer booking &amp; passes</h3>
              <p>No-account private links for booking, check-in, rescheduling, live queue tracking, and post-visit feedback.</p>
            </article>
            <article className="sv-editorial-item">
              <ShieldCheck className="sv-editorial-icon" aria-hidden="true" />
              <h3>Passkey-first security</h3>
              <p>WebAuthn passkeys, recovery codes, tenant/branch role isolation, and strict content security without passwords or tracking.</p>
            </article>
          </div>
        </div>
      </section>

      <section className="sv-site-section" aria-labelledby="customer-demo-heading">
        <div className="sv-site-container sv-split-band">
          <div>
            <div className="sv-section-intro">
              <h2 id="customer-demo-heading">Designed for the person waiting, not just the desk</h2>
              <p>
                Visitors should never face an administrative dashboard. Whether booking online or scanning a QR code at reception,
                customers see one clear next step and honest status updates.
              </p>
            </div>
            <a className="text-link" href="/product">
              Explore the full product architecture <ArrowRight aria-hidden="true" />
            </a>
          </div>
          <ol className="sv-step-list">
            <li>
              <span className="sv-step-num">01</span>
              <div>
                <strong>Choose service, branch, and real availability</strong>
                <p>Guided booking or walk-in registration using authoritative schedules, with deterministic EN/HI/Hinglish assistant support.</p>
              </div>
            </li>
            <li>
              <span className="sv-step-num">02</span>
              <div>
                <strong>Receive a private credential-backed pass</strong>
                <p>Fragment-keyed appointment and queue passes keep personal visit controls private without requiring customer passwords.</p>
              </div>
            </li>
            <li>
              <span className="sv-step-num">03</span>
              <div>
                <strong>Follow live progress or transfer devices safely</strong>
                <p>Real-time queue invalidation, honest connection indicators, and staff-assisted device recovery if a phone is lost.</p>
              </div>
            </li>
          </ol>
        </div>
      </section>

      <section className="sv-site-section sv-site-section--surface" aria-labelledby="use-cases-heading">
        <div className="sv-site-container">
          <div className="sv-section-intro">
            <h2 id="use-cases-heading">Built for appointment-and-walk-in service teams</h2>
            <p>Multi-branch businesses, studios, clinics, and document counters share the same core booking and queue workflows.</p>
          </div>
          <div className="sv-editorial-grid">
            <article className="sv-editorial-item">
              <Building2 className="sv-editorial-icon" aria-hidden="true" />
              <h3>Clinics &amp; consultations</h3>
              <p>Balance booked consultations with urgent walk-ins, room instructions, and pre-visit intake questions.</p>
            </article>
            <article className="sv-editorial-item">
              <Sparkles className="sv-editorial-icon" aria-hidden="true" />
              <h3>Studios &amp; personal care</h3>
              <p>Staff-specific availability, daily workload limits, recurring multi-session bookings, and private client notes.</p>
            </article>
            <article className="sv-editorial-item">
              <CheckCircle2 className="sv-editorial-icon" aria-hidden="true" />
              <h3>Service desks &amp; branches</h3>
              <p>Department queues, branch-scoped staff permissions, QR posters at reception, and CSV/XLSX/PDF operational exports.</p>
            </article>
          </div>
        </div>
      </section>

      <section className="sv-site-section" aria-labelledby="trust-heading">
        <div className="sv-site-container sv-split-band">
          <div>
            <h2 id="trust-heading" className="text-2xl font-semibold tracking-tight">
              Pre-launch status &amp; service health
            </h2>
            <p className="muted mt-3">
              Samayvo Flow is currently in local engineering and restricted synthetic evaluation. Public signup, live billing, and
              external SMS/email delivery are disabled until separate release approval.
            </p>
            <div className="mt-5 flex flex-wrap gap-3">
              <a className="sv-button sv-button--secondary" href="/security">
                Read security &amp; privacy details
              </a>
              <a className="sv-button sv-button--quiet" href="/about">
                About Samayvo
              </a>
            </div>
          </div>
          <ServiceStatus />
        </div>
      </section>
    </>
  )
}

function SubPageLayout({
  eyebrow,
  title,
  lead,
  children,
}: {
  eyebrow: string
  title: string
  lead: string
  children: ReactNode
}) {
  return (
    <>
      <section className="sv-page-banner">
        <div className="sv-site-container">
          <span className="sv-hero-eyebrow">{eyebrow}</span>
          <h1>{title}</h1>
          <p>{lead}</p>
        </div>
      </section>
      <section className="sv-site-section sv-site-section--surface">
        <div className="sv-site-container">{children}</div>
      </section>
    </>
  )
}

function ProductPage({ appearance }: { appearance: Appearance }) {
  return (
    <SubPageLayout
      eyebrow="Samayvo Flow · Product"
      title="One workspace for appointments, queues and service desks."
      lead="Less waiting. Better service. Samayvo Flow aligns front-desk operators, specialists, waiting-room displays, and visiting customers on one authoritative timeline."
    >
      <figure className="sv-hero-figure" style={{ marginTop: 0, marginBottom: '3rem' }}>
        <img
          src={appearance === 'dark' ? previewDark : previewLight}
          alt="Samayvo Flow Today workspace"
          width={1440}
          height={900}
        />
        <figcaption>
          <span>Today operational workbench · Integrated visit inspector</span>
          <span>Synthetic local preview data</span>
        </figcaption>
      </figure>
      <div className="sv-editorial-grid">
        <article className="sv-editorial-item">
          <h3>Today &amp; Live Queue</h3>
          <p>Chronological visibility in Today paired with authoritative hybrid queue dispatch (FCFS, Balanced, or Appointment Priority) in Live Queue.</p>
        </article>
        <article className="sv-editorial-item">
          <h3>Calendar &amp; Recurrence</h3>
          <p>Day, week, and list views with conflict-checked rescheduling, booking series, waitlist offers, and branch operating policies.</p>
        </article>
        <article className="sv-editorial-item">
          <h3>Customers &amp; Insights</h3>
          <p>Searchable CRM directory, visit linking, reversible merges, and operational/financial reporting with CSV, XLSX, and PDF exports.</p>
        </article>
        <article className="sv-editorial-item">
          <h3>Staff Station</h3>
          <p>Focused role-appropriate interface showing only the employee’s active visit, next eligible call, and permitted actions.</p>
        </article>
        <article className="sv-editorial-item">
          <h3>Customer Experience</h3>
          <p>Branded public business profiles, guided booking, walk-in registration, deterministic EN/HI/Hinglish assistant, and live passes.</p>
        </article>
        <article className="sv-editorial-item">
          <h3>Financial Ledger (Synthetic)</h3>
          <p>Append-only local obligation, receipt, invoice, and refund ledger. Live payment gateways remain disabled in this release.</p>
        </article>
      </div>
    </SubPageLayout>
  )
}

function SolutionsPage() {
  return (
    <SubPageLayout
      eyebrow="Samayvo Flow · Solutions"
      title="Calm flow for multi-branch service operations."
      lead="Configure branches, departments, staff schedules, and hybrid queues around how your team actually serves visitors — without forcing every location into one rigid rule."
    >
      <div className="sv-editorial-grid">
        <article className="sv-editorial-item">
          <h3>Healthcare &amp; Clinics</h3>
          <p>Separate appointment-only consultations from walk-in triage lanes, with intake questions, buffers, and private non-PII waiting boards.</p>
        </article>
        <article className="sv-editorial-item">
          <h3>Salons &amp; Studios</h3>
          <p>Staff portfolios, specialisation filters, daily booking caps, workload targets, and recurring multi-session packages.</p>
        </article>
        <article className="sv-editorial-item">
          <h3>Public &amp; Document Desks</h3>
          <p>High-throughput walk-in token issuance, reception QR posters, lane consolidation when counters close, and late-arrival grace rules.</p>
        </article>
      </div>
    </SubPageLayout>
  )
}

function AboutPage({ caps }: { caps?: RuntimeCapabilities }) {
  return (
    <SubPageLayout
      eyebrow="About Samayvo"
      title="About Samayvo"
      lead="Make time matter. Samayvo designs calm, trustworthy operational software under the Quiet Control design philosophy."
    >
      <div className="sv-split-band">
        <div className="grid gap-4">
          <h2 className="text-xl font-semibold tracking-tight">Product &amp; company status</h2>
          <p className="muted">
            Samayvo is a working product and company identity for Samayvo Flow. Formal trademark registration, company incorporation,
            and public domain clearance remain pending and are not claimed here.
          </p>
          <p className="muted">
            This local workspace runs on zero-cost local infrastructure (Node, Vite, local D1/SQLite, and browser-native APIs) with
            no paid external dependencies, remote font CDNs, or customer telemetry.
          </p>
          <div className="mt-2 flex flex-wrap gap-3">
            <a className="sv-button sv-button--primary" href="/get-started">
              Check access modes
            </a>
            <a className="sv-button sv-button--secondary" href="/">
              Back to overview
            </a>
          </div>
        </div>
        <div className="grid gap-4">
          <ServiceStatus compact />
          <Message title="Feature availability" tone="info">
            {caps?.identity
              ? caps.mode === 'evaluation'
                ? 'Running in invitation-only synthetic evaluation mode.'
                : 'Local identity and workspace operations are enabled at this configured local address.'
              : 'Public presentation mode. Business records, booking, and queue controls require the configured local or evaluation runtime.'}
          </Message>
        </div>
      </div>
    </SubPageLayout>
  )
}

function SecurityPage() {
  return (
    <SubPageLayout
      eyebrow="Trust & Architecture"
      title="Security and privacy by structure."
      lead="Samayvo Flow separates public presentation, consumer passes, business operations, and platform administration behind strict server-enforced boundaries."
    >
      <div className="sv-editorial-grid">
        <article className="sv-editorial-item">
          <Lock className="sv-editorial-icon" aria-hidden="true" />
          <h3>Passkey-only identity</h3>
          <p>WebAuthn passkeys bound to the configured origin and RP ID. No passwords are stored or accepted, and recovery codes are one-time and hashed.</p>
        </article>
        <article className="sv-editorial-item">
          <ShieldCheck className="sv-editorial-icon" aria-hidden="true" />
          <h3>Default-deny tenant &amp; branch isolation</h3>
          <p>Every operational read and write re-verifies principal, active session, business membership, and branch-level role grants.</p>
        </article>
        <article className="sv-editorial-item">
          <Users className="sv-editorial-icon" aria-hidden="true" />
          <h3>Private guest credentials</h3>
          <p>Guest keys live in URL fragments or HttpOnly device-bound cookies with generation fencing and staff-assisted revocation.</p>
        </article>
        <article className="sv-editorial-item">
          <Monitor className="sv-editorial-icon" aria-hidden="true" />
          <h3>Zero-PII waiting displays</h3>
          <p>Public waiting boards display only token numbers, lane status, and aggregate estimates — never visitor names or phone numbers.</p>
        </article>
        <article className="sv-editorial-item">
          <Layers className="sv-editorial-icon" aria-hidden="true" />
          <h3>Strict Content Security Policy</h3>
          <p>No unsafe-inline scripts, no third-party analytics, and static assets compiled without inline data URIs.</p>
        </article>
        <article className="sv-editorial-item">
          <Activity className="sv-editorial-icon" aria-hidden="true" />
          <h3>Synthetic evaluation controls</h3>
          <p>Evaluation mode adds Turnstile admission checks, expiring invitation gate sessions, and automatic socket revocation.</p>
        </article>
      </div>
    </SubPageLayout>
  )
}

function GetStartedPage({ caps }: { caps?: RuntimeCapabilities }) {
  return (
    <SubPageLayout
      eyebrow="Availability & Access"
      title="Access and getting started."
      lead="Samayvo Flow is not yet publicly launched. Choose the access path that matches your current environment."
    >
      <div className="sv-editorial-grid">
        <article className="sv-editorial-item">
          <h3>1. Product presentation</h3>
          <p>You are viewing the local Samayvo website. No personal data is collected, and no public signup or lead forms are active.</p>
          <a className="text-link mt-2" href="/product">
            View product overview
          </a>
        </article>
        <article className="sv-editorial-item">
          <h3>2. Local demonstration</h3>
          <p>When running the local identity Worker, operators can register a local passkey and explore synthetic business workflows.</p>
          {caps?.identity && caps.mode !== 'evaluation' ? (
            <div className="mt-2 flex flex-wrap gap-2">
              <a className="sv-button sv-button--primary" href="/auth">
                Passkey sign-in
              </a>
              <a className="sv-button sv-button--secondary" href="/workspace">
                Open workspace
              </a>
            </div>
          ) : (
            <p className="caption mt-2">Available when the local identity service is active.</p>
          )}
        </article>
        <article className="sv-editorial-item">
          <h3>3. Restricted evaluation</h3>
          <p>In hosted synthetic evaluation mode, access requires a maintainer-issued invitation code or operator access key.</p>
          {caps?.mode === 'evaluation' ? (
            <a className="sv-button sv-button--primary mt-2" href="/eval-access">
              Open evaluation gate
            </a>
          ) : (
            <p className="caption mt-2">General availability remains pending separate release approval.</p>
          )}
        </article>
      </div>
    </SubPageLayout>
  )
}

export function WebsiteShell({
  route,
  brand,
  theme,
  setTheme,
  appearance,
  toggleAppearance,
  caps,
}: {
  route: SiteRoute
  brand: string
  theme: Theme
  setTheme: (theme: Theme) => void
  appearance: Appearance
  toggleAppearance: () => void
  caps?: RuntimeCapabilities
}) {
  const [menuOpen, setMenuOpen] = useState(false)

  useEffect(() => {
    const titles: Record<SiteRoute, string> = {
      '/': `Samayvo · ${brand}`,
      '/product': `Product · ${brand}`,
      '/solutions': `Solutions · ${brand}`,
      '/about': `About Samayvo · ${brand}`,
      '/security': `Security & Privacy · ${brand}`,
      '/get-started': `Get Started · ${brand}`,
    }
    document.title = titles[route]
    setMenuOpen(false)
  }, [route, brand])

  const workspaceHref = caps?.identity
    ? caps.mode === 'evaluation' && !caps.invited
      ? '/eval-access'
      : '/workspace'
    : undefined
  const workspaceLabel = caps?.mode === 'evaluation' && !caps.invited ? 'Evaluation access' : 'Workspace'

  return (
    <div className="sv-site">
      <a className="skip" href="#main-content">
        Skip to content
      </a>
      <header className="sv-site-header">
        <div className="sv-site-header-inner">
          <a className="sv-site-brand" href="/" aria-label="Samayvo home">
            <CompanyWordmark width={128} />
          </a>

          <nav className="sv-site-nav" aria-label="Primary website navigation">
            {siteNav.map(item => (
              <a key={item.path} href={item.path} aria-current={route === item.path ? 'page' : undefined}>
                {item.label}
              </a>
            ))}
          </nav>

          <div className="sv-site-actions">
            <AppearanceButton appearance={appearance} onToggle={toggleAppearance} />
            <PreferencesDialog
              trigger={
                <Button variant="quiet" size="compact" aria-label="Appearance">
                  <Palette size={16} aria-hidden="true" /> <span className="sv-desktop-inline">Appearance</span>
                </Button>
              }
            >
              <fieldset className="mt-4 grid gap-2">
                <legend className="mb-1 text-sm font-medium">Theme</legend>
                {themes.map(value => (
                  <label className="theme-option" key={value}>
                    <input type="radio" name="theme" checked={theme === value} onChange={() => setTheme(value)} />
                    <span>{value[0]?.toUpperCase() + value.slice(1)}</span>
                  </label>
                ))}
              </fieldset>
              <div className="mt-4">
                <Input label="Workspace name" id="display-workspace-name" readOnly value={brand} />
              </div>
            </PreferencesDialog>
            {workspaceHref && (
              <a className="sv-button sv-button--secondary sv-button--compact sv-desktop-only" href={workspaceHref}>
                {workspaceLabel}
              </a>
            )}
            <Button
              variant="quiet"
              className="icon-button sv-site-menu-btn"
              aria-label="Toggle navigation menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen(open => !open)}
            >
              {menuOpen ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}
            </Button>
          </div>
        </div>

        <div className="sv-site-mobile-drawer" data-open={menuOpen}>
          <nav aria-label="Mobile website navigation">
            <a href="/" aria-current={route === '/' ? 'page' : undefined}>
              Home
            </a>
            {siteNav.map(item => (
              <a key={item.path} href={item.path} aria-current={route === item.path ? 'page' : undefined}>
                {item.label}
              </a>
            ))}
            {workspaceHref && <a href={workspaceHref}>{workspaceLabel}</a>}
          </nav>
        </div>
      </header>

      <main id="main-content" tabIndex={-1} className="sv-site-main">
        {route === '/' && <HomePage caps={caps} appearance={appearance} />}
        {route === '/product' && <ProductPage appearance={appearance} />}
        {route === '/solutions' && <SolutionsPage />}
        {route === '/about' && <AboutPage caps={caps} />}
        {route === '/security' && <SecurityPage />}
        {route === '/get-started' && <GetStartedPage caps={caps} />}
      </main>

      <footer className="sv-site-footer">
        <div className="sv-site-container">
          <div className="sv-site-footer-grid">
            <div>
              <CompanyWordmark width={132} />
              <p className="muted mt-3 max-w-sm text-sm">
                Make time matter. Samayvo Flow delivers Quiet Control for appointments, hybrid queues, and waiting-room experiences.
              </p>
            </div>
            <div>
              <h2>Product &amp; Company</h2>
              <ul>
                <li><a href="/">Home</a></li>
                <li><a href="/product">Samayvo Flow</a></li>
                <li><a href="/solutions">Solutions</a></li>
                <li><a href="/about">About Samayvo</a></li>
              </ul>
            </div>
            <div>
              <h2>Trust &amp; Access</h2>
              <ul>
                <li><a href="/security">Security &amp; privacy</a></li>
                <li><a href="/get-started">Access &amp; getting started</a></li>
                {workspaceHref && <li><a href={workspaceHref}>{workspaceLabel}</a></li>}
              </ul>
            </div>
          </div>
          <div className="sv-site-footer-bottom">
            <span>Samayvo · Make time matter. · Samayvo Flow · Less waiting. Better service.</span>
            <span>Pre-release local &amp; synthetic evaluation build · Not publicly launched</span>
          </div>
        </div>
      </footer>
    </div>
  )
}

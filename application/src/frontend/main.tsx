import { Component, StrictMode, useEffect, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { Button } from './components'
import { useAppearance } from './design/theme'
import { PhaseTwo } from './phase2'
import { registerQueueOffline } from './queue-pwa'
import { getRuntimeCapabilities, type RuntimeCapabilities } from './turnstile-client'
import { isWebsiteRoute, WebsiteShell } from './website'
import './style.css'

const brand = import.meta.env.VITE_APP_NAME?.trim() || 'Samayvo Flow'

class ShellBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (this.state.failed) {
      return (
        <main className="error-page">
          <h1>Workspace unavailable</h1>
          <p className="muted">Reload to try again.</p>
          <div>
            <Button variant="primary" onClick={() => location.reload()}>
              Reload page
            </Button>
          </div>
        </main>
      )
    }
    return this.props.children
  }
}

function RootRouter() {
  const { theme, setTheme, appearance, toggleAppearance } = useAppearance()
  const siteRoute = isWebsiteRoute(location.pathname)
  const [caps, setCaps] = useState<RuntimeCapabilities>()

  useEffect(() => {
    if (!siteRoute) return
    let active = true
    void getRuntimeCapabilities()
      .then(value => {
        if (active) setCaps(value)
      })
      .catch(() => {
        if (active) setCaps({ identity: false })
      })
    return () => {
      active = false
    }
  }, [siteRoute])

  if (siteRoute) {
    return (
      <WebsiteShell
        route={siteRoute}
        brand={brand}
        theme={theme}
        setTheme={setTheme}
        appearance={appearance}
        toggleAppearance={toggleAppearance}
        caps={caps}
      />
    )
  }

  return <PhaseTwo brand={brand} />
}

const root = document.getElementById('root')
if (!root) throw new Error('Application root missing')
registerQueueOffline()
createRoot(root).render(
  <StrictMode>
    <ShellBoundary>
      <RootRouter />
    </ShellBoundary>
  </StrictMode>,
)

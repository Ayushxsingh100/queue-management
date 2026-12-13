import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { useQueue } from './use-queue'
import './style.css'

function App() {
  const [active, setActive] = useState(false)
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState('')
  const [requestId, setRequestId] = useState<string>()
  const { snapshot, connection, stale } = useQueue(active)

  async function startFixture() {
    setPending(true)
    try {
      const response = await fetch('/api/demo/session/alpha', { method: 'POST' })
      if (!response.ok) throw new Error()
      setActive(true)
      setMessage('')
    } catch {
      setMessage('Could not open the local fixture.')
    } finally {
      setPending(false)
    }
  }

  async function issueToken() {
    setPending(true)
    const key = requestId ?? crypto.randomUUID()
    setRequestId(key)
    try {
      const response = await fetch('/api/branches/north/queue', { method: 'POST', headers: { 'Idempotency-Key': key } })
      if (!response.ok) throw new Error()
      const result: { token: number } = await response.json()
      setRequestId(undefined)
      setMessage('Issued token ' + result.token)
    } catch {
      setMessage('The result is unavailable. Retry to check the same request.')
    } finally {
      setPending(false)
    }
  }

  return (
    <main>
      <header>
        <p className="context">Phase 0 · Synthetic data</p>
        <h1>Hybrid queue feasibility demo</h1>
      </header>
      <section aria-labelledby="lane">
        <div className="lane-header">
          <h2 id="lane">North branch · General lane</h2>
          <p aria-live="polite" className="connection">{connection}</p>
        </div>
        {active ? (
          <button onClick={issueToken} disabled={pending}>{requestId ? 'Retry request' : 'Issue walk-in token'}</button>
        ) : (
          <button onClick={startFixture} disabled={pending}>Open local fixture</button>
        )}
        {message && <p role="status">{message}</p>}
        {stale && <p role="status">Queue updates may be delayed.</p>}
        {snapshot && (
          <>
            <p className="context">Queue version <span data-testid="version">{snapshot.version}</span></p>
            {snapshot.tokens.length ? (
              <ol aria-label="Recent tokens" className="tokens">
                {snapshot.tokens.map((token) => <li key={token}>#{token}</li>)}
              </ol>
            ) : <p>No tokens issued.</p>}
          </>
        )}
      </section>
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<App />)

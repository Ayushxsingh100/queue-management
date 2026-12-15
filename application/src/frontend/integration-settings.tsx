import { useEffect, useState } from 'react'
import { Button, Input, Message, SkeletonRows, Status } from './components'
import { call, describeError, write } from './identity-client'
import { randomSecret } from '../identity/protocol'

type View = {
  credentials: { id: string; capability: string; expires_at: number; revoked_at: number | null }[]
  endpoint?: { mode: string; generation: number }
  events: { id: string; status: string; attempts: number }[]
  entitled: boolean
}

export function IntegrationSettings({ business }: { business: string }) {
  const path = '/workspaces/' + business + '/integrations'
  const [view, setView] = useState<View>()
  const [status, setStatus] = useState('')
  const [credential, setCredential] = useState('')
  const [busy, setBusy] = useState(false)
  const [version, setVersion] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    void call<View>(path, { signal: controller.signal }).then(next => {
      if (!controller.signal.aborted) setView(next)
    }).catch((error: unknown) => { if (!controller.signal.aborted) setStatus(describeError(error)) })
    return () => controller.abort()
  }, [path, version])

  async function act(data: Record<string, unknown>) {
    if (busy || !window.confirm('Record this local integration operation?')) return
    setCredential(''); setStatus(''); setBusy(true)
    try {
      const result = await write<{ credential?: string; recorded?: number }>(path, data)
      if (result.credential) setCredential(result.credential)
      setVersion(n => n + 1)
      setStatus(result.recorded === undefined ? 'Integration setting saved.' : result.recorded + ' synthetic deliveries recorded.')
    } catch (error) { setStatus(describeError(error)) }
    finally { setBusy(false) }
  }

  return (
    <div className="finance-stack">
      <section className="panel grid gap-3">
        <div className="sv-section-head" style={{ marginBottom: 0 }}>
          <div>
            <h3 className="phase-section-heading">Local integrations</h3>
            <p className="muted text-sm">Outgoing webhooks use an isolated mock transport. Public external integrations remain disabled.</p>
          </div>
          {view && <Status tone={view.entitled ? 'success' : 'neutral'}>{view.entitled ? 'Entitled' : 'Plan locked'}</Status>}
        </div>
        {status && <Message tone="neutral">{status}</Message>}
        {!view && !status && <SkeletonRows rows={3} />}
        {view && (
          <>
            {!view.entitled && <p className="muted">No active plan grants integration access.</p>}
            {view.entitled && (
              <form className="finance-form" onSubmit={event => {
                event.preventDefault()
                void act({ action: 'issue', reason: new FormData(event.currentTarget).get('reason') })
              }}>
                <Input id="integration-reason" name="reason" label="Credential issuance reason" required minLength={3} />
                <Button type="submit" variant="primary" disabled={busy}>Issue 24-hour test credential</Button>
              </form>
            )}
            {credential && (
              <div className="phase-secret grid gap-2">
                <Input id="integration-secret-once" label="One-time integration credential" value={credential} readOnly />
                <div><Button type="button" size="compact" onClick={() => setCredential('')}>Hide credential</Button></div>
              </div>
            )}
            {view.credentials.length > 0 && (
              <ul>
                {view.credentials.map(item => (
                  <li key={item.id}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>{item.capability} · <code className="sv-mono">{item.id}</code> · {item.revoked_at ? 'revoked' : 'expires ' + new Date(item.expires_at).toLocaleString()}</span>
                      {item.revoked_at === null && (
                        <Button type="button" size="compact" variant="danger" disabled={busy} onClick={() => void act({
                          action: 'revoke', credential: item.id, reason: 'Owner revoked the local test credential',
                        })}>Revoke test credential</Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </section>

      {view && (
        <section className="panel grid gap-3">
          <form className="finance-form" onSubmit={event => {
            event.preventDefault()
            const fields = new FormData(event.currentTarget)
            void act({ action: 'webhook', mode: fields.get('mode'), reason: fields.get('reason') })
          }}>
            <div className="sv-form-grid">
              <label className="phase-field">
                <span>Mock webhook mode</span>
                <select className="ui-input" name="mode" key={view.endpoint?.generation} defaultValue={view.endpoint?.mode ?? 'disabled'}>
                  <option value="disabled">Disabled</option>
                  {view.entitled && (
                    <>
                      <option value="mock-accept">Accept mock deliveries</option>
                      <option value="mock-retry">Retry mock deliveries</option>
                    </>
                  )}
                </select>
              </label>
              <Input id="webhook-mode-reason" name="reason" label="Webhook setting reason" required minLength={3} />
            </div>
            <div><Button type="submit" variant="primary" disabled={busy}>Save webhook mode</Button></div>
          </form>
          {view.entitled && view.endpoint?.mode && view.endpoint.mode !== 'disabled' && (
            <div>
              <Button type="button" disabled={busy} onClick={() => void act({ action: 'dispatch', secret: randomSecret(), reason: 'Manual isolated dispatch' })}>
                Run bounded mock dispatch
              </Button>
            </div>
          )}
          {view.events.length > 0 && (
            <ul>{view.events.map(item => <li key={item.id}>{item.id} · {item.status} · {item.attempts} attempts</li>)}</ul>
          )}
        </section>
      )}
    </div>
  )
}

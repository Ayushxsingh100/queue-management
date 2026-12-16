import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { KeyRound, ShieldAlert, ShieldCheck } from 'lucide-react'
import { Button, ConfirmDialog, Input, Message, ProductMark, Status } from './components'
import { call, describeError, signInWithPasskey, write } from './identity-client'
import { resetCapabilitiesCache, type RuntimeCapabilities } from './turnstile-client'

interface InvitationRow {
  id: string; audience: string; label: string; createdAt: number; expiresAt: number
  maxUses: number; usesCount: number; revokedAt: number | null
}

interface EvalSessionRow {
  sessionId: string; invitationId: string | null; role: string; label: string
  createdAt: number; expiresAt: number; revokedAt: number | null
}

export function EvaluationGateScreen({
  capabilities,
  restrictedNotice = false,
  onUpdated,
}: {
  capabilities?: RuntimeCapabilities
  restrictedNotice?: boolean
  onUpdated: () => void
}) {
  const [credentialMode, setCredentialMode] = useState<'invite' | 'operator'>('invite')
  const [secretInput, setSecretInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')

  async function openGate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const trimmed = secretInput.trim()
    if (!trimmed || busy) return
    setBusy(true); setError(''); setStatus('')
    try {
      if (credentialMode === 'operator') {
        await write('/evaluation/gate', {}, 'POST', { 'X-Evaluation-Access': trimmed })
      } else {
        await write('/evaluation/gate', { code: trimmed }, 'POST')
      }
      setSecretInput('')
      resetCapabilitiesCache()
      setStatus('Evaluation access session opened.')
      onUpdated()
    } catch (err) {
      setError(describeError(err))
    } finally {
      setBusy(false)
    }
  }

  async function endSession() {
    if (busy) return
    setBusy(true); setError(''); setStatus('')
    try {
      await call('/evaluation/gate', { method: 'DELETE' })
      resetCapabilitiesCache()
      setStatus('Evaluation access session ended and revoked on server.')
      onUpdated()
    } catch (err) {
      setError(describeError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="panel auth-panel grid gap-4" aria-labelledby="eval-gate-heading">
      <div className="grid gap-2">
        <div className="flex items-center justify-between gap-2">
          <ProductMark />
          <Status tone={capabilities?.invited ? 'success' : 'warning'}>
            {capabilities?.invited ? 'Session active' : 'Invitation required'}
          </Status>
        </div>
        <h1 className="phase-title mt-2" id="eval-gate-heading">Hosted synthetic evaluation access</h1>
        <p className="muted">
          {restrictedNotice
            ? 'This synthetic evaluation route is invitation-only. Open an evaluation session before accessing synthetic catalogues, bookings, passkeys, or tracking.'
            : 'Enter a maintainer-issued invitation code or operator access key. Sessions expire server-side and allow synthetic non-PII data only.'}
        </p>
      </div>

      {error && <p role="alert" className="phase-feedback">{error}</p>}
      {status && <p role="status" className="phase-feedback">{status}</p>}

      {capabilities?.invited ? (
        <div className="phase-form">
          <Message tone="success" title="Active evaluation session">
            <p role="status">
              Active evaluation session: <strong>{capabilities.role}</strong> ({capabilities.label ?? 'Invited tester'})
              {capabilities.expiresAt ? ` · expires ${new Date(capabilities.expiresAt).toLocaleString()}` : ''}
            </p>
          </Message>
          <div className="phase-actions">
            <a className="sv-button sv-button--primary" href="/auth">Passkey sign-in / signup</a>
            <a className="sv-button sv-button--secondary" href="/workspace">Business workspace</a>
            {capabilities.role === 'operator' && <a className="sv-button sv-button--secondary" href="/platform">Platform administration</a>}
            <Button type="button" variant="danger" disabled={busy} onClick={() => void endSession()}>End evaluation session</Button>
          </div>
        </div>
      ) : (
        <form className="phase-form" onSubmit={openGate} autoComplete="off">
          <fieldset className="grid gap-2">
            <legend className="text-sm font-medium mb-1">Access credential type</legend>
            <label className="theme-option">
              <input
                type="radio"
                name="evalCredentialMode"
                checked={credentialMode === 'invite'}
                onChange={() => setCredentialMode('invite')}
              />
              <span>Invitation code (tester or synthetic customer)</span>
            </label>
            <label className="theme-option">
              <input
                type="radio"
                name="evalCredentialMode"
                checked={credentialMode === 'operator'}
                onChange={() => setCredentialMode('operator')}
              />
              <span>Maintainer operator access key</span>
            </label>
          </fieldset>
          <Input
            id="eval-gate-credential"
            label={credentialMode === 'operator' ? 'Operator access key' : 'Invitation code'}
            type="password"
            value={secretInput}
            onChange={event => setSecretInput(event.target.value)}
            required
            minLength={16}
            maxLength={256}
          />
          <div>
            <Button variant="primary" type="submit" disabled={busy || !secretInput.trim()}>
              <KeyRound size={16} aria-hidden="true" />
              {busy ? 'Verifying invitation…' : 'Open evaluation access'}
            </Button>
          </div>
        </form>
      )}
    </section>
  )
}

export function EvaluationBootstrapPanel({ onBootstrapped }: { onBootstrapped: () => void }) {
  const [secret, setSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [needsReverify, setNeedsReverify] = useState(false)

  async function submitBootstrap(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!secret.trim() || busy) return
    setBusy(true); setMessage('')
    try {
      const res = await write<{ bootstrap: string; role: string; reverifyPasskey: boolean }>(
        '/evaluation/bootstrap',
        {},
        'POST',
        { 'X-Bootstrap-Authorization': secret.trim() },
      )
      setSecret('')
      setNeedsReverify(res.reverifyPasskey)
      resetCapabilitiesCache()
      setMessage('Platform bootstrap recorded. Re-verify your passkey below to activate operator authority.')
    } catch (err) {
      setMessage(describeError(err))
    } finally {
      setBusy(false)
    }
  }

  async function completeReverify() {
    if (busy) return
    setBusy(true); setMessage('')
    try {
      await signInWithPasskey()
      setNeedsReverify(false)
      setMessage('Operator passkey re-verified.')
      onBootstrapped()
    } catch (err) {
      setMessage(describeError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="panel grid gap-3" aria-labelledby="eval-bootstrap-heading">
      <div className="sv-section-head" style={{ marginBottom: 0 }}>
        <div>
          <h2 id="eval-bootstrap-heading" className="phase-section-heading">Hosted evaluation bootstrap</h2>
          <p className="muted text-sm mt-1">
            Requires a fresh <code>synthetic-platform-*</code> operator passkey session and an unexpired one-time bootstrap secret.
            Delete <code>EVALUATION_BOOTSTRAP_DIGEST</code> immediately after completion.
          </p>
        </div>
        <Status tone="warning"><ShieldCheck size={14} aria-hidden="true" /> One-time gate</Status>
      </div>
      {!needsReverify ? (
        <form className="phase-form" onSubmit={submitBootstrap} autoComplete="off">
          <Input
            id="bootstrap-secret"
            label="One-time bootstrap authorization"
            type="password"
            value={secret}
            onChange={event => setSecret(event.target.value)}
            required
            minLength={24}
            maxLength={256}
          />
          <div>
            <Button variant="primary" type="submit" disabled={busy || !secret.trim()}>
              {busy ? 'Submitting bootstrap…' : 'Complete platform bootstrap'}
            </Button>
          </div>
        </form>
      ) : (
        <div className="phase-actions">
          <Button variant="primary" type="button" disabled={busy} onClick={() => void completeReverify()}>
            Verify passkey to activate platform authority
          </Button>
        </div>
      )}
      {message && <p role="status" className="phase-feedback">{message}</p>}
    </section>
  )
}

export function EvaluationInvitationsPanel() {
  const [invitations, setInvitations] = useState<InvitationRow[]>([])
  const [sessions, setSessions] = useState<EvalSessionRow[]>([])
  const [issuedCode, setIssuedCode] = useState<{ code: string; label: string; audience: string; expiresAt: number }>()
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmRevokeAll, setConfirmRevokeAll] = useState(false)

  const refresh = useCallback(async () => {
    try {
      const data = await call<{ invitations: InvitationRow[]; sessions: EvalSessionRow[] }>('/evaluation/invitations')
      setInvitations(data.invitations)
      setSessions(data.sessions)
    } catch { /* panel remains dormant when caller lacks operator authority */ }
  }, [])

  useEffect(() => { void refresh() }, [refresh])

  async function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const form = event.currentTarget
    const f = new FormData(form)
    setBusy(true); setStatus(''); setIssuedCode(undefined)
    try {
      const created = await write<{ id: string; code: string; audience: string; label: string; expiresAt: number }>(
        '/evaluation/invitations',
        {
          audience: String(f.get('audience') ?? 'tester'),
          label: String(f.get('label') ?? '').trim(),
          ttlMinutes: Number(f.get('ttlMinutes') ?? 120),
          maxUses: Number(f.get('maxUses') ?? 1),
        },
      )
      setIssuedCode(created)
      form.reset()
      await refresh()
    } catch (err) {
      setStatus(describeError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="panel grid gap-4" aria-labelledby="eval-invitations-heading">
      <div className="sv-section-head" style={{ marginBottom: 0 }}>
        <div>
          <h2 id="eval-invitations-heading" className="phase-section-heading">Evaluation invitations and sessions</h2>
          <p className="muted text-sm mt-1">
            Synthetic operational rule: a <code>synthetic-*</code> business slug does not validate field contents. Keep all entered names, notes and contacts strictly fictional (<code>.invalid</code>).
          </p>
        </div>
      </div>
      {status && <p role="status" className="phase-feedback">{status}</p>}
      <form className="finance-form" onSubmit={issue}>
        <div className="sv-form-grid">
          <label className="phase-field">
            <span>Audience</span>
            <select name="audience" className="ui-input" defaultValue="tester">
              <option value="tester">Invited tester</option>
              <option value="customer">Synthetic customer</option>
              <option value="operator">Operator</option>
            </select>
          </label>
          <Input id="eval-invite-label" label="Tester or session label" name="label" required minLength={2} maxLength={80} />
          <Input id="eval-invite-ttl" label="Expiry (minutes)" name="ttlMinutes" type="number" min={1} max={10080} defaultValue={120} required />
          <Input id="eval-invite-uses" label="Maximum redemptions" name="maxUses" type="number" min={1} max={25} defaultValue={1} required />
        </div>
        <div><Button type="submit" variant="primary" disabled={busy}>Issue evaluation invitation</Button></div>
      </form>
      {issuedCode && (
        <p role="status" className="phase-secret">
          One-time invitation code for {issuedCode.label} ({issuedCode.audience}, expires {new Date(issuedCode.expiresAt).toLocaleString()}): <code>{issuedCode.code}</code>
        </p>
      )}
      {invitations.length > 0 && (
        <ul className="phase-rows" aria-label="Evaluation invitations">
          {invitations.map(inv => (
            <li key={inv.id}>
              <span>{inv.label} · {inv.audience} · uses {inv.usesCount}/{inv.maxUses}{inv.revokedAt ? ' · revoked' : ''}</span>
              {!inv.revokedAt && (
                <Button type="button" size="compact" variant="danger" disabled={busy} onClick={() => void (async () => {
                  setBusy(true)
                  try { await call('/evaluation/invitations/' + inv.id, { method: 'DELETE' }); await refresh() }
                  finally { setBusy(false) }
                })()}>Revoke invitation</Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {sessions.length > 0 && (
        <ul className="phase-rows" aria-label="Evaluation gate sessions">
          {sessions.map(sess => (
            <li key={sess.sessionId}>
              <span>{sess.label} · {sess.role}{sess.revokedAt ? ' · revoked' : ` · expires ${new Date(sess.expiresAt).toLocaleString()}`}</span>
              {!sess.revokedAt && (
                <Button type="button" size="compact" variant="danger" disabled={busy} onClick={() => void (async () => {
                  setBusy(true)
                  try { await call('/evaluation/sessions/' + sess.sessionId, { method: 'DELETE' }); await refresh() }
                  finally { setBusy(false) }
                })()}>Revoke session</Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="phase-actions">
        <Button type="button" variant="danger" disabled={busy} onClick={() => setConfirmRevokeAll(true)}>
          <ShieldAlert size={15} aria-hidden="true" /> Revoke all evaluation sessions
        </Button>
      </div>

      <ConfirmDialog
        open={confirmRevokeAll}
        onOpenChange={setConfirmRevokeAll}
        title="Revoke all active evaluation sessions?"
        description="This immediately closes active evaluation gate sessions, revokes open invitations, and terminates live queue WebSocket rooms."
        confirmLabel="Revoke all sessions"
        tone="danger"
        busy={busy}
        onConfirm={async () => {
          setBusy(true)
          try {
            const res = await write<{ revokedSessions: number; revokedInvitations: number }>('/evaluation/sessions/revoke-all', {})
            setStatus(`Revoked ${res.revokedSessions} active evaluation session(s) and ${res.revokedInvitations} open invitation(s).`)
            setConfirmRevokeAll(false)
            await refresh()
          } catch (err) {
            setStatus(describeError(err))
          } finally {
            setBusy(false)
          }
        }}
      />
    </section>
  )
}

import { useEffect, useState, type FormEvent } from 'react'
import { KeyRound, ShieldCheck, ShieldOff } from 'lucide-react'
import { Button, ConfirmDialog, Input, Message, ProductMark, SkeletonRows, Status } from './components'
import { call, describeError, registerPasskey, signInWithPasskey, supportsPasskeys, write } from './identity-client'
import { FamilyAppointments } from './family-appointments'

export function AuthScreen() {
  const [mode, setMode] = useState<'signin' | 'signup' | 'recover'>('signin')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const available = supportsPasskeys()

  useEffect(() => {
    document.title = (mode === 'signin' ? 'Sign in' : mode === 'signup' ? 'Create account' : 'Recover access') + ' · Samayvo Flow'
  }, [mode])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!available) return
    const fields = Object.fromEntries(new FormData(event.currentTarget))
    setBusy(true); setStatus('')
    try {
      if (mode === 'signin') await signInWithPasskey()
      else if (mode === 'signup') await registerPasskey('/auth/signup', fields)
      else {
        await registerPasskey('/auth/recover', fields)
        setMode('signin'); setStatus('Replacement passkey enrolled. Sign in with it to continue.')
        return
      }
      location.assign('/workspace')
    } catch (error) { setStatus(describeError(error)) }
    finally { setBusy(false) }
  }

  return (
    <section className="panel auth-panel grid gap-4" aria-labelledby="access-heading">
      <div className="grid gap-3">
        <ProductMark />
        <h1 className="phase-title" id="access-heading">
          {mode === 'signin' ? 'Sign in' : mode === 'signup' ? 'Create an account' : 'Recover access'}
        </h1>
        <p className="muted">
          {available
            ? 'Use a WebAuthn passkey to access your Samayvo Flow workspace. Passwords are never used.'
            : 'This browser or address does not support passkeys. Open the configured local address in a supported browser.'}
        </p>
      </div>

      {!available && (
        <Message tone="warning" title="Passkeys unavailable">
          Ensure you are using a secure context (HTTPS or localhost) in a WebAuthn-compatible browser.
        </Message>
      )}

      <form className="phase-form" onSubmit={submit} key={mode}>
        {mode !== 'signin' && (
          <Input label="Account handle" id="account-handle" name="loginName" required minLength={3} maxLength={32} autoComplete="username" />
        )}
        {mode === 'recover' && (
          <Input label="Recovery code" id="recovery-code" name="code" type="password" required maxLength={22} autoComplete="off" />
        )}
        <div>
          <Button variant="primary" type="submit" disabled={busy || !available}>
            <KeyRound size={16} aria-hidden="true" />
            {busy ? 'Waiting for passkey…'
              : mode === 'signin' ? 'Sign in with a passkey'
                : mode === 'signup' ? 'Create passkey account'
                  : 'Enroll replacement passkey'}
          </Button>
        </div>
      </form>

      {status && <p role="status" className="phase-feedback">{status}</p>}

      <div className="phase-actions pt-3 border-t" style={{ borderColor: 'var(--separator)' }}>
        {mode !== 'signin' && (
          <Button variant="quiet" onClick={() => { setMode('signin'); setStatus('') }}>Back to sign in</Button>
        )}
        {mode === 'signin' && (
          <>
            <Button variant="secondary" onClick={() => { setMode('signup'); setStatus('') }}>Create an account</Button>
            <Button variant="quiet" onClick={() => { setMode('recover'); setStatus('') }}>Recover access</Button>
          </>
        )}
      </div>
    </section>
  )
}

interface Account {
  loginName: string; currentSessionId: string; authAt: number
  credentials: { id: string; createdAt: number; deviceType: string }[]
  sessions: { id: string; authAt: number; expiresAt: number }[]
}

function time(value: number) { return new Date(value).toLocaleString() }

export function AccountScreen({ onSignOut }: { onSignOut: () => void }) {
  const [account, setAccount] = useState<Account>()
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [codes, setCodes] = useState<string[]>()
  const [confirm, setConfirm] = useState<'disable' | 'recovery' | undefined>()
  const [removePasskeyTarget, setRemovePasskeyTarget] = useState<{ id: string; label: string }>()

  useEffect(() => {
    let current = true
    void call<Account>('/account').then(value => { if (current) setAccount(value) })
      .catch(error => { if (current) setStatus(describeError(error)) })
    return () => { current = false }
  }, [])

  async function act(task: () => Promise<void>, success = '') {
    setStatus(''); setBusy(true)
    try { await task(); setStatus(success) }
    catch (error) { setStatus(describeError(error)) }
    finally { setBusy(false) }
  }

  const sync = async () => setAccount(await call<Account>('/account'))
  if (!account) return status ? <Message tone="danger">{status}</Message> : <SkeletonRows rows={4} />

  return (
    <div className="grid gap-4">
      <FamilyAppointments />
      <section className="panel grid gap-4">
        <div className="sv-section-head" style={{ marginBottom: 0 }}>
          <div>
            <h2 className="phase-section-heading">Passkeys</h2>
            <p className="muted text-sm">Signed in as <strong>{account.loginName}</strong>.</p>
          </div>
          <Status tone="success"><ShieldCheck size={14} aria-hidden="true" /> {account.credentials.length} active</Status>
        </div>
        <div className="phase-actions">
          <Button disabled={busy} onClick={() => void act(async () => { await signInWithPasskey(); await sync() }, 'Passkey verified.')}>
            Verify passkey again
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void act(async () => { await registerPasskey('/account/passkeys'); await sync() }, 'Passkey added.')}>
            Add passkey
          </Button>
        </div>
        <ul className="phase-rows">
          {account.credentials.map((passkey, index) => (
            <li key={passkey.id}>
              <span>Passkey {index + 1} · {passkey.deviceType} · added {time(passkey.createdAt)}</span>
              <Button
                size="compact"
                variant="danger"
                disabled={busy || account.credentials.length <= 1}
                onClick={() => setRemovePasskeyTarget({ id: passkey.id, label: `Passkey ${index + 1}` })}
              >
                Remove passkey {index + 1}
              </Button>
            </li>
          ))}
        </ul>
        {account.credentials.length === 1 && (
          <p className="muted text-sm">Add another passkey before removing your only passkey.</p>
        )}
      </section>

      <section className="panel grid gap-3">
        <div className="sv-section-head" style={{ marginBottom: 0 }}>
          <div>
            <h2 className="phase-section-heading">Recovery codes</h2>
            <p className="muted text-sm">Save codes offline. They appear once; losing all passkeys and recovery codes locks the account.</p>
          </div>
        </div>
        {confirm === 'recovery' ? (
          <div className="booking-notice">
            <p>Generating new recovery codes invalidates all unused previous recovery codes.</p>
            <div className="phase-actions mt-3">
              <Button variant="primary" disabled={busy} onClick={() => void act(async () => {
                const issued = await write<{ codes: string[] }>('/account/recovery-codes')
                setCodes(issued.codes); setConfirm(undefined)
              })}>Replace recovery codes</Button>
              <Button onClick={() => setConfirm(undefined)}>Cancel</Button>
            </div>
          </div>
        ) : (
          <div>
            <Button onClick={() => setConfirm('recovery')} disabled={busy}>Generate recovery codes</Button>
          </div>
        )}
        {codes && (
          <div className="phase-secret grid gap-3">
            <p><strong>One-time recovery codes</strong> — store these safely offline before closing:</p>
            <ul aria-label="New recovery codes" className="grid gap-1">
              {codes.map(code => <li key={code}><code>{code}</code></li>)}
            </ul>
            <div><Button size="compact" onClick={() => setCodes(undefined)}>Hide recovery codes</Button></div>
          </div>
        )}
      </section>

      <section className="panel grid gap-4">
        <div className="sv-section-head" style={{ marginBottom: 0 }}>
          <div>
            <h2 className="phase-section-heading">Active sessions</h2>
            <p className="muted text-sm">Revoking a session signs that browser out immediately.</p>
          </div>
        </div>
        <ul className="phase-rows">
          {account.sessions.map(session => (
            <li key={session.id}>
              <span>
                <strong>{session.id === account.currentSessionId ? 'This session' : 'Other session'}</strong> · authenticated {time(session.authAt)}
              </span>
              <Button size="compact" disabled={busy} onClick={() => void act(async () => {
                await call('/account/sessions/' + session.id, { method: 'DELETE' })
                if (session.id === account.currentSessionId) onSignOut()
                else await sync()
              }, 'Session revoked.')}>
                Revoke session
              </Button>
            </li>
          ))}
        </ul>
        <div className="phase-actions">
          <Button disabled={busy} onClick={() => void act(async () => { await write('/account/logout-all'); onSignOut() })}>
            Sign out everywhere
          </Button>
          <Button variant="danger" disabled={busy} onClick={() => setConfirm('disable')}>
            <ShieldOff size={15} aria-hidden="true" /> Deactivate account
          </Button>
        </div>
        {confirm === 'disable' && (
          <div className="booking-notice">
            <p>Deactivation ends all sessions permanently. Transfer any sole business ownership first.</p>
            <div className="phase-actions mt-3">
              <Button variant="danger" disabled={busy} onClick={() => void act(async () => { await write('/account/deactivate'); onSignOut() })}>
                Confirm deactivation
              </Button>
              <Button onClick={() => setConfirm(undefined)}>Cancel</Button>
            </div>
          </div>
        )}
      </section>

      {status && <p className="phase-feedback" role="status">{status}</p>}

      {removePasskeyTarget && (
        <ConfirmDialog
          open
          onOpenChange={open => { if (!open) setRemovePasskeyTarget(undefined) }}
          title={`Remove ${removePasskeyTarget.label}?`}
          description="Removing a passkey signs out all active sessions across devices."
          confirmLabel="Remove passkey"
          tone="danger"
          busy={busy}
          onConfirm={async () => {
            await act(async () => {
              await call('/account/passkeys/' + removePasskeyTarget.id, { method: 'DELETE' })
              setRemovePasskeyTarget(undefined)
              onSignOut()
            })
          }}
        />
      )}
    </div>
  )
}

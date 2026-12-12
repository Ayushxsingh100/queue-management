import { useEffect, useState, type FormEvent } from 'react'
import { Button, Input } from './components'
import { call, describeError, registerPasskey, signInWithPasskey, supportsPasskeys, write } from './identity-client'

export function AuthScreen() {
  const [mode, setMode] = useState<'signin' | 'signup' | 'recover'>('signin')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const available = supportsPasskeys()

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
    <section className="panel auth-panel" aria-labelledby="access-heading">
      <h1 className="phase-title" id="access-heading">{mode === 'signin' ? 'Sign in' : mode === 'signup' ? 'Create an account' : 'Recover access'}</h1>
      <p className="muted mt-3">{available ? 'Use a passkey to access your workspace.' : 'This browser or address does not support passkeys. Open the configured local address in a supported browser.'}</p>
      <form className="phase-form" onSubmit={submit} key={mode}>
        {mode !== 'signin' && <Input label="Account handle" id="account-handle" name="loginName" required minLength={3} maxLength={32} autoComplete="username" />}
        {mode === 'recover' && <Input label="Recovery code" id="recovery-code" name="code" type="password" required maxLength={22} autoComplete="off" />}
        <Button disabled={busy || !available}>{busy ? 'Waiting for passkey…' : mode === 'signin' ? 'Sign in with a passkey'
          : mode === 'signup' ? 'Create passkey account' : 'Enroll replacement passkey'}</Button>
      </form>
      <p role="status" className="phase-feedback">{status}</p>
      <div className="phase-actions">
        {mode !== 'signin' && <Button onClick={() => { setMode('signin'); setStatus('') }}>Back to sign in</Button>}
        {mode === 'signin' && <>
          <Button onClick={() => { setMode('signup'); setStatus('') }}>Create an account</Button>
          <Button onClick={() => { setMode('recover'); setStatus('') }}>Recover access</Button>
        </>}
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
  if (!account) return <p role="status">{status || 'Loading account…'}</p>
  return (
    <>
      <section className="panel">
        <h2 className="phase-section-heading">Account security</h2>
        <p className="muted mt-2">Signed in as {account.loginName}.</p>
        <div className="phase-actions mt-4">
          <Button disabled={busy} onClick={() => void act(async () => { await signInWithPasskey(); await sync() }, 'Passkey verified.')}>Verify passkey again</Button>
          <Button disabled={busy} onClick={() => void act(async () => { await registerPasskey('/account/passkeys'); await sync() }, 'Passkey added.')}>Add passkey</Button>
        </div>
        <ul className="phase-rows mt-4">
          {account.credentials.map((passkey, index) => (
            <li key={passkey.id}><span>Passkey {index + 1} · {time(passkey.createdAt)}</span>
              <Button disabled={busy || account.credentials.length <= 1} onClick={() => void act(async () => {
                if (!window.confirm('Remove this passkey and sign out all sessions?')) return
                await call('/account/passkeys/' + passkey.id, { method: 'DELETE' }); onSignOut()
              })}>Remove passkey {index + 1}</Button></li>
          ))}
        </ul>
        {account.credentials.length === 1 && <p className="muted mt-2 text-sm">Add another passkey before removing your only passkey.</p>}
      </section>
      <section className="panel">
        <h2 className="phase-section-heading">Recovery codes</h2>
        <p className="muted mt-2">Save the codes offline. They appear once. Losing all passkeys and recovery codes can permanently lock the account.</p>
        {confirm === 'recovery' ? (
          <div className="phase-actions mt-4">
            <Button disabled={busy} onClick={() => void act(async () => {
              const issued = await write<{ codes: string[] }>('/account/recovery-codes')
              setCodes(issued.codes); setConfirm(undefined)
            })}>Replace recovery codes</Button>
            <Button onClick={() => setConfirm(undefined)}>Cancel</Button>
          </div>
        ) : <Button className="mt-4" onClick={() => setConfirm('recovery')} disabled={busy}>Generate recovery codes</Button>}
        {codes && <div className="phase-secret mt-4">
          <ul aria-label="New recovery codes">{codes.map(code => <li key={code}><code>{code}</code></li>)}</ul>
          <Button onClick={() => setCodes(undefined)}>Hide recovery codes</Button>
        </div>}
      </section>
      <section className="panel">
        <h2 className="phase-section-heading">Sessions</h2>
        <ul className="phase-rows mt-4">
          {account.sessions.map(session => (
            <li key={session.id}><span>{session.id === account.currentSessionId ? 'This session' : 'Other session'} · {time(session.authAt)}</span>
              <Button disabled={busy} onClick={() => void act(async () => {
                await call('/account/sessions/' + session.id, { method: 'DELETE' })
                if (session.id === account.currentSessionId) onSignOut()
                else await sync()
              }, 'Session revoked.')}>Revoke session</Button></li>
          ))}
        </ul>
        <div className="phase-actions mt-4">
          <Button disabled={busy} onClick={() => void act(async () => { await write('/account/logout-all'); onSignOut() })}>Sign out everywhere</Button>
          <Button disabled={busy} onClick={() => setConfirm('disable')}>Deactivate account</Button>
        </div>
        {confirm === 'disable' && <div className="phase-actions mt-4">
          <p>Deactivation ends all sessions. Transfer any sole ownership first.</p>
          <Button disabled={busy} onClick={() => void act(async () => { await write('/account/deactivate'); onSignOut() })}>Confirm deactivation</Button>
          <Button onClick={() => setConfirm(undefined)}>Cancel</Button>
        </div>}
      </section>
      <p className="phase-feedback" role="status">{status}</p>
    </>
  )
}

import { useCallback, useEffect, useRef, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { Button, Message } from './components'
import {
  cancelActiveChallenge,
  completeActiveChallenge,
  loadTurnstileScript,
  subscribeChallenges,
  type ChallengeRequest,
} from './turnstile-client'

type WidgetState = 'loading' | 'ready' | 'expired' | 'error' | 'network-error'

const actionDescriptions: Readonly<Record<string, string>> = {
  enroll: 'Account creation verification',
  'sign-in': 'Passkey sign-in verification',
  recover: 'Account recovery verification',
  onboard: 'Synthetic workspace setup verification',
  reserve: 'Appointment booking verification',
  'walk-in': 'Walk-in queue check-in verification',
  slots: 'Slot availability check verification',
  track: 'Private guest pass verification',
  waitlist: 'Waitlist request verification',
  'public-estimate': 'Public wait estimate verification',
}

export function TurnstileAdmissionHost() {
  const [challenge, setChallenge] = useState<ChallengeRequest>()
  const [status, setStatus] = useState<WidgetState>('loading')
  const [detail, setDetail] = useState('')
  const [attempt, setAttempt] = useState(0)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const widgetIdRef = useRef<string | undefined>(undefined)
  const priorFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => subscribeChallenges(next => {
    setChallenge(next)
    setStatus('loading')
    setDetail('')
    setAttempt(n => n + 1)
  }), [])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (challenge) {
      priorFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      if (!dialog.open) dialog.showModal()
    } else if (dialog.open) {
      dialog.close()
      priorFocusRef.current?.focus()
      priorFocusRef.current = null
    }
  }, [challenge])

  useEffect(() => {
    if (!challenge) return
    let active = true
    const currentId = challenge.id

    function removeWidget() {
      if (widgetIdRef.current !== undefined && window.turnstile) {
        try { window.turnstile.remove(widgetIdRef.current) } catch { /* ignore cleanup race */ }
        widgetIdRef.current = undefined
      }
      if (containerRef.current) containerRef.current.replaceChildren()
    }

    async function mount() {
      setStatus('loading')
      setDetail('Loading Cloudflare Turnstile verification check…')
      try {
        const turnstile = await loadTurnstileScript()
        if (!active || !containerRef.current) return
        removeWidget()
        setStatus('ready')
        setDetail('Complete the verification check below to continue.')
        widgetIdRef.current = turnstile.render(containerRef.current, {
          sitekey: challenge!.siteKey,
          action: challenge!.action,
          callback(token: string) {
            if (!active) return
            removeWidget()
            completeActiveChallenge(currentId, token)
          },
          'expired-callback'() {
            if (!active) return
            setStatus('expired')
            setDetail('Verification check expired before submission. Retry to issue a fresh check.')
          },
          'error-callback'(code?: string) {
            if (!active) return
            setStatus('error')
            setDetail(code ? `Verification widget reported an error (${code}). Retry or cancel.` : 'Verification widget failed. Retry or cancel.')
          },
          'timeout-callback'() {
            if (!active) return
            setStatus('error')
            setDetail('Verification check timed out. Retry to obtain a fresh check.')
          },
        })
      } catch (err) {
        if (!active) return
        setStatus('network-error')
        setDetail(err instanceof Error ? err.message : 'Network error loading verification check.')
      }
    }

    void mount()
    return () => {
      active = false
      removeWidget()
    }
  }, [challenge, attempt])

  function handleRetry() {
    if (!challenge) return
    if (status === 'expired' || status === 'error') {
      if (widgetIdRef.current !== undefined && window.turnstile) {
        try {
          setStatus('ready')
          setDetail('Retrying verification check…')
          window.turnstile.reset(widgetIdRef.current)
          return
        } catch { /* fall back to clean remount */ }
      }
    }
    setAttempt(n => n + 1)
  }

  const handleCancel = useCallback(() => {
    if (!challenge) return
    if (widgetIdRef.current !== undefined && window.turnstile) {
      try { window.turnstile.remove(widgetIdRef.current) } catch { /* ignore cleanup */ }
      widgetIdRef.current = undefined
    }
    cancelActiveChallenge(challenge.id)
  }, [challenge])

  return (
    <dialog
      ref={dialogRef}
      className="turnstile-dialog"
      aria-labelledby="turnstile-dialog-title"
      aria-describedby="turnstile-dialog-description"
      onCancel={event => {
        event.preventDefault()
        handleCancel()
      }}
    >
      <div className="flex items-center gap-2">
        <ShieldCheck size={20} aria-hidden="true" />
        <h2 id="turnstile-dialog-title" className="text-lg font-semibold">Security verification</h2>
      </div>
      <p id="turnstile-dialog-description" className="muted mt-2 text-sm">
        {challenge ? `${actionDescriptions[challenge.action] ?? 'Action verification'} (${challenge.action}). Each verification check is single-use.` : ''}
      </p>
      <div className="mt-4">
        {status === 'loading' && <p role="status" className="text-sm">{detail}</p>}
        {status === 'ready' && <p role="status" className="muted text-sm">{detail}</p>}
        {(status === 'expired' || status === 'error' || status === 'network-error') && (
          <Message tone="danger">{detail}</Message>
        )}
        <div ref={containerRef} className="mt-4" data-turnstile-container={challenge?.action ?? ''} />
      </div>
      <div className="dialog-actions mt-5">
        {(status === 'expired' || status === 'error' || status === 'network-error') && (
          <Button type="button" variant="primary" onClick={handleRetry}>Retry verification</Button>
        )}
        <Button type="button" onClick={handleCancel}>Cancel verification</Button>
      </div>
    </dialog>
  )
}

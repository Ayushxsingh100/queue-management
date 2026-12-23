import type { AdmissionAction } from '../api/public-admission'

export interface RuntimeCapabilities {
  identity: boolean
  mode?: 'local' | 'candidate' | 'evaluation'
  closed?: boolean
  invitationRequired?: boolean
  invited?: boolean
  role?: 'operator' | 'tester' | 'customer' | null
  label?: string | null
  expiresAt?: number | null
  turnstileSiteKey?: string | null
  bootstrapEnabled?: boolean
}

export interface TurnstileRenderOptions {
  sitekey: string
  action?: string
  callback?: (token: string) => void
  'expired-callback'?: () => void
  'error-callback'?: (code?: string) => void
  'timeout-callback'?: () => void
}

export interface TurnstileApi {
  render(container: HTMLElement | string, options: TurnstileRenderOptions): string
  reset(widgetId?: string): void
  remove(widgetId?: string): void
  getResponse(widgetId?: string): string | undefined
}

declare global {
  interface Window {
    turnstile?: TurnstileApi
  }
}

export interface ChallengeRequest {
  id: number
  action: AdmissionAction
  siteKey: string
  resolve: (token: string) => void
  reject: (reason: Error) => void
}

type Listener = (current: ChallengeRequest | undefined) => void

export const TURNSTILE_SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'

let cachedCaps: Promise<RuntimeCapabilities> | undefined
let scriptPromise: Promise<TurnstileApi> | undefined
let nextChallengeId = 1
let activeRequest: ChallengeRequest | undefined
const queue: ChallengeRequest[] = []
const listeners = new Set<Listener>()

function notify() {
  for (const listener of listeners) listener(activeRequest)
}

function advanceQueue() {
  if (activeRequest || queue.length === 0) {
    notify()
    return
  }
  activeRequest = queue.shift()
  notify()
}

export function subscribeChallenges(listener: Listener): () => void {
  listeners.add(listener)
  listener(activeRequest)
  return () => { listeners.delete(listener) }
}

export function completeActiveChallenge(id: number, token: string) {
  if (!activeRequest || activeRequest.id !== id) return
  const current = activeRequest
  activeRequest = undefined
  advanceQueue()
  current.resolve(token)
}

export function cancelActiveChallenge(id: number, message = 'Verification was cancelled before completion.') {
  if (!activeRequest || activeRequest.id !== id) return
  const current = activeRequest
  activeRequest = undefined
  advanceQueue()
  current.reject(new Error(message))
}

export function loadTurnstileScript(): Promise<TurnstileApi> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.reject(new Error('Verification requires a browser environment.'))
  }
  if (window.turnstile) return Promise.resolve(window.turnstile)
  if (scriptPromise) return scriptPromise

  scriptPromise = new Promise<TurnstileApi>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${TURNSTILE_SCRIPT_SRC}"]`)
    const script = existing ?? document.createElement('script')
    const cleanup = () => {
      script.removeEventListener('load', onLoad)
      script.removeEventListener('error', onError)
    }
    const fail = (reason: string) => {
      cleanup()
      if (!existing && script.parentNode) script.parentNode.removeChild(script)
      scriptPromise = undefined
      reject(new Error(reason))
    }
    const timer = window.setTimeout(() => fail('Verification script timed out.'), 10_000)
    const onLoad = () => {
      window.clearTimeout(timer)
      cleanup()
      if (window.turnstile) resolve(window.turnstile)
      else fail('Verification widget API failed to initialize.')
    }
    const onError = () => {
      window.clearTimeout(timer)
      fail('Network failure loading Cloudflare Turnstile.')
    }
    script.addEventListener('load', onLoad)
    script.addEventListener('error', onError)
    if (!existing) {
      script.src = TURNSTILE_SCRIPT_SRC
      script.async = true
      script.defer = true
      document.head.appendChild(script)
    } else if (window.turnstile) {
      window.clearTimeout(timer)
      cleanup()
      resolve(window.turnstile)
    }
  })

  return scriptPromise
}

export function resetCapabilitiesCache() {
  cachedCaps = undefined
}

export async function getRuntimeCapabilities(forceRefresh = false): Promise<RuntimeCapabilities> {
  if (!forceRefresh && cachedCaps) return cachedCaps
  cachedCaps = fetch('/api/v2/capabilities', { credentials: 'same-origin', cache: 'no-store' })
    .then(async res => {
      if (!res.ok) return { identity: false }
      return (await res.json()) as RuntimeCapabilities
    })
    .catch(() => ({ identity: false }))
  return cachedCaps
}

export function requestAdmissionToken(action: AdmissionAction, siteKey: string): Promise<string> {
  if (listeners.size === 0) {
    return Promise.reject(new Error('Verification widget host is unavailable.'))
  }
  return new Promise<string>((resolve, reject) => {
    queue.push({ id: nextChallengeId++, action, siteKey, resolve, reject })
    advanceQueue()
  })
}

/** Infer the authoritative server admission action for every admission-checked endpoint. */
export function inferAdmissionAction(
  path: string,
  method = 'GET',
  headers?: HeadersInit,
): AdmissionAction | undefined {
  const normalizedPath = path.split('?')[0] ?? path
  const upperMethod = method.toUpperCase()

  if (upperMethod === 'POST' && /^\/auth\/signup\/(options|verify)$/.test(normalizedPath)) return 'enroll'
  if (upperMethod === 'POST' && /^\/auth\/signin\/(options|verify)$/.test(normalizedPath)) return 'sign-in'
  if (upperMethod === 'POST' && /^\/auth\/recover\/(options|verify)$/.test(normalizedPath)) return 'recover'
  if (upperMethod === 'POST' && normalizedPath === '/workspaces') return 'onboard'
  if (upperMethod === 'POST' && /^\/guest-access\/(appointment|queue)\/[^/]+\/(issue|exchange)$/.test(normalizedPath)) return 'track'

  if (upperMethod === 'GET' && /^\/public\/[^/]+\/booking\/slots$/.test(normalizedPath)) return 'slots'
  if (upperMethod === 'POST' && /^\/public\/[^/]+\/booking\/conversation(?:\/[^/]+)?$/.test(normalizedPath)) return 'slots'
  if (upperMethod === 'POST' && /^\/public\/[^/]+\/booking\/(appointments|series)$/.test(normalizedPath)) return 'reserve'
  if (upperMethod === 'POST' && /^\/public\/[^/]+\/booking\/waitlist$/.test(normalizedPath)) return 'waitlist'
  if (upperMethod === 'POST' && /^\/public\/[^/]+\/walk-in$/.test(normalizedPath)) return 'walk-in'

  if (upperMethod === 'GET' && /^\/guest\/waitlist\/[^/]+$/.test(normalizedPath)) return 'track'
  if (upperMethod === 'POST' && /^\/guest\/waitlist\/[^/]+(\/withdraw)?$/.test(normalizedPath)) return 'waitlist'

  if (upperMethod === 'GET' && /^\/guest\/queue\/[^/]+(\/details)?$/.test(normalizedPath)) return 'track'
  if (upperMethod === 'POST' && /^\/guest\/queue\/[^/]+\/feedback$/.test(normalizedPath)) return 'track'

  if (upperMethod === 'GET' && /^\/public\/[^/]+\/waiting\/[^/]+$/.test(normalizedPath)) {
    const hdrs = new Headers(headers)
    if (hdrs.get('X-Public-Wait-Estimate') === '1') return 'public-estimate'
  }
  return undefined
}

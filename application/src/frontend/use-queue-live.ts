import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiFailure, call } from './identity-client'
import { subscriptionEndedCode, subscriptionRefreshCode } from '../contracts/realtime'

interface Cursor { epoch: string; version: number; laneId?: string }
type Connection = 'connecting' | 'live' | 'fallback' | 'paused'
interface View<T> {
  endpoint: string; key?: string; data?: T; error?: unknown; loading: boolean; connection: Connection
}
const SECOND = 1000
const DEBOUNCE = 240
const RECONCILE = 120 * SECOND
const POLL = 25 * SECOND
const SOCKET_TIMEOUT = 8 * SECOND
const MAX_RETRIES = 8
const MAX_POLLS = 10
const jitter = (duration: number) => duration * (.8 + Math.random() * .4)

function invalidation(value: unknown): Cursor | undefined {
  if (typeof value !== 'string' || value.length > 1200) return undefined
  try {
    const frame = JSON.parse(value) as { kind?: string; cursor?: { restoreEpoch?: unknown; eventVersion?: unknown } }
    const epoch = frame.cursor?.restoreEpoch
    const version = frame.cursor?.eventVersion
    if (frame.kind === 'invalidate' && typeof epoch === 'string' && epoch.length > 0 && epoch.length <= 100 &&
      typeof version === 'number' && Number.isSafeInteger(version) && version >= 0) return { epoch, version }
  } catch { /* A malformed frame never alters the snapshot. */ }
  return undefined
}

function newer(cursor: Cursor, current?: Cursor) {
  return !current || cursor.epoch !== current.epoch || cursor.version > current.version
}

export function useQueueLive<T extends Cursor>(
  endpoint: string,
  key?: string,
  enabled = true,
  publicEstimate = false,
  liveOptions?: { livePath?: string; cookieAuth?: boolean },
) {
  const livePath = liveOptions?.livePath
  const cookieAuth = liveOptions?.cookieAuth ?? false
  const [view, setView] = useState<View<T>>({ endpoint, key, loading: enabled, connection: 'connecting' })
  const requestRefresh = useRef<() => void>(() => undefined)
  const refresh = useCallback(() => requestRefresh.current(), [])

  useEffect(() => {
    const initial: View<T> = { endpoint, key, loading: enabled, connection: 'connecting' }
    setView(initial)
    if (!enabled) return

    const lifetime = new AbortController()
    const active = () => !lifetime.signal.aborted
    const visible = () => document.visibilityState !== 'hidden'
    let terminal = false
    let cursor: Cursor | undefined
    let pending: Cursor | undefined
    let inFlight = false
    let refreshAfter = false
    let estimatePaused = false
    let socket: WebSocket | undefined
    let openedAt = 0
    let attempts = 0
    let polls = 0
    let debounce: number | undefined
    let cadence: number | undefined
    let cadenceLive = false
    let reconnect: number | undefined
    let openDeadline: number | undefined

    function update(change: Partial<View<T>>) {
      if (active()) setView(current => current.endpoint === endpoint && current.key === key ? { ...current, ...change } : current)
    }

    function disconnect() {
      const previous = socket
      socket = undefined
      window.clearTimeout(openDeadline)
      previous?.close()
    }

    function setCadence() {
      if (!active() || terminal || !visible() || !navigator.onLine) return
      const live = typeof WebSocket !== 'undefined' && socket?.readyState === WebSocket.OPEN
      if (cadence !== undefined && live === cadenceLive) return
      window.clearTimeout(cadence)
      cadence = undefined
      if (!live && polls >= MAX_POLLS) return
      cadenceLive = live
      cadence = window.setTimeout(() => {
        cadence = undefined
        if (!live) polls += 1
        void load()
      }, jitter(live ? RECONCILE : POLL))
    }

    async function load() {
      if (!active()) return
      if (inFlight) { refreshAfter = true; return }
      inFlight = true
      window.clearTimeout(debounce)
      debounce = undefined
      pending = undefined
      const options: RequestInit = { signal: lifetime.signal }
      if (key) options.headers = { 'X-Queue-Key': key }
      if (publicEstimate && !estimatePaused) options.headers = { 'X-Public-Wait-Estimate': '1' }
      try {
        const data = await call<T>(endpoint, options)
        if (!active()) return
        const changedRoom = Boolean((key || cookieAuth) && cursor && (cursor.epoch !== data.epoch || (data.laneId && cursor.laneId && cursor.laneId !== data.laneId)))
        cursor = data
        update({ data, error: undefined, loading: false })
        if (changedRoom) {
          disconnect()
          attempts = 0
          connect()
        }
      } catch (error) {
        if (!active()) return
        if (publicEstimate && !estimatePaused && error instanceof ApiFailure && error.status === 499) {
          estimatePaused = true
          try {
            const fallbackData = await call<T>(endpoint, { signal: lifetime.signal })
            if (!active()) return
            cursor = fallbackData
            update({ data: fallbackData, error: undefined, loading: false })
            return
          } catch (innerError) {
            update({ error: innerError, loading: false })
            return
          }
        }
        if (error instanceof ApiFailure && [401, 403, 404].includes(error.status)) {
          terminal = true
          disconnect()
          window.clearTimeout(reconnect)
          window.clearTimeout(cadence)
          cadence = undefined
          update({ data: undefined, error, loading: false, connection: 'paused' })
        } else update({ error, loading: false })
      } finally {
        inFlight = false
        if (active() && !terminal) {
          if (refreshAfter || (pending && newer(pending, cursor))) scheduleLoad()
          refreshAfter = false
          setCadence()
        }
      }
    }

    function scheduleLoad() {
      if (debounce !== undefined || !visible() || terminal) return
      debounce = window.setTimeout(() => void load(), DEBOUNCE)
    }

    function degraded() {
      if (terminal || !active() || !visible()) return
      update({ connection: 'fallback' })
      setCadence()
      window.clearTimeout(reconnect)
      if (attempts >= MAX_RETRIES) return
      const delay = Math.min(30 * SECOND, SECOND * 2 ** Math.min(attempts, 5))
      attempts += 1
      reconnect = window.setTimeout(connect, jitter(delay))
    }

    function connect() {
      if (terminal || !active() || !visible() || !navigator.onLine || socket) return
      if (typeof WebSocket === 'undefined') {
        update({ connection: 'fallback' })
        setCadence()
        return
      }
      const url = new URL('/api/v2' + (livePath ?? (endpoint + '/live')), location.origin)
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      let next: WebSocket
      try {
        next = new WebSocket(url, key && !cookieAuth ? ['queue-v1', 'pass.' + key] : ['queue-v1'])
      } catch {
        degraded()
        return
      }
      socket = next
      openedAt = 0
      openDeadline = window.setTimeout(() => {
        if (socket === next) { disconnect(); degraded() }
      }, SOCKET_TIMEOUT)
      next.addEventListener('open', () => {
        if (socket !== next || !active()) return
        window.clearTimeout(openDeadline)
        openedAt = Date.now()
        update({ connection: 'live' })
        scheduleLoad()
        setCadence()
      })
      next.addEventListener('message', event => {
        if (socket !== next || !active()) return
        const incoming = invalidation(event.data)
        if (incoming && newer(incoming, cursor)) {
          if (newer(incoming, pending)) pending = incoming
          scheduleLoad()
        }
      })
      next.addEventListener('close', event => {
        if (socket !== next || !active()) return
        socket = undefined
        window.clearTimeout(openDeadline)
        if (event.code === subscriptionEndedCode) {
          terminal = true
          window.clearTimeout(cadence)
          cadence = undefined
          update({ connection: 'paused' })
          void load()
          return
        }
        // A server-directed scope refresh must not wait for visibility or the polling cadence.
        if (event.code === subscriptionRefreshCode) void load()
        if (openedAt && Date.now() - openedAt >= 15 * SECOND) { attempts = 0; polls = 0 }
        degraded()
      })
      next.addEventListener('error', () => {
        if (socket === next) { disconnect(); degraded() }
      })
    }

    function foreground() {
      if (!visible()) {
        disconnect()
        window.clearTimeout(cadence)
        cadence = undefined
        window.clearTimeout(reconnect)
        window.clearTimeout(debounce)
        debounce = undefined
        update({ connection: 'paused' })
      } else if (!terminal) {
        attempts = 0
        polls = 0
        update({ connection: 'connecting' })
        scheduleLoad()
        connect()
        setCadence()
      }
    }

    function networkDown() {
      disconnect()
      window.clearTimeout(cadence)
      cadence = undefined
      window.clearTimeout(reconnect)
      update({ connection: 'fallback' })
    }

    requestRefresh.current = () => {
      estimatePaused = false
      if (terminal || attempts >= MAX_RETRIES) {
        terminal = false
        attempts = 0
        polls = 0
        connect()
      }
      void load()
    }
    void load()
    if (visible()) connect()
    else update({ connection: 'paused' })
    document.addEventListener('visibilitychange', foreground)
    window.addEventListener('online', foreground)
    window.addEventListener('offline', networkDown)
    return () => {
      lifetime.abort()
      requestRefresh.current = () => undefined
      document.removeEventListener('visibilitychange', foreground)
      window.removeEventListener('online', foreground)
      window.removeEventListener('offline', networkDown)
      disconnect()
      window.clearTimeout(cadence)
      window.clearTimeout(reconnect)
      window.clearTimeout(debounce)
    }
  }, [endpoint, key, enabled, publicEstimate, livePath, cookieAuth])

  const current = view.endpoint === endpoint && view.key === key ? view : undefined
  return { data: current?.data, error: current?.error, loading: current?.loading ?? enabled,
    connection: current?.connection ?? 'connecting', refresh }
}

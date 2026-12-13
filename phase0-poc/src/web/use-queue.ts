import { useEffect, useState } from 'react'
import { invalidationVersion, type Snapshot } from '../protocol'

const path = '/api/branches/north'

export function useQueue(active: boolean) {
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [connection, setConnection] = useState('Disconnected')
  const [stale, setStale] = useState(false)

  useEffect(() => {
    if (!active) return
    const abort = new AbortController()
    let socket: WebSocket | undefined
    let reconnectTimer: number | undefined
    let retryDelay = 1_000
    let knownVersion = -1
    let requestedVersion = -1
    let requestActive = false
    let refreshAgain = false

    async function refresh() {
      if (requestActive) {
        refreshAgain = true
        return
      }
      requestActive = true
      try {
        const response = await fetch(path + '/queue', { signal: abort.signal, cache: 'no-store' })
        if (!response.ok) throw new Error('Snapshot unavailable')
        const next: Snapshot = await response.json()
        if (!abort.signal.aborted && next.version >= knownVersion) {
          knownVersion = next.version
          setSnapshot(next)
          setStale(socket?.readyState !== WebSocket.OPEN || knownVersion < requestedVersion)
        }
      } catch {
        if (!abort.signal.aborted) setStale(true)
      } finally {
        requestActive = false
        if (refreshAgain && !abort.signal.aborted) {
          refreshAgain = false
          void refresh()
        }
      }
    }

    function connect() {
      if (abort.signal.aborted || !navigator.onLine || socket) return
      const url = new URL(path + '/socket', location.origin)
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
      const current = new WebSocket(url)
      socket = current
      current.onopen = () => {
        if (socket !== current) return
        retryDelay = 1_000
        setConnection('Live')
        void refresh()
      }
      current.onmessage = (event) => {
        if (socket !== current) return
        const version = invalidationVersion(event.data)
        if (version === undefined || version <= Math.max(knownVersion, requestedVersion)) return
        requestedVersion = version
        setStale(true)
        void refresh()
      }
      current.onclose = () => {
        if (abort.signal.aborted || socket !== current) return
        socket = undefined
        setConnection('Reconnecting')
        setStale(true)
        reconnectTimer = window.setTimeout(connect, retryDelay)
        retryDelay = Math.min(15_000, retryDelay * 2)
      }
    }

    function offline() {
      window.clearTimeout(reconnectTimer)
      const previous = socket
      socket = undefined
      previous?.close()
      setConnection('Reconnecting')
      setStale(true)
    }

    window.addEventListener('offline', offline)
    window.addEventListener('online', connect)
    void refresh()
    if (navigator.onLine) connect()
    else offline()
    const reconciliation = window.setInterval(() => void refresh(), 60_000)

    return () => {
      abort.abort()
      window.removeEventListener('offline', offline)
      window.removeEventListener('online', connect)
      socket?.close()
      window.clearTimeout(reconnectTimer)
      window.clearInterval(reconciliation)
    }
  }, [active])

  return { snapshot, connection, stale }
}

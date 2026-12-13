export function registerQueueOffline(): void {
  if (import.meta.env.DEV || !window.isSecureContext || !('serviceWorker' in navigator)) return
  // Optional installation cannot prevent access to the web app.
  void navigator.serviceWorker.register('/queue-sw.js', { scope: '/', updateViaCache: 'none' }).catch(() => undefined)
}

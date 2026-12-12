export type Snapshot = { version: number; tokens: number[] }

export function invalidationVersion(data: unknown): number | undefined {
  if (typeof data !== 'string') return
  try {
    const message = JSON.parse(data)
    if (message?.type === 'invalidate' && Number.isSafeInteger(message.version) && message.version >= 0) {
      return message.version
    }
  } catch {
    // An unrecognized message cannot change client state.
  }
}

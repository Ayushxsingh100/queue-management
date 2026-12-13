export type LocalDelivery = 'record' | 'retry'
export type LocalNotification = Readonly<{ event: string; deliveryKey: string }>

export interface LocalNotificationTransport {
  evaluate(notification: LocalNotification): LocalDelivery
}

export const inAppTransport: LocalNotificationTransport = { evaluate: () => 'record' }

export function deliveryUpdate(outcome: LocalDelivery, previousAttempts: number, now: number) {
  const attempts = previousAttempts + 1
  if (outcome === 'record') return { state: 'recorded', attempts, dueAt: now } as const
  if (attempts >= 3) return { state: 'failed', attempts, dueAt: now } as const
  return { state: 'pending', attempts, dueAt: now + 60_000 * 2 ** (attempts - 1) } as const
}

export interface EmailMessage {
  readonly key: string
  readonly recipient: string
  readonly subject: string
  readonly text: string
}

export interface EmailTransport {
  send(message: EmailMessage): Promise<'captured' | 'retry'>
}

export class LocalEmailCapture implements EmailTransport {
  readonly captured = new Map<string, EmailMessage>()

  async send(message: EmailMessage) {
    if (!/^[^@\s]+@[^@\s]+\.invalid$/.test(message.recipient)) return 'retry' as const
    if (this.captured.has(message.key)) return 'captured' as const
    if (this.captured.size >= 20) return 'retry' as const
    this.captured.set(message.key, { ...message })
    return 'captured' as const
  }
}

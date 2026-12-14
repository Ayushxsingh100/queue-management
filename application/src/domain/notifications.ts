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

export const approvedNotificationEvents = [
  'booking_requested',
  'booking_confirmed',
  'booking_rescheduled',
  'booking_cancelled',
  'appointment_reminder',
  'appointment_check_in',
  'token_generated',
  'upcoming_turn',
  'turn_called',
  'queue_paused',
  'queue_delayed',
  'visit_completed',
  'queue_cancelled',
  'post_service_followup',
  'payment_claim_submitted',
  'payment_reconciled',
  'payment_claim_rejected',
  'payment_balance_due',
  'refund_requested',
  'refund_completed',
] as const
export type NotificationEventType = typeof approvedNotificationEvents[number]

export const allowedTemplateVariables = [
  'customerName',
  'businessName',
  'branchName',
  'serviceName',
  'token',
  'appointmentTime',
  'queuePosition',
  'amount',
  'currency',
  'paymentState',
] as const
export type TemplateVariable = typeof allowedTemplateVariables[number]

export const defaultNotificationTemplates: Readonly<Record<NotificationEventType, { subject: string; body: string }>> = {
  booking_requested: {
    subject: '{{businessName}}: Booking request received',
    body: 'Hello {{customerName}}, your request for {{serviceName}} at {{branchName}} on {{appointmentTime}} was received.',
  },
  booking_confirmed: {
    subject: '{{businessName}}: Appointment confirmed',
    body: 'Hello {{customerName}}, your {{serviceName}} appointment at {{branchName}} is confirmed for {{appointmentTime}}.',
  },
  booking_rescheduled: {
    subject: '{{businessName}}: Appointment rescheduled',
    body: 'Hello {{customerName}}, your {{serviceName}} appointment at {{branchName}} moved to {{appointmentTime}}.',
  },
  booking_cancelled: {
    subject: '{{businessName}}: Appointment cancelled',
    body: 'Hello {{customerName}}, your {{serviceName}} appointment at {{branchName}} has been cancelled.',
  },
  appointment_reminder: {
    subject: '{{businessName}}: Upcoming appointment reminder',
    body: 'Reminder for {{customerName}}: {{serviceName}} at {{branchName}} on {{appointmentTime}}.',
  },
  appointment_check_in: {
    subject: '{{businessName}}: Check-in recorded',
    body: 'Hello {{customerName}}, check-in is recorded for {{serviceName}} at {{branchName}}.',
  },
  token_generated: {
    subject: '{{businessName}}: Queue token {{token}}',
    body: 'Hello {{customerName}}, your queue token for {{serviceName}} at {{branchName}} is {{token}}.',
  },
  upcoming_turn: {
    subject: '{{businessName}}: Your turn is approaching',
    body: 'Hello {{customerName}}, token {{token}} for {{serviceName}} is now at queue position {{queuePosition}}.',
  },
  turn_called: {
    subject: '{{businessName}}: Token {{token}} called',
    body: 'Hello {{customerName}}, please proceed for {{serviceName}} at {{branchName}}. Token {{token}} is called.',
  },
  queue_paused: {
    subject: '{{businessName}}: Queue paused',
    body: 'Hello {{customerName}}, the queue at {{branchName}} is temporarily paused.',
  },
  queue_delayed: {
    subject: '{{businessName}}: Queue delay notice',
    body: 'Hello {{customerName}}, there is a short delay in the queue for {{serviceName}} at {{branchName}}.',
  },
  visit_completed: {
    subject: '{{businessName}}: Visit completed',
    body: 'Thank you {{customerName}} for visiting {{businessName}} ({{branchName}}) for {{serviceName}}.',
  },
  queue_cancelled: {
    subject: '{{businessName}}: Queue visit cancelled',
    body: 'Hello {{customerName}}, queue token {{token}} for {{serviceName}} was cancelled.',
  },
  post_service_followup: {
    subject: '{{businessName}}: How was your visit?',
    body: 'Hello {{customerName}}, thank you for choosing {{businessName}} for {{serviceName}}. Share feedback on your private visit page.',
  },
  payment_claim_submitted: {
    subject: '{{businessName}}: Payment claim recorded (unverified)',
    body: 'Hello {{customerName}}, your payment claim of {{amount}} {{currency}} for {{serviceName}} is recorded and awaiting merchant verification.',
  },
  payment_reconciled: {
    subject: '{{businessName}}: Payment reconciled by merchant',
    body: 'Hello {{customerName}}, the merchant acknowledged {{amount}} {{currency}} for {{serviceName}}.',
  },
  payment_claim_rejected: {
    subject: '{{businessName}}: Payment claim not accepted',
    body: 'Hello {{customerName}}, your payment claim of {{amount}} {{currency}} for {{serviceName}} was marked {{paymentState}}. Contact the business to review.',
  },
  payment_balance_due: {
    subject: '{{businessName}}: Outstanding balance notice',
    body: 'Hello {{customerName}}, an outstanding balance of {{amount}} {{currency}} remains for {{serviceName}}.',
  },
  refund_requested: {
    subject: '{{businessName}}: Refund request recorded',
    body: 'Hello {{customerName}}, a refund request of {{amount}} {{currency}} for {{serviceName}} is under review.',
  },
  refund_completed: {
    subject: '{{businessName}}: Refund recorded by merchant',
    body: 'Hello {{customerName}}, a refund of {{amount}} {{currency}} for {{serviceName}} has been recorded by the merchant.',
  },
}

const allowedVarSet = new Set<string>(allowedTemplateVariables)
const allowedEventSet = new Set<string>(approvedNotificationEvents)
const unsafeMarkupPattern = /<[^>]*>|javascript:|vbscript:|data:text\/html|on[a-z]+\s*=/i

export function validateNotificationTemplate(
  channel: unknown,
  eventType: unknown,
  subject: unknown,
  body: unknown,
): { ok: true; channel: 'in-app' | 'email'; eventType: NotificationEventType; subject: string; body: string; variables: TemplateVariable[] }
  | { ok: false; error: string } {
  if (channel !== 'in-app' && channel !== 'email') return { ok: false, error: 'invalid_channel' }
  if (typeof eventType !== 'string' || !allowedEventSet.has(eventType)) return { ok: false, error: 'invalid_event_type' }
  if (typeof subject !== 'string' || typeof body !== 'string') return { ok: false, error: 'invalid_template_text' }
  const cleanSubject = subject.trim().normalize('NFC')
  const cleanBody = body.trim().normalize('NFC')
  if (cleanSubject.length > 140 || (channel === 'email' && cleanSubject.length < 1)) {
    return { ok: false, error: 'invalid_template_subject' }
  }
  if (cleanBody.length < 1 || cleanBody.length > 1000) return { ok: false, error: 'invalid_template_body' }
  if (/[\p{Cc}\p{Cf}]/u.test(cleanSubject) || /[\p{Cc}\p{Cf}]/u.test(cleanBody.replace(/[\r\n\t]/g, ''))) {
    return { ok: false, error: 'control_characters_forbidden' }
  }
  if (unsafeMarkupPattern.test(cleanSubject) || unsafeMarkupPattern.test(cleanBody)) {
    return { ok: false, error: 'unsafe_markup_forbidden' }
  }
  const variables = new Set<TemplateVariable>()
  for (const text of [cleanSubject, cleanBody]) {
    let idx = 0
    while (idx < text.length) {
      const open = text.indexOf('{{', idx)
      if (open === -1) break
      const close = text.indexOf('}}', open + 2)
      if (close === -1) return { ok: false, error: 'unclosed_template_variable' }
      const name = text.slice(open + 2, close).trim()
      if (!allowedVarSet.has(name)) return { ok: false, error: `disallowed_variable:${name}` }
      variables.add(name as TemplateVariable)
      idx = close + 2
    }
  }
  return {
    ok: true,
    channel,
    eventType: eventType as NotificationEventType,
    subject: cleanSubject,
    body: cleanBody,
    variables: [...variables],
  }
}

export function renderNotificationTemplate(
  template: { subject: string; body: string },
  values: Partial<Record<TemplateVariable, string | number | null | undefined>>,
) {
  const replace = (text: string) =>
    text.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) => {
      if (!allowedVarSet.has(key)) return ''
      const raw = values[key as TemplateVariable]
      if (raw === null || raw === undefined) return ''
      return String(raw).replace(/[<>]/g, '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim()
    })
  return { subject: replace(template.subject), body: replace(template.body) }
}

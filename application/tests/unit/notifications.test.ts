import { expect, test } from 'vitest'
import {
  approvedNotificationEvents,
  defaultNotificationTemplates,
  deliveryUpdate,
  LocalEmailCapture,
  renderNotificationTemplate,
  validateNotificationTemplate,
} from '../../src/domain/notifications'

test('local delivery retries are bounded and a successful attempt records once', () => {
  expect(deliveryUpdate('retry',0,100)).toEqual({state:'pending',attempts:1,dueAt:60100})
  expect(deliveryUpdate('retry',1,100)).toEqual({state:'pending',attempts:2,dueAt:120100})
  expect(deliveryUpdate('retry',2,100)).toEqual({state:'failed',attempts:3,dueAt:100})
  expect(deliveryUpdate('record',1,100)).toEqual({state:'recorded',attempts:2,dueAt:100})
})

test('isolated email capture deduplicates test mail and rejects external addresses', async () => {
  const sandbox=new LocalEmailCapture()
  const mail={key:'local-message',recipient:'visitor@example.invalid',subject:'Reminder',text:'Synthetic reminder'}
  expect(await sandbox.send(mail)).toBe('captured')
  expect(await sandbox.send({...mail,text:'Duplicate'})).toBe('captured')
  expect(await sandbox.send({...mail,key:'other-message',recipient:'visitor@example.org'})).toBe('retry')
  expect([...sandbox.captured.values()]).toEqual([mail])
})

test('notification template validation rejects unsafe markup, unknown variables and invalid events', () => {
  expect(approvedNotificationEvents).toContain('upcoming_turn')
  expect(approvedNotificationEvents).toContain('post_service_followup')
  expect(approvedNotificationEvents).toContain('payment_claim_submitted')
  expect(defaultNotificationTemplates.payment_claim_submitted.body.toLowerCase()).toContain('awaiting merchant verification')
  expect(defaultNotificationTemplates.payment_claim_submitted.body.toLowerCase()).not.toContain('settled')

  const ok = validateNotificationTemplate('email', 'upcoming_turn', 'Token {{token}} update', 'Hi {{customerName}}, {{queuePosition}} ahead.')
  expect(ok).toMatchObject({ ok: true, channel: 'email', eventType: 'upcoming_turn', variables: ['token', 'customerName', 'queuePosition'] })

  expect(validateNotificationTemplate('in-app', 'upcoming_turn', '', '<script>alert(1)</script>')).toEqual({ ok: false, error: 'unsafe_markup_forbidden' })
  expect(validateNotificationTemplate('email', 'upcoming_turn', 'Hi', 'Click javascript:alert(1)')).toEqual({ ok: false, error: 'unsafe_markup_forbidden' })
  expect(validateNotificationTemplate('email', 'upcoming_turn', 'Hi', 'Hello {{secretKey}}')).toEqual({ ok: false, error: 'disallowed_variable:secretKey' })
  expect(validateNotificationTemplate('email', 'upcoming_turn', 'Hi', 'Hello {{customerName')).toEqual({ ok: false, error: 'unclosed_template_variable' })
  expect(validateNotificationTemplate('email', 'unknown_event', 'Hi', 'Hello')).toEqual({ ok: false, error: 'invalid_event_type' })

  const rendered = renderNotificationTemplate(
    { subject: 'Update for {{customerName}}', body: 'Token {{token}} · {{amount}} {{currency}}' },
    { customerName: '<script>Asha</script>', token: 'A-12', amount: '500.00', currency: 'INR' },
  )
  expect(rendered.subject).toBe('Update for scriptAsha/script')
  expect(rendered.body).toBe('Token A-12 · 500.00 INR')
})

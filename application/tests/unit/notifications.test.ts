import { expect, test } from 'vitest'
import { deliveryUpdate, LocalEmailCapture } from '../../src/domain/notifications'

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

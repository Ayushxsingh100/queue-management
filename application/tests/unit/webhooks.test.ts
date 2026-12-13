import { expect,it } from 'vitest'
import { randomSecret } from '../../src/identity/protocol'
import { dispatchMock,isMockDestination,signWebhook,verifyWebhook } from '../../src/domain/webhooks'

it('authenticates event ID, timestamp and body and rejects stale replay',async()=>{
  const secret=randomSecret()
  const fields={id:'appointment:synthetic:1',body:'{"version":1}',timestamp:2000}
  const signature=await signWebhook(fields.body,fields.id,fields.timestamp,secret)
  const verify=(body:string,id:string,now:number,key=secret)=>verifyWebhook(body,id,fields.timestamp,signature,key,now)
  expect(await verify(fields.body,fields.id,2001)).toBe(true)
  expect(await verify(fields.body,fields.id,2301)).toBe(false)
  expect(await verify(fields.body,fields.id+'x',2001)).toBe(false)
  expect(await verify('{}',fields.id,2001)).toBe(false)
  expect(await verify(fields.body,fields.id,2001,randomSecret())).toBe(false)
  expect(await dispatchMock('mock-retry',{...fields,signature},secret)).toBe('retry')
  expect(await dispatchMock('mock-accept',{...fields,signature},secret)).toBe('accepted')
})
it('admits only local mock destinations, eliminating arbitrary network access',()=>{
  for (const rejected of ['https://example.invalid','http://127.0.0.1','file:///fixture','//example.invalid','disabled']) {
    expect(isMockDestination(rejected)).toBe(false)
  }
})

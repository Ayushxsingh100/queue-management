import { describe, expect, it, vi } from 'vitest'
import { invoiceAmounts, periodEnd } from '../../src/business/billing'
import { destinationAddress } from '../../src/business/finance'
import { integer } from '../../src/business/finance-authority'
import { demoPaymentIntent, syntheticPayments } from '../../src/contracts/payments'
import worker from '../../src/infrastructure/cloudflare/worker'

vi.mock('../../src/infrastructure/cloudflare/queue-room',()=>({QueueInvalidationRoom:class {}}))

describe('synthetic finance boundaries',()=>{
  it('rounds invoice tax half up and rejects impossible totals and unsafe input',()=>{
    expect(invoiceAmounts(101,3,3,500)).toEqual({ subtotal:303,tax:15,total:315 })
    expect(invoiceAmounts(1,1,0,5000)).toEqual({ subtotal:1,tax:1,total:2 })
    expect(()=>invoiceAmounts(100,1,101,0)).toThrow()
    expect(()=>invoiceAmounts(100_000_000,1000,0,0)).toThrow()
    expect(()=>integer(1.001,0,100)).toThrow()
    expect(()=>integer(Number.MAX_SAFE_INTEGER+1,0,100)).toThrow()
  })
  it('generates a non-actionable QR payload and refuses live-looking addresses',async()=>{
    expect(destinationAddress('')).toBe('')
    expect(()=>destinationAddress('merchant@bank')).toThrow('synthetic_destination_required')
    expect(demoPaymentIntent('demo-shop@sandbox.invalid',101)).toBe('queue-demo:upi?pa=demo-shop%40sandbox.invalid&am=1.01&cu=INR')
    expect(demoPaymentIntent('demo-shop@sandbox.invalid',0)).toBeUndefined()
    expect(demoPaymentIntent('merchant@bank',101)).toBeUndefined()
    expect(await syntheticPayments.verifyWebhook(new Uint8Array(),'synthetic')).toBeUndefined()
  })
  it('clamps subscription renewals to the last day of the UTC calendar month',()=>{
    expect(new Date(periodEnd(Date.UTC(2028,0,31,12),'monthly')).toISOString()).toBe('2028-02-29T12:00:00.000Z')
    expect(new Date(periodEnd(Date.UTC(2028,1,29,12),'annual')).toISOString()).toBe('2029-02-28T12:00:00.000Z')
  })
  it('denies restored HTTP identity and WebSocket entry before resolving authority',async()=>{
    const checked:string[]=[]
    const db={prepare(sql:string){checked.push(sql);return {first:async()=>({id:1})}}} as unknown as D1Database
    for (const path of ['/api/v2/auth/signin/options','/api/v2/guest/queue/synthetic/live']) {
      const request=new Request('http://localhost:8793'+path) as Parameters<typeof worker.fetch>[0]
      const response=await worker.fetch(request,
        {DB:db,APP_MODE:'local',APP_ORIGIN:'http://localhost:8793',WEBAUTHN_RP_ID:'localhost'},{} as ExecutionContext)
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({error:{code:'restore_quarantined'}})
    }
    expect(checked).toEqual(Array(2).fill('SELECT id FROM restore_quarantine WHERE id=1'))
  })
})

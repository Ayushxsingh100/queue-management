import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { demoPaymentIntent } from '../contracts/payments'
import { Button, Input } from './components'
import { ApiFailure, call, describeError, write } from './identity-client'

export type FinanceSubmit = (data: Record<string,unknown>, endpoint?: string, confirmation?: string) => Promise<void>
export function FinanceForm({ children, submit, action, label, confirmation }: { children:ReactNode; submit:FinanceSubmit;
  action:(data:FormData)=>Record<string,unknown>; label:string; confirmation?:string }) {
  return <form className="finance-form" onSubmit={event=>{
    event.preventDefault()
    void submit(action(new FormData(event.currentTarget)),undefined,confirmation)
  }}>{children}<Button>{label}</Button></form>
}

export function inr(value: number) {
  return new Intl.NumberFormat('en-IN',{ style:'currency',currency:'INR' }).format(value/100)
}

export function useFinanceWrite() {
  const pending = useRef<{ payload:string; key:string } | undefined>(undefined)
  return async (path: string, payload: unknown, headers?: Record<string,string>) => {
    const identity = JSON.stringify([path,payload])
    if (pending.current?.payload!==identity) pending.current = { payload:identity,key:crypto.randomUUID() }
    return write<{ id:string; replayed:boolean }>(path,payload,'POST',{'Idempotency-Key':pending.current.key,...headers})
  }
}

interface GuestQuote {
  description: string; mode: string; outstandingMinor: number; requiredMinor: number;
  acknowledgedMinor: number; refundedMinor: number; address: string | null; destinationVersion: number | null
  claims: { method:string; amountMinor:number; state:string }[]
}

export function GuestPayment({ path, secret, header }: { path:string; secret:string; header:string }) {
  const [quote,setQuote] = useState<GuestQuote>()
  const [phase,setPhase] = useState<'loading'|'ready'|'hidden'|'failed'>('loading')
  const [status,setStatus] = useState('')
  const [busy,setBusy] = useState(false)
  const send=useFinanceWrite()
  useEffect(()=>{
    const controller=new AbortController()
    void call<GuestQuote>(path,{headers:{[header]:secret},signal:controller.signal}).then(result=>{
      if (!controller.signal.aborted) {setQuote(result);setPhase('ready')}
    }).catch((error:unknown)=>{
      if (!controller.signal.aborted) setPhase(error instanceof ApiFailure && error.status===404?'hidden':'failed')
    })
    return ()=>controller.abort()
  },[path,secret,header])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !quote) return
    const form=event.currentTarget
    const values=new FormData(form)
    setBusy(true)
    setStatus('')
    try {
      await send(path,{method:values.get('method'),amount:Number(values.get('amount')),reference:values.get('reference'),
        destinationVersion:quote.destinationVersion},{[header]:secret})
      setQuote(await call<GuestQuote>(path,{headers:{[header]:secret}}))
      form.reset()
      setStatus('Claim submitted for merchant review.')
    } catch(error) {setStatus(describeError(error))}
    finally {setBusy(false)}
  }
  if (phase==='hidden') return null
  if (phase==='loading') return <p role="status">Loading payment instructions…</p>
  if (phase==='failed' || !quote) return <p role="alert">Payment instructions are temporarily unavailable.</p>
  const demoIntent=quote.address && demoPaymentIntent(quote.address,quote.outstandingMinor)
  return <section className="panel mt-4" aria-label="Payment instructions">
    <h2 className="phase-section-heading">Payment instructions</h2>
    <p>Synthetic payment exercise. Pay at the business for normal service workflows.</p>
    <dl className="finance-metrics">
      <div><dt>Outstanding</dt><dd>{inr(quote.outstandingMinor)}</dd></div>
      <div><dt>Merchant acknowledged</dt><dd>{inr(quote.acknowledgedMinor)}</dd></div>
      <div><dt>Merchant-recorded refunds</dt><dd>{inr(quote.refundedMinor)}</dd></div>
      {quote.requiredMinor>0 && <div><dt>Configured advance</dt><dd>{inr(quote.requiredMinor)}</dd></div>}
    </dl>
    {demoIntent && <details><summary>Show synthetic UPI QR</summary>
      <p>{quote.address}</p><QRCodeSVG value={demoIntent} size={132} marginSize={3} title="Synthetic UPI example QR" />
    </details>}
    {quote.outstandingMinor>0 && <form onSubmit={submit} className="phase-form">
      <label className="phase-field">Evidence method<select className="ui-input" name="method">
        {demoIntent && <option value="upi">Synthetic UPI</option>}
        <option value="bank">Synthetic bank transfer</option>
      </select></label>
      <Input id="guest-paid" label="Claimed amount (paise)" name="amount" type="number" min={1} max={quote.outstandingMinor} required />
      <Input id="guest-reference" label="Synthetic reference" name="reference" autoComplete="off" placeholder="DEMO-EXAMPLE" required />
      <Button disabled={busy}>Submit payment claim</Button>
    </form>}
    {status && <p role="status">{status}</p>}
    {quote.claims.length>0 && <ul>{quote.claims.map((claim,index)=><li key={index}>
      {inr(claim.amountMinor)} · {claim.method.toUpperCase()} · {claim.state.replaceAll('-',' ')}
    </li>)}</ul>}
  </section>
}

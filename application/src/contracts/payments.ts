/**
 * Future provider boundary. A provider result is evidence for reconciliation.
 * Financial posting and event idempotency belong to the domain transaction.
 */
export interface PaymentProvider {
  create(input: { requestKey: string; obligationId: string; amountMinor: number; currency: 'INR' }):
    Promise<{ providerReference: string; presentation?: string }>
  status(reference: string): Promise<'pending' | 'failed' | 'provider-reported'>
  verifyWebhook(body: Uint8Array, signature: string):
    Promise<{ eventId: string; providerReference: string; amountMinor: number; currency: 'INR' } | undefined>
  refundStatus(reference: string): Promise<'pending' | 'failed' | 'provider-reported'>
}

export const syntheticPayments: PaymentProvider = {
  async create({ requestKey }) { return { providerReference: 'demo-'+requestKey } },
  async status() { return 'pending' },
  async verifyWebhook() { return undefined },
  async refundStatus() { return 'pending' },
}

/** Uses an intentionally non-payment scheme and synthetic, versioned destination. */
export function demoPaymentIntent(address: string, amountMinor: number) {
  if (!/^demo-[a-z0-9-]{1,60}@sandbox\.invalid$/.test(address) || !Number.isSafeInteger(amountMinor)
      || amountMinor<1 || amountMinor>100_000_000) return undefined
  const amount = Math.floor(amountMinor/100)+'.'+String(amountMinor%100).padStart(2,'0')
  return 'queue-demo:upi?'+new URLSearchParams({ pa:address,am:amount,cu:'INR' }).toString()
}

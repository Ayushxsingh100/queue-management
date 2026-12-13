const encode=new TextEncoder()
const namespace='queue.webhook.v1'
const maxAge=300
export type MockDestination='mock-accept'|'mock-retry'
export const isMockDestination=(input:unknown):input is MockDestination=>input==='mock-accept'||input==='mock-retry'

async function signingKey(value:string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new RangeError('Invalid webhook key')
  return crypto.subtle.importKey('raw',encode.encode(value),{name:'HMAC',hash:'SHA-256'},false,['sign','verify'])
}
function bytes(body:string,id:string,timestamp:number) {
  if (!id || id.length>200 || /[\r\n]/.test(id) || body.length>1800 || !Number.isSafeInteger(timestamp)) throw new RangeError('Invalid webhook envelope')
  return encode.encode([namespace,timestamp,id,body].join('\n'))
}
export async function signWebhook(body:string,id:string,timestamp:number,secret:string) {
  const result=await crypto.subtle.sign('HMAC',await signingKey(secret),bytes(body,id,timestamp))
  return [...new Uint8Array(result)].map(value=>value.toString(16).padStart(2,'0')).join('')
}
export async function verifyWebhook(body:string,id:string,timestamp:number,signature:string,secret:string,now:number) {
  if (!/^[a-f0-9]{64}$/.test(signature) || !Number.isSafeInteger(now) || Math.abs(now-timestamp)>maxAge) return false
  return crypto.subtle.verify('HMAC',await signingKey(secret),Uint8Array.from(signature.match(/../g)??[],part=>Number.parseInt(part,16)),
    bytes(body,id,timestamp))
}
export async function dispatchMock(destination:MockDestination,delivery:{id:string;body:string;timestamp:number;signature:string},secret:string) {
  if (!isMockDestination(destination) || !await verifyWebhook(delivery.body,delivery.id,delivery.timestamp,delivery.signature,secret,delivery.timestamp)) {
    return 'permanent-failure' as const
  }
  return destination==='mock-accept'?'accepted' as const:'retry' as const
}

import { Rejected } from '../identity/protocol'

type LocalAction = 'reserve' | 'walk-in' | 'slots' | 'track' | 'socket' | 'waitlist' | 'public-estimate'
export type AdmissionAction = LocalAction | 'enroll' | 'sign-in' | 'recover' | 'onboard'
const limits:Record<LocalAction, readonly [number,number]> = {
  reserve:[8,60_000], 'walk-in':[12,60_000], slots:[55,60_000], track:[110,60_000], socket:[35,60_000],waitlist:[12,60_000], 'public-estimate':[30,60_000],
}

export interface AdmissionVerifier {
  allows(action:AdmissionAction,request:Request):Promise<boolean>
}

export class LocalAdmission implements AdmissionVerifier {
  readonly #windows = new Map<string,{until:number;count:number}>()

  constructor(private readonly clock=Date.now,private readonly bound=512) {}

  async allows(action:AdmissionAction,request:Request) {
    if (action === 'enroll' || action === 'sign-in' || action === 'recover' || action === 'onboard') return false
    // This adapter runs on loopback. Forwarded address headers are not trusted here.
    let origin:string
    try { origin=new URL(request.url).origin } catch { return false }
    const client=new URL(origin).hostname
    if(!['localhost','127.0.0.1'].includes(client)) return false
    const now=this.clock(), [limit,span]=limits[action]
    const key=action
    const prior=this.#windows.get(key)
    if(prior && prior.until>now) {
      if(prior.count>=limit)return false
      prior.count++
      return true
    }
    if(this.#windows.size>=this.bound) {
      for(const [entry,window] of this.#windows) if(window.until<=now)this.#windows.delete(entry)
      if(this.#windows.size>=this.bound)return false
    }
    this.#windows.set(key,{until:now+span,count:1})
    return true
  }
}

export const localAdmission=new LocalAdmission()

export async function admit(action:AdmissionAction,request:Request,verifier:AdmissionVerifier=localAdmission) {
  if(!await verifier.allows(action,request)) throw new Rejected(429,'attempt_limit')
}

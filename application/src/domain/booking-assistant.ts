const day=86_400_000
export const messageLimit=240
export type Intent='booking'|'cancel'|'reschedule'|'availability'|'price'|'hours'|'branch'|'queue'|'recommend'|'policy'
export type ConversationIntent=Intent|'visit'|'waitlist'|'family'|'reception'
export type Preference={minute:number}|{period:'morning'|'afternoon'|'evening'}
const weekdays=[
  ['sunday','ravivar','रविवार'],['monday','somvar','सोमवार'],['tuesday','mangalvar','मंगलवार'],
  ['wednesday','budhvar','बुधवार'],['thursday','guruvaar','गुरुवार'],['friday','shukravar','शुक्रवार'],
  ['saturday','shanivar','शनिवार'],
]
const periods={morning:['morning','subah','सुबह'],afternoon:['afternoon','dopahar','दोपहर'],evening:['evening','shaam','sham','शाम']}
const aliases=[['haircut','hair cut','बाल कटवाना','bal katwana'],['dental','dentist','दांत','दाँत'],['doctor','consultation','डॉक्टर','doctor consultation']]
const medicalSafetyTerms = [
  'fever','chest pain','symptom','symptoms','diagnosis','diagnose','prescription','prescribe',
  'medicine','medication','tablet','antibiotic','treatment','cure','illness','disease','emergency',
  'bukhar','dard','dawai','ilaj','bimari','दवाई','इलाज','बुखार','दर्द','बीमारी','इमरजेंसी',
]

export function normaliseMessage(input:string) {
  return input.normalize('NFKC').toLocaleLowerCase('en').replace(/[०-९]/g,c=>String(c.charCodeAt(0)-0x966))
    .replace(/[^\p{L}\p{M}\p{N}:/.\-@+]+/gu,' ').replace(/\.(?!\d)/g,' ').trim().replace(/\s+/g,' ')
}
const has=(message:string,term:string)=>(' '+message+' ').includes(' '+term+' ')
const includes=(message:string,terms:readonly string[])=>terms.some(term=>has(message,term))
function terms(message:string,values:readonly string[]) {return includes(message,values)}

export function businessDate(epoch:number, zone:string) {
  const parts=new Intl.DateTimeFormat('en-GB',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(epoch)
  const get=(name:string)=>parts.find(part=>part.type===name)?.value
  return get('year')+'-'+get('month')+'-'+get('day')
}

function localMinute(epoch:number,zone:string) {
  const parts=new Intl.DateTimeFormat('en-GB',{timeZone:zone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(epoch)
  return 60*Number(parts.find(part=>part.type==='hour')?.value)+Number(parts.find(part=>part.type==='minute')?.value)
}
export function timePreferenceDistance(epoch:number,zone:string,time:Preference) {
  const minute=localMinute(epoch,zone)
  if ('minute' in time) return Math.abs(minute-time.minute)
  const [from,to]=time.period==='morning'?[0,720]:time.period==='afternoon'?[720,1020]:[1020,1440]
  return minute<from?from-minute:minute>=to?minute-to+1:0
}

function readDate(text:string,zone:string,now:number) {
  const today=businessDate(now,zone)
  const date=Date.parse(today+'T00:00:00Z')
  const civil=/\b\d{4}-\d{2}-\d{2}\b/.exec(text)?.[0]
  if (civil) {
    const instant=Date.parse(civil+'T00:00:00Z')
    return Number.isFinite(instant) && new Date(instant).toISOString().slice(0,10)===civil && civil>=today
      ? {date:civil} : {dateIssue:'invalid' as const}
  }
  if (terms(text,['yesterday','बीता कल'])) return {dateIssue:'past' as const}
  if (/(?:^| )\d{1,2}[/.-]\d{1,2}(?:[/.-](?:\d{2}|\d{4}))?(?= |$)/.test(text)) return {dateIssue:'ambiguous' as const}
  if (terms(text,['parson','parso','परसों']) && !terms(text,['आने वाला परसों','aane wala parson'])) return {dateIssue:'ambiguous' as const}
  if (terms(text,['kal','कल']) && !terms(text,['आने वाला कल','aane wala kal'])) return {dateIssue:'ambiguous' as const}
  const weekday=weekdays.findIndex(names=>terms(text,names))
  const offset=terms(text,['day after tomorrow','आने वाला परसों','aane wala parson'])?2:terms(text,['tomorrow','आने वाला कल','aane wala kal'])?1:
    terms(text,['today','aaj','आज'])?0:weekday>=0?(weekday-new Date(date).getUTCDay()+7)%7:null
  return offset===null ? {} : {date:new Date(date+offset*day).toISOString().slice(0,10)}
}

function readTime(text:string):{ preference?:Preference; timeIssue?:'ambiguous'|'invalid' } {
  const period=(Object.entries(periods).find(([,names])=>terms(text,names))?.[0]) as keyof typeof periods | undefined
  const exact=/(?:^| )(\d{1,2})(?::(\d{2}))?\s*(am|pm|baje|बजे)(?: |$)/u.exec(text)
  const clock=exact ?? /(?:^| )(\d{1,2}):(\d{2})(?: |$)/.exec(text)
  if (!clock) return period ? {preference:{period}} : {}
  const hour=Number(clock[1]), minutes=Number(clock[2]??0)
  const marker=clock[3]
  if (minutes>59 || hour>23 || (marker && (marker==='am'||marker==='pm') && (hour<1 || hour>12))) return {timeIssue:'invalid'}
  if (hour<12 && (marker==='baje'||marker==='बजे') && !period) return {timeIssue:'ambiguous'}
  const afternoon=marker==='pm' || ((marker==='baje'||marker==='बजे') && (period==='afternoon'||period==='evening'))
  const adjusted=hour<=12 && (marker==='am'||afternoon) ? hour%12+(afternoon?12:0) : hour
  return {preference:{minute:60*adjusted+minutes}}
}

export interface ExtractedCustomerDetails {
  customerName?: string
  contact?: string
  notes?: string
}

export function extractCustomerDetails(rawInput: string): ExtractedCustomerDetails {
  const clean = rawInput.normalize('NFC').replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, messageLimit)
  const details: ExtractedCustomerDetails = {}
  const nameMatch = /(?:my name is|name is|name:|mera naam|naam)\s+([\p{L}][\p{L} .'-]{1,60}?)(?=\s+(?:contact|phone|email|note|notes|for|on|at|tomorrow|today|kal|aaj|hai|hoon|\d)|[,;]|$)/iu.exec(clean)
  if (nameMatch?.[1]) {
    const candidate = nameMatch[1].trim()
    if (candidate.length >= 2 && candidate.length <= 100) details.customerName = candidate
  }
  const emailMatch = /\b([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/.exec(clean)
  const phoneMatch = /(?:^|\s)(\+?[0-9][0-9 -]{7,15}[0-9])(?:\s|$)/.exec(clean)
  if (emailMatch?.[1]) details.contact = emailMatch[1].slice(0, 120)
  else if (phoneMatch?.[1]) details.contact = phoneMatch[1].trim().slice(0, 36)
  const notesMatch = /(?:notes?:|note:)\s*([^;]{2,160})$/iu.exec(clean)
  if (notesMatch?.[1]) details.notes = notesMatch[1].trim().slice(0, 200)
  return details
}

export interface RecommendableService {
  id: string
  name: string
  description?: string
  categoryName?: string | null
  aliases?: string[]
  durationMinutes: number
  priceMinor?: number
  currency?: string
  mode?: string
}

export interface ServiceRecommendation {
  service: RecommendableService
  score: number
  reasons: string[]
}

export function recommendServices(
  rawInput: string,
  services: readonly RecommendableService[],
  preferences?: { maxPriceMinor?: number; maxDurationMinutes?: number; mode?: string },
): { medicalSafetyBlocked: boolean; disclaimer?: string; recommendations: ServiceRecommendation[] } {
  const message = normaliseMessage(rawInput)
  if (medicalSafetyTerms.some(term => message.includes(term))) {
    return {
      medicalSafetyBlocked: true,
      disclaimer: 'This assistant cannot recommend medical treatment or clinical advice. Please consult a qualified clinician or select a published service directly.',
      recommendations: [],
    }
  }
  const budgetMatch = /(?:under|below|max|up to|kam|कम)\s*(?:rs\.?|inr|₹)?\s*(\d{2,6})/i.exec(rawInput)
  const durationMatch = /(?:under|within|max)\s*(\d{1,3})\s*(?:min|mins|minutes)/i.exec(rawInput)
  const maxPriceMinor = preferences?.maxPriceMinor ?? (budgetMatch ? Number(budgetMatch[1]) * 100 : undefined)
  const maxDurationMinutes = preferences?.maxDurationMinutes ?? (durationMatch ? Number(durationMatch[1]) : /\b(quick|fast|short|jaldi|जल्दी)\b/i.test(message) ? 30 : undefined)
  const tokens = message.split(' ').filter(t => t.length >= 3).slice(0, 24)
  const ranked: ServiceRecommendation[] = []

  for (const service of services.slice(0, 50)) {
    if (preferences?.mode && service.mode && service.mode !== 'hybrid' && service.mode !== preferences.mode) continue
    if (maxDurationMinutes !== undefined && service.durationMinutes > maxDurationMinutes) continue
    if (maxPriceMinor !== undefined && typeof service.priceMinor === 'number' && service.priceMinor > maxPriceMinor) continue

    let score = 0
    const reasons: string[] = []
    const normName = normaliseMessage(service.name)
    const normDesc = normaliseMessage(service.description ?? '')
    const normCat = normaliseMessage(service.categoryName ?? '')
    const normAliases = (service.aliases ?? []).map(a => normaliseMessage(a)).filter(Boolean)

    if (normName && has(message, normName)) { score += 10; reasons.push(`Matches service name "${service.name}"`) }
    if (normAliases.some(a => has(message, a))) { score += 8; reasons.push('Matches published service alias') }
    if (normCat && tokens.some(t => normCat.includes(t) || t.includes(normCat))) {
      score += 5; reasons.push(`Matches category "${service.categoryName}"`)
    }
    const matchedKeywords = tokens.filter(t => normName.includes(t) || normDesc.includes(t))
    if (matchedKeywords.length) {
      score += Math.min(6, matchedKeywords.length * 2)
      reasons.push(`Matches description/terms: ${matchedKeywords.slice(0, 3).join(', ')}`)
    }
    if (maxPriceMinor !== undefined && typeof service.priceMinor === 'number') {
      score += 2
      reasons.push(`Within budget (${service.currency ?? 'INR'} ${(service.priceMinor / 100).toFixed(0)})`)
    }
    if (maxDurationMinutes !== undefined) {
      score += 2
      reasons.push(`Fits within ${maxDurationMinutes} minutes (${service.durationMinutes} min)`)
    }
    if (score > 0 || (tokens.length === 0 && (maxPriceMinor !== undefined || maxDurationMinutes !== undefined))) {
      if (!reasons.length) reasons.push(`Published service (${service.durationMinutes} min)`)
      ranked.push({ service, score: score || 1, reasons })
    }
  }
  ranked.sort((a, b) => b.score - a.score || a.service.durationMinutes - b.service.durationMinutes || a.service.name.localeCompare(b.service.name))
  return { medicalSafetyBlocked: false, recommendations: ranked.slice(0, 5) }
}

type ParsedRequest = {
  intent:Intent;message:string;date?:string;dateIssue?:'invalid'|'ambiguous'|'past';preference?:Preference;
  timeIssue?:'invalid'|'ambiguous';extracted:ExtractedCustomerDetails;issue?:never
} | {issue:'length'|'unsupported';intent?:never;message?:never;date?:never;dateIssue?:never;preference?:never;timeIssue?:never;extracted?:never}

function readBookingRequest(input:string,zone:string,now:number):ParsedRequest {
  const message=normaliseMessage(input)
  const intents:readonly [Intent,readonly string[]][]=[
    ['recommend',['recommend','suggest','which service','best service','sujhav','konsa','सुझाव','कौन सा']],
    ['policy',['policy','rule','rules','late','contact','phone','support','help','niyam','नियम','संपर्क']],
    ['reschedule',['reschedule','shift','move my appointment','change appointment','बदलनी है','बदलना','बदल दो']],
    ['cancel',['cancel','रद्द','कैंसल']],
    ['price',['price','cost','rate','kitna','कितना','कीमत','charges']],
    ['hours',['open','opening hours','hours','खुला','khula']],
    ['branch',['branch','location','address','pata','पता','शाखा']],
    ['queue',['queue','walk-in','walk in','token','लाइन','टोकन']],
    ['availability',['available','availability','slot','available hain','उपलब्ध','खाली']],
    ['booking',['book','appointment','booking','अपॉइंटमेंट','अपॉइंटमेन्ट','चाहिए']],
  ]
  const intent=intents.find(([,words])=>terms(message,words))?.[0]
  if (!intent) return {issue:'unsupported' as const}
  return {intent,message,...readDate(message,zone,now),...readTime(message),extracted:extractCustomerDetails(input)}
}

export function parseBookingRequest(input:string,zone:string,now=Date.now()):ParsedRequest {
  return input.length>messageLimit ? {issue:'length'} : readBookingRequest(input,zone,now)
}

export function interpretAdministrativeRequest(input:string,zone:string,now:number) {
  if(input.length>500) return {issue:'length' as const}
  if(terms(normaliseMessage(input),medicalSafetyTerms)) return {issue:'clinic-personnel' as const}
  const request=readBookingRequest(input,zone,now)
  if(request.issue) return {issue:request.issue}
  return {intent:request.intent,date:request.date,dateIssue:request.dateIssue,preference:request.preference,timeIssue:request.timeIssue}
}

export function interpretConversation(input:string,zone:string,now:number) {
  const parsed=interpretAdministrativeRequest(input,zone,now)
  if(parsed.issue==='length' || parsed.issue==='clinic-personnel') return {...parsed,intent:undefined}
  if(parsed.intent==='cancel' || parsed.intent==='reschedule') return parsed
  const message=normaliseMessage(input)
  if(parsed.intent==='booking' && terms(message,['book','booking','बुक'])) return parsed
  const routes:readonly [ConversationIntent,readonly string[]][]=[
    ['waitlist',['waitlist','waiting list','प्रतीक्षा सूची']],
    ['reception',['reception','receptionist','रिसेप्शन']],
    ['family',['beneficiary','family','परिवार']],
    ['visit',['my appointment','my appointments','visit status','मेरी अपॉइंटमेंट']],
  ]
  const route=routes.find(([,words])=>terms(message,words))?.[0]
  return route ? {intent:route,date:parsed.date,dateIssue:parsed.dateIssue,preference:parsed.preference,timeIssue:parsed.timeIssue,issue:undefined} : parsed
}

function oneEdit(a:string,b:string) {
  if (Math.abs(a.length-b.length)>1) return false
  if (a.length>b.length) return oneEdit(b,a)
  let j=0, differences=0
  for (let i=0;i<a.length;i++,j++) {
    if (a[i]===b[j]) continue
    if (++differences>1) return false
    if (a.length<b.length) i--
  }
  return true
}

export function matchBookingNames<T extends {name:string;aliases?:string[]}>(message:string,items:readonly T[],kind:'service'|'staff'|'branch') {
  const candidates=items.slice(0,50)
  const exact=candidates.filter(item=>[item.name,...(item.aliases??[]).slice(0,5)]
    .some(label=>{const name=normaliseMessage(label.slice(0,120));return name && has(message,name)}))
  if (exact.length || kind==='branch') return exact
  const words=message.split(' ').slice(0,32).filter(word=>word.length>=5 && word.length<=40)
  const observed=kind==='service' ? aliases.find(group=>terms(message,group)) : undefined
  if (observed) {
    const matches=candidates.filter(item=>observed.some(alias=>has(normaliseMessage(item.name),alias)))
    if (matches.length) return matches
  }
  return candidates.filter(item=>normaliseMessage(item.name).split(' ').slice(0,8)
    .some(name=>name.length>=5 && name.length<=40 && words.some(word=>oneEdit(word,name))))
}

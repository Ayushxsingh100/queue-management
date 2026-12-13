const day=86_400_000
export const messageLimit=240
export type Intent='booking'|'cancel'|'reschedule'|'availability'|'price'|'hours'|'branch'|'queue'
export type Preference={minute:number}|{period:'morning'|'afternoon'|'evening'}
const weekdays=[
  ['sunday','ravivar','रविवार'],['monday','somvar','सोमवार'],['tuesday','mangalvar','मंगलवार'],
  ['wednesday','budhvar','बुधवार'],['thursday','guruvaar','गुरुवार'],['friday','shukravar','शुक्रवार'],
  ['saturday','shanivar','शनिवार'],
]
const periods={morning:['morning','subah','सुबह'],afternoon:['afternoon','dopahar','दोपहर'],evening:['evening','shaam','sham','शाम']}
const aliases=[['haircut','hair cut','बाल कटवाना','bal katwana'],['dental','dentist','दांत','दाँत'],['doctor','consultation','डॉक्टर','doctor consultation']]

export function normaliseMessage(input:string) {
  return input.normalize('NFKC').toLocaleLowerCase('en').replace(/[०-९]/g,c=>String(c.charCodeAt(0)-0x966))
    .replace(/[^\p{L}\p{M}\p{N}:/-]+/gu,' ').trim().replace(/\s+/g,' ')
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
  if (terms(text,['kal','कल']) && !terms(text,['आने वाला कल','aane wala kal'])) return {dateIssue:'ambiguous' as const}
  const weekday=weekdays.findIndex(names=>terms(text,names))
  const offset=terms(text,['day after tomorrow'])?2:terms(text,['tomorrow','आने वाला कल','aane wala kal'])?1:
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

type ParsedRequest = {
  intent:Intent;message:string;date?:string;dateIssue?:'invalid'|'ambiguous'|'past';preference?:Preference;
  timeIssue?:'invalid'|'ambiguous';issue?:never
} | {issue:'length'|'unsupported';intent?:never;message?:never;date?:never;dateIssue?:never;preference?:never;timeIssue?:never}

export function parseBookingRequest(input:string,zone:string,now=Date.now()):ParsedRequest {
  if (input.length>messageLimit) return {issue:'length' as const}
  const message=normaliseMessage(input)
  const intents:readonly [Intent,readonly string[]][]=[
    ['reschedule',['reschedule','shift','change appointment','बदलना','बदल दो']],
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
  return {intent,message,...readDate(message,zone,now),...readTime(message)}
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

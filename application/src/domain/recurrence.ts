const day=86_400_000
const minute=60_000
export type Recurrence='weekly'|'fortnightly'|'monthly'

function atCivil(format:Intl.DateTimeFormat,instant:number) {
  const parts=format.formatToParts(instant)
  const value=(type:string)=>Number(parts.find(p=>p.type===type)?.value)
  return Date.UTC(value('year'),value('month')-1,value('day'),value('hour'),value('minute'))
}

export function recurrenceStarts(first:number,zone:string,rule:Recurrence,count:number) {
  const format=new Intl.DateTimeFormat('en-GB',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',
    hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
  const base=atCivil(format,first)
  const original=new Date(base)
  return Array.from({length:count},(_,index)=>{
    if(!index)return first
    let civil=base+index*(rule==='fortnightly'?14:7)*day
    if(rule==='monthly') {
      const month=original.getUTCMonth()+index
      civil=Date.UTC(original.getUTCFullYear(),month,original.getUTCDate(),original.getUTCHours(),original.getUTCMinutes())
      if(new Date(civil).getUTCMonth()!==month%12)return null
    }
    const offsets=new Set([-2,-1,0,1,2].map(offset=>{
      const probe=civil+offset*day
      return atCivil(format,probe)-probe
    }))
    const matches=[...offsets].map(offset=>civil-offset).filter(value=>atCivil(format,value)===civil && value%minute===0)
    return matches.length===1 ? matches[0]! : null
  })
}

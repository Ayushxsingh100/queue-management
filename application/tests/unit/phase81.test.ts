import {expect,test} from 'vitest'
import { LocalAdmission } from '../../src/api/public-admission'
import { recurrenceStarts } from '../../src/domain/recurrence'
import { estimateQueue, type QueueInput } from '../../src/domain/queue'

test('recurrence preserves the civil hour across DST and reports nonexistent or ambiguous dates',()=>{
  expect(recurrenceStarts(Date.parse('2027-03-07T14:00Z'),'America/New_York','weekly',2))
    .toEqual([Date.parse('2027-03-07T14:00Z'),Date.parse('2027-03-14T13:00Z')])
  expect(recurrenceStarts(Date.parse('2027-03-07T07:30Z'),'America/New_York','weekly',2)[1]).toBeNull()
  expect(recurrenceStarts(Date.parse('2027-10-31T05:30Z'),'America/New_York','weekly',2)[1]).toBeNull()
  expect(recurrenceStarts(Date.parse('2027-01-31T10:00Z'),'UTC','monthly',2)[1]).toBeNull()
})
test('public budget expires, separates actions and rejects non-loopback input',async()=>{
  let now=0
  const guard=new LocalAdmission(()=>now)
  const local=new Request('http://localhost:8791')
  for(let attempt=0;attempt<8;attempt++)expect(await guard.allows('reserve',local)).toBe(true)
  expect(await guard.allows('reserve',local)).toBe(false)
  expect(await guard.allows('track',local)).toBe(true)
  expect(await guard.allows('reserve',new Request('https://example.org'))).toBe(false)
  now=60_000
  expect(await guard.allows('reserve',local)).toBe(true)
})

test('bounded simulation measures representative local queue sizes',()=>{
  const results=[]
  for(const size of [8,32,64]) {
    const input:QueueInput={now:0,policy:{mode:'balanced',maxWalkInWaitMinutes:40,appointmentGraceMinutes:15,appointmentBurstLimit:2},
      staff:Array.from({length:size===64?12:4},(_,i)=>({id:'staff-'+i,compatibleServiceIds:['service'],working:[{start:0,end:14_400_000}]})),
      entries:Array.from({length:size},(_,i)=>({id:'visitor-'+i,laneId:'lane',serviceId:'service',joinedAt:0,eligibleAt:0,
        source:'walk-in',manualPriority:0,durationMinutes:10}))}
    const start=performance.now()
    for(let pass=0;pass<20;pass++)expect(estimateQueue(input)).toHaveLength(size)
    results.push(size+':'+((performance.now()-start)/20).toFixed(2))
  }
  console.log('Synthetic local simulation mean ms (entries:elapsed) '+results.join(', '))
})

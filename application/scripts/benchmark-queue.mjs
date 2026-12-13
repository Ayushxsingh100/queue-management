import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'

const path = 'application/src/domain/queue.ts'
const baselineRef=process.argv[2]??'8feba8a27a3cffbcadd0ba9d8127367d94451200'
assert.match(baselineRef,/^[a-f0-9]{7,40}$/)
const baseline = execFileSync('git',['show',baselineRef+':'+path],{encoding:'utf8'})
const current = readFileSync(new URL('../src/domain/queue.ts',import.meta.url),'utf8')
const load = source => import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(source)).toString('base64'))
const [old, improved] = await Promise.all([load(baseline),load(current)])
const minute = 60_000
const now = Date.UTC(2026,11,13)

function fixture(entries, workers, seed) {
  const policy = { mode:['balanced','fcfs','appointment-priority'][seed%3],maxWalkInWaitMinutes:25,
    appointmentGraceMinutes:10,appointmentBurstLimit:3 }
  const span = (start,end) => ({start:now+start*minute,end:now+end*minute})
  return {
    now,policy,horizonMinutes:480,limit:entries,appointmentStreak:seed%4,
    entries:Array.from({length:entries},(_,i)=>({
      id:'visit-'+i,laneId:'main',serviceId:'service-'+i%3,source:i%3===1?'appointment':'walk-in',
      joinedAt:now-(i+seed)%35*minute,eligibleAt:now+(i+seed)%11*minute,
      appointmentAt:i%3===1?now+i%8*minute:undefined,manualPriority:i%7,
      assignedStaffId:i%5===0?'staff-'+i%workers:undefined,durationMinutes:8+(i+seed)%45,
    })),
    staff:Array.from({length:workers},(_,i)=>({
      id:'staff-'+i,compatibleServiceIds:i%4===0?['service-0','service-2']:['service-0','service-1','service-2'],
      working:[span(i%4,190),span(202,475)],blocked:[span(23+i,32+i),span(100+i,115+i),span(290,315)],
    })),
  }
}
function timing(fn, input) {
  const start=performance.now()
  fn(input)
  return performance.now()-start
}
const percentile = (samples, rank) => [...samples].sort((a,b)=>a-b)[Math.ceil(samples.length*rank)-1].toFixed(3)
for (const [entries,workers] of [[8,4],[32,4],[64,12]]) {
  for (let seed=0;seed<30;seed++) {
    const input=fixture(entries,workers,seed)
    assert.deepEqual(improved.estimateQueue(input),old.estimateQueue(input))
  }
  for (let i=0;i<10;i++) {
    const input=fixture(entries,workers,i)
    old.estimateQueue(input)
    improved.estimateQueue(input)
  }
  const a=[],b=[]
  for (let i=0;i<50;i++) {
    const input=fixture(entries,workers,i)
    if (i%2) {
      b.push(timing(improved.estimateQueue,input));a.push(timing(old.estimateQueue,input))
    } else {
      a.push(timing(old.estimateQueue,input));b.push(timing(improved.estimateQueue,input))
    }
  }
  console.log(`${entries} entries / ${workers} staff, 30 output comparisons and 50 timed repeats: baseline median/p95 ${percentile(a,.5)}/${percentile(a,.95)} ms; current ${percentile(b,.5)}/${percentile(b,.95)} ms.`)
}

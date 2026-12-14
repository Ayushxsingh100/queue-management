import { describe, expect, it } from 'vitest'
import { chooseQueueDispatch, chooseQueueEntry, estimateQueue, type QueueCandidate, type QueueInput, type QueuePolicy, type QueueStaff } from '../../src/domain/queue'

const minute = 60_000
const now = Date.UTC(2027, 0, 4, 10)
const time = (minutes: number) => now + minutes * minute
const window = (start: number, end: number) => ({ start: time(start), end: time(end) })
const policy = (mode: QueuePolicy['mode']): QueuePolicy => ({
  mode, maxWalkInWaitMinutes: 45, appointmentGraceMinutes: 10, appointmentBurstLimit: 2,
})
const walkIn: QueueCandidate = {
  id: 'walk-in', laneId: 'general', serviceId: 'consult', source: 'walk-in',
  joinedAt: time(-20), eligibleAt: time(-20), manualPriority: 0, durationMinutes: 15,
}
const appointment: QueueCandidate = {
  ...walkIn, id: 'booked', source: 'appointment', joinedAt: time(-10), eligibleAt: time(-5), appointmentAt: now,
}
const staff: QueueStaff = { id: 'first', compatibleServiceIds: ['consult'], compatibleLaneIds: ['general'], working: [window(-45, 120)] }
const fixture: QueueInput = { now, entries: [appointment, walkIn], staff: [staff], policy: policy('fcfs') }
const choose = (value: QueueInput) => chooseQueueEntry({ ...value, staffId: 'first' })?.id

describe('hybrid queue dispatch', () => {
  it('supports FCFS, appointments in grace, and balanced rotation', () => {
    expect(choose(fixture)).toBe('walk-in')
    expect(choose({ ...fixture, policy: policy('appointment-priority') })).toBe('booked')
    expect(choose({ ...fixture, policy: policy('balanced'), appointmentStreak: 2 })).toBe('walk-in')
    expect(choose({
      ...fixture, now: time(11), policy: policy('appointment-priority'),
    })).toBe('walk-in')
  })

  it('uses service priority for eligible peers without displacing overdue walk-ins or appointment precedence', () => {
    const high = {...walkIn,id:'priority',serviceId:'fast',servicePriority:3,joinedAt:time(-1),eligibleAt:time(-1)}
    const input = {...fixture,staff:[{...staff,compatibleServiceIds:['consult','fast']}],entries:[walkIn,high]}
    expect(choose({...input,policy:policy('balanced')})).toBe('priority')
    expect(choose(input)).toBe('walk-in')
    expect(choose({...input,policy:policy('balanced'),entries:[{...walkIn,joinedAt:time(-46),eligibleAt:time(-46)},high]})).toBe('walk-in')
    expect(choose({...input,policy:policy('balanced'),entries:[appointment,high]})).toBe('booked')
    expect(choose({...input,policy:policy('balanced'),entries:[{...walkIn,manualPriority:1},high]})).toBe('walk-in')
  })

  it('promotes an eligible wait over normal priority, while keeping explicit manual priority first', () => {
    const longWait = { ...walkIn, joinedAt: time(-45), eligibleAt: time(-45) }
    expect(choose({ ...fixture, entries: [appointment, longWait], policy: policy('appointment-priority') })).toBe('walk-in')
    expect(choose({
      ...fixture, entries: [{ ...appointment, manualPriority: 1 }, longWait], policy: policy('appointment-priority'),
    })).toBe('booked')
    expect(choose({ ...fixture, entries: [appointment, { ...longWait, eligibleAt: time(-1) }],
      policy: policy('appointment-priority') })).toBe('booked')
    expect(choose({ ...fixture, entries: [{ ...appointment, eligibleAt: time(5) }, walkIn],
      policy: policy('appointment-priority') })).toBe('walk-in')
  })

  it('filters assigned staff, lane and service compatibility, and takes only work fitting before a hard block', () => {
    expect(choose({
      ...fixture, entries: [
        { ...appointment, assignedStaffId: 'someone-else' },
        { ...walkIn, id: 'wrong-lane', laneId: 'different' },
        { ...walkIn, id: 'wrong-service', serviceId: 'different' },
        walkIn,
      ], staff: [{ ...staff, blocked: [window(15, 30)] }],
    })).toBe('walk-in')
    expect(choose({ ...fixture, staff: [{ ...staff, blocked: [window(14, 30)] }] })).toBeUndefined()
  })

  it('breaks identical candidate ties deterministically and merges adjacent working segments', () => {
    const a = { ...walkIn, id: 'a' }
    const z = { ...walkIn, id: 'z' }
    const input = { ...fixture, staff: [{ ...staff, working: [window(0, 10), window(10, 25)] }] }
    expect(choose({ ...input, entries: [z, a] })).toBe('a')
    expect(choose({ ...input, entries: [a, z] })).toBe('a')
  })

  it('honours manual ordinal ordering and balances staff workload targets', () => {
    const firstJoined = { ...walkIn, id: 'earlier', joinedAt: time(-30), eligibleAt: time(-30), manualOrder: 5 }
    const reordered = { ...walkIn, id: 'bumped', joinedAt: time(-5), eligibleAt: time(-5), manualOrder: 1 }
    expect(choose({ ...fixture, entries: [firstJoined, reordered] })).toBe('bumped')

    const s1 = { ...staff, id: 'busy-staff', activeLoad: 4, workloadTarget: 4 }
    const s2 = { ...staff, id: 'light-staff', activeLoad: 1, workloadTarget: 4 }
    const dispatched = chooseQueueDispatch({ ...fixture, entries: [walkIn], staff: [s1, s2] })
    expect(dispatched?.staffId).toBe('light-staff')
  })
})

describe('bounded queue estimation', () => {
  it('models parallel staff, blocked time, deferred eligibility and an optimistic-to-pessimistic range', () => {
    const delayed = { ...appointment, eligibleAt: time(5), durationMinutes: 20, assignedStaffId: 'second' }
    const later = { ...walkIn, id: 'later', joinedAt: time(-5), eligibleAt: time(-5), assignedStaffId: 'first' }
    const estimates = estimateQueue({
      ...fixture, entries: [walkIn, delayed, later], staff: [
        { ...staff, blocked: [window(0, 10)] },
        { ...staff, id: 'second', blocked: [window(0, 15)] },
      ],
    })
    expect(estimates).toEqual([
      { entryId: 'walk-in', earliestStart: time(10), likelyStart: time(10), latestStart: time(10) },
      { entryId: 'booked', earliestStart: time(15), likelyStart: time(15), latestStart: time(15) },
      { entryId: 'later', earliestStart: time(22), likelyStart: time(25), latestStart: time(29) },
    ])
  })

  it('reports unknown when work cannot fit or exceeds the bounded modelling window', () => {
    const result = estimateQueue({ ...fixture, horizonMinutes: 15 })
    expect(result[1]).toEqual({ entryId: 'walk-in', earliestStart: now, likelyStart: now, latestStart: null })
    expect(result[0]).toEqual({ entryId: 'booked', earliestStart: null, likelyStart: null, latestStart: null })
    expect(estimateQueue({ ...fixture, staff: [] }).every(entry => entry.likelyStart === null)).toBe(true)
    expect(() => estimateQueue({ ...fixture, horizonMinutes: 1000 })).toThrow(RangeError)
  })
})

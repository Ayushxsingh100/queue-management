import { describe, expect, it } from 'vitest'
import { meanWaitingCount, waitingTransitionLimit } from '../../src/domain/queue-metrics'

describe('time-weighted selected-arrival queue size', () => {
  it('integrates overlapping occupancy, cancellation, and a return after being skipped', () => {
    const transitions = [
      {entryId:'a',at:0,waiting:1},{entryId:'a',at:2,waiting:1},{entryId:'a',at:5,waiting:0},
      {entryId:'a',at:7,waiting:1},{entryId:'a',at:14,waiting:0},
      {entryId:'b',at:4,waiting:1},{entryId:'b',at:6,waiting:0},
      {entryId:'c',at:9,waiting:1},
    ]
    expect(meanWaitingCount(transitions, 2, 10)).toBe((3+3+2+1)/8)
    expect(meanWaitingCount(transitions, 15, 20)).toBe(1)
  })

  it('uses the full elapsed denominator and withholds results above the event budget', () => {
    expect(meanWaitingCount([{entryId:'a',at:9,waiting:1}],0,10)).toBe(0.1)
    expect(meanWaitingCount([],0,10)).toBe(0)
    expect(meanWaitingCount([],10,10)).toBeNull()
    const transitions=Array.from({length:waitingTransitionLimit+1},()=>({entryId:'a',at:9,waiting:1}))
    expect(meanWaitingCount(transitions,0,10)).toBeNull()
  })
})

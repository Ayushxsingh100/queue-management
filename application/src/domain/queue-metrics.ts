export interface WaitingTransition { entryId: string; at: number; waiting: number }
export const waitingTransitionLimit = 2_000

export const minimumDurationSamples = 20

export function serviceDurationStatistics(observations:readonly number[],configuredMinutes:number,bufferMinutes:number) {
  const usable=observations.filter(value=>value>=1 && value<=Math.min(480,configuredMinutes*4)).sort((a,b)=>a-b)
  if (usable.length<minimumDurationSamples) return {samples:usable.length,minuteRange:null}
  const percentile=(fraction:number)=>Math.min(720,Math.max(1,
    Math.round(usable[Math.floor((usable.length-1)*fraction)]!+bufferMinutes)))
  return {samples:usable.length,minuteRange:{median:percentile(.5),lower:percentile(.25),upper:percentile(.75)}}
}

/** Input is grouped by entry and ordered by operation timestamp within each entry. */
export function meanWaitingCount(transitions: readonly WaitingTransition[], from: number, through: number) {
  if (transitions.length > waitingTransitionLimit || through <= from) return null
  let totalWaitingMs = 0
  let currentId: string | undefined
  let waitingSince: number | undefined
  for (const transition of transitions) {
    if (transition.entryId !== currentId) {
      if (waitingSince !== undefined) totalWaitingMs += through - waitingSince
      currentId = transition.entryId
      waitingSince = undefined
    }
    const boundary = Math.max(from, Math.min(through, transition.at))
    if (transition.waiting) {
      waitingSince ??= boundary
    } else if (waitingSince !== undefined) {
      totalWaitingMs += boundary - waitingSince
      waitingSince = undefined
    }
  }
  if (waitingSince !== undefined) totalWaitingMs += through - waitingSince
  return totalWaitingMs / (through - from)
}

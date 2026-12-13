export interface WaitingTransition { entryId: string; at: number; waiting: number }
export const waitingTransitionLimit = 2_000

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

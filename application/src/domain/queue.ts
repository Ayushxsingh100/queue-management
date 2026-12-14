import type { InstantRange } from './availability'

const MINUTE = 60_000
const MAX_ENTRIES = 64
const MAX_STAFF = 12
const MAX_SPANS = 32

export interface QueuePolicy {
  readonly mode: 'fcfs' | 'appointment-priority' | 'balanced'
  readonly maxWalkInWaitMinutes: number
  readonly appointmentGraceMinutes: number
  readonly appointmentBurstLimit: number
}

export interface QueueCandidate {
  readonly id: string
  readonly laneId: string
  readonly serviceId: string
  readonly source: 'appointment' | 'walk-in'
  readonly joinedAt: number
  readonly eligibleAt: number
  readonly appointmentAt?: number
  readonly manualPriority: number
  readonly servicePriority?: number
  readonly manualOrder?: number
  readonly assignedStaffId?: string
  readonly durationMinutes: number
  readonly durationRange?: Readonly<{lower:number;upper:number}>
}

export interface QueueStaff {
  readonly id: string
  readonly compatibleServiceIds: readonly string[]
  readonly compatibleLaneIds?: readonly string[]
  readonly working: readonly InstantRange[]
  readonly blocked?: readonly InstantRange[]
  readonly workloadTarget?: number
  readonly activeLoad?: number
}

export interface QueueInput {
  readonly now: number
  readonly policy: QueuePolicy
  readonly entries: readonly QueueCandidate[]
  readonly staff: readonly QueueStaff[]
  readonly appointmentStreak?: number
}

export interface QueueEstimate {
  readonly entryId: string
  readonly earliestStart: number | null
  readonly likelyStart: number | null
  readonly latestStart: number | null
}

function eligibilityTime(entry: QueueCandidate) {
  return Math.max(entry.eligibleAt, entry.joinedAt)
}

function isOnTimeAppointment(entry: QueueCandidate, now: number, policy: QueuePolicy) {
  return entry.source === 'appointment' && entry.appointmentAt !== undefined &&
    now <= entry.appointmentAt + policy.appointmentGraceMinutes * MINUTE
}

function rank(entry: QueueCandidate, now: number, policy: QueuePolicy, streak: number) {
  if (entry.source === 'walk-in' && now - eligibilityTime(entry) >= policy.maxWalkInWaitMinutes * MINUTE) return 0
  if (policy.mode === 'fcfs') return 1
  const burstReached = policy.mode === 'balanced' && streak >= policy.appointmentBurstLimit
  if (isOnTimeAppointment(entry, now, policy)) return burstReached ? 2 : 1
  return entry.source === 'walk-in' && burstReached ? 1 : 2
}

function compareEntries(a: QueueCandidate, b: QueueCandidate, now: number, policy: QueuePolicy, streak: number) {
  const difference = b.manualPriority - a.manualPriority || rank(a, now, policy, streak) - rank(b, now, policy, streak)
  if (difference) return difference
  if (policy.mode !== 'fcfs' && isOnTimeAppointment(a, now, policy) && isOnTimeAppointment(b, now, policy)) {
    const appointmentOrder = a.appointmentAt! - b.appointmentAt!
    if (appointmentOrder) return appointmentOrder
  }
  if (policy.mode !== 'fcfs' && rank(a, now, policy, streak) !== 0) {
    const servicePriority = (entry:QueueCandidate) => isOnTimeAppointment(entry,now,policy) ? 0 : entry.servicePriority ?? 0
    const serviceOrder = servicePriority(b) - servicePriority(a)
    if (serviceOrder) return serviceOrder
  }
  if (a.manualOrder !== undefined || b.manualOrder !== undefined) {
    const ordA = a.manualOrder ?? Number.MAX_SAFE_INTEGER
    const ordB = b.manualOrder ?? Number.MAX_SAFE_INTEGER
    if (ordA !== ordB) return ordA - ordB
  }
  return a.joinedAt - b.joinedAt || compareIds(a.id, b.id)
}

function compareIds(a: string, b: string) { return a < b ? -1 : a === b ? 0 : 1 }

function compatible(entry: QueueCandidate, staff: QueueStaff): boolean {
  return (!entry.assignedStaffId || entry.assignedStaffId === staff.id) &&
    staff.compatibleServiceIds.includes(entry.serviceId) &&
    (!staff.compatibleLaneIds || staff.compatibleLaneIds.includes(entry.laneId))
}

function duration(entry: QueueCandidate, factor: number) {
  const value=factor===1 ? entry.durationMinutes : factor<1 && entry.durationRange ? entry.durationRange.lower :
    factor>1 && entry.durationRange ? entry.durationRange.upper : entry.durationMinutes*factor
  return Math.max(1, Math.ceil(value)) * MINUTE
}

function ordered(ranges: readonly InstantRange[]) {
  const result: InstantRange[] = []
  for (const span of [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const previous = result.at(-1)
    if (previous && span.start <= previous.end) {
      result[result.length - 1] = { start: previous.start, end: Math.max(span.end, previous.end) }
    } else result.push(span)
  }
  return result
}

function earliestFit(working: readonly InstantRange[], blocked: readonly InstantRange[],
  after: number, length: number, until: number): number {
  for (const range of working) {
    let start = Math.max(after, range.start)
    const end = Math.min(until, range.end)
    if (start + length > end) continue
    for (const conflict of blocked) {
      if (conflict.start >= start + length) break
      if (conflict.end > start) start = conflict.end
      if (start + length > end) break
    }
    if (start + length <= end) return start
  }
  return Infinity
}

function validate(input: QueueInput) {
  const { now, policy, entries, staff, appointmentStreak = 0 } = input
  const validSpans = (ranges: readonly InstantRange[]) => ranges.length <= MAX_SPANS &&
    ranges.every(range => Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end) && range.start < range.end)
  if (!Number.isSafeInteger(now) || now < 0 || entries.length > MAX_ENTRIES || staff.length > MAX_STAFF ||
      !['fcfs','appointment-priority','balanced'].includes(policy.mode) ||
      !Number.isInteger(policy.maxWalkInWaitMinutes) || policy.maxWalkInWaitMinutes < 1 || policy.maxWalkInWaitMinutes > 1440 ||
      !Number.isInteger(policy.appointmentGraceMinutes) || policy.appointmentGraceMinutes < 0 || policy.appointmentGraceMinutes > 1440 ||
      !Number.isInteger(policy.appointmentBurstLimit) || policy.appointmentBurstLimit < 1 || policy.appointmentBurstLimit > 20 ||
      !Number.isSafeInteger(appointmentStreak) || appointmentStreak < 0 ||
      entries.some(entry => !Number.isSafeInteger(entry.joinedAt) || !Number.isSafeInteger(entry.eligibleAt) ||
        (entry.appointmentAt !== undefined && !Number.isSafeInteger(entry.appointmentAt)) ||
        !Number.isInteger(entry.manualPriority) || entry.manualPriority < 0 || entry.manualPriority > 100 ||
        !Number.isInteger(entry.durationMinutes) || entry.durationMinutes < 1 || entry.durationMinutes > 720 ||
        (entry.durationRange!==undefined && (!Number.isInteger(entry.durationRange.lower) || !Number.isInteger(entry.durationRange.upper) ||
          entry.durationRange.lower<1 || entry.durationRange.upper>720 ||
          entry.durationRange.lower>entry.durationMinutes || entry.durationRange.upper<entry.durationMinutes))) ||
      staff.some(member => !validSpans(member.working) || !validSpans(member.blocked ?? [])) ||
      new Set(entries.map(entry => entry.id)).size !== entries.length ||
      new Set(staff.map(member => member.id)).size !== staff.length) {
    throw new RangeError('Invalid or unbounded queue input')
  }
}

/** Select a currently eligible entry which fits entirely before the staff member's next hard block. */
export function chooseQueueEntry(input: QueueInput & { readonly staffId: string }): QueueCandidate | undefined {
  validate(input)
  const staff = input.staff.find(member => member.id === input.staffId)
  if (!staff) return
  const working = ordered(staff.working)
  const blocked = ordered(staff.blocked ?? [])
  const { now, policy, appointmentStreak = 0 } = input
  let result: QueueCandidate | undefined
  for (const entry of input.entries) {
    if (eligibilityTime(entry) > now || !compatible(entry, staff) ||
        earliestFit(working, blocked, now, duration(entry, 1), Infinity) !== now) continue
    if (!result || compareEntries(entry, result, now, policy, appointmentStreak) < 0) result = entry
  }
  return result
}

export function chooseQueueDispatch(input: QueueInput) {
  const choices = input.staff.flatMap(member => {
    const entry = chooseQueueEntry({ ...input, staffId: member.id })
    return entry ? [{ entry, member }] : []
  })
  const picked = choices.sort((a, b) => compareEntries(a.entry, b.entry, input.now, input.policy, input.appointmentStreak ?? 0) ||
    ((a.member.activeLoad ?? 0) / Math.max(1, a.member.workloadTarget ?? 1)) -
      ((b.member.activeLoad ?? 0) / Math.max(1, b.member.workloadTarget ?? 1)) ||
    compareIds(a.member.id, b.member.id))[0]
  return picked ? { entry: picked.entry, staffId: picked.member.id } : undefined
}

function simulate(input: QueueInput, horizon: number, factor: number, limit: number) {
  const candidates = input.entries.map((entry,index) => ({
    entry,index,earliest: eligibilityTime(entry), length: duration(entry, factor),
  }))
  const staff = input.staff.map(member => ({
    ...member, working: ordered(member.working), blocked: ordered(member.blocked ?? []), free: input.now,
    eligible: candidates.filter(candidate => compatible(candidate.entry, member)).map(candidate => ({ ...candidate, fit: -Infinity })),
  }))
  const served = new Map<string, number>()
  const servedIndices=new Uint8Array(candidates.length)
  function refreshFits(member: typeof staff[number]) {
    let changed = false
    for (const candidate of member.eligible) {
      if (candidate.fit >= member.free || servedIndices[candidate.index]) continue
      candidate.fit = earliestFit(member.working, member.blocked,
        Math.max(member.free, candidate.earliest), candidate.length, horizon)
      changed = true
    }
    if (changed) member.eligible.sort((a,b) => a.fit-b.fit)
  }
  for (const member of staff) refreshFits(member)
  let streak = input.appointmentStreak ?? 0
  while (served.size < limit) {
    let chosen: { member: typeof staff[number]; entry: QueueCandidate; index:number; time: number; length: number } | undefined
    for (const member of staff) {
      for (const { entry,index,length,fit:time } of member.eligible) {
        if (!Number.isFinite(time) || (chosen && time > chosen.time)) break
        if (servedIndices[index]) continue
        const order = chosen ? time - chosen.time ||
          compareEntries(entry, chosen.entry, time, input.policy, streak) || compareIds(member.id, chosen.member.id) : -1
        if (order < 0) chosen = { member, entry,index,time,length }
      }
    }
    if (!chosen) break
    served.set(chosen.entry.id, chosen.time)
    servedIndices[chosen.index]=1
    chosen.member.free = chosen.time + chosen.length
    // Only the chosen worker's availability changed. Rank and ties are still evaluated at selection time.
    refreshFits(chosen.member)
    streak = chosen.entry.source === 'appointment' ? streak + 1 : 0
  }
  return served
}

/** Bounded scheduling scenarios. Null means the entry could not be modelled in that scenario and horizon. */
export function estimateQueue(input: QueueInput & { readonly horizonMinutes?: number; readonly limit?: number }): QueueEstimate[] {
  validate(input)
  const { horizonMinutes = 240, limit = 24 } = input
  if (!Number.isInteger(horizonMinutes) || horizonMinutes < 1 || horizonMinutes > 480 ||
      !Number.isInteger(limit) || limit < 1 || limit > MAX_ENTRIES) throw new RangeError('Invalid or unbounded estimation settings')
  const end = input.now + horizonMinutes * MINUTE
  const optimistic = simulate(input, end, 0.8, limit)
  const likely = simulate(input, end, 1, limit)
  const pessimistic = simulate(input, end, 1.25, limit)
  return input.entries.map(entry => {
    const a = optimistic.get(entry.id), b = likely.get(entry.id), c = pessimistic.get(entry.id)
    const known = [a, b, c].filter((value): value is number => value !== undefined)
    return {
      entryId: entry.id, likelyStart: b ?? null,
      earliestStart: known.length ? Math.min(...known) : null,
      latestStart: c === undefined ? null : Math.max(...known),
    }
  })
}

export function rankWaitingCandidates(
  entries: readonly QueueCandidate[],
  now: number,
  policy: QueuePolicy,
  appointmentStreak = 0,
  estimates: readonly QueueEstimate[] = [],
): QueueCandidate[] {
  const likely = new Map(estimates.map(item => [item.entryId, item.likelyStart ?? Infinity]))
  return [...entries].sort((a, b) => {
    const startDiff = (likely.get(a.id) ?? Infinity) - (likely.get(b.id) ?? Infinity)
    if (Number.isFinite(startDiff) && startDiff !== 0) return startDiff
    return compareEntries(a, b, now, policy, appointmentStreak)
  })
}

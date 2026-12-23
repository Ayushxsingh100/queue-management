const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const OFFSET_SAMPLE = 6 * 60 * MINUTE
const MAX_DAYS = 31
const MAX_SLOTS = 256

export interface CivilWindow {
  readonly startMinute: number
  readonly endMinute: number
}

export interface WeeklyWindow extends CivilWindow {
  readonly weekday: number
}

export interface Calendar {
  readonly timeZone: string
  readonly weekly: readonly WeeklyWindow[]
  readonly overrides?: Readonly<Record<string, readonly CivilWindow[]>>
}

export interface InstantRange {
  readonly start: number
  readonly end: number
}

export interface AvailabilityRequest {
  readonly from: number
  readonly to: number
  readonly now: number
  /** Intersect business, branch and staff calendars. Empty calendars never grant availability. */
  readonly calendars: readonly Calendar[]
  /** Exclusive staff reservations, breaks, and leave, in absolute time. */
  readonly blocked?: readonly InstantRange[]
  readonly durationMinutes: number
  readonly beforeMinutes?: number
  readonly afterMinutes?: number
  readonly noticeMinutes?: number
  readonly advanceMinutes?: number
  readonly stepMinutes?: number
  readonly limit?: number
}

function integerWithin(value: number, min: number, max: number) {
  return Number.isSafeInteger(value) && value >= min && value <= max
}

export function isTimeZone(value: string): boolean {
  try {
    return typeof value === 'string' && !/^[+-]/.test(value) &&
      new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone !== undefined
  } catch { return false }
}

function civilDate(day: number) { return new Date(day).toISOString().slice(0, 10) }

export function isCivilDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = Date.parse(value + 'T00:00:00Z')
  return Number.isFinite(date) && civilDate(date) === value
}

export function isCivilWindow(value: CivilWindow): boolean {
  return integerWithin(value.startMinute, 0, 1439) && integerWithin(value.endMinute, 0, 1440) &&
    value.startMinute !== value.endMinute
}

function timezoneOffsets(zone: string, from: number, to: number) {
  if (zone === 'UTC') return [{ start: from, end: to, offset: 0 }]
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, calendar: 'iso8601', numberingSystem: 'latn', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  })
  function offsetAt(instant: number) {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(instant)).map(part => [part.type, part.value]))
    const civil = Date.parse(parts.year + '-' + parts.month + '-' + parts.day + 'T' +
      parts.hour + ':' + parts.minute + ':' + parts.second + 'Z')
    return civil - Math.floor(instant / 1000) * 1000
  }

  // Sample IANA offsets every six hours, then locate any transition to the
  // second. Projecting each constant-offset interval handles gaps and folds
  // without picking one of the two meanings of an ambiguous local timestamp.
  const segments: { start: number; end: number; offset: number }[] = []
  let start = from, previous = from, offset = offsetAt(from)
  while (previous < to - 1) {
    const sample = Math.min(previous + OFFSET_SAMPLE, to - 1)
    const next = offsetAt(sample)
    if (next !== offset) {
      let lower = Math.floor(previous / 1000)
      let higher = Math.floor(sample / 1000)
      while (higher - lower > 1) {
        const middle = Math.floor((lower + higher) / 2)
        if (offsetAt(middle * 1000) === offset) lower = middle
        else higher = middle
      }
      const boundary = higher * 1000
      segments.push({ start, end: boundary, offset })
      start = boundary
      offset = next
    }
    previous = sample
  }
  segments.push({ start, end: to, offset })
  return segments
}

function merge(ranges: readonly InstantRange[]): InstantRange[] {
  const result: InstantRange[] = []
  for (const range of [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const last = result.at(-1)
    if (last && last.end >= range.start) {
      result[result.length - 1] = { start: last.start, end: Math.max(last.end, range.end) }
    } else result.push(range)
  }
  return result
}

function intersection(a: readonly InstantRange[], b: readonly InstantRange[]): InstantRange[] {
  const result: InstantRange[] = []
  let i = 0, j = 0
  while (i < a.length && j < b.length) {
    const left = a[i]!, right = b[j]!
    const start = Math.max(left.start, right.start)
    const end = Math.min(left.end, right.end)
    if (start < end) result.push({ start, end })
    if (left.end < right.end) i++
    else j++
  }
  return result
}

function civilRanges(calendar: Calendar, first: number, last: number) {
  const ranges: InstantRange[] = []
  const override = (day: number) => calendar.overrides?.[civilDate(day)]
  const schedule = (day: number) => override(day) ??
    calendar.weekly.filter(window => window.weekday === new Date(day).getUTCDay())
  for (let day = first; day <= last; day += DAY) {
    for (const window of schedule(day)) {
      const end = window.endMinute < window.startMinute ? DAY : window.endMinute * MINUTE
      ranges.push({ start: day + window.startMinute * MINUTE, end: day + end })
    }
    // A dated override governs the entire civil day, including any prior day's spillover.
    if (!override(day)) {
      for (const window of schedule(day - DAY)) {
        if (window.endMinute > 0 && window.endMinute < window.startMinute) {
          ranges.push({ start: day, end: day + window.endMinute * MINUTE })
        }
      }
    }
  }
  return merge(ranges)
}

function calendarSpans(calendar: Calendar, offsets: ReturnType<typeof timezoneOffsets>): InstantRange[] {
  const first = Math.floor(Math.min(...offsets.map(s => s.start + s.offset)) / DAY) * DAY
  const last = Math.floor(Math.max(...offsets.map(s => s.end - 1 + s.offset)) / DAY) * DAY
  const spans = civilRanges(calendar, first, last)
  return merge(offsets.flatMap(segment => intersection(
    [{ start: segment.start, end: segment.end }],
    spans.map(span => ({ start: span.start - segment.offset, end: span.end - segment.offset })),
  )))
}

function removeBlocked(open: readonly InstantRange[], blocked: readonly InstantRange[]) {
  const result: InstantRange[] = []
  const busy = merge(blocked)
  let index = 0
  for (const range of open) {
    let cursor = range.start
    while (index < busy.length && busy[index]!.start < range.end) {
      const conflict = busy[index]!
      if (conflict.end > cursor) {
        if (conflict.start > cursor) result.push({ start: cursor, end: conflict.start })
        cursor = conflict.end
      }
      if (conflict.end > range.end) break
      index++
    }
    if (cursor < range.end) result.push({ start: cursor, end: range.end })
  }
  return result
}

function assertCalendar(calendar: Calendar) {
  const overrides = Object.entries(calendar.overrides ?? {})
  if (calendar.weekly.length > 56 || overrides.length > 400 ||
      calendar.weekly.some(window => !integerWithin(window.weekday, 0, 6) || !isCivilWindow(window)) ||
      overrides.some(([day, windows]) => !isCivilDate(day) || windows.length > 8 || windows.some(w => !isCivilWindow(w)))) {
    throw new RangeError('Invalid availability calendar')
  }
}

/** Slots use absolute milliseconds and half-open intervals. Buffers must also fit the calendars. */
export function findAvailability(request: AvailabilityRequest): InstantRange[] {
  const {
    from, to, now, calendars, blocked = [], durationMinutes, beforeMinutes = 0, afterMinutes = 0,
    noticeMinutes = 0, advanceMinutes = 30 * 24 * 60, stepMinutes = 15, limit = 64,
  } = request
  if (![from, to, now].every(instant => integerWithin(instant, 0, Date.UTC(9999, 0, 1))) ||
      to <= from || to - from > MAX_DAYS * DAY || calendars.length > 6 || blocked.length > 4096 ||
      !integerWithin(durationMinutes, 1, 1440) || !integerWithin(beforeMinutes, 0, 1440) ||
      !integerWithin(afterMinutes, 0, 1440) || !integerWithin(noticeMinutes, 0, 365 * 1440) ||
      !integerWithin(advanceMinutes, 0, 365 * 1440) || !integerWithin(stepMinutes, 1, 1440) ||
      !integerWithin(limit, 1, MAX_SLOTS) || blocked.some(range =>
        !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start >= range.end)) {
    throw new RangeError('Invalid or unbounded availability request')
  }
  const earliest = Math.max(from, now + noticeMinutes * MINUTE)
  const latestStart = now + advanceMinutes * MINUTE
  if (!calendars.length || earliest > latestStart || earliest >= to) return []
  const before = beforeMinutes * MINUTE, after = afterMinutes * MINUTE, duration = durationMinutes * MINUTE
  const opening = earliest - before
  const ending = Math.min(to, latestStart + duration) + after
  let open: InstantRange[] = [{ start: opening, end: ending }]
  const offsets = new Map<string, ReturnType<typeof timezoneOffsets>>()
  for (const calendar of calendars) {
    assertCalendar(calendar)
    let zone = offsets.get(calendar.timeZone)
    if (!zone) {
      if (!isTimeZone(calendar.timeZone)) throw new RangeError('Invalid IANA timezone')
      zone = timezoneOffsets(calendar.timeZone, opening, ending)
      offsets.set(calendar.timeZone, zone)
    }
    open = intersection(open, calendarSpans(calendar, zone))
    if (!open.length) return []
  }
  const step = stepMinutes * MINUTE
  const slots: InstantRange[] = []
  for (const span of removeBlocked(open, blocked)) {
    const first = Math.ceil(Math.max(earliest, span.start + before) / step) * step
    const last = Math.min(latestStart, to - duration, span.end - after - duration)
    for (let start = first; start <= last; start += step) {
      slots.push({ start, end: start + duration })
      if (slots.length >= limit) return slots
    }
  }
  return slots
}
export function branchTimeCandidates(value:string,timeZone:string) {
  const local=Date.parse(value+'Z')
  if(!Number.isFinite(local)) return []
  const format=new Intl.DateTimeFormat('sv-SE',{
    timeZone,hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',
  })
  const civil=(time:number)=>format.format(time).replace(' ','T')
  return [...new Set([-86400000,0,86400000].map(delta=>{
    const sample=local+delta
    return local-(Date.parse(civil(sample)+'Z')-sample)
  }))].filter(time=>civil(time)===value).sort((a,b)=>a-b)
}

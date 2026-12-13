import { isCivilDate, isTimeZone } from '../domain/availability'
import { Rejected } from '../identity/protocol'

export function invalid(): never { throw new Rejected(400, 'invalid_operation_details') }
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  return value as Record<string, unknown>
}
export function text(value: unknown, max: number, required = false): string {
  if (value === undefined && !required) return ''
  if (typeof value !== 'string') return invalid()
  const result = value.trim().normalize('NFC')
  if (result.length > max || (required && !result) || /[\p{Cc}\p{Cf}]/u.test(result)) return invalid()
  return result
}
export function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return invalid()
  return value
}
export function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value)) return invalid()
  return value
}
export function nullableId(value: unknown): string | null {
  return value == null || value === '' ? null : id(value)
}
export function flag(value: unknown): number {
  if (typeof value !== 'boolean') return invalid()
  return Number(value)
}
export function items<T>(value: unknown, max: number, convert: (value: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > max) return invalid()
  return value.map(convert)
}
export function strings(value: unknown, max: number, length: number): string {
  return JSON.stringify(items(value, max, item => text(item, length, true)))
}
export function ids(value: unknown) {
  const result = items(value, 16, id)
  if (new Set(result).size !== result.length) return invalid()
  return result
}
export function zone(value: unknown) {
  const input = text(value, 65, true)
  if (!isTimeZone(input)) return invalid()
  return input
}

function window(value: unknown) {
  const item = object(value)
  const startMinute = integer(item.startMinute, 0, 1439)
  const endMinute = integer(item.endMinute, 0, 1440)
  if (startMinute === endMinute) return invalid()
  return { startMinute, endMinute }
}

function assertDisjoint(ranges: {start: number; end: number}[]) {
  ranges.sort((a,b) => a.start - b.start)
  if (ranges.some((range,i) => i > 0 && ranges[i-1]!.end > range.start)) invalid()
}

export function schedule(input: Record<string, unknown>) {
  const week = items(input.week, 28, value => ({ ...window(value), weekday: integer(object(value).weekday, 0, 6) }))
  const minuteWeek = 7 * 1440
  const ranges = week.flatMap(({weekday,startMinute,endMinute}) => {
    const start = weekday * 1440 + startMinute
    const end = weekday * 1440 + endMinute + (endMinute < startMinute ? 1440 : 0)
    return end > minuteWeek ? [{ start, end: minuteWeek }, { start: 0, end: end - minuteWeek }] : [{ start, end }]
  })
  assertDisjoint(ranges)
  const overrides = items(input.overrides, 32, value => {
    const item = object(value)
    const date = text(item.date, 10, true)
    if (!isCivilDate(date)) return invalid()
    const windows = items(item.windows, 8, window)
    if (windows.some(range => range.endMinute <= range.startMinute)) return invalid()
    assertDisjoint(windows.map(range => ({ start: range.startMinute, end: range.endMinute })))
    return {date, windows}
  })
  if (new Set(overrides.map(v => v.date)).size !== overrides.length) return invalid()
  const blocked = items(input.blocked, 40, value => {
    const item = object(value)
    const start = integer(item.start, 0, 8_640_000_000_000_000)
    const end = integer(item.end, start + 1, 8_640_000_000_000_000)
    return {start,end}
  })
  assertDisjoint(blocked.slice())
  return [JSON.stringify(week), JSON.stringify(overrides), JSON.stringify(blocked)] as const
}

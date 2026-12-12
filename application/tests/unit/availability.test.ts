import { describe, expect, it } from 'vitest'
import { findAvailability, isCivilDate, isCivilWindow, isTimeZone, type AvailabilityRequest, type Calendar } from '../../src/domain/availability'

const instant = (value: string) => Date.parse(value)
const window = (startHour: number, endHour: number) => ({ startMinute: startHour * 60, endMinute: endHour * 60 })
const cal = (weekday: number, startHour: number, endHour: number, timeZone = 'UTC'): Calendar => ({
  timeZone, weekly: [{ weekday, ...window(startHour, endHour) }],
})
const starts = (input: AvailabilityRequest) => findAvailability(input).map(slot => new Date(slot.start).toISOString())
const monday = '2027-01-04'
const t = (time: string) => instant(monday + 'T' + time + ':00Z')
const mondayQuery = { from: t('00:00'), to: t('23:00'), now: t('00:00'), durationMinutes: 30, stepMinutes: 30 }

describe('Phase 3 availability', () => {
  it('intersects weekly business, branch and staff hours with buffered half-open exclusive bookings', () => {
    expect(starts({
      ...mondayQuery, calendars: [cal(1, 8, 19), cal(1, 9, 17), cal(1, 10, 14)],
      beforeMinutes: 15, afterMinutes: 15,
      blocked: [{ start: t('11:00'), end: t('12:00') }, { start: t('12:15'), end: t('12:30') }],
    })).toEqual([
      monday + 'T13:00:00.000Z',
    ])
    expect(findAvailability({
      ...mondayQuery, calendars: [cal(1, 10, 14)], limit: 1,
      blocked: [{ start: t('10:30'), end: t('14:00') }],
    })).toEqual([{ start: t('10:00'), end: t('10:30') }])
  })

  it('carries an overnight window into the next day and gives a holiday full-date precedence', () => {
    const calendars = [cal(1, 22, 2)]
    const query = {
      ...mondayQuery, from: t('23:00'), to: instant('2027-01-05T02:00:00Z'), durationMinutes: 60, stepMinutes: 60,
    }
    expect(starts({ ...query, calendars })).toEqual([
      '2027-01-04T23:00:00.000Z', '2027-01-05T00:00:00.000Z', '2027-01-05T01:00:00.000Z',
    ])
    expect(starts({
      ...query, calendars: [{ ...calendars[0]!, overrides: { '2027-01-05': [] } }],
    })).toEqual(['2027-01-04T23:00:00.000Z'])
    expect(starts({
      ...query, calendars: [{ timeZone: 'UTC', weekly: [], overrides: { [monday]: [window(22, 2)] } }],
    })).toHaveLength(3)
  })

  it('resolves staff and branch calendars in independently configured IANA timezones', () => {
    expect(starts({
      ...mondayQuery, calendars: [cal(1, 8, 18, 'Asia/Kolkata'), cal(1, 3, 4), cal(1, 8, 10, 'Asia/Kolkata')],
    })).toEqual([monday + 'T03:00:00.000Z', monday + 'T03:30:00.000Z'])
  })

  it('skips the nonexistent civil hour at spring forward and retains both real occurrences at fall back', () => {
    const spring = {
      from: instant('2026-03-08T05:00:00Z'), to: instant('2026-03-08T10:00:00Z'),
      now: instant('2026-03-08T05:00:00Z'), durationMinutes: 30, stepMinutes: 30,
    }
    expect(starts({ ...spring, calendars: [cal(0, 2, 3, 'America/New_York')] })).toEqual([])
    expect(starts({ ...spring, calendars: [cal(0, 1, 4, 'America/New_York')] })).toEqual([
      '2026-03-08T06:00:00.000Z', '2026-03-08T06:30:00.000Z', '2026-03-08T07:00:00.000Z', '2026-03-08T07:30:00.000Z',
    ])
    expect(starts({
      ...spring, from: instant('2026-11-01T04:00:00Z'), to: instant('2026-11-01T10:00:00Z'),
      now: instant('2026-11-01T04:00:00Z'), calendars: [cal(0, 1, 2, 'America/New_York')],
    })).toEqual([
      '2026-11-01T05:00:00.000Z', '2026-11-01T05:30:00.000Z', '2026-11-01T06:00:00.000Z', '2026-11-01T06:30:00.000Z',
    ])
  })

  it('honours minimum notice, maximum advance, stable candidate times and a bounded slot count', () => {
    expect(starts({
      ...mondayQuery, calendars: [cal(1, 0, 24)], now: t('08:10'), noticeMinutes: 15, advanceMinutes: 50,
    })).toEqual([monday + 'T08:30:00.000Z', monday + 'T09:00:00.000Z'])
    expect(starts({ ...mondayQuery, calendars: [cal(1, 0, 24)], limit: 1 })).toHaveLength(1)
    expect(() => findAvailability({ ...mondayQuery, calendars: [cal(1, 0, 24)], limit: 10000 })).toThrow(RangeError)
    expect(findAvailability({ ...mondayQuery, calendars: [] })).toEqual([])
  })

  it('rejects invalid dates, offsets masquerading as timezones and zero-length civil windows', () => {
    expect(isCivilDate('2024-02-29')).toBe(true)
    expect(isCivilDate('2027-02-29')).toBe(false)
    expect(isTimeZone('+05:30')).toBe(false)
    expect(isTimeZone('Asia/Kolkata')).toBe(true)
    expect(isCivilWindow(window(10, 10))).toBe(false)
    expect(isCivilWindow(window(22, 0))).toBe(true)
  })
})

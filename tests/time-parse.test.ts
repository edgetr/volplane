import { describe, expect, it } from 'vitest'
import { describeTime, parseTime } from '../src/renderer/time-parse'
import { askPeriod } from '../src/shared/calendar'

// Friday 16 Oct 2026, 12:00 in Istanbul (UTC+3, no DST).
const now = Date.UTC(2026, 9, 16, 9, 0)
const zone = 'Europe/Istanbul'
const istanbul = (month: number, day: number, hour: number, minute = 0, year = 2026) =>
  Date.UTC(year, month - 1, day, hour - 3, minute)
const due = (input: string, at = now, tz = zone) => {
  const value = parseTime(input, at, tz)
  return value && 'dueAt' in value ? value.dueAt : value
}

describe('natural-language schedule times', () => {
  it.each([
    ['tomorrow 9am', istanbul(10, 17, 9)],
    ['Tomorrow at 9:30 pm', istanbul(10, 17, 21, 30)],
    ['tomorrow 12am', istanbul(10, 17, 0)],
    ['tomorrow', istanbul(10, 17, 8)],
    ['tomorrow evening', istanbul(10, 17, 18)],
    ['mon 3pm', istanbul(10, 19, 15)],
    ['next week', istanbul(10, 19, 8)],
    ['next friday 10:15', istanbul(10, 23, 10, 15)],
    ['oct 20 14:00', istanbul(10, 20, 14)],
    ['oct 1', istanbul(10, 1, 8, 0, 2027)],
    ['2026-12-31 23:59', istanbul(12, 31, 23, 59)],
    ['tonight', istanbul(10, 16, 20)],
    ['3pm', istanbul(10, 16, 15)],
    ['in 2 hours', now + 2 * 3600000],
    ['30 min', now + 30 * 60000],
    ['3 days', istanbul(10, 19, 8)],
    ['later today', now + 3 * 3600000]
  ])('%s', (input, expected) => {
    expect(due(input)).toBe(expected)
  })

  it('rejects past times and impossible dates instead of scheduling them', () => {
    expect(parseTime('oct 15 2026 9am', now, zone)).toHaveProperty('error')
    expect(parseTime('today 9am', now, zone)).toHaveProperty('error')
    expect(parseTime('yesterday 3pm', now, zone)).toHaveProperty('error')
    expect(parseTime('feb 30', now, zone)).toBeNull()
    expect(parseTime('13pm', now, zone)).toBeNull()
    expect(parseTime('', now, zone)).toBeNull()
    expect(parseTime('soon-ish', now, zone)).toBeNull()
    expect(parseTime('0 hours', now, zone)).toBeNull()
  })

  it('uses the selected zone and rejects DST gaps and repeated hours', () => {
    const newYork = 'America/New_York'
    // 1 Nov 2026 01:30 happens twice; 14 Mar 2027 02:30 never happens.
    expect(parseTime('nov 1 1:30am', now, newYork)).toHaveProperty('error')
    expect(parseTime('mar 14 2027 2:30am', now, newYork)).toHaveProperty('error')
    expect(due('nov 2 9am', now, newYork)).toBe(Date.UTC(2026, 10, 2, 14, 0))
    expect(due('oct 20 9am', now, newYork)).toBe(Date.UTC(2026, 9, 20, 13, 0))
  })

  // Monday 12 Oct to Sunday 18 Oct 2026, at noon in Istanbul.
  it.each([
    ['Monday', 12, istanbul(10, 19, 8)],
    ['Saturday', 17, istanbul(10, 19, 8)],
    ['Sunday', 18, istanbul(10, 26, 8)]
  ])('next week on a %s is the Monday after tomorrow at 8:00', (_name, day, expected) => {
    const at = istanbul(10, day, 12)
    expect(due('next week', at)).toBe(expected)
    expect(due('next week', at)).not.toBe(due('tomorrow', at))
  })

  it('next week keeps 8:00 local across clock changes and zone days', () => {
    const newYork = 'America/New_York'
    // Clocks go back on Sunday 1 Nov 2026 and forward on Sunday 14 Mar 2027.
    expect(due('next week', Date.UTC(2026, 9, 31, 16), newYork)).toBe(Date.UTC(2026, 10, 2, 13))
    expect(due('next week', Date.UTC(2026, 10, 1, 17), newYork)).toBe(Date.UTC(2026, 10, 9, 13))
    expect(due('next week', Date.UTC(2027, 2, 13, 17), newYork)).toBe(Date.UTC(2027, 2, 15, 12))
    expect(due('next week', Date.UTC(2027, 2, 14, 16), newYork)).toBe(Date.UTC(2027, 2, 22, 12))
    // London leaves summer time on Sunday 25 Oct 2026.
    expect(due('next week', Date.UTC(2026, 9, 25, 12), 'Europe/London')).toBe(Date.UTC(2026, 10, 2, 8))
    // Saturday 20:00 UTC is already Sunday morning in Auckland.
    expect(due('next week', Date.UTC(2026, 9, 17, 20), 'Pacific/Auckland')).toBe(
      Date.UTC(2026, 9, 25, 19)
    )
    // Late on a Sunday is still that Sunday.
    expect(due('next week', istanbul(10, 18, 23, 30))).toBe(istanbul(10, 26, 8))
  })

  it('describes the parsed time relative to the zone day', () => {
    expect(describeTime(istanbul(10, 17, 9), now, zone)).toMatch(/^Tomorrow, Oct 17, 9:00\sAM$/)
    expect(describeTime(istanbul(10, 16, 20), now, zone)).toMatch(/^Today, /)
    expect(describeTime(istanbul(10, 1, 8, 0, 2027), now, zone)).toContain('2027')
  })
})

describe('periods named in Ask AI questions', () => {
  const period = (question: string) => {
    const value = askPeriod(question, now, zone)
    return value && [value.label, value.from, value.to]
  }
  it.each([
    ['What came in yesterday?', 'yesterday', istanbul(10, 15, 0), istanbul(10, 16, 0)],
    ['anything today', 'today', istanbul(10, 16, 0), istanbul(10, 17, 0)],
    ['What did Ali send last week?', 'last week', istanbul(10, 5, 0), istanbul(10, 12, 0)],
    ['Geçen hafta ne konuşuldu?', 'last week', istanbul(10, 5, 0), istanbul(10, 12, 0)],
    ['this week so far', 'this week', istanbul(10, 12, 0), istanbul(10, 17, 0)],
    ['in the past week', 'the past week', istanbul(10, 9, 0), istanbul(10, 17, 0)],
    ['the last 3 days', 'the last 3 days', istanbul(10, 13, 0), istanbul(10, 17, 0)],
    ['last month', 'last month', istanbul(9, 1, 0), istanbul(10, 1, 0)],
    ['invoices in September', 'September', istanbul(9, 1, 0), istanbul(10, 1, 0)],
    // A month still ahead this year means last year's.
    ['the December offsite', 'December 2025', istanbul(12, 1, 0, 0, 2025), istanbul(1, 1, 0)],
    ['on Monday', 'Monday', istanbul(10, 12, 0), istanbul(10, 13, 0)],
    ['the 2025-09-14 call', 'September 14, 2025', istanbul(9, 14, 0, 0, 2025), istanbul(9, 15, 0, 0, 2025)],
    // A year or a day written with the month comes before the month's default.
    ['invoices in September 2025', 'September 2025', istanbul(9, 1, 0, 0, 2025), istanbul(10, 1, 0, 0, 2025)],
    ['what happened on September 15', 'September 15', istanbul(9, 15, 0), istanbul(9, 16, 0)],
    ['Sept. 15th, 2025', 'September 15, 2025', istanbul(9, 15, 0, 0, 2025), istanbul(9, 16, 0, 0, 2025)],
    ['15 eylülde ne geldi?', 'September 15', istanbul(9, 15, 0), istanbul(9, 16, 0)],
    ['eylül 2025 faturaları', 'September 2025', istanbul(9, 1, 0, 0, 2025), istanbul(10, 1, 0, 0, 2025)],
    // Without a year, the latest such day up to today: a day still ahead this year means last year's.
    ['on October 16', 'October 16', istanbul(10, 16, 0), istanbul(10, 17, 0)],
    ['the December 3 offsite', 'December 3, 2025', istanbul(12, 3, 0, 0, 2025), istanbul(12, 4, 0, 0, 2025)],
    // A day the month does not have names the month.
    ['September 31', 'September', istanbul(9, 1, 0), istanbul(10, 1, 0)]
  ])('%s', (question, label, from, to) => {
    expect(period(question)).toEqual([label, from, to])
  })
  it('ignores words that only look like dates', () => {
    expect(askPeriod('May I see the invoice?', now, zone)).toBeNull()
    expect(askPeriod('What did Martin say about the march?', now, zone)).toBeNull()
    expect(askPeriod('Summarize this thread', now, zone)).toBeNull()
  })
})

import { describe, expect, it } from 'vitest'
import { mailDate } from '../src/renderer/ui'

// Saturday 17 Oct 2026, 16:30 local time.
const now = new Date(2026, 9, 17, 16, 30).getTime()
const at = (month: number, day: number, hour: number, minute = 0, year = 2026) =>
  new Date(year, month - 1, day, hour, minute).getTime()

describe('mail dates', () => {
  it('shows only the time for today, in rows and in headers', () => {
    expect(mailDate(at(10, 17, 14, 4), false, now)).toMatch(/^2:04\sPM$/)
    expect(mailDate(at(10, 17, 14, 4), true, now)).toMatch(/^2:04\sPM$/)
  })

  it('drops the year this year and keeps the time where asked', () => {
    expect(mailDate(at(10, 16, 9, 15), false, now)).toBe('Oct 16')
    expect(mailDate(at(10, 16, 9, 15), true, now)).toMatch(/^Oct 16, 9:15\sAM$/)
    // Two messages from one earlier day stay apart.
    expect(mailDate(at(10, 16, 9, 15), true, now)).not.toBe(mailDate(at(10, 16, 17, 40), true, now))
  })

  it('adds the year for other years', () => {
    expect(mailDate(at(12, 30, 18, 0, 2025), false, now)).toBe('Dec 30, 2025')
    expect(mailDate(at(12, 30, 18, 0, 2025), true, now)).toMatch(/^Dec 30, 2025, 6:00\sPM$/)
  })
})

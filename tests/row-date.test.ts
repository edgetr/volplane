import { describe, expect, it } from 'vitest'
import { mailDate, rowDate } from '../src/renderer/ui'

describe('rowDate', () => {
  const now = new Date(2026, 10, 11, 0, 30).getTime()
  const time = (date: Date) => new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date)
  it('shows the time under Today and Yesterday, the weekday within the week, then the date', () => {
    const today = new Date(2026, 10, 11, 0, 10),
      yesterday = new Date(2026, 10, 10, 20, 28),
      monday = new Date(2026, 10, 9, 9, 0),
      lastWeek = new Date(2026, 10, 4, 9, 0)
    expect(rowDate(today.getTime(), true, now)).toBe(time(today))
    expect(rowDate(yesterday.getTime(), true, now)).toBe(time(yesterday))
    expect(rowDate(monday.getTime(), true, now)).toBe(new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(monday))
    expect(rowDate(lastWeek.getTime(), true, now)).toBe(mailDate(lastWeek.getTime(), false, now))
  })
  it('keeps the date in a list without sections', () => {
    const yesterday = new Date(2026, 10, 10, 20, 28).getTime()
    expect(rowDate(yesterday, false, now)).toBe(mailDate(yesterday, false, now))
  })
})

import { expect, it } from 'vitest'
import { scheduleRequests, wallTime, wallTimeToUtc } from '../src/shared/schedules'

it('uses the explicit IANA zone and rejects DST gaps, folds and impossible dates', () => {
  expect(wallTimeToUtc('2026-10-16T09:15:30', 'Europe/Istanbul')).toBe(
    Date.parse('2026-10-16T06:15:30Z')
  )
  expect(wallTimeToUtc('2026-03-08T01:59:59', 'America/New_York')).toBe(
    Date.parse('2026-03-08T06:59:59Z')
  )
  expect(wallTimeToUtc('2026-03-08T03:00:00', 'America/New_York')).toBe(
    Date.parse('2026-03-08T07:00:00Z')
  )
  expect(() => wallTimeToUtc('2026-03-08T02:30:00', 'America/New_York')).toThrow()
  expect(() => wallTimeToUtc('2026-11-01T01:30:00', 'America/New_York')).toThrow()
  expect(() => wallTimeToUtc('2026-02-30T09:00:00', 'Europe/Istanbul')).toThrow()
  expect(() => wallTimeToUtc('2026-10-16T25:00:00', 'UTC')).toThrow()
  expect(() => wallTimeToUtc('tomorrow evening', 'UTC')).toThrow()
  expect(() => wallTimeToUtc('2026-10-16T09:00:00', 'not-a-zone')).toThrow()
  expect(wallTime(Date.parse('2026-10-16T06:15:30Z'), 'Europe/Istanbul')).toBe(
    '2026-10-16T09:15:30'
  )
})

it('says when a reminder is due as the Reminders view shows it', async () => {
  const { dueDate } = await import('../src/renderer/ui')
  const now = new Date(2026, 9, 31, 10, 0).getTime()
  expect(dueDate(null, false, now)).toBe('Someday')
  expect(dueDate(now - 60_000, true, now)).toBe('Overdue')
  expect(dueDate(new Date(2026, 9, 31, 17, 0).getTime(), false, now)).toMatch(/5:00/)
  expect(dueDate(new Date(2026, 10, 1, 9, 0).getTime(), false, now)).toBe('Tomorrow')
  expect(dueDate(new Date(2026, 10, 3, 9, 0).getTime(), false, now)).toBe(
    new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(new Date(2026, 10, 3))
  )
  expect(dueDate(new Date(2026, 11, 24, 9, 0).getTime(), false, now)).toBe(
    new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(new Date(2026, 11, 24))
  )
})

it('accepts a creation ID only for a new reminder', () => {
  const intent = {
    accountId: 'a', threadId: 't', kind: 'reminder', dueAt: null, zone: 'UTC',
    condition: 'always', snooze: false, draftId: null, draftRevision: null, draftVersion: null,
    creationId: crypto.randomUUID()
  }
  const request = scheduleRequests.saveSchedule
  expect(request.parse(intent)).toEqual(intent)
  expect(request.safeParse({ ...intent, id: 'existing', generation: 1 }).success).toBe(false)
  expect(request.safeParse({ ...intent, kind: 'send', draftId: 'draft' }).success).toBe(false)
  expect(request.safeParse({ ...intent, creationId: 'invalid' }).success).toBe(false)
})

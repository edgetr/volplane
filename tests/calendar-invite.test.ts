// @vitest-environment node
// Supplemental: synthetic iCalendar text in the forms Google Calendar, Outlook and Apple Calendar
// send invites in. No real invites.
import { expect, it } from 'vitest'
import { parseInvite } from '../src/main/mail/calendar'

const calendar = (event: string[], extra: string[] = [], method = 'REQUEST') =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', `METHOD:${method}`, ...extra, 'BEGIN:VEVENT', ...event, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n')

it('reads a UTC event with unfolded lines, escapes and its organizer', () => {
  const ics = calendar([
    'SUMMARY:Quarterly review\\, part 2',
    'DTSTART:20261030T110000Z',
    'DTEND:20261030T123000Z',
    'LOCATION:Room 4\\; floor 2',
    'ORGANIZER;CN="Kaya, Deniz":mailto:deniz@example.invalid',
    'DESCRIPTION:A long line that',
    '  continues here'
  ])
  expect(parseInvite(ics)).toEqual({
    summary: 'Quarterly review, part 2',
    start: { at: Date.UTC(2026, 9, 30, 11) },
    end: { at: Date.UTC(2026, 9, 30, 12, 30) },
    location: 'Room 4; floor 2',
    organizer: 'Kaya, Deniz <deniz@example.invalid>',
    ics
  })
  // A folded summary joins without the fold's space.
  expect(parseInvite(calendar(['SUMMARY:Pla', ' nning', 'DTSTART:20261030T110000Z']))?.summary).toBe('Planning')
})

it('converts times with an IANA TZID, across a clock change', () => {
  const invite = parseInvite(
    calendar(['SUMMARY:Call', 'DTSTART;TZID=Europe/Berlin:20261030T140000', 'DTEND;TZID=Europe/Berlin:20261102T140000'])
  )
  // Berlin is UTC+2 until 25 October 2026 and UTC+1 after it.
  expect(invite?.start).toEqual({ at: Date.UTC(2026, 9, 30, 13) })
  expect(invite?.end).toEqual({ at: Date.UTC(2026, 10, 2, 13) })
  expect(
    parseInvite(calendar(['SUMMARY:x', 'DTSTART;TZID=/mozilla.org/20070129_1/Europe/Istanbul:20261030T090000']))?.start
  ).toEqual({ at: Date.UTC(2026, 9, 30, 6) })
})

it('converts Outlook’s Windows zone names through the calendar’s own VTIMEZONE rules', () => {
  const zone = [
    'BEGIN:VTIMEZONE',
    'TZID:W. Europe Standard Time',
    'BEGIN:STANDARD',
    'DTSTART:16010101T030000',
    'TZOFFSETFROM:+0200',
    'TZOFFSETTO:+0100',
    'RRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=10',
    'END:STANDARD',
    'BEGIN:DAYLIGHT',
    'DTSTART:16010101T020000',
    'TZOFFSETFROM:+0100',
    'TZOFFSETTO:+0200',
    'RRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=3',
    'END:DAYLIGHT',
    'END:VTIMEZONE'
  ]
  const at = (value: string) =>
    parseInvite(calendar(['SUMMARY:x', `DTSTART;TZID="W. Europe Standard Time":${value}`], zone))?.start
  expect(at('20260715T100000')).toEqual({ at: Date.UTC(2026, 6, 15, 8) })
  expect(at('20261230T100000')).toEqual({ at: Date.UTC(2026, 11, 30, 9) })
  // 25 October 2026 is October's last Sunday: summer time ends at 03:00.
  expect(at('20261024T100000')).toEqual({ at: Date.UTC(2026, 9, 24, 8) })
  expect(at('20261026T100000')).toEqual({ at: Date.UTC(2026, 9, 26, 9) })
  // A zone with one fixed offset.
  const fixed = ['BEGIN:VTIMEZONE', 'TZID:Turkey Standard Time', 'BEGIN:STANDARD', 'DTSTART:16010101T000000', 'TZOFFSETFROM:+0300', 'TZOFFSETTO:+0300', 'END:STANDARD', 'END:VTIMEZONE']
  expect(
    parseInvite(calendar(['SUMMARY:x', 'DTSTART;TZID=Turkey Standard Time:20261030T090000'], fixed))?.start
  ).toEqual({ at: Date.UTC(2026, 9, 30, 6) })
})

it('reads all-day dates, durations, floating times and cancellations', () => {
  expect(parseInvite(calendar(['SUMMARY:Holiday', 'DTSTART;VALUE=DATE:20261029', 'DTEND;VALUE=DATE:20261031']))).toMatchObject({
    start: { date: '2026-10-29' },
    end: { date: '2026-10-31' }
  })
  expect(parseInvite(calendar(['SUMMARY:x', 'DTSTART:20261030T110000Z', 'DURATION:PT1H30M']))?.end).toEqual({
    at: Date.UTC(2026, 9, 30, 12, 30)
  })
  expect(parseInvite(calendar(['SUMMARY:x', 'DTSTART:20261030T090000']), 'America/New_York')?.start).toEqual({
    at: Date.UTC(2026, 9, 30, 13)
  })
  expect(parseInvite(calendar(['SUMMARY:x', 'DTSTART:20261030T110000Z'], [], 'CANCEL'))?.cancelled).toBe(true)
  expect(parseInvite(calendar(['SUMMARY:x', 'STATUS:CANCELLED', 'DTSTART:20261030T110000Z'], [], 'PUBLISH'))?.cancelled).toBe(true)
})

it('reads nothing from text without an event or a start', () => {
  expect(parseInvite('BEGIN:VCALENDAR\r\nEND:VCALENDAR')).toBeNull()
  expect(parseInvite(calendar(['SUMMARY:No start']))).toBeNull()
  expect(parseInvite(calendar(['SUMMARY:x', 'DTSTART:20261340T110000Z']))).toBeNull()
})

it('reads no invite from a duration that ends past what a date can hold, and never throws', () => {
  // All-day and timed events whose DURATION overflows a Date (RangeError: Invalid time value before).
  for (const event of [
    ['SUMMARY:x', 'DTSTART;VALUE=DATE:20261029', 'DURATION:P999999999D'],
    ['SUMMARY:x', 'DTSTART;VALUE=DATE:20261029', `DURATION:P${'9'.repeat(400)}W`],
    ['SUMMARY:x', 'DTSTART:20261030T110000Z', 'DURATION:P999999999W'],
    ['SUMMARY:x', 'DTSTART:20261030T110000Z', `DURATION:PT${'9'.repeat(400)}S`]
  ])
    expect(parseInvite(calendar(event))).toBeNull()
  // An end within a date's range but past year 9999 has no four-digit date either.
  expect(parseInvite(calendar(['SUMMARY:x', 'DTSTART;VALUE=DATE:20261029', 'DURATION:P3000000D']))).toBeNull()
  // A duration that isn't one is ignored, as before.
  expect(parseInvite(calendar(['SUMMARY:x', 'DTSTART:20261030T110000Z', 'DURATION:soon']))).toMatchObject({
    start: { at: Date.UTC(2026, 9, 30, 11) }
  })
})

it('reads a calendar built to make parsing slow in bounded time', () => {
  // Invites are parsed synchronously in main during sync. A 64 KB TZID of 32,000 "x/" segments
  // took over 10 s when every suffix was tried as a zone name; each case here takes milliseconds.
  const zone = (observances: string[]) => ['BEGIN:VTIMEZONE', 'TZID:Custom', ...observances, 'END:VTIMEZONE']
  const observance = (extra: string[] = []) => [
    'BEGIN:STANDARD',
    'DTSTART:16010101T030000',
    'TZOFFSETFROM:+0200',
    'TZOFFSETTO:+0100',
    'RRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=10',
    ...extra,
    'END:STANDARD'
  ]
  const cases = [
    calendar(['SUMMARY:x', `DTSTART;TZID=${'x/'.repeat(32000)}Europe/Berlin:20261030T140000`]),
    calendar(['SUMMARY:x', `DTSTART;TZID=${'/'.repeat(900000)}Europe/Berlin:20261030T140000`]),
    calendar(['SUMMARY:x', `DTSTART${';X-A=b'.repeat(150000)}:20261030T110000Z`]),
    calendar(['SUMMARY:x', 'DTSTART;TZID=Custom:20261030T140000'], zone(observance([`RDATE:${'20261030T030000,'.repeat(55000)}`]))),
    calendar(['SUMMARY:x', 'DTSTART;TZID=Custom:20261030T140000'], zone(Array.from({ length: 3000 }, () => observance()).flat())),
    `${'BEGIN:VEVENT\r\nDTSTART:20261030T110000Z\r\nEND:VEVENT\r\n'.repeat(20000)}`.slice(0, 990000),
    `BEGIN:VEVENT${'\n'.repeat(990000)}`
  ]
  for (const ics of cases) {
    expect(ics.length).toBeLessThanOrEqual(1000000)
    const started = performance.now()
    parseInvite(ics)
    expect(performance.now() - started).toBeLessThan(250)
  }
  // A TZID longer than any zone name with its prefix converts no time through IANA: the time is
  // read as floating, in this computer's zone.
  expect(parseInvite(cases[0]!, 'UTC')?.start).toEqual({ at: Date.UTC(2026, 9, 30, 14) })
  // A line with more parameters than a property takes is not read.
  expect(parseInvite(cases[2]!)).toBeNull()
  // Prefixed zone names still convert: the zone is among the last three segments.
  expect(
    parseInvite(calendar(['SUMMARY:x', 'DTSTART;TZID=/example.invalid/2026a/America/Argentina/Buenos_Aires:20261030T090000']))
      ?.start
  ).toEqual({ at: Date.UTC(2026, 9, 30, 12) })
})

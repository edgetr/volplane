import { wallTime, wallTimeToUtc } from '../shared/schedules'
import { MONTH, MONTHS, WEEKDAY, WEEKDAYS, pad, shift, weekday, type Day } from '../shared/calendar'

export type ParsedTime = { dueAt: number } | { error: string }

const MORNING = 8
const MINUTE = 60000
const NAMED: Record<string, [number, number]> = {
  morning: [MORNING, 0],
  noon: [12, 0],
  afternoon: [14, 0],
  evening: [18, 0],
  tonight: [20, 0],
  night: [20, 0]
}
const UNITS: Record<string, number> = {
  m: MINUTE,
  min: MINUTE,
  mins: MINUTE,
  minute: MINUTE,
  minutes: MINUTE,
  h: 60 * MINUTE,
  hr: 60 * MINUTE,
  hrs: 60 * MINUTE,
  hour: 60 * MINUTE,
  hours: 60 * MINUTE,
  d: -1,
  day: -1,
  days: -1,
  w: -7,
  week: -7,
  weeks: -7
}

// A clock time: "9", "9am", "9:30 pm", "14:00", "noon".
function clock(text: string): [number, number] | null {
  if (NAMED[text]) return NAMED[text]
  const match = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a|p)?$/.exec(text)
  if (!match) return null
  let hour = Number(match[1])
  const minute = Number(match[2] ?? 0)
  const meridiem = match[3]?.[0]
  if (minute > 59) return null
  if (meridiem) {
    if (hour < 1 || hour > 12) return null
    hour = (hour % 12) + (meridiem === 'p' ? 12 : 0)
  } else if (hour > 23) return null
  return [hour, minute]
}

/**
 * Parses a natural-language time into a UTC instant for an IANA zone. Wall times are
 * converted through wallTimeToUtc, so DST gaps and repeated hours are rejected explicitly.
 * Returns null for unrecognised input; never defaults to now.
 */
export function parseTime(input: string, now: number, zone: string): ParsedTime | null {
  const text = input.toLowerCase().replace(/,/g, ' ').replace(/\s+/g, ' ').trim()
  if (!text) return null
  const current = wallTime(now, zone)
  const today: Day = {
    year: Number(current.slice(0, 4)),
    month: Number(current.slice(5, 7)),
    day: Number(current.slice(8, 10))
  }
  const at = (date: Day, [hour, minute]: [number, number]): ParsedTime => {
    try {
      const dueAt = wallTimeToUtc(
        `${date.year}-${pad(date.month)}-${pad(date.day)}T${pad(hour)}:${pad(minute)}:00`,
        zone
      )
      return dueAt <= now ? { error: 'That time has passed.' } : { dueAt }
    } catch (error) {
      return { error: error instanceof Error ? error.message : 'Enter a valid time.' }
    }
  }
  const relative = /^(?:in )?(\d{1,3}) ?([a-z]+)$/.exec(text)
  if (relative && UNITS[relative[2]!] !== undefined) {
    const amount = Number(relative[1])
    const unit = UNITS[relative[2]!]!
    if (!amount) return null
    if (unit > 0) return { dueAt: Math.ceil((now + amount * unit) / MINUTE) * MINUTE }
    return at(shift(today, amount * -unit), [MORNING, 0])
  }
  if (text === 'later today' || text === 'later') {
    const dueAt = Math.ceil((now + 3 * 60 * MINUTE) / (15 * MINUTE)) * 15 * MINUTE
    return wallTime(dueAt, zone).slice(0, 10) === current.slice(0, 10)
      ? { dueAt }
      : { error: 'It’s too late today. Try “tomorrow”.' }
  }
  // The first Monday after tomorrow: next Monday, except on a Sunday, whose next Monday is
  // tomorrow, so "next week" never means the same morning as "tomorrow".
  if (text === 'next week') return at(shift(today, 8 - weekday(today)), [MORNING, 0])
  if (text === 'weekend' || text === 'this weekend') {
    const days = (6 - weekday(today) + 7) % 7 || 7
    return at(shift(today, days), [MORNING, 0])
  }
  // Split "<date part> [at] <time part>"; the time part is optional.
  const words = text.split(' ')
  for (let split = words.length; split >= 0; split--) {
    const datePart = words.slice(0, split).filter((word) => word !== 'at')
    const timeText = words
      .slice(split)
      .filter((word) => word !== 'at')
      .join(' ')
    const time = timeText ? clock(timeText.replace(/ (am|pm|a|p)$/, '$1')) : null
    if (timeText && !time) continue
    const date = resolveDate(datePart, today)
    if (date === undefined) continue
    if (date === null) {
      if (!time) continue
      const result = at(today, time)
      // A bare time that already passed today means the next occurrence.
      return 'error' in result && result.error === 'That time has passed.'
        ? at(shift(today, 1), time)
        : result
    }
    return at(date, time ?? NAMED[datePart.at(-1) ?? ''] ?? [MORNING, 0])
  }
  return null
}

// undefined = not a date; null = no date words (time only).
function resolveDate(words: string[], today: Day): Day | null | undefined {
  if (!words.length) return null
  const [first, ...rest] = words
  if (words.length === 1 && NAMED[first!])
    return first === 'tonight' || first === 'night' ? today : null
  if (NAMED[words.at(-1)!]) {
    const base = resolveDate(words.slice(0, -1), today)
    return base === null ? today : base
  }
  if (first === 'today' && rest.length === 0) return today
  if (first === 'yesterday' && rest.length === 0) return shift(today, -1)
  if (first === 'tomorrow' || first === 'tmrw' || first === 'tmr')
    return rest.length === 0 ? shift(today, 1) : undefined
  const day = words[0] === 'next' || words[0] === 'this' ? words.slice(1) : words
  if (day.length === 1 && WEEKDAY.test(day[0]!)) {
    const target = WEEKDAYS.indexOf(day[0]!.slice(0, 3))
    return shift(today, (target - weekday(today) + 7) % 7 || 7)
  }
  const iso = words.length === 1 && /^(\d{4})-(\d{2})-(\d{2})$/.exec(words[0]!)
  if (iso) return valid({ year: +iso[1]!, month: +iso[2]!, day: +iso[3]! })
  // "oct 20", "20 oct", "october 20 2027"
  let month: number | undefined, date: number | undefined, year: number | undefined
  for (const word of words) {
    if (MONTH.test(word) && month === undefined) month = MONTHS.indexOf(word.slice(0, 3)) + 1
    else if (/^\d{1,2}(st|nd|rd|th)?$/.test(word) && date === undefined) date = parseInt(word, 10)
    else if (/^\d{4}$/.test(word) && year === undefined) year = Number(word)
    else return undefined
  }
  if (!month || !date) return undefined
  const candidate = valid({ year: year ?? today.year, month, day: date })
  if (!candidate) return undefined
  const isPast =
    candidate.year * 10000 + candidate.month * 100 + candidate.day <
    today.year * 10000 + today.month * 100 + today.day
  return year === undefined && isPast ? valid({ ...candidate, year: today.year + 1 }) : candidate
}

function valid(date: Day): Day | undefined {
  const value = new Date(Date.UTC(date.year, date.month - 1, date.day))
  return value.getUTCMonth() + 1 === date.month && value.getUTCDate() === date.day
    ? date
    : undefined
}

export function describeTime(dueAt: number, now: number, zone: string) {
  const day = (instant: number) => wallTime(instant, zone).slice(0, 10)
  const current = day(now)
  const tomorrow = shift(
    { year: +current.slice(0, 4), month: +current.slice(5, 7), day: +current.slice(8, 10) },
    1
  )
  const target = day(dueAt)
  const relative =
    target === current
      ? 'Today'
      : target === `${tomorrow.year}-${pad(tomorrow.month)}-${pad(tomorrow.day)}`
        ? 'Tomorrow'
        : null
  const date = new Intl.DateTimeFormat(undefined, {
    timeZone: zone,
    ...(relative ? {} : { weekday: 'short' as const }),
    month: 'short',
    day: 'numeric',
    ...(target.slice(0, 4) === current.slice(0, 4) ? {} : { year: 'numeric' as const })
  }).format(dueAt)
  const time = new Intl.DateTimeFormat(undefined, {
    timeZone: zone,
    hour: 'numeric',
    minute: '2-digit'
  }).format(dueAt)
  return `${relative ? `${relative}, ` : ''}${date}, ${time}`
}

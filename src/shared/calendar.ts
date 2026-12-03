import { wallTime, wallTimeToUtc } from './schedules'

// Calendar days in an IANA zone, shared by the schedule time parser and Ask AI's periods.
export type Day = { year: number; month: number; day: number }
export const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
export const WEEKDAY =
  /^(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)$/
export const MONTHS = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec'
]
export const MONTH =
  /^(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/
// Normalizes overflow, so day 0 is the last day of the previous month.
export const shift = (date: Day, days: number): Day => {
  const value = new Date(Date.UTC(date.year, date.month - 1, date.day + days))
  return { year: value.getUTCFullYear(), month: value.getUTCMonth() + 1, day: value.getUTCDate() }
}
export const weekday = (date: Day) =>
  new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay()
export const pad = (value: number) => String(value).padStart(2, '0')
export function dayOf(instant: number, zone: string): Day {
  const wall = wallTime(instant, zone)
  return {
    year: Number(wall.slice(0, 4)),
    month: Number(wall.slice(5, 7)),
    day: Number(wall.slice(8, 10))
  }
}

// The instant a zone day starts; a day whose midnight a clock change skips starts an hour later.
function start(date: Day, zone: string) {
  const day = `${date.year}-${pad(date.month)}-${pad(date.day)}`
  try {
    return wallTimeToUtc(`${day}T00:00`, zone)
  } catch {
    return wallTimeToUtc(`${day}T01:00`, zone)
  }
}

export type Period = { from: number; to: number; label: string }
const MONTH_NAMES =
  'January February March April May June July August September October November December'.split(' ')
const DAY_NAMES = 'Sunday Monday Tuesday Wednesday Thursday Friday Saturday'.split(' ')
const TR_MONTHS = 'ocak şubat mart nisan mayıs haziran temmuz ağustos eylül ekim kasım aralık'.split(' ')
const TR_DAYS = 'pazar pazartesi salı çarşamba perşembe cuma cumartesi'.split(' ')
const UNITS: Record<string, 'day' | 'week' | 'month' | 'year'> = {
  day: 'day',
  days: 'day',
  gün: 'day',
  week: 'week',
  weeks: 'week',
  hafta: 'week',
  month: 'month',
  months: 'month',
  ay: 'month',
  year: 'year',
  years: 'year',
  yıl: 'year',
  sene: 'year'
}
// A Turkish month or weekday, also with a locative ending ("eylülde", "salıda").
const turkish = (word: string, names: string[]) =>
  names.findIndex(
    (name) => word === name || ['da', 'de', 'ta', 'te'].some((end) => word === name + end)
  )
// A day of the month ("15", "15th") or a year ("2025") written next to a month name.
const dayNumber = (word: string) => {
  const value = Number(/^(\d{1,2})(?:st|nd|rd|th)?$/.exec(word)?.[1] ?? 0)
  return value >= 1 && value <= 31 ? value : null
}
const yearNumber = (word: string) => (/^(?:19|20)\d{2}$/.test(word) ? Number(word) : null)
const valid = (date: Day) => {
  const value = shift(date, 0)
  return value.month === date.month && value.day === date.day
}

// The past period a question names ("yesterday", "last week", "in September", "on September 15",
// "geçen ay") as a half-open range of instants in the zone; null when it names none. Calendar
// periods ("last week") are whole weeks, months or years; "past"/"son" periods count back from
// today.
export function askPeriod(question: string, now: number, zone: string): Period | null {
  const words = question
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
  const today = dayOf(now, zone),
    tomorrow = shift(today, 1),
    monday = shift(today, -((weekday(today) + 6) % 7))
  const first = (months: number): Day =>
    shift({ year: today.year, month: today.month + months, day: 1 }, 0)
  const back = (amount: number, unit: 'day' | 'week' | 'month' | 'year'): Day =>
    unit === 'day' || unit === 'week'
      ? shift(today, -amount * (unit === 'week' ? 7 : 1))
      : shift({ ...today, month: today.month - amount * (unit === 'year' ? 12 : 1) }, 0)
  const range = (from: Day, to: Day, label: string): Period => ({
    from: start(from, zone),
    to: start(to, zone),
    label
  })
  const onDay = (date: Day) =>
    range(
      date,
      shift(date, 1),
      `${MONTH_NAMES[date.month - 1]} ${date.day}${date.year === today.year ? '' : `, ${date.year}`}`
    )
  for (let i = 0; i < words.length; i++) {
    const [word = '', next = '', after = ''] = words.slice(i, i + 3)
    const unit = UNITS[next]
    if (
      (word === 'last' || word === 'past' || word === 'son') &&
      /^\d{1,3}$/.test(next) &&
      UNITS[after]
    ) {
      const amount = Math.max(1, Number(next))
      return range(
        back(amount, UNITS[after]!),
        tomorrow,
        `the last ${amount} ${UNITS[after]}${amount === 1 ? '' : 's'}`
      )
    }
    if (word === 'past' && unit) return range(back(1, unit), tomorrow, `the past ${unit}`)
    if (/^(last|previous|geçen|önceki)$/.test(word) && unit && unit !== 'day')
      return unit === 'week'
        ? range(shift(monday, -7), monday, 'last week')
        : unit === 'month'
          ? range(first(-1), first(0), 'last month')
          : range(
              { year: today.year - 1, month: 1, day: 1 },
              { year: today.year, month: 1, day: 1 },
              'last year'
            )
    if ((word === 'this' || word === 'bu') && unit && unit !== 'day')
      return range(
        unit === 'week'
          ? monday
          : unit === 'month'
            ? first(0)
            : { year: today.year, month: 1, day: 1 },
        tomorrow,
        `this ${unit}`
      )
    if (word === 'today' || word === 'bugün') return range(today, tomorrow, 'today')
    if (word === 'yesterday' || word === 'dün') return range(shift(today, -1), today, 'yesterday')
  }
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!,
      previous = words[i - 1] ?? '',
      following = words[i + 1] ?? ''
    if (/^\d{4}$/.test(word) && /^\d{2}$/.test(following) && /^\d{2}$/.test(words[i + 2] ?? '')) {
      const date = { year: Number(word), month: Number(following), day: Number(words[i + 2]) }
      if (valid(date)) return onDay(date)
    }
    // A short or ambiguous month word ("may", "march", "oct") counts after a preposition or a
    // day, or before a number; a full month name always does.
    const anchored =
      /^(in|on|since|during|of|from)$/.test(previous) ||
      /^\d/.test(following) ||
      dayNumber(previous) !== null
    const english =
      MONTH.test(word) && (anchored || (word.length > 3 && word !== 'march'))
        ? MONTHS.indexOf(word.slice(0, 3))
        : -1
    const month = english >= 0 ? english : turkish(word, TR_MONTHS)
    if (month >= 0) {
      // A day and a year written with the month ("September 15", "15 September", "the 15th of
      // September", "15 eylül", "September 2025", "15 Eylül 2025") come first. Without a year,
      // the latest such day or month up to today is meant.
      const before = dayNumber(previous) ?? (previous === 'of' ? dayNumber(words[i - 2] ?? '') : null)
      const after = before === null ? dayNumber(following) : null
      const date = before ?? after
      const year =
        yearNumber((after === null ? following : words[i + 2]) ?? '') ??
        (before === null ? yearNumber(previous) : null) ??
        (date === null
          ? month + 1 <= today.month
            ? today.year
            : today.year - 1
          : (month + 1) * 100 + date <= today.month * 100 + today.day
            ? today.year
            : today.year - 1)
      if (date !== null && valid({ year, month: month + 1, day: date }))
        return onDay({ year, month: month + 1, day: date })
      return range(
        { year, month: month + 1, day: 1 },
        shift({ year, month: month + 2, day: 1 }, 0),
        `${MONTH_NAMES[month]}${year === today.year ? '' : ` ${year}`}`
      )
    }
    const day = /^(sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/.test(word)
      ? WEEKDAYS.indexOf(word.slice(0, 3))
      : turkish(word, TR_DAYS)
    if (day >= 0) {
      const date = shift(today, -((weekday(today) - day + 7) % 7 || 7))
      return range(date, shift(date, 1), DAY_NAMES[day]!)
    }
  }
  return null
}

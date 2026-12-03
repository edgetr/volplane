import { Invite, type InviteTime } from '../../shared/contracts'
import { wallTime } from '../../shared/schedules'

// A calendar invite's first event, read from iCalendar text (RFC 5545) without a dependency:
// lines unfolded, then SUMMARY, DTSTART/DTEND (or DURATION), LOCATION, ORGANIZER, the calendar's
// METHOD and the event's STATUS. A time with a TZID is converted to UTC through that zone: an IANA
// name directly, a Windows or custom one through the calendar's own VTIMEZONE rules. A time
// without a zone (floating) is read in this computer's zone, and a date alone is an all-day date.

type Line = { name: string; params: Record<string, string>; value: string }
type Observance = { onset: number; from: number; to: number; rule: Rule | null; until: number | null; dates: number[] }
type Rule = { month: number; week: number; weekday: number }

// Bounds on the work one calendar can ask for, since invites are read synchronously during sync:
// its size, its lines, the parameters on one line, the time zones it defines, the observances in
// one and the dates one lists, and a TZID long enough to hold a zone name after a prefix.
const MAX_TEXT = 1000000
// The furthest moment from 1970 a Date holds (±100,000,000 days).
const MAX_INSTANT = 8.64e15
const MAX_LINES = 20000
const MAX_PARAMS = 100
const MAX_ZONES = 100
const MAX_OBSERVANCES = 200
const MAX_DATES = 500
const MAX_TZID = 256
// A zone name has at most three segments (America/Argentina/Buenos_Aires).
const ZONE_SEGMENTS = 3
const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

function lines(ics: string): Line[] {
  const result: Line[] = []
  for (const raw of ics.replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n', MAX_LINES)) {
    const line = parseLine(raw)
    if (line) result.push(line)
  }
  return result
}
// NAME *(;PARAM=VALUE) : VALUE, where a quoted parameter value may hold ; : and ,.
function parseLine(raw: string): Line | null {
  const name = /^[A-Za-z0-9-]+/.exec(raw)?.[0]
  if (!name) return null
  const params: Record<string, string> = {}
  let at = name.length
  for (let count = 0; raw[at] === ';'; count++) {
    // A line with more parameters than any property takes is no line this reader uses.
    if (count >= MAX_PARAMS) return null
    const key = /^[A-Za-z0-9-]+/.exec(raw.slice(at + 1))?.[0]
    if (!key || raw[at + 1 + key.length] !== '=') return null
    at += key.length + 2
    let value = ''
    for (;;) {
      if (raw[at] === '"') {
        const close = raw.indexOf('"', at + 1)
        if (close < 0) return null
        value += raw.slice(at + 1, close)
        at = close + 1
      } else {
        const end = raw.slice(at).search(/[;:,]/)
        if (end < 0) return null
        value += raw.slice(at, at + end)
        at += end
      }
      if (raw[at] !== ',') break
      value += ','
      at++
    }
    params[key.toUpperCase()] = value
  }
  if (raw[at] !== ':') return null
  return { name: name.toUpperCase(), params, value: raw.slice(at + 1) }
}
const unescape = (value: string) =>
  value.replace(/\\([nN,;\\])/g, (_match, char: string) => (char === 'n' || char === 'N' ? '\n' : char))
const clean = (value: string, max: number) =>
  unescape(value)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max)

// "20261030T140000" as milliseconds of that wall time read as UTC, or a date's midnight.
function wall(value: string): { ms: number; date: boolean; utc: boolean } | null {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(value.trim())
  if (!match) return null
  const [, y, mo, d, h, mi, s, z] = match
  const ms = Date.UTC(+y!, +mo! - 1, +d!, +(h ?? 0), +(mi ?? 0), +(s ?? 0))
  const check = new Date(ms)
  if (check.getUTCFullYear() !== +y! || check.getUTCMonth() !== +mo! - 1 || check.getUTCDate() !== +d!)
    return null
  return { ms, date: h === undefined, utc: !!z }
}
const offset = (value: string) => {
  const match = /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(value.trim())
  if (!match) return null
  const [, sign, h, m, s] = match
  return (sign === '-' ? -1 : 1) * ((+h! * 60 + +m!) * 60 + +(s ?? 0)) * 1000
}
function ianaZone(tzid: string): string | null {
  if (tzid.length > MAX_TZID) return null
  const parts = tzid.split('/').filter(Boolean)
  // Some calendars prefix the name ("/mozilla.org/20070129_1/Europe/London"), so the name is
  // looked for among the last segments, longest first.
  for (let start = Math.max(0, parts.length - ZONE_SEGMENTS); start < parts.length; start++) {
    const zone = parts.slice(start).join('/')
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: zone })
      return zone
    } catch {
      /* Not a zone this system knows. */
    }
  }
  return null
}
// The UTC instant of a wall time in an IANA zone. A time a clock change skips moves forward with
// the clock, and one it repeats is its first occurrence, as calendar apps read them.
function inZone(ms: number, zone: string) {
  const offsetAt = (instant: number) => Date.parse(`${wallTime(instant, zone)}Z`) - instant
  const first = ms - offsetAt(ms)
  const second = ms - offsetAt(first)
  const matches = [first, second, ms - offsetAt(ms - 86400000), ms - offsetAt(ms + 86400000)]
    .filter((instant) => Date.parse(`${wallTime(instant, zone)}Z`) === ms)
    .sort((a, b) => a - b)
  return matches[0] ?? ms - offsetAt(ms - 86400000)
}
// The day of the month of a rule's nth (or, counted from the end, -nth) weekday.
function ruleDay(year: number, rule: Rule) {
  if (rule.week > 0) {
    const first = new Date(Date.UTC(year, rule.month - 1, 1)).getUTCDay()
    return 1 + ((rule.weekday - first + 7) % 7) + (rule.week - 1) * 7
  }
  const days = new Date(Date.UTC(year, rule.month, 0)).getUTCDate()
  const last = new Date(Date.UTC(year, rule.month - 1, days)).getUTCDay()
  return days - ((last - rule.weekday + 7) % 7) + (rule.week + 1) * 7
}
function parseRule(value: string): { rule: Rule | null; until: number | null } {
  const fields = Object.fromEntries(
    value.split(';').map((part) => {
      const [key, ...rest] = part.split('=')
      return [key!.toUpperCase(), rest.join('=')]
    })
  )
  const until = fields.UNTIL ? (wall(fields.UNTIL)?.ms ?? null) : null
  const day = /^([+-]?\d)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(fields.BYDAY ?? '')
  const month = Number(fields.BYMONTH)
  if (fields.FREQ !== 'YEARLY' || !day || !(month >= 1 && month <= 12)) return { rule: null, until }
  const week = Number(day[1] ?? (fields.BYSETPOS || 1))
  if (!week || week < -5 || week > 5) return { rule: null, until }
  return { rule: { month, week, weekday: DAYS.indexOf(day[2]!) }, until }
}
// The offset a VTIMEZONE gives a wall time: that of the observance that began last before it.
function zoneOffset(observances: Observance[], ms: number) {
  let best: { onset: number; to: number } | null = null
  const year = new Date(ms).getUTCFullYear()
  for (const observance of observances) {
    const onsets = [observance.onset, ...observance.dates]
    if (observance.rule)
      for (const y of [year - 1, year, year + 1]) {
        // Rules usually start in 1601 or 1970, so the onset's time of day can be negative.
        const time = ((observance.onset % 86400000) + 86400000) % 86400000
        const onset = Date.UTC(y, observance.rule.month - 1, ruleDay(y, observance.rule)) + time
        if (onset >= observance.onset && (observance.until === null || onset - observance.from <= observance.until))
          onsets.push(onset)
      }
    for (const onset of onsets)
      if (onset <= ms && (!best || onset > best.onset)) best = { onset, to: observance.to }
  }
  if (best) return best.to
  const earliest = [...observances].sort((a, b) => a.onset - b.onset)[0]
  return earliest ? earliest.from : 0
}

function time(line: Line | undefined, zones: Map<string, Observance[]>, localZone: string): InviteTime | null {
  if (!line) return null
  const value = wall(line.value)
  if (!value) return null
  if (value.date || line.params.VALUE?.toUpperCase() === 'DATE') {
    const date = new Date(value.ms).toISOString().slice(0, 10)
    return { date }
  }
  if (value.utc) return { at: value.ms }
  const tzid = line.params.TZID
  const iana = tzid ? ianaZone(tzid) : null
  const rules = tzid ? zones.get(tzid) : undefined
  if (iana) return { at: inZone(value.ms, iana) }
  if (rules?.length) return { at: value.ms - zoneOffset(rules, value.ms) }
  return { at: inZone(value.ms, localZone) }
}
// DURATION as milliseconds: [+]P[nW][nD][T[nH][nM][nS]], null when it isn't one. It may be past
// what a date can hold (Infinity for the longest), which the end it gives is checked for.
function duration(value: string) {
  const match = /^\+?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value.trim())
  if (!match) return null
  const [, w, d, h, m, s] = match.map((part) => Number(part ?? 0))
  return ((((w! * 7 + d!) * 24 + h!) * 60 + m!) * 60 + s!) * 1000
}
// A moment a Date can hold, or null.
const instant = (ms: number) => (Number.isSafeInteger(ms) && Math.abs(ms) <= MAX_INSTANT ? ms : null)
// A date `days` after another, or null when it falls outside the four-digit years an invite holds.
function addDays(date: string, days: number) {
  const ms = Number.isSafeInteger(days) ? instant(Date.parse(`${date}T00:00:00Z`) + days * 86400000) : null
  const value = ms === null ? '' : new Date(ms).toISOString().slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null
}

// Any calendar text, however malformed, gives an invite or null and never throws: a message whose
// calendar can't be read shows no invite card, and its file stays listed to download.
export function parseInvite(ics: string, localZone = Intl.DateTimeFormat().resolvedOptions().timeZone): Invite | null {
  try {
    return readInvite(ics, localZone)
  } catch {
    return null
  }
}
function readInvite(ics: string, localZone: string): Invite | null {
  if (ics.length > MAX_TEXT || !/BEGIN:VEVENT/i.test(ics)) return null
  const zones = new Map<string, Observance[]>()
  const stack: string[] = []
  let method = '',
    zone: { id: string; observances: Observance[] } | null = null,
    observance: Record<string, Line> | null = null,
    event: Record<string, Line> | null = null,
    done = false
  for (const line of lines(ics)) {
    if (line.name === 'BEGIN') {
      const kind = line.value.trim().toUpperCase()
      stack.push(kind)
      if (kind === 'VTIMEZONE') zone = { id: '', observances: [] }
      else if ((kind === 'STANDARD' || kind === 'DAYLIGHT') && zone) observance = {}
      else if (kind === 'VEVENT' && !done) event = {}
      continue
    }
    if (line.name === 'END') {
      const kind = stack.pop()
      if (kind === 'VTIMEZONE' && zone) {
        if (zone.id && zones.size < MAX_ZONES) zones.set(zone.id, zone.observances)
        zone = null
      } else if ((kind === 'STANDARD' || kind === 'DAYLIGHT') && zone && observance) {
        const start = observance.DTSTART && wall(observance.DTSTART.value)
        const from = observance.TZOFFSETFROM && offset(observance.TZOFFSETFROM.value)
        const to = observance.TZOFFSETTO && offset(observance.TZOFFSETTO.value)
        if (start && to !== null && to !== undefined && zone.observances.length < MAX_OBSERVANCES) {
          const { rule, until } = observance.RRULE ? parseRule(observance.RRULE.value) : { rule: null, until: null }
          const dates = (observance.RDATE?.value.split(',', MAX_DATES) ?? []).flatMap((value) => {
            const parsed = wall(value)
            return parsed ? [parsed.ms] : []
          })
          zone.observances.push({ onset: start.ms, from: from ?? to, to, rule, until, dates })
        }
        observance = null
      } else if (kind === 'VEVENT' && event) done = true
      continue
    }
    const where = stack.at(-1)
    if (where === 'VCALENDAR' && line.name === 'METHOD') method = line.value.trim().toUpperCase()
    else if (where === 'VTIMEZONE' && zone && line.name === 'TZID') zone.id = line.value.trim()
    else if ((where === 'STANDARD' || where === 'DAYLIGHT') && observance) observance[line.name] ??= line
    else if (where === 'VEVENT' && event && !done) event[line.name] ??= line
  }
  if (!event || !done) return null
  const start = time(event.DTSTART, zones, localZone)
  if (!start) return null
  let end = time(event.DTEND, zones, localZone) ?? undefined
  // A duration that ends past what a date can hold makes the event unreadable; one that isn't a
  // duration is ignored.
  const length = !end && event.DURATION ? duration(event.DURATION.value) : null
  if (length !== null) {
    if ('at' in start) {
      const at = instant(start.at + length)
      if (at === null) return null
      end = { at }
    } else {
      const date = addDays(start.date, Math.max(1, Math.round(length / 86400000)))
      if (date === null) return null
      end = { date }
    }
  }
  const organizer = event.ORGANIZER
  const address = organizer?.value.replace(/^mailto:/i, '').trim() ?? ''
  const name = organizer?.params.CN ? clean(organizer.params.CN, 300) : ''
  const shownOrganizer = name && address && name !== address ? `${name} <${address}>` : name || address
  const result = Invite.safeParse({
    summary: event.SUMMARY ? clean(event.SUMMARY.value, 1000) : '',
    start,
    ...(end ? { end } : {}),
    ...(event.LOCATION && clean(event.LOCATION.value, 2000) ? { location: clean(event.LOCATION.value, 2000) } : {}),
    ...(shownOrganizer ? { organizer: shownOrganizer.slice(0, 1000) } : {}),
    ...(method === 'CANCEL' || event.STATUS?.value.trim().toUpperCase() === 'CANCELLED' ? { cancelled: true } : {}),
    ics
  })
  return result.success ? result.data : null
}

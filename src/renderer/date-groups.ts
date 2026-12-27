// Date sections for the mail list: Today, Yesterday, Last 7 days, Earlier this month, then months.
// Days are calendar days in the display timezone, so DST and late-evening mail land on the right day.

export type ListItem<T> = { kind: 'header'; key: string; label: string } | { kind: 'row'; row: T }

// One fixed height for every header, by density; rows keep their measured height.
export const GROUP_HEADER_HEIGHT = 36
export const groupHeaderHeight = (density: 'compact' | 'comfortable') => (density === 'compact' ? 26 : GROUP_HEADER_HEIGHT)

type Group = { key: string; rank: number; label: string | Day }
type Day = { year: number; month: number; day: number; serial: number }

function dayReader(timeZone?: string) {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric'
  })
  return (date: number): Day => {
    const parts = format.formatToParts(date)
    const read = (type: string) => Number(parts.find((value) => value.type === type)?.value)
    const year = read('year'),
      month = read('month'),
      day = read('day')
    return { year, month, day, serial: Date.UTC(year, month - 1, day) / 86_400_000 }
  }
}

function group(date: Day, today: Day): Group {
  const days = today.serial - date.serial
  // Mail dated ahead of this Mac's clock still reads as today.
  if (days <= 0) return { key: 'today', rank: 0, label: 'Today' }
  if (days === 1) return { key: 'yesterday', rank: 1, label: 'Yesterday' }
  if (days < 7) return { key: 'week', rank: 2, label: 'Last 7 days' }
  const months = (today.year - date.year) * 12 + today.month - date.month
  if (months === 0) return { key: 'month', rank: 3, label: 'Earlier this month' }
  return { key: `${date.year}-${date.month}`, rank: 3 + months, label: date }
}

// Month names carry the year only outside the current year.
const monthLabel = (date: Day, today: Day, locale?: string) =>
  new Intl.DateTimeFormat(locale, {
    month: 'long',
    ...(date.year === today.year ? {} : { year: 'numeric' }),
    timeZone: 'UTC'
  }).format(Date.UTC(date.year, date.month - 1, 1))

// Rows interleaved with section headers. A list that is not newest-first gets no headers,
// since its sections would repeat. A first section of today's mail has no header.
export function groupRows<T extends { date: number }>(
  rows: readonly T[],
  now: number,
  options: { timeZone?: string; locale?: string } = {}
): ListItem<T>[] {
  const plain = rows.map((row): ListItem<T> => ({ kind: 'row', row }))
  if (!rows.length || rows.some((row) => Number.isNaN(new Date(row.date).getTime()))) return plain
  const read = dayReader(options.timeZone)
  const today = read(now)
  const groups = rows.map((row) => group(read(row.date), today))
  if (groups.some((value, index) => index > 0 && value.rank < groups[index - 1]!.rank)) return plain
  const items: ListItem<T>[] = []
  groups.forEach((value, index) => {
    if (index === 0 ? value.rank > 0 : value.key !== groups[index - 1]!.key)
      items.push({
        kind: 'header',
        key: value.key,
        label:
          typeof value.label === 'string'
            ? value.label
            : monthLabel(value.label, today, options.locale)
      })
    items.push(plain[index]!)
  })
  return items
}

// offsets[i] is the top of item i; offsets[items.length] is the full height.
export function itemOffsets(
  items: readonly ListItem<unknown>[],
  rowHeight: number,
  headerHeight = GROUP_HEADER_HEIGHT
) {
  const offsets = new Array<number>(items.length + 1)
  offsets[0] = 0
  items.forEach((item, index) => {
    offsets[index + 1] = offsets[index]! + (item.kind === 'header' ? headerHeight : rowHeight)
  })
  return offsets
}

// The item under a vertical position, clamped to the list.
export function itemAt(offsets: readonly number[], y: number) {
  let low = 0,
    high = offsets.length - 2
  if (high < 0) return 0
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (offsets[middle]! <= y) low = middle
    else high = middle - 1
  }
  return low
}

// A narrower list can put the subject on a second line. Keep a visible cursor
// in view, or keep the top item if the user scrolled away from the cursor.
export function resizedListTop(
  before: readonly number[],
  after: readonly number[],
  top: number,
  previousHeight: number,
  height: number,
  cursor: number
) {
  if (before.length < 2) return 0
  const visible = cursor >= 0 && before[cursor]! < top + previousHeight && before[cursor + 1]! > top
  const index = visible ? cursor : itemAt(before, top)
  const size = after[index + 1]! - after[index]!
  const y = visible
    ? Math.max(0, Math.min(before[index]! - top, height - size))
    : Math.max(1 - size, before[index]! - top)
  return Math.max(0, Math.min(after[index]! - y, after[after.length - 1]! - height))
}

// The visible items plus overscan, as [start, end).
export function listWindow(
  offsets: readonly number[],
  top: number,
  height: number,
  overscan: number
) {
  const count = offsets.length - 1
  return {
    start: Math.max(0, itemAt(offsets, top) - overscan),
    end: Math.min(count, itemAt(offsets, top + height) + 1 + overscan)
  }
}

import { aiBridgeStub } from './ai-bridge-stub'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { App } from '../src/renderer/App'
import {
  groupRows,
  GROUP_HEADER_HEIGHT,
  itemAt,
  itemOffsets,
  listWindow,
  resizedListTop,
  type ListItem
} from '../src/renderer/date-groups'
import type { Bridge, Snapshot } from '../src/shared/contracts'

afterEach(cleanup)

// The list shape as headers and row dates, e.g. ['Yesterday', 3, 2] for a header and two rows.
const shape = (items: ListItem<{ date: number }>[]) =>
  items.map((item) => (item.kind === 'header' ? item.label : new Date(item.row.date).getUTCDate()))
const at = (now: number, dates: number[], timeZone: string) =>
  shape(
    groupRows(
      dates.map((date) => ({ date })),
      now,
      { timeZone, locale: 'en-US' }
    )
  )

describe('date groups', () => {
  // Sunday 18 Oct 2026, 12:00 in Istanbul (UTC+3, no DST).
  const istanbul = (month: number, day: number, hour = 12, year = 2026) =>
    Date.UTC(year, month - 1, day, hour - 3)
  const now = istanbul(10, 18)
  const zone = 'Europe/Istanbul'

  it('names Yesterday, Last 7 days, Earlier this month, then months, with no header for Today', () => {
    expect(
      at(
        now,
        [
          istanbul(10, 18, 9),
          istanbul(10, 17),
          istanbul(10, 12),
          istanbul(10, 11),
          istanbul(10, 1, 4),
          istanbul(9, 30),
          istanbul(1, 3),
          istanbul(12, 31, 20, 2025),
          istanbul(8, 2, 12, 2025)
        ],
        zone
      )
    ).toEqual([
      18,
      'Yesterday',
      17,
      'Last 7 days',
      12,
      'Earlier this month',
      11,
      1,
      'September',
      30,
      'January',
      3,
      'December 2025',
      31,
      'August 2025',
      2
    ])
  })

  it('reads days in the display timezone', () => {
    // 22:30 UTC on the 17th is 01:30 on the 18th in Istanbul, 18:30 on the 17th in New York.
    const late = Date.UTC(2026, 9, 17, 22, 30)
    expect(at(Date.UTC(2026, 9, 18, 16), [late], 'Europe/Istanbul')).toEqual([17])
    expect(at(Date.UTC(2026, 9, 18, 16), [late], 'America/New_York')).toEqual(['Yesterday', 17])
  })

  it('counts calendar days across DST changes, not elapsed hours', () => {
    const zone = 'America/New_York'
    // Clocks fall back on 1 Nov 2026: 00:30 on the 1st to 00:30 on the 2nd is 25 hours.
    const autumn = Date.UTC(2026, 10, 2, 5, 30)
    expect(at(autumn, [Date.UTC(2026, 10, 1, 4, 30)], zone)).toEqual(['Yesterday', 1])
    // 23:30 EDT on 31 Oct is 26 hours earlier but two days back.
    expect(at(autumn, [Date.UTC(2026, 10, 1, 3, 30)], zone)).toEqual(['Last 7 days', 1])
    // Clocks spring forward on 8 Mar 2026: 23:45 EST on the 7th is under 24 hours before 00:30 EDT on the 9th.
    expect(at(Date.UTC(2026, 2, 9, 4, 30), [Date.UTC(2026, 2, 8, 4, 45)], zone)).toEqual([
      'Last 7 days',
      8
    ])
  })
})

describe('list offsets', () => {
  const header = { kind: 'header', key: 'h', label: 'h' } as const
  const row = { kind: 'row', row: null } as const
  const offsets = itemOffsets([header, row, row, header, row], 40, 36)

  it('keeps the visible cursor across wrapping and unwrapping a virtual list', () => {
    const items = [header, ...Array(200).fill(row), header, row, row]
    const compact = itemOffsets(items, 32, 36)
    const wrapped = itemOffsets(items, 76, 36)
    const top = compact[100]! - 120
    const next = resizedListTop(compact, wrapped, top, 160, 160, 100)
    expect(next).toBe(wrapped[101]! - 160)
    expect(resizedListTop(wrapped, compact, next, 160, 160, 100)).toBe(compact[100]! - 84)
    expect(resizedListTop(compact, wrapped, compact[204]! - 160, 160, 160, 203)).toBe(wrapped[204]! - 160)
  })

  it('checks visibility before the toolbar wraps and places the cursor below it', () => {
    const rows = Array(420).fill(row)
    const compact = itemOffsets(rows, 32)
    const wrapped = itemOffsets(rows, 76)
    const top = resizedListTop(compact, wrapped, 7205.5, 283, 229, 233)
    expect(wrapped[233]! - top).toBe(229 - 76)
    // A taller viewport must not pull a previously offscreen cursor back into view.
    const away = wrapped[229]! + 28
    expect(resizedListTop(wrapped, compact, away, 229, 283, 233)).toBe(compact[229]! + 28)
  })

  it('respects scrolling away from the cursor when rows change height', () => {
    const wrapped = itemOffsets([header, row, row, header, row], 80, 36)
    expect(resizedListTop(offsets, wrapped, 121, 60, 60, 1)).toBe(201)
    expect(resizedListTop(offsets, wrapped, 81, 60, 60, -1)).toBe(121)
    expect(resizedListTop([0], [0], 0, 60, 60, -1)).toBe(0)
  })

  it('sums heights, finds the item under a position and windows the visible items', () => {
    expect(offsets).toEqual([0, 36, 76, 116, 152, 192])
    expect([-5, 0, 35, 36, 115, 116, 191, 1000].map((y) => itemAt(offsets, y))).toEqual([
      0, 0, 0, 1, 2, 3, 4, 4
    ])
    expect(listWindow(offsets, 80, 40, 0)).toEqual({ start: 2, end: 4 })
    expect(listWindow(offsets, 80, 40, 1)).toEqual({ start: 1, end: 5 })
    expect(listWindow(offsets, 0, 1000, 12)).toEqual({ start: 0, end: 5 })
    expect(listWindow([0], 0, 500, 12)).toEqual({ start: 0, end: 0 })
  })

  it('includes shorter midnight headers and both boundary items in a scrolled window', () => {
    const now = Date.UTC(2026, 9, 31, 2, 49)
    const rows = Array.from({ length: 250 }, (_, index) => ({ date: now - index * 60_000 }))
    const items = groupRows(rows, now, { timeZone: 'UTC' })
    expect(items[170]).toEqual({ kind: 'header', key: 'yesterday', label: 'Yesterday' })
    const offsets = itemOffsets(items, 40)
    const visible = listWindow(offsets, 6716, 640, 0)
    expect(visible).toEqual({ start: 167, end: 185 })
    const mounted = listWindow(offsets, 6716, 640, 12)
    expect(mounted).toEqual({ start: 155, end: 197 })
    expect(mounted.end - mounted.start).toBe(42)
    expect(mounted.end - mounted.start).toBeLessThanOrEqual(
      Math.ceil(640 / Math.min(40, GROUP_HEADER_HEIGHT)) + 1 + 2 * 12
    )
  })
})

it('moves the cursor across date headers and to the ends of the focused list', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  Element.prototype.scrollIntoView = () => {}
  Object.defineProperty(window, 'matchMedia', {
    value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
  })
  // Local noon on a day this many days back, so the sections hold on DST days too.
  const noon = (back: number) => {
    const value = new Date()
    return new Date(value.getFullYear(), value.getMonth(), value.getDate() - back, 12).getTime()
  }
  const rows = [
    ['today', noon(0)],
    ['yesterday', noon(1)],
    ['older', noon(400)],
    ['oldest', noon(800)]
  ].map(([id, date]) => ({
    id: id as string,
    from: '',
    subject: id as string,
    snippet: '',
    date: date as number,
    unread: false,
    count: 1,
    attachment: false,
    labels: ['INBOX']
  }))
  const snapshot: Snapshot = {
    status: {
      connection: 'connected',
      configured: true,
      account: { id: 'groups-account', email: 'owner@example.test', name: 'Owner' },
      sync: 'idle',
      notice: null,
      lastSync: 1,
      hasMore: false,
      cachedCount: rows.length,
      canModify: true
    },
    rows
  }
  window.volplane = {
    ...aiBridgeStub,
    snapshot: vi.fn(async () => snapshot),
    onStatus: () => () => {},
    onDraft: () => () => {},
    onOpenDraft: () => () => {},
    onReaderShortcut: () => () => {},
    onMenuCommand: () => () => {},
    publishCommands: vi.fn(async () => null),
    labels: vi.fn(async () => []),
    operations: vi.fn(async () => []),
    sends: vi.fn(async () => []),
    workflow: vi.fn(async () => {
      throw new Error('isolated workflow boundary')
    })
  } as unknown as Bridge
  render(<App />)
  const selected = async (id: string) =>
    (
      await screen.findByRole('button', {
        name: new RegExp(`^Selected\\. .*\\b${id}\\. 1 message\\.$`)
      })
    ).dataset.thread
  expect(await selected('today')).toBe('today')
  for (const id of ['yesterday', 'older', 'oldest', 'oldest']) {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'j' })
    expect(await selected(id)).toBe(id)
    expect(document.activeElement?.getAttribute('data-thread')).toBe(id)
  }
  for (const id of ['older', 'yesterday', 'today', 'today']) {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'k' })
    expect(await selected(id)).toBe(id)
    expect(document.activeElement?.getAttribute('data-thread')).toBe(id)
  }
  fireEvent.keyDown(document.activeElement!, { key: 'End', shiftKey: true })
  expect(await selected('today')).toBe('today')
  for (const [key, id] of [['End', 'oldest'], ['Home', 'today']] as const) {
    fireEvent.keyDown(document.activeElement!, { key })
    expect(await selected(id)).toBe(id)
    expect(document.activeElement?.getAttribute('data-thread')).toBe(id)
  }
})

// @vitest-environment node
import { expect, it } from 'vitest'
import { mergedWindow, rowAfter, windowRows, type ListWindow, type RowKey } from '../src/shared/lists'

type R = RowKey & { unread: boolean }
// Two accounts' Inboxes, with dates that interleave and tie.
const work: R[] = [9, 7, 7, 4, 2, 1].map((date, index) => ({ date, id: `w${index}`, unread: index % 2 === 0 }))
const personal: R[] = [8, 7, 5, 4, 3].map((date, index) => ({ date, id: `p${index}`, unread: index % 2 === 1 }))
// What each account answers for a window, as MailService.snapshot does from the cache.
const answer = (window: ListWindow) => [
  { accountId: 'work', ...windowRows(work, window) },
  { accountId: 'personal', ...windowRows(personal, window) }
]
const order = [...work.map((row) => ({ ...row, accountId: 'work' })), ...personal.map((row) => ({ ...row, accountId: 'personal' }))]
  .sort((a, b) => b.date - a.date || (a.id < b.id ? -1 : 1))
  .map((row) => row.id)

it('merges every account newest first, and pages through all of them with no row twice or missed', () => {
  const first = mergedWindow(answer({ limit: 4 }), { limit: 4 })
  expect(first.rows.map((row) => [row.id, row.accountId])).toEqual([
    ['w0', 'work'],
    ['p0', 'personal'],
    ['p1', 'personal'],
    ['w1', 'work']
  ])
  expect(first.rest).toBe(true)
  const seen = [...first.rows]
  let page = first
  while (page.rest) {
    const last = seen.at(-1)!
    const after = { date: last.date, id: last.id }
    page = mergedWindow(answer({ limit: 4, after }), { limit: 4, after })
    expect(page.rows.every((row) => rowAfter(row, after))).toBe(true)
    seen.push(...page.rows)
  }
  expect(seen.map((row) => row.id)).toEqual(order)
  // Read again through the last row shown: every row it showed, in the same order.
  const through = { date: seen[6]!.date, id: seen[6]!.id }
  expect(mergedWindow(answer({ through }), { through }).rows.map((row) => row.id)).toEqual(order.slice(0, 7))
})

it('the Unread filter applies in every account before the merge', () => {
  const unread = mergedWindow(answer({ limit: 3, unread: true }), { limit: 3, unread: true })
  expect(unread.rows.map((row) => row.id)).toEqual(['w0', 'p1', 'w2'])
  expect(unread.rows.every((row) => row.unread)).toBe(true)
  expect(unread.rest).toBe(true)
})

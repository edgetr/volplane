import { z } from 'zod'
import { Id } from './id'

// Rows a list view asks for at a time; scrolling near the end asks for the next ones.
export const LIST_PAGE = 100
// The most rows one request returns (a view scrolled that far down).
export const LIST_MAX = 20000
// A row's place in a list, which is newest first and then by conversation ID.
export const RowKey = z.object({ date: z.number().int().nonnegative(), id: Id }).strict()
export type RowKey = z.infer<typeof RowKey>
// Which rows of a list a window asks for (keyset paging): its first `limit` rows, the `limit`
// rows after `after` (the next page), or every row down to and including `through` (the rows it
// already has, read again). `unread` leaves out read conversations (the Unread filter); `waiting`
// lists only the Inbox's conversations waiting on the user's reply (Waiting on you).
export const ListWindow = {
  limit: z.number().int().min(1).max(LIST_MAX).optional(),
  after: RowKey.optional(),
  through: RowKey.optional(),
  unread: z.boolean().optional(),
  waiting: z.boolean().optional()
}
export type ListWindow = { limit?: number; after?: RowKey; through?: RowKey; unread?: boolean; waiting?: boolean }
// Whether a row comes after a key in a list's order.
export const rowAfter = (row: RowKey, key: RowKey) => row.date < key.date || (row.date === key.date && row.id > key.id)
// The rows of a list (newest first, then by ID) a window asks for, and whether the list holds
// more after them.
export function windowRows<T extends RowKey & { unread: boolean }>(
  rows: T[],
  window: ListWindow
): { rows: T[]; rest: boolean } {
  const { after, through } = window
  const from = rows.filter((row) => (!window.unread || row.unread) && (!after || rowAfter(row, after)))
  const taken = through
    ? from.filter((row) => !rowAfter(row, through)).slice(0, LIST_MAX)
    : from.slice(0, window.limit ?? LIST_PAGE)
  return { rows: taken, rest: from.length > taken.length }
}

// All inboxes: each account's rows for the same window, merged into that window over all of them
// (newest first, then by conversation ID, then account). Keyset paging holds across accounts: the
// rows after a key are each account's rows after it, so no row is skipped or listed twice.
export function mergedWindow<T extends RowKey>(
  parts: { accountId: string; rows: T[]; rest?: boolean }[],
  window: ListWindow
): { rows: (T & { accountId: string })[]; rest: boolean } {
  const rows = parts
    .flatMap(({ accountId, rows }) => rows.map((row) => ({ ...row, accountId })))
    .sort((a, b) => b.date - a.date || (a.id < b.id ? -1 : a.id > b.id ? 1 : a.accountId < b.accountId ? -1 : 1))
  const taken = rows.slice(0, window.through ? LIST_MAX : (window.limit ?? LIST_PAGE))
  return { rows: taken, rest: taken.length < rows.length || parts.some((part) => !!part.rest) }
}

// @vitest-environment node
// Done lists the conversations the user is done with from the cache's row columns (out of the
// Inbox, Trash and Spam, with received mail), and scrolls on past the cache with its own Gmail
// listing. Supplemental: synthetic conversations and a fake Gmail adapter; no real mail.
import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MailRepository } from '../src/data/repository'
import { Backfill, DONE_QUERY } from '../src/main/mail/backfill'
import type { Message, Thread } from '../src/shared/contracts'

const account = { id: 'done-account', email: 'owner@example.invalid', name: 'Owner' }
const dirs: string[] = []
const open = (path?: string) => {
  if (!path) {
    const dir = mkdtempSync(join(tmpdir(), 'volplane-done-'))
    dirs.push(dir)
    path = join(dir, 'mail.sqlite3')
  }
  const repo = new MailRepository(path)
  repo.setAccount(account)
  return { repo, path }
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const message = (thread: string, id: string, date: number, labels: string[]): Message => ({
  id,
  threadId: thread,
  from: 'Ada <ada@example.invalid>',
  to: account.email,
  subject: `Subject ${thread}`,
  date,
  labels,
  text: `Body of ${id}`,
  html: '',
  attachments: []
})
// A conversation of one message per label set, a minute apart, the last at `date`.
const conversation = (id: string, date: number, ...labels: string[][]): Thread => ({
  id,
  messages: labels.map((set, index) => message(id, `${id}-${index}`, date - (labels.length - 1 - index) * 60000, set))
})
const state = { cursor: '1', lastSync: 1 }
const done = (repo: MailRepository) => repo.mailbox(account.id, 'DONE').map((row) => row.id)

it('lists conversations out of the Inbox, Trash and Spam that hold received mail, newest first', () => {
  const { repo } = open()
  const now = Date.now()
  repo.commit(
    account.id,
    [
      conversation('inbox', now, ['INBOX']),
      conversation('archived', now - 1000, []),
      conversation('labelled', now - 2000, ['Label_1', 'CATEGORY_UPDATES']),
      conversation('replied', now - 3000, [], ['SENT']),
      conversation('sent-only', now - 4000, ['SENT']),
      conversation('draft-only', now - 5000, ['DRAFT']),
      conversation('trashed', now - 6000, ['TRASH']),
      conversation('spam', now - 7000, ['SPAM']),
      // Archived once, then a reply brought it back to the Inbox.
      conversation('reopened', now - 8000, [], ['INBOX', 'UNREAD']),
      // One message in Trash: Trash lists it, Done doesn't.
      conversation('partly-trashed', now - 9000, [], ['TRASH'])
    ],
    [],
    state
  )
  expect(done(repo)).toEqual(['archived', 'labelled', 'replied'])
  expect(repo.mailboxCount(account.id, 'DONE')).toBe(3)
  // Keyset paging as every list pages.
  const first = repo.mailboxWindow(account.id, 'DONE', { limit: 2 })
  expect(first.rows.map((row) => row.id)).toEqual(['archived', 'labelled'])
  expect(first.rest).toBe(true)
  const next = repo.mailboxWindow(account.id, 'DONE', { after: { date: first.rows[1]!.date, id: 'labelled' } })
  expect(next.rows.map((row) => row.id)).toEqual(['replied'])
  expect(next.rest).toBe(false)
  repo.close()
})

it('follows Done and Move to Inbox, and a conversation cached by a search with Inbox mail stays out', () => {
  const { repo } = open()
  const now = Date.now()
  repo.commit(account.id, [conversation('a', now, ['INBOX', 'UNREAD'])], [], state)
  expect(done(repo)).toEqual([])
  repo.applyLabels(account.id, [{ threadId: 'a', messageId: 'a-0' }], { add: [], remove: ['INBOX'] })
  expect(done(repo)).toEqual(['a'])
  repo.applyLabels(account.id, [{ threadId: 'a', messageId: 'a-0' }], { add: ['INBOX'], remove: [] })
  expect(done(repo)).toEqual([])
  // A search caches conversations outside the Inbox projection, whatever their labels say.
  repo.cacheSearch(account.id, [conversation('searched', now - 1000, ['INBOX']), conversation('old', now - 2000, [])])
  expect(done(repo)).toEqual(['old'])
  repo.close()
})

it('fills the column for conversations an earlier build stored', () => {
  const { repo, path } = open()
  const now = Date.now()
  repo.commit(account.id, [conversation('archived', now, []), conversation('inbox', now - 1000, ['INBOX'])], [], state)
  // As an earlier build leaves it: the column unwritten.
  ;(repo as unknown as { db: { exec(sql: string): void } }).db.exec('UPDATE threads SET done=NULL')
  expect(done(repo)).toEqual([])
  repo.close()
  const reopened = open(path).repo
  expect(done(reopened)).toEqual(['archived'])
  reopened.close()
})

it('scrolls past the cache with Gmail’s archive listing, counting only what Done shows', async () => {
  const { repo } = open()
  const now = Date.now()
  const all = new Map<string, Thread>(
    [
      // An Inbox conversation whose older message is archived: Gmail matches message by message.
      conversation('reopened', now, [], ['INBOX']),
      conversation('d1', now - 1000, []),
      conversation('d2', now - 2000, [], ['SENT']),
      conversation('draft', now - 3000, ['DRAFT'])
    ].map((thread) => [thread.id, thread])
  )
  const pages = [['reopened', 'draft'], ['d1', 'd2']]
  const lists: { token?: string; options: object }[] = []
  const provider = () => ({
    list: async (token?: string, options: { q?: string; labelIds?: string } = {}) => {
      lists.push({ ...(token ? { token } : {}), options })
      const at = token ? Number(token) : 0
      return {
        threads: pages[at]!.map((id) => ({ id })),
        resultSizeEstimate: 4,
        ...(at + 1 < pages.length ? { nextPageToken: String(at + 1) } : {})
      }
    },
    threadBatch: async (ids: string[]) => ids.map((id) => ({ id, thread: all.get(id)! })),
    thread: async (id: string) => all.get(id)!
  })
  const backfill = new Backfill(repo, account.id, provider as never, () => {}, async () => {})
  const signal = new AbortController().signal
  // The first page holds nothing Done shows, so the same call reads the next.
  expect(await backfill.olderView('DONE', signal)).toEqual({ added: 2, more: false })
  expect(lists).toEqual([
    { options: { q: DONE_QUERY, maxResults: 100 } },
    { token: '1', options: { q: DONE_QUERY, maxResults: 100 } }
  ])
  expect(done(repo)).toEqual(['d1', 'd2'])
  // Cached, though Done doesn't list them; never joined to the Inbox list by a listing.
  expect(repo.hasThread(account.id, 'reopened')).toBe(true)
  expect(repo.inbox(account.id).map((row) => row.id)).toEqual([])
  // Opening Done again lists from the newest page.
  backfill.rearmView('DONE')
  expect(backfill.viewMore('DONE')).toBe(true)
  expect(await backfill.olderView('DONE', signal)).toEqual({ added: 0, more: true })
  repo.close()
})

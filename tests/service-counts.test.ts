// @vitest-environment node
import { windowRows, type ListWindow } from '../src/shared/lists'
import { expect, it, vi } from 'vitest'
import type { MailRepository } from '../src/data/repository'
import type { CredentialStore } from '../src/main/auth/credential-store'
import type { GoogleAuth } from '../src/main/auth/oauth'
import { MailService } from '../src/main/service'
import { LIST_PAGE, requests, type Row, type Thread } from '../src/shared/contracts'
import { summarize } from '../src/data/repository'
import { defaultWorkflow } from '../src/shared/workflow'

vi.mock('electron', () => ({ app: {}, dialog: {}, safeStorage: {} }))

const account = { id: 'counts', email: 'owner@example.invalid', name: 'Owner' }
const row = (id: string, date: number): Row => ({
  id,
  from: 'Ada <ada@example.invalid>',
  subject: id,
  snippet: '',
  date,
  unread: false,
  count: 1,
  attachment: false,
  labels: ['INBOX']
})
const thread = (id: string, date = 1): Thread => ({
  id,
  messages: [
    {
      id: `${id}-m`,
      threadId: id,
      from: 'Ada <ada@example.invalid>',
      to: account.email,
      subject: id,
      date,
      labels: ['INBOX'],
      text: '',
      html: '',
      attachments: [
        {
          id: 'part',
          filename: 'kept.txt',
          mimeType: 'text/plain',
          size: 4,
          contentId: null,
          available: true
        }
      ]
    }
  ]
})

// 445 Inbox conversations downloaded, more on Gmail (the Inbox download hasn't finished): the list
// shows a page at a time, and counts are of every one downloaded.
function service(connected = false) {
  const cached = Array.from({ length: 445 }, (_, index) => thread(`t${index}`, 1000 - index))
  const rows = cached.map((value) => row(value.id, value.messages[0]!.date))
  const workflow = defaultWorkflow()
  const repo = {
    sends: () => [],
    schedules: () => [],
    account: () => account,
    state: () => ({ lastSync: 1, cursor: '1' }),
    inbox: (_account: string, options: ListWindow = {}) => windowRows(rows, options).rows,
    inboxWindow: (_account: string, options: ListWindow = {}) => windowRows(rows, options),
    inboxCounts: () => ({ total: rows.length, unread: 0 }),
    inboxKeys: () =>
      cached.map((value) => {
        const shown = summarize(value).row
        return { id: value.id, date: shown.date, unread: shown.unread }
      }),
    changedAfter: () => [],
    facts: () => new Map(cached.map((value) => [value.id, value])),
    rows: (_account: string, ids: string[]) =>
      new Map(ids.map((id) => [id, summarize(cached.find((value) => value.id === id)!).row])),
    backfill: () => [{ scope: 'inbox', pageToken: 'next', since: null, oldest: 1, listed: 445, total: 900, done: false }],
    revision: () => 0,
    skippedThreads: () => 0, compactionProgress: () => null, opened: () => {},
    workflow: () => workflow,
    cachedMessages: () => cached.length,
    row: (_account: string, id: string) =>
      row(id, cached.find((value) => value.id === id)!.messages[0]!.date),
    thread: (_account: string, id: string) => cached.find((value) => value.id === id) ?? null,
    downloadedAttachments: (_account: string, value: Thread) =>
      new Set(value.id === 't1' ? ['t1-m/part'] : []),
    hasThread: () => true,
    changedSince: () => false,
    cacheSearch: () => {},
    cacheBodies: (_account: string, threads: Thread[]) => threads.map((value) => value.id)
  } as unknown as MailRepository
  return new MailService(
    repo,
    {
      client: () => ({}),
      stale: () => false,
      credential: () => (connected ? { account: { id: account.id } } : null)
    } as unknown as CredentialStore,
    {} as GoogleAuth,
    () => {}
  )
}

it('lists a page at a time, counts every downloaded conversation, and splits add up with the Inbox', () => {
  const mail = service()
  const status = mail.status()
  expect(status.cachedCount).toBe(445)
  // Gmail holds Inbox mail the background download hasn't reached yet.
  expect(status.hasMore).toBe(true)
  const first = mail.snapshot()
  expect(first.rows).toHaveLength(LIST_PAGE)
  expect(first.total).toBe(445)
  expect(first.more).toBe(true)
  expect(mail.snapshot({ limit: 300 }).rows.map((value) => value.id)).toEqual(
    Array.from({ length: 300 }, (_, index) => `t${index}`)
  )
  // Keyset paging: the page after the last row a window has, then that window read again
  // through its last row, each saying whether the cache holds more after them.
  expect(first.rest).toBe(true)
  const last = first.rows.at(-1)!
  const next = mail.snapshot({ after: { date: last.date, id: last.id } })
  expect(next.rows.map((value) => value.id)).toEqual(Array.from({ length: LIST_PAGE }, (_, index) => `t${index + 100}`))
  const end = next.rows.at(-1)!
  const again = mail.snapshot({ through: { date: end.date, id: end.id } })
  expect(again.rows).toHaveLength(2 * LIST_PAGE)
  expect(again.rest).toBe(true)
  const tail = mail.snapshot({ after: { date: 1000 - 400, id: 't400' } })
  expect(tail.rows.map((value) => value.id)).toEqual(Array.from({ length: 44 }, (_, index) => `t${index + 401}`))
  expect(tail.rest).toBe(false)
  const view = mail.workflow({ accountId: account.id })
  expect(view.cachedInboxThreads).toBe(445)
  const other = view.splits.find((split) => split.id === 'other')!
  expect(other.count).toBe(445)
  expect(other.rows).toHaveLength(LIST_PAGE)
  expect(mail.workflow({ accountId: account.id, split: 'other', limit: 445 }).splits.find((split) => split.id === 'other')!.rows).toHaveLength(445)
  for (const split of view.splits) expect(split.rows.length).toBe(Math.min(split.count, LIST_PAGE))
})

it('a cached conversation says which of its attachments are on this Mac', () => {
  const mail = service()
  expect(mail.thread('t1').messages[0]!.attachments[0]!.downloaded).toBe(true)
  expect(mail.thread('t2').messages[0]!.attachments[0]!.downloaded).toBeUndefined()
})

it('a conversation read again from Gmail still says which attachments are on this Mac', async () => {
  const mail = service(true)
  // Gmail's copy carries no marks of its own.
  const fresh = structuredClone(mail.thread('t1'))
  delete fresh.messages[0]!.attachments[0]!.downloaded
  ;(mail as unknown as { provider: () => unknown }).provider = () => ({ thread: async () => fresh })
  const read = await mail.refreshThread({ accountId: account.id, id: 't1' })
  expect(read.messages[0]!.attachments[0]!.downloaded).toBe(true)
})

it('opens the invite of a message or of one of its forwarded messages, and no other', () => {
  const mail = service()
  const invite = (summary: string) => ({ summary, start: { at: 0 }, ics: `BEGIN:VCALENDAR ${summary}` })
  const forward = { from: '', to: '', date: '', subject: '', text: '', html: '', attachments: [] }
  const invited = thread('invited')
  invited.messages[0] = {
    ...invited.messages[0]!,
    invite: invite('Own'),
    forwarded: [forward, { ...forward, invite: invite('Forwarded') }]
  }
  ;(mail as unknown as { repo: { thread: () => Thread } }).repo.thread = () => invited
  const source = (forwarded?: number) =>
    mail.inviteSource({
      accountId: account.id,
      threadId: 'invited',
      messageId: 'invited-m',
      ...(forwarded === undefined ? {} : { forwarded })
    })
  expect(source()).toBe('BEGIN:VCALENDAR Own')
  expect(source(1)).toBe('BEGIN:VCALENDAR Forwarded')
  expect(() => source(0)).toThrow('This invite is no longer available')
  expect(() => source(2)).toThrow('This invite is no longer available')
  expect(requests.openInvite.safeParse({ accountId: 'a', threadId: 't', messageId: 'm', forwarded: 50 }).success).toBe(false)
})

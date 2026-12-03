// @vitest-environment node
// Waiting on you lists only mail that plausibly asks something of the user (repository `waiting`):
// a person writing to the user directly, whom the user has written to or who asks something.
// Supplemental: synthetic conversations on a real SQLite cache, and a stand-in Gmail for archive
// and Undo; no real mail.
import { afterEach, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MailRepository, asksSomething, ownWords } from '../src/data/repository'
import { MailOperations } from '../src/main/mail/operations'
import type { Gmail } from '../src/main/mail/gmail'
import type { Message, Thread } from '../src/shared/contracts'

const account = { id: 'owner', email: 'owner@example.invalid', name: 'Owner' }
const now = Date.UTC(2026, 9, 30, 12)
const day = 86400000
const state = { cursor: '1', lastSync: 1 }
const dirs: string[] = []
const open = () => {
  const dir = mkdtempSync(join(tmpdir(), 'volplane-waiting-'))
  dirs.push(dir)
  const path = join(dir, 'mail.sqlite3')
  const repo = new MailRepository(path)
  repo.setAccount(account)
  return { repo, path }
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const message = (thread: string, id: string, fields: Partial<Message> = {}): Message => ({
  id,
  threadId: thread,
  from: 'Eve <eve@stranger.example>',
  to: 'Owner <owner@example.invalid>',
  subject: thread,
  date: now - day,
  labels: ['INBOX', 'UNREAD'],
  text: 'Hello.',
  html: '',
  attachments: [],
  ...fields
})
const conversation = (id: string, fields: Partial<Message> = {}): Thread => ({ id, messages: [message(id, `${id}-m`, fields)] })
// The user's own sent message, in a conversation of its own out of the Inbox.
const sent = (id: string, to: string, cc?: string): Thread => ({
  id,
  messages: [
    message(id, `${id}-m`, { from: 'Owner <owner@example.invalid>', to, ...(cc ? { cc } : {}), labels: ['SENT'], date: now - 30 * day })
  ]
})
const waiting = (repo: MailRepository) => repo.waiting(account.id, repo.ownAddresses(account), now)
const people = (count: number) => Array.from({ length: count }, (_, index) => `p${index}@corp.example`)

it('leaves out a drip under a person’s name, a stranger with nothing to answer and mail to many', () => {
  const { repo } = open()
  repo.commit(
    account.id,
    [
      // An onboarding drip: a person's name, never written to, asking nothing.
      conversation('drip', {
        from: 'Taylor Example <taylor@mail.startup.example>',
        subject: 'Welcome to Upstream',
        text: 'Hi Ege,\n\nI’m Louis, one of the founders. This is your inbox: every draft lands here first.\n\nLouis'
      }),
      // One that asks, with the footer that says it went to many.
      conversation('drip-asks', {
        from: 'Taylor Example <taylor@mail.startup.example>',
        subject: 'Draft with AI - 1/5',
        text: 'Have you tried drafting with AI yet?\n\nTaylor\n\nUnsubscribe: https://mail.startup.example/u?id=1'
      }),
      conversation('fyi', { from: 'Gus <gus@stranger.example>', text: 'FYI, the slides from the talk are attached.' }),
      // A question to twelve people in To, or twelve in To and Cc, is an announcement.
      conversation('to-twelve', {
        from: 'Fay <fay@corp.example>',
        to: ['owner@example.invalid', ...people(11)].join(', '),
        text: 'Can everyone confirm by Friday?'
      }),
      conversation('cc-twelve', {
        from: 'Fay <fay@corp.example>',
        to: ['owner@example.invalid', ...people(2)].join(', '),
        cc: people(9).join(', '),
        text: 'Can everyone confirm by Friday?'
      }),
      conversation('to-five', {
        from: 'Fay <fay@corp.example>',
        to: ['owner@example.invalid', ...people(4)].join(', '),
        text: 'Can everyone confirm by Friday?'
      })
    ],
    [],
    state
  )
  expect(waiting(repo)).toEqual([])
  repo.close()
})

it('lists a colleague the user has written to, and a conversation the user wrote in', () => {
  const { repo } = open()
  repo.commit(
    account.id,
    [
      sent('to-bea', 'Bea <bea@work.example>'),
      sent('cc-cy', 'Dan <dan@work.example>', 'Cy <CY@work.example>'),
      conversation('bea', { from: 'Bea <bea@work.example>', text: 'Draft attached for Monday.', date: now - day }),
      conversation('cy', { from: 'Cy <cy@work.example>', text: 'Notes from today.', date: now - 2 * day }),
      // The user wrote to a list; someone they never wrote to answered.
      {
        id: 'thread',
        messages: [
          message('thread', 'thread-1', { from: 'Owner <owner@example.invalid>', to: 'team@lists.example', labels: ['SENT'], date: now - 4 * day }),
          message('thread', 'thread-2', { from: 'Hal <hal@other.example>', text: 'Thanks, noted.', date: now - 3 * day })
        ]
      },
      // Exactly four in To and ten in all still counts as written to the user.
      conversation('to-four', {
        from: 'Bea <bea@work.example>',
        to: ['owner@example.invalid', ...people(3)].join(', '),
        cc: people(6).join(', '),
        text: 'Minutes below.',
        date: now - 5 * day
      }),
      // Someone else's mail the user was only copied on doesn't wait on them.
      conversation('cc-only', { from: 'Bea <bea@work.example>', to: 'dan@work.example', cc: 'owner@example.invalid' })
    ],
    [],
    state
  )
  expect(waiting(repo)).toEqual(['bea', 'cy', 'thread', 'to-four'])
  repo.close()
})

it('lists a stranger asking a direct question, in English or Turkish', () => {
  const { repo } = open()
  repo.commit(
    account.id,
    [
      conversation('question', { text: 'Hi,\n\nCould we move our call to Thursday?\n\nEve', date: now - day }),
      conversation('request', { text: 'Please send me the signed form by noon.', date: now - 2 * day }),
      conversation('turkish', {
        from: 'Ali Yılmaz <ali@firma.example>',
        text: 'Merhaba,\n\nGeçen ayın raporunu gönderebilir misiniz?\n\nİyi çalışmalar',
        date: now - 3 * day
      }),
      conversation('turkish-plain', {
        from: 'Ali Yılmaz <ali@firma.example>',
        text: 'Ekteki formu doldurup lütfen bize iletin.',
        date: now - 4 * day
      }),
      conversation('particle', { from: 'Ali Yılmaz <ali@firma.example>', text: 'Yarın ofise uğrar mısınız.', date: now - 5 * day }),
      // A conversation only listed asks by its snippet.
      conversation('listed', { text: '', preview: 'Can you review the contract today?', partial: { attachments: false }, date: now - 6 * day })
    ],
    [],
    state
  )
  expect(waiting(repo)).toEqual(['question', 'request', 'turkish', 'turkish-plain', 'particle', 'listed'])
  repo.close()
})

it('reads a message’s own words: not its quote, a link’s query string or a footer', () => {
  const reply = (text: string, fields: Partial<Message> = {}) => ({ text, preview: '', ...fields })
  // Above the quoted message only, as clients write it in plain text and in a snippet.
  expect(asksSomething(reply('Sounds good.\n\nOn Thu, Oct 29, 2026 at 10:00 AM Owner <owner@example.invalid> wrote:\n> Could you send the deck?'))).toBe(false)
  expect(asksSomething(reply('', { partial: { attachments: false }, preview: 'Sounds good. On Thu, Oct 29, 2026 at 10:00 AM Owner <owner@example.invalid> wrote: > Could you send the deck?' }))).toBe(false)
  expect(asksSomething(reply('Tamam.\n\n29 Eki 2026 Per, 10:00 tarihinde Owner <owner@example.invalid> şunu yazdı:\n> Gönderebilir misiniz?'))).toBe(false)
  expect(asksSomething(reply('Fine by me.\n\nFrom: Owner <owner@example.invalid>\nSent: Thursday, October 29, 2026 10:00\nSubject: Deck\n\nCan you confirm?'))).toBe(false)
  expect(asksSomething(reply('Here it is.\n\n---------- Forwarded message ---------\nFrom: Ada\nCould you check this?'))).toBe(false)
  expect(asksSomething(reply('Agreed.\n> Could you send the deck?'))).toBe(false)
  // A reply that itself starts "On …" keeps its words.
  expect(ownWords(reply('On Monday I’m out, could you send it before?\n\nOn Thu, Oct 29, 2026 at 10:00 AM Owner <owner@example.invalid> wrote:\n> hi'))).toBe(
    'On Monday I’m out, could you send it before?'
  )
  expect(asksSomething(reply('Here is the doc: https://example.com/doc?id=1'))).toBe(false)
  expect(asksSomething(reply('Rica ederim, iyi günler.'))).toBe(false)
  expect(asksSomething(reply('Any questions? Just reply.\n\nTo opt out of these emails, click here.'))).toBe(false)
  expect(asksSomething(reply('Thanks!', { preview: 'Is this right?' }))).toBe(false)
  expect(asksSomething(reply('', { preview: 'Is this right?' }))).toBe(true)
})

it('reads conversations an earlier rule read again, and fills correspondents from cached sent mail', () => {
  const { repo, path } = open()
  repo.commit(
    account.id,
    [
      sent('to-bea', 'Bea <bea@work.example>'),
      conversation('bea', { from: 'Bea <bea@work.example>', text: 'Draft attached for Monday.' }),
      conversation('drip', { from: 'Taylor Example <taylor@mail.startup.example>', text: 'Welcome to Example Startup.', date: now - 2 * day }),
      conversation('to-twelve', {
        from: 'Fay <fay@corp.example>',
        to: ['owner@example.invalid', ...people(11)].join(', '),
        text: 'Can everyone confirm by Friday?',
        date: now - 3 * day
      })
    ],
    [],
    state
  )
  repo.close()
  // As an earlier build left them: Waiting on you's columns read by the earlier rule (every sender
  // a candidate) and no correspondents.
  const db = new Database(path)
  db.exec(`UPDATE threads SET waiting_asks=NULL,waiting_from=CASE id WHEN 'bea' THEN 'bea@work.example'
    WHEN 'drip' THEN 'taylor@mail.startup.example' WHEN 'to-twelve' THEN 'fay@corp.example' ELSE '' END;
    DROP TABLE correspondents`)
  db.close()
  const reopened = new MailRepository(path)
  expect(waiting(reopened)).toEqual(['bea'])
  const filled = new Database(path)
  expect(filled.prepare("SELECT count(*) AS n FROM threads WHERE inbox=1 AND waiting_asks IS NULL").get()).toEqual({ n: 0 })
  expect(filled.prepare('SELECT address FROM correspondents').all()).toEqual([{ address: 'bea@work.example' }])
  filled.close()
  // Correspondents go with their account.
  reopened.removeAccount(account.id)
  const removed = new Database(path)
  expect(removed.prepare('SELECT count(*) AS n FROM correspondents').get()).toEqual({ n: 0 })
  removed.close()
  reopened.close()
})

// A stand-in Gmail that keeps each message's labels and reads a conversation as list details, as
// the adapter reads it for an action and its reconcile.
function standIn(threads: Thread[]) {
  const messages = new Map(threads.flatMap((thread) => thread.messages.map((m) => [m.id, structuredClone(m)] as const)))
  let history = 100
  const gmail = {
    profile: async () => ({ emailAddress: account.email, historyId: String(history) }),
    messageLabels: async (id: string) => ({ id, threadId: messages.get(id)!.threadId, labelIds: messages.get(id)!.labels, historyId: String(history) }),
    modifyMessage: async (id: string, delta: { add: string[]; remove: string[] }, before: () => void) => {
      before()
      const value = messages.get(id)!
      value.labels = [...new Set([...value.labels.filter((label) => !delta.remove.includes(label)), ...delta.add])]
      return { id, threadId: value.threadId, labelIds: value.labels, historyId: String(++history) }
    },
    touchedLabels: async () => [],
    mutationCheckpoint: async () => String(history),
    labels: async () => [],
    thread: async (id: string): Promise<Thread> => ({
      id,
      messages: [...messages.values()]
        .filter((m) => m.threadId === id)
        .map((m) => ({ ...m, text: '', html: '', attachments: [], preview: (m.text || m.preview || '').slice(0, 200), partial: { attachments: false } }))
    })
  }
  return gmail as unknown as Gmail
}

it('lists a conversation marked done again once Undo brings it back to the Inbox', async () => {
  const { repo } = open()
  const threads = [
    sent('to-bea', 'Bea <bea@work.example>'),
    conversation('question', { text: 'Could we move our call to Thursday?', date: now - day }),
    conversation('bea', { from: 'Bea <bea@work.example>', text: 'Draft attached for Monday.', date: now - 2 * day }),
    conversation('listed', { text: '', preview: 'Can you review the contract today?', partial: { attachments: false }, date: now - 3 * day })
  ]
  repo.commit(account.id, threads, [], state)
  const ids = ['question', 'bea', 'listed']
  expect(waiting(repo)).toEqual(ids)
  const owner = new MailOperations(repo, standIn(threads), account.id)
  // One conversation, as E marks it done, then Z.
  const done = await owner.execute((await owner.prepare(['question'], 'archive')).id)
  expect(done.state).toBe('reconciled')
  expect(waiting(repo)).toEqual(['bea', 'listed'])
  expect((await owner.undo(done.id)).applied).toBe(1)
  expect(repo.inboxIds(account.id, ids)).toEqual(ids)
  expect(waiting(repo)).toEqual(ids)
  // All three at once, as a selection does, then Z.
  const bulk = await owner.bulk(ids, 'archive')
  expect(bulk.applied).toBe(3)
  expect(waiting(repo)).toEqual([])
  expect((await owner.undo(bulk.operations[0]!.id)).applied).toBe(3)
  expect(waiting(repo)).toEqual(ids)
  // The cached body stays whole through the list-detail reads.
  expect(repo.thread(account.id, 'question')!.messages[0]!.text).toBe('Could we move our call to Thursday?')
  repo.close()
})

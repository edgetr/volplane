import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { MailRepository, SENDER_LOGOS, WAITING_DAYS } from '../src/data/repository'
import type { Message, Thread } from '../src/shared/contracts'

// The repository's side of Waiting on you, sender logos and unsubscribing, on a real SQLite cache.
const directory = mkdtempSync(join(tmpdir(), 'volplane-sender-'))
const path = join(directory, 'mail.sqlite3')
const account = { id: 'owner', email: 'owner@example.invalid', name: 'Owner' }
const other = { id: 'other', email: 'other@example.invalid', name: 'Other' }
const now = Date.UTC(2026, 9, 30, 12)
const day = 86400000
const state = { cursor: '1', pageToken: null, lastSync: 1, windowSize: 400 }
const message = (thread: string, id: string, fields: Partial<Message> = {}): Message => ({
  id,
  threadId: thread,
  from: 'Ada Lovelace <ada@person.example>',
  to: 'Owner <owner@example.invalid>',
  subject: thread,
  date: now - day,
  labels: ['INBOX', 'UNREAD'],
  text: 'Could you look at this?',
  html: '',
  attachments: [],
  ...fields
})
const thread = (id: string, ...messages: Message[]): Thread => ({ id, messages })

try {
  let repo = new MailRepository(path)
  repo.setAccount(account)
  repo.setAccount(other)
  // The user's own address beyond the account's email: a From of its sent mail.
  const sent = thread('sent', message('sent', 'sent-1', { from: 'Owner <alias@example.invalid>', to: 'x@y.example', labels: ['SENT'], date: now - 40 * day }))
  const cases: Record<string, Thread> = {
    waiting: thread('waiting', message('waiting', 'w-1')),
    // To an alias of the user's (a From of its sent mail) counts.
    alias: thread('alias', message('alias', 'a-1', { to: 'alias@example.invalid', date: now - 2 * day })),
    // A draft reply in progress still waits on the user.
    drafting: thread('drafting', message('drafting', 'd-1', { date: now - 3 * day }), message('drafting', 'd-2', { from: 'Owner <owner@example.invalid>', labels: ['DRAFT'], date: now - 2 * day })),
    cc: thread('cc', message('cc', 'cc-1', { to: 'team@example.invalid', cc: 'owner@example.invalid' })),
    replied: thread('replied', message('replied', 'r-1', { date: now - 3 * day }), message('replied', 'r-2', { from: 'Owner <owner@example.invalid>', to: 'ada@person.example', labels: ['SENT'], date: now - 2 * day })),
    list: thread('list', message('list', 'l-1', { bulk: true })),
    unsubscribe: thread('unsubscribe', message('unsubscribe', 'u-1', { unsubscribe: { list: '<https://list.example/u>' } })),
    noreply: thread('noreply', message('noreply', 'n-1', { from: 'Shop <no-reply@shop.example>' })),
    notifications: thread('notifications', message('notifications', 'nt-1', { from: 'notifications@service.example' })),
    promotions: thread('promotions', message('promotions', 'p-1', { labels: ['INBOX', 'CATEGORY_PROMOTIONS'] })),
    old: thread('old', message('old', 'o-1', { date: now - (WAITING_DAYS + 1) * day })),
    archived: thread('archived', message('archived', 'ar-1', { labels: ['UNREAD'] })),
    trashed: thread('trashed', message('trashed', 't-1', { labels: ['INBOX', 'TRASH'] })),
    snoozed: thread('snoozed', message('snoozed', 's-1')),
    mine: thread('mine', message('mine', 'm-1', { from: 'Owner <owner@example.invalid>', to: 'ada@person.example', labels: ['INBOX', 'SENT'] })),
    // A person writing from a business word's address waits like anyone else.
    studio: thread('studio', message('studio', 'st-1', { from: 'Studio <hello@studio.example>', date: now - 4 * day })),
    // A bulk sender's own headers make it a machine's mail.
    esp: thread('esp', message('esp', 'e-1', { from: 'Shop <orders@shop.example>', bulk: true, date: now - 4 * day }))
  }
  repo.commit(account.id, [sent, ...Object.values(cases)], [], state)
  // Another account's identical mail is that account's.
  repo.commit(other.id, [thread('waiting', message('waiting', 'w-1', { to: 'other@example.invalid' }))], [], state)
  const own = repo.ownAddresses(account)
  assert.deepEqual([...own].sort(), ['alias@example.invalid', 'owner@example.invalid'])
  const waiting = repo.waiting(account.id, own, now, ['snoozed'])
  assert.deepEqual(waiting, ['waiting', 'alias', 'drafting', 'studio'])
  assert.deepEqual(repo.waiting(other.id, repo.ownAddresses(other), now), ['waiting'])
  // The view lists exactly those, newest first, with the Inbox's paging.
  const view = repo.inboxWindow(account.id, { only: waiting, hidden: ['snoozed'] })
  assert.deepEqual(view.rows.map((row) => row.id), ['waiting', 'alias', 'drafting', 'studio'])
  assert.equal(view.rest, false)
  assert.deepEqual(repo.inboxWindow(account.id, { only: waiting, limit: 1 }).rows.map((row) => row.id), ['waiting'])
  assert.equal(repo.inboxWindow(account.id, { only: waiting, limit: 1 }).rest, true)
  assert.deepEqual(repo.inboxWindow(account.id, { only: [] }).rows, [])

  // Conversations an earlier build stored (no Waiting on you columns, facts without the list
  // headers) get them from the messages themselves.
  const db = new Database(path)
  for (const { id, facts } of db.prepare("SELECT id,facts FROM threads WHERE account_id='owner'").all() as { id: string; facts: string }[])
    db.prepare("UPDATE threads SET facts=?,waiting_from=NULL,waiting_at=NULL,waiting_to=NULL WHERE account_id='owner' AND id=?").run(
      JSON.stringify((JSON.parse(facts) as Record<string, unknown>[]).map(({ bulk: _bulk, dmarc: _dmarc, ...rest }) => rest)),
      id
    )
  db.close()
  assert.deepEqual(repo.waiting(account.id, own, now, ['snoozed']), ['waiting', 'alias', 'drafting', 'studio'])
  const filled = new Database(path)
  assert.equal(
    (filled.prepare("SELECT count(*) AS n FROM threads WHERE account_id='owner' AND inbox=1 AND waiting_from IS NULL AND date>=?").get(now - WAITING_DAYS * day) as { n: number }).n,
    0
  )
  filled.close()
  assert.deepEqual(repo.senderFacts(account.id, 'unsubscribe'), {
    from: 'Ada Lovelace <ada@person.example>',
    sender: 'ada@person.example',
    bulk: true,
    junk: false
  })

  // A list-details read keeps the cached body and takes the list headers it brings.
  repo.commit(
    account.id,
    [thread('waiting', message('waiting', 'w-1', { text: '', html: '', partial: { attachments: false }, bulk: true, dmarc: 'pass' }))],
    [],
    state
  )
  const kept = repo.thread(account.id, 'waiting')!.messages[0]!
  assert.equal(kept.text, 'Could you look at this?')
  assert.equal(kept.bulk, true)
  assert.equal(kept.dmarc, 'pass')
  assert.deepEqual(repo.senderFacts(account.id, 'waiting', 'w-1'), {
    from: 'Ada Lovelace <ada@person.example>',
    sender: 'ada@person.example',
    bulk: true,
    dmarc: 'pass',
    junk: false
  })
  assert.ok(!repo.waiting(account.id, own, now).includes('waiting'))
  assert.equal(repo.senderFacts(account.id, 'trashed')!.junk, true)
  assert.equal(repo.senderFacts(account.id, 'missing'), null)

  // Sender logos are kept by domain for every account, to SENDER_LOGOS domains.
  repo.saveSenderLogo('brand.example', { status: 'bimi', mimeType: 'image/svg+xml', bytes: Buffer.from('<svg/>'), checkedAt: 5 })
  repo.saveSenderLogo('shop.example', { status: 'nobimi', checkedAt: 6 })
  assert.deepEqual(repo.senderLogo('brand.example'), { status: 'bimi', mimeType: 'image/svg+xml', bytes: Buffer.from('<svg/>'), checkedAt: 5 })
  assert.deepEqual(repo.senderLogo('shop.example'), { status: 'nobimi', checkedAt: 6 })
  assert.equal(repo.senderLogo('nothing.example'), null)
  const prune = new Database(path)
  const insert = prune.prepare("INSERT INTO sender_logos(domain,status,checked_at) VALUES(?,'none',?)")
  prune.transaction(() => {
    for (let index = 0; index < SENDER_LOGOS; index++) insert.run(`d${index}.example`, 100 + index)
  })()
  prune.close()
  repo.saveSenderLogo('newest.example', { status: 'none', checkedAt: 100 + SENDER_LOGOS })
  assert.equal(repo.senderLogo('brand.example'), null)
  assert.ok(repo.senderLogo('newest.example'))

  // Unsubscribing is remembered per account and sender, and goes with the account.
  repo.markUnsubscribed(account.id, 'News@List.Example')
  assert.deepEqual(repo.unsubscribed(account.id, ['news@list.example', 'other@list.example']), ['news@list.example'])
  assert.deepEqual(repo.unsubscribed(other.id, ['news@list.example']), [])
  repo.close()
  repo = new MailRepository(path)
  assert.deepEqual(repo.unsubscribed(account.id, ['NEWS@list.example']), ['news@list.example'])
  repo.removeAccount(account.id)
  repo.setAccount(account)
  assert.deepEqual(repo.unsubscribed(account.id, ['news@list.example']), [])
  // The logos stay: they are no account's.
  assert.ok(repo.senderLogo('newest.example'))
  repo.close()

  // Every condition holds before any limit: the one conversation waiting, behind thousands of
  // newer machine mails, strangers asking nothing and colleagues writing to many, is found; and it
  // stays fast at 20,000 Inbox conversations, with 2,000 sent ones to 500 colleagues.
  const many = new MailRepository(join(directory, 'many.sqlite3'))
  many.setAccount(account)
  const total = 20_000
  const note = `${'Notes from today’s review, as discussed. '.repeat(40)}\n\nOn Wed, Oct 28, 2026 at 09:00 Owner <owner@example.invalid> wrote:\n> Could you send the notes?\n`
  const crowd = ['owner@example.invalid', ...Array.from({ length: 11 }, (_, index) => `p${index}@corp.example`)].join(', ')
  let started = performance.now()
  for (let start = 0; start < total; start += 500)
    many.commit(
      account.id,
      Array.from({ length: Math.min(500, total - start) }, (_, offset) => {
        const index = start + offset
        const id = `bulk_${index}`
        const date = now - day - index * 1000
        if (index === 3000) return thread('person_3000', message('person_3000', 'p-3000', { date }))
        if (index % 4 === 0)
          return thread(id, message(id, `${id}-m`, { from: `Person <person${index % 2000}@people.example>`, text: note, date }))
        if (index % 4 === 1)
          return thread(id, message(id, `${id}-m`, { from: `Colleague <colleague${index % 500}@work.example>`, to: crowd, date }))
        return thread(id, message(id, `${id}-m`, { from: index % 2 ? 'Shop <no-reply@shop.example>' : 'Shop <orders@shop.example>', ...(index % 2 ? {} : { bulk: true as const }), text: '', html: `<p>${'Sale '.repeat(1600)}</p>`, date }))
      }),
      [],
      state
    )
  many.commit(
    account.id,
    Array.from({ length: 2000 }, (_, index) =>
      thread(`sent_${index}`, message(`sent_${index}`, `sent_${index}-m`, {
        from: 'Owner <owner@example.invalid>',
        to: `Colleague <colleague${index % 500}@work.example>`,
        cc: `colleague${(index + 1) % 500}@work.example`,
        labels: ['SENT'],
        text: note,
        date: now - 30 * day - index * 1000
      }))
    ),
    [],
    state
  )
  const commit = performance.now() - started
  const ownMany = many.ownAddresses(account)
  started = performance.now()
  assert.deepEqual(many.waiting(account.id, ownMany, now), ['person_3000'])
  const first = performance.now() - started
  started = performance.now()
  for (let run = 0; run < 5; run++) assert.deepEqual(many.waiting(account.id, ownMany, now), ['person_3000'])
  const repeated = (performance.now() - started) / 5
  assert.ok(repeated < 500, `Waiting on you took ${repeated.toFixed(1)} ms at ${total} conversations`)
  // The same conversations as an earlier build stored them: filled in once, on the first ask, and
  // the correspondents from the cached sent mail once, when the cache opens.
  many.close()
  const legacy = new Database(join(directory, 'many.sqlite3'))
  legacy.exec('UPDATE threads SET waiting_from=NULL,waiting_at=NULL,waiting_to=NULL,waiting_asks=NULL; DROP TABLE correspondents')
  legacy.close()
  started = performance.now()
  const reopened = new MailRepository(join(directory, 'many.sqlite3'))
  const opened = performance.now() - started
  started = performance.now()
  assert.deepEqual(reopened.waiting(account.id, ownMany, now), ['person_3000'])
  const fill = performance.now() - started
  reopened.close()
  const check = new Database(join(directory, 'many.sqlite3'))
  assert.equal((check.prepare('SELECT count(*) AS n FROM correspondents').get() as { n: number }).n, 500)
  check.close()
  console.log(`Waiting on you at ${total} Inbox conversations: ${first.toFixed(1)} ms first, ${repeated.toFixed(1)} ms after, ${fill.toFixed(0)} ms filling an earlier build's ${total}; ${opened.toFixed(0)} ms opening the cache with the correspondents of 2,000 sent conversations to fill; ${commit.toFixed(0)} ms committing all ${total + 2000}.`)
  console.log('Sender native checks passed: Waiting on you (To, aliases, drafts, Cc, replies, lists, machines, categories, age, Inbox, Trash, snoozed, account, recipients, correspondents, questions), its view, legacy facts, list headers kept on list-detail reads, logo cache by domain and its bound, unsubscribed senders per account.')
} finally {
  rmSync(directory, { recursive: true, force: true })
}

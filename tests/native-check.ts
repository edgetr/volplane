import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { asEarlierBuild } from './earlier-build'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { MailRepository } from '../src/data/repository'
import Database from 'better-sqlite3'
import { parseDeliveryStatus } from '../src/main/mail/delivery-status'
import type { Thread, MailOperation } from '../src/shared/contracts'
import { parseSearch } from '../src/shared/search'
import { MailOperations } from '../src/main/mail/operations'
import type { Gmail } from '../src/main/mail/gmail'
import { adoptLegacyCache } from '../src/main/runtime-data'
import { SyncCoordinator } from '../src/main/mail/sync'
import { GmailUnavailable } from '../src/main/errors'

const directory = mkdtempSync(join(tmpdir(), 'volplane-native-boundary-'))
const path = join(directory, 'mail.sqlite3')
let repo: MailRepository | null = null
try {
  repo = new MailRepository(path)
  repo.setAccount({ id: 'account_a', email: 'a@example.invalid', name: 'Boundary A' })
  repo.setAccount({ id: 'account_b', email: 'b@example.invalid', name: 'Boundary B' })
  const thread: Thread = {
    id: 'thread',
    messages: [
      {
        id: 'message',
        threadId: 'thread',
        date: 1,
        from: '',
        to: '',
        subject: '',
        labels: ['INBOX'],
        text: '',
        html: '',
        attachments: []
      }
    ]
  }
  repo.commit('account_a', [thread], [], {
    cursor: '9007199254740993999',
    pageToken: 'next',
    lastSync: 1,
    windowSize: 20
  })
  assert.equal(repo.inbox('account_a').length, 1)
  assert.equal(repo.thread('account_b', 'thread'), null)
  assert.throws(() =>
    repo!.commit('account_a', [{ ...thread, id: 'bad/id' }], ['thread'], {
      cursor: 'broken',
      pageToken: null,
      lastSync: 2,
      windowSize: 20
    })
  )
  assert.equal(repo.state('account_a').cursor, '9007199254740993999')
  assert.equal(repo.inbox('account_a').length, 1)
  const journal: MailOperation = {
    id: 'operation',
    accountId: 'account_a',
    action: 'archive',
    labelId: null,
    createdAt: 1,
    state: 'submitting',
    inboxThreadIds: ['thread'],
    undoneBy: null,
    undoOf: null,
    items: [
      {
        threadId: 'thread',
        messageId: 'message',
        before: ['INBOX'],
        delta: { add: [], remove: ['INBOX'] },
        state: 'submitting',
        confirmedHistory: null,
        error: null,
        undoable: false
      }
    ]
  }
  repo.saveOperation(journal)
  assert.equal(repo.operation('account_b', 'operation'), null)
  repo.cacheAction('account_a', [{ ...thread, messages: [{ ...thread.messages[0]!, labels: [] }] }])
  assert.equal(repo.inbox('account_a').length, 0)
  assert.throws(() =>
    repo!.cacheAction('account_a', [thread], {
      ...journal,
      state: 'invalid' as MailOperation['state']
    })
  )
  assert.equal(
    repo.inbox('account_a').length,
    0,
    'Cache, projection and journal roll back together'
  )
  repo.cacheAction('account_a', [thread])
  assert.equal(repo.inbox('account_a').length, 1, 'Undo brings the conversation back into the Inbox')
  repo.close()
  repo = new MailRepository(path)
  assert.equal(repo.operation('account_a', 'operation')?.items[0]?.state, 'submitting')
  repo.recoverOperations('account_a')
  const cancelled: MailOperation = {
    ...journal,
    id: 'cancelled_preview',
    state: 'queued',
    items: journal.items.map((item) => ({ ...item, state: 'queued' }))
  }
  repo.saveOperation(cancelled)
  new MailOperations(repo, {} as Gmail, 'account_a').cancel(cancelled.id)
  repo.close()
  repo = new MailRepository(path)
  repo.recoverOperations('account_a')
  assert.equal(repo.operation('account_a', cancelled.id)!.state, 'cancelled')
  assert.ok(
    repo.operation('account_a', cancelled.id)!.items.every((item) => item.state === 'cancelled')
  )
  assert.ok(
    !repo.unresolvedOperations('account_a').some((operation) => operation.id === cancelled.id)
  )
  assert.equal(repo.operation('account_b', cancelled.id), null)
  // An Undo that kept a label another client changed stays reviewable past the recent history,
  // across a restart, and is never replayed.
  const kept: MailOperation = {
    ...journal,
    id: 'preserved_undo',
    state: 'reconciled',
    undoOf: 'operation',
    items: journal.items.map((item) => ({ ...item, state: 'reconciled', preserved: ['Label_X'] }))
  }
  const plain: MailOperation = { ...kept, id: 'plain_undo', items: journal.items.map((item) => ({ ...item, state: 'reconciled' })) }
  repo.saveOperation(kept)
  repo.saveOperation(plain)
  repo.close()
  repo = new MailRepository(path)
  repo.recoverOperations('account_a')
  const reviewable = repo.unresolvedOperations('account_a').map((operation) => operation.id)
  assert.ok(reviewable.includes(kept.id))
  assert.ok(!reviewable.includes(plain.id))
  assert.equal(repo.operation('account_a', kept.id)!.state, 'reconciled')
  // Only the newest 50 such Undos stay in the projection, so it stays bounded.
  for (let index = 0; index < 50; index++)
    repo.saveOperation({ ...kept, id: `preserved_${index}`, createdAt: 10 + index })
  const bounded = repo.unresolvedOperations('account_a').map((operation) => operation.id)
  assert.ok(!bounded.includes(kept.id))
  assert.ok(bounded.includes('preserved_49') && bounded.includes('preserved_0'))
  assert.equal(repo.operation('account_a', 'operation')?.items[0]?.state, 'uncertain')
  assert.equal(repo.operation('account_b', 'operation'), null)
  assert.equal(repo.thread('account_a', 'thread')?.messages.length, 1)
  assert.equal(repo.state('account_a').cursor, '9007199254740993999', 'The opaque cursor survives exactly')
  const searchThread: Thread = {
    id: 'search_thread',
    messages: [
      {
        ...thread.messages[0]!,
        id: 'search_a',
        threadId: 'search_thread',
        subject: 'Türkçe quoted phrase',
        from: 'a@example.invalid',
        text: 'alpha',
        attachments: [
          {
            id: '0.1',
            filename: 'file.txt',
            mimeType: 'text/plain',
            size: 1,
            contentId: null,
            available: true
          }
        ]
      },
      {
        ...thread.messages[0]!,
        id: 'search_b',
        threadId: 'search_thread',
        subject: 'Other',
        from: 'b@example.invalid',
        text: 'beta'
      }
    ]
  }
  repo.cacheSearch('account_a', [searchThread])
  assert.equal(repo.search('account_a', parseSearch('alpha OR beta'), 0).messages.length, 2)
  assert.equal(repo.search('account_b', parseSearch('alpha OR beta'), 0).messages.length, 0)
  assert.equal(repo.inbox('account_a').length, 1, 'Search must not expand the bounded inbox')
  assert.throws(() => repo!.cacheSearch('account_a', [searchThread], repo!.revision() - 1))
  repo.commit(
    'account_a',
    [],
    [],
    { cursor: 'fresh', pageToken: null, lastSync: 2, windowSize: 20 },
    true
  )
  assert.ok(repo.thread('account_a', 'thread'), 'Bounded absence retains cached mail')
  assert.equal(repo.search('account_a', parseSearch('alpha'), 0).messages.length, 1)
  // Operators on the downloaded mail: labels, recipients, the subject, from:me and to:me.
  repo.cacheSearch('account_a', [
    {
      id: 'operator_thread',
      messages: [
        {
          ...thread.messages[0]!,
          id: 'op_sent',
          threadId: 'operator_thread',
          date: 5,
          from: 'Boundary A <a@example.invalid>',
          to: 'Lead <lead@example.invalid>',
          subject: 'Quarterly plan',
          text: 'gamma',
          labels: ['SENT', 'STARRED']
        },
        {
          ...thread.messages[0]!,
          id: 'op_reply',
          threadId: 'operator_thread',
          date: 6,
          from: 'Lead <lead@example.invalid>',
          to: 'team@example.invalid',
          cc: 'Boundary A <A@Example.invalid>',
          subject: 'Re: Quarterly plan',
          text: 'gamma',
          labels: ['INBOX', 'UNREAD', 'IMPORTANT']
        }
      ]
    }
  ])
  const found = (query: string, account = 'account_a') =>
    repo!.search(account, parseSearch(query), 0).messages.map((m) => m.id)
  assert.deepEqual(found('gamma is:unread'), ['op_reply'])
  assert.deepEqual(found('gamma is:read'), ['op_sent'])
  assert.deepEqual(found('gamma is:starred'), ['op_sent'])
  assert.deepEqual(found('gamma is:important'), ['op_reply'])
  assert.deepEqual(found('gamma in:inbox'), ['op_reply'])
  assert.deepEqual(found('in:sent'), ['op_sent'])
  assert.deepEqual(found('from:me'), ['op_sent'])
  assert.deepEqual(found('to:me'), ['op_reply'])
  assert.deepEqual(found('to:me', 'account_b'), [])
  assert.deepEqual(found('to:lead'), ['op_sent'])
  assert.deepEqual(found('subject:quarterly'), ['op_reply', 'op_sent'])
  assert.deepEqual(found('subject:gamma'), [])
  assert.deepEqual(found('is:unread gamma OR in:sent'), ['op_reply', 'op_sent'])
  // A whole address in from: or to: is that mailbox only: not a longer address or one in a name.
  repo.cacheSearch('account_a', [
    {
      id: 'lookalike_thread',
      messages: [
        {
          ...thread.messages[0]!,
          id: 'lookalike',
          threadId: 'lookalike_thread',
          date: 4,
          from: '"lead@example.invalid" <other@example.invalid>',
          to: 'nota@example.invalid, a@example.invalid.evil.invalid, "a@example.invalid" <b@example.invalid>',
          cc: 'c@example.invalid (forwarded to <a@example.invalid>)',
          subject: 'Lookalike',
          text: 'delta',
          labels: ['INBOX']
        }
      ]
    }
  ])
  assert.deepEqual(found('to:me'), ['op_reply'])
  assert.deepEqual(found('to:A@example.invalid'), ['op_reply'])
  assert.deepEqual(found('from:lead@example.invalid'), ['op_reply'])
  assert.deepEqual(found('from:lead'), ['op_reply', 'lookalike'])
  assert.deepEqual(found('to:example.invalid delta'), ['lookalike'])
  // A group's first member is that mailbox too.
  repo.cacheSearch('account_a', [
    {
      id: 'group_thread',
      messages: [
        {
          ...thread.messages[0]!,
          id: 'group',
          threadId: 'group_thread',
          date: 3,
          from: 'lead@example.invalid',
          to: 'Team:a@example.invalid, d@example.invalid;',
          subject: 'Group',
          text: 'epsilon',
          labels: ['INBOX']
        }
      ]
    }
  ])
  assert.deepEqual(found('to:me'), ['op_reply', 'group'])
  const mixed = parseDeliveryStatus(
    'Reporting-MTA: dns; example.invalid\r\n\r\nFinal-Recipient: rfc822; first@example.invalid\r\nAction: delivered\r\nStatus: 2.0.0\r\n\r\nFinal-Recipient: rfc822; second@example.invalid\r\nAction: failed\r\nStatus: 5.1.1\r\n'
  )
  const reportThread: Thread = {
    id: 'dsn_thread',
    messages: [
      { ...thread.messages[0]!, id: 'dsn_message', threadId: 'dsn_thread', deliveryReport: mixed },
      { ...thread.messages[0]!, id: 'normal_message', threadId: 'dsn_thread' },
      { ...thread.messages[0]!, id: 'legacy_delivered', threadId: 'dsn_thread' },
      { ...thread.messages[0]!, id: 'legacy_failed', threadId: 'dsn_thread' }
    ]
  }
  repo.cacheSearch('account_a', [reportThread])
  repo.close()
  // Pre-upgrade SQLite JSON for delivery reports.
  const legacyDb = new Database(path)
  asEarlierBuild(legacyDb, (message) =>
    typeof message.id === 'string' && message.id.startsWith('legacy_')
      ? {
          ...thread.messages[0]!,
          id: message.id,
          threadId: 'dsn_thread',
          deliveryReport: { action: message.id.slice(7), status: message.id === 'legacy_failed' ? '5.1.1' : '2.0.0' }
        }
      : message
  )
  legacyDb.close()
  repo = new MailRepository(path)
  const reopened = repo.thread('account_a', 'dsn_thread')!
  assert.deepEqual(reopened.messages.find((m) => m.id === 'dsn_message')!.deliveryReport, mixed)
  assert.equal(reopened.messages.find((m) => m.id === 'normal_message')!.deliveryReport, undefined)
  for (const action of ['delivered', 'failed'])
    assert.deepEqual(reopened.messages.find((m) => m.id === 'legacy_' + action)!.deliveryReport, {
      recipients: [],
      incomplete: true
    })
  assert.equal(repo.thread('account_b', 'dsn_thread'), null)
  console.log(
    'PASS: Electron native SQLite loading, account isolation, rollback, restart recovery, stale-commit rejection, bounded absence preservation and legacy recipient-report reopen.'
  )
} finally {
  repo?.close()
  rmSync(directory, { recursive: true, force: true })
}

// The Glide→Volplane rename copies the mail cache once, even while the old app
// still holds it open in WAL mode, and never overwrites an existing cache.
void (async () => {
  const legacy = mkdtempSync(join(tmpdir(), 'volplane-legacy-cache-')),
    current = mkdtempSync(join(tmpdir(), 'volplane-adopted-cache-'))
  const old = new MailRepository(join(legacy, 'mail.sqlite3'))
  try {
    old.setAccount({ id: 'account_legacy', email: 'legacy@example.invalid', name: 'Legacy' })
    assert.equal(await adoptLegacyCache(join(legacy, 'missing'), current), false)
    assert.equal(await adoptLegacyCache(legacy, current), true)
    // Windows has no POSIX modes; the profile folder's ACL keeps the copy private there.
    if (process.platform !== 'win32') assert.equal(statSync(join(current, 'mail.sqlite3')).mode & 0o777, 0o600)
    const adopted = new MailRepository(join(current, 'mail.sqlite3'))
    try {
      assert.equal(adopted.account()?.id, 'account_legacy')
      adopted.setAccount({ id: 'account_legacy', email: 'kept@example.invalid', name: 'Kept' })
    } finally {
      adopted.close()
    }
    assert.equal(await adoptLegacyCache(legacy, current), false)
    const reopened = new MailRepository(join(current, 'mail.sqlite3'))
    try {
      assert.equal(reopened.account()?.email, 'kept@example.invalid')
    } finally {
      reopened.close()
    }
    console.log('PASS: one-time legacy cache adoption from an open WAL database without overwriting.')
  } finally {
    old.close()
    rmSync(legacy, { recursive: true, force: true })
    rmSync(current, { recursive: true, force: true })
  }
})().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

// Sync recovery: a full resync reads back every cached thread it did not list, and an
// unreadable thread is skipped with persisted backoff instead of holding the cursor.
{
  const directory = mkdtempSync(join(tmpdir(), 'volplane-sync-recovery-'))
  const path = join(directory, 'mail.sqlite3')
  let repo: MailRepository | null = null
  try {
    const thread = (id: string, date: number, labels: string[]): Thread => ({
      id,
      messages: [
        {
          id: `${id}_message`,
          threadId: id,
          date,
          from: '',
          to: '',
          subject: '',
          labels,
          text: '',
          html: '',
          attachments: []
        }
      ]
    })
    const state = (cursor: string) => ({ cursor, pageToken: null, lastSync: 1, windowSize: 20 })
    const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort()
    repo = new MailRepository(path)
    repo.setAccount({ id: 'account_a', email: 'a@example.invalid', name: 'Boundary A' })
    repo.setAccount({ id: 'account_b', email: 'b@example.invalid', name: 'Boundary B' })
    repo.commit(
      'account_a',
      [
        thread('listed', 6, ['INBOX']),
        thread('starred', 5, ['INBOX', 'STARRED']),
        thread('gone', 4, ['INBOX']),
        thread('broken', 3, ['INBOX', 'UNREAD']),
        thread('older', 2, ['INBOX'])
      ],
      [],
      state('before')
    )
    repo.commit('account_b', [thread('starred', 5, ['INBOX', 'STARRED'])], [], state('other'))
    // Expired history: the resync lists `listed` and `broken`; `broken` is unreadable.
    repo.commit(
      'account_a',
      [thread('listed', 7, ['INBOX'])],
      [],
      state('baseline'),
      true,
      false,
      undefined,
      ['broken']
    )
    assert.deepEqual(ids(repo.inbox('account_a')), ['broken', 'listed'])
    assert.deepEqual(repo.thread('account_a', 'broken')!.messages[0]!.labels, ['INBOX', 'UNREAD'])
    assert.deepEqual(repo.pending('account_a', 10), ['starred', 'gone', 'older'])
    assert.deepEqual(repo.pending('account_a', 2), ['starred', 'gone'])
    assert.equal(repo.skippedThreads('account_a'), 1)
    assert.deepEqual(repo.pending('account_b', 10), [])
    // Read-back: unstarred and archived elsewhere, deleted elsewhere, still in an older inbox page.
    repo.settle(
      'account_a',
      ['starred', 'gone', 'older'],
      [thread('starred', 5, []), thread('older', 2, ['INBOX'])],
      ['gone'],
      []
    )
    assert.deepEqual(repo.thread('account_a', 'starred')!.messages[0]!.labels, [])
    assert.deepEqual(repo.mailbox('account_a', 'STARRED'), [])
    assert.equal(repo.thread('account_a', 'gone'), null)
    assert.deepEqual(ids(repo.inbox('account_a')), ['broken', 'listed'], 'Read-backs never widen')
    assert.deepEqual(repo.pending('account_a', 10), [])
    assert.equal(repo.state('account_a').cursor, 'baseline')
    assert.deepEqual(repo.thread('account_b', 'starred')!.messages[0]!.labels, ['INBOX', 'STARRED'])
    // Backoff persists across restart, grows per failure and treats a far-future retry as due.
    const raw = new Database(path)
    const retry = () =>
      raw
        .prepare("SELECT attempts,retry_at AS at FROM sync_pending WHERE thread_id='broken'")
        .get() as { attempts: number; at: number }
    assert.equal(retry().attempts, 1)
    assert.ok(Math.abs(retry().at - Date.now() - 15 * 60000) < 60000)
    raw.prepare("UPDATE sync_pending SET retry_at=1 WHERE thread_id='broken'").run()
    repo.close()
    repo = new MailRepository(path)
    assert.deepEqual(repo.pending('account_a', 10), ['broken'])
    repo.settle('account_a', ['broken'], [], [], ['broken'])
    assert.equal(retry().attempts, 2)
    assert.ok(Math.abs(retry().at - Date.now() - 30 * 60000) < 60000)
    assert.deepEqual(repo.pending('account_a', 10), [])
    raw
      .prepare("UPDATE sync_pending SET retry_at=? WHERE thread_id='broken'")
      .run(Date.now() + 7 * 24 * 60 * 60000)
    assert.deepEqual(repo.pending('account_a', 10), ['broken'], 'Clock moved back')
    repo.settle('account_a', ['broken'], [thread('broken', 3, ['INBOX'])], [], [])
    assert.equal(repo.skippedThreads('account_a'), 0)
    assert.deepEqual(ids(repo.inbox('account_a')), ['broken', 'listed'])
    // An uncached thread skipped from history joins the inbox once it reads.
    repo.commit('account_a', [], [], state('later'), false, false, undefined, ['arrival'])
    raw.prepare("UPDATE sync_pending SET retry_at=1 WHERE thread_id='arrival'").run()
    repo.settle('account_a', ['arrival'], [thread('arrival', 8, ['INBOX'])], [], [])
    assert.deepEqual(ids(repo.inbox('account_a')), ['arrival', 'broken', 'listed'])
    assert.equal(repo.state('account_a').cursor, 'later')
    // An uncached entry that may not join the inbox (left by an earlier build) is dropped once
    // it is unreadable again; a cached one keeps its backoff.
    const queue = raw.prepare(
      "INSERT INTO sync_pending(account_id,thread_id,attempts,retry_at) VALUES('account_a',?,?,1)"
    )
    queue.run('sent_only', 3)
    queue.run('listed', 1)
    assert.deepEqual(repo.pending('account_a', 10), ['sent_only', 'listed'])
    repo.settle('account_a', ['sent_only', 'listed'], [], [], ['sent_only', 'listed'])
    assert.deepEqual(
      raw
        .prepare("SELECT thread_id AS id,attempts FROM sync_pending WHERE account_id='account_a'")
        .all(),
      [{ id: 'listed', attempts: 2 }]
    )
    // An unanswered read is provisional: due at the next poll and not counted. A second in a
    // row backs off from 5 minutes doubling to a 30-minute cap; an unreadable reply restarts
    // the streak and backs off as usual, and a read clears the entry.
    const entry = () =>
      raw
        .prepare(
          "SELECT attempts,unanswered,retry_at AS at FROM sync_pending WHERE account_id='account_a' AND thread_id='older'"
        )
        .get() as { attempts: number; unanswered: number; at: number } | undefined
    const due = (minutes: number) => Math.abs(entry()!.at - Date.now() - minutes * 60000) < 60000
    repo.commit('account_a', [], [], state('later'), false, false, undefined, [], ['older'])
    assert.deepEqual(entry(), { attempts: 0, unanswered: 1, at: 0 })
    assert.deepEqual(repo.pending('account_a', 10), ['older'])
    assert.equal(repo.skippedThreads('account_a'), 1)
    repo.settle('account_a', ['older'], [], [], [], ['older'])
    assert.equal(entry()!.unanswered, 2)
    assert.ok(due(5))
    assert.deepEqual(repo.pending('account_a', 10), [])
    assert.equal(repo.skippedThreads('account_a'), 2)
    raw.prepare("UPDATE sync_pending SET retry_at=1 WHERE thread_id='older'").run()
    repo.settle('account_a', ['older'], [], [], [], ['older'])
    assert.ok(due(10))
    raw.prepare("UPDATE sync_pending SET unanswered=8,retry_at=1 WHERE thread_id='older'").run()
    repo.settle('account_a', ['older'], [], [], [], ['older'])
    assert.ok(due(30), 'Capped')
    raw.prepare("UPDATE sync_pending SET retry_at=1 WHERE thread_id='older'").run()
    repo.settle('account_a', ['older'], [], [], ['older'], [])
    assert.equal(entry()!.attempts, 1)
    assert.equal(entry()!.unanswered, 0)
    assert.ok(due(15))
    raw.prepare("UPDATE sync_pending SET retry_at=1 WHERE thread_id='older'").run()
    repo.settle('account_a', ['older'], [thread('older', 2, [])], [], [], [])
    assert.equal(entry(), undefined)
    assert.equal(repo.skippedThreads('account_a'), 1)
    // Schema 10 caches gain the queue and read back threads outside the inbox projection once.
    repo.close()
    raw.exec('DROP TABLE sync_pending')
    raw.pragma('user_version = 10')
    repo = new MailRepository(path)
    assert.equal(raw.pragma('user_version', { simple: true }), 21)
    assert.ok((raw.pragma('table_info(ai_chats)') as { name: string }[]).some((column) => column.name === 'used_at'))
    assert.deepEqual(repo.pending('account_a', 10), ['starred', 'older'])
    assert.deepEqual(repo.pending('account_b', 10), [])
    raw.close()
    console.log(
      'PASS: full-resync read-back, deletion, bounded projection, persisted skip backoff, provisional unanswered reads with capped backoff, clock rollback, dropped unrelated skips and schema 11-14 migrations.'
    )
  } finally {
    repo?.close()
    rmSync(directory, { recursive: true, force: true })
  }
}

// Revision scoping: a write computed from reads at an earlier revision conflicts only with a
// later change to a thread it writes; cursor-only commits, read-backs of other threads and the
// same thread ID in another account don't conflict.
{
  const directory = mkdtempSync(join(tmpdir(), 'volplane-revision-'))
  let repo: MailRepository | null = null
  try {
    const thread = (id: string, date: number, labels: string[]): Thread => ({
      id,
      messages: [
        {
          id: `${id}_message`,
          threadId: id,
          date,
          from: '',
          to: '',
          subject: '',
          labels,
          text: '',
          html: '',
          attachments: []
        }
      ]
    })
    const state = (cursor: string) => ({ cursor, pageToken: null, lastSync: 1, windowSize: 20 })
    repo = new MailRepository(join(directory, 'mail.sqlite3'))
    repo.setAccount({ id: 'account_a', email: 'a@example.invalid', name: 'Boundary A' })
    repo.setAccount({ id: 'account_b', email: 'b@example.invalid', name: 'Boundary B' })
    repo.commit(
      'account_a',
      [thread('open', 3, ['INBOX']), thread('listed', 2, ['INBOX']), thread('stale', 1, ['INBOX'])],
      [],
      state('before')
    )
    repo.commit('account_b', [thread('open', 3, ['INBOX'])], [], state('other'))
    const read = repo.revision()
    repo.commit('account_a', [], [], state('later'))
    assert.equal(repo.revision(), read, 'A cursor-only commit is not a new revision')
    repo.settle('account_a', ['stale'], [thread('stale', 1, ['INBOX', 'STARRED'])], [], [])
    repo.commit('account_b', [thread('open', 4, ['INBOX'])], [], state('other'))
    assert.ok(repo.revision() > read)
    assert.equal(repo.changedSince('account_a', ['open'], read), false)
    repo.cacheSearch('account_a', [thread('open', 3, ['INBOX', 'UNREAD'])], read)
    assert.deepEqual(repo.thread('account_a', 'open')!.messages[0]!.labels, ['INBOX', 'UNREAD'])
    // The same thread changed by a later commit still conflicts: rewritten, removed, or taken
    // out of the inbox projection by a full resync.
    const rewritten = repo.revision()
    repo.settle('account_a', ['open'], [thread('open', 3, [])], [], [])
    assert.throws(
      () => repo!.cacheSearch('account_a', [thread('open', 3, ['INBOX'])], rewritten),
      /Mailbox changed/
    )
    assert.deepEqual(repo.thread('account_a', 'open')!.messages[0]!.labels, [])
    const removed = repo.revision()
    repo.commit('account_a', [], ['stale'], state('later'))
    assert.throws(() => repo!.cacheSearch('account_a', [thread('stale', 1, [])], removed))
    assert.equal(repo.thread('account_a', 'stale'), null)
    const resync = repo.revision()
    repo.commit('account_a', [thread('fresh', 5, ['INBOX'])], [], state('baseline'), true)
    assert.ok(repo.changedSince('account_a', ['listed'], resync), 'Left the inbox projection')
    assert.ok(repo.changedSince('account_a', ['fresh'], resync))
    assert.equal(repo.changedSince('account_a', ['open'], resync), false, 'Already outside it')
    assert.equal(repo.changedSince('account_b', ['listed', 'fresh', 'open'], resync), false)
    console.log(
      'PASS: revision conflicts scoped to written, removed and projection-cleared threads per account; checkpoints keep the revision.'
    )
  } finally {
    repo?.close()
    rmSync(directory, { recursive: true, force: true })
  }
}

// A queued thread that keeps failing after the adapter's retries backs off on its own: its
// chunk-mates commit and the poll passes. The first failure is provisional, so the next poll
// reads it again; after a second it backs off and the poll after that skips it.
void (async () => {
  const directory = mkdtempSync(join(tmpdir(), 'volplane-sync-stuck-'))
  const repo = new MailRepository(join(directory, 'mail.sqlite3'))
  try {
    const account = { id: 'account_a', email: 'a@example.invalid', name: 'Boundary A' }
    const thread = (id: string, date: number, labels: string[]): Thread => ({
      id,
      messages: [
        {
          id: `${id}_message`,
          threadId: id,
          date,
          from: '',
          to: '',
          subject: '',
          labels,
          text: '',
          html: '',
          attachments: []
        }
      ]
    })
    const state = (cursor: string) => ({ cursor, pageToken: null, lastSync: 1, windowSize: 20 })
    const dates = { stuck: 9, d: 4, c: 3, b: 2, a: 1 }
    repo.setAccount(account)
    repo.commit(
      account.id,
      Object.entries(dates).map(([id, date]) => thread(id, date, ['INBOX', 'STARRED'])),
      [],
      state('before')
    )
    // Expired history; the resync lists nothing, so every cached thread is read back.
    repo.commit(account.id, [], [], state('baseline'), true)
    assert.deepEqual(repo.pending(account.id, 10), ['stuck', 'd', 'c', 'b', 'a'])
    const reads: string[] = []
    const gmail = {
      profile: async () => ({ emailAddress: account.email, historyId: 'baseline' }),
      list: async () => ({ threads: [] }),
      history: async () => ({ history: [], historyId: 'baseline' }),
      thread: async (id: keyof typeof dates) => {
        reads.push(id)
        if (id === 'stuck') throw new GmailUnavailable('provider', 'Gmail returned HTTP 503.')
        return thread(id, dates[id], [])
      }
    } as unknown as Gmail
    const poll = () =>
      new SyncCoordinator(repo, gmail, account, new AbortController().signal).refresh()
    await poll()
    assert.deepEqual(repo.pending(account.id, 10), ['stuck'], 'Due again at the next poll')
    assert.equal(repo.skippedThreads(account.id), 0)
    assert.deepEqual(
      repo.mailbox(account.id, 'STARRED').map((row) => row.id),
      ['stuck'],
      'Chunk-mates and later chunks committed'
    )
    reads.length = 0
    await poll()
    assert.deepEqual(reads, ['stuck'])
    assert.deepEqual(repo.pending(account.id, 10), [])
    assert.equal(repo.skippedThreads(account.id), 1)
    reads.length = 0
    await poll()
    assert.deepEqual(reads, [], 'A backed-off thread is not read on the next poll')
    console.log(
      'PASS: stuck queued thread backs off without failing the poll or starving its chunk.'
    )
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

// Windows' encrypted cache under Electron's own runtime: written, searched and reopened only with
// its key, with nothing readable in the file or its WAL.
void (async () => {
  const { randomBytes } = await import('node:crypto')
  const { existsSync, readFileSync } = await import('node:fs')
  const directory = mkdtempSync(join(tmpdir(), 'volplane-encrypted-cache-'))
  const path = join(directory, 'mail.sqlite3')
  const key = randomBytes(32)
  let repository = new MailRepository(path, key)
  try {
    repository.setAccount({ id: 'account_cipher', email: 'native-cipher-marker@example.invalid', name: 'Cipher' })
    assert.equal(repository.search('account_cipher', parseSearch('anything'), 0).messages.length, 0)
    for (const file of [path, `${path}-wal`])
      assert.ok(!existsSync(file) || !readFileSync(file).includes('native-cipher-marker'), 'Encrypted cache files hold no plain text')
    repository.close()
    assert.throws(() => new MailRepository(path), 'A cache with a key opens only with it')
    repository = new MailRepository(path, key)
    assert.equal(repository.account()?.email, 'native-cipher-marker@example.invalid')
    console.log('PASS: encrypted cache (ChaCha20-Poly1305) written, searched and reopened only with its key.')
  } finally {
    repository.close()
    rmSync(directory, { recursive: true, force: true })
  }
})().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

// Schema 18: mail an earlier build cached in a form that shows wrong (bare-name files from the
// first cache, so inline posters never load; a body listed as text files because it had a
// Content-ID; invites, forwarded and signed mail) is queued to be read again from Gmail. Its
// inbox projection stays as it was; mail that shows right is left alone.
{
  const directory = mkdtempSync(join(tmpdir(), 'volplane-reread-'))
  const path = join(directory, 'mail.sqlite3')
  let repo: MailRepository | null = null
  try {
    repo = new MailRepository(path)
    repo.setAccount({ id: 'account', email: 'a@example.invalid', name: 'Reread' })
    const file = (id: string, mimeType: string, extra: object = {}) => ({
      id, filename: 'attachment', mimeType, size: 10, contentId: null, available: true, ...extra
    })
    const thread = (id: string, fields: Partial<Thread['messages'][number]>): Thread => ({
      id,
      messages: [{ id: `${id}-m`, threadId: id, date: 1, from: '', to: '', subject: '', labels: ['INBOX'], text: '', html: '', attachments: [], ...fields }]
    })
    repo.commit('account', [
      thread('legacy', { html: '<img src="cid:ii_poster">', attachments: [file('legacy_0', 'application/octet-stream', { filename: 'poster.png', size: 0, available: false })] }),
      thread('linkedin', { attachments: [file('0', 'text/plain', { contentId: 'text-body' }), file('1', 'text/html', { contentId: 'html-body' })] }),
      thread('invite', { html: '<p>Invite</p>', attachments: [file('2', 'text/calendar')] }),
      thread('forward', { text: 'See below', attachments: [file('3', 'message/rfc822', { filename: 'Fwd.eml' })] }),
      thread('fine', { html: '<p>Notes</p>', attachments: [file('1', 'text/plain', { filename: 'notes.txt', contentDisposition: 'attachment' })] }),
      thread('pdf', { attachments: [file('1', 'application/pdf', { filename: 'a.pdf' })] }),
      // Partly lost: the HTML part went into the files, its plain-text alternative survived.
      thread('partial', { text: 'Plain survived', attachments: [file('1', 'text/html', { contentId: 'html-body', contentDisposition: null })] }),
      thread('inline', { html: '<p>One</p>', attachments: [file('1', 'text/html', { filename: 'part.html', contentDisposition: 'inline' })] }),
      // A text file with its own name and no disposition is a file the sender attached.
      thread('named', { text: 'See notes', attachments: [file('1', 'text/plain', { filename: 'notes.txt' })] })
    ], [], { cursor: '1', pageToken: null, lastSync: 1, windowSize: 20 })
    repo.close()
    const raw = new Database(path)
    asEarlierBuild(raw)
    raw.exec('DELETE FROM sync_pending')
    raw.pragma('user_version = 17')
    raw.close()
    repo = new MailRepository(path)
    const queued = ['forward', 'inline', 'invite', 'legacy', 'linkedin', 'partial']
    // Their bodies are read again by prefetching (schema 19), not by sync's read-back of labels.
    assert.deepEqual(repo.bodyPending('account', 20).sort(), queued)
    assert.deepEqual(repo.pending('account', 20), [])
    assert.equal(repo.inbox('account').length, 9)
    // Running it again queues nothing twice.
    repo.close()
    const again = new Database(path)
    again.pragma('user_version = 17')
    again.close()
    repo = new MailRepository(path)
    assert.deepEqual(repo.bodyPending('account', 20).sort(), queued)
    console.log('PASS: schema 18 queues mail cached in a form that shows wrong to be read again, as bodies to prefetch (schema 19).')
  } finally {
    repo?.close()
    rmSync(directory, { recursive: true, force: true })
  }
}

// Remote images: kept per account and URL in a table an earlier build ignores (the schema version
// stays), loaded bytes and remembered refusals both, the least recently shown going first once
// the cache is over its size.
{
  const directory = mkdtempSync(join(tmpdir(), 'volplane-remote-images-'))
  const path = join(directory, 'mail.sqlite3')
  let repo: MailRepository | null = null
  try {
    repo = new MailRepository(path)
    repo.setAccount({ id: 'account_a', email: 'a@example.invalid', name: 'A' })
    repo.setAccount({ id: 'account_b', email: 'b@example.invalid', name: 'B' })
    const bytes = Buffer.from('89504e470d0a1a0a', 'hex')
    repo.saveRemoteImage('account_a', 'https://cdn.test/a.png', { status: 'loaded', mimeType: 'image/png', bytes, width: 3, height: 2 })
    repo.saveRemoteImage('account_a', 'https://cdn.test/pixel.gif', { status: 'blocked' })
    repo.saveRemoteImage('account_a', 'https://cdn.test/page', { status: 'failed' })
    assert.deepEqual(repo.remoteImage('account_a', 'https://cdn.test/a.png'), { status: 'loaded', mimeType: 'image/png', bytes, width: 3, height: 2 })
    assert.deepEqual(repo.remoteImage('account_a', 'https://cdn.test/pixel.gif'), { status: 'blocked' })
    assert.deepEqual(repo.remoteImage('account_a', 'https://cdn.test/page'), { status: 'failed' })
    assert.equal(repo.remoteImage('account_b', 'https://cdn.test/a.png'), null, 'Another account has its own')
    // Whether it is a dark logo on a clear ground: unknown until asked, then kept.
    assert.equal((repo.remoteImage('account_a', 'https://cdn.test/a.png') as { darkOnClear?: boolean }).darkOnClear, undefined)
    repo.shadeRemoteImage('account_a', 'https://cdn.test/a.png', true)
    assert.equal((repo.remoteImage('account_a', 'https://cdn.test/a.png') as { darkOnClear?: boolean }).darkOnClear, true)
    repo.saveRemoteImage('account_a', 'https://cdn.test/b.png', { status: 'loaded', mimeType: 'image/png', bytes, darkOnClear: false })
    assert.equal((repo.remoteImage('account_a', 'https://cdn.test/b.png') as { darkOnClear?: boolean }).darkOnClear, false)
    repo.close()
    const raw = new Database(path)
    assert.equal(raw.pragma('user_version', { simple: true }), 21)
    // A table from before the flag gains its column.
    raw.exec('ALTER TABLE remote_images DROP COLUMN dark_on_clear')
    raw.close()
    repo = new MailRepository(path)
    assert.equal(repo.remoteImage('account_a', 'https://cdn.test/a.png')?.status, 'loaded')
    assert.equal((repo.remoteImage('account_a', 'https://cdn.test/a.png') as { darkOnClear?: boolean }).darkOnClear, undefined)
    // Over the cap, the least recently shown go first: 30 images of 10 MB each, 200 MB kept.
    const big = Buffer.alloc(10_000_000, 1)
    for (let at = 0; at < 30; at++) {
      repo.saveRemoteImage('account_b', `https://cdn.test/big${at}.png`, { status: 'loaded', mimeType: 'image/png', bytes: big })
      if (at === 2) repo.remoteImage('account_a', 'https://cdn.test/a.png')
    }
    assert.equal(repo.remoteImage('account_b', 'https://cdn.test/big0.png'), null)
    assert.equal(repo.remoteImage('account_b', 'https://cdn.test/big29.png')?.status, 'loaded')
    const kept = new Database(path)
    const size = (kept.prepare('SELECT sum(length(bytes)) AS size FROM remote_images').get() as { size: number }).size
    kept.close()
    assert.ok(size <= 200_000_000)
    console.log('PASS: remote images cached per account and URL, refusals remembered, bounded, earlier builds unaffected.')
  } finally {
    repo?.close()
    rmSync(directory, { recursive: true, force: true })
  }
}

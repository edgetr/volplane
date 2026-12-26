// Step 3 of 1.0.0 against Electron's own SQLite: schema 19, row summaries and paging, list details
// that never replace a downloaded body, quiet background mail, the background download (resume,
// revision guards, projection, urgency), prefetching bodies, and removing accounts of other
// providers. Supplemental: synthetic conversations and a fake Gmail adapter; no real mail.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { BODY_DAYS, BODY_INBOX, MailRepository, summarize } from '../src/data/repository'
import type { Message, Thread } from '../src/shared/contracts'
import { Backfill, PREFETCH_NEAR, Prefetch } from '../src/main/mail/backfill'
import { BATCH_SIZE, type Priority } from '../src/main/mail/quota'
import { GmailNotFound, GmailReadRejected, GmailUnavailable } from '../src/main/errors'
import { Desktop } from '../src/main/desktop'
import { asEarlierBuild } from './earlier-build'

const account = { id: 'step3', email: 'owner@example.invalid', name: 'Owner', provider: 'gmail' as const }
const message = (thread: string, id: string, date: number, labels: string[], fields: Partial<Message> = {}): Message => ({
  id,
  threadId: thread,
  from: 'Ada <ada@example.invalid>',
  to: account.email,
  subject: `Subject ${thread}`,
  date,
  labels,
  text: `Body of ${id}`,
  html: `<p>Body of ${id}</p>`,
  attachments: [],
  ...fields
})
const conversation = (id: string, date: number, labels = ['INBOX'], fields: Partial<Message> = {}): Thread => ({
  id,
  messages: [message(id, `${id}-m`, date, labels, fields)]
})
// The same conversation as a metadata read gives it: no body, a snippet, labels.
const listed = (thread: Thread, labels?: string[]): Thread => ({
  id: thread.id,
  messages: thread.messages.map((m) => ({
    ...m,
    text: '',
    html: '',
    attachments: [],
    preview: `Snippet of ${m.id}`,
    labels: labels ?? m.labels,
    partial: { attachments: false }
  }))
})
const state = () => ({ cursor: '1', lastSync: 1 })
const fresh = (name: string) => {
  const directory = mkdtempSync(join(tmpdir(), `volplane-step3-${name}-`))
  return { directory, path: join(directory, 'mail.sqlite3') }
}
const checks: Promise<void>[] = []
const check = (name: string, run: () => Promise<void> | void) =>
  checks.push(
    (async () => {
      await run()
      console.log(`PASS: ${name}`)
    })().catch((error) => {
      console.error(`FAIL: ${name}`)
      console.error(error)
      process.exitCode = 1
    })
  )

check('schema 19 adds row summaries to an existing schema-18 cache, keeps every row and queues earlier decodes as bodies', () => {
  const { directory, path } = fresh('migration')
  try {
    let repo = new MailRepository(path)
    repo.setAccount(account)
    const threads = [
      conversation('a', 3000, ['INBOX', 'UNREAD']),
      conversation('b', 2000, ['INBOX', 'STARRED']),
      { id: 'c', messages: [message('c', 'c-1', 500, ['INBOX']), message('c', 'c-2', 1000, ['INBOX'], { from: 'Bo <bo@example.invalid>' })] },
      conversation('t', 4000, ['TRASH']),
      conversation('invite', 100, ['INBOX'], {
        attachments: [{ id: '2', filename: 'invite.ics', mimeType: 'text/calendar', size: 3, contentId: null, available: true }]
      })
    ]
    repo.commit(account.id, threads, [], state())
    repo.close()
    // Back to the shape version 18 left: no row columns, indexes, tables or body flag.
    const raw = new Database(path)
    asEarlierBuild(raw)
    raw.exec(`DROP INDEX thread_inbox_rows; DROP INDEX thread_rows; DROP INDEX thread_inbox_keys; DROP TABLE sync_backfill; DROP TABLE notify_quiet;
      ALTER TABLE sync_pending DROP COLUMN body;`)
    for (const column of ['date', 'unread', 'starred', 'trash', 'spam', 'partial', 'row', 'facts'])
      raw.exec(`ALTER TABLE threads DROP COLUMN ${column}`)
    raw.exec(`INSERT INTO sync_pending(account_id,thread_id) VALUES('${account.id}','invite'),('${account.id}','b')`)
    raw.pragma('user_version = 18')
    raw.close()
    repo = new MailRepository(path)
    const reopened = new Database(path)
    assert.equal(reopened.pragma('user_version', { simple: true }), 21)
    reopened.close()
    assert.deepEqual(repo.inbox(account.id).map((row) => row.id), ['b', 'c', 'a', 'invite'].sort((x, y) =>
      repo.row(account.id, y)!.date - repo.row(account.id, x)!.date))
    for (const thread of threads) assert.deepEqual(repo.row(account.id, thread.id), summarize(thread).row)
    assert.deepEqual(repo.inboxCounts(account.id), { total: 4, unread: 1 })
    assert.deepEqual(repo.mailbox(account.id, 'TRASH').map((row) => row.id), ['t'])
    assert.deepEqual(repo.mailbox(account.id, 'STARRED').map((row) => row.id), ['b'])
    // The invite was decoded by an earlier build: its body is read again by prefetching; the
    // other waits for sync's read-back of labels.
    assert.deepEqual(repo.bodyPending(account.id, 10), ['invite'])
    assert.deepEqual(repo.pending(account.id, 10), ['b'])
    repo.close()
    // One-way: a cache from a newer build than this one refuses to open.
    const newer = new Database(path)
    newer.pragma('user_version = 22')
    newer.close()
    assert.throws(() => new MailRepository(path), /newer Volplane/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

check('list details never replace a downloaded body; rows page newest first with filters, snoozes and counts', () => {
  const { directory, path } = fresh('rows')
  const repo = new MailRepository(path)
  try {
    repo.setAccount(account)
    const opened = conversation('opened', 5000, ['INBOX', 'UNREAD'], {
      attachments: [{ id: '1', filename: 'a.pdf', mimeType: 'application/pdf', size: 9, contentId: null, available: true }]
    })
    repo.commit(account.id, [opened], [], state())
    // A metadata read: read now, and a reply arrived that is only listed.
    const update: Thread = {
      id: 'opened',
      messages: [
        ...listed(opened, ['INBOX']).messages,
        { ...listed(conversation('opened', 6000)).messages[0]!, id: 'opened-reply', preview: 'Reply snippet' }
      ]
    }
    repo.commit(account.id, [update], [], state())
    const merged = repo.thread(account.id, 'opened')!
    assert.equal(merged.messages[0]!.html, '<p>Body of opened-m</p>', 'The downloaded body stays')
    assert.equal(merged.messages[0]!.partial, undefined)
    assert.deepEqual(merged.messages[0]!.labels, ['INBOX'], 'with the fresh labels')
    assert.equal(merged.messages[0]!.attachments.length, 1)
    assert.ok(merged.messages[1]!.partial, 'The new message is listed only')
    const row = repo.row(account.id, 'opened')!
    assert.equal(row.snippet, 'Reply snippet')
    assert.equal(row.count, 2)
    assert.equal(row.attachment, true)
    assert.deepEqual(repo.partialThreads(account.id, { ids: ['opened'] }), ['opened'])
    // A whole read settles it.
    repo.cacheBodies(account.id, [{ id: 'opened', messages: [opened.messages[0]!, { ...message('opened', 'opened-reply', 6000, ['INBOX']) }] }], repo.revision())
    assert.deepEqual(repo.partialThreads(account.id, { ids: ['opened'] }), [])
    // 250 more, a few unread, one snoozed.
    const many = Array.from({ length: 250 }, (_, index) =>
      listed(conversation(`n${String(index).padStart(3, '0')}`, 1000 + (index % 50), index % 10 ? ['INBOX'] : ['INBOX', 'UNREAD']))
    )
    repo.commit(account.id, many, [], state())
    const first = repo.inbox(account.id)
    assert.equal(first.length, 100)
    assert.equal(first[0]!.id, 'opened')
    // Ties in date are ordered by ID, so pages never shuffle.
    for (let at = 1; at < first.length; at++) {
      const [a, b] = [first[at - 1]!, first[at]!]
      assert.ok(a.date > b.date || (a.date === b.date && a.id < b.id))
    }
    const all = repo.inbox(account.id, { limit: 1000 })
    assert.equal(all.length, 251)
    assert.deepEqual(repo.inbox(account.id, { limit: 200 }).map((row) => row.id), all.slice(0, 200).map((row) => row.id))
    // Keyset paging, through dates that tie: the page after a row, a window read again through its
    // last row, and whether the cache holds more after them.
    const key = (row: { date: number; id: string }) => ({ date: row.date, id: row.id })
    const page1 = repo.inboxWindow(account.id)
    assert.deepEqual(page1, { rows: first, rest: true })
    const page2 = repo.inboxWindow(account.id, { after: key(first.at(-1)!) })
    assert.deepEqual(page2.rows.map((row) => row.id), all.slice(100, 200).map((row) => row.id))
    assert.equal(page2.rest, true)
    const page3 = repo.inboxWindow(account.id, { after: key(page2.rows.at(-1)!) })
    assert.deepEqual(page3.rows.map((row) => row.id), all.slice(200).map((row) => row.id))
    assert.equal(page3.rest, false)
    const again = repo.inboxWindow(account.id, { through: key(page2.rows.at(-1)!) })
    assert.deepEqual(again.rows.map((row) => row.id), all.slice(0, 200).map((row) => row.id))
    assert.equal(again.rest, true)
    // A row removed from the window, or one arriving at the top, keeps the window's end.
    const gone = first[50]!.id
    repo.commit(account.id, [listed(conversation('newest', 9000, ['INBOX']))], [gone], state())
    const moved = repo.inboxWindow(account.id, { through: key(page2.rows.at(-1)!) })
    assert.equal(moved.rows[0]!.id, 'newest')
    assert.equal(moved.rows.at(-1)!.id, page2.rows.at(-1)!.id)
    assert.equal(moved.rows.length, 200)
    assert.ok(!moved.rows.some((row) => row.id === gone))
    assert.equal(repo.inboxWindow(account.id, { after: key(all.at(-1)!) }).rest, false)
    repo.commit(account.id, [], ['newest'], state())
    repo.commit(account.id, [many.find((thread) => thread.id === gone)!], [], state())
    // Every tenth is unread, and so is the opened conversation.
    assert.equal(repo.inbox(account.id, { limit: 1000, unread: true }).length, 26)
    assert.equal(repo.inbox(account.id, { limit: 1000, hidden: ['n001', 'n002'] }).length, 249)
    assert.deepEqual(repo.inboxCounts(account.id, ['n001']), { total: 250, unread: 26 })
    assert.equal(repo.inboxKeys(account.id).length, 251)
    assert.deepEqual(repo.inboxIds(account.id, ['n001', 'nope']), ['n001'])
    assert.deepEqual(repo.partialThreads(account.id, { unreadInbox: true, limit: 3 }).length, 3)
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

check('counts read the Inbox index, once until something is written, and never keep what a rollback takes back', () => {
  const { directory, path } = fresh('counts')
  const repo = new MailRepository(path)
  try {
    repo.setAccount(account)
    repo.commit(account.id, [conversation('a', 1000, ['INBOX', 'UNREAD']), conversation('b', 2000), conversation('sent', 3000, ['SENT'], { from: account.email })], [], state())
    const { db } = repo as unknown as { db: Database.Database }
    const prepare = db.prepare.bind(db)
    let read: string[] = []
    db.prepare = ((sql: string) => (/^SELECT count/.test(sql.trim()) && read.push(sql), prepare(sql))) as typeof db.prepare
    for (let i = 0; i < 3; i++) assert.deepEqual(repo.inboxCounts(account.id), { total: 2, unread: 1 })
    assert.equal(read.length, 1, 'the same count is read once')
    const plan = (prepare(`EXPLAIN QUERY PLAN ${read[0]}`).all(account.id, '[]') as { detail: string }[]).map((step) => step.detail)
    assert.ok(plan.some((step) => step.includes('INDEX thread_inbox_keys')), plan.join('; '))
    // Hidden conversations count apart, and a caller's copy is its own.
    assert.deepEqual(repo.inboxCounts(account.id, ['a']), { total: 1, unread: 0 })
    repo.inboxCounts(account.id).total = 99
    assert.deepEqual(repo.inboxCounts(account.id), { total: 2, unread: 1 })
    assert.equal(repo.cachedMessages(account.id), 3)
    // A label change, a removal and new mail each show at once.
    repo.commit(account.id, [listed(conversation('a', 1000), ['INBOX'])], [], state())
    assert.deepEqual(repo.inboxCounts(account.id), { total: 2, unread: 0 })
    repo.commit(account.id, [conversation('c', 4000, ['INBOX', 'UNREAD'])], ['b'], state())
    assert.deepEqual(repo.inboxCounts(account.id), { total: 2, unread: 1 })
    assert.equal(repo.cachedMessages(account.id), 3)
    // Counted inside a transaction that fails: the next count is of what was kept.
    assert.throws(() =>
      db.transaction(() => {
        repo.commit(account.id, [], ['c'], state())
        assert.deepEqual(repo.inboxCounts(account.id), { total: 1, unread: 0 })
        throw new Error('rolled back')
      })()
    )
    assert.deepEqual(repo.inboxCounts(account.id), { total: 2, unread: 1 })
    assert.equal(repo.cachedMessages(account.id), 3)
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
check('mail the background download stores never notifies, while new mail from sync does', () => {
  const { directory, path } = fresh('quiet')
  const repo = new MailRepository(path)
  try {
    repo.setAccount(account)
    const shown: string[] = []
    const desktop = new Desktop(repo, () => {}, (value) => (shown.push(value.title), true), () => {})
    const now = Date.now()
    repo.commit(account.id, [conversation('first', now - 5000, ['INBOX', 'UNREAD'])], [], state())
    assert.deepEqual(desktop.synced(account.id, account.email), [], 'The first sync only records')
    // The download brings older unread Inbox mail, some within the look-back day.
    repo.commit(account.id, [listed(conversation('older', now - 60000, ['INBOX', 'UNREAD'])), listed(conversation('old', now - 86400000 * 30, ['INBOX', 'UNREAD']))], [], state(), false, false, undefined, [], [], { quiet: true })
    // Then sync brings new mail.
    repo.commit(account.id, [conversation('arrival', now + 1000, ['INBOX', 'UNREAD'])], [], state())
    assert.deepEqual(desktop.synced(account.id, account.email), ['arrival-m'])
    // History later reads the downloaded conversation again (labels changed): still quiet.
    repo.commit(account.id, [listed(conversation('older', now - 60000, ['INBOX', 'UNREAD', 'STARRED']))], [], state())
    assert.deepEqual(desktop.synced(account.id, account.email), [])
    // Mail newer than any the cache holds arrived meanwhile: the download reaching it first
    // doesn't make it quiet.
    repo.commit(account.id, [listed(conversation('raced', now + 5000, ['INBOX', 'UNREAD']))], [], state(), false, false, undefined, [], [], { quiet: true })
    assert.deepEqual(desktop.synced(account.id, account.email), ['raced-m'])
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

check('removing an account of another provider deletes everything the cache keeps for it, and nothing else', () => {
  const { directory, path } = fresh('remove')
  const repo = new MailRepository(path)
  try {
    repo.setAccount(account)
    const raw = new Database(path)
    const outlook = { id: 'outlook_old', email: 'old@outlook.example', name: 'Old', provider: 'outlook' }
    raw.prepare('INSERT INTO accounts(id,data) VALUES(?,?)').run(outlook.id, JSON.stringify(outlook))
    raw.prepare('INSERT INTO sync(account_id) VALUES(?)').run(outlook.id)
    raw.close()
    assert.deepEqual(repo.accounts().map((value) => value.id), [account.id], 'Another provider reads as no account')
    for (const id of [account.id, outlook.id]) {
      repo.commit(id, [conversation(`${id}-t`, 1000, ['INBOX', 'UNREAD'])], [], state())
      repo.saveSetting(`notified:${id}`, { since: 1, ids: [] })
      // What an account keeps of its own beside its mail: its photo, writing style and people notes.
      repo.saveSetting(`account-photo:${id}`, { google: null, chosen: null, checkedAt: 1 })
      repo.saveSetting(`ai-style:${id}`, { about: 'x' })
      repo.saveSetting(`ai-people:${id}`, [])
      repo.saveSetting(`account-credentials:${id}`, '00000000-0000-0000-0000-000000000001')
      repo.saveWritingPreference(id, 'p', 'Short')
      assert.ok(repo.saveBackfill(id, { scope: 'inbox', generation: 0, pageToken: 'x', since: null, oldest: null, listed: 1, total: 2, done: false }, null))
      repo.queueRead(id, [`${id}-other`], true)
    }
    // What the removed adapters wrote with the account in the middle of the key, and the chat Ask
    // AI showed last; a key that only matches with LIKE's `_` unescaped stays.
    repo.saveSetting(`imap:${outlook.id}:v1`, { folders: ['INBOX'] })
    repo.saveSetting(`outlook-locator:${outlook.id}:m1`, { folder: 'Archive', id: 'x' })
    repo.saveSetting(`outlook-draft-replacement:${outlook.id}:d1`, { old: 'd1', replacement: 'd2' })
    repo.saveSetting('imap:outlookXold:v1', { kept: true })
    repo.saveSetting('aiOpenChat', { [account.id]: 'chat-a', [outlook.id]: 'chat-o' })
    repo.saveSetting('selected-account', outlook.id)
    repo.saveSetting('aiMailConsent:v1', { legacyAccount: null, revision: 1, revisions: {}, accounts: { [account.id]: { openai: true, anthropic: false, openrouter: false }, [outlook.id]: { openai: true, anthropic: false, openrouter: false } } })
    assert.deepEqual(repo.otherProviderAccounts(), [{ id: outlook.id, location: '00000000-0000-0000-0000-000000000001' }])
    const revision = repo.revision()
    repo.removeAccount(outlook.id)
    assert.ok(repo.revision() > revision)
    assert.deepEqual(repo.otherProviderAccounts(), [])
    assert.deepEqual(repo.removedAccounts(), [outlook.id])
    const left = new Database(path)
    const tables = (left.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name)
    for (const table of tables) {
      const columns = left.pragma(`table_info(${table})`) as { name: string }[]
      if (!columns.some((column) => column.name === 'account_id')) continue
      assert.equal((left.prepare(`SELECT count(*) AS n FROM ${table} WHERE account_id=?`).get(outlook.id) as { n: number }).n, 0, table)
    }
    assert.equal((left.prepare("SELECT count(*) AS n FROM app_settings WHERE key LIKE '%outlook_old'").get() as { n: number }).n, 0)
    // Nothing anywhere in a key names the removed account (round 1, 2), and others' keys stay.
    assert.deepEqual(left.prepare("SELECT key FROM app_settings WHERE instr(key,?)>0").all(outlook.id), [])
    assert.deepEqual(repo.setting('imap:outlookXold:v1', (value) => value, null), { kept: true })
    assert.deepEqual(repo.setting('aiOpenChat', (value) => value, null), { [account.id]: 'chat-a' })
    left.close()
    assert.equal(repo.account()?.id, account.id, 'The selection falls back to a Gmail account')
    assert.ok(repo.thread(account.id, `${account.id}-t`))
    assert.equal(repo.writingPreferences(account.id).length, 1)
    const consent = repo.setting('aiMailConsent:v1', (value) => value as { accounts: Record<string, unknown> }, null)!
    assert.deepEqual(Object.keys(consent.accounts), [account.id])
    repo.forgetRemovedAccount(outlook.id)
    assert.deepEqual(repo.removedAccounts(), [])
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

// A fake Gmail for the background download: an Inbox of `inbox` conversations and the last year's
// `recent`, listed `size` at a time newest first, and list details by batch.
function fakeGmail(
  threads: Map<string, Thread>,
  scopes: { inbox: string[]; recent: string[]; TRASH?: string[]; SPAM?: string[]; STARRED?: string[] },
  size = 3
) {
  const calls: { method: string; priority: Priority; ids?: string[]; token?: string; scope?: string }[] = []
  const failing = new Set<string>()
  // Whole reads Gmail refuses (a per-conversation 400).
  const refusing = new Set<string>()
  // Whole reads that fail on an attachment part Gmail no longer has (a 404 for the part alone).
  const partGone = new Set<string>()
  // A listing held until released (or cancelled, as the real adapter is).
  let gate: { at: number; held: Promise<void> } | null = null
  let lists = 0
  const provider = (signal: AbortSignal, priority: Priority | (() => Priority)) => {
    const now = () => (typeof priority === 'function' ? priority() : priority)
    return {
      list: async (token?: string, options: { q?: string; labelIds?: string } = {}) => {
        if (gate && ++lists >= gate.at)
          await Promise.race([
            gate.held,
            new Promise((_resolve, reject) =>
              signal.aborted ? reject(new Error('cancelled')) : signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
            )
          ])
        const scope =
          options.q
            ? 'recent'
            : options.labelIds === 'TRASH' || options.labelIds === 'SPAM' || options.labelIds === 'STARRED'
              ? options.labelIds
              : 'inbox'
        const ids = scopes[scope] ?? []
        const at = token ? Number(token) : 0
        calls.push({ method: 'list', priority: now(), scope, ...(token ? { token } : {}) })
        const next = at + size < ids.length ? String(at + size) : undefined
        return {
          threads: ids.slice(at, at + size).map((id) => ({ id })),
          resultSizeEstimate: ids.length,
          ...(next ? { nextPageToken: next } : {})
        }
      },
      threadBatch: async (ids: string[]) => {
        calls.push({ method: 'batch', priority: now(), ids })
        return ids.map((id) =>
          failing.has(id)
            ? { id, error: new GmailUnavailable('provider', 'Gmail returned HTTP 503.') }
            : threads.has(id)
              ? { id, thread: listed(threads.get(id)!) }
              : { id, error: new GmailNotFound('thread') }
        )
      },
      thread: async (id: string) => {
        calls.push({ method: 'thread', priority: now(), ids: [id] })
        if (refusing.has(id)) throw new GmailReadRejected(400)
        if (partGone.has(id)) throw new GmailNotFound('attachment')
        if (!threads.has(id)) throw new GmailNotFound('thread')
        return threads.get(id)!
      }
    }
  }
  return {
    provider,
    calls,
    failing,
    refusing,
    partGone,
    // Holds the `at`th listing from now (1 is the next).
    hold: (at: number, held: Promise<void>) => {
      lists = 0
      gate = { at, held }
    },
    free: () => (gate = null)
  }
}
const runner = () => {
  const tasks = new Set<Promise<void>>()
  let controller = new AbortController()
  return {
    run: (task: (signal: AbortSignal) => Promise<void>) => {
      const value = task(controller.signal)
      tasks.add(value)
      return value.finally(() => tasks.delete(value))
    },
    stop: async () => {
      controller.abort()
      await Promise.allSettled([...tasks])
      controller = new AbortController()
    },
    idle: async () => {
      while (tasks.size) await Promise.allSettled([...tasks])
    }
  }
}

check('the background download lists the Inbox then the last year, resumes after a restart and stores only what the cache lacks', async () => {
  const { directory, path } = fresh('backfill')
  let repo = new MailRepository(path)
  try {
    repo.setAccount(account)
    const now = Date.now()
    const all = new Map<string, Thread>()
    const inbox = Array.from({ length: 8 }, (_, index) => `i${index}`)
    const recent = ['i0', 'r0', 'r1', 'i1', 'r2', 'gone', 'stuck']
    for (const [index, id] of inbox.entries()) all.set(id, conversation(id, now - index * 1000, ['INBOX', 'UNREAD']))
    for (const [index, id] of ['r0', 'r1', 'r2', 'stuck'].entries()) all.set(id, conversation(id, now - 100000 - index, ['SENT']))
    // i1 is cached whole already (opened), and i2 was cached by a search, outside the Inbox list.
    repo.commit(account.id, [all.get('i1')!], [], state())
    repo.cacheSearch(account.id, [all.get('i2')!])
    assert.equal(repo.inbox(account.id).length, 1)
    const gmail = fakeGmail(all, { inbox, recent })
    gmail.failing.add('stuck')
    let tasks = runner()
    let backfill = new Backfill(repo, account.id, gmail.provider, () => {}, tasks.run)
    // The first page goes through; the second listing is held, and Quit stops it there.
    gmail.hold(2, new Promise<void>(() => {}))
    backfill.start()
    assert.ok(backfill.running())
    assert.ok(backfill.progress())
    while (!repo.backfill(account.id).some((value) => value.listed)) await new Promise((resolve) => setTimeout(resolve, 1))
    await tasks.stop()
    gmail.free()
    const saved = repo.backfill(account.id).find((value) => value.scope === 'inbox')!
    assert.equal(saved.pageToken, '3', 'Where it reached is kept')
    assert.equal(saved.done, false)
    repo.close()
    repo = new MailRepository(path)
    tasks = runner()
    backfill = new Backfill(repo, account.id, gmail.provider, () => {}, tasks.run)
    gmail.calls.length = 0
    backfill.start()
    await tasks.idle()
    assert.equal(gmail.calls[0]!.token, '3', 'It resumes from the page it reached')
    assert.ok(gmail.calls.every((call) => call.priority === 'backfill'))
    // Cached ones are never read again; a search's Inbox conversation joins the Inbox list.
    const read = gmail.calls.flatMap((call) => (call.method === 'batch' ? call.ids! : []))
    assert.ok(!read.includes('i1') && !read.includes('i2') && !read.includes('i0'))
    assert.deepEqual(repo.inbox(account.id, { limit: 100 }).map((row) => row.id), inbox)
    assert.equal(repo.thread(account.id, 'i1')!.messages[0]!.html, '<p>Body of i1-m</p>')
    assert.ok(repo.thread(account.id, 'r2')!.messages[0]!.partial, 'The last year comes as list details')
    assert.equal(repo.inbox(account.id).some((row) => row.id === 'r0'), false)
    assert.equal(repo.thread(account.id, 'gone'), null, 'A deleted conversation is left out')
    assert.deepEqual(repo.pending(account.id, 10), ['stuck'], 'One Gmail did not give is left for sync')
    assert.ok(repo.backfill(account.id).every((value) => value.done))
    assert.equal(backfill.progress(), null)
    assert.equal(backfill.inboxMore(), false)
    // A finished download stays finished.
    gmail.calls.length = 0
    backfill.start()
    await tasks.idle()
    assert.deepEqual(gmail.calls, [])
    // Never mail to notify about, except i0: newer than anything the cache held (the first sync
    // reads the newest Inbox mail, so only mail that arrived since is), it notifies as new mail.
    assert.deepEqual(repo.unreadInboxSince(account.id, 0).map((m) => m.threadId), ['i0', 'i1'])
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

check('a conversation sync changed while the download read it keeps sync’s copy; scrolling makes the download urgent', async () => {
  const { directory, path } = fresh('guards')
  const repo = new MailRepository(path)
  try {
    repo.setAccount(account)
    const now = Date.now()
    const all = new Map<string, Thread>()
    const inbox = Array.from({ length: 6 }, (_, index) => `g${index}`)
    for (const [index, id] of inbox.entries()) all.set(id, conversation(id, now - index * 1000, ['INBOX']))
    const gmail = fakeGmail(all, { inbox, recent: [] }, 6)
    const base = gmail.provider
    // While the batch is read, history sync commits g3 with a new reply.
    const synced: Thread = { id: 'g3', messages: [...all.get('g3')!.messages, message('g3', 'g3-reply', now + 5, ['INBOX', 'UNREAD'])] }
    const provider = (signal: AbortSignal, priority: Priority | (() => Priority)) => {
      const value = base(signal, priority)
      return {
        ...value,
        threadBatch: async (ids: string[]) => {
          const result = await value.threadBatch(ids)
          repo.commit(account.id, [synced], [], state())
          return result
        }
      }
    }
    const tasks = runner()
    const backfill = new Backfill(repo, account.id, provider, () => {}, tasks.run)
    const older = await backfill.older()
    // Five stored by the download; the sixth came with sync's commit.
    assert.equal(older.added, 5)
    assert.equal(older.more, false)
    assert.equal(repo.thread(account.id, 'g3')!.messages.length, 2, 'Sync’s newer copy stays')
    assert.equal(repo.thread(account.id, 'g3')!.messages[1]!.html, '<p>Body of g3-reply</p>')
    assert.ok(
      gmail.calls.filter((call) => call.scope !== 'recent').every((call) => call.priority === 'sync'),
      'Scrolling asked for the Inbox urgently, behind only what the user does'
    )
    assert.equal(repo.inbox(account.id, { limit: 100 }).length, 6)
    await tasks.idle()
    // A full resync starts the download over while a step runs: the step's save is dropped.
    repo.resetBackfill(account.id)
    assert.equal(repo.saveBackfill(account.id, { scope: 'inbox', generation: 0, pageToken: '6', since: null, oldest: null, listed: 6, total: 6, done: false }, '3'), false)
    assert.ok(repo.backfill(account.id).every((state) => state.generation === 1 && !state.done && state.pageToken === null && !state.listed))
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

check('prefetching downloads the conversations around the selection first, then unread Inbox mail, the top of the Inbox and earlier decodes', async () => {
  const { directory, path } = fresh('prefetch')
  const repo = new MailRepository(path)
  try {
    repo.setAccount(account)
    const all = new Map<string, Thread>()
    for (let index = 0; index < 6; index++) {
      const id = `p${index}`
      all.set(id, conversation(id, 1000 + index, index < 3 ? ['INBOX', 'UNREAD'] : ['INBOX']))
    }
    repo.commit(account.id, [...all.values()].map((thread) => listed(thread)), [], state())
    // One whole already, decoded by an earlier build: its body is read again.
    const decoded = conversation('decoded', 10, ['INBOX'])
    all.set('decoded', decoded)
    repo.commit(account.id, [decoded], [], state())
    const raw = new Database(path)
    try {
      raw.prepare(`INSERT INTO sync_pending(account_id,thread_id,body) VALUES('${account.id}','decoded',1)`).run()
    } finally {
      raw.close()
    }
    const gmail = fakeGmail(all, { inbox: [], recent: [] })
    const tasks = runner()
    const prefetch = new Prefetch(repo, account.id, gmail.provider, () => {}, tasks.run)
    prefetch.want(['p4', 'p5', 'decoded-missing'])
    prefetch.fill()
    await tasks.idle()
    const order = gmail.calls.map((call) => call.ids![0])
    assert.deepEqual(order.slice(0, 2).sort(), ['p4', 'p5'])
    assert.deepEqual(new Set(order), new Set(['p4', 'p5', 'p2', 'p1', 'p0', 'p3', 'decoded']))
    // Unread first, then the read conversation at the top of the Inbox.
    assert.ok(order.indexOf('p3') > Math.max(order.indexOf('p0'), order.indexOf('p1'), order.indexOf('p2')))
    assert.ok(gmail.calls.every((call) => call.priority === 'prefetch'))
    // Read and not around the selection, but at the top of the Inbox: downloaded too, so it opens at once.
    for (const id of ['p0', 'p1', 'p2', 'p3', 'p4', 'p5']) assert.equal(repo.thread(account.id, id)!.messages[0]!.partial, undefined)
    assert.deepEqual(repo.bodyPending(account.id, 10), [])
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

check('scrolling waits through pages already cached for older mail, in the Inbox and in Trash; prefetching keeps only the newest few asked for', async () => {
  const { directory, path } = fresh('scroll')
  const repo = new MailRepository(path)
  try {
    repo.setAccount(account)
    const now = Date.now()
    const all = new Map<string, Thread>()
    const inbox = Array.from({ length: 6 }, (_, index) => `s${index}`)
    const trash = Array.from({ length: 6 }, (_, index) => `t${index}`)
    for (const [index, id] of inbox.entries()) all.set(id, conversation(id, now - index * 1000, ['INBOX']))
    for (const [index, id] of trash.entries()) all.set(id, conversation(id, now - index * 1000, ['TRASH']))
    // The first page of each is cached already.
    repo.commit(account.id, inbox.slice(0, 3).map((id) => all.get(id)!), [], state())
    repo.cacheSearch(account.id, trash.slice(0, 3).map((id) => all.get(id)!))
    const gmail = fakeGmail(all, { inbox, recent: [], TRASH: trash })
    const tasks = runner()
    const backfill = new Backfill(repo, account.id, gmail.provider, () => {}, tasks.run)
    const older = await backfill.older()
    assert.equal(older.added, 3, 'A page that brought nothing new is not an answer')
    assert.deepEqual(repo.inbox(account.id).map((row) => row.id), inbox)
    await tasks.idle()
    const view = await backfill.olderView('TRASH', new AbortController().signal)
    assert.deepEqual(view, { added: 3, more: false })
    assert.deepEqual(repo.mailbox(account.id, 'TRASH').map((row) => row.id), trash)
    assert.equal(gmail.calls.filter((call) => call.scope === 'TRASH').length, 2)
    assert.deepEqual(await backfill.olderView('TRASH', new AbortController().signal), { added: 0, more: false })
    // Prefetching: only the newest few asked for wait, whole ones are skipped.
    const listedOnly = Array.from({ length: 30 }, (_, index) => listed(conversation(`q${index}`, 500 - index, ['INBOX'])))
    repo.commit(account.id, listedOnly, [], state())
    for (const thread of listedOnly) all.set(thread.id, conversation(thread.id, thread.messages[0]!.date, ['INBOX']))
    const held: (() => void)[] = []
    const prefetch = new Prefetch(repo, account.id, gmail.provider, () => {}, (task) =>
      new Promise<void>((resolve) => held.push(resolve)).then(() => tasks.run(task))
    )
    for (let index = 0; index < 30; index += 3) prefetch.want(listedOnly.slice(index, index + 3).map((thread) => thread.id))
    assert.equal(prefetch.waiting(), PREFETCH_NEAR)
    // q27 is opened meanwhile.
    repo.cacheBodies(account.id, [all.get('q27')!], repo.revision())
    gmail.calls.length = 0
    held.shift()!()
    await new Promise((resolve) => setTimeout(resolve, 10))
    await tasks.idle()
    const read = gmail.calls.map((call) => call.ids![0])
    assert.equal(read.length, PREFETCH_NEAR - 1)
    assert.ok(!read.includes('q27') && read.includes('q29') && !read.includes('q0'))
    assert.deepEqual(repo.wantsBody(account.id, ['q0', 'q27', 'q29']), ['q0'])
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

check('a page the download read before a full resync never moves the new start on, even from the first page (round 1, 1)', async () => {
  const { directory, path } = fresh('generation')
  const repo = new MailRepository(path)
  try {
    repo.setAccount(account)
    const now = Date.now()
    const all = new Map<string, Thread>()
    const inbox = Array.from({ length: 100 }, (_, index) => `x${String(index).padStart(3, '0')}`)
    for (const [index, id] of inbox.entries()) all.set(id, conversation(id, now - 1000 - index, ['INBOX']))
    const gmail = fakeGmail(all, { inbox, recent: [] }, 500)
    // The first page's reads are held while a full resync starts the download over and a 101st
    // conversation arrives.
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    let first = true
    const provider = (signal: AbortSignal, priority: Priority | (() => Priority)) => {
      const value = gmail.provider(signal, priority)
      return {
        ...value,
        threadBatch: async (ids: string[]) => {
          if (first) {
            first = false
            await held
          }
          return value.threadBatch(ids)
        }
      }
    }
    const tasks = runner()
    const backfill = new Backfill(repo, account.id, provider, () => {}, tasks.run)
    backfill.start()
    while (first) await new Promise((resolve) => setTimeout(resolve, 1))
    repo.resetBackfill(account.id)
    inbox.unshift('newest')
    all.set('newest', conversation('newest', now, ['INBOX']))
    release()
    await tasks.idle()
    // The old first page, which saw 100, did not complete the new start: it was listed again.
    assert.ok(repo.hasThread(account.id, 'newest'), 'The 101st conversation is downloaded')
    assert.equal(repo.inbox(account.id, { limit: 1000 }).length, 101)
    assert.ok(repo.backfill(account.id).every((state) => state.done && state.generation === 1))
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

check('a page listed before a full resync changes nothing: a conversation the resync took out of the Inbox stays out', async () => {
  const { directory, path } = fresh('generation-project')
  const repo = new MailRepository(path)
  try {
    repo.setAccount(account)
    const now = Date.now()
    const all = new Map<string, Thread>()
    all.set('stale', conversation('stale', now, ['INBOX']))
    // Cached in the Inbox, its labels still saying so until sync reads it back.
    repo.commit(account.id, [listed(all.get('stale')!)], [], state())
    assert.deepEqual(repo.inbox(account.id, { limit: 10 }).map((row) => row.id), ['stale'])
    const inbox = ['stale']
    const gmail = fakeGmail(all, { inbox, recent: [] }, 500)
    // The first page names the conversation, then waits while a full resync lists the Inbox
    // without it and starts the download over.
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    let first = true,
      waiting = false
    const provider = (signal: AbortSignal, priority: Priority | (() => Priority)) => {
      const value = gmail.provider(signal, priority)
      return {
        ...value,
        list: async (...args: Parameters<typeof value.list>) => {
          const page = await value.list(...args)
          if (first) {
            first = false
            waiting = true
            await held
          }
          return page
        }
      }
    }
    const tasks = runner()
    const backfill = new Backfill(repo, account.id, provider, () => {}, tasks.run)
    backfill.start()
    while (!waiting) await new Promise((resolve) => setTimeout(resolve, 1))
    repo.commit(account.id, [], [], { cursor: '2', lastSync: 2 }, true, false, undefined, [], [], { listed: [] })
    repo.resetBackfill(account.id)
    inbox.length = 0
    assert.deepEqual(repo.inbox(account.id, { limit: 10 }), [], 'The resync took it out of the Inbox')
    release()
    await tasks.idle()
    assert.deepEqual(repo.inbox(account.id, { limit: 10 }), [], 'The old page did not project it back')
    assert.ok(repo.backfill(account.id).every((value) => value.done && value.generation === 1))
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

check('a batch read before a full resync changes nothing: an uncached conversation archived meanwhile stays out of the Inbox and queues nothing', async () => {
  const { directory, path } = fresh('generation-batch')
  const repo = new MailRepository(path)
  try {
    repo.setAccount(account)
    const now = Date.now()
    const all = new Map<string, Thread>()
    all.set('late', conversation('late', now, ['INBOX']))
    const inbox = ['late', 'flaky']
    const gmail = fakeGmail(all, { inbox, recent: [] }, 500)
    gmail.failing.add('flaky')
    // The first batch is answered from the Inbox as it was, then held on its way back while the
    // conversation is archived and a full resync lists the Inbox without it.
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    let first = true,
      waiting = false
    const provider = (signal: AbortSignal, priority: Priority | (() => Priority)) => {
      const value = gmail.provider(signal, priority)
      return {
        ...value,
        threadBatch: async (ids: string[]) => {
          const answer = await value.threadBatch(ids)
          if (first) {
            first = false
            waiting = true
            await held
          }
          return answer
        }
      }
    }
    const tasks = runner()
    const backfill = new Backfill(repo, account.id, provider, () => {}, tasks.run)
    backfill.start()
    while (!waiting) await new Promise((resolve) => setTimeout(resolve, 1))
    all.set('late', conversation('late', now, ['ARCHIVED']))
    gmail.failing.delete('flaky')
    repo.commit(account.id, [], [], { cursor: '2', lastSync: 2 }, true, false, undefined, [], [], { listed: [] })
    repo.resetBackfill(account.id)
    inbox.length = 0
    release()
    await tasks.idle()
    assert.ok(!repo.hasThread(account.id, 'late'), 'The old batch did not store the conversation')
    assert.deepEqual(repo.inbox(account.id, { limit: 10 }), [], 'The old batch did not put it in the Inbox')
    assert.deepEqual(repo.pending(account.id, 10), [], 'The old batch queued nothing')
    assert.ok(repo.backfill(account.id).every((value) => value.done && value.generation === 1))
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

check('a conversation a search cached while the download read its batch joins the Inbox from the labels it has now, overwritten by nothing and notifying nothing', async () => {
  const { directory, path } = fresh('searched')
  const repo = new MailRepository(path)
  try {
    repo.setAccount(account)
    const now = Date.now()
    const all = new Map<string, Thread>()
    // One page of two batches: the first holds the conversations a search caches while it is read
    // (one of them archived again before the answer lands), the second the one cached while the
    // first was read, which is already cached when its own batch is asked for.
    const inbox = Array.from({ length: BATCH_SIZE + 1 }, (_, index) => `q${String(index).padStart(2, '0')}`)
    const [searched, archived] = [inbox[0]!, inbox[1]!]
    const later = inbox[BATCH_SIZE]!
    const unread = ['INBOX', 'UNREAD']
    for (const [index, id] of inbox.entries()) all.set(id, conversation(id, now - index * 1000, unread))
    const gmail = fakeGmail(all, { inbox, recent: [] }, 500)
    // The first batch is answered from the Inbox as it was, then held on its way back.
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    let first = true,
      waiting = false
    const provider = (signal: AbortSignal, priority: Priority | (() => Priority)) => {
      const value = gmail.provider(signal, priority)
      return {
        ...value,
        threadBatch: async (ids: string[]) => {
          const answer = await value.threadBatch(ids)
          if (first) {
            first = false
            waiting = true
            await held
          }
          return answer
        }
      }
    }
    const tasks = runner()
    const backfill = new Backfill(repo, account.id, provider, () => {}, tasks.run)
    backfill.start()
    while (!waiting) await new Promise((resolve) => setTimeout(resolve, 1))
    // Meanwhile a search reads the three whole, a newer copy than the batch has (starred), and
    // the archive of one lands: its cached labels no longer say Inbox.
    const newer = (id: string, labels: string[]) => conversation(id, now - inbox.indexOf(id) * 1000, labels)
    repo.cacheSearch(account.id, [searched, archived, later].map((id) => newer(id, [...unread, 'STARRED'])))
    repo.commit(account.id, [newer(archived, ['STARRED'])], [], state())
    assert.deepEqual(repo.inbox(account.id, { limit: 100 }), [], 'A search caches outside the Inbox list')
    release()
    await tasks.idle()
    assert.ok(repo.backfill(account.id).every((value) => value.done))
    assert.deepEqual(
      repo.inbox(account.id, { limit: 100 }).map((row) => row.id),
      inbox.filter((id) => id !== archived),
      'Those whose labels now say Inbox are listed, the archived one is not'
    )
    // The newer copies stand: whole bodies and the labels they were cached with.
    for (const id of [searched, later]) {
      const [cached] = repo.thread(account.id, id)!.messages
      assert.deepEqual(cached!.labels, [...unread, 'STARRED'], id)
      assert.equal(cached!.partial, undefined, id)
      assert.equal(cached!.html, `<p>Body of ${id}-m</p>`, id)
    }
    assert.deepEqual(repo.thread(account.id, archived)!.messages[0]!.labels, ['STARRED'])
    // Found by the download, not new: nothing to notify about.
    assert.deepEqual(repo.unreadInboxSince(account.id, 0), [])
    assert.deepEqual(repo.pending(account.id, 10), [])
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

check('background prefetching downloads only bodies retention keeps, so nothing is evicted and downloaded again in a loop (final review, 2)', async () => {
  const { directory, path } = fresh('retained')
  const repo = new MailRepository(path)
  try {
    repo.setAccount(account)
    // 240 old, read Inbox conversations, whole; and an old one the window asks for.
    const old = Date.now() - (BODY_DAYS + 30) * 86400000
    const threads = Array.from({ length: BODY_INBOX + 40 }, (_, index) => conversation(`r${index}`, old - index * 60000))
    repo.commit(account.id, threads, [], state())
    const all = new Map(threads.map((thread) => [thread.id, thread]))
    let evicted = 0
    for (let step = repo.evictBodies(500); step; step = repo.evictBodies(500)) evicted += step
    assert.equal(evicted, 40, 'Past the newest BODY_INBOX of the Inbox')
    const gmail = fakeGmail(all, { inbox: [], recent: [] })
    const tasks = runner()
    const prefetch = new Prefetch(repo, account.id, gmail.provider, () => {}, tasks.run)
    prefetch.fill()
    await tasks.idle()
    assert.equal(gmail.calls.length, 0, 'Nothing past what retention keeps is downloaded in the background')
    assert.equal(repo.evictBodies(500), 0)
    // What the window asks for (opening, around the selection) is downloaded wherever it is.
    prefetch.want([`r${BODY_INBOX + 10}`])
    await tasks.idle()
    assert.deepEqual(gmail.calls.map((call) => call.ids![0]), [`r${BODY_INBOX + 10}`])
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

check('a conversation Gmail deleted leaves the cache when prefetching reads it, and failing re-reads never hold the rest back (round 1, 4)', async () => {
  const { directory, path } = fresh('gone')
  const repo = new MailRepository(path)
  try {
    repo.setAccount(account)
    const all = new Map<string, Thread>()
    // An invitation an earlier build decoded, deleted in Gmail since; 25 newer ones Gmail refuses;
    // one older healthy one.
    const decoded = (id: string, date: number) => conversation(id, date, ['INBOX', 'STARRED'])
    const gone = decoded('gone', 5000)
    const refused = Array.from({ length: 25 }, (_, index) => decoded(`refused${index}`, 4000 - index))
    const healthy = decoded('healthy', 100)
    // One whose attachment part Gmail no longer has: the conversation itself is still there.
    const partial = decoded('partgone', 4500)
    repo.commit(account.id, [gone, partial, ...refused, healthy], [], state())
    for (const thread of [partial, ...refused, healthy]) all.set(thread.id, thread)
    const raw = new Database(path)
    for (const thread of [gone, partial, ...refused, healthy])
      raw.prepare(`INSERT INTO sync_pending(account_id,thread_id,body) VALUES(?,?,1)`).run(account.id, thread.id)
    raw.close()
    const gmail = fakeGmail(all, { inbox: [], recent: [] })
    for (const thread of refused) gmail.refusing.add(thread.id)
    gmail.partGone.add(partial.id)
    const tasks = runner()
    const prefetch = new Prefetch(repo, account.id, gmail.provider, () => {}, tasks.run)
    prefetch.fill()
    await tasks.idle()
    assert.equal(repo.hasThread(account.id, 'gone'), false, 'Removed, as sync removes a 404')
    assert.ok(!repo.bodyPending(account.id, 100).includes('gone'))
    assert.equal(repo.hasThread(account.id, 'partgone'), true, 'A 404 for an attachment part keeps the cached conversation')
    // The refused ones back off; the next fill reaches past them.
    const settled = async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      await tasks.idle()
    }
    await settled()
    prefetch.fill()
    await settled()
    assert.deepEqual(repo.bodyPending(account.id, 100), [], 'Every entry read or backing off')
    assert.equal(repo.thread(account.id, 'healthy')!.messages[0]!.partial, undefined)
    assert.ok(gmail.calls.some((call) => call.ids?.[0] === 'healthy'))
    // After a restart they still wait for their backoff.
    const again = new Prefetch(repo, account.id, gmail.provider, () => {}, tasks.run)
    gmail.calls.length = 0
    again.fill()
    await settled()
    assert.deepEqual(gmail.calls, [])
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

check('a Trash page whose conversation Gmail didn’t give stays to be asked for again (round 1, 5)', async () => {
  const { directory, path } = fresh('view-retry')
  const repo = new MailRepository(path)
  try {
    repo.setAccount(account)
    const now = Date.now()
    const all = new Map<string, Thread>()
    const trash = Array.from({ length: 6 }, (_, index) => `w${index}`)
    for (const [index, id] of trash.entries()) all.set(id, conversation(id, now - index * 1000, ['TRASH']))
    repo.cacheSearch(account.id, trash.slice(0, 3).map((id) => all.get(id)!))
    const gmail = fakeGmail(all, { inbox: [], recent: [], TRASH: trash })
    // The last page's last conversation meets a server error that outlasts the retries.
    gmail.failing.add('w5')
    const tasks = runner()
    const backfill = new Backfill(repo, account.id, gmail.provider, () => {}, tasks.run)
    const signal = new AbortController().signal
    assert.deepEqual(await backfill.olderView('TRASH', signal), { added: 2, more: true })
    assert.equal(backfill.viewMore('TRASH'), true)
    gmail.failing.delete('w5')
    assert.deepEqual(await backfill.olderView('TRASH', signal), { added: 1, more: false })
    assert.ok(repo.hasThread(account.id, 'w5'))
    // One Gmail never gives is asked for three times in all, then left out.
    all.set('w6', conversation('w6', now - 10000, ['TRASH']))
    trash.push('w6')
    const later = new Backfill(repo, account.id, gmail.provider, () => {}, tasks.run)
    gmail.failing.add('w6')
    for (let attempt = 0; attempt < 3; attempt++) await later.olderView('TRASH', signal)
    assert.deepEqual(await later.olderView('TRASH', signal), { added: 0, more: false })
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

check('a Spam or Starred view listed to its end lists again from the newest page once it is re-armed (opened or refreshed)', async () => {
  const { directory, path } = fresh('view-rearm')
  const repo = new MailRepository(path)
  try {
    repo.setAccount(account)
    const now = Date.now()
    const all = new Map<string, Thread>()
    const spam = Array.from({ length: 4 }, (_, index) => `sp${index}`)
    for (const [index, id] of spam.entries()) all.set(id, conversation(id, now - (index + 1) * 1000, ['SPAM']))
    const starred = ['st0', 'st1']
    for (const [index, id] of starred.entries()) all.set(id, conversation(id, now - (index + 1) * 1000, ['INBOX', 'STARRED']))
    const gmail = fakeGmail(all, { inbox: [], recent: [], SPAM: spam, STARRED: starred })
    const tasks = runner()
    const backfill = new Backfill(repo, account.id, gmail.provider, () => {}, tasks.run)
    const signal = new AbortController().signal
    const lists = (scope: string) => gmail.calls.filter((call) => call.method === 'list' && call.scope === scope)
    assert.deepEqual(await backfill.olderView('SPAM', signal), { added: 3, more: true })
    assert.deepEqual(await backfill.olderView('SPAM', signal), { added: 1, more: false })
    assert.deepEqual(await backfill.olderView('STARRED', signal), { added: 2, more: false })
    assert.equal(backfill.viewMore('SPAM'), false, 'Gmail confirmed the end')
    // Mail reaches Spam and Starred afterwards: sync ignores uncached conversations there, so the
    // ended listing never shows it.
    all.set('sp-new', conversation('sp-new', now, ['SPAM']))
    spam.unshift('sp-new')
    all.set('st-new', conversation('st-new', now, ['INBOX', 'STARRED']))
    starred.unshift('st-new')
    assert.deepEqual(await backfill.olderView('SPAM', signal), { added: 0, more: false })
    assert.equal(repo.hasThread(account.id, 'sp-new'), false)
    // Opened again: the listing starts over from the newest page and adds only what is new.
    backfill.rearmView('SPAM')
    assert.equal(backfill.viewMore('SPAM'), true)
    gmail.calls.length = 0
    assert.deepEqual(await backfill.olderView('SPAM', signal), { added: 1, more: true })
    assert.equal(lists('SPAM')[0]!.token, undefined, 'From the newest page')
    assert.deepEqual(repo.mailbox(account.id, 'SPAM').map((row) => row.id), ['sp-new', ...spam.slice(1)])
    assert.deepEqual(gmail.calls.filter((call) => call.method === 'batch').map((call) => call.ids), [['sp-new']], 'Only the new conversation is read')
    // Scrolling carries on from where it stands, through what is cached, to the end.
    assert.deepEqual(await backfill.olderView('SPAM', signal), { added: 0, more: false })
    assert.deepEqual(await backfill.olderView('SPAM', signal), { added: 0, more: false })
    assert.equal(lists('SPAM').length, 2, 'Two pages in all; an ended listing asks nothing')
    // Starred shares it.
    assert.deepEqual(await backfill.olderView('STARRED', signal), { added: 0, more: false })
    assert.equal(repo.hasThread(account.id, 'st-new'), false)
    backfill.rearmView('STARRED')
    assert.deepEqual(await backfill.olderView('STARRED', signal), { added: 1, more: false })
    assert.ok(repo.hasThread(account.id, 'st-new'))
    // Re-armed with nothing new: the listing is read once, from the top, and adds nothing.
    backfill.rearmView('STARRED')
    gmail.calls.length = 0
    assert.deepEqual(await backfill.olderView('STARRED', signal), { added: 0, more: false })
    assert.deepEqual(gmail.calls.map((call) => call.method), ['list'])
    // Spam has a second page: the first call after a re-arm reads only the newest, which holds
    // nothing new, and the next call scrolls on from there instead of reading the top again.
    backfill.rearmView('SPAM')
    gmail.calls.length = 0
    assert.deepEqual(await backfill.olderView('SPAM', signal), { added: 0, more: true })
    assert.deepEqual(lists('SPAM').map((call) => call.token), [undefined])
    assert.deepEqual(await backfill.olderView('SPAM', signal), { added: 0, more: false })
    assert.deepEqual(lists('SPAM').map((call) => call.token), [undefined, '3'])
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

check('a page read before a view was re-armed never moves the new start on', async () => {
  const { directory, path } = fresh('view-rearm-flight')
  const repo = new MailRepository(path)
  try {
    repo.setAccount(account)
    const now = Date.now()
    const all = new Map<string, Thread>()
    const spam = Array.from({ length: 4 }, (_, index) => `fl${index}`)
    for (const [index, id] of spam.entries()) all.set(id, conversation(id, now - (index + 1) * 1000, ['SPAM']))
    repo.cacheSearch(account.id, spam.slice(0, 3).map((id) => all.get(id)!))
    const gmail = fakeGmail(all, { inbox: [], recent: [], SPAM: spam })
    const tasks = runner()
    const backfill = new Backfill(repo, account.id, gmail.provider, () => {}, tasks.run)
    const signal = new AbortController().signal
    // The newest page is on its way when the view is opened again.
    let release!: () => void
    gmail.hold(1, new Promise<void>((resolve) => (release = resolve)))
    const flight = backfill.olderView('SPAM', signal)
    await new Promise((resolve) => setTimeout(resolve, 10))
    backfill.rearmView('SPAM')
    release()
    // The late page is not followed by the next one, nor does it move the listing on.
    assert.deepEqual(await flight, { added: 0, more: true })
    gmail.free()
    gmail.calls.length = 0
    assert.deepEqual(await backfill.olderView('SPAM', signal), { added: 0, more: true }, 'Only the newest page')
    assert.deepEqual(gmail.calls.filter((call) => call.method === 'list').map((call) => call.token), [undefined])
    assert.deepEqual(await backfill.olderView('SPAM', signal), { added: 1, more: false }, 'Scrolling carries on from there')
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

check('scrolling past the Inbox fails, not stalls, when the download stops short (round 1, 6)', async () => {
  const { directory, path } = fresh('older-failure')
  const repo = new MailRepository(path)
  try {
    repo.setAccount(account)
    const gmail = fakeGmail(new Map(), { inbox: ['a'], recent: [] })
    const tasks = runner()
    const provider = (signal: AbortSignal, priority: Priority | (() => Priority)) => ({
      ...gmail.provider(signal, priority),
      list: async () => {
        throw new GmailUnavailable('offline', 'Cannot reach Gmail. Check your internet connection.')
      }
    })
    const backfill = new Backfill(repo, account.id, provider, () => {}, tasks.run)
    await assert.rejects(backfill.older(), /Cannot reach Gmail/)
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

void Promise.all(checks).then(() => {
  if (!process.exitCode) console.log('PASS: Step 3 sync, paging and lazy bodies against Electron SQLite.')
})

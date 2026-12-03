// Schema 20 against Electron's own SQLite: messages kept in columns with zstd-compressed bodies, the
// contentless search index, the compaction of a cache an earlier build stored (resumable, with
// progress), bodies that age out going back to list details while their words stay findable,
// the VACUUM after it, and the same on Windows' encrypted cache. Supplemental: synthetic
// conversations; no real mail.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { BODY_DAYS, BODY_INBOX, MailRepository, PROBE_PASSES, REMOTE_IMAGE_DAYS, summarize } from '../src/data/repository'
import type { Message, Thread } from '../src/shared/contracts'
import { parseSearch } from '../src/shared/search'
import { asEarlierBuild } from './earlier-build'

const DAY = 86400000
const NOW = Date.UTC(2026, 9, 31)
const state = { cursor: '1', pageToken: null, lastSync: 1, windowSize: 20 }
const ACCOUNT = 'account'
// A newsletter-like body: the same template from one sender, a word of its own deep in it.
const template = (word: string) =>
  `<table width="600" style="font-family:Helvetica;color:#333"><tr><td><h1>Weekly digest</h1>${'<p style="margin:0 0 12px">Lorem ipsum dolor sit amet, consectetur adipiscing elit.</p>'.repeat(30)}<p>${word}</p></td></tr></table>`
const message = (id: string, thread: string, date: number, fields: Partial<Message> = {}): Message => ({
  id,
  threadId: thread,
  from: 'Sender <sender@example.invalid>',
  to: 'me@example.invalid',
  subject: `Subject ${thread}`,
  date,
  labels: ['INBOX'],
  text: `Plain text ${id} ${'filler words for the body '.repeat(20)} marker${id.replace(/\W/g, '')}`,
  preview: `Preview ${id}`,
  html: template(`marker${id.replace(/\W/g, '')}`),
  attachments: [],
  ...fields
})
const conversation = (id: string, messages: Message[]): Thread => ({ id, messages })
function open(directory: string, key?: Buffer) {
  return new MailRepository(join(directory, 'mail.sqlite3'), key)
}
const ids = (repo: MailRepository, query: string) =>
  repo.search(ACCOUNT, parseSearch(query), 0, 100).messages.map((m) => m.id).sort()

// Every field a message can carry comes back exactly as it was written, compressed or not.
{
  const directory = mkdtempSync(join(tmpdir(), 'volplane-storage-roundtrip-'))
  const repo = open(directory)
  try {
    repo.setAccount({ id: ACCOUNT, email: 'me@example.invalid', name: 'Me' })
    const full = message('full', 'rt', NOW, {
      cc: 'Cc <cc@example.invalid>',
      replyTo: 'reply@example.invalid',
      rfcMessageId: '<id@example.invalid>',
      references: '<a@example.invalid> <b@example.invalid>',
      inReplyTo: '<b@example.invalid>',
      labels: ['INBOX', 'UNREAD', 'Label_7'],
      attachments: [{ id: 'part1', filename: 'a.pdf', mimeType: 'application/pdf', size: 10, contentId: null, available: true }],
      unsubscribe: { list: '<https://example.invalid/u>', post: 'List-Unsubscribe=One-Click' },
      bulk: true,
      dmarc: 'pass',
      deliveryReport: { recipients: [], incomplete: true }
    })
    const listed = message('listed', 'rt', NOW + 1, { text: '', html: '', partial: { attachments: true } })
    const { preview: _preview, ...empty } = message('empty', 'rt', NOW + 2, { text: '', html: '' })
    const thread = conversation('rt', [full, listed, empty])
    repo.commit(ACCOUNT, [thread], [], state)
    assert.deepEqual(repo.thread(ACCOUNT, 'rt'), thread)
    assert.deepEqual(repo.messagesById(ACCOUNT, ['full', 'listed']), [full, listed])
    assert.deepEqual(repo.row(ACCOUNT, 'rt'), summarize(thread).row)
    const raw = new Database(join(directory, 'mail.sqlite3'), { readonly: true })
    const stored = raw.prepare("SELECT data,length(body) AS body,partial FROM messages WHERE id='full'").get() as {
      data: string
      body: number
      partial: number
    }
    assert.equal(stored.data, '', 'No JSON copy of the message')
    assert.ok(stored.body < full.html.length / 4, 'The body is compressed')
    assert.equal((raw.prepare("SELECT body FROM messages WHERE id='listed'").get() as { body: Buffer | null }).body, null)
    assert.equal(raw.pragma('user_version', { simple: true }), 21)
    assert.equal(raw.prepare("SELECT 1 FROM sqlite_master WHERE name='message_search'").get(), undefined)
    raw.close()
    console.log('PASS: every field of a message comes back exactly from its columns and compressed body.')
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
}

// A cache as 1.0 left it: opened at once, read and searched as it is, then moved over in steps.
{
  const directory = mkdtempSync(join(tmpdir(), 'volplane-storage-compaction-'))
  const path = join(directory, 'mail.sqlite3')
  let repo = open(directory)
  try {
    repo.setAccount({ id: ACCOUNT, email: 'me@example.invalid', name: 'Me' })
    const old = NOW - (BODY_DAYS + 30) * DAY
    const threads: Thread[] = []
    // Old conversations of two messages, every other one in the Inbox (the newest BODY_INBOX of
    // those keep their bodies), a starred one, one with the user's sent reply, one opened lately,
    // one with a timer, and a recent one.
    for (let index = 0; index < BODY_INBOX * 2 + 50; index++)
      threads.push(
        conversation(`old${index}`, [
          message(`old${index}a`, `old${index}`, old - index * DAY - 1000, { labels: index % 2 ? ['INBOX'] : [] }),
          message(`old${index}b`, `old${index}`, old - index * DAY, { labels: index % 2 ? ['INBOX'] : [] })
        ])
      )
    threads.push(conversation('starred', [message('starred1', 'starred', old - 400 * DAY, { labels: ['STARRED'] })]))
    threads.push(
      conversation('replied', [
        message('replied1', 'replied', old - 401 * DAY, { labels: [] }),
        message('replied2', 'replied', old - 400 * DAY, { labels: ['SENT'], from: 'me@example.invalid', to: 'sender@example.invalid' })
      ])
    )
    threads.push(conversation('opened', [message('opened1', 'opened', old - 402 * DAY, { labels: [] })]))
    threads.push(conversation('timer', [message('timer1', 'timer', old - 403 * DAY, { labels: [] })]))
    threads.push(conversation('returned', [message('returned1', 'returned', old - 404 * DAY, { labels: [] })]))
    threads.push(conversation('recent', [message('recent1', 'recent', NOW - DAY)]))
    repo.commit(ACCOUNT, threads, [], state)
    const before = new Map(threads.map((thread) => [thread.id, repo.thread(ACCOUNT, thread.id)]))
    const rows = new Map(threads.map((thread) => [thread.id, repo.row(ACCOUNT, thread.id)]))
    const waiting = repo.waiting(ACCOUNT, new Set(['me@example.invalid']), NOW)
    repo.close()
    // Back to 1.0's shape: JSON rows, the earlier index, schema 19.
    const raw = new Database(path)
    asEarlierBuild(raw)
    raw.exec("UPDATE threads SET opened_at=NULL")
    raw.pragma('user_version = 19')
    raw.prepare('INSERT INTO schedules(account_id,id,data) VALUES(?,?,?)').run(
      ACCOUNT,
      'timer-schedule',
      JSON.stringify({ id: 'timer-schedule', accountId: ACCOUNT, threadId: 'timer' })
    )
    raw.prepare('INSERT INTO schedules(account_id,id,data) VALUES(?,?,?)').run(
      ACCOUNT,
      'returned-schedule',
      JSON.stringify({ id: 'returned-schedule', accountId: ACCOUNT, threadId: 'returned', state: 'returned' })
    )
    raw.close()
    repo = open(directory)
    repo.opened(ACCOUNT, 'opened', NOW)
    const progress = repo.compactionProgress()!
    assert.equal(progress.done, 0)
    assert.equal(progress.total, threads.reduce((sum, thread) => sum + thread.messages.length, 0))
    // Before it moves anything: every conversation reads as before, and search finds 1.0's rows.
    for (const thread of threads) assert.deepEqual(repo.thread(ACCOUNT, thread.id), before.get(thread.id))
    assert.deepEqual(ids(repo, 'Plain text old3a'), ['old3a'])
    // A step moves a few conversations whole and says how far it is; a new commit meanwhile is
    // written in columns and found by the new index, the rest still by the earlier one.
    const first = repo.compact(5, NOW)!
    assert.ok(first.done >= 5 && first.done < progress.total)
    repo.commit(ACCOUNT, [conversation('new', [message('new1', 'new', NOW)])], [], state)
    assert.deepEqual(ids(repo, 'Plain text new1'), ['new1'])
    assert.deepEqual(ids(repo, 'Plain text old200a'), ['old200a'])
    // Interrupted (a quit): it resumes where it reached.
    repo.close()
    repo = open(directory)
    assert.equal(repo.compactionProgress()!.done, first.done)
    let steps = 0
    while (repo.compact(40, NOW)) steps++
    assert.ok(steps > 3)
    assert.equal(repo.compactionProgress(), null)
    // Nothing a list, Waiting on you or search reads changed; bodies past the retention went.
    for (const thread of threads) assert.deepEqual(repo.row(ACCOUNT, thread.id), rows.get(thread.id))
    assert.deepEqual(repo.waiting(ACCOUNT, new Set(['me@example.invalid']), NOW).filter((id) => id !== 'new'), waiting)
    const partial = (id: string) => repo.thread(ACCOUNT, id)!.messages.map((m) => !!m.partial)
    assert.deepEqual(partial('starred'), [false])
    assert.deepEqual(partial('replied'), [true, false], "The user's own reply keeps its body")
    assert.deepEqual(partial('opened'), [false])
    assert.deepEqual(partial('timer'), [false])
    assert.deepEqual(partial('returned'), [true], 'A timer that is over keeps no body')
    assert.deepEqual(partial('recent'), [false])
    // The newest BODY_INBOX of the Inbox keep theirs, older ones and archived ones don't.
    assert.deepEqual(partial('old1'), [false, false])
    assert.deepEqual(partial('old0'), [true, true])
    assert.deepEqual(partial(`old${BODY_INBOX * 2 + 1}`), [true, true])
    const gone = repo.thread(ACCOUNT, 'old0')!.messages[0]!
    assert.equal(gone.html, '')
    assert.equal(gone.preview, before.get('old0')!.messages[0]!.preview)
    assert.deepEqual(gone.partial, { attachments: false })
    assert.equal(repo.partialThreads(ACCOUNT, { ids: ['old0', 'old1'] }).join(), 'old0')
    // Its words stay findable, the body's words included (the index read the body before it went).
    assert.deepEqual(ids(repo, 'markerold0a'), ['old0a'])
    assert.deepEqual(ids(repo, 'subject:"Subject old0"'), ['old0a', 'old0b'])
    // A read of its list details keeps that; a whole read takes the body and its words back.
    const listed = { ...gone, labels: ['INBOX', 'UNREAD'] }
    repo.commit(ACCOUNT, [conversation('old0', [listed, repo.thread(ACCOUNT, 'old0')!.messages[1]!])], [], state)
    assert.deepEqual(ids(repo, 'markerold0a'), ['old0a'])
    repo.cacheBodies(ACCOUNT, [before.get('old0')!], repo.revision())
    assert.deepEqual(repo.thread(ACCOUNT, 'old0'), before.get('old0'))
    assert.deepEqual(ids(repo, 'markerold0a'), ['old0a'])
    // The earlier index is gone; the next start rewrites the file and turns auto_vacuum on.
    const size = statSync(path).size
    repo.close()
    repo = open(directory)
    const check = new Database(path, { readonly: true })
    assert.equal(check.prepare("SELECT 1 FROM sqlite_master WHERE name='message_search'").get(), undefined)
    assert.equal(check.pragma('auto_vacuum', { simple: true }), 2)
    assert.equal(check.prepare("SELECT 1 FROM app_settings WHERE key LIKE 'storage-%'").get(), undefined)
    assert.equal((check.prepare('SELECT count(*) AS n FROM messages WHERE labels IS NULL').get() as { n: number }).n, 0)
    check.close()
    assert.ok(statSync(path).size < size, 'The file shrank')
    assert.deepEqual(ids(repo, 'markerold3a'), ['old3a'])
    // Written again from what is cached (should a VACUUM ever renumber rows): a body that went is
    // found by its snippet then, one still cached by its words.
    assert.deepEqual(ids(repo, 'markerold2a'), ['old2a'])
    ;(repo as unknown as { reindex(): void }).reindex()
    assert.deepEqual(ids(repo, 'markerrecent1'), ['recent1'])
    assert.deepEqual(ids(repo, 'markerold3a'), ['old3a'])
    assert.deepEqual(ids(repo, 'markerold2a'), [])
    assert.deepEqual(ids(repo, 'Preview old2a'), ['old2a'])
    console.log(`PASS: a 1.0 cache opens at once, reads and searches as before, compacts in ${steps} resumable steps, keeps what retention needs and shrinks.`)
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
}

// Daily retention on a compacted cache: bodies age out in steps, the index keeps their words, and
// freed pages go back to the file system.
{
  const directory = mkdtempSync(join(tmpdir(), 'volplane-storage-evict-'))
  const path = join(directory, 'mail.sqlite3')
  let repo = open(directory)
  try {
    repo.setAccount({ id: ACCOUNT, email: 'me@example.invalid', name: 'Me' })
    const threads = Array.from({ length: 300 }, (_, index) =>
      conversation(`t${index}`, [
        // An image's bytes in the HTML, as some mail carries them: nothing to compress.
        message(`t${index}m`, `t${index}`, NOW - (index + 10) * DAY, {
          labels: [],
          html: template(randomBytes(6000).toString('base64')),
          attachments:
            index % 50 === 0
              ? [{ id: 'part1', filename: 'report.pdf', mimeType: 'application/pdf', size: 10, contentId: null, available: true }]
              : []
        })
      ])
    )
    repo.commit(ACCOUNT, threads, [], state)
    repo.upkeep(NOW)
    const raw = new Database(path, { readonly: true })
    assert.equal((raw.prepare('SELECT count(*) AS n FROM body_dicts').get() as { n: number }).n, 1, 'A dictionary once 100 bodies are cached')
    raw.close()
    repo.commit(ACCOUNT, [conversation('fresh', [message('fresh1', 'fresh', NOW)])], [], state)
    const withDictionary = new Database(path, { readonly: true })
    assert.equal((withDictionary.prepare("SELECT dict FROM messages WHERE id='fresh1'").get() as { dict: number }).dict, 1)
    withDictionary.close()
    // A cache made by this build gives free pages back from the start.
    const pages = new Database(path, { readonly: true })
    assert.equal(pages.pragma('auto_vacuum', { simple: true }), 2)
    pages.close()
    const revision = repo.revision()
    let evicted = 0
    for (let step = repo.evictBodies(50, NOW); step; step = repo.evictBodies(50, NOW)) evicted += step
    assert.equal(evicted, 300 - (BODY_DAYS - 10) - 1, 'Every conversation older than the retention')
    assert.equal(repo.revision(), revision, 'Not a change of mail')
    assert.ok(repo.thread(ACCOUNT, 't0')!.messages[0]!.html)
    assert.equal(repo.thread(ACCOUNT, 't299')!.messages[0]!.html, '')
    assert.deepEqual(ids(repo, 'markert299m'), ['t299m'])
    // A message whose body went still has its files as far as search goes, as its row says.
    assert.equal(repo.thread(ACCOUNT, 't250')!.messages[0]!.attachments.length, 0)
    assert.deepEqual(ids(repo, 'has:attachment'), ['t0m', 't100m', 't150m', 't200m', 't250m', 't50m'])
    assert.equal(repo.thread(ACCOUNT, 'fresh')!.messages[0]!.html.length > 0, true)
    repo.close()
    repo = open(directory)
    const freed = statSync(path).size
    while (repo.reclaim(64) > 0);
    repo.close()
    repo = open(directory)
    assert.ok(statSync(path).size < freed, 'Freed pages went back to the file system')
    console.log('PASS: bodies past the retention go back to list details in steps; the dictionary of the account’s own mail compresses new bodies.')
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
}

// A compaction step that fails (a full disk) rolls back what it wrote, never the dictionary made for
// it: bodies written after it name a dictionary that is there, also after a restart.
{
  const directory = mkdtempSync(join(tmpdir(), 'volplane-storage-dictionary-'))
  const path = join(directory, 'mail.sqlite3')
  let repo = open(directory)
  try {
    repo.setAccount({ id: ACCOUNT, email: 'me@example.invalid', name: 'Me' })
    repo.commit(ACCOUNT, Array.from({ length: 150 }, (_, index) => conversation(`d${index}`, [message(`d${index}m`, `d${index}`, NOW - index * DAY)])), [], state)
    repo.close()
    const raw = new Database(path)
    asEarlierBuild(raw)
    raw.pragma('user_version = 19')
    raw.exec("CREATE TRIGGER full BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT,'database or disk is full'); END")
    raw.close()
    repo = open(directory)
    assert.throws(() => repo.compact(60, NOW), /disk is full/)
    const fixed = new Database(path)
    fixed.exec('DROP TRIGGER full')
    fixed.close()
    repo.commit(ACCOUNT, [conversation('later', [message('later1', 'later', NOW)])], [], state)
    repo.close()
    repo = open(directory)
    assert.equal(repo.thread(ACCOUNT, 'later')!.messages[0]!.text, message('later1', 'later', NOW).text)
    while (repo.compact(60, NOW));
    assert.equal(repo.thread(ACCOUNT, 'd0')!.messages[0]!.text, message('d0m', 'd0', NOW).text)
    console.log('PASS: a compaction step that fails keeps the dictionary it was made with; later bodies stay readable.')
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
}

// The rewrite after the compaction is optional: too little free space, or a VACUUM that fails
// (SQLITE_FULL), leaves the cache as it is and the start goes on; the next start tries again.
{
  const directory = mkdtempSync(join(tmpdir(), 'volplane-storage-vacuum-'))
  const path = join(directory, 'mail.sqlite3')
  let repo = open(directory)
  try {
    repo.setAccount({ id: ACCOUNT, email: 'me@example.invalid', name: 'Me' })
    repo.commit(ACCOUNT, Array.from({ length: 40 }, (_, index) => conversation(`v${index}`, [message(`v${index}m`, `v${index}`, NOW - index * DAY)])), [], state)
    repo.close()
    const raw = new Database(path)
    asEarlierBuild(raw)
    raw.pragma('user_version = 19')
    raw.close()
    repo = open(directory)
    while (repo.compact(60, NOW));
    repo.close()
    const due = () => {
      const check = new Database(path, { readonly: true })
      const value = !!check.prepare("SELECT 1 FROM app_settings WHERE key='storage-vacuum'").get()
      check.close()
      return value
    }
    class FullDisk extends MailRepository {
      protected override rewrite(): void {
        throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' })
      }
    }
    class NoSpace extends MailRepository {
      protected override freeSpace(): number {
        return 0
      }
    }
    for (const Kind of [FullDisk, NoSpace]) {
      repo = new Kind(path)
      assert.equal(repo.thread(ACCOUNT, 'v3')!.messages[0]!.text, message('v3m', 'v3', NOW).text)
      assert.deepEqual(ids(repo, 'markerv3m'), ['v3m'])
      repo.close()
      assert.equal(due(), true, `${Kind.name}: still due`)
    }
    repo = open(directory)
    assert.equal(due(), false)
    console.log('PASS: a rewrite that fails or has no room leaves the cache readable and the start going; the next start does it.')
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
}

// Bodies the probe window passed: kept across a reopen, the least recently used past the cap and
// the long unused dropped by the upkeep, and every one gone when an account is removed.
{
  const directory = mkdtempSync(join(tmpdir(), 'volplane-storage-probe-'))
  let repo = open(directory)
  try {
    repo.setAccount({ id: ACCOUNT, email: 'me@example.invalid', name: 'Me' })
    repo.saveProbePass('kept')
    repo.close()
    repo = open(directory)
    assert.equal(repo.probePassed('kept'), true)
    assert.equal(repo.probePassed('never'), false)
    const raw = new Database(join(directory, 'mail.sqlite3'))
    const insert = raw.prepare('INSERT INTO probe_passes(key,used_at) VALUES(?,?)')
    raw.transaction(() => {
      for (let index = 0; index < PROBE_PASSES + 10; index++) insert.run(`p${index}`, NOW - index * 1000)
      insert.run('stale', NOW - (REMOTE_IMAGE_DAYS + 1) * DAY)
    })()
    raw.close()
    repo.upkeep(NOW)
    assert.equal(repo.probePassed('p0'), true, 'The most recently used stay')
    assert.equal(repo.probePassed(`p${PROBE_PASSES + 9}`), false, 'The least recently used past the cap go')
    assert.equal(repo.probePassed('stale'), false, 'Unused for too long')
    repo.removeAccount(ACCOUNT)
    assert.equal(repo.probePassed('p0'), false, 'Removing an account empties them')
    console.log('PASS: probe passes persist, stay bounded and go with a removed account.')
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
}

// Windows' encrypted cache: compressed bodies under the cipher, compacted, vacuumed and reopened
// only with its key, nothing readable in the file.
{
  const directory = mkdtempSync(join(tmpdir(), 'volplane-storage-encrypted-'))
  const path = join(directory, 'mail.sqlite3')
  const key = randomBytes(32)
  let repo = open(directory, key)
  try {
    repo.setAccount({ id: ACCOUNT, email: 'me@example.invalid', name: 'Me' })
    const threads = Array.from({ length: 120 }, (_, index) =>
      conversation(`e${index}`, [message(`e${index}m`, `e${index}`, NOW - (index + 100) * DAY, { text: `cipherplaintextmarker ${index}` })])
    )
    repo.commit(ACCOUNT, threads, [], state)
    repo.close()
    const raw = new Database(path)
    raw.pragma(`cipher = 'chacha20'`)
    raw.pragma(`hexkey = '${key.toString('hex')}'`)
    asEarlierBuild(raw)
    raw.pragma('user_version = 19')
    raw.close()
    repo = open(directory, key)
    while (repo.compact(50, NOW));
    repo.close()
    repo = open(directory, key)
    assert.deepEqual(ids(repo, 'cipherplaintextmarker 7'), ['e7m'])
    assert.equal(repo.thread(ACCOUNT, 'e0')!.messages[0]!.text, 'cipherplaintextmarker 0')
    repo.close()
    for (const file of [path, `${path}-wal`])
      assert.ok(!existsSync(file) || !readFileSync(file).includes('cipherplaintextmarker'), 'Nothing readable in the file')
    assert.throws(() => open(directory))
    repo = open(directory, key)
    console.log('PASS: the encrypted cache compacts, vacuums and reopens only with its key; its compressed bodies stay unreadable.')
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
}

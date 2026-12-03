// Step 3 timings on a private copy of a real cache and on a synthetic 20,000-conversation cache.
// Not part of `npm run test:native`: it reads a cache path from its arguments and writes only
// into the private directory it is given (0700), never into the checkout.
// Usage (after `npx vite build --config tests/native.config.ts`):
//   ELECTRON_RUN_AS_NODE=1 electron out-tests/list-perf-check.cjs <private-dir> <cache-only mail.sqlite3>
//     [<schema-18 synthetic mail.sqlite3>]
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { MailRepository } from '../src/data/repository'
import { PersonalWorkflow } from '../src/main/mail/workflow'
import type { Message, Thread } from '../src/shared/contracts'
import { groupRows, itemOffsets, listWindow } from '../src/renderer/date-groups'

const [directory, source, synthetic18] = process.argv.slice(2)
if (!directory || !source) throw new Error('Usage: list-perf-check <private-dir> <mail.sqlite3> [<schema-18 synthetic mail.sqlite3>]')
mkdirSync(directory, { recursive: true, mode: 0o700 })
chmodSync(directory, 0o700)

const time = <T>(run: () => T) => {
  const started = performance.now()
  const value = run()
  return { value, ms: performance.now() - started }
}
const stats = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!
  return { n: values.length, p50: +at(50).toFixed(3), p95: +at(95).toFixed(3), max: +sorted.at(-1)!.toFixed(3) }
}
const repeat = (count: number, run: () => unknown) => stats(Array.from({ length: count }, () => time(run).ms))

// What one account's lists cost, as the window asks for them (keyset paging): the first page,
// every page after it to the end, the window read again through its last row (a status push) at
// 1,000, 5,000 and every row, counts, Splits, Starred and the badge, with each answer's size.
const key = (row: { date: number; id: string }) => ({ date: row.date, id: row.id })
const size = (value: unknown) => +(JSON.stringify(value).length / 1024).toFixed(1)
function lists(repo: MailRepository, accountId: string) {
  const workflow = new PersonalWorkflow(repo, (id) => repo.account(id)!, () => {})
  const total = repo.inboxCounts(accountId).total
  const pages: number[] = []
  let after: { date: number; id: string } | undefined
  for (;;) {
    const page = time(() => repo.inboxWindow(accountId, after ? { after } : {}))
    pages.push(page.ms)
    if (!page.value.rest || !page.value.rows.length) break
    after = key(page.value.rows.at(-1)!)
  }
  const loaded = repo.inbox(accountId, { limit: 20000 })
  const through = [1000, 5000, loaded.length]
    .filter((count, index, all) => count <= loaded.length && all.indexOf(count) === index)
    .map((count) => {
      const end = key(loaded[count - 1]!)
      return { rows: count, kb: size(repo.inboxWindow(accountId, { through: end }).rows), ...repeat(10, () => repo.inboxWindow(accountId, { through: end })) }
    })
  const items = groupRows(loaded, Date.now())
  const offsets = itemOffsets(items, 52)
  return {
    inboxConversations: total,
    unread: repo.inboxCounts(accountId).unread,
    firstPage: { kb: size(repo.inboxWindow(accountId).rows), ...repeat(50, () => repo.inboxWindow(accountId)) },
    unreadPage: repeat(50, () => repo.inboxWindow(accountId, { unread: true })),
    scrollToEnd: { requests: pages.length, totalMs: +pages.reduce((a, b) => a + b, 0).toFixed(1), ...stats(pages) },
    readAgainThrough: through,
    counts: repeat(50, () => repo.inboxCounts(accountId)),
    splits: { kb: size(workflow.view(accountId).splits), ...repeat(10, () => workflow.view(accountId)) },
    // Of which reading every Inbox row's facts.
    facts: repeat(10, () => repo.inboxFacts(accountId)),
    starred: repeat(20, () => repo.mailboxWindow(accountId, 'STARRED')),
    badge: repeat(50, () => repo.inboxCounts(accountId).unread),
    // The window's own work for every row loaded: date groups, offsets and the visible window.
    renderer: {
      rows: loaded.length,
      group: repeat(10, () => groupRows(loaded, Date.now())),
      offsets: repeat(10, () => itemOffsets(items, 52)),
      window: repeat(200, () => listWindow(offsets, Math.random() * offsets.at(-1)!, 900, 12))
    }
  }
}
// Opens a copy of a cache an earlier build wrote, which migrates it, and times that.
function migrate(source: string, copy: string) {
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(copy + suffix)) unlinkSync(copy + suffix)
  for (const suffix of ['', '-wal'])
    if (existsSync(source + suffix) && statSync(source + suffix).size > 0) copyFileSync(source + suffix, copy + suffix)
  chmodSync(copy, 0o600)
  const raw = new Database(copy, { readonly: true })
  const before = {
    schema: raw.pragma('user_version', { simple: true }),
    threads: (raw.prepare('SELECT count(*) AS n FROM threads').get() as { n: number }).n,
    messages: (raw.prepare('SELECT count(*) AS n FROM messages').get() as { n: number }).n,
    bytes: statSync(copy).size
  }
  raw.close()
  const opened = time(() => new MailRepository(copy))
  const after = new Database(copy, { readonly: true })
  const result = {
    before,
    migrationMs: +opened.ms.toFixed(1),
    schemaAfter: after.pragma('user_version', { simple: true }),
    rowsFilled: (after.prepare('SELECT count(*) AS n FROM threads WHERE row IS NOT NULL').get() as { n: number }).n,
    bodiesToPrefetch: (after.prepare('SELECT count(*) AS n FROM sync_pending WHERE body=1').get() as { n: number }).n
  }
  after.close()
  return { repo: opened.value, result }
}

const report: Record<string, unknown> = { startedAt: new Date().toISOString() }

// The real cache, copied first: the original is never opened by Volplane's code.
{
  const { repo, result } = migrate(source, join(directory, 'real-mail.sqlite3'))
  report.real = { ...result, accounts: repo.accounts().map((account) => lists(repo, account.id)) }
  repo.close()
}

// A synthetic cache an earlier build (schema 18) wrote, of 25,000 conversations, when given.
if (synthetic18) {
  const { repo, result } = migrate(synthetic18, join(directory, 'synthetic18-migrated.sqlite3'))
  report.synthetic18 = { ...result, lists: lists(repo, repo.accounts()[0]!.id) }
  repo.close()
}

// 20,000 Inbox conversations (and 5,000 archived), most only listed, some opened whole with an
// HTML body, one to four messages each, written as the background download writes them.
{
  const path = join(directory, 'synthetic-mail.sqlite3')
  // Made fresh each run.
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(path + suffix)) unlinkSync(path + suffix)
  const repo = new MailRepository(path)
  const account = { id: 'synthetic', email: 'owner@example.invalid', name: 'Owner', provider: 'gmail' as const }
  repo.setAccount(account)
  const now = Date.now()
  const html = `<div>${'<p>Paragraph of a newsletter with <a href="https://example.invalid">a link</a>.</p>'.repeat(60)}</div>`
  const conversation = (index: number): Thread => {
    const id = `c${String(index).padStart(6, '0')}`
    const whole = index % 10 === 0
    const inbox = index < 20000
    const messages: Message[] = Array.from({ length: 1 + (index % 4) }, (_, at) => ({
      id: `${id}-${at}`,
      threadId: id,
      from: `Sender ${index % 300} <sender${index % 300}@example${index % 40}.invalid>`,
      to: account.email,
      subject: `Subject ${index}`,
      date: now - index * 600000 - (3 - at) * 1000,
      labels: [...(inbox ? ['INBOX'] : []), ...(index % 7 === 0 ? ['UNREAD'] : []), ...(index % 50 === 0 ? ['STARRED'] : []), index % 3 ? 'CATEGORY_UPDATES' : 'CATEGORY_PERSONAL'],
      text: whole ? `Body ${index}` : '',
      html: whole ? html : '',
      preview: `Snippet of conversation ${index}`,
      attachments: [],
      ...(whole ? {} : { partial: { attachments: index % 11 === 0 } })
    }))
    return { id, messages }
  }
  const writes: number[] = []
  for (let start = 0; start < 25000; start += 25) {
    const batch = Array.from({ length: 25 }, (_, at) => conversation(start + at))
    writes.push(time(() => repo.commit(account.id, batch, [], { cursor: '1', lastSync: 1 }, false, false, undefined, [], [], { quiet: true })).ms)
  }
  // Two custom Splits on top of the built-in ones.
  const state = repo.workflow(account.id)
  repo.editWorkflow(account.id, state.revision, (value) => {
    value.splits.push(
      { ...value.splits.find((split) => split.kind === 'other')!, id: 'senders', kind: 'custom', name: 'Senders', from: 'sender7@example7.invalid', labels: [], subject: '', attachment: false, active: true },
      { ...value.splits.find((split) => split.kind === 'other')!, id: 'updates', kind: 'custom', name: 'Updates', from: '', labels: ['CATEGORY_UPDATES'], subject: '', attachment: false, active: true }
    )
  })
  report.synthetic = {
    conversations: 25000,
    inboxConversations: 20000,
    batchWrite25: { ...stats(writes), totalSeconds: +(writes.reduce((a, b) => a + b, 0) / 1000).toFixed(1) },
    bytes: statSync(path).size,
    lists: lists(repo, account.id)
  }
  repo.close()
}

writeFileSync(join(directory, 'list-perf.json'), JSON.stringify(report, null, 2), { mode: 0o600 })
console.log(JSON.stringify(report, null, 2))

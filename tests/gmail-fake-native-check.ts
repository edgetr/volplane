// Step 3 of 1.0.0 end to end against a local fake of Gmail's REST and batch endpoints
// (tests/fake-gmail.ts): the real Gmail adapter, its quota lane and batch requests, sync, the
// background download, prefetching and a full resync, over Electron's own SQLite. Supplemental:
// synthetic mail and no network; live Gmail needs the owner's sign-in.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MailRepository } from '../src/data/repository'
import { Gmail, observeGmailRequests } from '../src/main/mail/gmail'
import { SyncCoordinator, FIRST_READ } from '../src/main/mail/sync'
import { Backfill, PREFETCH_TOP, PREFETCH_UNREAD, Prefetch } from '../src/main/mail/backfill'
import { BATCH_SIZE, COST, QUOTA, type Priority } from '../src/main/mail/quota'
import { FakeGmail, type FakeMessage } from './fake-gmail'

// Gmail's pacing is the unit tests' (tests/quota.test.ts, on a fake clock); here the buckets are
// made large so the check runs in seconds, and every request's units are still counted.
Object.assign(QUOTA, { perMinute: 10_000_000, burst: 1_000_000, background: { perMinute: 10_000_000, burst: 1_000_000 } })

const account = { id: 'fake_gmail', email: 'owner@example.invalid', name: 'Owner', provider: 'gmail' as const }
const DAY = 86400000
const now = Date.now()
const fake = new FakeGmail(account.email)
globalThis.fetch = fake.fetch as typeof fetch
const units: { method: string; cost: number; priority?: Priority }[] = []
observeGmailRequests((event) => {
  if (event.event === 'start') units.push({ method: event.method, cost: event.cost ?? 0, ...(event.priority ? { priority: event.priority } : {}) })
})

// 120 Inbox conversations (every third unread, one in four of two messages), 60 archived in the
// last year, 30 archived before it, and ten in Spam or Trash.
let sequence = 0
const conversation = (id: string, date: number, labels: string[], messages = 1) => {
  for (let at = 0; at < messages; at++) {
    const message: FakeMessage = {
      id: `${id}m${at}`,
      threadId: id,
      from: `Sender ${sequence % 9} <sender${sequence % 9}@example.invalid>`,
      to: account.email,
      subject: `Subject ${id}`,
      date: date - (messages - 1 - at) * 60000,
      labels,
      text: `The text of ${id} message ${at}`,
      ...(sequence % 5 === 0 ? { unsubscribe: `<https://list.example.invalid/u/${id}>` } : {}),
      ...(sequence % 7 === 0 ? { files: true } : {})
    }
    sequence++
    fake.add(message)
  }
}
const inbox = Array.from({ length: 120 }, (_, index) => `in${String(index).padStart(3, '0')}`)
for (const [index, id] of inbox.entries())
  conversation(id, now - index * 3600000, index % 3 ? ['INBOX', 'CATEGORY_PERSONAL'] : ['INBOX', 'UNREAD', 'CATEGORY_PERSONAL'], index % 4 ? 1 : 2)
const archived = Array.from({ length: 60 }, (_, index) => `ar${String(index).padStart(3, '0')}`)
for (const [index, id] of archived.entries()) conversation(id, now - 10 * DAY - index * DAY * 5, ['CATEGORY_UPDATES'])
const old = Array.from({ length: 30 }, (_, index) => `old${index}`)
for (const [index, id] of old.entries()) conversation(id, now - 400 * DAY - index * DAY, ['CATEGORY_UPDATES'])
for (let index = 0; index < 10; index++) conversation(`junk${index}`, now - index * DAY, [index % 2 ? 'SPAM' : 'TRASH'])

const directory = mkdtempSync(join(tmpdir(), 'volplane-fake-gmail-'))
const repo = new MailRepository(join(directory, 'mail.sqlite3'))
const lifetime = new AbortController()
const gmail = (signal: AbortSignal, priority: Priority | (() => Priority) = 'user') =>
  new Gmail(async () => 'token', AbortSignal.any([signal, lifetime.signal]), account.id, priority)
const tasks = new Set<Promise<void>>()
const run = (task: (signal: AbortSignal) => Promise<void>) => {
  const value = task(lifetime.signal)
  tasks.add(value)
  return value.finally(() => tasks.delete(value))
}
const idle = async () => {
  while (tasks.size) await Promise.allSettled([...tasks])
}
const sync = () => new SyncCoordinator(repo, gmail(lifetime.signal, 'sync'), account, lifetime.signal).refresh()
const reads = (from: number, format: string) =>
  fake.requests.slice(from).filter((request) => request.path.startsWith('threads/') && request.query.get('format') === format)
const batches = (from: number) => fake.requests.slice(from).filter((request) => request.path === 'batch')

async function main() {
  repo.setAccount(account)
  // The first sync: a checkpoint, then the list details of the newest Inbox conversations.
  let mark = fake.requests.length
  await sync()
  assert.equal(repo.state(account.id).cursor, '5000')
  assert.equal(reads(mark, 'metadata').length, FIRST_READ)
  assert.equal(reads(mark, 'full').length, 0)
  assert.deepEqual(repo.inbox(account.id).map((row) => row.id), inbox.slice(0, FIRST_READ))
  assert.ok(repo.thread(account.id, inbox[0]!)!.messages.every((message) => message.partial), 'List details only')
  const headers = reads(mark, 'metadata')[0]!.query.getAll('metadataHeaders')
  for (const name of ['From', 'To', 'Cc', 'Reply-To', 'Subject', 'Date', 'List-Unsubscribe', 'List-Unsubscribe-Post', 'Message-ID', 'In-Reply-To', 'References'])
    assert.ok(headers.includes(name), name)
  const listed = repo.thread(account.id, 'in000')!.messages[0]!
  assert.equal(listed.preview, 'The text of in000 message 0')
  assert.deepEqual(listed.unsubscribe, { list: '<https://list.example.invalid/u/in000>', post: 'List-Unsubscribe=One-Click' })
  assert.equal(listed.partial?.attachments, true, 'A multipart/mixed message probably carries files')
  assert.equal(repo.row(account.id, 'in000')!.attachment, true)

  // The background download: the rest of the Inbox, then the last year, in batch requests of at
  // most 25 list-detail reads, at the background download's priority; a rate-limited read in a
  // batch is asked again in a later one.
  fake.limitOnce.add('in070')
  mark = fake.requests.length
  units.length = 0
  const changes: number[] = []
  const backfill = new Backfill(repo, account.id, (signal, priority) => gmail(signal, priority), () => changes.push(Date.now()), run)
  backfill.start()
  await idle()
  assert.ok(repo.backfill(account.id).every((state) => state.done))
  assert.deepEqual(repo.inbox(account.id, { limit: 1000 }).map((row) => row.id), inbox)
  for (const id of archived) assert.ok(repo.hasThread(account.id, id), id)
  for (const id of [...old, 'junk0', 'junk1']) assert.ok(!repo.hasThread(account.id, id), id)
  const sent = batches(mark)
  assert.ok(sent.every((request) => request.parts!.length <= BATCH_SIZE))
  const batched = sent.flatMap((request) => request.parts!)
  assert.equal(batched.filter((path) => path === 'threads/in070').length, 2, 'The rate-limited read was asked again')
  assert.equal(new Set(batched).size, inbox.length - FIRST_READ + archived.length, 'Each missing conversation read once')
  assert.equal(reads(mark, 'metadata').length + reads(mark, 'full').length, 0, 'Nothing read one at a time')
  assert.ok(units.every((unit) => unit.priority === 'backfill'))
  // Each batch call is billed as a list-details read; a listing as a listing.
  const billed = units.filter((unit) => unit.method === 'batch').reduce((sum, unit) => sum + unit.cost, 0)
  assert.equal(billed, batched.length * COST['threads.get'])
  assert.ok(changes.length >= sent.length - 1, 'The list fills in batch by batch')

  // Prefetching: the newest unread Inbox conversations whole, then the top of the Inbox, at its own
  // priority.
  mark = fake.requests.length
  units.length = 0
  const prefetch = new Prefetch(repo, account.id, (signal, priority) => gmail(signal, priority), () => {}, run)
  prefetch.fill()
  await idle()
  const unread = inbox.filter((_, index) => index % 3 === 0)
  const read = inbox.filter((_, index) => index % 3 !== 0)
  assert.equal(reads(mark, 'full').length, Math.min(PREFETCH_UNREAD, unread.length) + Math.min(PREFETCH_TOP, read.length))
  for (const id of unread) {
    const thread = repo.thread(account.id, id)!
    assert.ok(thread.messages.every((message) => !message.partial && message.html.includes(id)), id)
  }
  // The newest read ones are the top of the Inbox, downloaded too; older read ones wait for opening.
  assert.ok(!repo.thread(account.id, 'in001')!.messages[0]!.partial, 'The top of the Inbox is downloaded')
  assert.ok(repo.thread(account.id, read.at(-1)!)!.messages[0]!.partial, 'Older read ones wait for opening')
  assert.ok(units.every((unit) => unit.priority === 'prefetch' && unit.cost === COST['threads.get.full']))

  // History: new mail is read whole, an archive and a star as list details (keeping the body
  // downloaded), a deleted conversation goes.
  fake.add({ id: 'newm0', threadId: 'new', from: 'Ada <ada@example.invalid>', to: account.email, subject: 'New', date: now + 1000, labels: ['INBOX', 'UNREAD'], text: 'Fresh mail' }, true)
  fake.relabel('in000m1', ['STARRED'], [])
  fake.relabel('in003m0', [], ['INBOX'])
  fake.remove('in119m0')
  mark = fake.requests.length
  await sync()
  assert.deepEqual(reads(mark, 'full').map((request) => request.path), ['threads/new'])
  assert.equal(repo.thread(account.id, 'new')!.messages[0]!.text, 'Fresh mail')
  const starred = repo.thread(account.id, 'in000')!
  assert.ok(starred.messages[1]!.labels.includes('STARRED'))
  assert.ok(starred.messages[0]!.html.includes('in000'), 'The downloaded body stays')
  assert.equal(repo.inbox(account.id, { limit: 1000 }).some((row) => row.id === 'in003'), false)
  assert.equal(repo.hasThread(account.id, 'in119'), false)
  assert.equal(repo.state(account.id).cursor, String(fake.historyId))

  // History expired: a full resync lists the whole Inbox (cheaply), which decides the Inbox at
  // once, a conversation archived in Gmail behind history's back included, and reads only the
  // newest again; the rest wait for the read-back of labels, never whole.
  fake.relabel('in010m0', [], ['INBOX'], false)
  fake.oldestHistory = fake.historyId + 1
  fake.historyId += 10
  mark = fake.requests.length
  units.length = 0
  await sync()
  const listings = fake.requests.slice(mark).filter((request) => request.path === 'threads')
  assert.ok(listings.every((request) => request.query.get('maxResults') === '500' && request.query.get('labelIds') === 'INBOX'))
  assert.equal(reads(mark, 'full').length, 0)
  assert.ok(reads(mark, 'metadata').length <= FIRST_READ + 40, 'The newest again, and one read-back pass')
  assert.equal(repo.inbox(account.id, { limit: 1000 }).some((row) => row.id === 'in010'), false)
  assert.equal(repo.inbox(account.id, { limit: 1000 }).length, inbox.length - 3 + 1)
  assert.ok(repo.thread(account.id, 'in000')!.messages[0]!.html.includes('in000'), 'Bodies stay through a resync')
  assert.ok(units.every((unit) => unit.cost <= COST['threads.get']), 'No whole read')
  // The background download starts over, as a new generation of each scope.
  assert.ok(
    repo.backfill(account.id).every((state) => state.generation === 2 && !state.done && state.pageToken === null && !state.listed),
    'The background download starts over'
  )
}

main()
  .then(() =>
    console.log(
      `PASS: Gmail adapter, batch requests, background download, prefetching, history and resync against a local fake of Gmail (${fake.requests.length} requests, ${batches(0).length} of them batches).`
    )
  )
  .catch((error) => {
    console.error('FAIL: Gmail adapter against a local fake of Gmail')
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => {
    lifetime.abort()
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  })

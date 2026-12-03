// Clean start end to end against a local fake of Gmail (tests/fake-gmail.ts): the count lists the
// Inbox with Gmail's search, paged; the run archives every conversation it listed, cached or not,
// with messages.batchModify (at most 1,000 messages a call) through the real Gmail adapter, its
// quota lane and Electron's own SQLite; Cancel stops it between batches; a quit mid-batch resumes
// on the next start; a refused batch stops it until Resume; sync takes the run's own changes as
// already shown; Undo gives back exactly what the run archived, leaving what changed since.
// Supplemental: synthetic mail and no network. Live Gmail is never cleaned in checks.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MailRepository } from '../src/data/repository'
import { Gmail, observeGmailRequests } from '../src/main/mail/gmail'
import { SyncCoordinator } from '../src/main/mail/sync'
import { MailOperations, SWEEP_LIMIT } from '../src/main/mail/operations'
import { CleanStarts } from '../src/main/mail/clean'
import { QUOTA, type Priority } from '../src/main/mail/quota'
import { FakeGmail, type FakeMessage } from './fake-gmail'

Object.assign(QUOTA, { perMinute: 10_000_000, burst: 1_000_000, background: { perMinute: 10_000_000, burst: 1_000_000 } })

const account = { id: 'clean_start', email: 'owner@example.invalid', name: 'Owner', provider: 'gmail' as const }
const DAY = 86400000
const now = Date.now()
const cutoff = now - 30 * DAY
const fake = new FakeGmail(account.email)
globalThis.fetch = fake.fetch as typeof fetch
const priorities: { method: string; priority?: Priority }[] = []
observeGmailRequests((event) => {
  if (event.event === 'start') priorities.push({ method: event.method, ...(event.priority ? { priority: event.priority } : {}) })
})

const add = (id: string, at: number, labels: string[], messages = 1) => {
  for (let index = 0; index < messages; index++) {
    const message: FakeMessage = {
      id: `${id}m${index}`,
      threadId: id,
      from: `Sender <s${id}@example.invalid>`,
      to: account.email,
      subject: id,
      date: at + index * 60000,
      labels: [...labels],
      text: `Text of ${id}`
    }
    fake.add(message)
  }
}
// 2,400 Inbox conversations older than the cut-off (every fourth of two messages: 3,000 messages),
// 30 newer ones, 10 whose old Inbox mail has a newer reply in the Inbox, 20 archived old ones.
const old = Array.from({ length: 2400 }, (_, index) => `old${String(index).padStart(4, '0')}`)
for (const [index, id] of old.entries()) add(id, cutoff - DAY - index * 3600000, ['INBOX', 'CATEGORY_PERSONAL'], index % 4 ? 1 : 2)
const recent = Array.from({ length: 30 }, (_, index) => `new${index}`)
for (const [index, id] of recent.entries()) add(id, now - index * 3600000, ['INBOX', 'UNREAD'])
const mixed = Array.from({ length: 10 }, (_, index) => `mix${index}`)
for (const [index, id] of mixed.entries()) {
  add(id, cutoff - 5 * DAY - index * DAY, ['INBOX'])
  fake.add({ id: `${id}r`, threadId: id, from: 'Ada <ada@example.invalid>', to: account.email, subject: id, date: now - index * DAY, labels: ['INBOX'], text: 'Reply' })
}
for (let index = 0; index < 20; index++) add(`arch${index}`, cutoff - index * DAY, ['CATEGORY_UPDATES'])

const directory = mkdtempSync(join(tmpdir(), 'volplane-clean-start-'))
const repo = new MailRepository(join(directory, 'mail.sqlite3'))
// `lane`: another quota lane than the account's (a lane is made with the buckets QUOTA holds then).
const gmail = (signal: AbortSignal, priority: Priority = 'user', lane = account.id) => new Gmail(async () => 'token', signal, lane, priority)
const inGmail = (id: string) => [...fake.messages.values()].filter((message) => message.threadId === id).some((message) => message.labels.includes('INBOX'))
const sync = (life: AbortSignal) => new SyncCoordinator(repo, gmail(life, 'sync'), account, life).refresh()

// One app life: its own cancellation, as a restart has.
// `lock`, when given, is waited for before each step runs, as a step waits for the action lock
// behind the user's actions.
function life(lock?: () => Promise<void>, lane?: string) {
  const controller = new AbortController()
  const restored: number[] = []
  const owner = new CleanStarts(
    repo,
    account.id,
    async (task) => {
      await lock?.()
      return task(new MailOperations(repo, gmail(controller.signal, 'bulk', lane), account.id))
    },
    async () => {},
    () => {},
    () => restored.push(Date.now())
  )
  return { controller, owner, restored }
}
const until = async (check: () => boolean) => {
  for (let waited = 0; !check(); waited += 5) {
    if (waited > 20000) throw new Error('Timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function main() {
  repo.setAccount(account)
  const first = life()
  await sync(first.controller.signal)
  // A few old conversations are downloaded; the rest are not.
  const cached = old.slice(100, 150)
  for (const id of cached)
    repo.commit(account.id, [await gmail(first.controller.signal).thread(id, 'metadata')], [], repo.state(account.id))
  assert.ok(cached.every((id) => repo.inbox(account.id, { limit: 5000 }).some((row) => row.id === id)))
  assert.ok(!repo.hasThread(account.id, old[2000]!), 'Most old conversations were never downloaded')

  // The count: Gmail's search for the Inbox before the day, 500 a page, less conversations with
  // Inbox mail since.
  let mark = fake.requests.length
  const preview = await first.owner.preview(cutoff, gmail(first.controller.signal))
  assert.equal(preview.conversations, old.length)
  assert.equal(preview.messages, 3000)
  const listings = fake.requests.slice(mark).filter((request) => request.path === 'messages')
  assert.equal(listings.filter((request) => request.query.get('q') === `in:inbox before:${Math.floor(cutoff / 1000)}`).length, 7, 'Paged 500 at a time')
  assert.ok(listings.every((request) => request.query.get('maxResults') === '500'))

  // Start, then Cancel while the first batch is on its way: that batch finishes, nothing more.
  let release!: () => void
  fake.hold = new Promise((resolve) => (release = resolve))
  const run = first.owner.start(preview.token)
  assert.equal(run.state, 'running')
  assert.throws(() => first.owner.start(preview.token), /Count again/)
  await until(() => fake.batchCalls.length === 1)
  first.owner.control(run.id, 'cancel')
  fake.hold = null
  release()
  await first.owner.settled()
  let current = repo.cleanRun(account.id, run.id)!
  assert.equal(current.state, 'cancelled')
  assert.equal(fake.batchCalls.length, 1)
  assert.ok(fake.batchCalls[0]! <= SWEEP_LIMIT && fake.batchCalls[0]! > 900, `One batch of ${fake.batchCalls[0]}`)
  const firstBatch = current.archived
  assert.ok(firstBatch > 700 && firstBatch < 1000, `${firstBatch} conversations archived`)
  assert.equal(old.filter((id) => !inGmail(id)).length, firstBatch, 'Exactly the first batch is archived')
  assert.ok(priorities.filter((value) => value.method === 'messages.batchModify').every((value) => value.priority === 'bulk'))

  // Resume, and quit while the next batch is on its way.
  fake.hold = new Promise(() => {})
  first.owner.control(run.id, 'resume')
  await until(() => fake.batchCalls.length === 2)
  first.controller.abort()
  await first.owner.settled()
  fake.hold = null
  current = repo.cleanRun(account.id, run.id)!
  assert.equal(current.state, 'running', 'A quit leaves the run to go on')
  assert.equal(old.filter((id) => !inGmail(id)).length, firstBatch, 'The interrupted call changed nothing')

  // The next start: the interrupted batch is settled from history (nothing made, so its messages
  // are taken again) and the run goes on to the end.
  const second = life()
  second.owner.resume()
  await second.owner.settled()
  current = repo.cleanRun(account.id, run.id)!
  assert.equal(current.state, 'done', current.error ?? '')
  assert.equal(current.archived, old.length)
  assert.equal(current.failed, 0)
  assert.ok(old.every((id) => !inGmail(id)), 'Every old conversation is archived in Gmail')
  assert.ok([...recent, ...mixed].every(inGmail), 'Newer conversations stay in the Inbox')
  assert.ok(fake.batchCalls.every((size) => size <= SWEEP_LIMIT))
  assert.ok(cached.every((id) => !repo.inbox(account.id, { limit: 5000 }).some((row) => row.id === id)), 'The cache shows the archive')

  // Sync takes the run's own changes as already shown: no resync, no conversation read again.
  mark = fake.requests.length
  await sync(second.controller.signal)
  const after = fake.requests.slice(mark)
  assert.equal(after.filter((request) => request.path === 'threads').length, 0, 'No full resync')
  assert.equal(after.filter((request) => request.path.startsWith('threads/') || request.path === 'batch').length, 0, 'Nothing read again')
  assert.equal(repo.state(account.id).cursor, String(fake.historyId))

  // Changes since: one archived conversation the user put back in the Inbox, one moved to Trash.
  fake.relabel(`${old[5]}m0`, ['INBOX'], [])
  fake.relabel(`${old[6]}m0`, ['TRASH'], [])
  const calls = fake.batchCalls.length
  // Undo meets expired access before its first call reaches Gmail: it waits, and the next sync
  // goes on with the same batch.
  fake.profileExpired = true
  second.owner.control(run.id, 'undo')
  await second.owner.settled()
  current = repo.cleanRun(account.id, run.id)!
  assert.equal(current.undo, 'waiting')
  assert.match(current.error ?? '', /expired/i)
  assert.equal(fake.batchCalls.length, calls, 'Nothing reached Gmail')
  fake.profileExpired = false
  second.owner.resume()
  await second.owner.settled()
  current = repo.cleanRun(account.id, run.id)!
  assert.equal(current.undo, 'done', current.error ?? '')
  assert.equal(current.kept, 2, 'Two conversations changed since stay as they are')
  assert.equal(current.undone, old.length - 2)
  assert.ok(old.filter((id) => id !== old[6]).every(inGmail), 'Everything else is back in the Inbox')
  assert.ok(!inGmail(old[6]!), 'The one moved to Trash stays there')
  assert.ok(fake.messages.get(`${old[6]}m0`)!.labels.includes('TRASH'))
  assert.ok(fake.batchCalls.slice(calls).every((size) => size <= SWEEP_LIMIT))
  assert.equal(fake.batchCalls.length - calls, 3, 'One call a batch')
  assert.equal(second.restored.length, 1, 'Never-downloaded conversations are listed again')
  assert.ok(cached.every((id) => repo.inbox(account.id, { limit: 5000 }).some((row) => row.id === id)), 'The cache shows the Undo')

  // Undo again retries only what needs review; it changes nothing more.
  second.owner.control(run.id, 'undo')
  await second.owner.settled()
  const again = repo.cleanRun(account.id, run.id)!
  assert.equal(again.undone, current.undone)
  assert.equal(again.kept, 2)
  assert.equal(fake.batchCalls.length - calls, 3, 'No call for conversations it left')

  // A batch Gmail refuses stops the run; Resume goes on.
  const small = Array.from({ length: 30 }, (_, index) => `late${index}`)
  for (const [index, id] of small.entries()) add(id, cutoff - 400 * DAY - index * DAY, ['INBOX'])
  const third = life()
  const count = await third.owner.preview(cutoff - 300 * DAY, gmail(third.controller.signal))
  assert.equal(count.conversations, small.length)
  fake.batchFault = 'refuse'
  const refused = third.owner.start(count.token)
  await third.owner.settled()
  current = repo.cleanRun(account.id, refused.id)!
  assert.equal(current.state, 'stopped')
  assert.match(current.error ?? '', /rejected/)
  assert.equal(current.failed, small.length)
  assert.ok(small.every(inGmail))
  fake.batchFault = null
  // Resume goes on with what no batch took; the refused ones need a new Clean start.
  third.owner.control(refused.id, 'resume')
  await third.owner.settled()
  assert.equal(repo.cleanRun(account.id, refused.id)!.state, 'done')
  const retry = await third.owner.preview(cutoff - 300 * DAY, gmail(third.controller.signal))
  third.owner.start(retry.token)
  await third.owner.settled()
  assert.ok(small.every((id) => !inGmail(id)))
  assert.equal(repo.cleanRun(account.id)!.archived, small.length)

  // Review round 1, 1: a crash after Gmail confirmed a batch, before its labels and counts were
  // recorded. The next start records the batch from its journal, never sends it again, and keeps
  // it for Undo.
  const crash = Array.from({ length: 1500 }, (_, index) => `crash${String(index).padStart(4, '0')}`)
  for (const [index, id] of crash.entries()) add(id, cutoff - 500 * DAY - index * 3600000, ['INBOX'])
  const fourth = life()
  const crashCount = await fourth.owner.preview(cutoff - 450 * DAY, gmail(fourth.controller.signal))
  assert.equal(crashCount.conversations, crash.length)
  const settled = repo.cleanSettled.bind(repo)
  let crashes = 1
  repo.cleanSettled = (...args) => {
    if (crashes-- > 0) throw new Error('Synthetic crash after Gmail confirmed the batch')
    return settled(...args)
  }
  mark = fake.batchCalls.length
  const crashed = fourth.owner.start(crashCount.token)
  await fourth.owner.settled()
  repo.cleanSettled = settled
  assert.equal(fake.batchCalls.length - mark, 1)
  assert.ok(crash.slice(0, 1000).every((id) => !inGmail(id)), 'Gmail archived the first batch')
  const fifth = life()
  fifth.owner.resume()
  await fifth.owner.settled()
  current = repo.cleanRun(account.id, crashed.id)!
  assert.equal(current.state, 'done', current.error ?? '')
  assert.equal(current.archived, crash.length, 'The confirmed batch counts as archived')
  assert.equal(fake.batchCalls.length - mark, 2, 'The confirmed batch is never sent again')
  fifth.owner.control(crashed.id, 'undo')
  await fifth.owner.settled()
  current = repo.cleanRun(account.id, crashed.id)!
  assert.equal(current.undone, crash.length, 'Undo reaches the recovered batch')
  assert.ok(crash.every(inGmail))

  // Review round 1, 2: Cancel while a batch waits for the action lock, or while it reads the
  // boundary inside it, stops that batch before anything reaches Gmail.
  const waiting = Array.from({ length: 20 }, (_, index) => `wait${index}`)
  for (const [index, id] of waiting.entries()) add(id, cutoff - 700 * DAY - index * DAY, ['INBOX'])
  let open!: () => void
  let gate = new Promise<void>((resolve) => (open = resolve))
  const sixth = life(() => gate)
  const waitCount = await sixth.owner.preview(cutoff - 650 * DAY, gmail(sixth.controller.signal))
  assert.equal(waitCount.conversations, waiting.length)
  mark = fake.batchCalls.length
  const held = sixth.owner.start(waitCount.token)
  sixth.owner.control(held.id, 'cancel')
  open()
  await sixth.owner.settled()
  assert.equal(fake.batchCalls.length, mark, 'A batch behind the lock never ran after Cancel')
  assert.equal(repo.cleanRun(account.id, held.id)!.state, 'cancelled')
  assert.ok(waiting.every(inGmail))
  gate = Promise.resolve()
  fake.profileHold = new Promise((resolve) => (release = resolve))
  const profiles = fake.requests.filter((request) => request.path === 'profile').length
  sixth.owner.control(held.id, 'resume')
  await until(() => fake.requests.filter((request) => request.path === 'profile').length > profiles)
  sixth.owner.control(held.id, 'cancel')
  fake.profileHold = null
  release()
  await sixth.owner.settled()
  assert.equal(fake.batchCalls.length, mark, 'Cancel inside the lock stops the batch before Gmail')
  assert.equal(repo.cleanRun(account.id, held.id)!.state, 'cancelled')
  assert.ok(waiting.every(inGmail))

  // Review round 1, 3: an Undo Gmail fails (503) says how many stay archived and why, and Undo
  // again gives them back.
  sixth.owner.control(held.id, 'resume')
  await sixth.owner.settled()
  assert.ok(waiting.every((id) => !inGmail(id)))
  fake.batchFault = 'unavailable'
  sixth.owner.control(held.id, 'undo')
  await sixth.owner.settled()
  current = repo.cleanRun(account.id, held.id)!
  fake.batchFault = null
  assert.equal(current.undone, 0)
  assert.equal(current.left, waiting.length, 'All of them are still archived')
  assert.equal(current.kept, 0, 'Nothing changed since: none is kept as it is')
  assert.equal(current.undo, 'done')
  assert.ok(current.error, 'Why Gmail didn’t give them back')
  assert.ok(waiting.every((id) => !inGmail(id)))
  sixth.owner.control(held.id, 'undo')
  await sixth.owner.settled()
  current = repo.cleanRun(account.id, held.id)!
  assert.equal(current.undone, waiting.length)
  assert.equal(current.left, 0)
  assert.equal(current.error, null)
  assert.ok(waiting.every(inGmail))

  // Review round 2, 2: Cancel while the batch waits in the real quota lane for its units, after the
  // boundary was read: no request is sent and the batch goes back unsent. A lane made with a small
  // background bucket (50 units, 30 a minute): the boundary takes one, so batchModify's 50 wait.
  const quota = Array.from({ length: 10 }, (_, index) => `quota${index}`)
  for (const [index, id] of quota.entries()) add(id, cutoff - 900 * DAY - index * DAY, ['INBOX'])
  const buckets = structuredClone(QUOTA.background)
  Object.assign(QUOTA.background, { perMinute: 30, burst: 50 })
  const seventh = life(undefined, 'clean_start_slow_lane')
  const quotaCount = await seventh.owner.preview(cutoff - 850 * DAY, gmail(seventh.controller.signal))
  assert.equal(quotaCount.conversations, quota.length)
  mark = fake.batchCalls.length
  const profilesBefore = fake.requests.filter((request) => request.path === 'profile').length
  const slow = seventh.owner.start(quotaCount.token)
  await until(() => fake.requests.filter((request) => request.path === 'profile').length > profilesBefore)
  await new Promise((resolve) => setTimeout(resolve, 200))
  seventh.owner.control(slow.id, 'cancel')
  await seventh.owner.settled()
  Object.assign(QUOTA.background, buckets)
  assert.equal(fake.batchCalls.length, mark, 'Nothing is sent once Cancel came during the quota wait')
  current = repo.cleanRun(account.id, slow.id)!
  assert.equal(current.state, 'cancelled')
  assert.equal(current.archived, 0)
  assert.ok(quota.every(inGmail))
  assert.equal(repo.cleanBatches(account.id, slow.id).length, 0, 'The unsent batch went back')
  // Resume takes it again and archives it.
  seventh.owner.control(slow.id, 'resume')
  await seventh.owner.settled()
  assert.equal(repo.cleanRun(account.id, slow.id)!.archived, quota.length)
  assert.ok(quota.every((id) => !inGmail(id)))

  // Undo while a batch reads its boundary: the batch stops before Gmail, and the Undo is carried
  // out by the loop already running rather than left "running" until the next sync starts it.
  const turned = Array.from({ length: 10 }, (_, index) => `turn${index}`)
  for (const [index, id] of turned.entries()) add(id, cutoff - 1100 * DAY - index * DAY, ['INBOX'])
  const eighth = life()
  const turnCount = await eighth.owner.preview(cutoff - 1050 * DAY, gmail(eighth.controller.signal))
  assert.equal(turnCount.conversations, turned.length)
  mark = fake.batchCalls.length
  fake.profileHold = new Promise((resolve) => (release = resolve))
  const boundaries = fake.requests.filter((request) => request.path === 'profile').length
  const turn = eighth.owner.start(turnCount.token)
  await until(() => fake.requests.filter((request) => request.path === 'profile').length > boundaries)
  eighth.owner.control(turn.id, 'undo')
  fake.profileHold = null
  release()
  await eighth.owner.settled()
  current = repo.cleanRun(account.id, turn.id)!
  assert.equal(fake.batchCalls.length, mark, 'The batch Undo stopped never reached Gmail')
  assert.equal(current.state, 'cancelled')
  assert.equal(current.undo, 'done', 'Undo is carried out, not left running')
  assert.ok(turned.every(inGmail))

  // Undo after Gmail's change history has expired (it keeps about a week): it can no longer tell
  // what changed since, so it ends and says what stays archived, rather than waiting for a sync
  // that would meet the same 404 every time.
  const stale = Array.from({ length: 10 }, (_, index) => `stale${index}`)
  for (const [index, id] of stale.entries()) add(id, cutoff - 1300 * DAY - index * DAY, ['INBOX'])
  const ninth = life()
  const staleCount = await ninth.owner.preview(cutoff - 1250 * DAY, gmail(ninth.controller.signal))
  assert.equal(staleCount.conversations, stale.length)
  const aged = ninth.owner.start(staleCount.token)
  await ninth.owner.settled()
  assert.equal(repo.cleanRun(account.id, aged.id)!.archived, stale.length)
  const oldest = fake.oldestHistory
  fake.oldestHistory = fake.historyId + 1
  mark = fake.batchCalls.length
  ninth.owner.control(aged.id, 'undo')
  await ninth.owner.settled()
  current = repo.cleanRun(account.id, aged.id)!
  assert.equal(current.undo, 'done', 'Undo ends instead of waiting for ever')
  assert.equal(current.left, stale.length)
  assert.equal(current.undone, 0)
  assert.match(current.error ?? '', /change history/)
  assert.equal(fake.batchCalls.length, mark, 'Nothing is given back unchecked')
  assert.ok(stale.every((id) => !inGmail(id)))
  fake.oldestHistory = oldest
}

main()
  .then(() =>
    console.log(
      `PASS: Clean start over 2,400 conversations (3,000 messages) against a local fake of Gmail: count, batches of at most 1,000, cancel, resume after a quit, refusal and Resume, sync echoes, Undo with changes since, after expired access and after expired history (${fake.batchCalls.length} batchModify calls).`
    )
  )
  .catch((error) => {
    console.error('FAIL: Clean start against a local fake of Gmail')
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  })

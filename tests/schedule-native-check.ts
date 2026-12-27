import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MailRepository } from '../src/data/repository'
import { Drafts } from '../src/main/mail/drafts'
import { Sends } from '../src/main/mail/sends'
import { LocalTimers } from '../src/main/mail/schedules'
import type { Gmail } from '../src/main/mail/gmail'
import { GmailMutationRejected } from '../src/main/errors'
import type { Thread } from '../src/shared/contracts'
import type { SaveSchedule, Schedule } from '../src/shared/schedules'
import { AiAccountPolicy } from '../src/main/ai/accounts'

async function main() {
  const directory = mkdtempSync(join(tmpdir(), 'volplane-schedule-boundaries-'))
  const repo = new MailRepository(join(directory, 'mail.sqlite3'))
  const account = { id: 'boundary', email: 'owner@example.invalid', name: 'Boundary' }
  repo.setAccount(account)
  let messages: Thread['messages'] = [
    {
      id: 'source',
      threadId: 'thread',
      from: 'counterpart@example.invalid',
      to: account.email,
      rfcMessageId: '<source@example.invalid>',
      subject: 'Boundary',
      date: Date.now(),
      labels: ['INBOX'],
      text: 'Isolated boundary',
      html: '',
      attachments: []
    }
  ]
  const thread = () => ({ id: 'thread', messages: structuredClone(messages) })
  repo.cacheSearch(account.id, [thread()], repo.revision())
  let calls = 0,
    beforePost: (() => Promise<void>) | undefined,
    observeHold: (() => Promise<void>) | undefined,
    // Gmail refuses the submission (nothing is sent) instead of losing its response.
    refuseSend = false
  const gmail = {
    profile: async () => ({ emailAddress: account.email, historyId: 'opaque-profile' }),
    sendAs: async () => [{ sendAsEmail: account.email, isPrimary: true }],
    observeThread: async () => {
      const snapshot = thread(),
        observedAt = Date.now()
      await observeHold?.()
      return { thread: snapshot, historyId: 'opaque-thread', observedAt }
    },
    sendMessage: async (_raw: string, _thread: string, start: () => void) => {
      await beforePost?.()
      start()
      calls++
      if (refuseSend) throw new GmailMutationRejected(400)
      throw new TypeError('Necessary isolated response loss')
    },
    search: async () => ({ messages: [] }),
    sentCandidates: async () => ({ messages: [] })
  } as unknown as Gmail
  const drafts = new Drafts(
    repo,
    () => account,
    () => gmail,
    (task) => task(new AbortController().signal),
    () => {}
  )
  let timers: LocalTimers
  const sends = new Sends(
    repo,
    () => account,
    (task) => task(gmail),
    () => {},
    (accountId, id, task) => drafts.withSendLane(accountId, id, task),
    {
      prepare: (gmail, value) => timers.prepare(gmail, value),
      handoff: (value) => timers.handoff(value)
    }
  )
  timers = new LocalTimers(
    repo,
    () => account,
    (task) => task(gmail),
    sends,
    () => {}
  )
  const due = () => Date.now() + 25
  const base = (): SaveSchedule => ({
    accountId: account.id,
    kind: 'reminder',
    dueAt: due(),
    zone: 'Europe/Istanbul',
    condition: 'always',
    snooze: true,
    threadId: 'thread',
    draftId: null,
    draftRevision: null,
    draftVersion: null
  })
  const wait = (ms = 45) => new Promise((resolve) => setTimeout(resolve, ms))
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await wait(10)
    assert.ok(check(), 'expected durable transition')
  }
  const tick = () => (timers as unknown as { tick: () => void }).tick()
  const submit = async (value: Schedule) => {
    const operation = repo.send(account.id, value.sendId!)!
    operation.deadline = Date.now() - 1
    repo.saveSend(operation)
    await (sends as unknown as { submit: (accountId: string, id: string) => Promise<void> }).submit(
      account.id,
      operation.id
    )
  }
  const reminder = await timers.put(base())
  assert.equal(timers.visible(account.id, [{ id: 'thread' }]).length, 0)
  // The Reminders view lists it, with when it is due, until it returns.
  assert.deepEqual(timers.reminders(account.id).get('thread'), { at: reminder.dueAt, overdue: false })
  assert.deepEqual(repo.onlyWindow(account.id, [...timers.reminders(account.id).keys()]).rows.map((row) => row.id), repo.row(account.id, 'thread') ? ['thread'] : [])
  await wait()
  tick()
  await until(() => repo.schedule(account.id, reminder.id)!.state === 'returned')
  const returnedAt = repo.schedule(account.id, reminder.id)!.returnedAt
  tick()
  assert.equal(repo.schedule(account.id, reminder.id)!.returnedAt, returnedAt)
  assert.equal(timers.reminders(account.id).size, 0)
  assert.equal(timers.visible(account.id, [{ id: 'thread' }]).length, 1)
  assert.equal(calls, 0)
  const conditional = await timers.put({
    ...base(),
    condition: 'no-reply',
    dueAt: Date.now() + 60000
  })
  messages.push({ ...messages[0]!, id: 'reply' })
  repo.cacheSearch(account.id, [thread()], repo.revision())
  assert.equal(
    timers.list(account.id).find((value) => value.id === conditional.id)!.state,
    'cancelled'
  )
  messages = messages.slice(0, 1)
  repo.cacheSearch(account.id, [thread()], repo.revision())
  // A reply whose From the composer's parser refuses still counts as a reply: no tick, list or
  // start throws, and the no-reply timer cancels. The account's own address alone is no reply.
  for (const [from, replied] of [
    ['A: B <a@b.com>', true],
    ['Müller, Max <a@b.de>', true],
    ['max@münchen.de', true],
    ['<a@b.com>', true],
    ['a@b.com (A)', true],
    ['Undisclosed recipients', true],
    [`<${account.email}>`, false],
    [`Owner: Me <${account.email.toUpperCase()}>`, false]
  ] as const) {
    const timer = await timers.put({ ...base(), condition: 'no-reply', dueAt: Date.now() + 60000 })
    messages.push({ ...messages[0]!, id: 'odd-reply', from })
    repo.cacheSearch(account.id, [thread()], repo.revision())
    tick()
    timers.recover(account.id)
    assert.equal(timers.list(account.id).find((value) => value.id === timer.id)!.state, replied ? 'cancelled' : 'pending', from)
    if (!replied) timers.cancel(account.id, timer.id, repo.schedule(account.id, timer.id)!.generation)
    messages = messages.slice(0, 1)
    repo.cacheSearch(account.id, [thread()], repo.revision())
  }
  const createSend = async (condition: SaveSchedule['condition'] = 'always', authorization?: ReturnType<AiAccountPolicy['authorization']>) => {
    let draft = drafts.create({ accountId: account.id, mode: 'new' })
    draft = drafts.edit({
      accountId: account.id,
      id: draft.id,
      revision: draft.revision,
      fields: {
        ...draft.fields,
        to: 'counterpart@example.invalid',
        subject: 'Boundary',
        text: 'Bound version',
        html: '<p>Bound version</p>'
      }
    })
    const value = await timers.put({
      ...base(),
      kind: 'send',
      snooze: false,
      condition,
      draftId: draft.id,
      draftRevision: draft.revision,
      draftVersion: draft.version
    }, authorization)
    await wait()
    tick()
    await until(() => repo.schedule(account.id, value.id)!.state === 'queued')
    return repo.schedule(account.id, value.id)!
  }
  const cancelled = await createSend()
  tick()
  assert.equal(
    repo.sends(account.id).filter((value) => value.scheduleId === cancelled.id).length,
    1
  )
  timers.cancel(account.id, cancelled.id, cancelled.generation)
  await submit(cancelled)
  assert.equal(calls, 0)
  const replied = await createSend('no-reply')
  messages.push({ ...messages[0]!, id: 'after-undo-reply' })
  await submit(replied)
  assert.equal(calls, 0)
  assert.equal(repo.schedule(account.id, replied.id)!.state, 'cancelled')
  messages = messages.slice(0, 1)
  repo.cacheSearch(account.id, [thread()], repo.revision())
  const lateEdit = await createSend()
  const locked = repo.draft(account.id, lateEdit.draftId!)
  beforePost = async () => {
    repo.editDraft(account.id, locked.id, locked.revision, {
      ...locked.fields,
      text: 'Late other-window edit',
      html: '<p>Late other-window edit</p>'
    })
  }
  await submit(lateEdit)
  assert.equal(calls, 0)
  assert.equal(repo.draft(account.id, locked.id).revision, locked.revision)
  assert.ok(repo.draft(account.id, locked.id).version > lateEdit.draftVersion!)
  assert.ok(repo.draft(account.id, locked.id).recoveries.length)
  assert.equal(timers.list(account.id).find((value) => value.id === lateEdit.id)!.state, 'overdue')
  beforePost = undefined
  const racing = await createSend('no-reply')
  let entered!: () => void, release!: () => void
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve
  })
  observeHold = () =>
    new Promise<void>((resolve) => {
      entered()
      release = resolve
    })
  const submission = submit(racing)
  await enteredPromise
  timers.cancel(account.id, racing.id, racing.generation)
  release()
  await submission
  assert.equal(calls, 0)
  assert.equal(repo.schedule(account.id, racing.id)!.state, 'cancelled')
  observeHold = undefined
  const staleRead = await createSend('no-reply')
  const enteredRead = new Promise<void>((resolve) => {
    entered = resolve
  })
  observeHold = () =>
    new Promise<void>((resolve) => {
      entered()
      release = resolve
    })
  const staleSubmission = submit(staleRead)
  await enteredRead
  messages.push({ ...messages[0]!, id: 'newer-observed-reply' })
  repo.cacheSearch(account.id, [thread()], repo.revision())
  // The cached reply makes the held read stale: it is read again, and the reply cancels.
  observeHold = undefined
  release()
  await staleSubmission
  assert.equal(calls, 0)
  assert.ok(
    repo
      .thread(account.id, 'thread')!
      .messages.some((message) => message.id === 'newer-observed-reply'),
    'stale observation must never erase a newer observed reply'
  )
  assert.equal(
    timers.list(account.id).find((value) => value.id === staleRead.id)!.state,
    'cancelled'
  )
  messages = messages.slice(0, 1)
  repo.cacheSearch(account.id, [thread()], repo.revision())
  // Read-back commits to other conversations during a timer's read never fail it: not the
  // baseline, the due check or a scheduled send's final check.
  let elsewhere = 0
  observeHold = async () => {
    const id = `elsewhere_${++elsewhere}`
    repo.settle(
      account.id,
      [],
      [{ id: 'elsewhere', messages: [{ ...messages[0]!, id, threadId: 'elsewhere' }] }],
      [],
      []
    )
  }
  const unrelated = await timers.put(base())
  await wait()
  tick()
  await until(() => repo.schedule(account.id, unrelated.id)!.state === 'returned')
  const unrelatedSend = await createSend()
  let reached = false
  beforePost = async () => {
    reached = true
    throw new Error('Necessary isolated stop before submission')
  }
  await submit(unrelatedSend)
  assert.ok(reached, 'final check must pass despite commits elsewhere')
  assert.equal(calls, 0)
  assert.equal(elsewhere, 5)
  beforePost = undefined
  // A conversation that changes during every read gives up after a bounded few; the timer
  // shows as overdue and no stale read is cached.
  const contested = await timers.put(base())
  let changes = 0
  observeHold = async () => {
    messages.push({ ...messages[0]!, id: `racing_${++changes}` })
    repo.cacheSearch(account.id, [thread()], repo.revision())
  }
  await wait()
  tick()
  await until(() => repo.schedule(account.id, contested.id)!.state === 'overdue')
  assert.equal(changes, 3)
  assert.equal(repo.thread(account.id, 'thread')!.messages.length, 4)
  assert.match(repo.schedule(account.id, contested.id)!.error!, /changed while checking/)
  observeHold = undefined
  messages = messages.slice(0, 1)
  repo.cacheSearch(account.id, [thread()], repo.revision())
  const faulted = await createSend()
  const originalSaveSend = repo.saveSend.bind(repo)
  let fault = true
  repo.saveSend = (operation) => {
    if (fault && operation.state === 'submitting') {
      fault = false
      throw new Error('Necessary second-write transaction fault')
    }
    return originalSaveSend(operation)
  }
  await submit(faulted)
  assert.equal(calls, 0)
  assert.equal(
    repo.schedule(account.id, faulted.id)!.handoffAt,
    null,
    'timer marker must roll back with failed submitting write'
  )
  assert.equal(repo.send(account.id, faulted.sendId!)!.attempts, 0)
  sends.recover(account.id)
  const revision = timers.revision
  timers.recover(account.id)
  assert.equal(repo.schedule(account.id, faulted.id)!.state, 'overdue')
  // A timer that changed state moves the status's schedule revision, so windows read their lists
  // again (a missed snooze shows in the Inbox again with no mail changed).
  assert.ok(timers.revision > revision)
  assert.equal(
    timers.cancel(account.id, faulted.id, faulted.generation).state,
    'cancelled',
    'never-submitted intent must remain editable/cancellable'
  )
  repo.saveSend = originalSaveSend
  const missing = await timers.put({ ...base(), dueAt: due() })
  await wait()
  timers.recover(account.id)
  assert.equal(repo.schedule(account.id, missing.id)!.state, 'overdue')
  tick()
  assert.equal(calls, 0)
  const someday = await timers.put({ ...base(), dueAt: null })
  tick()
  assert.equal(repo.schedule(account.id, someday.id)!.state, 'someday')
  assert.throws(() => timers.cancel('another-account', someday.id, someday.generation))
  const policy = new AiAccountPolicy(repo)
  const aiScheduled = await createSend('always', policy.authorization('openrouter', [account.id]))
  assert.ok(aiScheduled.aiAuthorization)
  assert.deepEqual(repo.send(account.id, aiScheduled.sendId!)!.aiAuthorization, aiScheduled.aiAuthorization)
  policy.configurationChanged([account.id])
  await submit(aiScheduled)
  assert.equal(calls, 0)
  assert.equal(repo.send(account.id, aiScheduled.sendId!)!.attempts, 0)
  assert.equal(repo.send(account.id, aiScheduled.sendId!)!.state, 'failed')
  const settled = calls
  assert.equal(settled, 0)
  // A scheduled send whose response was lost is uncertain with its timer handed over. The user's
  // own Retry in Outbox is not the timer's: it reaches Gmail again though the timer is no longer
  // queued, and the timer keeps following its send.
  const lost = await createSend()
  await submit(lost)
  assert.equal(calls, settled + 1)
  assert.equal(repo.send(account.id, lost.sendId!)!.state, 'uncertain')
  assert.equal(timers.list(account.id).find((value) => value.id === lost.id)!.state, 'uncertain')
  assert.ok(repo.schedule(account.id, lost.id)!.handoffAt)
  assert.equal((await sends.retry({ accountId: account.id, id: lost.sendId!, possibleDuplicate: true })).state, 'delayed')
  await submit(lost)
  assert.equal(calls, settled + 2, 'A deliberate retry of a handed-off scheduled send is submitted')
  assert.equal(repo.send(account.id, lost.sendId!)!.attempts, 2)
  assert.equal(repo.send(account.id, lost.sendId!)!.state, 'uncertain')
  assert.equal(timers.list(account.id).find((value) => value.id === lost.id)!.state, 'uncertain')
  // One Gmail refuses after the handoff ends its timer: nothing can resume, edit or cancel a
  // handed-off timer, so left overdue it would hold the draft's one timer for ever.
  refuseSend = true
  const refusedSend = await createSend()
  await submit(refusedSend)
  refuseSend = false
  assert.equal(calls, settled + 3)
  assert.equal(repo.send(account.id, refusedSend.sendId!)!.state, 'failed')
  const ended = timers.list(account.id).find((value) => value.id === refusedSend.id)!
  assert.equal(ended.state, 'failed')
  assert.ok(ended.handoffAt)
  assert.match(ended.error ?? '', /rejected/i)
  // The user takes the failed send back in Outbox, and schedules the draft again.
  sends.cancel(account.id, refusedSend.sendId!)
  assert.equal(timers.list(account.id).find((value) => value.id === refusedSend.id)!.state, 'failed')
  const freed = repo.draft(account.id, refusedSend.draftId!)
  assert.equal(freed.sendId, null)
  const again = await timers.put({
    ...base(),
    kind: 'send',
    snooze: false,
    dueAt: Date.now() + 60000,
    draftId: freed.id,
    draftRevision: freed.revision,
    draftVersion: freed.version
  })
  assert.equal(again.state, 'pending')
  timers.cancel(account.id, again.id, again.generation)
  // Each second's pass reads no send whole (its MIME may be megabytes), and none at all for a
  // timer that has finished.
  const finished = new Set(
    repo
      .schedules(account.id)
      .filter((value) => value.sendId && ['sent', 'failed', 'returned', 'cancelled'].includes(value.state))
      .map((value) => value.sendId!)
  )
  assert.ok(finished.size > 1)
  const wholeRead = repo.send.bind(repo),
    stateRead = repo.sendStatus.bind(repo)
  let whole = 0
  const asked: string[] = []
  repo.send = (accountId, id) => {
    whole++
    return wholeRead(accountId, id)
  }
  repo.sendStatus = (accountId, id) => {
    asked.push(id)
    return stateRead(accountId, id)
  }
  tick()
  timers.list(account.id)
  repo.send = wholeRead
  repo.sendStatus = stateRead
  assert.equal(whole, 0, 'No send is parsed whole by a tick')
  assert.ok(asked.includes(lost.sendId!), 'A live timer still follows its send')
  assert.ok(asked.every((id) => !finished.has(id)), 'A finished timer’s send is not read')
  // Two requests racing through observation for one reminder must not
  // replace each other. A separate intent with the same fields is valid.
  const create = { ...base(), dueAt: null, creationId: randomUUID() }
  const race = await Promise.allSettled([timers.put(create), timers.put(create)])
  assert.equal(race.filter((result) => result.status === 'fulfilled').length, 1)
  const created = repo.schedule(account.id, create.creationId)!
  assert.equal(created.generation, 0)
  const separate = await timers.put({ ...create, creationId: randomUUID() })
  assert.notEqual(separate.id, created.id)
  const edited = await timers.put({ ...base(), id: created.id, generation: 0, snooze: false, dueAt: null })
  assert.equal(edited.generation, 1)
  await assert.rejects(timers.put(create), /already saved/)
  sends.stop()
  await timers.stop()
  repo.close()
  const reopened = new MailRepository(join(directory, 'mail.sqlite3'))
  assert.deepEqual(reopened.schedule(account.id, create.creationId), edited)
  assert.deepEqual(reopened.schedule(account.id, separate.id), separate)
  reopened.close()
  rmSync(directory, { recursive: true, force: true })
  console.log(
    'schedule native boundaries passed: durable once-only return, reply cancellation, atomic single-send link, post-freeze late-edit version, stale async cancel/read, reads unaffected by other conversations and bounded re-reads of a changing one, atomic handoff rollback/recovery, overdue, someday, account partition with zero provider submissions; then a deliberate retry of a handed-off send, a refused handed-off send ending its timer, and ticks that read no send whole'
  )
}
void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

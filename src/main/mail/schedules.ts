import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { Schedule, type SaveSchedule, type ScheduleObservation } from '../../shared/schedules'
import type { Account, Thread } from '../../shared/contracts'
import type { SendOperation } from '../../shared/sends'
import type { MailRepository } from '../../data/repository'
import type { MailProvider as Gmail } from './provider'
import type { Sends } from './sends'
import { parseDraftAddresses } from '../../shared/drafts'
import { AppError, publicError } from '../errors'
import { AiMailAuthorization } from '../../shared/ai'
import { aiAuthorizationValid } from '../ai/accounts'
import { ticker } from '../ticker'

const ACTIVE = ['pending', 'someday', 'checking', 'queued', 'overdue', 'changed']
// States whose linked send no longer moves the timer.
const SETTLED = ['sent', 'failed', 'returned', 'cancelled', 'changed']
// The addresses a received From names, lowercased. The composer's parser refuses many a From mail
// carries (a name with ':' or ',', an IDN domain, a bare <address>, a comment); those are read
// around each '@' instead, in time linear in the header.
const ADDRESS_STOP = /[\s<>()[\],;:"@]/
export function fromAddresses(from: string) {
  try {
    return parseDraftAddresses(from).map((value) => value.address.toLowerCase())
  } catch {
    /* Read around each '@' below. */
  }
  const found: string[] = []
  if (from.length > 16_384) return found
  for (let at = from.indexOf('@'); at !== -1; at = from.indexOf('@', at + 1)) {
    let start = at,
      end = at + 1
    while (start > 0 && !ADDRESS_STOP.test(from[start - 1]!)) start--
    while (end < from.length && !ADDRESS_STOP.test(from[end]!)) end++
    if (start < at && end > at + 1) found.push(from.slice(start, end).toLowerCase())
  }
  return found
}
export class LocalTimers {
  // Removes the one-second check from the app's clock (ticker.ts).
  private timer: (() => void) | undefined
  private jobs = new Set<Promise<unknown>>()
  private lanes = new Set<string>()
  private stopped = false
  private wall = Date.now()
  private monotonic = performance.now()
  constructor(
    private repo: MailRepository,
    private account: (id: string, connected?: boolean) => Account,
    private run: <T>(task: (gmail: Gmail) => Promise<T>) => Promise<T>,
    private sends: Sends,
    private changed: () => void,
    private fixedAccountId?: string
  ) {}
  // Moves with every timer saved or changed state (a snooze set, returned or missed, a reminder
  // due), which can change what a list shows without changing mail (Status.schedules).
  revision = 0
  private save(value: Schedule) {
    value.updatedAt = Date.now()
    const saved = this.repo.saveSchedule(value)
    this.revision++
    this.changed()
    return saved
  }
  private authorize(accountId: string, authorization?: AiMailAuthorization) {
    if (authorization && (!authorization.accountIds.includes(accountId) || !aiAuthorizationValid(this.repo, authorization)))
      throw new AppError('unauthorized', 'The AI or account settings changed. Review this scheduled message and create a new schedule.')
  }
  private get(accountId: string, id: string, generation?: number) {
    this.account(accountId)
    const value = this.repo.schedule(accountId, id)
    if (!value || (generation !== undefined && value.generation !== generation))
      throw new AppError('busy', 'This scheduled time changed. Reopen it and try again.')
    return value
  }
  // A From that names no address of the account's own counts as a reply, one that names none at
  // all too: a no-reply timer then cancels rather than sends.
  private replyIds(value: Schedule, thread: Thread) {
    const email = this.account(value.accountId).email.toLowerCase()
    return thread.messages
      .filter((message) => {
        if (message.labels.includes('DRAFT') || value.baseline?.messageIds.includes(message.id)) return false
        const senders = fromAddresses(message.from)
        return !senders.length || senders.some((address) => address !== email)
      })
      .map((message) => message.id)
  }
  private async observe(gmail: Gmail, value: Schedule): Promise<ScheduleObservation> {
    const profile = await gmail.profile()
    if (
      profile.emailAddress.toLowerCase() !== this.account(value.accountId, true).email.toLowerCase()
    )
      throw new AppError('unauthorized', 'The mail identity changed. Reconnect this account.')
    if (!value.threadId)
      return { historyId: profile.historyId, observedAt: Date.now(), messageIds: [], replyIds: [] }
    // This is a complete fresh thread resource, not a bounded inbox projection
    // or a swallowed refresh() result. Its opaque history ID is the cutoff.
    // A commit that changed this conversation during the read makes it stale, so it is read
    // again a bounded number of times; commits to other conversations don't conflict. This
    // runs before any submission, and callers still check the timer generation afterwards.
    for (let attempt = 0; ; attempt++) {
      const revision = this.repo.revision()
      // Membership and labels are what the check reads; list details carry them.
      const observed = await gmail.observeThread(value.threadId, 'metadata')
      this.account(value.accountId, true)
      if (this.repo.changedSince(value.accountId, [value.threadId], revision)) {
        if (attempt < 2 && !this.stopped) continue
        throw new AppError('busy', 'The conversation changed while checking. Review it in Scheduled.')
      }
      const messageIds = observed.thread.messages
        .filter((message) => !message.labels.includes('DRAFT'))
        .map((message) => message.id)
      const replyIds = value.baseline ? this.replyIds(value, observed.thread) : []
      this.repo.cacheSearch(value.accountId, [observed.thread], revision)
      return {
        historyId: observed.historyId,
        observedAt: observed.observedAt,
        messageIds,
        replyIds
      }
    }
  }
  async put(input: SaveSchedule, authorization?: AiMailAuthorization) {
    const account = this.account(input.accountId)
    if (this.stopped) throw new AppError('cancelled', 'Volplane is closing.')
    const previous = input.id ? this.get(input.accountId, input.id, input.generation) : null
    const aiAuthorization = authorization ? AiMailAuthorization.parse(authorization) : previous?.aiAuthorization
    this.authorize(input.accountId, aiAuthorization)
    if (previous && !ACTIVE.includes(previous.state) && previous.state !== 'returned')
      throw new AppError('invalid', 'This has already finished.')
    if (previous?.handoffAt)
      throw new AppError('invalid', 'Sending has started. A sent message can’t be recalled.')
    if (input.dueAt !== null && input.dueAt <= Date.now())
      throw new AppError('invalid', 'Choose a future time.')
    if (input.condition === 'no-reply' && !input.threadId)
      throw new AppError('invalid', 'Open a conversation to use If no reply.')
    if (input.kind === 'reminder' && (!input.threadId || input.draftId))
      throw new AppError('invalid', 'Choose a conversation for this reminder.')
    if (input.kind === 'send' && (!input.draftId || input.snooze))
      throw new AppError('invalid', 'Choose a saved draft for Send later.')
    if (
      previous &&
      (previous.kind !== input.kind ||
        previous.threadId !== input.threadId ||
        previous.draftId !== input.draftId)
    )
      throw new AppError('invalid', 'The conversation or draft can’t be changed.')
    let subject = this.repo.thread(account.id, input.threadId || '')?.messages.at(-1)?.subject || ''
    if (input.kind === 'send') {
      const draft = this.repo.draft(account.id, input.draftId!)
      if (
        draft.revision !== input.draftRevision ||
        draft.version !== input.draftVersion ||
        draft.pending ||
        draft.originalsPending ||
        !['local', 'synced', 'error'].includes(draft.state)
      )
        throw new AppError('busy', 'Save and review the current draft before scheduling.')
      if (draft.sendId && draft.sendId !== previous?.sendId)
        throw new AppError('busy', 'This draft already has a send.')
      if (
        this.repo
          .schedules(account.id)
          .some(
            (value) =>
              value.id !== previous?.id &&
              value.draftId === draft.id &&
              ACTIVE.includes(value.state)
          )
      )
        throw new AppError('busy', 'This draft is already scheduled. Change its time instead.')
      subject = draft.fields.subject
    }
    const now = Date.now()
    const value = Schedule.parse({
      id: previous?.id ?? input.creationId ?? randomUUID(),
      accountId: account.id,
      ...(aiAuthorization ? { aiAuthorization } : {}),
      generation: (previous?.generation ?? -1) + 1,
      kind: input.kind,
      state: input.dueAt === null ? 'someday' : 'pending',
      dueAt: input.dueAt,
      zone: input.zone,
      condition: input.condition,
      snooze: input.snooze,
      threadId: input.threadId,
      draftId: input.draftId,
      draftRevision: input.draftRevision,
      draftVersion: input.draftVersion,
      subject,
      createdAt: previous?.createdAt || now,
      updatedAt: now,
      baseline: previous?.baseline || null,
      finalCheck: null,
      sendId: null,
      handoffAt: null,
      returnedAt: null,
      error: null
    })
    // Keep the original baseline when editing: rearming cannot erase a reply.
    if (!value.baseline) value.baseline = await this.run((gmail) => this.observe(gmail, value))
    if (this.stopped) throw new AppError('cancelled', 'Scheduling was cancelled.')
    if (previous) {
      const latest = this.get(account.id, previous.id, previous.generation)
      if (latest.handoffAt) throw new AppError('busy', 'Sending has already started.')
      this.cancelLinked(latest)
    }
    if (input.kind === 'send') {
      const draft = this.repo.draft(account.id, input.draftId!)
      if (
        draft.revision !== input.draftRevision ||
        (!previous?.sendId && draft.version !== input.draftVersion) ||
        draft.sendId
      )
        throw new AppError('busy', 'Draft changed while scheduling. Review it again.')
      value.draftVersion = draft.version
    }
    this.authorize(input.accountId, aiAuthorization)
    // Another request can finish while observe is awaiting Gmail. Never
    // overwrite its row, even if the reminder was since edited or cancelled.
    if (input.creationId && this.repo.schedule(account.id, input.creationId))
      throw new AppError('busy', 'This reminder was already saved. Check Scheduled.')
    this.repo.saveSchedule(value, previous?.generation)
    this.revision++
    this.changed()
    return value
  }
  private cancelLinked(value: Schedule) {
    if (!value.sendId) return
    const send = this.repo.send(value.accountId, value.sendId)
    if (!send || !['delayed', 'failed', 'cancelled'].includes(send.state) || send.attempts)
      throw new AppError(
        'busy',
        'Sending may have started. Check Outbox; a sent message can’t be recalled.'
      )
    if (send.state !== 'cancelled') this.sends.cancel(value.accountId, send.id)
  }
  cancel(accountId: string, id: string, generation: number) {
    const value = this.get(accountId, id, generation)
    if (value.handoffAt || ['sent', 'uncertain'].includes(value.state))
      throw new AppError('invalid', 'Sending has started. Check Outbox; a sent message can’t be recalled.')
    this.cancelLinked(value)
    value.generation++
    value.state = 'cancelled'
    value.error = null
    return this.save(value)
  }
  async resume(accountId: string, id: string, generation: number) {
    const value = this.get(accountId, id, generation)
    this.authorize(accountId, value.aiAuthorization)
    if (!['overdue', 'changed'].includes(value.state) || value.handoffAt)
      throw new AppError('invalid', 'Choose Change time to pick another time.')
    if (
      value.kind === 'send' &&
      this.repo.draft(accountId, value.draftId!).revision !== value.draftRevision
    )
      throw new AppError('busy', 'The draft changed. Choose Change time to send the current version.')
    this.cancelLinked(value)
    value.generation++
    value.sendId = null
    value.state = 'checking'
    value.error = null
    this.save(value)
    await this.dispatch(value)
    return this.get(accountId, id)
  }
  list(accountId: string) {
    this.account(accountId)
    this.reconcile(accountId)
    return this.repo.schedules(accountId)
  }
  visible<T extends { id: string }>(accountId: string, rows: T[]) {
    const hidden = this.hidden(accountId)
    return rows.filter((row) => !hidden.has(row.id))
  }
  // Conversations a snooze hides from the Inbox until it ends or a new message arrives.
  // Conversations with a reminder or snooze still to come: Waiting on you leaves them out, as the
  // user already decided when to come back to them.
  reminded(accountId: string): Set<string> {
    return new Set(
      this.repo
        .schedules(accountId)
        .filter((value) => value.kind === 'reminder' && !!value.threadId && ['pending', 'someday', 'checking'].includes(value.state))
        .map((value) => value.threadId!)
    )
  }
  // The Reminders view: each conversation with a reminder still to come, or missed (Overdue,
  // waiting for Resume), and when it is due (null: Someday). The soonest wins where a conversation
  // has more than one.
  reminders(accountId: string): Map<string, { at: number | null; overdue: boolean }> {
    const due = new Map<string, { at: number | null; overdue: boolean }>()
    for (const value of this.repo.schedules(accountId)) {
      if (value.kind !== 'reminder' || !value.threadId || !['pending', 'someday', 'checking', 'overdue'].includes(value.state))
        continue
      const next = { at: value.dueAt, overdue: value.state === 'overdue' }
      const known = due.get(value.threadId)
      if (!known || (next.at !== null && (known.at === null || next.at < known.at))) due.set(value.threadId, next)
    }
    return due
  }
  hidden(accountId: string): Set<string> {
    return new Set(
      this.repo
        .schedules(accountId)
        .filter((value) => {
          if (!value.snooze || !['pending', 'someday', 'checking'].includes(value.state))
            return false
          const thread = value.threadId && this.repo.thread(accountId, value.threadId)
          return (
            thread &&
            !thread.messages.some(
              (message) =>
                !message.labels.includes('DRAFT') &&
                !value.baseline?.messageIds.includes(message.id)
            )
          )
        })
        .map((value) => value.threadId!)
    )
  }
  // Each timer on its own: one that can't be reconciled never stops the others, a tick or the
  // account's start. Returns the timers it couldn't reconcile, which a tick leaves for the next.
  private reconcile(accountId: string) {
    const failed = new Set<string>()
    for (const value of this.repo.schedules(accountId))
      try {
        this.reconcileOne(accountId, value)
      } catch {
        failed.add(value.id)
      }
    return failed
  }
  private reconcileOne(accountId: string, value: Schedule) {
    // A finished timer's send is never read again, and a live one's only for its state: this runs
    // every second for every timer, and a send holds its whole MIME.
    if (value.sendId && !SETTLED.includes(value.state)) {
      const send = this.repo.sendStatus(accountId, value.sendId)
      const ended = send?.state === 'cancelled' || send?.state === 'failed'
      const state =
        send?.state === 'accepted'
          ? 'sent'
          : send?.state === 'uncertain' || send?.state === 'submitting'
            ? 'uncertain'
            : ended
              ? // Once handed over the timer can't be resumed, edited or cancelled: it ends with its
                // send, so the draft is free for a new timer.
                value.handoffAt
                ? 'failed'
                : 'overdue'
              : null
      if (state && state !== value.state) {
        value.state = state
        value.error =
          state === 'overdue'
            ? 'Not sent. Resume it, change its time or cancel it.'
            : state === 'failed'
              ? send?.state === 'cancelled'
                ? 'Not sent. The draft is ready to edit.'
                : send?.error || 'Gmail did not send this message. Check Outbox.'
              : send?.error || null
        this.save(value)
      }
    }
    if (
      value.kind === 'send' &&
      !value.handoffAt &&
      ['pending', 'someday', 'overdue', 'changed'].includes(value.state)
    ) {
      let draft: { state: string } | null = null
      try {
        draft = this.repo.draft(accountId, value.draftId!)
      } catch {
        /* A removed draft cannot be sent. */
      }
      if (!draft || draft.state === 'discarded') {
        value.state = 'cancelled'
        value.error = 'Draft discarded. Not scheduled any more.'
        this.save(value)
        return
      }
    }
    if (value.state !== 'pending' && value.state !== 'someday') return
    if (
      value.kind === 'send' &&
      this.repo.draft(accountId, value.draftId!).revision !== value.draftRevision
    ) {
      value.state = 'changed'
      value.error = 'The draft changed. Choose Change time to send the current version.'
      this.save(value)
      return
    }
    const thread = value.threadId && this.repo.thread(accountId, value.threadId)
    if (value.condition === 'no-reply' && thread && this.replyIds(value, thread).length) {
      value.state = 'cancelled'
      value.error = 'Reply received. Not scheduled any more.'
      this.save(value)
    }
  }
  recover(accountId: string) {
    this.reconcile(accountId)
    for (const value of this.repo.schedules(accountId))
      if (
        (value.state === 'checking' && !value.sendId) ||
        (value.state === 'pending' && value.dueAt !== null && value.dueAt <= Date.now())
      ) {
        value.state = 'overdue'
        value.error = 'Volplane was unavailable. Review and resume after reconnecting.'
        this.save(value)
      }
  }
  start() {
    this.stopped = false
    this.wall = Date.now()
    this.monotonic = performance.now()
    this.timer ??= ticker.every(1000, () => this.tick())
  }
  private tick() {
    if (this.stopped || !this.repo.open) return
    const now = Date.now(),
      mono = performance.now()
    const interrupted =
      now - this.wall > 5000 || Math.abs(now - this.wall - (mono - this.monotonic)) > 2000
    this.wall = now
    this.monotonic = mono
    const account = this.fixedAccountId ? this.repo.account(this.fixedAccountId) : this.repo.account()
    if (!account) return
    try {
      // Storage errors never authorize a send: a timer not reconciled waits for the next tick.
      const unreconciled = this.reconcile(account.id)
      for (const value of this.repo.schedules(account.id)) {
        if (
          unreconciled.has(value.id) ||
          value.state !== 'pending' ||
          value.dueAt === null ||
          value.dueAt > now ||
          this.lanes.has(value.id)
        )
          continue
        if (interrupted || now - value.dueAt > 5000) {
          value.state = 'overdue'
          value.error = 'Execution was interrupted. Review and resume after reconnecting.'
          this.save(value)
          continue
        }
        value.state = 'checking'
        this.save(value)
        const task = this.dispatch(value).finally(() => this.jobs.delete(task))
        this.jobs.add(task)
      }
    } catch {
      /* Storage/provider errors never authorize a send. */
    }
  }
  private async dispatch(value: Schedule) {
    this.lanes.add(value.id)
    try {
      this.authorize(value.accountId, value.aiAuthorization)
      const observed = await this.run((gmail) => this.observe(gmail, value))
      const current = this.get(value.accountId, value.id, value.generation)
      this.authorize(current.accountId, current.aiAuthorization)
      if (this.stopped || current.state !== 'checking') return
      current.finalCheck = observed
      if (current.condition === 'no-reply' && observed.replyIds.length) {
        current.state = 'cancelled'
        current.error = 'Reply received. Not scheduled any more.'
        this.save(current)
        return
      }
      if (current.kind === 'reminder') {
        current.state = 'returned'
        current.returnedAt = Date.now()
        this.save(current)
        return
      }
      this.save(current)
      const draft = this.repo.draft(current.accountId, current.draftId!)
      if (draft.revision !== current.draftRevision)
        throw new AppError('busy', 'The draft changed. Choose Change time to send the current version.')
      await this.sends.queue(
        {
          accountId: current.accountId,
          id: draft.id,
          revision: draft.revision,
          version: draft.version,
          archive: false
        },
        { id: current.id, generation: current.generation },
        current.aiAuthorization
      )
    } catch (error) {
      const current = this.repo.schedule(value.accountId, value.id)
      if (
        current?.generation === value.generation &&
        current.state === 'checking' &&
        !current.sendId
      ) {
        current.state = 'overdue'
        current.error = publicError(error).message
        this.save(current)
      }
    } finally {
      this.lanes.delete(value.id)
    }
  }
  async prepare(gmail: Gmail, operation: SendOperation) {
    const value = this.get(
      operation.accountId,
      operation.scheduleId!,
      operation.scheduleGeneration!
    )
    this.authorize(value.accountId, value.aiAuthorization)
    if (value.state !== 'queued' || this.stopped)
      throw new AppError('cancelled', 'The scheduled send is paused.')
    const observed = await this.observe(gmail, value)
    const latest = this.get(value.accountId, value.id, value.generation)
    this.authorize(latest.accountId, latest.aiAuthorization)
    if (latest.state !== 'queued' || this.stopped)
      throw new AppError('cancelled', 'The scheduled send changed.')
    latest.finalCheck = observed
    if (latest.condition === 'no-reply' && observed.replyIds.length) {
      this.cancelLinked(latest)
      latest.state = 'cancelled'
      latest.error = 'Reply received. Scheduled send cancelled.'
      this.save(latest)
      throw new AppError('cancelled', 'A reply arrived before sending.')
    }
    this.save(latest)
  }
  handoff(operation: SendOperation) {
    const value = this.get(
      operation.accountId,
      operation.scheduleId!,
      operation.scheduleGeneration!
    )
    this.authorize(value.accountId, value.aiAuthorization)
    const draft = this.repo.draft(value.accountId, value.draftId!)
    const thread = value.threadId && this.repo.thread(value.accountId, value.threadId)
    if (
      this.stopped ||
      value.state !== 'queued' ||
      value.sendId !== operation.id ||
      !value.finalCheck ||
      Date.now() - value.finalCheck.observedAt > 10000 ||
      draft.sendId !== operation.id ||
      draft.revision !== value.draftRevision ||
      draft.version !== value.draftVersion ||
      (value.condition === 'no-reply' && thread && this.replyIds(value, thread).length)
    )
      throw new AppError(
        'cancelled',
        'The time or draft changed before sending. Review it in Scheduled.'
      )
    value.handoffAt = Date.now()
    return value
  }
  // A due timer being checked, or handing its send over to the send owner.
  dispatching() {
    return this.lanes.size > 0
  }
  pause() {
    this.stopped = true
    this.timer?.()
    this.timer = undefined
  }
  async stop() {
    this.pause()
    await Promise.allSettled([...this.jobs])
  }
}

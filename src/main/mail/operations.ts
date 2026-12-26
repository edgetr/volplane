import { randomUUID } from 'node:crypto'
import type {
  MailAction,
  LabelDelta,
  MailBulk,
  MailOperation,
  OperationItem,
  Thread
} from '../../shared/contracts'
import type { MailRepository } from '../../data/repository'
import type { MailProvider as Gmail } from './provider'
import { AppError, GmailMutationRejected, publicError } from '../errors'
import { mapConcurrent } from '../concurrent'
import {
  OPERATION_LIMIT,
  actionDelta,
  conversationOutcomes,
  itemDone,
  partlyUndone,
  revertible,
  unconfirmedChange,
  undoOutcomes,
  undoPending,
  type ConversationOutcome,
  type UndoOutcome
} from '../../shared/actions'
export { actionDelta }
// One message's change: as `actionDelta`, except that a draft never joins the Inbox (taken out of
// Trash or Spam, it is back among the drafts). Decided per message, so a conversation's own
// prediction in the window, over all its messages' labels, stays the conversation's.
function messageDelta(labels: string[], action: MailAction, labelId?: string): LabelDelta {
  const delta = actionDelta(labels, action, labelId)
  return labels.includes('DRAFT') ? { ...delta, add: delta.add.filter((label) => label !== 'INBOX') } : delta
}

// Conversations in the order given, in runs one operation admits: at most OPERATION_LIMIT
// conversations and messages each (a conversation larger than that alone is one run, which
// preparing then refuses).
export function operationBatches(ids: string[], size: (id: string) => number) {
  const batches: string[][] = []
  let batch: string[] = [],
    messages = 0
  for (const id of ids) {
    const count = size(id)
    if (
      batch.length &&
      (batch.length >= OPERATION_LIMIT.threads || messages + count > OPERATION_LIMIT.messages)
    ) {
      batches.push(batch)
      batch = []
      messages = 0
    }
    batch.push(id)
    messages += count
  }
  if (batch.length) batches.push(batch)
  return batches
}

export function inverseDelta(delta: LabelDelta, current: string[], touched: string[]) {
  const conflicts: string[] = []
  const remove = delta.add.filter((label) => {
    if (touched.includes(label) || !current.includes(label)) {
      conflicts.push(label)
      return false
    }
    return true
  })
  const add = delta.remove.filter((label) => {
    if (touched.includes(label) || current.includes(label)) {
      conflicts.push(label)
      return false
    }
    return true
  })
  return { add, remove, conflicts }
}
const matches = (labels: string[], delta: LabelDelta) =>
  delta.add.every((label) => labels.includes(label)) &&
  delta.remove.every((label) => !labels.includes(label))
export type MailBulkSafety = (
  thread: Thread,
  phase: 'prepare' | 'submit' | 'applied',
  message?: { id: string; threadId: string; labels: string[] }
) => void | Promise<void>
// The offline queue: the user's own actions waiting for Gmail to reconnect, and apart from them the
// reads the window queued by itself because a conversation stayed on screen beside the list.
const QUEUE_LIMIT = 20
const SILENT_LIMIT = 20
// A read the window queued by itself that Gmail never saw, which `cancel` can still take back:
// it owns no label and no place the user's actions need.
const silentPreview = (value: MailOperation) =>
  !!value.silent &&
  value.action === 'read' &&
  value.state === 'queued' &&
  !value.undoOf &&
  !value.undoneBy &&
  value.items.every(
    (item) =>
      item.state === 'queued' &&
      !item.preflightHistory &&
      !item.confirmedResponse &&
      !item.confirmedHistory &&
      !item.undoable
  )
// Clean start's batches (src/main/mail/clean.ts): one `messages.batchModify` of at most this many
// messages each, journaled like any operation, whole conversations together.
export const SWEEP_LIMIT = 1000
// History a Clean start reads at once (its checkpoints, its Undo): 500 records a page, at most
// this many pages before it gives up.
const SWEEP_HISTORY_PAGES = 1000
const ARCHIVE: LabelDelta = { add: [], remove: ['INBOX'] }
const RESTORE: LabelDelta = { add: ['INBOX'], remove: [] }
// Labels whose change since Clean start archived a message means someone decided where it is
// now: Undo leaves such a message as it is.
const PLACED = ['INBOX', 'TRASH', 'SPAM']
type LabelEvent = { at: bigint; added: string[]; removed: string[]; deleted: boolean }
const historyAt = (id: string | undefined) => {
  if (!id || !/^\d{1,30}$/.test(id))
    throw new AppError('invalid', 'Incomplete Gmail label history. Undo unavailable.')
  return BigInt(id)
}
// Gmail's history of a set of messages, read on from where the last read stopped: which labels
// each gained or lost and when, and whether it was deleted. History doesn't name who made a
// change, so a change counts by when it was made.
export class LabelHistory {
  private events = new Map<string, LabelEvent[]>()
  constructor(
    private wanted: ReadonlySet<string>,
    private cursor: string
  ) {}
  async read(gmail: Pick<Gmail, 'history'>) {
    let token: string | undefined,
      pages = 0,
      reached = this.cursor
    do {
      if (++pages > SWEEP_HISTORY_PAGES)
        throw new AppError('busy', 'Too many Gmail changes to read safely. Try again later.')
      const page = await gmail.history(this.cursor, token, 500)
      for (const record of page.history) {
        const changes = [
          ...record.labelsAdded.map((change) => ({ change, kind: 'added' as const })),
          ...record.labelsRemoved.map((change) => ({ change, kind: 'removed' as const })),
          ...record.messagesDeleted.map((change) => ({ change: { ...change, labelIds: [] }, kind: 'deleted' as const }))
        ].filter(({ change }) => this.wanted.has(change.message.id))
        if (!changes.length) continue
        const at = historyAt(record.id)
        for (const { change, kind } of changes) {
          if (kind !== 'deleted' && !change.labelIds)
            throw new AppError('invalid', 'Incomplete Gmail label history. Undo unavailable.')
          const list = this.events.get(change.message.id) ?? []
          list.push({
            at,
            added: kind === 'added' ? change.labelIds! : [],
            removed: kind === 'removed' ? change.labelIds! : [],
            deleted: kind === 'deleted'
          })
          this.events.set(change.message.id, list)
        }
      }
      token = page.nextPageToken
      reached = page.historyId
    } while (token)
    this.cursor = reached
  }
  // The message's changes after `since`, oldest first.
  after(messageId: string, since: bigint) {
    return (this.events.get(messageId) ?? []).filter((event) => event.at > since).sort((a, b) => (a.at < b.at ? -1 : 1))
  }
}
// The change of a Clean start batch that made `delta` for a message: the first event after the
// batch's boundary that gave or took the label.
function madeChange(history: LabelHistory, item: OperationItem, delta: LabelDelta) {
  return history
    .after(item.messageId, historyAt(item.preflightHistory))
    .find(
      (event) =>
        delta.add.some((label) => event.added.includes(label)) ||
        delta.remove.some((label) => event.removed.includes(label))
    )
}
type SweepRepo = Pick<
  MailRepository,
  'cleanBatches' | 'saveCleanBatch' | 'releaseCleanBatch' | 'retakeClean' | 'cleanSettled' | 'markClean'
>
const GONE = 'Message is no longer available.'
// An Undo leaves this message as it is for good: a later change placed it, or it was deleted.
const keptItem = (item: OperationItem) => !!item.preserved?.length || item.error === GONE
// A Clean start run's batches as a quit or a crash left them, set right from the journal alone,
// with no request (`sweepNext` and `sweepUndoNext` start with it, and so does each start of the
// app): a batch whose messages never reached Gmail goes and its messages are taken again; a
// compensation that never reached it is cancelled, so Undo makes it again; a batch or compensation
// Gmail confirmed is recorded (the cache's labels, what became of each message) and never sent
// again, so it counts and Undo reaches it.
export function recoverSweep(repo: SweepRepo, accountId: string, runId: string) {
  const batches = repo.cleanBatches(accountId, runId)
  for (const batch of batches) {
    if (batch.state === 'cancelled') continue
    const unsent = batch.items.filter((item) => item.state === 'queued')
    if (unsent.length) {
      if (!batch.undoOf && unsent.length === batch.items.length) {
        repo.releaseCleanBatch(accountId, runId, batch.id)
        continue
      }
      if (batch.undoOf) {
        sweepCancel(repo, runId, batch)
        continue
      }
      for (const item of unsent) {
        item.state = 'failed'
        item.error = 'Action interrupted before it reached this message.'
      }
      repo.saveCleanBatch(runId, batch)
      repo.retakeClean(accountId, runId, unsent.map((item) => item.messageId))
    }
    if (batch.items.some((item) => item.state === 'confirmed'))
      sweepDone(repo, runId, batch, batch.undoOf ? RESTORE : ARCHIVE)
  }
  return repo.cleanBatches(accountId, runId)
}
// A compensation that never reached Gmail: its unsent messages wait for Undo to reach them again.
function sweepCancel(repo: SweepRepo, runId: string, operation: MailOperation) {
  for (const item of operation.items) if (item.state === 'queued') item.state = 'cancelled'
  operation.state = 'cancelled'
  repo.saveCleanBatch(runId, operation)
}
// Records a batch or compensation as it stands: the cache shows its change for every message done,
// and the run's messages say what became of each, in one transaction. A batch's failed message
// fails; a compensation's stays archived for Undo again, unless a later change placed it or it was
// deleted (kept). `retaken` ones wait for a later batch.
function sweepDone(repo: SweepRepo, runId: string, operation: MailOperation, delta: LabelDelta, retaken = new Set<string>()) {
  for (const item of operation.items) if (item.state === 'confirmed') item.state = 'reconciled'
  operation.state = operation.items.some((item) => item.state === 'uncertain') ? 'uncertain' : 'reconciled'
  const done = operation.items.filter(itemDone)
  const changes = (item: OperationItem) => !!(item.delta.add.length || item.delta.remove.length)
  const failed = operation.items.filter((item) => item.state === 'failed' && !retaken.has(item.messageId))
  const undo = !!operation.undoOf
  repo.cleanSettled(
    runId,
    operation,
    // A message archived already shows archived too; Undo gives back only what it changed.
    undo ? done.filter(changes) : done,
    delta,
    [
      [done.filter(changes).map((item) => item.messageId), undo ? 'restored' : 'archived'],
      [done.filter((item) => !changes(item)).map((item) => item.messageId), 'unchanged'],
      [failed.filter((item) => !undo || keptItem(item)).map((item) => item.messageId), undo ? 'kept' : 'failed'],
      [undo ? failed.filter((item) => !keptItem(item)).map((item) => item.messageId) : [], 'archived']
    ]
  )
}
export class MailOperations {
  constructor(
    private repo: MailRepository,
    private gmail: Gmail,
    private accountId: string,
    private failure?: (failure: ReturnType<typeof publicError>) => void,
    private safety?: MailBulkSafety
  ) {}
  private save(operation: MailOperation) {
    this.repo.saveOperation(operation)
    return operation
  }
  list() {
    return [
      ...new Map(
        [
          ...this.repo.operations(this.accountId),
          ...this.repo.unresolvedOperations(this.accountId)
        ].map((operation) => [operation.id, operation])
      ).values()
    ]
  }
  private get(id: string) {
    const operation = this.repo.operation(this.accountId, id)
    if (!operation) throw new AppError('invalid', 'Action is no longer available for this account.')
    return operation
  }
  // A queued action owns its label on its messages until it replays: another one for the same
  // label waits. A read the window queued by itself (`silent`, a conversation staying on screen
  // offline) owns nothing: the next action on that label supersedes it, and it is cancelled
  // through `cancel`, so it never replays on reconnect.
  private assertQueueTargets(operation: Pick<MailOperation, 'id' | 'action' | 'items'>) {
    const target = (action: MailAction) =>
      action === 'archive' ? 'INBOX' : ['read', 'unread'].includes(action) ? 'UNREAD' : 'STARRED'
    const label = target(operation.action)
    const ids = new Set(operation.items.map((item) => item.messageId))
    const owners = this.repo
      .unresolvedOperations(this.accountId)
      .filter(
        (value) =>
          value.id !== operation.id &&
          value.replayOnReconnect &&
          target(value.action) === label &&
          value.items.some(
            (item) =>
              ids.has(item.messageId) && ['queued', 'submitting', 'uncertain'].includes(item.state)
          )
      )
    if (owners.some((value) => !silentPreview(value)))
      throw new AppError(
        'busy',
        'An earlier action on this mail has not finished. Cancel it or check it again first.'
      )
    for (const value of owners) this.cancel(value.id)
  }
  cancel(id: string) {
    const original = this.get(id)
    if (original.state === 'cancelled') return original
    if (
      original.state !== 'queued' ||
      original.undoOf ||
      original.undoneBy ||
      original.items.some(
        (item) =>
          item.state !== 'queued' ||
          item.preflightHistory ||
          item.confirmedResponse ||
          item.confirmedHistory ||
          item.undoable
      )
    )
      throw new AppError('invalid', 'Only an unsubmitted preview can be cancelled.')
    // Save a new value so a failed durable write cannot mutate the caller's intent.
    const cancelled = structuredClone(original)
    cancelled.state = 'cancelled'
    for (const item of cancelled.items) item.state = 'cancelled'
    return this.save(cancelled)
  }
  assertActive(id: string) {
    if (this.get(id).state === 'cancelled')
      throw new AppError('invalid', 'This action was cancelled.')
  }
  async prepare(
    threadIds: string[],
    action: MailAction,
    labelId?: string,
    onlyMessageIds?: string[],
    offline = false,
    group?: MailOperation['group'],
    safety?: MailBulkSafety,
    // A read the window makes by itself (MailOperation.silent).
    silent = false,
    // A change Volplane makes on its own (MailOperation.automatic).
    automatic = false
  ) {
    if (offline && !['archive', 'read', 'unread', 'star', 'unstar'].includes(action))
      throw new AppError(
        'offline',
        'Only archive, read/unread and star actions can be queued offline.'
      )
    // The user's own actions have their queue; reads the window queues by itself never take a
    // place in it (`makeRoom`).
    if (offline && !silent && this.queuedOffline(false).length >= QUEUE_LIMIT)
      throw new AppError('busy', 'The offline queue is full. Reconnect or cancel an action first.')
    const ids = [...new Set(threadIds)]
    // Freeze before any provider await. New arrivals NEVER expand the affected set.
    const frozen = ids.map((id) => {
      const thread = this.repo.thread(this.accountId, id)
      if (!thread) throw new AppError('invalid', 'Conversation is no longer available.')
      return {
        id,
        messageIds: thread.messages
          .map((message) => message.id)
          .filter((id) => !onlyMessageIds || onlyMessageIds.includes(id)),
        drafts: new Set(thread.messages.filter((message) => message.labels.includes('DRAFT')).map((message) => message.id))
      }
    })
    if (frozen.reduce((sum, thread) => sum + thread.messageIds.length, 0) > OPERATION_LIMIT.messages)
      throw new AppError('invalid', `Select at most ${OPERATION_LIMIT.messages} messages.`)
    if (['move', 'applyLabel', 'removeLabel'].includes(action)) {
      const label = (await this.gmail.labels()).find(
        (label) => label.id === labelId && label.type === 'user'
      )
      if (!label) throw new AppError('invalid', 'Choose an existing personal label.')
    }
    const operation: MailOperation = {
      id: randomUUID(),
      accountId: this.accountId,
      action,
      labelId: labelId ?? null,
      createdAt: Date.now(),
      state: 'queued',
      inboxThreadIds: this.repo.inboxIds(this.accountId, ids),
      items: [],
      undoneBy: null,
      undoOf: null,
      ...(offline ? { queuedHistory: this.repo.state(this.accountId).cursor } : {}),
      ...(group ? { group } : {}),
      ...(silent && action === 'read' ? { silent: true } : {}),
      ...(automatic ? { automatic: true } : {})
    }
    // The frozen conversations can be read together. Safety checks, cache writes and journal
    // construction stay in target order; no mailbox change starts until preparation finishes.
    const currentThreads = offline
      ? frozen.map((thread) => this.repo.thread(this.accountId, thread.id)!)
      : await mapConcurrent(frozen, 4, (thread) => this.gmail.thread(thread.id, 'metadata'))
    for (const [index, thread] of frozen.entries()) {
      const current = currentThreads[index]!
      if (!offline) await (safety ?? this.safety)?.(current, 'prepare')
      if (!offline) this.repo.cacheAction(this.accountId, [current])
      // A draft in a conversation belongs to the draft owner: an action on the conversation leaves
      // it as it is. Only a conversation of drafts alone (one moved to Trash, say) is acted on
      // whole, so Remove from Trash or Star still reach it.
      const draftsOnly = current.messages.every((message) => message.labels.includes('DRAFT'))
      for (const messageId of thread.messageIds) {
        const message = current.messages.find((message) => message.id === messageId)
        if (!message) {
          // A draft sent or discarded since it was cached is no part of the action.
          if (thread.drafts.has(messageId)) continue
          throw new AppError('invalid', 'Message changed. Select the conversation again.')
        }
        if (message.labels.includes('DRAFT') && !draftsOnly) continue
        operation.items.push({
          threadId: thread.id,
          messageId,
          before: message.labels,
          delta: messageDelta(message.labels, action, labelId),
          state: 'queued',
          confirmedHistory: null,
          error: null,
          undoable: false
        })
      }
    }
    if (!operation.items.length) throw new AppError('invalid', 'Conversation is no longer available.')
    if (offline) this.assertQueueTargets(operation)
    return this.save(operation)
  }
  queue(id: string) {
    const operation = this.get(id)
    if (operation.state !== 'queued' || operation.undoOf || operation.queuedHistory === undefined)
      throw new AppError('invalid', 'Prepare an offline action before queuing it.')
    if (operation.replayOnReconnect) return operation
    // Reads it supersedes go first, then its place in the queue.
    this.assertQueueTargets(operation)
    this.makeRoom(!!operation.silent)
    operation.replayOnReconnect = true
    return this.save(operation)
  }
  // The offline actions waiting to replay on reconnect: the user's own, or the reads the window
  // queued by itself (`silent`).
  private queuedOffline(silent: boolean) {
    return this.list().filter(
      (value) => value.replayOnReconnect && value.state === 'queued' && !!value.silent === silent
    )
  }
  // A place in the offline queue. The user's actions have QUEUE_LIMIT of them; reads the window
  // queued by itself have SILENT_LIMIT of their own, and the oldest of those still unsubmitted
  // gives way to the newest (cancelled, so it never replays) rather than refuse a read nobody
  // asked for.
  private makeRoom(silent: boolean) {
    const queued = this.queuedOffline(silent)
    if (queued.length < (silent ? SILENT_LIMIT : QUEUE_LIMIT)) return
    // The journal lists the newest first: the oldest is the earliest made, then the last listed.
    const oldest = silent
      ? queued
          .map((value, index) => ({ value, index }))
          .filter(({ value }) => silentPreview(value))
          .sort((a, b) => a.value.createdAt - b.value.createdAt || b.index - a.index)[0]?.value
      : undefined
    if (!oldest)
      throw new AppError('busy', 'The offline queue is full. Reconnect or cancel an action first.')
    this.cancel(oldest.id)
  }
  async execute(id: string) {
    await this.submit(id)
    return this.reconcile(id)
  }
  // An action on several conversations (a selection, or an approved Volplane AI card): consecutive
  // operations within OPERATION_LIMIT, one group in the journal. Each batch is prepared against the
  // confirmed result of the one before. The first batch that cannot be prepared, or that leaves any
  // message failed, uncertain or unsubmitted (even one a reconcile later found changed), stops the
  // rest, which are never submitted. Offline, one batch can wait for Gmail to reconnect; more
  // would replay without this stop, so they are refused. Conversations no longer downloaded are
  // left out.
  async bulk(
    threadIds: string[],
    action: MailAction,
    labelId?: string,
    offline = false,
    safety?: MailBulkSafety,
    // A change Volplane makes on its own (automatic cleanup): every batch is marked so.
    automatic = false
  ): Promise<MailBulk> {
    const ids = [...new Set(threadIds)]
    const sizes = new Map<string, number>()
    for (const id of ids) {
      const thread = this.repo.thread(this.accountId, id)
      if (thread) sizes.set(id, thread.messages.length)
    }
    const batches = operationBatches(
      ids.filter((id) => sizes.has(id)),
      (id) => sizes.get(id)!
    )
    if (offline && batches.length > 1)
      throw new AppError(
        'offline',
        `Reconnect to change more than ${OPERATION_LIMIT.threads} conversations at once.`
      )
    const group = randomUUID()
    const operations: MailOperation[] = []
    let error: string | null = null
    for (const [index, batch] of batches.entries()) {
      let prepared: MailOperation | null = null,
        submitted: MailOperation | null = null
      try {
        prepared = await this.prepare(
          batch,
          action,
          labelId,
          undefined,
          offline,
          { id: group, index },
          safety,
          false,
          automatic
        )
        if (offline) {
          operations.push(this.queue(prepared.id))
          break
        }
        submitted = await this.submit(prepared.id, safety)
        operations.push(await this.reconcile(prepared.id))
      } catch (failure) {
        error = publicError(failure).message
        if (submitted) {
          // Submitted, then its reconcile failed: it counts as the journal holds it.
          const saved = this.repo.operation(this.accountId, submitted.id)
          if (saved) operations.push(saved)
        } else if (prepared)
          try {
            // Prepared but never sent: the preview goes, so nothing waits to be submitted.
            this.cancel(prepared.id)
          } catch {
            const saved = this.repo.operation(this.accountId, prepared.id)
            if (saved) operations.push(saved)
          }
        break
      }
      const done = operations.at(-1)!
      if (!submitted!.items.every(itemDone) || !done.items.every(itemDone)) {
        error =
          done.items.find((item) => item.error && !itemDone(item))?.error ??
          submitted.items.find((item) => item.error)?.error ??
          null
        break
      }
    }
    const outcomes = conversationOutcomes(operations)
    const count = (outcome: ConversationOutcome) =>
      [...outcomes.values()].filter((value) => value === outcome).length
    return {
      group,
      operations,
      conversations: ids.length,
      applied: count('applied'),
      failed: count('failed'),
      // Batches never prepared, and the one whose preparation failed, sent nothing.
      unsubmitted: sizes.size - outcomes.size + count('unsubmitted'),
      queued: count('queued'),
      missing: ids.length - sizes.size,
      error
    }
  }
  // Sends each queued message's change to Gmail; the operation as submitted, before reconciling.
  private async submit(id: string, safety?: MailBulkSafety) {
    const operation = this.get(id)
    if (
      operation.state !== 'queued' ||
      (!operation.replayOnReconnect && operation.createdAt < Date.now() - 600000)
    )
      throw new AppError(
        'invalid',
        'Preview expired or was already submitted. Prepare a new action.'
      )
    operation.state = 'submitting'
    this.save(operation)
    for (const item of operation.items) {
      if (item.state !== 'queued') continue
      let submitted = false
      let safetyThread: Thread | undefined
      const safetyGuard = safety ?? this.safety
      // Nothing to send for this message, whatever its labels are now: most of a long conversation
      // when one message in it is read or archived. No request, and none of the quota other mail needs.
      // Written with the next save, which comes before anything is sent.
      if (!operation.undoOf && !safetyGuard && !item.delta.add.length && !item.delta.remove.length) {
        item.state = 'reconciled'
        continue
      }
      try {
        // Message history can be old even after a fresh read. Capture a current
        // mailbox boundary before the final per-message preflight, never after POST.
        const prewrite = await this.gmail.profile()
        const current = await this.gmail.messageLabels(item.messageId)
        if (current.threadId !== item.threadId)
          throw new AppError('invalid', 'Message membership changed.')
        if (safetyGuard) {
          safetyThread = await this.gmail.thread(item.threadId, 'metadata')
          const latestMessage = safetyThread.messages.find((message) => message.id === item.messageId)
          if (!latestMessage) throw new AppError('cancelled', 'Message changed during automatic cleanup.')
          await safetyGuard(safetyThread, 'submit', { id: item.messageId, threadId: current.threadId, labels: current.labelIds })
        }
        if (operation.replayOnReconnect) {
          if (!operation.queuedHistory)
            throw new AppError(
              'busy',
              'Offline action has no history baseline. Review current labels and prepare it again.'
            )
          const touched = await this.gmail.touchedLabels(item.messageId, operation.queuedHistory)
          const targets = [...item.delta.add, ...item.delta.remove]
          if (targets.some((label) => touched.includes(label)))
            throw new AppError(
              'busy',
              'Concurrent changes to these labels were preserved. Review and prepare the action again.'
            )
          // Other labels belong to Gmail and are never replaced by a cached set.
          if (matches(current.labelIds, item.delta)) {
            item.state = 'reconciled'
            this.save(operation)
            continue
          }
        }
        if (operation.undoOf) {
          const original = this.repo
            .operation(this.accountId, operation.undoOf)
            ?.items.find((original) => original.messageId === item.messageId)
          if (!original || !revertible(original))
            throw new AppError('invalid', 'Undo history is unavailable.')
          // A change Gmail confirmed without a history boundary has no history to check: the
          // label check below alone reverts each label only while it still shows the change.
          if (original.confirmedHistory) {
            const touched = await this.gmail.touchedLabels(
              item.messageId,
              original.confirmedHistory
            )
            const conflicted = [...item.delta.add, ...item.delta.remove].filter((label) =>
              touched.includes(label)
            )
            item.delta = {
              add: item.delta.add.filter((label) => !conflicted.includes(label)),
              remove: item.delta.remove.filter((label) => !conflicted.includes(label))
            }
            if (conflicted.length) {
              item.preserved = [...new Set([...(item.preserved ?? []), ...conflicted])]
              item.error = `Concurrent change preserved: ${item.preserved.join(', ')}.`
            }
            this.save(operation)
            if (!item.delta.add.length && !item.delta.remove.length)
              throw new AppError('busy', item.error ?? 'No applicable labels to undo.')
          }
        }
        if (
          item.delta.add.some((label) => current.labelIds.includes(label)) ||
          item.delta.remove.some((label) => !current.labelIds.includes(label))
        )
          throw new AppError('busy', 'Labels changed since the preview. Select again.')
        if (!item.delta.add.length && !item.delta.remove.length) {
          item.state = 'reconciled'
          this.save(operation)
          continue
        }
        const result = await this.gmail.modifyMessage(item.messageId, item.delta, () => {
          item.preflightHistory = prewrite.historyId
          item.state = 'submitting'
          this.save(operation)
          submitted = true
        })
        if (result.threadId !== item.threadId || !matches(result.labelIds, item.delta))
          throw new AppError('uncertain', 'Gmail returned a different result. Check again.')
        if (safetyGuard && safetyThread)
          await safetyGuard(safetyThread, 'applied', { id: item.messageId, threadId: result.threadId, labels: current.labelIds })
        item.state = 'confirmed'
        item.confirmedResponse = true
        item.confirmedHistory = result.historyId ?? null
        item.undoable = !!result.historyId
        this.save(operation)
        if (!result.historyId) {
          try {
            item.confirmedHistory = await this.gmail.mutationCheckpoint(
              item.messageId,
              item.preflightHistory!,
              item.delta
            )
            item.undoable = true
          } catch (error) {
            // A successful response remains confirmed when its Undo provenance
            // cannot be established. Never turn this into a mutation retry.
            const failure = publicError(error)
            item.error = failure.message
            this.failure?.(failure)
          }
          this.save(operation)
        }
      } catch (error) {
        const failure = publicError(error)
        item.state =
          submitted &&
          (!(error instanceof AppError) ||
            ['uncertain', 'cancelled', 'offline'].includes(failure.code))
            ? 'uncertain'
            : 'failed'
        item.error = failure.message
        this.failure?.(failure)
        this.save(operation)
        if (
          item.state === 'uncertain' ||
          ['cancelled', 'expired', 'offline', 'unauthorized'].includes(failure.code) ||
          (failure.code === 'provider' &&
            (!(error instanceof GmailMutationRejected) || ![400, 404].includes(error.status)))
        ) {
          for (const remaining of operation.items)
            if (remaining.state === 'queued')
              remaining.error = 'Not sent to Gmail. Check the earlier messages again before continuing.'
          this.save(operation)
          break
        }
      }
    }
    operation.state = operation.items.some((item) => item.state === 'uncertain')
      ? 'uncertain'
      : 'confirmed'
    return structuredClone(this.save(operation))
  }
  async reconcile(id: string) {
    const operation = this.get(id)
    if (operation.state === 'cancelled') return operation
    if (operation.state === 'queued') return operation
    const threads = [...new Set(operation.items.map((item) => item.threadId))]
    const observed = await mapConcurrent(threads, 4, async (id) => {
      try {
        return { thread: await this.gmail.thread(id, 'metadata') }
      } catch (error) {
        // One failed observation never prevents successful siblings from being reconciled.
        return { error }
      }
    })
    for (const [index, id] of threads.entries()) {
      const beforeReconcile = structuredClone(operation.items)
      try {
        const read = observed[index]!
        if ('error' in read) throw read.error
        const thread = read.thread
        for (const item of operation.items.filter((item) => item.threadId === id)) {
          const message = thread.messages.find((message) => message.id === item.messageId)
          if (!message) {
            item.error = 'Message is no longer available.'
            item.undoable = false
            continue
          }
          if (
            ['confirmed', 'reconciled'].includes(item.state) &&
            item.confirmedResponse &&
            item.preflightHistory &&
            !item.confirmedHistory
          ) {
            try {
              item.confirmedHistory = await this.gmail.mutationCheckpoint(
                item.messageId,
                item.preflightHistory,
                item.delta
              )
              item.undoable = true
              item.error = null
            } catch (error) {
              item.error = publicError(error).message
            }
          }
          if (item.state === 'confirmed') item.state = 'reconciled'
          if (item.state === 'uncertain') {
            // An observed desired state proves current labels, not who changed them.
            if (matches(message.labels, item.delta)) {
              item.state = 'reconciled'
              item.error =
                'Desired labels observed; interrupted action cannot be undone automatically.'
            } else
              item.error =
                'Delivery of this action remains uncertain. Review current labels before preparing a new action.'
            item.undoable = false
          }
        }
        this.repo.cacheAction(this.accountId, [thread], operation)
      } catch (error) {
        operation.items = beforeReconcile
        for (const item of operation.items.filter((item) => item.threadId === id))
          item.error = publicError(error).message
      }
      this.save(operation)
    }
    operation.state = operation.items.some((item) => item.state === 'uncertain')
      ? 'uncertain'
      : operation.items.some((item) => item.state === 'confirmed')
        ? 'confirmed'
        : 'reconciled'
    return this.save(operation)
  }
  async retry(id: string, labelId?: string) {
    const original = this.get(id)
    if (original.state === 'queued' && original.replayOnReconnect)
      throw new AppError('invalid', 'This action is already queued. Cancel it or reconnect.')
    if (original.state === 'cancelled') throw new AppError('invalid', 'This action was cancelled.')
    if (original.undoOf)
      throw new AppError('invalid', 'Review labels before preparing a new action.')
    if (original.items.some((item) => item.state === 'uncertain'))
      throw new AppError(
        'uncertain',
        'Check the unconfirmed messages again before retrying the rest.'
      )
    const failed = original.items.filter(
      (item) => item.state === 'failed' || item.state === 'queued'
    )
    if (!failed.length)
      throw new AppError(
        'invalid',
        'There is nothing to retry. Check unconfirmed messages again first.'
      )
    return this.prepare(
      [...new Set(failed.map((item) => item.threadId))],
      original.action,
      labelId ?? original.labelId ?? undefined,
      failed.map((item) => item.messageId)
    )
  }
  // Undoes an action, or what is left of undoing it. Undo of any batch of a bulk action undoes
  // every batch together, newest first, as one new group of compensations. Each reverts the messages
  // of its batch that Gmail confirmed changing and no earlier Undo reverted, so Undo again retries
  // what failed and reaches what an earlier Undo stopped before. It stops at a compensation left
  // uncertain or unsubmitted. The result counts the whole action by conversation: undone
  // (`applied`), failed and needing review (labels changed since and left as they are included,
  // named in `error`), and not undone yet (`unsubmitted`).
  async undo(id: string): Promise<MailBulk> {
    const original = this.get(id)
    if (original.state === 'cancelled') throw new AppError('invalid', 'This action was cancelled.')
    const batches = (
      original.group ? this.repo.operationGroup(this.accountId, original.group.id) : [original]
    )
      .filter((value) => value.state !== 'cancelled')
      .sort((a, b) => (b.group?.index ?? 0) - (a.group?.index ?? 0))
    const earlier = this.repo.compensations(
      this.accountId,
      batches.map((value) => value.id)
    )
    const plans = batches.flatMap((batch) => {
      const items = undoPending(batch, earlier)
      return items.length ? [{ batch, items }] : []
    })
    // Changes Gmail never confirmed are reported, never reverted.
    const unconfirmed = batches.flatMap((value) => value.items).filter(unconfirmedChange)
    if (!plans.length) {
      // Labels an earlier Undo left as changed since still need review; the rest is never redone.
      const kept = await this.preservedNote(earlier)
      throw new AppError(
        'invalid',
        kept
          ? `Nothing more can be undone. ${kept}`
          : batches.some((value) => value.undoneBy)
            ? 'This action was already undone.'
            : (unconfirmed.find((item) => item.error)?.error ??
              'No confirmed changes can be undone.')
      )
    }
    const group = randomUUID()
    const made: MailOperation[] = []
    let error: string | null = null
    for (const [index, { batch, items }] of plans.entries()) {
      let compensation: MailOperation | null = null
      try {
        compensation = await this.compensate(batch, items, { id: group, index })
        made.push(await this.execute(compensation.id))
      } catch (failure) {
        error = publicError(failure).message
        const saved = compensation && this.repo.operation(this.accountId, compensation.id)
        if (saved) made.push(saved)
        break
      }
      if (made.at(-1)!.items.some((item) => item.state === 'uncertain' || item.state === 'queued'))
        break
    }
    const outcomes = undoOutcomes(batches, [...earlier, ...made])
    const count = (outcome: UndoOutcome) =>
      [...outcomes.values()].filter((value) => value === outcome).length
    const reason =
      error ??
      made.flatMap((value) => value.items).find((item) => item.error && !itemDone(item))?.error ??
      unconfirmed.find((item) => item.error)?.error ??
      null
    const kept = await this.preservedNote([...earlier, ...made])
    return {
      group,
      operations: made,
      conversations: outcomes.size,
      applied: count('undone'),
      failed: count('failed'),
      unsubmitted: count('remaining'),
      queued: 0,
      missing: 0,
      error: [reason, kept].filter(Boolean).join(' ') || null
    }
  }
  // Names the labels Undo left as they are because they changed since the action (a conversation
  // otherwise reverted, counted as needing review), by their Gmail names where Gmail lists them.
  private async preservedNote(compensations: MailOperation[]) {
    const ids = [
      ...new Set(
        compensations
          .flatMap((value) => value.items)
          .filter(partlyUndone)
          .flatMap((item) => item.preserved ?? [])
      )
    ]
    if (!ids.length) return null
    let names = new Map<string, string>()
    try {
      names = new Map((await this.gmail.labels()).map((label) => [label.id, label.name]))
    } catch {
      // Named by ID when Gmail's labels cannot be read.
    }
    return `Concurrent change preserved: ${ids.map((id) => names.get(id) ?? id).join(', ')}.`
  }
  // Writes the compensation that reverts `items` of `original`, bound to it before it runs, so a
  // crash can never leave two undos of one change.
  private async compensate(
    original: MailOperation,
    items: OperationItem[],
    group: NonNullable<MailOperation['group']>
  ) {
    const { group: _batch, ...rest } = original
    const operation: MailOperation = {
      ...rest,
      // Compensation has its own confirmed-history guard in `submit`. The original
      // offline baseline includes our successful change and is not its origin.
      replayOnReconnect: false,
      queuedHistory: undefined,
      id: randomUUID(),
      createdAt: Date.now(),
      state: 'queued',
      items: [],
      undoOf: original.id,
      undoneBy: null,
      group
    }
    for (const item of items) {
      const next = {
        ...item,
        state: 'queued' as const,
        error: null as string | null,
        confirmedHistory: null,
        preflightHistory: undefined,
        confirmedResponse: undefined,
        undoable: false,
        preserved: undefined as string[] | undefined
      }
      try {
        const current = await this.gmail.messageLabels(item.messageId)
        const inverse = inverseDelta(item.delta, current.labelIds, [])
        next.before = current.labelIds
        next.delta = { add: inverse.add, remove: inverse.remove }
        if (inverse.conflicts.length) {
          next.preserved = inverse.conflicts
          next.error = `Concurrent change preserved: ${inverse.conflicts.join(', ')}.`
        }
        if (!next.delta.add.length && !next.delta.remove.length)
          next.state = 'failed' as typeof next.state
      } catch (error) {
        next.state = 'failed' as typeof next.state
        next.delta = { add: [], remove: [] }
        next.error = 'Mail history unavailable. Undo cannot safely restore these labels.'
      }
      operation.items.push(next)
    }
    original.undoneBy = operation.id
    this.repo.saveUndo(original, operation)
    return operation
  }

  // Clean start's next step for a run (src/main/mail/clean.ts): a batch Gmail may have received
  // without answering (a lost response, a quit) is settled first from history; otherwise the next
  // whole conversations, up to SWEEP_LIMIT messages, are journaled and archived with one
  // `messages.batchModify`. History then says which messages that call changed (`confirmedHistory`,
  // what Undo reverts); one archived already meanwhile was not changed, and Undo leaves it. The
  // cache shows the change at once, and the run's messages record what became of them. Answers
  // the batch, or null when no message is left. Throws only when nothing reached Gmail, with the
  // batch's messages given back to be taken again.
  // `proceed` is asked again right before the call: false (the run was cancelled meanwhile) gives
  // the batch back unsent.
  async sweepNext(runId: string, proceed: () => boolean = () => true): Promise<MailOperation | null> {
    const batches = this.sweepRecover(runId)
    const open = batches.find(
      (batch) => !batch.undoOf && batch.items.some((item) => item.state === 'uncertain' || item.state === 'submitting')
    )
    if (open) return this.sweepSettle(runId, open, ARCHIVE)
    const taken = this.repo.cleanTake(this.accountId, runId, SWEEP_LIMIT)
    if (!taken.length) return null
    const index = Math.max(-1, ...batches.filter((batch) => !batch.undoOf).map((batch) => batch.group!.index)) + 1
    const operation: MailOperation = {
      id: randomUUID(),
      accountId: this.accountId,
      action: 'archive',
      labelId: null,
      createdAt: Date.now(),
      state: 'queued',
      inboxThreadIds: [...new Set(taken.map((item) => item.threadId))],
      items: taken.map(({ messageId, threadId }) => ({
        threadId,
        messageId,
        // Listed in the Inbox; its other labels are Gmail's, and this change never reads them.
        before: ['INBOX'],
        delta: ARCHIVE,
        state: 'queued',
        confirmedHistory: null,
        error: null,
        undoable: false
      })),
      undoneBy: null,
      undoOf: null,
      group: { id: runId, index }
    }
    this.repo.saveCleanBatch(runId, operation, true)
    return this.sweepSubmit(runId, operation, ARCHIVE, proceed)
  }
  // Undo's next step for a run (one Undo is `group`): the newest batch with messages still to
  // revert (`undoPending`) that this Undo hasn't reached yet gets a compensation that gives each
  // its Inbox back with one `messages.batchModify`, unless history shows its Inbox, Trash or Spam
  // changed since the run archived it, or it was deleted: those stay as they are and need review.
  // A message the run didn't change is left alone, and one whose change Gmail never confirmed is
  // never reverted (it needs review). Undo again reaches what failed or was never reached. A
  // compensation left uncertain is settled first. Null when nothing is left.
  async sweepUndoNext(
    runId: string,
    group: string,
    history: LabelHistory,
    proceed: () => boolean = () => true
  ): Promise<MailOperation | null> {
    const all = this.sweepRecover(runId)
    const compensations = all.filter((batch) => batch.undoOf)
    const open = compensations.find((batch) =>
      batch.state !== 'cancelled' &&
      batch.items.some((item) => item.state === 'uncertain' || item.state === 'submitting')
    )
    if (open) return this.sweepSettle(runId, open, RESTORE)
    const originals = all.filter((batch) => !batch.undoOf).sort((a, b) => b.group!.index - a.group!.index)
    const unconfirmed = originals.flatMap((batch) => batch.items).filter(unconfirmedChange)
    if (unconfirmed.length) this.repo.markClean(this.accountId, runId, unconfirmed.map((item) => item.messageId), 'kept')
    const next = originals
      .filter(
        (batch) =>
          !compensations.some((value) => value.undoOf === batch.id && value.group?.id === group && value.state !== 'cancelled')
      )
      .map((batch) => ({ batch, items: undoPending(batch, compensations) }))
      .find(({ items }) => items.length)
    if (!next) return null
    await history.read(this.gmail)
    if (!proceed()) throw new AppError('cancelled', 'Undo was stopped.')
    const { batch, items } = next
    const operation: MailOperation = {
      ...batch,
      id: randomUUID(),
      action: 'inbox',
      createdAt: Date.now(),
      state: 'queued',
      items: [],
      undoOf: batch.id,
      undoneBy: null,
      group: { id: group, index: compensations.filter((value) => value.group?.id === group).length }
    }
    for (const item of items) {
      const next: OperationItem = {
        threadId: item.threadId,
        messageId: item.messageId,
        before: [],
        delta: RESTORE,
        state: 'queued',
        error: null,
        confirmedHistory: null,
        undoable: false
      }
      const boundary = item.confirmedHistory
        ? historyAt(item.confirmedHistory)
        : madeChange(history, item, ARCHIVE)?.at
      const later = boundary === undefined ? [] : history.after(item.messageId, boundary)
      const placed = PLACED.filter((label) =>
        later.some((event) => event.added.includes(label) || event.removed.includes(label))
      )
      if (boundary === undefined) {
        // History shows no change the run made: it was archived already.
        next.delta = { add: [], remove: [] }
        next.state = 'reconciled'
      } else if (later.some((event) => event.deleted)) {
        next.delta = { add: [], remove: [] }
        next.state = 'failed'
        next.error = GONE
      } else if (placed.length) {
        next.delta = { add: [], remove: [] }
        next.state = 'failed'
        next.preserved = placed
        next.error = `Concurrent change preserved: ${placed.join(', ')}.`
      }
      operation.items.push(next)
    }
    batch.undoneBy = operation.id
    this.repo.saveCleanBatch(runId, batch)
    this.repo.saveCleanBatch(runId, operation)
    return this.sweepSubmit(runId, operation, RESTORE, proceed)
  }
  private sweepRecover(runId: string) {
    return recoverSweep(this.repo, this.accountId, runId)
  }
  private sweepCancel(runId: string, operation: MailOperation) {
    sweepCancel(this.repo, runId, operation)
  }
  // Sends a Clean start batch or compensation as one `messages.batchModify`, then records what it
  // did. Nothing sent (the boundary read or the call never started) throws: a batch's messages are
  // given back, a compensation's fail for Undo again. A refusal fails them; a lost response leaves
  // them uncertain for the next step to settle from history.
  private async sweepSubmit(runId: string, operation: MailOperation, delta: LabelDelta, proceed: () => boolean) {
    const live = operation.items.filter((item) => item.state === 'queued')
    operation.state = 'submitting'
    this.repo.saveCleanBatch(runId, operation)
    let submitted = false
    try {
      if (live.length) {
        const prewrite = (await this.gmail.profile()).historyId
        // Cancel or Undo may have come while the boundary was read, or while the call waited in
        // the quota lane for its units and credentials: asked last at the call's own start, before
        // anything is marked sent, so a stopped batch goes back unsent.
        if (!proceed()) throw new AppError('cancelled', 'Archiving was stopped.')
        await this.gmail.batchModify(
          live.map((item) => item.messageId),
          delta,
          () => {
            if (!proceed()) throw new AppError('cancelled', 'Archiving was stopped.')
            for (const item of live) {
              item.preflightHistory = prewrite
              item.state = 'submitting'
            }
            this.repo.saveCleanBatch(runId, operation)
            submitted = true
          }
        )
      }
    } catch (error) {
      const failure = publicError(error)
      this.failure?.(failure)
      if (!submitted) {
        if (operation.undoOf) this.sweepCancel(runId, operation)
        else this.repo.releaseCleanBatch(this.accountId, runId, operation.id)
        throw error
      }
      // Gmail refused the call: nothing changed. Anything else may have landed.
      const refused = error instanceof GmailMutationRejected
      for (const item of live) {
        item.state = refused ? 'failed' : 'uncertain'
        item.error = failure.message
      }
      this.sweepDone(runId, operation, delta)
      return structuredClone(operation)
    }
    for (const item of live) {
      item.state = 'confirmed'
      item.confirmedResponse = true
    }
    this.repo.saveCleanBatch(runId, operation)
    // Which messages the call changed, and when: Undo reverts those, from there.
    if (!operation.undoOf && live.length)
      try {
        const history = new LabelHistory(new Set(live.map((item) => item.messageId)), live[0]!.preflightHistory!)
        await history.read(this.gmail)
        for (const item of live) {
          const change = madeChange(history, item, delta)
          if (change) {
            item.confirmedHistory = String(change.at)
            item.undoable = true
          } else {
            // Archived already when the call reached it: nothing of the run's to undo.
            item.delta = { add: [], remove: [] }
            item.state = 'reconciled'
            delete item.confirmedResponse
          }
        }
      } catch {
        // Undo reads the same history from the batch's boundary instead.
      }
    this.sweepDone(runId, operation, delta)
    return structuredClone(operation)
  }
  // Settles a batch or compensation Gmail may have received without answering, from history since
  // its boundary: a change history shows counts as made (never reverted automatically, as for any
  // interrupted action); one it doesn't show was not made, and its messages are taken again by a
  // later batch (a compensation's, by Undo again).
  private async sweepSettle(runId: string, operation: MailOperation, delta: LabelDelta) {
    const open = operation.items.filter((item) => item.state === 'uncertain' || item.state === 'submitting')
    const boundary = open.find((item) => item.preflightHistory)?.preflightHistory
    const again: string[] = []
    const history = boundary ? new LabelHistory(new Set(open.map((item) => item.messageId)), boundary) : null
    if (history) await history.read(this.gmail)
    for (const item of open)
      if (history && madeChange(history, item, delta)) {
        item.state = 'reconciled'
        item.error = 'Desired labels observed; interrupted action cannot be undone automatically.'
        item.undoable = false
      } else {
        item.state = 'failed'
        item.error = 'Gmail did not make this change.'
        again.push(item.messageId)
      }
    if (again.length && !operation.undoOf) this.repo.retakeClean(this.accountId, runId, again)
    this.sweepDone(runId, operation, delta, new Set(again))
    return structuredClone(operation)
  }
  // Records a batch as it stands: the cache shows its change for every message done, and the
  // run's messages say what became of each (`retaken` ones wait for a later batch), in one
  // transaction.
  private sweepDone(runId: string, operation: MailOperation, delta: LabelDelta, retaken = new Set<string>()) {
    sweepDone(this.repo, runId, operation, delta, retaken)
  }
}

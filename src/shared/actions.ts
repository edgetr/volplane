import type { MailAction, LabelDelta, MailOperation, OperationItem } from './contracts'

// The Gmail label change each mailbox action makes; main applies it, the UI predicts it.
export function actionDelta(before: string[], action: MailAction, labelId?: string): LabelDelta {
  const wanted: LabelDelta = { add: [], remove: [] }
  switch (action) {
    case 'archive':
      wanted.remove = ['INBOX']
      break
    // Back to the Inbox from the archive.
    case 'inbox':
      wanted.add = ['INBOX']
      break
    case 'read':
      wanted.remove = ['UNREAD']
      break
    case 'unread':
      wanted.add = ['UNREAD']
      break
    case 'star':
      wanted.add = ['STARRED']
      break
    case 'unstar':
      wanted.remove = ['STARRED']
      break
    case 'trash':
      wanted.add = ['TRASH']
      wanted.remove = ['INBOX']
      break
    // Like Gmail, restoring from Trash or Spam returns the conversation to the Inbox.
    case 'restore':
      wanted.remove = ['TRASH']
      wanted.add = ['INBOX']
      break
    case 'spam':
      wanted.add = ['SPAM']
      wanted.remove = ['INBOX']
      break
    case 'notSpam':
      wanted.remove = ['SPAM']
      wanted.add = ['INBOX']
      break
    case 'applyLabel':
    case 'move':
      if (!labelId) throw new Error('Choose a label.')
      wanted.add = [labelId]
      if (action === 'move') wanted.remove = ['INBOX']
      break
    case 'removeLabel':
      if (!labelId) throw new Error('Choose a label.')
      wanted.remove = [labelId]
      break
  }
  return {
    add: wanted.add.filter((label) => !before.includes(label)),
    remove: wanted.remove.filter((label) => before.includes(label))
  }
}

// One journaled operation changes at most this many conversations and messages; a bulk action
// runs as several (see `MailOperations.bulk`).
export const OPERATION_LIMIT = { threads: 20, messages: 200 }
// Gmail confirmed the change, or the message already had it.
export const itemDone = (item: Pick<OperationItem, 'state'>) =>
  item.state === 'confirmed' || item.state === 'reconciled'
// Undo can revert this message: Gmail confirmed the change. Undo checks concurrent changes against
// Gmail's history from the change's history boundary, or by the labels alone when it has none.
export const revertible = (item: OperationItem) =>
  itemDone(item) && (item.confirmedResponse === true || (item.undoable && !!item.confirmedHistory))
// A change that may have reached Gmail without Gmail confirming it (still uncertain, or seen made
// after an interrupted request): Undo cannot revert it automatically and reports it as failed.
export const unconfirmedChange = (item: OperationItem) =>
  !revertible(item) && !!item.preflightHistory && item.state !== 'failed'
// A compensation Gmail confirmed that left some of the change's labels as a concurrent change
// made them: the rest is reverted, those need review, and Undo never repeats it.
export const partlyUndone = (item: OperationItem) => itemDone(item) && !!item.preserved?.length
type Attempt = 'undone' | 'partial' | 'uncertain' | 'failed' | 'none'
// How far Undo got with each message of `operation`, over every compensation made for it
// (`undoOf`): undone once one reverted it, partial once one reverted all but labels changed since,
// uncertain or failed by its attempts otherwise, and none while no attempt was submitted.
function attempts(operation: MailOperation, compensations: MailOperation[]) {
  const states = new Map<string, Attempt>()
  const rank: Attempt[] = ['none', 'failed', 'uncertain', 'partial', 'undone']
  for (const compensation of compensations)
    if (compensation.undoOf === operation.id)
      for (const item of compensation.items) {
        const attempt: Attempt = partlyUndone(item)
          ? 'partial'
          : itemDone(item)
            ? 'undone'
            : item.state === 'uncertain' || item.state === 'submitting'
              ? 'uncertain'
              : item.state === 'failed'
                ? 'failed'
                : 'none'
        const before = states.get(item.messageId) ?? 'none'
        states.set(item.messageId, rank.indexOf(attempt) > rank.indexOf(before) ? attempt : before)
      }
  return states
}
// The messages of `operation` an Undo still has to revert: every revertible one that no
// compensation reverted (even in part), except one whose attempt is uncertain until it is
// reconciled. Undo again retries those that failed and reaches those an earlier Undo stopped
// before.
export function undoPending(operation: MailOperation, compensations: MailOperation[]) {
  if (operation.state === 'cancelled') return []
  const states = attempts(operation, compensations)
  return operation.items.filter(
    (item) => revertible(item) && ['none', 'failed'].includes(states.get(item.messageId) ?? 'none')
  )
}
export type UndoOutcome = 'undone' | 'failed' | 'remaining'
// What Undo has made of each conversation the operations changed: undone when every message it
// can revert was reverted whole, failed when any attempt failed, is uncertain or left labels
// changed since, or a change cannot be undone automatically (it needs review), and remaining while
// some were never attempted (Undo stopped before them). No changed message is left out.
export function undoOutcomes(operations: MailOperation[], compensations: MailOperation[]) {
  const outcomes = new Map<string, UndoOutcome>()
  const rank: UndoOutcome[] = ['undone', 'remaining', 'failed']
  for (const operation of operations) {
    if (operation.state === 'cancelled') continue
    const states = attempts(operation, compensations)
    for (const item of operation.items) {
      if (!revertible(item) && !unconfirmedChange(item)) continue
      const state = states.get(item.messageId) ?? 'none'
      const outcome: UndoOutcome = !revertible(item)
        ? 'failed'
        : state === 'undone'
          ? 'undone'
          : state === 'none'
            ? 'remaining'
            : 'failed'
      const before = outcomes.get(item.threadId) ?? 'undone'
      outcomes.set(item.threadId, rank.indexOf(outcome) > rank.indexOf(before) ? outcome : before)
    }
  }
  return outcomes
}
export type ConversationOutcome = 'applied' | 'failed' | 'unsubmitted' | 'queued'
// What operations did to each conversation they hold: applied when every message is done,
// unsubmitted when none was sent, queued while the operation waits for Gmail to reconnect, and
// failed otherwise (anything failed, uncertain, or left unsubmitted after another message failed).
export function conversationOutcomes(operations: MailOperation[]) {
  const outcomes = new Map<string, ConversationOutcome>()
  for (const operation of operations) {
    const threads = new Map<string, OperationItem[]>()
    for (const item of operation.items)
      threads.set(item.threadId, [...(threads.get(item.threadId) ?? []), item])
    for (const [threadId, items] of threads)
      outcomes.set(
        threadId,
        operation.state === 'queued'
          ? operation.replayOnReconnect
            ? 'queued'
            : 'unsubmitted'
          : items.every(itemDone)
            ? 'applied'
            : items.every((item) => item.state === 'queued' || item.state === 'cancelled')
              ? 'unsubmitted'
              : 'failed'
      )
  }
  return outcomes
}

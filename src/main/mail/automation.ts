import type { Thread } from '../../shared/contracts'
import type { WorkflowState } from '../../shared/workflow'
import { splitMatches } from './workflow'

const protectedLabels = new Set([
  'STARRED',
  'IMPORTANT',
  'SENT',
  'DRAFT',
  'TRASH',
  'SPAM',
  'UNREAD'
])
const cleanupCategories = new Set(['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL'])

export function autoCleanupEligible(
  thread: Thread,
  state: WorkflowState,
  protectedThreadIds: ReadonlySet<string>,
  cutoff: number
) {
  if (protectedThreadIds.has(thread.id) || state.corrections[thread.id] === 'important')
    return false
  if (thread.messages.some((message) => message.labels.some((label) => protectedLabels.has(label))))
    return false
  if (!thread.messages.length) return false
  // Trash moves a whole conversation, so every message must independently qualify.
  if (
    thread.messages.some(
      (message) =>
        !message.labels.includes('INBOX') ||
        message.date >= cutoff ||
        !message.labels.some((label) => cleanupCategories.has(label))
    )
  )
    return false
  // Custom splits protect what the user put there; sorting by topic alone protects nothing.
  const topic = state.topics[thread.id]
  return !state.splits.some(
    (split) =>
      split.kind === 'custom' &&
      split.active &&
      splitMatches(split, thread, state.corrections[thread.id], topic?.manual ? topic : undefined)
  )
}

import { z } from 'zod'
import type { Account, Thread } from '../../shared/contracts'
import type { MailRepository } from '../../data/repository'
import type { MailProvider as Gmail } from './provider'
import { AppError, GmailNotFound, GmailReadRejected, GmailUnavailable } from '../errors'

// Read-backs per sync pass; the rest wait for later polls. A pass commits a chunk at a time
// and stops early when a mailbox action is waiting, so a backlog never holds one for long.
export const SETTLE_LIMIT = 40,
  SETTLE_CHUNK = 4
// The first sync reads the list details of the newest Inbox conversations; the background
// download (backfill.ts) brings the rest. A full resync after a gap in history lists every Inbox
// conversation again (500 IDs a page, at most LIST_PAGES pages) so the Inbox is right at once.
export const FIRST_READ = 25,
  LIST_PAGE_SIZE = 500,
  LIST_PAGES = 100
// How many uncached Inbox conversations a full resync queues for the read-back.
export const RESYNC_READS = 500
// How far back the background download reaches, and history sync keeps new mail outside the
// Inbox.
export const RECENT = 365 * 86400000
// What one history pass reads itself, so a sync after a long gap never holds the action lock for
// minutes of quota (60 list details are 2,400 units, ten whole reads 1,200): the conversations
// with new mail first, newest first, ten of those whole, then the others touched last. The rest
// are queued for the read-back (`sync_pending`), which yields to actions, and their bodies come
// with prefetching or opening.
export const HISTORY_READS = 60,
  HISTORY_WHOLE = 10
// Gmail returned this one conversation in a form Volplane cannot read, or refused it alone. The
// adapter turns its own decoding failures into 'invalid'; a RangeError (a stack overflow or a bad
// value in decoding) is only ever this conversation's too.
function unreadable(error: unknown) {
  return (
    error instanceof z.ZodError ||
    error instanceof RangeError ||
    error instanceof GmailReadRejected ||
    (error instanceof AppError && error.code === 'invalid')
  )
}

export class SyncCoordinator {
  // Whether this pass already asked Gmail for the profile to classify a failed group.
  private probed = false
  // Threads this pass queued after an unanswered read; the next poll reads them, not this one.
  private unanswered = new Set<string>()
  constructor(
    private repo: Pick<
      MailRepository,
      'state' | 'threadForMessage' | 'hasThread' | 'commit' | 'pending' | 'settle' | 'resetBackfill' | 'queueRead'
    > &
      Partial<Pick<MailRepository, 'cleanEchoes'>>,
    private gmail: Pick<Gmail, 'profile' | 'list' | 'thread' | 'history'>,
    private account: Account,
    private signal: AbortSignal,
    private waiting: () => boolean = () => false
  ) {}
  private check() {
    if (this.signal.aborted) throw new AppError('cancelled', 'Operation cancelled.')
  }
  // Reads threads four at a time: whole when `full` says so (new mail), else their list details,
  // which keep the bodies already cached. A thread whose failure concerns only itself is skipped
  // (the rule is in src/main/mail/AGENTS.md): as unreadable, or as unanswered when the failure was
  // a server error or no response. An account-wide failure ends the reads at its group and is
  // returned with everything read so far.
  private async fetchThreads(ids: string[], full: (id: string) => boolean = () => false) {
    const threads: Thread[] = [],
      removed: string[] = [],
      skipped: string[] = [],
      unanswered: string[] = []
    let failure: { error: unknown } | null = null
    for (let i = 0; i < ids.length && !failure; i += 4) {
      if (this.signal.aborted) {
        failure = { error: new AppError('cancelled', 'Operation cancelled.') }
        break
      }
      const group = ids.slice(i, i + 4)
      // Own every sibling to settlement before classifying. No next group or
      // repository commit can race outstanding reads from this one.
      const settled = await Promise.allSettled(
        group.map((id) => this.gmail.thread(id, full(id) ? 'full' : 'metadata'))
      )
      const failed: { id: string; error: unknown }[] = []
      let answered = false
      for (const [index, result] of settled.entries()) {
        const id = group[index]!
        if (result.status === 'fulfilled') threads.push(result.value)
        else if (result.reason instanceof GmailNotFound && result.reason.resource === 'thread')
          removed.push(id)
        // One unreadable thread never holds the cursor back. Its cached copy stays
        // untouched and later passes read it again with backoff.
        else if (unreadable(result.reason)) skipped.push(id)
        else {
          if (result.reason instanceof GmailUnavailable) failed.push({ id, error: result.reason })
          else failure ??= { error: result.reason }
          continue
        }
        answered = true
      }
      if (failure || !failed.length) continue
      // A server error or no response after every adapter retry concerns only these threads
      // when Gmail answered another read meanwhile: a sibling, or else the profile, asked
      // once per pass so a broad outage cannot cost a probe per group. That answer may predate
      // the failures by minutes of retries, so the repository treats a first one as provisional.
      if (!answered && !this.probed) {
        this.probed = true
        try {
          await this.gmail.profile()
          answered = true
        } catch (error) {
          failure = { error }
        }
      }
      if (answered)
        for (const { id } of failed) {
          unanswered.push(id)
          this.unanswered.add(id)
        }
      else failure ??= { error: failed[0]!.error }
    }
    return { threads, removed, skipped, unanswered, failure }
  }
  // What history sync keeps: conversations already cached, in the Inbox, or with mail of the last
  // 12 months outside Spam and Trash (what the background download covers). Old conversations
  // elsewhere that history happens to touch stay out.
  private relevant(thread: Thread) {
    const since = Date.now() - RECENT
    return (
      this.repo.hasThread(this.account.id, thread.id) ||
      thread.messages.some((m) => m.labels.includes('INBOX')) ||
      thread.messages.some(
        (m) => m.date >= since && !m.labels.some((label) => label === 'TRASH' || label === 'SPAM')
      )
    )
  }
  // The first sync, or a full resync when history expired or grew too long. Checkpoints before
  // listing, so changes during it are replayed from history. A first sync reads the list details
  // of the newest Inbox conversations; a resync lists every Inbox conversation (ten quota units
  // per 500), which decides the Inbox projection at once, reads the newest again, and leaves every
  // other cached conversation to the read-back of labels (pending()) instead of reading them all
  // whole. Either way the background download starts over.
  async full() {
    const profile = await this.gmail.profile()
    if (profile.emailAddress.toLowerCase() !== this.account.email.toLowerCase())
      throw new AppError('unauthorized', 'The connected mail identity changed. Reconnect this account.')
    const old = this.repo.state(this.account.id)
    const complete = !!old.cursor
    const listed: string[] = [],
      seen = new Set<string>()
    let pageToken: string | undefined
    for (let pages = 0; pages < LIST_PAGES; pages++) {
      this.check()
      const page = await this.gmail.list(pageToken, { maxResults: complete ? LIST_PAGE_SIZE : FIRST_READ })
      for (const { id } of page.threads)
        if (!seen.has(id)) {
          seen.add(id)
          listed.push(id)
        }
      pageToken = page.nextPageToken
      if (!pageToken || !complete) break
    }
    const fetched = await this.fetchThreads(listed.slice(0, FIRST_READ))
    if (fetched.failure) throw fetched.failure.error
    this.check()
    this.repo.commit(
      this.account.id,
      fetched.threads,
      fetched.removed,
      { cursor: profile.historyId, lastSync: Date.now() },
      true,
      false,
      undefined,
      fetched.skipped,
      fetched.unanswered,
      // A listing cut short by the page cap (past 50,000 Inbox conversations) projects what it
      // reached; the background download, started over, puts the older ones back as it lists them.
      { listed: complete ? listed.filter((id) => !fetched.removed.includes(id)) : [] }
    )
    // Inbox conversations that arrived during the gap and aren't among the newest read above are
    // in no cache yet. The background download lists them again, but it waits on battery or with
    // no window shown, so the newest of them go to the read-back, which doesn't.
    if (complete) {
      const gone = new Set(fetched.removed)
      const uncached = listed
        .slice(FIRST_READ)
        .filter((id) => !gone.has(id) && !this.repo.hasThread(this.account.id, id))
        .slice(0, RESYNC_READS)
      if (uncached.length) this.repo.queueRead(this.account.id, uncached, true)
    }
    this.repo.resetBackfill(this.account.id)
  }
  // An account-wide failure in the read-back pass fails the poll like one in history sync.
  async refresh() {
    await this.changes()
    const failure = await this.settle()
    if (failure) throw failure.error
  }
  private async changes() {
    const state = this.repo.state(this.account.id)
    if (!state.cursor) return this.full()
    const ids = new Set<string>(),
      inbox = new Set<string>(),
      added = new Set<string>(),
      // Where each conversation was touched last in history, so the newest are read first.
      touched = new Map<string, number>()
    let position = 0
    let pageToken: string | undefined,
      cursor = state.cursor
    try {
      for (let pages = 0; pages < 50; pages++) {
        const page = await this.gmail.history(state.cursor, pageToken, 500)
        // A Clean start's own Inbox changes, which the cache already shows (src/main/mail/clean.ts):
        // its batches change thousands of messages, which history would otherwise make sync read
        // again, or resync for.
        const inboxOnly = (labels?: string[]) => labels?.length === 1 && labels[0] === 'INBOX'
        const echoes =
          this.repo.cleanEchoes?.(this.account.id, [
            ...page.history.flatMap((h) =>
              h.labelsAdded.filter((e) => inboxOnly(e.labelIds)).map((e) => ({ messageId: e.message.id, added: true }))
            ),
            ...page.history.flatMap((h) =>
              h.labelsRemoved.filter((e) => inboxOnly(e.labelIds)).map((e) => ({ messageId: e.message.id, added: false }))
            )
          ]) ?? new Set<string>()
        for (const record of page.history) {
          const h = echoes.size
            ? {
                ...record,
                labelsAdded: record.labelsAdded.filter((e) => !(inboxOnly(e.labelIds) && echoes.has(`+${e.message.id}`))),
                labelsRemoved: record.labelsRemoved.filter((e) => !(inboxOnly(e.labelIds) && echoes.has(`-${e.message.id}`)))
              }
            : record
          // New mail is read whole: notifications, sorting and drafting read its text.
          for (const event of h.messagesAdded) {
            const id = event.message.threadId ?? this.repo.threadForMessage(this.account.id, event.message.id)
            if (id) added.add(id)
          }
          for (const event of [
            ...h.messagesAdded,
            ...h.messagesDeleted,
            ...h.labelsAdded,
            ...h.labelsRemoved
          ]) {
            const id =
              event.message.threadId ??
              this.repo.threadForMessage(this.account.id, event.message.id)
            if (id) {
              ids.add(id)
              touched.set(id, ++position)
            }
          }
          // History showing a message in the inbox. An unreadable thread is queued for retries
          // only with this evidence or a cached copy; refresh would never store it otherwise.
          for (const event of [...h.messagesAdded, ...h.labelsAdded, ...h.labelsRemoved])
            if (event.message.threadId && event.message.labelIds?.includes('INBOX'))
              inbox.add(event.message.threadId)
          for (const event of h.labelsAdded)
            if (event.message.threadId && event.labelIds?.includes('INBOX'))
              inbox.add(event.message.threadId)
        }
        cursor = page.historyId
        pageToken = page.nextPageToken
        if (!pageToken) break
        if (ids.size > 500 || pages === 49) return this.full()
      }
    } catch (e) {
      if (e instanceof GmailNotFound && e.resource === 'history') return this.full()
      throw e
    }
    if (ids.size > 500) return this.full()
    const order = [...ids].sort(
      (a, b) => Number(added.has(b)) - Number(added.has(a)) || touched.get(b)! - touched.get(a)!
    )
    const chosen = new Set(order.slice(0, HISTORY_READS)),
      whole = new Set(order.filter((id) => chosen.has(id) && added.has(id)).slice(0, HISTORY_WHOLE))
    // Read in the order history gave them.
    const now = [...ids].filter((id) => chosen.has(id))
    // Queued before the cursor moves past them: a conversation with new mail, Inbox evidence or
    // a cached copy (the others are old mail elsewhere, which the cache doesn't keep).
    const later = order
      .slice(HISTORY_READS)
      .filter((id) => added.has(id) || inbox.has(id) || this.repo.hasThread(this.account.id, id))
    if (later.length) {
      this.repo.queueRead(this.account.id, later.filter((id) => inbox.has(id)), true)
      this.repo.queueRead(this.account.id, later.filter((id) => !inbox.has(id)), false)
    }
    const fetched = await this.fetchThreads(now, (id) => whole.has(id))
    if (fetched.failure) throw fetched.failure.error
    this.check()
    const retry = (id: string) => inbox.has(id) || this.repo.hasThread(this.account.id, id)
    this.repo.commit(
      this.account.id,
      fetched.threads.filter((t) => this.relevant(t)),
      fetched.removed,
      { ...state, cursor, lastSync: Date.now() },
      false,
      false,
      undefined,
      fetched.skipped.filter(retry),
      fetched.unanswered.filter(retry)
    )
  }
  // Reads back what the history cursor cannot vouch for: cached threads a full resync did
  // not list, and skipped threads whose backoff has ended. Bounded per pass and yields to a
  // waiting mailbox action between chunks; the rest stay queued and survive restart. Reads
  // start after this pass's checkpoint, so any later change is still replayed from history.
  // An account-wide failure ends the pass, leaving the threads it hit queued as they were, and
  // is returned for the poll to report; cancellation ends it quietly. A thread that fails on
  // its own is skipped like in history sync. Threads history sync just queued as unanswered
  // wait for the next poll, so a failure seconds later does not count as a second one.
  private async settle() {
    const pending = this.repo.pending(this.account.id, SETTLE_LIMIT + this.unanswered.size)
    const due = pending.filter((id) => !this.unanswered.has(id))
      .slice(0, SETTLE_LIMIT)
    for (let i = 0; i < due.length && !this.waiting(); i += SETTLE_CHUNK) {
      const chunk = due.slice(i, i + SETTLE_CHUNK)
      const fetched = await this.fetchThreads(chunk)
      if (this.signal.aborted) return null
      const read = new Set([
        ...fetched.threads.map((t) => t.id),
        ...fetched.removed,
        ...fetched.skipped,
        ...fetched.unanswered
      ])
      if (read.size)
        this.repo.settle(
          this.account.id,
          chunk.filter((id) => read.has(id)),
          fetched.threads.filter((t) => this.relevant(t)),
          fetched.removed,
          fetched.skipped,
          fetched.unanswered
        )
      if (fetched.failure) return fetched.failure
    }
    return null
  }
}

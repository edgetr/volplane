import type { MailboxView, Thread } from '../../shared/contracts'
import { doneThread, type BackfillScope, type BackfillState, type MailRepository } from '../../data/repository'
import type { MailProvider } from './provider'
import { BATCH_SIZE, type Priority } from './quota'
import { AppError, GmailNotFound, GmailReadRejected, publicError } from '../errors'
import { RECENT } from './sync'
import { backgroundGate } from '../pace'

type Repo = Pick<
  MailRepository,
  | 'backfill'
  | 'partialNewest'
  | 'saveBackfill'
  | 'hasThread'
  | 'project'
  | 'revision'
  | 'changedSince'
  | 'commit'
  | 'cacheSearch'
  | 'state'
  | 'queueRead'
  | 'partialThreads'
  | 'bodyPending'
  | 'bodyFailed'
  | 'removeGone'
  | 'wantsBody'
  | 'cacheBodies'
>
type Provider = (signal: AbortSignal, priority: Priority | (() => Priority)) => Pick<MailProvider, 'list' | 'threadBatch' | 'thread'>
// IDs listed a page at a time; list details read in batch requests (quota.ts BATCH_SIZE) as they go.
export const BACKFILL_PAGE = 500
// Trash, Spam, Starred and Done list their own older conversations this many at a time, at most
// VIEW_PAGES pages for one scroll; a conversation Gmail didn't give is asked for again with the
// next scroll, VIEW_ATTEMPTS times in all.
const VIEW_PAGE = 100,
  VIEW_PAGES = 10,
  VIEW_ATTEMPTS = 3
// Done's listing: conversations with archived mail (`in:archive`, Gmail's own operator) that isn't
// the user's sent mail (`in:sent`); Spam and Trash stay out, as they do unless asked for. Gmail
// matches a search message by message, with no search over whole conversations, so a conversation
// still in the Inbox with an older archived message is listed too; the cache's `doneThread` decides
// what Done shows, and only those count as found.
export const DONE_QUERY = 'in:archive -in:sent'
const SCOPES: BackfillScope[] = ['inbox', 'recent']
const fresh = (scope: BackfillScope): BackfillState => ({
  scope,
  generation: 0,
  pageToken: null,
  since: scope === 'recent' ? Date.now() - RECENT : null,
  oldest: null,
  listed: 0,
  total: 0,
  done: false
})
const accountWide = (error: unknown) => {
  const code = publicError(error).code
  return code === 'cancelled' || code === 'expired' || code === 'offline' || code === 'unauthorized'
}

// The background download of list details (headers, labels, snippet; no bodies) for every Inbox
// conversation, then every conversation of the last 12 months outside Spam and Trash, newest
// first, so lists fill in and scroll without Load more. It runs while the account is connected,
// outside the mailbox action lock, at the quota's lowest priority (quota.ts), and resumes from its
// page token after a restart (`sync_backfill`). It stores only conversations the cache lacks, each
// committed unless a sync, search or action changed it since the read began (the cache revision),
// and never as mail to notify about (unless newer than anything cached: it arrived meanwhile).
// Conversations it finds already cached, also those cached while it read their batch, join the
// Inbox projection when their labels say so.
// Scrolling past the end of the Inbox makes it urgent (`older`).
export class Backfill {
  private task: Promise<void> | null = null
  private controller: AbortController | null = null
  private urgent = 0
  private waiters: (() => void)[] = []
  // Why the last run stopped short (offline, expired, a failure), for a scroll waiting on it.
  private failure: unknown = null
  // Inbox conversations this run stored or put into the Inbox list, so scrolling knows what came.
  private added = 0
  // Where each other view's own Gmail listing has reached (Trash, Spam, Starred, Done): a page token,
  // or null once Gmail has no more. Only while the app runs.
  private views = new Map<MailboxView, string | null>()
  // How often each view's listing was started over, so a page read before that never moves it on.
  private viewStarts = new Map<MailboxView, number>()
  // Views started over whose next call reads only the newest page, where new mail is.
  private viewNewest = new Set<MailboxView>()
  // Conversations those listings named that Gmail didn't give, with the times asked.
  private viewRetries = new Map<MailboxView, Map<string, number>>()
  constructor(
    private repo: Repo,
    private accountId: string,
    private provider: Provider,
    private changed: () => void,
    private run: (task: (signal: AbortSignal) => Promise<void>) => Promise<void>
  ) {}
  private states() {
    const stored = new Map(this.repo.backfill(this.accountId).map((state) => [state.scope, state]))
    return SCOPES.map((scope) => stored.get(scope) ?? fresh(scope))
  }
  // Whether Gmail may hold Inbox conversations not downloaded yet.
  inboxMore() {
    return !this.states()[0]!.done
  }
  running() {
    return !!this.task
  }
  // Conversations gone through and Gmail's estimate of all of them, while the download runs.
  progress() {
    if (!this.task) return null
    const states = this.states()
    if (states.every((state) => state.done)) return null
    const done = states.reduce((sum, state) => sum + state.listed, 0)
    return { done, total: Math.max(done, states.reduce((sum, state) => sum + state.total, 0)) }
  }
  // Starts the download unless it runs or is complete. Safe to call after every sync.
  start() {
    if (this.task || this.states().every((state) => state.done)) return
    this.failure = null
    const task = this.run(async (signal) => {
      const controller = new AbortController()
      this.controller = controller
      const stop = () => controller.abort()
      signal.addEventListener('abort', stop, { once: true })
      try {
        for (;;) {
          if (controller.signal.aborted) return
          const state = this.states().find((value) => !value.done)
          if (!state) return
          // On battery or with no window shown it waits or slows (pace.ts), unless a scroll waits.
          await backgroundGate.wait(controller.signal, this.scrolling)
          await this.step(state, controller.signal)
          this.wake()
          this.changed()
        }
      } finally {
        signal.removeEventListener('abort', stop)
      }
    })
      .catch((error: unknown) => {
        // Offline, expired or cancelled: the next successful sync starts it again from its page.
        this.failure = error
      })
      .finally(() => {
        if (this.task === task) {
          this.task = null
          this.controller = null
        }
        this.wake()
        this.changed()
      })
    this.task = task
    this.changed()
  }
  stop() {
    this.controller?.abort()
  }
  private wake() {
    for (const waiter of this.waiters.splice(0)) waiter()
  }
  private arrived(inbox: number) {
    this.added += inbox
    if (inbox) this.wake()
    this.changed()
  }
  // Scrolling past what is downloaded makes the download urgent: it goes at sync's priority,
  // ahead of all background work and behind only what the user does (opening, actions, sends,
  // search), which a batch of 25 reads must never hold up.
  private priority = (): Priority => (this.urgent ? 'sync' : 'backfill')
  private scrolling = () => this.urgent > 0
  // One page of a scope: list its IDs, put the cached ones into the Inbox projection, read the
  // list details of the others in batches, then save where the scope has reached.
  private async step(begun: BackfillState, signal: AbortSignal) {
    // Where the last year starts is fixed with the scope's first page, so every page lists the same.
    const state = begun.scope === 'recent' && begun.since === null ? { ...begun, since: Date.now() - RECENT } : begun
    const gmail = this.provider(signal, this.priority)
    let page: Awaited<ReturnType<typeof gmail.list>>
    try {
      page = await gmail.list(
        state.pageToken ?? undefined,
        state.scope === 'inbox'
          ? { maxResults: BACKFILL_PAGE }
          : { q: `after:${Math.floor(state.since! / 1000)}`, maxResults: BACKFILL_PAGE }
      )
    } catch (error) {
      // A page token Gmail no longer accepts starts the scope over; what is cached is skipped.
      if (error instanceof GmailReadRejected && error.status === 400 && state.pageToken) {
        this.repo.saveBackfill(
          this.accountId,
          { ...fresh(state.scope), generation: state.generation, since: state.since },
          state.pageToken
        )
        return
      }
      throw error
    }
    // A full resync that started the download over while this page was listed (a new generation)
    // owns the scope now: a page of the old one has stale labels and changes nothing, not the
    // Inbox projection either.
    if (this.obsolete(state)) return
    const ids = [...new Set(page.threads.map((thread) => thread.id))]
    const missing = ids.filter((id) => !this.repo.hasThread(this.accountId, id))
    const inbox = state.scope === 'inbox'
    const projected = inbox ? this.repo.project(this.accountId, ids.filter((id) => !missing.includes(id))) : 0
    if (projected) this.arrived(projected)
    let oldest = state.oldest
    for (let index = 0; index < missing.length; index += BATCH_SIZE) {
      if (signal.aborted) throw new AppError('cancelled', 'Operation cancelled.')
      if (index) await backgroundGate.wait(signal, this.scrolling)
      const chunk = missing.slice(index, index + BATCH_SIZE)
      const read = await this.read(gmail, chunk, inbox, () => this.obsolete(state))
      // The same holds for a batch read meanwhile: it stored, queued and projected nothing.
      if (!read) return
      const { stored, projected } = read
      for (const thread of stored)
        oldest = Math.min(oldest ?? Infinity, ...thread.messages.map((message) => message.date))
      // Each batch shows at once, and a scroll waiting for older mail has it.
      if (stored.length || projected) this.arrived(inbox ? stored.length + projected : 0)
    }
    // A full resync that started the download over meanwhile (a new generation) keeps its fresh
    // start: saving is refused at another generation, atomically.
    this.repo.saveBackfill(
      this.accountId,
      {
        ...state,
        pageToken: page.nextPageToken ?? null,
        done: !page.nextPageToken,
        oldest,
        listed: state.listed + ids.length,
        total: Math.max(state.total, page.resultSizeEstimate ?? 0, state.listed + ids.length)
      },
      state.pageToken
    )
  }
  // Whether a full resync started the scope over (a new generation) since the step began. It owns
  // the scope then, and what the step read before it (a page of IDs, a batch of conversations)
  // has stale labels and membership: it changes nothing.
  private obsolete(state: BackfillState) {
    const current = this.repo.backfill(this.accountId).find((value) => value.scope === state.scope)
    return (current?.generation ?? 0) !== state.generation
  }
  // Reads the list details of conversations the cache lacks and stores those no commit touched
  // since the read began and nothing cached meanwhile. One Gmail didn't give (a server error or
  // limit that outlasted the retries, an unreadable answer) is queued for sync's read-back; a
  // deleted one is left out. A conversation cached meanwhile (a search or a Trash, Spam or Starred
  // listing caches outside the Inbox list; sync and actions cache with their own membership) keeps
  // that newer copy, and in the Inbox scope, where Gmail listed it in the Inbox, joins the Inbox
  // list when the labels it has now say so (`project`), never by this batch's older ones. Returns
  // what it stored and how many it projected.
  // Null, with nothing stored, queued or projected, when `obsolete` holds once the batch is back: a
  // conversation never cached can't show a commit since the read began, so only the generation
  // tells that a full resync listed the Inbox meanwhile.
  private async read(gmail: Pick<MailProvider, 'threadBatch'>, ids: string[], inbox: boolean, obsolete: () => boolean) {
    const revision = this.repo.revision()
    const results = await gmail.threadBatch(ids)
    if (obsolete()) return null
    const threads: Thread[] = [],
      failed: string[] = []
    for (const result of results)
      if ('thread' in result) threads.push(result.thread)
      else if (!(result.error instanceof GmailNotFound)) {
        if (accountWide(result.error)) throw result.error
        failed.push(result.id)
      }
    const kept = threads.filter(
      (thread) => !this.repo.changedSince(this.accountId, [thread.id], revision) && !this.repo.hasThread(this.accountId, thread.id)
    )
    if (kept.length)
      this.repo.commit(this.accountId, kept, [], this.repo.state(this.accountId), false, false, undefined, [], [], { quiet: true })
    // The others were cached after the page was listed, or since this run began its pass over it.
    const skipped = inbox ? threads.filter((thread) => !kept.includes(thread)).map((thread) => thread.id) : []
    const projected = this.repo.project(this.accountId, skipped)
    if (failed.length) this.repo.queueRead(this.accountId, failed, inbox)
    return { stored: kept, projected }
  }
  // The window scrolled past the Inbox conversations downloaded: older ones now, the running
  // download made urgent (or started). Resolves with how many Inbox
  // conversations came once a batch of them is in, the Inbox is complete, or the download stopped
  // (offline, a failure; the next sync starts it again).
  // A download that stopped short with none (offline, expired, a failure) fails the scroll, so the
  // window stops asking rather than taking it for progress.
  async older(): Promise<{ added: number; more: boolean }> {
    const before = this.added
    this.urgent++
    // A download waiting for power or a window (pace.ts) goes on at once.
    backgroundGate.nudge()
    try {
      while (this.added === before && this.inboxMore()) {
        const waited = new Promise<void>((resolve) => this.waiters.push(resolve))
        this.start()
        if (!this.task) break
        await waited
        if (!this.task) break
      }
    } finally {
      this.urgent--
    }
    if (this.added === before && this.inboxMore() && this.failure) throw this.failure
    return { added: this.added - before, more: this.inboxMore() }
  }
  // Older conversations of another view's own Gmail listing (Trash, Spam, Starred or Done), for
  // scrolling past those cached there: pages of 100 until one holds conversations the cache lacks
  // that the view shows (at most ten a call, listing is cheap), cached like a search page, with no
  // Inbox change. Where the listing has reached is kept for this run, and so is every conversation
  // a page named that Gmail didn't give (a server error or limit that outlasted the retries, an
  // unreadable answer): the next call asks for those first, three times in all, before a page
  // counts as done.
  async olderView(view: MailboxView, signal: AbortSignal): Promise<{ added: number; more: boolean }> {
    // Urgent as the Inbox's scrolling is, behind what the user does.
    const gmail = this.provider(signal, 'sync')
    const start = this.viewStarts.get(view) ?? 0
    const limit = this.viewNewest.delete(view) ? 1 : VIEW_PAGES
    let retry = this.viewRetries.get(view)
    if (!retry) this.viewRetries.set(view, (retry = new Map()))
    let added = retry.size ? await this.readView(gmail, [...retry.keys()], retry, view) : 0
    for (let pages = 0; !added && pages < limit; pages++) {
      const token = this.views.get(view)
      if (token === null) break
      const page = await gmail.list(
        token,
        view === 'DONE'
          ? { q: DONE_QUERY, maxResults: VIEW_PAGE }
          : { labelIds: view, maxResults: VIEW_PAGE, ...(view === 'STARRED' ? {} : { includeSpamTrash: true }) }
      )
      const missing = [...new Set(page.threads.map((thread) => thread.id))].filter(
        (id) => !this.repo.hasThread(this.accountId, id)
      )
      added += await this.readView(gmail, missing, retry, view)
      // Started over meanwhile: this page's token is no longer where the listing stands.
      if ((this.viewStarts.get(view) ?? 0) !== start) break
      this.views.set(view, page.nextPageToken ?? null)
    }
    return { added, more: this.viewMore(view) }
  }
  // Starts a view's listing over from Gmail's newest page, for the user opening or refreshing it:
  // once Gmail confirmed the end, sync never sees later arrivals there (it ignores uncached
  // conversations outside the Inbox), so only a new listing finds them. The next call lists the
  // newest page alone and skips what is cached; the calls after it scroll on from there.
  rearmView(view: MailboxView) {
    this.viewStarts.set(view, (this.viewStarts.get(view) ?? 0) + 1)
    this.viewNewest.add(view)
    this.views.delete(view)
  }
  // Reads the list details of a view's conversations and caches those no commit touched meanwhile;
  // one Gmail didn't give stays in `retry` until its attempts run out, one deleted is dropped.
  // Counts those the view shows: Done's listing also names conversations Done doesn't show.
  private async readView(
    gmail: Pick<MailProvider, 'threadBatch'>,
    ids: string[],
    retry: Map<string, number>,
    view: MailboxView
  ) {
    if (!ids.length) return 0
    const revision = this.repo.revision()
    const threads: Thread[] = []
    for (const result of await gmail.threadBatch(ids))
      if ('thread' in result) {
        threads.push(result.thread)
        retry.delete(result.id)
      } else if (accountWide(result.error)) throw result.error
      else if (result.error instanceof GmailNotFound) retry.delete(result.id)
      else {
        const attempts = (retry.get(result.id) ?? 0) + 1
        if (attempts < VIEW_ATTEMPTS) retry.set(result.id, attempts)
        else retry.delete(result.id)
      }
    const kept = threads.filter((thread) => !this.repo.changedSince(this.accountId, [thread.id], revision))
    if (kept.length) this.repo.cacheSearch(this.accountId, kept, revision)
    return view === 'DONE' ? kept.filter((thread) => doneThread(thread.messages)).length : kept.length
  }
  viewMore(view: MailboxView) {
    return this.views.get(view) !== null || !!this.viewRetries.get(view)?.size
  }
}

// Downloads bodies ahead of opening, at the quota's prefetch priority, two at a time: the
// conversations around the window's selected row first (`want`; only the newest few asked for are
// kept), then the newest unread Inbox conversations and those an earlier build decoded that need
// reading again (`fill`). Outside the action lock; each conversation is committed unless a commit
// touched it since the read began, and one already whole by then is skipped. One that fails is
// left for this run; any account-wide failure, or no connection, drops what waits until the next
// sync fills it again.
export const PREFETCH_UNREAD = 50,
  PREFETCH_NEAR = 12,
  // The newest Inbox and Starred conversations downloaded whole after each sync.
  PREFETCH_TOP = 40,
  PREFETCH_STARRED = 20
export class Prefetch {
  private near: string[] = []
  private rest: string[] = []
  private task: Promise<void> | null = null
  private failed = new Set<string>()
  constructor(
    private repo: Repo,
    private accountId: string,
    private provider: Provider,
    private changed: () => void,
    private run: (task: (signal: AbortSignal) => Promise<void>) => Promise<void>
  ) {}
  // Conversations the window may open next, most likely first: ahead of everything else.
  want(ids: string[]) {
    const needed = new Set(this.repo.wantsBody(this.accountId, ids))
    const wanted = ids.filter((id) => needed.has(id) && !this.failed.has(id))
    this.near = [...wanted, ...this.near.filter((id) => !wanted.includes(id))].slice(0, PREFETCH_NEAR)
    // What the window may open next never waits for power (pace.ts).
    if (wanted.length) backgroundGate.nudge()
    this.start()
  }
  fill() {
    // What failed this run or already waits is left out before the limits, so it never holds the
    // rest back.
    const exclude = [...this.failed, ...this.near, ...this.rest]
    // Unread Inbox mail first, then the top of the Inbox and of Starred, so what a view shows
    // first opens without waiting for its body.
    const unread = this.repo.partialThreads(this.accountId, { unreadInbox: true, limit: PREFETCH_UNREAD, exclude })
    const top = this.repo.partialNewest(this.accountId, 'inbox', PREFETCH_TOP, [...exclude, ...unread])
    const starred = this.repo.partialNewest(this.accountId, 'starred', PREFETCH_STARRED, [...exclude, ...unread, ...top])
    const ids = [...unread, ...top, ...starred, ...this.repo.bodyPending(this.accountId, 20, exclude)]
    this.rest.push(...new Set(ids))
    this.start()
  }
  waiting() {
    return this.near.length + this.rest.length
  }
  private next() {
    return this.near.shift() ?? this.rest.shift()
  }
  private start() {
    if (this.task || !this.waiting()) return
    const task = this.run(async (signal) => {
      const gmail = this.provider(signal, 'prefetch')
      const worker = async () => {
        for (;;) {
          const near = this.near.length > 0
          const id = this.next()
          if (!id) return
          if (signal.aborted) return
          // The rest waits on battery and slows with no window shown (pace.ts); conversations the
          // window asked for meanwhile go first.
          if (!near && !(await backgroundGate.wait(signal, () => this.near.length > 0))) {
            this.rest.unshift(id)
            continue
          }
          // Opened, or read whole by sync, since it was asked for.
          if (!this.repo.wantsBody(this.accountId, [id]).length) continue
          const revision = this.repo.revision()
          try {
            const thread = await gmail.thread(id, 'full')
            if (this.repo.cacheBodies(this.accountId, [thread], revision).length) this.changed()
          } catch (error) {
            if (accountWide(error)) {
              this.near = []
              this.rest = []
              throw error
            }
            this.failed.add(id)
            // Gone from Gmail: removed from the cache as sync removes one (unless a commit changed
            // it meanwhile). Only the conversation's own 404 says so: one for an attachment part
            // of it leaves the cached copy. A read-back of an earlier build's decode backs off
            // between attempts.
            if (error instanceof GmailNotFound && error.resource === 'thread') {
              if (this.repo.removeGone(this.accountId, id, revision)) this.changed()
            } else this.repo.bodyFailed(this.accountId, id)
          }
        }
      }
      const failure = (await Promise.allSettled([worker(), worker()])).find((result) => result.status === 'rejected')
      if (failure) throw failure.reason
    })
      .catch(() => {
        this.near = []
        this.rest = []
      })
      .finally(() => {
        if (this.task === task) this.task = null
        // Asked for while the last ones were read.
        if (this.waiting()) this.start()
      })
    this.task = task
  }
}

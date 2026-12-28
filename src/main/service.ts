import { clipboard, dialog, type BrowserWindow } from 'electron'
import { stat, lstat, writeFile, unlink, open, rename } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import {
  LIST_PAGE,
  MODIFY_SCOPE,
  type Status,
  type Snapshot,
  type Thread,
  type Request,
  type SearchResult,
  type Row,
  type Attachment
} from '../shared/contracts'
import { removingKey } from '../shared/accounts'
import { parseSearch } from '../shared/search'
import type { MailRepository } from '../data/repository'
import type { CredentialStore } from './auth/credential-store'
import { GoogleAuth } from './auth/oauth'
import { Gmail } from './mail/gmail'
import { MailOperations, type MailBulkSafety } from './mail/operations'
import {
  Drafts,
  draftAddresses,
  draftSourceMessage,
  quotedInlineFiles,
  referencedDraftCids
} from './mail/drafts'
import { cleanDraftHtml } from './mail/drafts'
import { draftView, isNoReplyAddress, type DraftView } from '../shared/drafts'
import { SyncCoordinator } from './mail/sync'
import type { ListWindow } from '../shared/lists'
import { Backfill, Prefetch } from './mail/backfill'
import { CleanStarts } from './mail/clean'
import type { Priority } from './mail/quota'
import { Sends } from './mail/sends'
import { LocalTimers } from './mail/schedules'
import { PersonalWorkflow, splitMatches } from './mail/workflow'
import { autoCleanupEligible } from './mail/automation'
import { settleNamed } from './shutdown'
import { mapConcurrent } from './concurrent'
import { messageBodies } from '../shared/bodies'
import { AppError, publicError } from './errors'
import {
  darkOnClear,
  imageType,
  previewBytes,
  previewPdf,
  publishNew,
  quarantine,
  safeDownloadName,
  type ImageType
} from './mail/attachments'
import { RemoteImages, Refused } from './mail/remote-images'
import { SenderLogos, wantedLogo } from './mail/logos'
import { oneClick, unsubscribeMethod } from './mail/unsubscribe'
import { remoteImageUrl } from '../shared/remote-images'
import type { AiMail } from './ai/tools'
import type { MailConnection } from './mail/connection'
import type { MailProvider } from './mail/provider'
import type { AiMailAuthorization } from '../shared/ai'
import { aiAuthorizationValid } from './ai/accounts'
import type { WorkflowState } from '../shared/workflow'

// What places a conversation among the splits besides its labels, for Volplane AI's split
// listings: its correction, where sorting by topic or Move to Split put it, and whether an AI
// Noise classification still applies to the cached conversation's current source message.
export function splitFacts(state: WorkflowState, cachedThread: (id: string) => Thread | null) {
  const facts: Record<string, string> = { ...state.corrections }
  const noise = state.splits.find((split) => split.kind === 'noise')
  for (const [threadId, topic] of Object.entries(state.topics)) {
    const noiseMessageId = topic.noiseMessageId ?? topic.messageId
    facts[threadId] = `${state.corrections[threadId] ?? 'default'}|${topic.manual ? 'manual' : 'topic'}:${topic.split ?? 'none'}:${topic.topicMessageId ?? topic.messageId ?? ''}:${noiseMessageId ?? ''}:${!!topic.noise}`
    // A new incoming message can invalidate Noise without changing the assignment or any
    // message AI already read. Track only that effective fact, through the split owner: other
    // threads, unstated labels and user overrides must not invalidate it.
    if (topic.noise && noiseMessageId && !state.corrections[threadId]) {
      const thread = cachedThread(threadId)
      facts[threadId] += `:${!!(noise && thread && splitMatches(noise, thread, undefined, topic))}`
    }
  }
  return facts
}

type SearchSession = {
  accountId: string
  requestId: string
  query: string
  source: 'gmail' | 'cache'
  token: string | null
  providerToken?: string
  offset: number
  messageIds: Set<string>
  threadIds: Set<string>
  rows: Row[]
  cacheRevision: number
}

// One owner of remote images for the cache, shared by every account's service so its limits on
// concurrent requests hold across accounts.
const remoteImageOwners = new WeakMap<MailRepository, RemoteImages>()
function remoteImagesFor(repo: MailRepository) {
  let owner = remoteImageOwners.get(repo)
  if (!owner) remoteImageOwners.set(repo, (owner = new RemoteImages(repo)))
  return owner
}

// One owner of sender logos for the cache, shared by every account: logos are kept by domain.
const logoOwners = new WeakMap<MailRepository, SenderLogos>()
export function senderLogosFor(repo: MailRepository) {
  let owner = logoOwners.get(repo)
  if (!owner) logoOwners.set(repo, (owner = new SenderLogos(repo)))
  return owner
}

export class MailService {
  private connection: Status['connection']
  private sync: Status['sync'] = 'idle'
  private notice: string | null = null
  private operation: AbortController | null = null
  private connectTask: Promise<Status> | null = null
  private syncTask: Promise<Snapshot> | null = null
  private disconnectTask: Promise<Status> | null = null
  private disconnecting = false
  private providerLife = new AbortController()
  private searchController: AbortController | null = null
  private searchSession: SearchSession | null = null
  private searchTask: Promise<SearchResult> | null = null
  private draftOwner: Drafts
  private timerOwner: LocalTimers
  private sendOwner: Sends
  private workflowOwner: PersonalWorkflow
  private backfill: Backfill
  private prefetcher: Prefetch
  private cleaner: CleanStarts
  private resources = new Map<AbortController, Promise<unknown>>()
  private draftJobs = new Set<Promise<unknown>>()
  private stopping = false
  constructor(
    private repo: MailRepository,
    private store: CredentialStore,
    private auth: GoogleAuth,
    private changed: (status: Status) => void,
    private draftChanged: (draft: DraftView) => void = () => {},
    private session?: MailConnection
  ) {
    const accountId = session?.accountId ?? store.credential()?.account.id ?? repo.account()?.id
    // Background work for the bound account: it runs only while connected, outside the action
    // lock, and Disconnect and Quit cancel and wait for it like any other resource task.
    const background = (task: (signal: AbortSignal) => Promise<void>) =>
      this.connection === 'connected' && !this.disconnecting
        ? this.resourceTask((controller) => task(controller.signal))
        : Promise.reject(new AppError('expired', 'Reconnect this account.'))
    const quietly = () => {
      if (this.connection === 'connected') this.emit()
    }
    this.backfill = new Backfill(repo, accountId ?? '', (signal, priority) => this.provider(signal, priority), quietly, background)
    this.prefetcher = new Prefetch(repo, accountId ?? '', (signal, priority) => this.provider(signal, priority), quietly, background)
    this.cleaner = new CleanStarts(
      repo,
      accountId ?? '',
      (task) => this.actionTask(accountId ?? '', (owner) => task(owner), undefined, 'bulk'),
      () => this.syncBetween(),
      () => this.emit(),
      () => {
        // Conversations Undo gave back that were never downloaded join the Inbox as the
        // background download lists it again.
        this.repo.resetBackfill(accountId ?? '')
        if (this.connection === 'connected' && !this.stopping && !this.disconnecting) this.backfill.start()
      }
    )
    if (accountId) repo.recoverOperations?.(accountId)
    if (accountId) repo.recoverDrafts?.(accountId)
    this.draftOwner = new Drafts(
      repo,
      (id, write) => {
        const account = this.account(id, write)
        if (write && !this.status().canModify)
          throw new AppError('unauthorized', 'Reconnect this account to grant draft access.')
        return account
      },
      (signal) => this.provider(signal),
      (task) => this.resourceTask((controller) => task(controller.signal)),
      (draft) => this.draftChanged(draftView(draft))
    )
    this.connection = this.credential()
      ? (session?.stale() ?? store.stale())
        ? 'expired'
        : 'connected'
      : (session?.configured() ?? !!store.client())
        ? 'disconnected'
        : 'setup'
    if (session?.issue) { this.connection = 'error'; this.notice = session.issue }
    this.workflowOwner = new PersonalWorkflow(
      repo,
      (id) => this.account(id),
      (draft) => this.draftChanged(draftView(draft))
    )
    this.sendOwner = new Sends(
      repo,
      (id, write) => {
        const account = this.account(id, write)
        if (write && !this.status().canModify)
          throw new AppError('unauthorized', 'Reconnect this account to send mail.')
        return account
      },
      (task) => this.resourceTask((controller) => task(this.provider(controller.signal))),
      draftChanged,
      (accountId, id, task) => this.draftOwner.withSendLane(accountId, id, task),
      { prepare: (gmail, operation) => this.timerOwner.prepare(gmail, operation), handoff: (operation) => this.timerOwner.handoff(operation) },
      accountId
    )
    // Recovering sends and timers never keeps the account (or Volplane) from starting: what it
    // couldn't recover stays as stored, and nothing is sent from it.
    const recover = (owner: string, task: () => void) => {
      try {
        task()
      } catch (error) {
        console.error(`Volplane couldn’t recover this account’s ${owner}:`, publicError(error).message)
      }
    }
    if (accountId) recover('sends', () => this.sendOwner.recover(accountId))
    this.timerOwner = new LocalTimers(repo, (id, connected) => this.account(id, connected), (task) => this.resourceTask((controller) => task(this.provider(controller.signal))), this.sendOwner, () => this.emit(), accountId)
    if (accountId) recover('timers', () => this.timerOwner.recover(accountId))
    this.timerOwner.start()
  }
  status(): Status {
    const account = this.cachedAccount(),
      state = account ? this.repo.state(account.id) : null,
      inbox = account ? this.repo.inboxCounts(account.id).total : 0
    return {
      connection: this.connection,
      account,
      configured: this.session?.configured() ?? !!this.store.client(),
      sync: this.sync,
      notice: this.notice,
      lastSync: state?.lastSync ?? null,
      // Gmail holds Inbox conversations the background download hasn't listed yet.
      hasMore: !!account && this.backfill.inboxMore(),
      cachedCount: inbox,
      canModify:
        this.connection === 'connected' &&
        (this.session?.canModify() ?? !!this.credential()?.scope?.split(/\s+/).includes(MODIFY_SCOPE)),
      skipped: account && this.connection === 'connected' ? this.repo.skippedThreads(account.id) : 0,
      revision: this.repo.revision(),
      backfill: this.connection === 'connected' ? this.backfill.progress() : null,
      clean: account ? this.cleaner.current() : null,
      reminders: account ? this.timerOwner.reminders(account.id).size : 0,
      compaction: this.repo.compactionProgress(),
      schedules: this.timerOwner.revision
    }
  }
  // The Inbox's rows a window asks for (its first page by default), snoozed conversations left out;
  // with `waiting`, only those waiting on the user's reply.
  snapshot(window: ListWindow = {}): Snapshot {
    const status = this.status()
    if (!status.account) return { status, rows: [], total: 0, rest: false, more: false }
    const hidden = this.timerOwner.hidden(status.account.id)
    // Waiting on you lists only those; the Inbox's count stays the Inbox's, as under Unread.
    if (window.waiting)
      return {
        status,
        ...this.repo.inboxWindow(status.account.id, { ...window, hidden, only: this.waitingIds() }),
        total: this.repo.inboxCounts(status.account.id, hidden).total,
        more: false
      }
    return {
      status,
      ...this.repo.inboxWindow(status.account.id, { ...window, hidden }),
      total: this.repo.inboxCounts(status.account.id, hidden).total,
      more: status.hasMore
    }
  }
  // The account's own addresses (its email and its sent mail's From), read again only once the mail
  // cache changed: reading them scans the account's sent mail.
  private own: { accountId: string; revision: number; value: Set<string> } | null = null
  private ownAddresses(account: { id: string; email: string }) {
    const revision = this.repo.revision()
    if (this.own?.accountId !== account.id || this.own.revision !== revision)
      this.own = { accountId: account.id, revision, value: this.repo.ownAddresses(account) }
    return this.own.value
  }
  // Inbox conversations waiting on the user's reply (repository `waiting`), newest first: snoozed
  // conversations and those with a reminder to come are left out.
  private waitingIds(now = Date.now()) {
    const account = this.cachedAccount()
    if (!account) return []
    const hidden = new Set([...this.timerOwner.hidden(account.id), ...this.timerOwner.reminded(account.id)])
    // Mail from another of the user's own accounts is the user writing, not waiting on them.
    const own = new Set([...this.ownAddresses(account), ...this.repo.accounts().map((value) => value.email.toLowerCase())])
    return this.repo.waiting(account.id, own, now, hidden)
  }
  // The rows of the conversations waiting on the user's reply (the Inbox's Waiting on you line).
  waiting(): { rows: (Row & { accountId: string })[]; total: number } {
    const account = this.cachedAccount()
    if (!account) return { rows: [], total: 0 }
    const ids = this.waitingIds()
    const rows = this.repo.rows(account.id, ids.slice(0, 200))
    return {
      rows: ids.flatMap((id) => {
        const row = rows.get(id)
        return row ? [{ ...row, accountId: account.id }] : []
      }),
      total: ids.length
    }
  }
  // The brand logos of the senders a window shows (src/main/mail/logos.ts), from the cache alone
  // or looked up once per domain while online.
  async senderLogos(input: Request<'senderLogos'>) {
    const account = this.account(input.accountId)
    const own = this.ownAddresses(account)
    const wants = input.items.map((item) =>
      wantedLogo(this.repo.senderFacts(input.accountId, item.threadId, item.messageId), own)
    )
    const { items, logos } = await senderLogosFor(this.repo).logos(wants)
    return { items: input.items.map((item, index) => ({ ...item, ...items[index]! })), logos }
  }
  // Unsubscribes from the list a cached message came from, as its headers say: one-click from here
  // (remembered for its sender once the sender confirms), or the mailto: or link the caller opens.
  async unsubscribe(input: Request<'unsubscribe'>) {
    this.account(input.accountId)
    const message = this.repo.thread(input.accountId, input.threadId)?.messages.find((m) => m.id === input.messageId)
    if (!message) throw new AppError('invalid', 'This message is no longer downloaded. Refresh the conversation.')
    const method = unsubscribeMethod(message)
    if (!method) throw new AppError('invalid', 'This message has no unsubscribe link.')
    if (method.kind !== 'oneClick') return method
    let sender: string | undefined
    try {
      sender = draftAddresses(message.from)[0]?.address
    } catch {
      sender = undefined
    }
    try {
      await this.resourceTask((controller) => oneClick(method.url, controller.signal))
    } catch (error) {
      return {
        kind: 'failed' as const,
        message:
          error instanceof Refused && error.retry
            ? 'The sender didn’t answer. Try again later.'
            : 'The sender refused the request.'
      }
    }
    if (sender) this.repo.markUnsubscribed(input.accountId, sender)
    return { kind: 'unsubscribed' as const }
  }
  unsubscribed(input: Request<'unsubscribed'>) {
    this.account(input.accountId)
    return { addresses: this.repo.unsubscribed(input.accountId, input.addresses) }
  }
  mailbox(input: Request<'mailbox'>): Snapshot {
    this.account(input.accountId)
    const { accountId, view, ...window } = input
    // Reminders are local timers: the cache lists them, and there is nothing older to ask Gmail for.
    if (view === 'REMINDERS') {
      const due = this.timerOwner.reminders(accountId)
      const listed = this.repo.onlyWindow(accountId, [...due.keys()], window)
      return {
        status: this.status(),
        ...listed,
        total: this.repo.rows(accountId, [...due.keys()]).size,
        more: false,
        due: Object.fromEntries(listed.rows.flatMap((row) => (due.has(row.id) ? [[row.id, due.get(row.id)!]] : [])))
      }
    }
    return {
      status: this.status(),
      ...this.repo.mailboxWindow(accountId, view, window),
      total: this.repo.mailboxCount(accountId, view),
      more: this.connection === 'connected' && this.backfill.viewMore(view)
    }
  }
  // Scrolling past the conversations downloaded for a view: older ones from Gmail now, urgently but
  // behind what the user does. Inbox conversations come from the background download, made urgent.
  loadOlder(input: Request<'loadOlder'>) {
    this.account(input.accountId, true)
    if (input.view === 'INBOX') return this.backfill.older()
    if (input.view === 'REMINDERS') return { added: 0, more: false }
    const view = input.view
    return this.resourceTask((controller) => this.backfill.olderView(view, controller.signal)).finally(() => this.emit())
  }
  // A Trash, Spam, Starred or Done view opened or refreshed: its listing starts over from the newest
  // page.
  rearmOlder(input: Request<'rearmOlder'>) {
    this.account(input.accountId)
    if (input.view !== 'REMINDERS') this.backfill.rearmView(input.view)
    return null
  }
  // Conversations the window may open next: their bodies download in the background.
  prefetch(input: Request<'prefetch'>) {
    this.account(input.accountId)
    if (this.connection === 'connected') this.prefetcher.want(input.threadIds)
    return null
  }
  private emit() {
    this.changed(this.status())
  }
  // This account signs in again outside this session (Accounts.reconnect, when its stored
  // credentials no longer unlock). While it does, the window sees it connecting, with its Cancel;
  // an attempt that ends without replacing this session puts back what it showed before.
  private held: { connection: Status['connection']; notice: string | null } | null = null
  reconnecting(on: boolean) {
    if (on && !this.held) {
      this.held = { connection: this.connection, notice: this.notice }
      this.connection = 'connecting'
      this.notice = null
    } else if (!on && this.held) {
      this.connection = this.held.connection
      this.notice = this.held.notice
      this.held = null
    } else return
    this.emit()
  }
  private fail(error: unknown) {
    const failure = publicError(error)
    this.notice = failure.message
    if (failure.code === 'expired') this.connection = 'expired'
    this.sync = failure.code === 'offline' ? 'offline' : 'error'
    this.emit()
  }
  connect() {
    if (this.operation || this.disconnecting)
      throw new AppError('busy', 'A mail operation is already running.')
    this.operation = new AbortController()
    if (this.providerLife.signal.aborted) this.providerLife = new AbortController()
    const controller = this.operation
    const previous = { connection: this.connection, notice: this.notice }
    this.connection = 'connecting'
    this.notice = null
    this.emit()
    this.connectTask = (async () => {
      let authorized = false
      try {
        const previousAccount = this.cachedAccount()
        const account = await (this.session
          ? this.session.connect(controller.signal, previousAccount?.email ?? null)
          : this.auth.connect(controller.signal, previousAccount?.email ?? null))
        if (this.session && (account.id !== this.session.accountId || (previousAccount && account.email.toLowerCase() !== previousAccount.email.toLowerCase())))
          throw new AppError('unauthorized', 'The connected mail identity changed. Add the account again.')
        authorized = true
        const latestAccount = this.cachedAccount()
        this.repo.setAccount(this.session && latestAccount
          ? { ...account, provider: 'gmail' as const, label: latestAccount.label }
          : account)
        // Signed in again after a removal a full disk stopped: the user wants it, so no start removes it.
        this.repo.saveSetting(removingKey(account.id), false)
        this.connection = 'connected'
        this.sync = 'idle'
        this.notice = null
      } catch (e) {
        const failure = publicError(e)
        const cancelled = failure.code === 'cancelled'
        // A cancelled sign-in keeps the stored grant as it was, so an expired session stays
        // expired. Anything else is an error, even when it surfaces after the user's Cancel.
        this.connection = !cancelled
          ? 'error'
          : !this.credential()
            ? 'disconnected'
            : previous.connection === 'expired' || (this.session?.stale() ?? this.store.stale())
              ? 'expired'
              : 'connected'
        // The user's own Cancel adds no banner; an expired session keeps the one that explains
        // it. A timeout or a declined consent screen is still explained.
        this.notice =
          !cancelled || !controller.signal.aborted
            ? failure.message
            : this.connection === 'expired'
              ? previous.notice
              : null
      } finally {
        this.operation = null
        this.emit()
      }
      if (authorized && this.connection === 'connected' && !this.disconnecting) await this.refresh()
      return this.status()
    })().finally(() => {
      this.connectTask = null
    })
    return this.connectTask
  }
  async cancel() {
    this.operation?.abort()
    await this.connectTask
    return this.status()
  }
  disconnect() {
    if (this.disconnectTask) return this.disconnectTask
    // Reserve the lifecycle through the last asynchronous protected write. Poll,
    // refresh and reconnect must not start new work while disconnect is draining.
    this.disconnecting = true
    this.disconnectTask = (async () => {
      this.timerOwner.pause()
      this.sendOwner.stop()
      this.operation?.abort()
      this.providerLife.abort()
      this.searchController?.abort()
      this.searchSession = null
      for (const controller of this.resources.keys()) controller.abort()
      await this.connectTask
      await this.syncTask?.catch(() => {})
      await this.searchTask?.catch(() => {})
      await Promise.allSettled([...this.resources.values()])
      const accountId = this.cachedAccount()?.id
      if (this.session) { await this.session.disconnect(); this.session.clear() }
      else { await this.store.setCredential(null); this.auth.clear() }
      if (accountId) this.repo.clearDeliveries(accountId)
      this.connection = 'disconnected'
      this.sync = 'idle'
      this.notice = null
      this.emit()
      return this.status()
    })().finally(() => {
      this.disconnecting = false
      this.sendOwner.resume()
      this.timerOwner.recover(this.cachedAccount()?.id || '')
      this.timerOwner.start()
      this.disconnectTask = null
    })
    return this.disconnectTask
  }
  refresh() {
    if (this.operation || this.disconnecting || this.stopping)
      throw new AppError('busy', 'A mail operation is already running.')
    const account = this.credential()?.account
    if (!account || this.connection !== 'connected')
      throw new AppError('expired', 'Reconnect this account to refresh.')
    const controller = new AbortController()
    this.operation = controller
    this.sync = 'syncing'
    this.notice = null
    this.emit()
    const gmail = this.provider(controller.signal, 'sync')
    const coordinator = new SyncCoordinator(
      this.repo,
      gmail,
      account,
      controller.signal,
      () => this.actionsWaiting > 0
    )
    let refreshed = false
    this.syncTask = (async () => {
      try {
        await coordinator.refresh()
        // Only explicitly confirmed, never-submitted offline intentions replay.
        // Sends, previews, failed and uncertain operations have separate owners.
        const queued = this.repo
          .unresolvedOperations(account.id)
          .filter((value) => value.state === 'queued' && value.replayOnReconnect)
          .sort((a, b) => a.createdAt - b.createdAt)
        if (queued.length) {
          const profile = await gmail.profile()
          if (profile.emailAddress.toLowerCase() !== account.email.toLowerCase())
            throw new AppError(
              'unauthorized',
              'The connected mail identity changed. Reconnect this account.'
            )
          const owner = this.actionOwner(account.id, controller.signal)
          for (const value of queued) {
            if (controller.signal.aborted) throw new AppError('cancelled', 'Replay cancelled.')
            await owner.execute(value.id)
          }
        }
        this.sync = 'idle'
        refreshed = true
      } catch (e) {
        this.fail(e)
      } finally {
        this.operation = null
        this.emit()
        if (refreshed)
          queueMicrotask(() => {
            void this.autoCleanup(account.id).catch(() => {})
            // The rest of the list details, and bodies the window is likely to open.
            if (this.connection === 'connected' && !this.stopping && !this.disconnecting)
              try {
                this.backfill.start()
                this.prefetcher.fill()
                // A Clean start waiting for Gmail, or one a restart interrupted, goes on.
                this.cleaner.resume()
              } catch {
                /* The cache is closing; the next sync starts them. */
              }
          })
      }
      return this.snapshot()
    })().finally(() => {
      this.syncTask = null
    })
    return this.syncTask
  }
  private async autoCleanup(accountId: string) {
    const now = Date.now(), day = 24 * 60 * 60 * 1000
    let started = false
    try {
      const current = this.repo.workflow(accountId)
      if (
        !current.autoCleanup || this.stopping || this.disconnecting || this.connection !== 'connected' ||
        !this.status().canModify ||
        (current.autoCleanupLastRunAt !== null && now - current.autoCleanupLastRunAt < day)
      ) return
      // Record the attempt before queueing it so a failed provider read does not repeat each poll.
      this.workflowOwner.recordAutoCleanup({ accountId, at: now, result: null })
      started = true
      const outcome = await this.actionTask(accountId, async (owner, gmail) => {
        const makeProtected = () => {
          const protectedIds = new Set<string>()
          for (const draft of this.repo.drafts(accountId)) if (draft.threadId) protectedIds.add(draft.threadId)
          for (const timer of this.repo.schedules(accountId))
            if (timer.threadId && ['pending', 'someday', 'checking', 'queued', 'overdue', 'changed', 'returned', 'uncertain'].includes(timer.state))
              protectedIds.add(timer.threadId)
          return protectedIds
        }
        const cutoff = Date.now() - 30 * day
        const appliedBases = new Map<string, string[]>()
        const safety: MailBulkSafety = (thread, phase, message) => {
          if (phase === 'applied') {
            if (message) appliedBases.set(message.id, message.labels)
            return
          }
          const normalizeOwnChange = (id: string, observed: string[]) => {
            const before = appliedBases.get(id)
            if (!before) return observed
            // Ignore only the Inbox/Trash changes this cleanup itself made. Other current
            // labels (including a new star, Important or unread state) remain protective.
            const labels = observed.filter((label) => !(label === 'TRASH' && !before.includes('TRASH')))
            if (before.includes('INBOX') && !labels.includes('INBOX')) labels.push('INBOX')
            return labels
          }
          const checked: Thread = {
            ...thread,
            messages: thread.messages.map((value) => ({
              ...value,
              labels: normalizeOwnChange(value.id, value.labels)
            }))
          }
          let directLabelsSafe = true
          if (message) {
            if (message.threadId !== thread.id || !thread.messages.some((value) => value.id === message.id))
              throw new AppError('cancelled', 'Automatic cleanup stopped because message membership changed.')
            // The single-message labels and full-thread read are separate Gmail reads. Accept
            // only when both observations remain safe; the later full-thread read cannot erase
            // a protective label seen by messageLabels, and vice versa.
            const direct = {
              ...checked,
              messages: checked.messages.map((value) => value.id === message.id
                ? { ...value, labels: normalizeOwnChange(value.id, message.labels) }
                : value)
            }
            directLabelsSafe = autoCleanupEligible(direct, this.repo.workflow(accountId), makeProtected(), cutoff)
          }
          const latest = this.repo.workflow(accountId)
          if (!latest.autoCleanup || this.stopping || this.disconnecting || !directLabelsSafe || !autoCleanupEligible(checked, latest, makeProtected(), cutoff))
            throw new AppError('cancelled', 'Automatic cleanup stopped because this conversation changed or is now protected.')
        }
        const state = this.repo.workflow(accountId)
        if (!state.autoCleanup) throw new AppError('cancelled', 'Automatic cleanup was turned off.')
        const candidates = this.repo.cleanupCandidates(accountId, cutoff, 300)
          .filter((thread) => autoCleanupEligible(thread, state, makeProtected(), cutoff))
          .slice(0, 100)
        if (!candidates.length) return { group: null, operations: [], conversations: 0, applied: 0, failed: 0, unsubmitted: 0, queued: 0, missing: 0, error: null }
        const revision = this.repo.revision(), fresh: Thread[] = []
        for (let index = 0; index < candidates.length; index += 4) {
          const settled = await Promise.allSettled(candidates.slice(index, index + 4).map((thread) => gmail.thread(thread.id, 'metadata')))
          const rejected = settled.find((item) => item.status === 'rejected')
          if (rejected?.status === 'rejected') throw rejected.reason
          fresh.push(...settled.flatMap((item) => item.status === 'fulfilled' ? [item.value] : []))
        }
        if (this.repo.revision() !== revision) throw new AppError('busy', 'Mailbox changed during automatic cleanup preflight.')
        this.repo.cacheSearch(accountId, fresh, revision)
        const latest = this.repo.workflow(accountId)
        if (!latest.autoCleanup) throw new AppError('cancelled', 'Automatic cleanup was turned off.')
        const safe = candidates
          .flatMap((candidate) => {
            const thread = this.repo.thread(accountId, candidate.id)
            return thread ? [thread] : []
          })
          .filter((thread) => autoCleanupEligible(thread, latest, makeProtected(), cutoff))
        if (!safe.length) return { group: null, operations: [], conversations: 0, applied: 0, failed: 0, unsubmitted: 0, queued: 0, missing: 0, error: null }
        return owner.bulk(safe.map((thread) => thread.id), 'trash', undefined, false, safety, true)
      })
      this.workflowOwner.recordAutoCleanup({
        accountId,
        at: now,
        result: {
          operationId: outcome.operations[0]?.id ?? null,
          group: outcome.group,
          conversations: outcome.conversations,
          applied: outcome.applied,
          failed: outcome.failed,
          unsubmitted: outcome.unsubmitted,
          queued: outcome.queued,
          missing: outcome.missing,
          error: outcome.error,
          finishedAt: Date.now()
        }
      })
      this.emit()
    } catch (error) {
      if (!started) return
      const failure = publicError(error)
      try {
        this.workflowOwner.recordAutoCleanup({
          accountId,
          at: now,
          result: {
            operationId: null, group: null, conversations: 0, applied: 0, failed: 0,
            unsubmitted: 0, queued: 0, missing: 0, error: failure.message.slice(0, 1000), finishedAt: Date.now()
          }
        })
        this.emit()
      } catch { /* local storage may be closing; the sync result remains independent */ }
    }
  }
  private actionOwner(accountId: string, signal: AbortSignal, write = true, priority: Priority = 'user') {
    this.account(accountId, write)
    if (write && !this.status().canModify)
      throw new AppError('unauthorized', 'Reconnect this account to grant permission to change mail.')
    return new MailOperations(this.repo, this.provider(signal, priority), accountId, (failure) => {
      if (failure.code === 'expired') {
        this.connection = 'expired'
        this.notice = failure.message
      }
    })
  }
  // Mailbox actions run one at a time in arrival order, after any running sync, so rapid
  // keyboard triage never drops or reorders an action. A sync's read-back pass yields to
  // actions still waiting their turn.
  private actionQueue: Promise<unknown> = Promise.resolve()
  private actionsWaiting = 0
  private actionTask<T>(
    accountId: string,
    task: (owner: MailOperations, provider: MailProvider) => Promise<T>,
    operationId?: string,
    priority: Priority = 'user'
  ): Promise<T> {
    this.actionsWaiting++
    const run = this.actionQueue.then(async () => {
      try {
        for (let waited = 0; this.operation && !this.disconnecting && waited < 60000; waited += 50)
          await new Promise((resolve) => setTimeout(resolve, 50))
      } finally {
        this.actionsWaiting--
      }
      return this.actionTaskNow(accountId, task, operationId, priority)
    })
    this.actionQueue = run.catch(() => {})
    return run
  }
  private async actionTaskNow<T>(
    accountId: string,
    task: (owner: MailOperations, provider: MailProvider) => Promise<T>,
    operationId?: string,
    priority: Priority = 'user'
  ) {
    if (this.operation || this.disconnecting)
      throw new AppError('busy', 'Wait for the current mail operation.')
    const controller = new AbortController()
    this.operation = controller
    const promise = (async () => {
      try {
        const owner = this.actionOwner(accountId, controller.signal, true, priority)
        if (operationId) owner.assertActive(operationId)
        const provider = this.provider(controller.signal, priority)
        const profile = await provider.profile()
        if (
          profile.emailAddress.toLowerCase() !== this.account(accountId, true).email.toLowerCase()
        )
          throw new AppError(
            'unauthorized',
            'The connected mail identity changed. Reconnect this account.'
          )
        return await task(owner, provider)
      } catch (error) {
        if (['offline', 'expired'].includes(publicError(error).code)) this.fail(error)
        throw error
      } finally {
        this.operation = null
        this.emit()
      }
    })()
    this.resources.set(controller, promise)
    try {
      return await promise
    } finally {
      this.resources.delete(controller)
    }
  }
  labels(input: Request<'labels'>) {
    this.account(input.accountId, true)
    return this.resourceTask((controller) => this.provider(controller.signal).labels())
  }
  createLabel(input: Request<'createLabel'>) {
    return this.actionTask(input.accountId, async (_owner, gmail) => {
      const existing = (await gmail.labels()).find(
        (label) => label.name.toLocaleLowerCase() === input.name.toLocaleLowerCase()
      )
      if (existing) throw new AppError('invalid', 'A label with this name already exists.')
      return gmail.createLabel(input.name)
    })
  }
  operations(input: Request<'operations'>) {
    return this.actionOwner(input.accountId, this.providerLife.signal, false).list()
  }
  prepareAction(input: Request<'prepareAction'>) {
    const silent = !!input.silent && input.action === 'read'
    if (this.sync === 'offline')
      return this.actionOwner(input.accountId, this.providerLife.signal).prepare(
        input.threadIds,
        input.action,
        input.labelId,
        undefined,
        true,
        undefined,
        undefined,
        silent
      )
    return this.actionTask(input.accountId, (owner) =>
      owner.prepare(input.threadIds, input.action, input.labelId, undefined, false, undefined, undefined, silent)
    )
  }
  executeAction(input: Request<'executeAction'>) {
    const queued = this.repo.operation(input.accountId, input.id)
    if (queued?.queuedHistory !== undefined) {
      const value = this.actionOwner(input.accountId, this.providerLife.signal).queue(input.id)
      if (this.sync === 'offline') return value
    }
    return this.actionTask(input.accountId, (owner) => owner.execute(input.id), input.id)
  }
  // A bulk action holds the action queue for all of its batches, so nothing else runs between them.
  bulkAction(input: Request<'bulkAction'>) {
    if (this.sync === 'offline')
      return this.actionOwner(input.accountId, this.providerLife.signal).bulk(
        input.threadIds,
        input.action,
        input.labelId,
        true
      )
    return this.actionTask(input.accountId, (owner) =>
      owner.bulk(input.threadIds, input.action, input.labelId)
    )
  }
  cancelAction(input: Request<'cancelAction'>) {
    if (this.operation || this.disconnecting)
      throw new AppError('busy', 'Wait for the current mail operation.')
    // Cancellation is local and remains available without provider authorization.
    return this.actionOwner(input.accountId, this.providerLife.signal, false).cancel(input.id)
  }
  reconcileAction(input: Request<'reconcileAction'>) {
    return this.actionTask(input.accountId, (owner) => owner.reconcile(input.id), input.id)
  }
  retryAction(input: Request<'retryAction'>) {
    return this.actionTask(
      input.accountId,
      (owner) => owner.retry(input.id, input.labelId),
      input.id
    )
  }
  undoAction(input: Request<'undoAction'>) {
    return this.actionTask(input.accountId, (owner) => owner.undo(input.id), input.id)
  }
  // Clean start (src/main/mail/clean.ts): the count reads Gmail at the user's priority, as a
  // search does; the run goes on in the background.
  cleanPreview(input: Request<'cleanPreview'>) {
    this.account(input.accountId, true)
    if (!this.status().canModify)
      throw new AppError('unauthorized', 'Reconnect this account to grant permission to change mail.')
    return this.resourceTask((controller) => this.cleaner.preview(input.before, this.provider(controller.signal)))
  }
  cleanStart(input: Request<'cleanStart'>) {
    this.account(input.accountId, true)
    if (!this.status().canModify)
      throw new AppError('unauthorized', 'Reconnect this account to grant permission to change mail.')
    return this.cleaner.start(input.token)
  }
  cleanControl(input: Request<'cleanControl'>) {
    // Cancel is local; Resume and Undo change mail.
    this.account(input.accountId, input.action !== 'cancel')
    return this.cleaner.control(input.id, input.action)
  }
  // Between a Clean start's batches: a sync that is due runs first, so the run never holds it off.
  private syncBetween() {
    const account = this.cachedAccount()
    const last = account ? this.repo.state(account.id).lastSync : null
    if (!this.operation && (!last || Date.now() - last > 30000)) this.poll()
    return this.syncTask ?? Promise.resolve()
  }
  thread(id: string): Thread {
    const account = this.cachedAccount()
    const thread = account && this.repo.thread(account.id, id)
    if (!thread)
      throw new AppError('invalid', 'This conversation is not downloaded. Refresh while connected.')
    // An opened conversation keeps its bodies a while (repository `evictBodies`).
    this.repo.opened(account.id, id)
    return this.markDownloaded(account.id, thread)
  }
  // The bodies of downloaded conversations (forwarded messages' too), read without counting as
  // opened: those the window may open next, for the probe window to prepare first (probe.ts).
  cachedBodies(ids: string[]) {
    const account = this.cachedAccount()
    if (!account) return []
    return ids.flatMap((id) => messageBodies(this.repo.thread(account.id, id)?.messages ?? []))
  }
  // A downloaded conversation's message labels alone (the reader after an action).
  threadLabels(id: string) {
    const account = this.cachedAccount()
    const thread = account && this.repo.thread(account.id, id)
    if (!thread)
      throw new AppError('invalid', 'This conversation is not downloaded. Refresh while connected.')
    return { id, messages: thread.messages.map((message) => ({ id: message.id, labels: message.labels })) }
  }
  // Without Gmail only downloaded attachments open, so the window says which those are, also on
  // a conversation just read from Gmail, which a later disconnect leaves on screen.
  private markDownloaded(accountId: string, thread: Thread): Thread {
    const downloaded = this.repo.downloadedAttachments(accountId, thread)
    if (!downloaded.size) return thread
    return {
      ...thread,
      messages: thread.messages.map((message) => ({
        ...message,
        attachments: message.attachments.map((attachment) =>
          downloaded.has(`${message.id}/${attachment.id}`)
            ? { ...attachment, downloaded: true }
            : attachment
        )
      }))
    }
  }
  private account(id: string, connected = false) {
    if (connected && this.stopping) throw new AppError('cancelled', 'Volplane is closing.')
    const account = this.cachedAccount()
    if (!account || account.id !== id || (connected && this.disconnecting))
      throw new AppError('unauthorized', 'This account is no longer active.')
    if (
      connected &&
      (this.connection !== 'connected' || this.credential()?.account.id !== id)
    )
      throw new AppError('expired', 'Reconnect this account to search or download.')
    return account
  }
  refreshThread(input: Request<'refreshThread'>) {
    this.account(input.accountId, true)
    if (!this.repo.hasThread(input.accountId, input.id))
      throw new AppError('invalid', 'Search or load this conversation first.')
    return this.resourceTask(async (controller) => {
      // A sync or action that changed this conversation meanwhile makes the read stale; fetch
      // again rather than fail. Changes to other conversations don't conflict.
      for (let attempt = 0; ; attempt++) {
        const revision = this.repo.revision()
        const thread = await this.provider(controller.signal).thread(input.id)
        this.account(input.accountId, true)
        if (controller.signal.aborted) throw new AppError('cancelled', 'Reading cancelled.')
        if (this.repo.cacheBodies(input.accountId, [thread], revision).length)
          return this.markDownloaded(input.accountId, thread)
        if (attempt === 2)
          throw new AppError('busy', 'Mailbox changed while opening. Open the conversation again.')
      }
    })
  }
  private cachedAccount() {
    return this.session ? this.repo.account(this.session.accountId) : this.repo.account()
  }
  private credential() { return this.session ? this.session.credential() : this.store.credential() }
  private provider(signal: AbortSignal, priority: Priority | (() => Priority) = 'user'): MailProvider {
    if (this.session) return this.session.provider(signal, this.providerLife.signal, priority)
    // A search cancellation must not cancel a shared credential refresh for sync.
    return new Gmail(
      () => this.auth.token(this.providerLife.signal),
      signal,
      this.credential()?.account.id,
      priority
    )
  }
  // The matching message IDs of the current search session, in result order, for Ask AI; null
  // when that search is no longer the current one.
  searchMatches(accountId: string, requestId: string) {
    const session = this.searchSession
    return session?.accountId === accountId && session.requestId === requestId
      ? [...session.messageIds]
      : null
  }
  // That session's Gmail query, for what Volplane AI is told the user sees.
  searchQuery(accountId: string, requestId: string) {
    const session = this.searchSession
    return session?.accountId === accountId && session.requestId === requestId ? session.query : null
  }
  // Gmail's own search for Volplane AI, beside the search on screen: one page of matching messages,
  // with every conversation whose matching message the cache lacks read and cached as a search
  // page would be. The AI request's cancel stops it. `budget`, when given, caps how many
  // conversations it reads from Gmail: every read it starts is taken from it, failed or not, so a
  // search that fails partway still accounts for what it read (the rest of the page is left out).
  aiSearch(accountId: string, query: string, pageToken: string | undefined, signal: AbortSignal, budget?: { left: number }) {
    this.account(accountId, true)
    return this.resourceTask(async (controller) => {
      const stop = () => controller.abort()
      signal.addEventListener('abort', stop, { once: true })
      try {
        const revision = this.repo.revision()
        const gmail = this.provider(controller.signal)
        const page = await gmail.search(query, pageToken)
        // Volplane AI reads what it finds, so a message whose body isn't downloaded is read too.
        const cached = new Set(
          this.repo.messagesById(accountId, page.messages.map((m) => m.id)).filter((m) => !m.partial).map((m) => m.id)
        )
        const missing = [...new Set(page.messages.filter((m) => !cached.has(m.id)).map((m) => m.threadId))].slice(0, budget ? Math.max(0, budget.left) : undefined)
        const threads: Thread[] = []
        for (let i = 0; i < missing.length; i += 4) {
          const batch = missing.slice(i, i + 4)
          if (budget) budget.left -= batch.length
          const settled = await Promise.allSettled(batch.map((id) => gmail.thread(id)))
          const failure = settled.find((result) => result.status === 'rejected')
          if (failure?.status === 'rejected') throw failure.reason
          for (const result of settled) if (result.status === 'fulfilled') threads.push(result.value)
          if (controller.signal.aborted) throw new AppError('cancelled', 'Search cancelled.')
        }
        this.account(accountId, true)
        // A conversation that a sync or action changed meanwhile keeps the cache's copy.
        if (threads.length) this.repo.cacheBodies(accountId, threads, revision)
        const now = new Set(this.repo.messagesById(accountId, page.messages.map((m) => m.id)).map((m) => m.id))
        return { messages: page.messages.filter((m) => now.has(m.id)), nextPageToken: page.nextPageToken ?? null }
      } finally {
        signal.removeEventListener('abort', stop)
      }
    })
  }
  // A conversation for Volplane AI: the cached copy, or else read from Gmail and cached. A copy
  // whose bodies aren't downloaded is read whole first while connected; offline it goes as it is,
  // and the AI is told which messages it has only the preview of (context.ts).
  aiThread(accountId: string, threadId: string, signal: AbortSignal) {
    const cached = this.repo.thread(accountId, threadId)
    if (cached && (!cached.messages.some((m) => m.partial) || !this.connectedTo(accountId)))
      return Promise.resolve(cached)
    this.account(accountId, true)
    return this.resourceTask(async (controller) => {
      const stop = () => controller.abort()
      signal.addEventListener('abort', stop, { once: true })
      try {
        const revision = this.repo.revision()
        const thread = await this.provider(controller.signal).thread(threadId)
        this.account(accountId, true)
        this.repo.cacheBodies(accountId, [thread], revision)
        return this.repo.thread(accountId, threadId) ?? thread
      } finally {
        signal.removeEventListener('abort', stop)
      }
    })
  }
  // What Volplane AI may read without Gmail: the inbox as shown (snoozed conversations hidden) and
  // the splits by name.
  aiInbox(accountId: string, options: { unread?: boolean } = {}) {
    this.account(accountId)
    return this.repo.inbox(accountId, { limit: LIST_PAGE, hidden: this.timerOwner.hidden(accountId), ...options })
  }
  aiSplits(accountId: string) {
    const view = this.workflow({ accountId })
    return view.splits.flatMap((split) => {
      const named = view.state.splits.find((value) => value.id === split.id)
      // The labels its rule reads: the Inbox, and Important or the split's own labels.
      const labels = ['INBOX', ...(named?.kind === 'custom' ? named.labels : ['IMPORTANT'])]
      // Every split follows the conversation's local choices too: Important and Other its
      // correction, custom splits where sorting by topic or Move to Split put it.
      const corrected = true
      return named && named.active && !named.hidden
        ? [{ id: split.id, name: named.name, rows: split.rows, labels, corrected }]
        : []
    })
  }
  aiSplitFacts(accountId: string) {
    this.account(accountId)
    return splitFacts(this.repo.workflow(accountId), (id) => this.repo.thread(accountId, id))
  }
  connectedTo(accountId: string) {
    try {
      this.account(accountId, true)
      return true
    } catch {
      return false
    }
  }
  cancelSearch(input: Request<'cancelSearch'>) {
    this.account(input.accountId)
    if (this.searchSession?.requestId === input.requestId) {
      this.searchController?.abort()
      this.searchSession = null
    }
    return null
  }
  search(input: Request<'search'>): Promise<SearchResult> {
    this.account(input.accountId, input.source === 'gmail')
    let parsed: ReturnType<typeof parseSearch>
    try {
      parsed = parseSearch(input.query)
    } catch (e) {
      throw new AppError('invalid', (e as Error).message)
    }
    let session = this.searchSession
    if (input.pageToken) {
      if (
        !session ||
        this.searchController ||
        session.accountId !== input.accountId ||
        session.requestId !== input.requestId ||
        session.query !== parsed.gmail ||
        session.source !== input.source ||
        session.token !== input.pageToken
      )
        throw new AppError('invalid', 'Search page expired. Search again.')
    } else {
      this.searchController?.abort()
      session = {
        accountId: input.accountId,
        requestId: input.requestId,
        query: parsed.gmail,
        source: input.source,
        token: null,
        offset: 0,
        messageIds: new Set(),
        threadIds: new Set(),
        rows: [],
        cacheRevision: this.repo.revision()
      }
      this.searchSession = session
    }
    const current = session!
    const controller = new AbortController()
    this.searchController = controller
    const check = () => {
      this.account(current.accountId, current.source === 'gmail')
      if (controller.signal.aborted || this.searchSession !== current)
        throw new AppError('cancelled', 'Search cancelled.')
    }
    const task = (async (): Promise<SearchResult> => {
      const revision = this.repo.revision()
      const gmail = this.provider(controller.signal)
      // Offsets into a cache that changed since the earlier pages could skip or repeat
      // messages, so a cache session silently reads its pages so far again.
      const reread = input.source === 'cache' && current.cacheRevision !== revision
      if (reread) {
        current.messageIds.clear()
        current.threadIds.clear()
      }
      const page =
        input.source === 'gmail'
          ? await gmail.search(parsed.gmail, current.providerToken)
          : reread
            ? this.repo.search(input.accountId, parsed, 0, current.offset + 20)
            : this.repo.search(input.accountId, parsed, current.offset)
      if (reread) current.offset = 0
      if (input.source === 'cache') current.cacheRevision = revision
      check()
      const ids = [...new Set(page.messages.map((m) => m.threadId))]
      if (input.source === 'gmail') {
        // A result row needs list details only; opening reads the body. Conversations the cache
        // holds with every matching message (history keeps them current) aren't read again.
        const cached = new Set(this.repo.messagesById(input.accountId, page.messages.map((m) => m.id)).map((m) => m.id))
        const missing = ids.filter((id) => page.messages.some((m) => m.threadId === id && !cached.has(m.id)))
        const threads: Thread[] = []
        for (let i = 0; i < missing.length; i += 4) {
          const settled = await Promise.allSettled(
            missing.slice(i, i + 4).map((id) => gmail.thread(id, 'metadata'))
          )
          const failure = settled.find((result) => result.status === 'rejected')
          if (failure?.status === 'rejected') throw failure.reason
          settled.forEach((result) => {
            if (result.status === 'fulfilled') threads.push(result.value)
          })
          check()
        }
        // A page whose matching message vanished cannot silently claim no matches.
        if (
          page.messages.some(
            (m) =>
              !cached.has(m.id) &&
              !threads.some(
                (t) => t.id === m.threadId && t.messages.some((message) => message.id === m.id)
              )
          )
        )
          throw new AppError('provider', 'Mail search changed while loading. Search again.')
        check()
        // Only a concurrent change to a conversation on this page conflicts.
        if (this.repo.changedSince(input.accountId, missing, revision))
          throw new AppError('busy', 'Mailbox changed while searching. Search again.')
        this.repo.cacheSearch(input.accountId, threads, revision)
      }
      check()
      page.messages.forEach((m) => current.messageIds.add(m.id))
      ids.forEach((id) => current.threadIds.add(id))
      current.rows = [...current.threadIds]
        .map((id) => this.repo.row(current.accountId, id))
        .filter((row): row is Row => !!row)
      current.offset += page.messages.length
      const providerToken = 'nextPageToken' in page ? page.nextPageToken : undefined
      current.providerToken = providerToken
      current.token = providerToken || ('hasMore' in page && page.hasMore) ? randomUUID() : null
      return {
        accountId: current.accountId,
        requestId: current.requestId,
        query: current.query,
        source: current.source,
        rows: current.rows,
        messageIds: [...current.messageIds],
        nextPageToken: current.token,
        cachedMessages: this.repo.cachedMessages(current.accountId),
        partialCache: true
      }
    })()
      .catch((e: unknown) => {
        if (this.searchSession === current && publicError(e).code === 'expired') {
          this.connection = 'expired'
          this.notice = publicError(e).message
          this.emit()
        }
        throw e
      })
      .finally(() => {
        if (this.searchController === controller) this.searchController = null
        if (this.searchTask === task) this.searchTask = null
      })
    this.searchTask = task
    return task
  }
  private resource(input: Request<'previewAttachment'>) {
    this.account(input.accountId)
    const message = this.repo
      .thread(input.accountId, input.threadId)
      ?.messages.find((m) => m.id === input.messageId)
    const attachment = message?.attachments.find((a) => a.id === input.attachmentId)
    if (!attachment || !attachment.available)
      throw new AppError(
        'invalid',
        'Attachment not available in this cached message. Refresh the conversation.'
      )
    if (attachment.size > 50000000)
      throw new AppError('invalid', 'This attachment exceeds the 50 MB download limit.')
    return attachment
  }
  // `keep`: the bytes read from Gmail join the attachment cache. A coding task's copy doesn't, so
  // its folder holds the only other copy.
  private async attachmentBytes(input: Request<'previewAttachment'>, signal: AbortSignal, keep = true) {
    const attachment = this.resource(input)
    const cached = this.repo.attachment(input.accountId, input.messageId, attachment)
    if (cached) return cached
    if (this.connection !== 'connected' || this.sync === 'offline')
      throw new AppError('offline', 'Reconnect to load this attachment.')
    const bytes = await this.provider(signal).attachment(
      input.threadId,
      input.messageId,
      attachment
    )
    this.account(input.accountId)
    if (signal.aborted || JSON.stringify(this.resource(input)) !== JSON.stringify(attachment))
      throw new AppError('cancelled', 'Attachment changed while downloading. Open it again.')
    if (keep) this.repo.saveAttachment(input.accountId, input.messageId, attachment, bytes)
    return bytes
  }
  // An attachment's bytes for a coding task the user started: the cached copy, else one read.
  // An AI request's own signal ends the download too: a cancelled answer leaves nothing running.
  aiAttachment(input: Request<'previewAttachment'>, signal?: AbortSignal) {
    return this.resourceTask((controller) => {
      if (signal?.aborted) controller.abort()
      else signal?.addEventListener('abort', () => controller.abort(), { once: true })
      return this.attachmentBytes(input, controller.signal, false)
    })
  }
  private resourceTask<T>(operation: (controller: AbortController) => Promise<T>) {
    if (this.stopping) return Promise.reject<T>(new AppError('cancelled', 'Volplane is closing.'))
    const controller = new AbortController()
    const task = operation(controller).finally(() => this.resources.delete(controller))
    this.resources.set(controller, task)
    return task
  }
  // The remote images a shown message names, from the bodies main holds for it (its own and its
  // forwarded messages'). Works from the cache alone: no Gmail connection is needed.
  // Measured body layouts (src/main/layouts.ts), kept by the cache for messages it holds.
  bodyLayout(accountId: string, messageId: string, key: string) {
    return this.repo.bodyLayout(accountId, messageId, key)
  }
  saveBodyLayout(accountId: string, messageId: string, key: string, value: string) {
    return this.repo.saveBodyLayout(accountId, messageId, key, value)
  }
  remoteImages(input: Request<'remoteImages'>) {
    this.account(input.accountId)
    const message = this.repo
      .thread(input.accountId, input.threadId)
      ?.messages.find((m) => m.id === input.messageId)
    if (!message) throw new AppError('invalid', 'This message is no longer downloaded. Refresh the conversation.')
    const bodies = [message.html, ...(message.forwarded ?? []).map((forwarded) => forwarded.html)]
    // An image a part of the message carries (named by its Content-Location) is the part's to show,
    // never fetched, whatever the window asks.
    const owned = new Set(
      message.attachments.flatMap((part) => {
        const url = remoteImageUrl(part.contentLocation)
        return url ? [url] : []
      })
    )
    return this.resourceTask(async (controller) => ({
      images: await remoteImagesFor(this.repo).images(
        input.accountId,
        bodies,
        input.urls,
        controller.signal,
        owned,
        input.cached === true,
        `${input.threadId}\u0000${input.messageId}`
      )
    }))
  }
  previewAttachment(input: Request<'previewAttachment'>) {
    const attachment = this.resource(input)
    if (!input.document && attachment.size > 10000000)
      return Promise.resolve({
        kind: 'unavailable' as const,
        content: 'Preview unavailable. Download to view this file.'
      })
    return this.resourceTask(async (controller) => {
      const bytes = await this.attachmentBytes(input, controller.signal)
      this.account(input.accountId)
      if (controller.signal.aborted) throw new AppError('cancelled', 'Preview cancelled.')
      if (input.document) {
        if (bytes.length > 50000000 || bytes.subarray(0, 5).toString('ascii') !== '%PDF-')
          throw new AppError('invalid', 'This file cannot be previewed as a PDF. Download to view it.')
        return { kind: 'pdf-document' as const, content: bytes.toString('base64') }
      }
      let preview = bytes.subarray(0, 5).toString('ascii') === '%PDF-'
        ? await previewPdf(bytes)
        : previewBytes(bytes, attachment.mimeType)
      if (preview.kind === 'image' && (await this.shade(input, attachment, bytes, preview.mimeType)))
        preview = { ...preview, darkOnClear: true }
      this.account(input.accountId)
      if (controller.signal.aborted || JSON.stringify(this.resource(input)) !== JSON.stringify(attachment))
        throw new AppError('cancelled', 'Preview cancelled.')
      return preview
    })
  }
  // Whether an image part is dark marks on a transparent ground, kept for the parts asked about
  // lately so reopening a message decodes nothing again.
  private shades = new Map<string, boolean>()
  private async shade(input: Request<'previewAttachment'>, attachment: Attachment, bytes: Buffer, type: ImageType) {
    const key = JSON.stringify([input.accountId, input.messageId, attachment])
    const known = this.shades.get(key)
    if (known !== undefined) return known
    const found = await darkOnClear(bytes, type)
    this.shades.set(key, found)
    if (this.shades.size > 500) this.shades.delete(this.shades.keys().next().value!)
    return found
  }
  downloadAttachment(window: BrowserWindow, input: Request<'downloadAttachment'>) {
    const attachment = this.resource(input)
    return this.resourceTask(async (controller) => {
      const result = await dialog.showSaveDialog(window, {
        title: 'Save attachment',
        defaultPath: safeDownloadName(attachment.filename)
      })
      if (result.canceled || !result.filePath) return { saved: false, filename: null }
      this.account(input.accountId)
      if (controller.signal.aborted) throw new AppError('cancelled', 'Download cancelled.')
      const path = result.filePath
      const inspect = (target: string) =>
        lstat(target).catch((e: NodeJS.ErrnoException) => {
          if (e.code === 'ENOENT') return null
          throw e
        })
      // The save panel already asked before replacing a regular file; never follow links or replace folders.
      const chosen = await inspect(path)
      if (chosen && !chosen.isFile())
        throw new AppError('invalid', 'Choose a file name, not a folder or link.')
      const bytes = await this.attachmentBytes(input, controller.signal)
      this.account(input.accountId)
      if (controller.signal.aborted) throw new AppError('cancelled', 'Download cancelled.')
      const existing = await inspect(path)
      if (existing && (!chosen || !existing.isFile() || existing.ino !== chosen.ino))
        throw new AppError('invalid', 'A file appeared there while downloading. Choose a new filename.')
      const temporary = join(dirname(path), `.volplane-${randomUUID()}.download`)
      try {
        await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' })
        await quarantine(temporary)
        this.account(input.accountId)
        if (controller.signal.aborted) throw new AppError('cancelled', 'Download cancelled.')
        if (existing) {
          // Replacement the user confirmed in the save panel; rename is atomic.
          await rename(temporary, path)
        } else {
          // Atomic no-clobber publication also rejects a destination created while fetching.
          await publishNew(temporary, path)
          await unlink(temporary)
        }
      } catch (e) {
        await unlink(temporary).catch(() => {})
        throw e
      }
      return { saved: true, filename: basename(path) }
    })
  }
  drafts(input: Request<'drafts'>) {
    return this.draftOwner.list(input.accountId).map(draftView)
  }
  // Drafts with Gmail's own adopted first, while connected; offline, the list as it is.
  async adoptDrafts(input: Request<'adoptDrafts'>) {
    if (this.connection !== 'connected') return this.drafts(input)
    return (await this.draftOwner.adoptGmail(input.accountId)).map(draftView)
  }
  draft(input: Request<'draft'>) {
    return draftView(this.draftOwner.get(input.accountId, input.id))
  }
  private draftTask<T>(operation: () => Promise<T>) {
    if (this.stopping) return Promise.reject<T>(new AppError('cancelled', 'Volplane is closing.'))
    const task = operation()
    this.draftJobs.add(task)
    return task.finally(() => this.draftJobs.delete(task))
  }
  // `quote` is main's own (a Volplane AI card's quote); the window's request never carries one.
  createDraft(input: Request<'createDraft'>, quote?: string) {
    return this.draftTask(async () => {
      if (input.mode !== 'new' && input.threadId) {
        const thread = this.repo.thread(input.accountId, input.threadId)
        const message = input.sourceMessageId
          ? thread?.messages.find((value) => value.id === input.sourceMessageId)
          : draftSourceMessage(thread)
        // A reply quotes, and a forward carries, the whole message: its body is read first.
        if (message && (message.partial || (!message.rfcMessageId && input.mode !== 'forward'))) {
          if (this.connection === 'connected')
            await this.refreshThread({ accountId: input.accountId, id: input.threadId })
          else if (message.partial)
            throw new AppError('offline', 'Reconnect to download this message before replying or forwarding.')
        }
      }
      if (this.stopping) throw new AppError('cancelled', 'Volplane is closing.')
      const draft = this.draftOwner.create(input, quote)
      if (draft.originalsPending) {
        try {
          await this.includeDraftAttachments(
            { accountId: draft.accountId, id: draft.id, revision: draft.revision },
            input.mode !== 'forward'
          )
        } catch {
          const current = this.repo.draft(draft.accountId, draft.id)
          current.error =
            'Original attachments could not be included. Include original attachments again before sending.'
          const saved = draftView(this.repo.saveDraft(current))
          this.draftChanged(saved)
          return saved
        }
      }
      return this.workflowOwner.applySignature(this.repo.draft(draft.accountId, draft.id))
    })
  }
  // Main-only explicit account routing. Source locators are resolved only through the source
  // session; copied bytes receive new draft-file identities in the destination account.
  createRoutedDraft(input: Request<'createDraft'>, quote: string, sourceAccountId: string, source: MailService, authorization?: AiMailAuthorization) {
    return this.draftTask(() => source.resourceTask(async (controller) => {
      const validate = () => {
        this.account(input.accountId)
        source.account(sourceAccountId)
        if (!authorization || !authorization.accountIds.includes(input.accountId) || !authorization.accountIds.includes(sourceAccountId) || !aiAuthorizationValid(this.repo, authorization) || this.stopping || source.stopping || controller.signal.aborted)
          throw new AppError('cancelled', 'The accounts or AI settings changed. Ask again for a new card.')
      }
      validate()
      if (input.mode === 'new' || !input.threadId || sourceAccountId === input.accountId)
        throw new AppError('invalid', 'Choose a source conversation and a different sending account.')
      const sourceAccount = source.account(sourceAccountId)
      const thread = this.repo.thread(sourceAccountId, input.threadId)
      const message = input.sourceMessageId
        ? thread?.messages.find((item) => item.id === input.sourceMessageId && !item.labels.includes('DRAFT'))
        : draftSourceMessage(thread)
      if (!thread || !message) throw new AppError('invalid', 'The source message is unavailable.')
      if (message.partial) throw new AppError('invalid', 'Open this conversation first, so its message is downloaded.')
      const original = JSON.stringify(message)
      const attachments = input.mode === 'forward' ? message.attachments : []
      if (attachments.length > 30 || attachments.reduce((total, file) => total + file.size, 0) > 20000000)
        throw new AppError('invalid', 'Original attachments exceed Volplane’s 20 MB or 30 file limit.')
      const files = await mapConcurrent(attachments, 4, async (file) => {
        validate()
        const bytes = await source.attachmentBytes({ accountId: sourceAccountId, threadId: thread.id, messageId: message.id, attachmentId: file.id }, controller.signal)
        validate()
        if (bytes.length !== file.size) throw new AppError('invalid', 'An original attachment changed. Ask again for a new card.')
        return { filename: file.filename, mimeType: file.mimeType, bytes, ...(file.contentId ? { contentId: file.contentId } : {}), contentDisposition: file.contentDisposition || 'attachment' as const }
      })
      if (JSON.stringify(this.repo.thread(sourceAccountId, thread.id)?.messages.find((item) => item.id === message.id)) !== original)
        throw new AppError('busy', 'The source message changed. Ask again for a new card.')
      validate()
      let draft = this.draftOwner.create(input, quote, { account: sourceAccount, thread })
      if (files.length) draft = this.draftOwner.addFiles({ accountId: draft.accountId, id: draft.id, revision: draft.revision }, files)
      return this.workflowOwner.applySignature(draft)
    }))
  }
  saveDraft(input: Request<'saveDraft'>) {
    return draftView(this.draftOwner.edit(input))
  }
  copyAiDraft(source: MailService, sourceAccountId: string, id: string, revision: number, accountId: string, authorization: AiMailAuthorization) {
    this.account(accountId)
    source.account(sourceAccountId)
    if (!authorization.accountIds.includes(accountId) || !aiAuthorizationValid(this.repo, authorization))
      throw new AppError('unauthorized', 'The AI settings changed. Review the sending account again.')
    const draft = source.draftOwner.get(sourceAccountId, id)
    if (draft.revision !== revision || draft.sendId || ['sent', 'discarded', 'uncertain', 'conflict', 'uploading'].includes(draft.state) || draft.pending || draft.originalsPending)
      throw new AppError('busy', 'The draft changed or is busy. Review it in the composer first.')
    const files = draft.fields.attachments.map((file) => {
      const owned = this.repo.draftFile(sourceAccountId, id, file.id)
      if (!owned) throw new AppError('invalid', 'An attachment is unavailable.')
      return { filename: file.filename, mimeType: file.mimeType, bytes: owned.bytes,
        ...(file.contentId ? { contentId: file.contentId } : {}), contentDisposition: file.contentDisposition }
    })
    return draftView(this.draftOwner.copy(draft, accountId, files))
  }
  // Splits divide the Inbox the window lists (snoozed conversations hidden), so their counts and
  // the downloaded count add up with the Inbox tab's.
  workflow(input: Request<'workflow'>) {
    const { accountId, split, ...window } = input
    return this.workflowOwner.view(accountId, {
      hidden: this.timerOwner.hidden(accountId),
      ...(split ? { split, window } : {})
    })
  }
  saveSplits(input: Request<'saveSplits'>) {
    return this.workflowOwner.saveSplits(input)
  }
  saveAutomation(input: Request<'saveAutomation'>) {
    return this.workflowOwner.saveAutomation(input)
  }
  correctSplit(input: Request<'correctSplit'>) {
    return this.workflowOwner.correct(input)
  }
  forgetNoiseFeedback(input: Request<'forgetNoiseFeedback'>) {
    return this.workflowOwner.forgetNoiseFeedback(input)
  }
  restoreNoiseFeedback(input: Request<'restoreNoiseFeedback'>) {
    return this.workflowOwner.restoreNoiseFeedback(input)
  }
  assignSplit(input: Request<'assignSplit'>) {
    return this.workflowOwner.assignSplit(input)
  }
  sortTopics(input: Parameters<PersonalWorkflow['sortTopics']>[0]) {
    return this.workflowOwner.sortTopics(input)
  }
  saveContent(input: Request<'saveContent'>) {
    return this.workflowOwner.saveContent(input)
  }
  contentFromDraft(input: Request<'contentFromDraft'>) {
    return this.workflowOwner.fromDraft(input)
  }
  selectSignature(input: Request<'selectSignature'>) {
    return this.workflowOwner.select(input)
  }
  insertContent(input: Request<'insertContent'>) {
    return this.workflowOwner.insert(input)
  }
  deleteContent(input: Request<'deleteContent'>) {
    this.account(input.accountId)
    return this.repo.deleteContent(input.accountId, input.id, input.revision)
  }
  contactContext(input: Request<'contactContext'>) {
    return this.workflowOwner.contact(input)
  }
  copyContact(input: Request<'copyContact'>) {
    const contact = this.workflowOwner.contact(input)
    clipboard.writeText(contact.address)
    return null
  }
  // The calendar text of a cached message's invite, or its forwarded message's, for Open in Calendar.
  inviteSource(input: Request<'openInvite'>) {
    this.account(input.accountId)
    const message = this.repo
      .thread(input.accountId, input.threadId)
      ?.messages.find((message) => message.id === input.messageId)
    const invite =
      input.forwarded === undefined ? message?.invite : message?.forwarded?.[input.forwarded]?.invite
    if (!invite) throw new AppError('invalid', 'This invite is no longer available. Refresh the conversation.')
    return invite.ics
  }
  readerSource(input: Request<'bindReader'>) {
    this.account(input.accountId)
    const message = this.repo
      .thread(input.accountId, input.threadId)
      ?.messages.find(
        (message) => message.id === input.messageId && !message.labels.includes('DRAFT')
      )
    if (!message) throw new AppError('invalid', 'Quote source unavailable.')
    return createHash('sha256')
      .update(JSON.stringify({ ...message, labels: [] }))
      .digest('hex')
  }
  quickQuote(input: Request<'bindReader'>, text: string) {
    this.readerSource(input)
    const normalized = text.replace(/\r\n?/g, '\n')
    if (
      !normalized.trim() ||
      [...normalized].length > 16384 ||
      Buffer.byteLength(normalized) > 65536 ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(normalized) ||
      [...normalized].some((value) => {
        const code = value.codePointAt(0)!
        return code >= 0xd800 && code <= 0xdfff
      })
    )
      throw new AppError('invalid', 'Select up to 16,384 characters of message text.')
    const draft = this.draftOwner.create(
      {
        accountId: input.accountId,
        mode: 'reply',
        threadId: input.threadId,
        sourceMessageId: input.messageId
      },
      normalized
    )
    return this.workflowOwner.applySignature(draft)
  }
  async uploadDraft(input: Request<'uploadDraft'>) {
    return this.draftTask(async () =>
      draftView(await this.draftOwner.upload(input.accountId, input.id))
    )
  }
  async checkDraft(input: Request<'checkDraft'>) {
    return this.draftTask(async () =>
      draftView(await this.draftOwner.check(input.accountId, input.id))
    )
  }
  schedules(input: Request<'schedules'>) { return this.timerOwner.list(input.accountId) }
  saveSchedule(input: Request<'saveSchedule'>, authorization?: AiMailAuthorization) { return this.timerOwner.put(input, authorization) }
  cancelSchedule(input: Request<'cancelSchedule'>) { return this.timerOwner.cancel(input.accountId, input.id, input.generation) }
  resumeSchedule(input: Request<'resumeSchedule'>) { return this.timerOwner.resume(input.accountId, input.id, input.generation) }
  suspendTimers() { this.timerOwner.pause(); this.sendOwner.stop() }
  // A send that quitting now would cancel or interrupt (see Updates.install).
  sending() { return this.sendOwner.pending() || this.timerOwner.dispatching() }
  resumeTimers(refresh = true) {
    const account = this.cachedAccount()
    if (account) this.timerOwner.recover(account.id)
    this.sendOwner.resume(); this.timerOwner.start(); if (refresh) this.poll()
  }
  identities(input: Request<'identities'>) {
    return this.resourceTask(async (controller) => {
      const account = this.account(input.accountId, true)
      const values = await this.provider(controller.signal).sendAs()
      return values
        .filter((value) => value.isPrimary || value.verificationStatus === 'accepted')
        .map((value) => ({
          email: value.sendAsEmail,
          name: value.displayName || (value.isPrimary ? account.name : ''),
          primary: !!value.isPrimary
        }))
    })
  }
  sends(input: Request<'sends'>) {
    return this.sendOwner.list(input.accountId)
  }
  send(accountId: string, id: string) { return this.sendOwner.view(accountId, id) }
  queueSend(input: Request<'queueSend'>, authorization?: AiMailAuthorization) {
    return this.sendOwner.queue(input, undefined, authorization)
  }
  cancelSend(input: Request<'cancelSend'>) {
    return this.sendOwner.cancel(input.accountId, input.id)
  }
  reconcileSend(input: Request<'reconcileSend'>) {
    return this.sendOwner.reconcile(input.accountId, input.id)
  }
  retrySend(input: Request<'retrySend'>) {
    return this.sendOwner.retry(input)
  }
  async includeDraftAttachments(input: Request<'includeDraftAttachments'>, inlineOnly = false) {
    const draft = this.draftOwner.get(input.accountId, input.id)
    if (draft.revision !== input.revision || draft.sendId || draft.state === 'sent')
      throw new AppError('busy', 'Draft changed. Review it before including files.')
    const source =
      draft.sourceThreadId &&
      this.repo
        .thread(input.accountId, draft.sourceThreadId)
        ?.messages.find((message) => message.id === draft.sourceMessageId)
    if (!source) throw new AppError('invalid', 'Original message unavailable.')
    const inlineIds = new Set(quotedInlineFiles(source).map((file) => file.id))
    const attachments = source.attachments.filter(
      (file) =>
        (!inlineOnly || inlineIds.has(file.id)) &&
        !draft.fields.attachments.some(
          (owned) => owned.contentId && owned.contentId === file.contentId
        )
    )
    if (!attachments.length) return draftView(draft)
    if (
      attachments.length + draft.fields.attachments.length > 30 ||
      attachments.reduce((total, file) => total + file.size, 0) +
        draft.fields.attachments.reduce((total, file) => total + file.size, 0) >
        20000000
    )
      throw new AppError(
        'invalid',
        'Original attachments exceed Volplane’s 20 MB or 30 file limit. No files were included.'
      )
    return this.resourceTask(async (controller) => {
      const gmail = this.provider(controller.signal)
      for (const file of attachments) {
        if (!file.available || file.size > 20000000)
          throw new AppError(
            'invalid',
            'Original attachment unavailable or too large. No files were included.'
          )
      }
      const files = await mapConcurrent(attachments, 4, async (file) => ({
        filename: file.filename,
        mimeType: file.mimeType,
        ...(file.contentId ? { contentId: file.contentId } : {}),
        contentDisposition:
          file.contentDisposition || (inlineIds.has(file.id) ? 'inline' : 'attachment'),
        bytes: await gmail.attachment(source.threadId, source.id, file)
      }))
      this.account(input.accountId, true)
      if (controller.signal.aborted)
        throw new AppError('cancelled', 'Attachment inclusion cancelled.')
      const added = files.filter(
        (file) =>
          !draft.fields.attachments.some(
            (existing) =>
              existing.filename === file.filename &&
              existing.sha256 === createHash('sha256').update(file.bytes).digest('hex') &&
              existing.contentDisposition === file.contentDisposition &&
              (existing.contentId || null) === (file.contentId || null)
          )
      )
      const saved = added.length
        ? this.draftOwner.addFiles(input, added)
        : this.repo.draft(input.accountId, input.id)
      saved.originalsPending = false
      saved.error = null
      const view = draftView(this.repo.saveDraft(saved))
      this.draftChanged(view)
      return view
    })
  }
  async discardDraft(input: Request<'discardDraft'>) {
    return this.draftTask(async () => draftView(await this.draftOwner.discard(input)))
  }
  resolveDraft(input: Request<'resolveDraft'>) {
    return draftView(this.draftOwner.resolve(input))
  }
  recoverDraftEdit(input: Request<'recoverDraftEdit'>) {
    const original = this.draftOwner.get(input.accountId, input.id)
    const recovery = original.recoveries.find((value) => value.id === input.recoveryId)
    if (!recovery) throw new AppError('invalid', 'Recovered edit unavailable.')
    const fresh = this.draftOwner.create({ accountId: original.accountId, mode: 'new' })
    const files = recovery.fields.attachments.map((metadata) => {
      const file = this.repo.draftFile(original.accountId, original.id, metadata.id)
      if (!file) throw new AppError('invalid', 'Recovered attachment unavailable.')
      return { metadata, bytes: file.bytes }
    })
    const saved = this.repo.addDraftFiles(fresh.accountId, fresh.id, files, (draft) => {
      draft.fields = recovery.fields
      draft.revision++
      return draft
    })
    const view = draftView(saved)
    this.draftChanged(view)
    return view
  }
  contacts(input: Request<'contacts'>) {
    const account = this.account(input.accountId)
    const query = input.query.trim().toLocaleLowerCase()
    const own = account.email.toLowerCase()
    const contacts = new Map<string, string>()
    for (const header of this.repo.contactHeaders(input.accountId)) {
      try {
        for (const address of draftAddresses(header)) {
          const lower = address.address.toLowerCase()
          // The account itself and no-reply senders only when their address is being typed.
          if (
            (lower === own || isNoReplyAddress(lower)) &&
            !(query && lower.startsWith(query))
          )
            continue
          if ((address.name + ' ' + address.address).toLocaleLowerCase().includes(query))
            contacts.set(
              address.address,
              address.name
                ? `"${address.name.replace(/"/g, '')}" <${address.address}>`
                : address.address
            )
        }
      } catch {
        /* Invalid received headers never become recipient suggestions. */
      }
    }
    return [...contacts.values()].slice(0, 12)
  }
  exportDraftRecovery(window: BrowserWindow, input: Request<'exportDraftRecovery'>) {
    return this.resourceTask(async (controller) => {
      this.account(input.accountId)
      const recovery = this.draftOwner
        .get(input.accountId, input.id)
        .recoveries.find((value) => value.id === input.recoveryId)
      if (!recovery?.raw) throw new AppError('invalid', 'This version has no original mail MIME.')
      const bytes = Buffer.from(recovery.raw, 'base64url')
      const result = await dialog.showSaveDialog(window, {
        title: 'Export original draft',
        defaultPath: 'Recovered draft.eml'
      })
      if (result.canceled || !result.filePath) return { saved: false, filename: null }
      this.account(input.accountId)
      if (controller.signal.aborted) throw new AppError('cancelled', 'Export cancelled.')
      const existing = await lstat(result.filePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (existing)
        throw new AppError('invalid', 'A file already exists there. Choose a new filename.')
      const temporary = join(dirname(result.filePath), `.volplane-${randomUUID()}.draft`)
      try {
        await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' })
        await quarantine(temporary)
        if (controller.signal.aborted) throw new AppError('cancelled', 'Export cancelled.')
        await publishNew(temporary, result.filePath)
      } finally {
        await unlink(temporary).catch(() => {})
      }
      return { saved: true, filename: basename(result.filePath) }
    })
  }
  // Files a Volplane AI card attaches after the user approved it (src/main/ai/files.ts read them).
  addAiFiles(input: Request<'attachDraft'>, files: { filename: string; mimeType: string; bytes: Buffer }[]) {
    this.account(input.accountId)
    return draftView(this.draftOwner.addFiles(input, files))
  }
  attachDraft(window: BrowserWindow, input: Request<'attachDraft'>) {
    return this.resourceTask(async (controller) => {
      this.account(input.accountId)
      const result = await dialog.showOpenDialog(window, {
        title: 'Attach files',
        properties: ['openFile', 'multiSelections']
      })
      if (result.canceled) return this.draft(input)
      if (controller.signal.aborted) throw new AppError('cancelled', 'Attachment cancelled.')
      const current = this.draftOwner.get(input.accountId, input.id)
      if (current.fields.attachments.length + result.filePaths.length > 30)
        throw new AppError('invalid', 'Choose at most 30 attachments.')
      let total = current.fields.attachments.reduce((size, file) => size + file.size, 0)
      const selected = []
      for (const path of result.filePaths) {
        const info = await stat(path)
        total += info.size
        if (!info.isFile() || total > 20000000)
          throw new AppError('invalid', 'Choose files within the 20 MB attachment limit.')
        selected.push({ path, size: info.size })
      }
      const files = []
      for (const { path, size } of selected) {
        const info = await stat(path)
        if (info.size !== size)
          throw new AppError('invalid', 'The file changed while attaching. Try again.')
        if (!info.isFile() || info.size > 20000000)
          throw new AppError('invalid', 'Choose files within the 20 MB attachment limit.')
        const handle = await open(path, 'r')
        const bounded = Buffer.alloc(size + 1)
        let length = 0
        try {
          for (;;) {
            const { bytesRead } = await handle.read(
              bounded,
              length,
              bounded.length - length,
              length
            )
            length += bytesRead
            if (!bytesRead || length === bounded.length) break
          }
        } finally {
          await handle.close()
        }
        const bytes = bounded.subarray(0, length)
        if (bytes.length !== info.size)
          throw new AppError('invalid', 'The file changed while attaching. Try again.')
        const types: Record<string, string> = {
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.gif': 'image/gif',
          '.webp': 'image/webp',
          '.txt': 'text/plain',
          '.pdf': 'application/pdf'
        }
        files.push({
          filename: basename(path),
          mimeType: types[extname(path).toLowerCase()] || 'application/octet-stream',
          bytes
        })
      }
      if (controller.signal.aborted) throw new AppError('cancelled', 'Attachment cancelled.')
      return draftView(this.draftOwner.addFiles(input, files))
    })
  }
  inlineDraft(input: Request<'inlineDraft'>) {
    const draft = this.draftOwner.get(input.accountId, input.id),
      file = this.repo.draftFile(input.accountId, input.id, input.fileId)
    if (
      !file ||
      !draft.fields.attachments.some((value) => value.id === input.fileId) ||
      file.bytes.length > 10000000 ||
      !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(
        imageType(file.bytes, file.metadata.mimeType) ?? ''
      )
    )
      throw new AppError('invalid', 'Choose an attached PNG, JPEG, GIF or WebP image.')
    if (
      file.metadata.contentId &&
      file.metadata.contentDisposition !== 'attachment' &&
      referencedDraftCids(draft.fields.html).has(file.metadata.contentId)
    )
      return draftView(draft)
    const metadata = {
      ...file.metadata,
      contentId: file.metadata.contentId || `${randomUUID()}@volplane.local`,
      contentDisposition: 'inline' as const
    }
    const alt = metadata.filename
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
    const fields = {
      ...draft.fields,
      format: 'rich' as const,
      attachments: draft.fields.attachments.map((value) =>
        value.id === metadata.id ? metadata : value
      ),
      html: cleanDraftHtml(
        draft.fields.html + `<p><img src="cid:${metadata.contentId}" alt="${alt}"></p>`
      )
    }
    const view = draftView(
      this.repo.promoteDraftFile(input.accountId, input.id, input.revision, metadata, fields)
    )
    this.draftChanged(view)
    return view
  }
  dropDraft(input: Request<'dropDraft'>) {
    const bytes = Buffer.from(input.base64, 'base64')
    if (bytes.toString('base64') !== input.base64)
      throw new AppError('invalid', 'Invalid attachment data.')
    return draftView(
      this.draftOwner.addFiles(input, [
        { filename: input.filename, mimeType: input.mimeType, bytes }
      ])
    )
  }
  poll() {
    if (this.stopping) return
    if (this.connection === 'connected' && !this.operation && !this.disconnecting)
      void this.refresh().catch(() => {})
  }
  async stop() {
    this.stopping = true
    this.timerOwner.pause()
    this.sendOwner.stop()
    this.operation?.abort()
    this.providerLife.abort()
    this.searchController?.abort()
    for (const controller of this.resources.keys()) controller.abort()
    await settleNamed({
      connect: this.connectTask,
      sync: this.syncTask,
      search: this.searchTask,
      disconnect: this.disconnectTask,
      timers: this.timerOwner.stop(),
      drafts: Promise.allSettled([...this.draftJobs]),
      clean: this.cleaner.settled(),
      resources: Promise.allSettled([...this.resources.values()])
    })
  }
}

// The mail service as Volplane AI's tools and approved cards use it: reads go through the cache
// or the Gmail adapter, and every change through the owner that already makes it.
export function aiMail(current: (accountId?: string) => MailService | null): AiMail {
  const service = (accountId?: string) => {
    const value = current(accountId)
    if (!value) throw new AppError('busy', 'This mail account is not ready.')
    return value
  }
  return {
    connected: (accountId) => current(accountId)?.connectedTo(accountId) ?? false,
    gmailSearch: (accountId, query, pageToken, signal, budget) => service(accountId).aiSearch(accountId, query, pageToken, signal, budget),
    thread: (accountId, threadId, signal) => service(accountId).aiThread(accountId, threadId, signal),
    labels: (accountId) => service(accountId).labels({ accountId }),
    inbox: (accountId, options) => service(accountId).aiInbox(accountId, options),
    splits: (accountId) => service(accountId).aiSplits(accountId),
    saveSplits: (input) => service(input.accountId).saveSplits(input),
    sortTopics: (input) => service(input.accountId).sortTopics(input),
    corrections: (accountId) => service(accountId).aiSplitFacts(accountId),
    drafts: (accountId) => service(accountId).drafts({ accountId }),
    draft: (accountId, id) => service(accountId).draft({ accountId, id }),
    schedules: (accountId) => service(accountId).schedules({ accountId }),
    createDraft: (input, quote) => service(input.accountId).createDraft(input, quote),
    createRoutedDraft: (input, quote, sourceAccountId, authorization) => service(input.accountId).createRoutedDraft(input, quote, sourceAccountId, service(sourceAccountId), authorization),
    saveDraft: (input) => service(input.accountId).saveDraft(input),
    addDraftFiles: (input, files) => service(input.accountId).addAiFiles(input, files),
    attachment: (input, signal) => service(input.accountId).aiAttachment(input, signal),
    copyDraft: (sourceAccountId, id, revision, accountId, authorization) => service(accountId).copyAiDraft(service(sourceAccountId), sourceAccountId, id, revision, accountId, authorization),
    discardDraft: (input) => service(input.accountId).discardDraft(input),
    queueSend: (input, authorization) => service(input.accountId).queueSend(input, authorization),
    send: (accountId, id) => service(accountId).send(accountId, id),
    cancelSend: (accountId, id) => service(accountId).cancelSend({ accountId, id }),
    reconcileSend: (accountId, id) => service(accountId).reconcileSend({ accountId, id }),
    retrySend: (accountId, id) => service(accountId).retrySend({ accountId, id, possibleDuplicate: true }),
    bulkAction: (input) => service(input.accountId).bulkAction(input),
    undoAction: (input) => service(input.accountId).undoAction(input),
    saveSchedule: async (input, authorization) => service(input.accountId).saveSchedule(input, authorization),
    cancelSchedule: (input) => service(input.accountId).cancelSchedule(input),
    createLabel: (input) => service(input.accountId).createLabel(input)
  }
}

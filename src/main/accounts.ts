import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Account, accountLabelKey, removingKey, type AccountRemoval, type AccountsView, type ConnectAccount } from '../shared/accounts'
import { MODIFY_SCOPE, type AllInboxes, type Snapshot, type Status } from '../shared/contracts'
import type { DraftView } from '../shared/drafts'
import { mergedWindow, type ListWindow } from '../shared/lists'
import type { MailRepository } from '../data/repository'
import { CredentialStore, type Client } from './auth/credential-store'
import { GoogleAuth } from './auth/oauth'
import { MailService } from './service'
import { Gmail } from './mail/gmail'
import type { MailConnection } from './mail/connection'
import type { AccountPhotos } from './account-photos'
import { AppError } from './errors'
import { mapConcurrent } from './concurrent'
import { passedDraft } from './draft-html'

const CREDENTIAL_LOCATION = /^[a-f0-9-]{36}$/
// A scheduled send in one of these is still to go, or waits for the user to look at it.
const OPEN_TIMER = ['pending', 'checking', 'queued', 'overdue', 'changed']
// A Clean start in one of these has archiving left to do (or Undo has).
const OPEN_CLEAN = ['running', 'waiting', 'stopped']

// What the AI owner does around an account's removal (src/main/ai/service.ts).
export type RemovalAi = { removing(accountId: string): void; removed(accountId: string): Promise<void> }

// Connection and selection have separate lifetimes. Each MailService remains the
// existing owner of a single account's drafts, sends, operations and timers.
export class Accounts {
  private sessions = new Map<string, MailService>()
  private connections = new Map<string, MailConnection>()
  private removing = new Set<string>()
  private pending: AbortController | null = null
  private pollTask: Promise<void> | null = null
  private pendingTask: Promise<Snapshot> | null = null
  // The account whose credentials are in the single store earlier versions used, when that store
  // can't be unlocked (so it can't say whose it is). Reconnecting or removing that account clears it.
  private legacyLocked: string | null = null
  private stopped = false
  constructor(
    private repo: MailRepository,
    private directory: string,
    private legacyStore: CredentialStore,
    private legacyAuth: GoogleAuth,
    private openBrowser: (url: string) => Promise<void>,
    private changed: (status: Status | null) => void,
    private draftChanged: (draft: DraftView) => void,
    private legacyError?: string,
    // Each account's photo (Google's, or one the user chose); without it accounts show their letter.
    private photos?: AccountPhotos
  ) {}
  async load() {
    await this.removeOtherProviders()
    await this.finishRemovals()
    await this.cleanCredentialFolders()
    const credential = this.legacyStore.credential()
    if (credential && !this.repo.account(credential.account.id)) this.repo.setAccount(credential.account)
    const legacyId = credential?.account.id ?? this.repo.accounts()[0]?.id
    const accounts = this.repo.accounts()
    const connections = await mapConcurrent(accounts, 4, async (account) => {
      const location = this.location(account.id)
      try {
        if (!location && account.id === legacyId && this.legacyError) {
          this.legacyLocked = account.id
          throw new AppError('setup', this.legacyError)
        }
        return !location && account.id === legacyId
          ? this.googleConnection(account.id, this.legacyStore, this.legacyAuth)
          : await this.loadConnection(account, await this.accountDirectory(account.id))
      } catch {
        return this.unavailable(account)
      }
    })
    // Completion order never changes the account registry or which fallback is selected.
    accounts.forEach((account, index) => this.bind(account.id, connections[index]!))
  }
  // Outlook, iCloud Mail and Proton Mail accounts saved by 0.4.0 to 0.7.x go for good: their
  // credential folder first, then everything the cache keeps for them (repository.removeAccount).
  // A start interrupted between the two finds the account again and finishes; Gmail accounts are
  // never touched. Their own AI keys go once the AI key owner has loaded (index.ts).
  private async removeOtherProviders() {
    for (const { id, location } of this.repo.otherProviderAccounts()) {
      if (location && CREDENTIAL_LOCATION.test(location))
        await rm(join(this.directory, 'accounts', location), { recursive: true, force: true })
      this.repo.removeAccount(id)
    }
  }
  // A removal that deleted an account's credentials but not yet its cache (a disk too full for the
  // deletion to commit, a crash) is finished here, before anything binds the account again. The
  // mark goes with the account's rows in the repository's own deletion.
  private async finishRemovals() {
    for (const { id } of this.repo.accounts()) {
      if (!this.repo.setting(removingKey(id), (value) => value === true, false)) continue
      const location = this.location(id)
      if (location) await rm(join(this.directory, 'accounts', location), { recursive: true, force: true })
      // The store earlier versions used must let go of it first, or it would bring the account back.
      try {
        await this.forgetLegacy(id, true)
      } catch {
        continue
      }
      try {
        this.repo.removeAccount(id)
      } catch {
        /* Still no room: it loads with no credentials, to be removed again. */
      }
    }
  }
  // The store earlier versions kept their one account in. Once that account has a folder of its
  // own (added again) or is removed, a credential left there would bring the account back at the
  // next start. Adding an account again clears it as best it can; removal must, or the account
  // stays to be removed again (`strict`).
  private async forgetLegacy(id: string, strict = false) {
    // A store that couldn't be unlocked names no account: it is the one that was loaded from it.
    if ((this.legacyStore.credential()?.account.id ?? this.legacyLocked) !== id) return
    try {
      await this.legacyStore.setCredential(null)
      this.legacyAuth.clear()
      this.legacyLocked = null
    } catch (error) {
      if (strict) throw error
    }
  }
  private unavailable(account: Account): MailConnection {
    const personal = this.personalClient(account.id)
    const message = personal
      ? 'Your Google credentials couldn’t be unlocked. Choose your JSON file again in Settings → Account → More.'
      : 'This account could not unlock its credentials. Reconnect to sign in again.'
    return {
      accountId: account.id, issue: message,
      configured: () => !personal && !!this.legacyStore.client(),
      canModify: () => false, credential: () => null, stale: () => true,
      connect: async () => { throw new AppError('setup', message) },
      disconnect: async () => {}, clear: () => {},
      provider: () => { throw new AppError('setup', message) }
    }
  }
  private assertLabel(label: string, except?: string) {
    const key = accountLabelKey(label)
    if (this.repo.accounts().some(a => a.id !== except &&
      [a.label || a.email, a.email].some(value => accountLabelKey(value) === key)))
      throw new AppError('invalid', 'Choose a different account label.')
  }
  // Remember both sides of a vault swap before writing. Only the committed location survives
  // a crash. If Windows keeps a file locked, the next launch retries the unused folder.
  private cleanupList() {
    return this.repo.setting<string[]>('google-folder-cleanup', value =>
      Array.isArray(value) ? value.filter(item => typeof item === 'string' && CREDENTIAL_LOCATION.test(item)) : [], [])
  }
  private async cleanCredentialFolders() {
    const candidates = this.cleanupList()
    if (!candidates.length) return
    const live = new Set(this.repo.accounts().map(account => this.location(account.id)))
    const retry: string[] = []
    for (const location of candidates) {
      if (live.has(location)) continue
      try { await rm(join(this.directory, 'accounts', location), { recursive: true, force: true }) }
      catch { retry.push(location) }
    }
    try { this.repo.saveSetting('google-folder-cleanup', retry) } catch { /* Retry at launch. */ }
  }
  private personalClient(id: string) {
    return this.repo.setting(`personal-client:${id}`, value => value === true, false)
  }
  private location(id: string) {
    return this.repo.setting(`account-credentials:${id}`, value =>
      typeof value === 'string' && CREDENTIAL_LOCATION.test(value) ? value : null, null)
  }
  private async accountDirectory(id: string) {
    const location = this.location(id) ?? randomUUID()
    const directory = join(this.directory, 'accounts', location)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    if (!this.location(id)) this.repo.saveSetting(`account-credentials:${id}`, location)
    return directory
  }
  private googleConnection(id: string, store: CredentialStore, auth: GoogleAuth): MailConnection {
    return {
      accountId: id,
      configured: () => !!store.client(),
      canModify: () => !!store.credential()?.scope.split(/\s+/).includes(MODIFY_SCOPE),
      credential: () => store.credential(), stale: () => store.stale(),
      connect: (signal, expected) => auth.connect(signal, expected),
      disconnect: forgetClient => store.setCredential(null, forgetClient ? null : store.issuer()), clear: () => auth.clear(),
      accessToken: signal => auth.token(signal), revoke: () => auth.revoke(),
      provider: (signal, lifetime, priority) => new Gmail(() => auth.token(lifetime), signal, id, priority)
    }
  }
  private async loadConnection(account: Account, directory: string): Promise<MailConnection> {
    const personal = this.personalClient(account.id)
    const store = new CredentialStore(directory, personal ? 'saved' : undefined)
    await store.load()
    if (personal && !store.client()) throw new AppError('setup', 'Choose your Google JSON file again.')
    this.assertCredential(account, store.credential()?.account)
    return this.googleConnection(account.id, store, new GoogleAuth(store, this.openBrowser))
  }
  private assertCredential(account: Account, stored?: Account | null) {
    if (stored && (stored.id !== account.id || stored.email.toLowerCase() !== account.email.toLowerCase()))
      throw new AppError('setup', 'This mailbox credential belongs to another account.')
  }
  private readonly draftPushes = new Map<string, Promise<void>>()
  private pushDraft(draft: DraftView) {
    const key = `${draft.accountId}\u0000${draft.id}`
    const pushed = (this.draftPushes.get(key) ?? Promise.resolve())
      .then(() => passedDraft(draft))
      .then(this.draftChanged)
      .catch(() => {})
      .finally(() => {
        if (this.draftPushes.get(key) === pushed) this.draftPushes.delete(key)
      })
    this.draftPushes.set(key, pushed)
  }
  private bind(id: string, connection: MailConnection) {
    const service = new MailService(this.repo, this.legacyStore, this.legacyAuth,
      status => this.changed(status),
      // A draft's HTML reaches a window only once the probe window prepared it (draft-html.ts),
      // each draft's changes in the order they came.
      draft => this.pushDraft(draft), connection)
    this.sessions.set(id, service)
    this.connections.set(id, connection)
    return service
  }
  service(id?: string): MailService {
    const key = id ?? this.repo.account()?.id
    const service = key ? this.sessions.get(key) : undefined
    if (!service) throw new AppError('unauthorized', 'Select a connected mail account.')
    return service
  }
  selectedId() { return this.repo.account()?.id ?? null }
  has(id: string) { return this.sessions.has(id) }
  view(): AccountsView {
    return {
      accounts: this.repo.accounts().map(account => {
        const status = this.sessions.get(account.id)?.status()
        return {
          account, connection: status?.connection ?? 'error', sync: status?.sync ?? 'error',
          notice: status?.notice ?? null, configured: status?.configured ?? false,
          canModify: status?.canModify ?? false,
          ...(this.personalClient(account.id) ? { personalClient: true } : {}),
          ...(this.photos?.photo(account.id) ? { photo: this.photos.photo(account.id) } : {}),
          ...(this.photos?.chosen(account.id) ? { photoChosen: true } : {}),
          unread: this.repo.inboxCounts(account.id).unread,
          ...(status?.revision !== undefined ? { revision: status.revision } : {})
        }
      }),
      selectedAccountId: this.repo.account()?.id ?? null,
      configured: !!this.legacyStore.client(),
      connecting: !!this.pending
    }
  }
  snapshot(id?: string, window?: ListWindow): Snapshot {
    if (id || this.repo.account()) return this.service(id).snapshot(window)
    return { rows: [], status: {
      account: null, connection: this.legacyStore.client() ? 'disconnected' : 'setup',
      configured: !!this.legacyStore.client(), sync: 'idle', notice: null, lastSync: null,
      hasMore: false, cachedCount: 0, canModify: false, revision: this.repo.revision()
    } }
  }
  // All inboxes: every saved account's Inbox from the cache, merged newest first (then by
  // conversation ID, then account). Each account answers the same window (its first rows, the rows
  // after a key or through one), so the merged page is exactly the window over all of them.
  allInboxes(window: ListWindow = {}): AllInboxes {
    const parts = this.repo.accounts().flatMap(account => {
      const service = this.sessions.get(account.id)
      return service ? [{ accountId: account.id, ...service.snapshot(window) }] : []
    })
    return {
      ...mergedWindow(parts, window),
      total: parts.reduce((sum, part) => sum + (part.total ?? part.rows.length), 0)
    }
  }
  // Every saved account's conversations waiting on the user's reply, newest first.
  waiting() {
    const parts = this.repo.accounts().flatMap(account => {
      const service = this.sessions.get(account.id)
      return service ? [service.waiting()] : []
    })
    return {
      rows: parts.flatMap(part => part.rows).sort((a, b) => b.date - a.date || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, 200),
      total: parts.reduce((sum, part) => sum + part.total, 0)
    }
  }
  select(id: string) {
    this.service(id)
    this.repo.selectAccount(id)
    this.changed(this.service(id).status())
    return this.snapshot(id)
  }
  rename(id: string, label: string) {
    const current = this.repo.account(id)
    if (!current) throw new AppError('invalid', 'This account is unavailable.')
    this.assertLabel(label, id)
    const updated = Account.parse({ ...current, label })
    this.repo.setAccount(updated)
    this.changed(this.service(id).status())
    return updated
  }
  connect(input: ConnectAccount, client?: Client): Promise<Snapshot> {
    if (!!input.clientHandle !== !!client)
      return Promise.reject(new AppError('setup', 'Choose your Google JSON file again.'))
    const expected = input.replaceAccountId ? this.repo.account(input.replaceAccountId) : undefined
    if (input.replaceAccountId && !expected)
      return Promise.reject(new AppError('invalid', 'This account is unavailable.'))
    if (this.pendingTask) return Promise.reject(new AppError('busy', 'An account connection is already running.'))
    const task = this.connectNew(expected ?? undefined, client)
    this.pendingTask = task
    return task.finally(() => { if (this.pendingTask === task) this.pendingTask = null })
  }
  // Whether the account's stored credentials no longer unlock. Such an account can't refresh its
  // own grant (its connection only refuses), so Reconnect signs in again instead (reconnect).
  locked(id: string) { return !!this.connections.get(id)?.issue }
  // Reconnect for an account whose credentials no longer unlock: the sign-in that adds an account,
  // into a new credential folder, hinted at that mailbox and refused when Google returns another.
  // Its label, cached mail and everything else kept for it stay as they are.
  reconnect(id: string): Promise<Snapshot> {
    if (this.personalClient(id))
      return Promise.reject(new AppError('setup', 'Choose your Google JSON file again in Settings → Account → More.'))
    const expected = this.repo.account(id)
    if (!expected) return Promise.reject(new AppError('invalid', 'This account is unavailable.'))
    if (this.pendingTask) return Promise.reject(new AppError('busy', 'An account connection is already running.'))
    // The session that only refuses shows as connecting meanwhile, so the window offers Cancel;
    // unless a new session took its place, it then shows again what it showed before.
    const locked = this.sessions.get(id)
    locked?.reconnecting(true)
    const task = this.connectNew(expected)
      .then((result) => (this.repo.account()?.id === id ? this.select(id) : result))
      .finally(() => { if (this.sessions.get(id) === locked) locked?.reconnecting(false) })
    this.pendingTask = task
    return task.finally(() => { if (this.pendingTask === task) this.pendingTask = null })
  }
  private assertCanReplace(id: string) {
    const session = this.sessions.get(id)
    if (session?.sending() || (!this.locked(id) && session?.status().connection === 'connecting'))
      throw new AppError('busy', 'Wait for this account to finish sending or signing in, then try again.')
  }
  private async connectNew(expected?: Account, client?: Client) {
    if (this.pending || this.stopped) throw new AppError('busy', 'An account connection is already running.')
    // Only a replacement names a mailbox before consent. Check again after Google returns,
    // since a scheduled send can start while the browser is open.
    if (expected) {
      if (this.removing.has(expected.id)) throw new AppError('invalid', 'This account is unavailable.')
      this.assertCanReplace(expected.id)
    }
    const controller = new AbortController()
    this.pending = controller
    this.changed(null)
    const location = randomUUID()
    const directory = join(this.directory, 'accounts', location)
    try {
      this.repo.saveSetting('google-folder-cleanup', [...this.cleanupList(), location])
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const store = new CredentialStore(directory, client)
      await store.load()
      const auth = new GoogleAuth(store, this.openBrowser)
      let account: Account = await auth.connect(controller.signal, expected?.email ?? null)
      const connection = this.googleConnection(account.id, store, auth)
      if (controller.signal.aborted || this.stopped) {
        await connection.disconnect(true); connection.clear()
        throw new AppError('cancelled', 'Account connection cancelled.')
      }
      if (expected && (account.id !== expected.id || account.email.toLowerCase() !== expected.email.toLowerCase())) {
        await connection.disconnect(true); connection.clear()
        throw new AppError('unauthorized', 'The connected mail identity changed. Add the account again.')
      }
      const previous = this.repo.account(account.id)
      const session = this.sessions.get(account.id)
      if ((expected && !previous) || this.removing.has(account.id))
        throw new AppError('invalid', 'This account is unavailable.')
      if (previous && !expected && (client || this.personalClient(account.id)))
        throw new AppError('invalid', 'This account is already in Volplane. Change its Google credentials in Settings → Account → More.')
      if (previous && !expected && session?.status().connection === 'connected') {
        await connection.disconnect(true); connection.clear()
        return this.snapshot(account.id)
      }
      if (!previous && this.repo.accounts().length >= 100) {
        await connection.disconnect(true); connection.clear()
        throw new AppError('invalid', 'Volplane supports up to 100 saved accounts.')
      }
      this.assertCanReplace(account.id)
      const oldConnection = this.connections.get(account.id)
      account = Account.parse({ ...account, provider: 'gmail', ...(previous?.label ? { label: previous.label } : {}) })
      // An account saved before (expired, or one whose credentials no longer unlock) leaves its
      // old folder for this one. Its refresh token goes with it, so none stays on disk that a
      // later Remove would no longer find.
      const earlier = previous ? this.location(account.id) : null
      if (earlier) this.repo.saveSetting('google-folder-cleanup', [...this.cleanupList(), earlier])
      await session?.stop()
      // Connected again after a removal a full disk stopped: the user wants it, so no start removes it.
      try {
        if (controller.signal.aborted || this.stopped)
          throw new AppError('cancelled', 'Account connection cancelled.')
        this.repo.saveSetting(removingKey(account.id), false)
        this.repo.connectAccount(account, location, !!client)
      } catch (error) {
        if (oldConnection && !this.stopped) { this.bind(account.id, oldConnection); this.poll() }
        throw error
      }
      this.bind(account.id, connection)
      // Switching changes this device only. Revoking at Google would sign other devices out
      // and can invalidate the new grant too when both clients belong to the same project.
      if (earlier) await oldConnection?.disconnect(true).catch(() => {})
      oldConnection?.clear()
      await this.forgetLegacy(account.id)
      const result = this.repo.accounts().length === 1 ? this.select(account.id) : this.snapshot(account.id)
      this.poll()
      this.refreshPhoto(account.id, true)
      return result
    } finally {
      await this.cleanCredentialFolders()
      this.pending = null
      this.changed(null)
    }
  }
  cancelConnection() { this.pending?.abort() }
  // What removing the account would lose that only this computer holds: scheduled sends, sends in
  // the outbox (a failed or uncertain one), drafts Gmail doesn't have yet and an unfinished Clean
  // start. `sending` is a send in its Undo delay or on its way, which removal waits for.
  removal(id: string): AccountRemoval {
    const service = this.service(id)
    const clean = service.status().clean
    return {
      sending: service.sending(),
      scheduled: this.repo.schedules(id).filter(timer => timer.kind === 'send' && OPEN_TIMER.includes(timer.state)).length,
      outbox: this.repo.sends(id).filter(send => send.state !== 'accepted' && send.state !== 'cancelled').length,
      drafts: this.repo.drafts(id).filter(draft => draft.state !== 'synced' &&
        !!(draft.fields.to || draft.fields.cc || draft.fields.subject || draft.fields.text.trim() || draft.fields.attachments.length)).length,
      clean: !!clean && (OPEN_CLEAN.includes(clean.undo) || (clean.undo === 'none' && OPEN_CLEAN.includes(clean.state)))
    }
  }
  // Removes an account for good: its session and timers stop, its Google grant is revoked
  // (best effort) and its credential folder deleted, and everything the cache keeps for it goes
  // (repository.removeAccount), its own AI keys with it (`ai`). Nothing in Gmail changes. When it
  // was on screen the next account comes on screen; the snapshot returned is that of the account on
  // screen, or the empty one when none is left.
  async remove(id: string, ai?: RemovalAi): Promise<Snapshot> {
    const service = this.service(id)
    if (this.pending) throw new AppError('busy', 'Finish signing in before removing an account.')
    if (this.removing.has(id)) throw new AppError('busy', 'This account is already being removed.')
    if (service.sending()) throw new AppError('busy', 'A message is being sent. Remove the account once it has left.')
    this.removing.add(id)
    try {
      // Marked before anything stops, so a start finishes a removal the cache couldn't commit.
      this.repo.saveSetting(removingKey(id), true)
      const connection = this.connections.get(id)
      const locked = this.locked(id)
      const all = this.repo.accounts()
      const onScreen = this.repo.account()?.id === id
      const next = all[(all.findIndex(account => account.id === id) + 1) % all.length]
      const location = this.location(id)
      ai?.removing(id)
      const clean = service.status().clean
      if (clean) try { service.cleanControl({ accountId: id, id: clean.id, action: 'cancel' }) } catch { /* Already over. */ }
      await service.stop()
      // The grant is revoked at Google with the refresh token as it is now, and never holds removal
      // up: a refusal or no connection leaves it listed in the Google Account.
      const revoked = (async () => { try { await connection?.revoke?.() } catch { /* Best effort. */ } })()
      try {
        await connection?.disconnect(true)
        connection?.clear()
        await this.forgetLegacy(id, true)
        // A record that couldn't be unlocked was never written empty: its folder must go.
        if (locked && location) await rm(join(this.directory, 'accounts', location), { recursive: true, force: true })
      } catch (error) {
        // The credential could not be deleted (protected storage): the account stays, running again.
        this.repo.saveSetting(removingKey(id), false)
        if (connection) { this.bind(id, connection); this.poll() }
        throw error
      }
      // Its refresh token is already erased (disconnect wrote the record empty, or the folder of
      // one that couldn't be unlocked went above); a folder a lock keeps (Windows) holds nothing
      // secret and never stops the removal halfway.
      if (location && CREDENTIAL_LOCATION.test(location))
        await rm(join(this.directory, 'accounts', location), { recursive: true, force: true }).catch(() => {})
      this.sessions.delete(id)
      this.connections.delete(id)
      this.photos?.forget(id)
      this.repo.removeAccount(id)
      if (onScreen && next && next.id !== id) this.repo.selectAccount(next.id)
      await ai?.removed(id)
      await revoked
      this.changed(null)
      return this.snapshot()
    } finally { this.removing.delete(id) }
  }
  // A photo from an image file the user chose, or Google's again (null bytes).
  setPhoto(id: string, bytes: Buffer | null) {
    this.service(id)
    if (!this.photos) throw new AppError('invalid', 'Photos are not available.')
    if (!this.photos.choose(id, bytes)) throw new AppError('invalid', 'Volplane could not read this image. Choose a PNG or JPEG photo.')
    this.changed(null)
    return this.view()
  }
  // Google's photo for an account, read when it connects and then at most once a day.
  private refreshPhoto(id: string, connecting = false) {
    const connection = this.connections.get(id)
    const token = connection?.accessToken?.bind(connection)
    if (!this.photos || !token || this.stopped || this.removing.has(id) || !(connecting || this.photos.due(id))) return
    void this.photos.refresh(id, token).then(changed => { if (changed && this.sessions.has(id)) this.changed(null) })
  }
  poll() {
    if (this.stopped || this.pollTask) return
    const selected = this.repo.account()?.id
    const sessions = [...this.sessions.entries()].sort(([a], [b]) => Number(b === selected) - Number(a === selected))
    let index = 0
    const worker = async () => {
      while (!this.stopped && index < sessions.length) {
        const [id, service] = sessions[index++]!
        // An account removed while the poll was under way has no session of this service any more.
        if (this.sessions.get(id) !== service) continue
        // refresh() refuses at once (a mail operation running, a disconnect) by throwing, not
        // rejecting: the next poll tries again.
        if (service.status().connection === 'connected' && service.status().sync !== 'syncing') {
          this.refreshPhoto(id)
          await Promise.resolve().then(() => service.refresh()).catch(() => {})
        }
      }
    }
    this.pollTask = Promise.all([worker(), worker()]).then(() => {}).finally(() => { this.pollTask = null })
  }
  // Whether the accounts' credentials could be read: one of them unlocked, or there are none.
  unlocked() {
    const connections = [...this.connections.values()]
    return !connections.length || connections.some((connection) => !connection.issue)
  }
  // Something every account's status shows changed (the cache's compaction moved on).
  statusChanged() { for (const service of this.sessions.values()) this.changed(service.status()) }
  sending() { return [...this.sessions.values()].some(s => s.sending()) }
  suspendTimers() { for (const service of this.sessions.values()) service.suspendTimers() }
  resumeTimers() { for (const service of this.sessions.values()) service.resumeTimers(false); this.poll() }
  async stop() { this.stopped = true; this.pending?.abort(); await this.pendingTask?.catch(() => {}); await Promise.allSettled([...this.sessions.values()].map(s => s.stop())); await this.pollTask }
}

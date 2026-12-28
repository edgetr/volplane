// @vitest-environment node
import { expect, it, vi } from 'vitest'
import type { MailRepository } from '../src/data/repository'
import type { CredentialStore } from '../src/main/auth/credential-store'
import type { GoogleAuth } from '../src/main/auth/oauth'
import { MailService } from '../src/main/service'
import { AppError, GmailUnavailable } from '../src/main/errors'
import { MODIFY_SCOPE, type MailOperation } from '../src/shared/contracts'
import { SETTLE_CHUNK } from '../src/main/mail/sync'

const provider = vi.hoisted(() => ({
  history: vi.fn(),
  thread: vi.fn(),
  profile: vi.fn(),
  labels: vi.fn(),
  createLabel: vi.fn()
}))
vi.mock('electron', () => ({ app: {}, dialog: {}, safeStorage: {} }))
vi.mock('../src/main/mail/gmail', () => ({
  Gmail: class {
    history = provider.history
    thread = provider.thread
    profile = provider.profile
    labels = provider.labels
    createLabel = provider.createLabel
  }
}))
const account = { id: 'boundary', email: 'boundary@example.invalid', name: 'Boundary' }
// The repository fields every MailService reads at construction and for status.
const repoWith = (extra: Record<string, unknown> = {}) =>
  ({
    sends: () => [],
    schedules: () => [],
    clearDeliveries: vi.fn(),
    account: () => account,
    state: () => ({ lastSync: 1 }),
    inbox: () => [], inboxWindow: () => ({ rows: [], rest: false }), inboxCounts: () => ({ total: 0, unread: 0 }), backfill: () => [],
    revision: () => 0,
    skippedThreads: () => 0, compactionProgress: () => null, opened: () => {},
    ...extra
  }) as unknown as MailRepository
// A repository whose sync has a cursor and a read-back queue.
const syncingRepo = (extra: Record<string, unknown>) =>
  repoWith({
    state: () => ({ cursor: 'baseline', pageToken: null, windowSize: 20, lastSync: 1 }),
    threadForMessage: () => undefined,
    hasThread: () => true,
    commit: vi.fn(),
    unresolvedOperations: () => [],
    ...extra
  })
const connectedStore = () =>
  ({
    client: () => ({}),
    stale: () => false,
    credential: () => ({ account, scope: MODIFY_SCOPE })
  }) as unknown as CredentialStore

it('cancels only the matching cached account locally without a provider grant or request', () => {
  let operation: MailOperation = {
    id: 'preview',
    accountId: account.id,
    action: 'archive',
    labelId: null,
    createdAt: 1,
    state: 'queued',
    inboxThreadIds: ['thread'],
    undoneBy: null,
    undoOf: null,
    items: [
      {
        threadId: 'thread',
        messageId: 'message',
        before: ['INBOX'],
        delta: { add: [], remove: ['INBOX'] },
        state: 'queued',
        confirmedHistory: null,
        error: null,
        undoable: false
      }
    ]
  }
  const repo = repoWith({
    operation: (id: string) => (id === account.id ? structuredClone(operation) : null),
    saveOperation: (value: MailOperation) => {
      operation = value
    }
  })
  const credential = vi.fn(() => null),
    accessToken = vi.fn()
  const service = new MailService(
    repo,
    { client: () => ({}), stale: () => false, credential } as unknown as CredentialStore,
    { accessToken } as unknown as GoogleAuth,
    () => {}
  )
  expect(service.status().canModify).toBe(false)
  expect(() => service.cancelAction({ accountId: 'other', id: 'preview' })).toThrow(
    'no longer active'
  )
  expect(service.cancelAction({ accountId: account.id, id: 'preview' }).state).toBe('cancelled')
  expect(accessToken).not.toHaveBeenCalled()
})

it('reserves disconnect ownership while draining sync and writing protected credentials', async () => {
  let finishHistory!: (value: unknown) => void, finishClear!: () => void, clearStarted!: () => void
  const history = new Promise((resolve) => {
    finishHistory = resolve
  })
  const cleared = new Promise<void>((resolve) => {
    finishClear = resolve
  })
  const started = new Promise<void>((resolve) => {
    clearStarted = resolve
  })
  provider.history.mockReturnValue(history)
  const commit = vi.fn()
  const repo = repoWith({
    state: () => ({ cursor: 'baseline', pageToken: null, windowSize: 20, lastSync: 1 }),
    commit
  })
  let credential: { account: typeof account } | null = { account }
  const store = {
    client: () => ({}),
    stale: () => false,
    credential: () => credential,
    setCredential: async () => {
      clearStarted()
      await cleared
      credential = null
    }
  } as unknown as CredentialStore
  const auth = { clear: vi.fn() } as unknown as GoogleAuth
  const service = new MailService(repo, store, auth, () => {})
  const syncing = service.refresh()
  const disconnecting = service.disconnect()
  expect(service.disconnect()).toBe(disconnecting)
  finishHistory({ history: [], historyId: 'later' })
  await syncing
  await started
  service.poll()
  expect(() => service.refresh()).toThrow('already running')
  expect(() => service.connect()).toThrow('already running')
  expect(provider.history).toHaveBeenCalledOnce()
  expect(commit).not.toHaveBeenCalled()
  finishClear()
  expect((await disconnecting).connection).toBe('disconnected')
  expect(repo.clearDeliveries).toHaveBeenCalledWith(account.id)
  service.poll()
  expect(provider.history).toHaveBeenCalledOnce()
  expect(commit).not.toHaveBeenCalled()
  expect(credential).toBeNull()
  expect(auth.clear).toHaveBeenCalledOnce()
})

it('disconnect dominates a cancelled reconnect with a previous grant', async () => {
  let rejectConnect!: (error: Error) => void
  const connecting = new Promise<never>((_resolve, reject) => {
    rejectConnect = reject
  })
  const repo = repoWith()
  let credential: { account: typeof account } | null = { account }
  const clear = vi.fn(async () => {
    credential = null
  })
  const store = {
    client: () => ({}),
    stale: () => false,
    credential: () => credential,
    setCredential: clear
  } as unknown as CredentialStore
  const auth = { connect: () => connecting, clear: vi.fn() } as unknown as GoogleAuth
  const service = new MailService(repo, store, auth, () => {})
  const reconnecting = service.connect()
  const disconnecting = service.disconnect()
  rejectConnect(new AppError('cancelled', 'Cancelled'))
  await reconnecting
  expect((await disconnecting).connection).toBe('disconnected')
  expect(clear).toHaveBeenCalledOnce()
  expect(credential).toBeNull()
})

it('the user cancelling sign-in keeps the previous connection and leaves no notice; a timeout or failure still does', async () => {
  const repo = repoWith()
  let credential: { account: typeof account } | null = { account }
  const store = { client: () => ({}), stale: () => false, credential: () => credential } as unknown as CredentialStore
  const connect = vi.fn()
  const service = new MailService(repo, store, { connect } as unknown as GoogleAuth, () => {})
  const pending = () =>
    connect.mockImplementationOnce(
      (signal: AbortSignal) =>
        new Promise((_, reject) =>
          signal.addEventListener('abort', () =>
            reject(new AppError('cancelled', 'Google connection cancelled.'))
          )
        )
    )
  pending()
  let task = service.connect()
  await service.cancel()
  expect(await task).toMatchObject({ connection: 'connected', notice: null })
  connect.mockRejectedValueOnce(
    new AppError('cancelled', 'Google sign-in timed out. Try connecting again.')
  )
  expect(await service.connect()).toMatchObject({
    connection: 'connected',
    notice: 'Google sign-in timed out. Try connecting again.'
  })
  credential = null
  pending()
  task = service.connect()
  await service.cancel()
  expect(await task).toMatchObject({ connection: 'disconnected', notice: null })
  connect.mockRejectedValueOnce(new AppError('cancelled', 'Google permission was declined.'))
  expect(await service.connect()).toMatchObject({
    connection: 'disconnected',
    notice: 'Google permission was declined.'
  })
  connect.mockRejectedValueOnce(new AppError('offline', 'Google is unreachable.'))
  expect((await service.connect()).notice).toBe('Google is unreachable.')
})

it('cancelling a reconnect from an expired session keeps it expired and explained; a failure after Cancel still shows', async () => {
  const repo = repoWith()
  let stale = false
  const store = {
    client: () => ({}),
    stale: () => stale,
    credential: () => ({ account })
  } as unknown as CredentialStore
  const connect = vi.fn()
  const service = new MailService(repo, store, { connect } as unknown as GoogleAuth, () => {})
  // The poll's invalid_grant path; set directly because sync is not under test here.
  Object.assign(service, { connection: 'expired', notice: 'Reconnect Google to refresh.' })
  const pending = (error: AppError) =>
    connect.mockImplementationOnce(
      (signal: AbortSignal) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(error)))
    )
  pending(new AppError('cancelled', 'Google connection cancelled.'))
  let task = service.connect()
  await service.cancel()
  expect(await task).toMatchObject({
    connection: 'expired',
    notice: 'Reconnect Google to refresh.'
  })
  pending(new AppError('setup', 'Keychain is unavailable.'))
  task = service.connect()
  await service.cancel()
  expect(await task).toMatchObject({ connection: 'error', notice: 'Keychain is unavailable.' })
  // A grant another client issued stays expired when a retry after that failure is cancelled.
  stale = true
  pending(new AppError('cancelled', 'Google connection cancelled.'))
  task = service.connect()
  await service.cancel()
  expect(await task).toMatchObject({ connection: 'expired' })
})

it('runs a queued mailbox action after one read-back chunk, not the whole settle pass', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  provider.history.mockResolvedValueOnce({ history: [], historyId: 'later' })
  provider.thread.mockImplementation(async (id: string) => {
    await gate
    return { id, messages: [{ id: `${id}_message`, threadId: id, labels: [] }] }
  })
  provider.profile.mockResolvedValue({ emailAddress: account.email, historyId: 'later' })
  provider.labels.mockResolvedValue([])
  provider.createLabel.mockResolvedValue({ id: 'Label_1', name: 'Later' })
  const due = Array.from({ length: 40 }, (_, i) => `stale_${i}`)
  const settle = vi.fn()
  const repo = syncingRepo({ pending: () => due, settle })
  const service = new MailService(repo, connectedStore(), {} as GoogleAuth, () => {})
  const syncing = service.refresh()
  await vi.waitFor(() => expect(provider.thread).toHaveBeenCalledTimes(SETTLE_CHUNK))
  const action = service.createLabel({ accountId: account.id, name: 'Later' })
  release()
  await expect(action).resolves.toMatchObject({ id: 'Label_1' })
  // The pass committed its chunk and stopped; the other read-backs wait for the next poll.
  expect(provider.thread).toHaveBeenCalledTimes(SETTLE_CHUNK)
  expect(settle).toHaveBeenCalledOnce()
  expect(settle.mock.calls[0]?.[1]).toEqual(due.slice(0, SETTLE_CHUNK))
  expect((await syncing).status.sync).toBe('idle')
})

it('keeps the poll status for a stuck read-back but reports an outage in the pass', async () => {
  provider.history.mockResolvedValue({ history: [], historyId: 'later' })
  provider.profile.mockResolvedValue({ emailAddress: account.email, historyId: 'later' })
  provider.thread.mockImplementation(async (id: string) => {
    if (id === 'stuck') throw new GmailUnavailable('provider', 'Gmail returned HTTP 503.')
    return { id, messages: [{ id: `${id}_message`, threadId: id, labels: [] }] }
  })
  const settle = vi.fn()
  const repo = syncingRepo({ pending: () => ['stuck', 'fine'], settle })
  const service = new MailService(repo, connectedStore(), {} as GoogleAuth, () => {})
  expect((await service.refresh()).status).toMatchObject({ sync: 'idle', notice: null })
  expect(settle.mock.calls[0]?.slice(1)).toEqual([
    ['stuck', 'fine'],
    [{ id: 'fine', messages: [{ id: 'fine_message', threadId: 'fine', labels: [] }] }],
    [],
    [],
    ['stuck']
  ])
  // The connection drops after history was read: nothing answers, not even the profile.
  settle.mockClear()
  const outage = new GmailUnavailable('offline', 'Cannot reach Gmail.')
  provider.thread.mockRejectedValue(outage)
  provider.profile.mockRejectedValueOnce(outage)
  expect((await service.refresh()).status).toMatchObject({
    sync: 'offline',
    notice: 'Cannot reach Gmail.'
  })
  expect(settle).not.toHaveBeenCalled()
})

it.each([
  ['expired', 'Google access expired. Reconnect Google.', 'expired', 'error'],
  ['unauthorized', 'Reconnect Google to grant access.', 'connected', 'error'],
  ['provider', 'Gmail is temporarily limiting requests.', 'connected', 'error']
] as const)(
  'reports %s access first met in the read-back pass and replays no queued action',
  async (code, message, connection, sync) => {
      provider.history.mockResolvedValue({ history: [], historyId: 'later' })
    provider.profile.mockReset()
    provider.thread.mockReset().mockRejectedValue(new AppError(code, message))
    const replay = vi.fn(() => [
      { id: 'queued', state: 'queued', replayOnReconnect: true, createdAt: 1 }
    ])
    const repo = syncingRepo({ pending: () => ['stale'], settle: vi.fn(), unresolvedOperations: replay })
    const service = new MailService(repo, connectedStore(), {} as GoogleAuth, () => {})
    expect((await service.refresh()).status).toMatchObject({ connection, sync, notice: message })
    expect(replay).not.toHaveBeenCalled()
    expect(provider.profile).not.toHaveBeenCalled()
  }
)

it('preserves account metadata renamed while its pinned reconnect waits', async () => {
  let account = { id: 'account_a', email: 'account_a@example.test', name: 'A', provider: 'gmail' as const, label: 'Personal' }
  let release!: (value: typeof account) => void
  const grant = new Promise<typeof account>(resolve => { release = resolve })
  const repo = {
    account: (id?: string) => !id || id === account.id ? account : null,
    setAccount: (value: typeof account) => { account = value },
    sends: () => [], schedules: () => [], recoverOperations: () => {}, recoverDrafts: () => {},
    state: () => ({ cursor: null, pageToken: null, windowSize: 20, lastSync: null }),
    inbox: () => [], inboxWindow: () => ({ rows: [], rest: false }), inboxCounts: () => ({ total: 0, unread: 0 }), backfill: () => [], revision: () => 0, skippedThreads: () => 0, compactionProgress: () => null, opened: () => {}
  } as unknown as MailRepository
  const old = { ...account }
  const service = new MailService(repo, {} as CredentialStore, {} as GoogleAuth, () => {}, () => {}, {
    accountId: account.id, configured: () => true, credential: () => ({ account, scope: MODIFY_SCOPE }),
    canModify: () => true, stale: () => true, connect: () => grant, disconnect: async () => {}, clear: () => {},
    provider: () => { throw new AppError('offline', 'Isolated reconnect test ends before network access.') }
  })
  vi.spyOn(service, 'refresh').mockImplementation(async () => service.snapshot())
  const connecting = service.connect()
  account = { ...account, label: 'Renamed' }
  release(old)
  await connecting
  expect(account.label).toBe('Renamed')
  expect(service.status().account?.id).toBe('account_a')
  await service.stop()
})

it('signing an account in again clears a removal a full disk stopped, so no start removes it', async () => {
  const saveSetting = vi.fn()
  const repo = repoWith({ setAccount: vi.fn(), saveSetting })
  let credential: { account: typeof account; scope: string } | null = null
  const store = { client: () => ({}), stale: () => false, credential: () => credential } as unknown as CredentialStore
  const auth = { connect: vi.fn(async () => ((credential = { account, scope: MODIFY_SCOPE }), account)) } as unknown as GoogleAuth
  const service = new MailService(repo, store, auth, () => {})
  await service.connect()
  expect(saveSetting).toHaveBeenCalledWith(`removing-account:${account.id}`, false)
})

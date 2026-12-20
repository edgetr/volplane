// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import type { Account } from '../src/shared/accounts'
import type { MailRepository } from '../src/data/repository'
import type { CredentialStore } from '../src/main/auth/credential-store'
import type { GoogleAuth } from '../src/main/auth/oauth'
import { Accounts } from '../src/main/accounts'
import { AccountPhotos } from '../src/main/account-photos'

const state = vi.hoisted(() => ({
  records: new Map<string, unknown>(), broken: new Set<string>(), mkdirError: false,
  loadGate: null as ((directory: string) => Promise<void>) | null,
  gate: null as ((signal: AbortSignal) => Promise<void>) | null,
  google: [] as { id: string; email: string; name: string }[],
  refreshes: [] as string[], stops: [] as string[], authCalls: [] as string[], removed: [] as string[],
  revoked: [] as string[], rmError: false, sending: false, hints: [] as (string | null)[], shown: [] as string[]
}))
vi.mock('node:fs/promises', () => ({
  mkdir: vi.fn(async () => { if (state.mkdirError) throw new Error('isolated directory failure') }),
  rm: vi.fn(async (path: string) => { if (state.rmError) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' }); state.removed.push(path) })
}))
vi.mock('../src/main/auth/credential-store', () => ({
  CredentialStore: class {
    constructor(private directory: string) {}
    async load() { await state.loadGate?.(this.directory); if (state.broken.has(this.directory)) throw new Error('isolated protected record failure') }
    client() { return { client_id: 'isolated.apps.googleusercontent.com', client_secret: 'isolated-public-client' } }
    credential() { return state.records.get(`${this.directory}/google`) || null }
    stale() { return false }
    async setCredential(value: unknown) { state.records.set(`${this.directory}/google`, value) }
  }
}))
// A Google sign-in that answers with the next queued mailbox, after the test's gate.
vi.mock('../src/main/auth/oauth', () => ({ GoogleAuth: class {
  constructor(private store: { setCredential(value: unknown): Promise<void> }) {}
  async connect(signal: AbortSignal, expected: string | null = null) {
    state.authCalls.push('google')
    state.hints.push(expected)
    await state.gate?.(signal)
    const account = state.google.shift()
    if (!account) throw new Error('No browser authorization in registry checks')
    if (signal.aborted) throw Object.assign(new Error('Cancelled'), { code: 'cancelled' })
    await this.store.setCredential({ account, scope: 'https://www.googleapis.com/auth/gmail.modify' })
    return account
  }
  clear() {}
  async token() { return 'access-token' }
  async revoke() { state.revoked.push('grant') }
} }))
vi.mock('../src/main/mail/gmail', () => ({ Gmail: class {} }))
vi.mock('../src/main/service', () => ({ MailService: class {
  constructor(private repo: { account(id?: string): Account | null }, _store: unknown, _auth: unknown,
    _changed: unknown, _draftChanged: unknown, private connection: {
      accountId: string; configured(): boolean; credential(): unknown; disconnect(): Promise<void>; clear(): void
    }) {}
  status() { return { account: this.repo.account(this.connection.accountId),
    connection: this.connection.credential() ? 'connected' : this.connection.configured() ? 'disconnected' : 'setup',
    sync: 'idle', notice: null, configured: this.connection.configured(), canModify: !!this.connection.credential(),
    lastSync: null, hasMore: false, cachedCount: 1, revision: 0 } }
  snapshot() { return { status: this.status(), rows: [{ id: `cached-${this.connection.accountId}` }] } }
  async refresh() { state.refreshes.push(this.connection.accountId) }
  async stop() { state.stops.push(this.connection.accountId) }
  async disconnect() { await this.connection.disconnect(); this.connection.clear(); return this.status() }
  sending() { return state.sending }
  // What the window is shown while the account signs in again outside this session.
  reconnecting(on: boolean) { state.shown.push(`${this.connection.accountId}:${on ? 'connecting' : 'as before'}`) }
  suspendTimers() {}
  resumeTimers() {}
} }))

const DIRECTORY = '/isolated-volplane'
function repo(accounts: Account[] = [], others: { id: string; location: string | null }[] = []) {
  const values = new Map<string, unknown>(), registry = new Map(accounts.map((account) => [account.id, account]))
  let selected: string | undefined
  const removed: string[] = []
  // What only this computer holds for the account (removal counts it).
  const local = { schedules: [] as unknown[], sends: [] as unknown[], drafts: [] as unknown[] }
  return {
    values, registry, removed, local,
    otherProviderAccounts: () => others.filter((value) => !removed.includes(value.id)),
    removeAccount: (id: string) => {
      removed.push(id); registry.delete(id)
      if (selected === id) selected = undefined
      for (const key of [...values.keys()]) if (key.endsWith(`:${id}`)) values.delete(key)
    },
    schedules: () => local.schedules, sends: () => local.sends, drafts: () => local.drafts,
    setting<T>(key: string, parse: (value: unknown) => T, fallback: T) { return values.has(key) ? parse(values.get(key)) : fallback },
    saveSetting: (key: string, value: unknown) => values.set(key, value),
    accounts: () => [...registry.values()],
    account: (id?: string) => registry.get(id || selected || registry.keys().next().value || '') || null,
    setAccount: (account: Account) => registry.set(account.id, account),
    connectAccount: (account: Account, location: string, personalClient: boolean) => {
      values.set(`personal-client:${account.id}`, personalClient)
      registry.set(account.id, account); values.set(`account-credentials:${account.id}`, location)
    },
    selectAccount: (id: string) => { selected = id },
    inboxCounts: () => ({ total: 1, unread: 1 }), revision: () => 0
  }
}
function root(repos = repo(), photos?: AccountPhotos, legacyError?: string) {
  const cleared = vi.fn(async () => {})
  const legacyStore = { credential: () => null, client: () => ({ client_id: 'isolated-client' }), setCredential: cleared } as unknown as CredentialStore
  const accounts = new Accounts(repos as unknown as MailRepository, DIRECTORY, legacyStore,
    { clear() {} } as unknown as GoogleAuth, async () => {}, vi.fn(), vi.fn(), legacyError, photos)
  return { accounts, repo: repos, cleared }
}
const LOCATION = (suffix: string) => `00000000-0000-0000-0000-${suffix.padStart(12, '0')}`
function seedGoogle(repos: ReturnType<typeof repo>, account: Account, suffix: string) {
  const location = LOCATION(suffix)
  repos.values.set(`account-credentials:${account.id}`, location)
  // Joined as the account owner joins it, so it matches on every platform.
  const directory = join(DIRECTORY, 'accounts', location)
  state.records.set(`${directory}/google`, { account, scope: 'https://www.googleapis.com/auth/gmail.modify' })
  return directory
}
beforeEach(() => {
  state.records.clear(); state.broken.clear(); state.mkdirError = false; state.gate = null; state.loadGate = null; state.google = []
  state.refreshes.length = 0; state.stops.length = 0; state.authCalls.length = 0; state.removed.length = 0
  state.revoked.length = 0; state.rmError = false; state.sending = false; state.hints.length = 0; state.shown.length = 0
})
const personal = { id: 'google_personal', email: 'personal@example.test', name: 'Personal' }
const work = { id: 'google_work', email: 'work@example.test', name: 'Work' }

it('loads independent account credentials together and keeps registry order when one cannot unlock', async () => {
  const parts = root(repo([personal, work]))
  const personalDirectory = seedGoogle(parts.repo, personal, '1')
  const workDirectory = seedGoogle(parts.repo, work, '2')
  const releases: (() => void)[] = []
  const started: string[] = []
  state.broken.add(personalDirectory)
  state.loadGate = (directory) => {
    started.push(directory)
    return new Promise<void>((resolve) => releases.push(resolve))
  }
  const loading = parts.accounts.load()
  for (let tick = 0; tick < 10; tick++) await Promise.resolve()
  expect(started).toEqual([personalDirectory, workDirectory])
  releases.reverse().forEach((resolve) => resolve())
  await loading
  expect(parts.accounts.view().accounts.map((value) => [value.account.id, value.connection])).toEqual([
    [personal.id, 'disconnected'], [work.id, 'connected']
  ])
})

it('Reconnect for an account whose credentials no longer unlock signs in again, for that mailbox only', async () => {
  const parts = root(repo([personal, work]))
  const personalDirectory = seedGoogle(parts.repo, personal, '1')
  seedGoogle(parts.repo, work, '2')
  state.broken.add(personalDirectory)
  await parts.accounts.load()
  expect(parts.accounts.locked(personal.id)).toBe(true)
  expect(parts.accounts.locked(work.id)).toBe(false)
  // Google answers with another mailbox: refused, nothing kept, the account as it was.
  state.hints = []
  state.google = [work]
  await expect(parts.accounts.reconnect(personal.id)).rejects.toThrow('The connected mail identity changed')
  expect(state.hints).toEqual([personal.email])
  expect(parts.accounts.locked(personal.id)).toBe(true)
  expect(parts.accounts.view().accounts.map((value) => value.account.id)).toEqual([personal.id, work.id])
  // The same mailbox: its credentials are new, its place and cached mail are kept.
  state.google = [personal]
  const snapshot = await parts.accounts.reconnect(personal.id)
  expect(snapshot.status).toMatchObject({ account: { id: personal.id }, connection: 'connected' })
  expect(parts.accounts.locked(personal.id)).toBe(false)
  expect(parts.accounts.view().accounts.map((value) => [value.account.id, value.connection])).toEqual([
    [personal.id, 'connected'], [work.id, 'connected']
  ])
  expect(state.removed.some((path) => path === personalDirectory)).toBe(true)
})

it('a locked account shows as connecting while it signs in again, and as before when the attempt ends without it', async () => {
  const parts = root(repo([personal]))
  state.broken.add(seedGoogle(parts.repo, personal, '1'))
  await parts.accounts.load()
  let release!: () => void
  state.gate = (signal) => new Promise<void>((resolve) => { release = resolve; signal.addEventListener('abort', () => resolve()) })
  state.google = [personal]
  const attempt = parts.accounts.reconnect(personal.id)
  for (let tick = 0; tick < 10; tick++) await Promise.resolve()
  expect(state.shown).toEqual([`${personal.id}:connecting`])
  // Cancel sign-in: the account is locked again, and another attempt can start.
  parts.accounts.cancelConnection()
  await expect(attempt).rejects.toThrow()
  expect(state.shown).toEqual([`${personal.id}:connecting`, `${personal.id}:as before`])
  expect(parts.accounts.locked(personal.id)).toBe(true)
  // One that succeeds replaces the session, which is never told to show what it showed before.
  state.gate = null
  state.google = [personal]
  await parts.accounts.reconnect(personal.id)
  expect(state.shown).toEqual([`${personal.id}:connecting`, `${personal.id}:as before`, `${personal.id}:connecting`])
  void release
})

it('an original credential store that cannot be unlocked is cleared once its account signs in again or is removed, never by a failed attempt', async () => {
  const parts = root(repo([personal, work]), undefined, 'The original account credentials could not be unlocked.')
  seedGoogle(parts.repo, work, '2')
  await parts.accounts.load()
  expect(parts.accounts.locked(personal.id)).toBe(true)
  state.google = [work]
  await expect(parts.accounts.reconnect(personal.id)).rejects.toThrow('The connected mail identity changed')
  expect(parts.cleared).not.toHaveBeenCalled()
  state.google = [personal]
  await parts.accounts.reconnect(personal.id)
  expect(parts.cleared).toHaveBeenCalledWith(null)
  expect(parts.accounts.locked(personal.id)).toBe(false)
  // Removed without signing in again: the same record goes.
  const other = root(repo([personal]), undefined, 'The original account credentials could not be unlocked.')
  await other.accounts.load()
  await other.accounts.remove(personal.id)
  expect(other.cleared).toHaveBeenCalledWith(null)
})

it('retains separate protected records for several Gmail accounts and switches entirely from cache', async () => {
  const { accounts } = root()
  await accounts.load()
  state.google = [personal, work]
  await accounts.connect({ provider: 'gmail' })
  await accounts.connect({ provider: 'gmail' })
  const view = accounts.view(), [a, b] = view.accounts.map((entry) => entry.account)
  expect(a!.id).not.toBe(b!.id)
  expect(view.accounts).toHaveLength(2)
  expect(view.accounts.every((entry) => entry.account.provider === 'gmail')).toBe(true)
  const privateRecords = [...state.records].filter(([key, value]) => key.endsWith('/google') && value)
  expect(privateRecords).toHaveLength(2)
  expect(new Set(privateRecords.map(([key]) => key))).toHaveLength(2)
  const authCalls = state.authCalls.length, refreshes = state.refreshes.length
  expect(accounts.select(b!.id).status.account?.id).toBe(b!.id)
  expect(accounts.select(a!.id).status.account?.id).toBe(a!.id)
  expect(state.authCalls).toHaveLength(authCalls)
  expect(state.refreshes).toHaveLength(refreshes)
})

async function twoAccounts() {
  const parts = root()
  await parts.accounts.load()
  state.google = [personal, work]
  await parts.accounts.connect({ provider: 'gmail' })
  await parts.accounts.connect({ provider: 'gmail' })
  return parts
}

it('removing the account on screen deletes its credentials, cache and grant and brings the next account on screen', async () => {
  const { accounts, repo: repos } = await twoAccounts()
  const location = repos.values.get(`account-credentials:${personal.id}`) as string
  const ai = { removing: vi.fn(), removed: vi.fn(async () => {}) }
  accounts.select(personal.id)
  const snapshot = await accounts.remove(personal.id, ai)
  expect(snapshot.status.account?.id).toBe(work.id)
  expect(accounts.view().accounts.map((entry) => entry.account.id)).toEqual([work.id])
  expect(accounts.selectedId()).toBe(work.id)
  expect(accounts.has(personal.id)).toBe(false)
  expect(repos.removed).toEqual([personal.id])
  expect(state.removed).toEqual([join(DIRECTORY, 'accounts', location)])
  expect(state.stops).toEqual([personal.id])
  expect(state.revoked).toEqual(['grant'])
  expect(ai.removing).toHaveBeenCalledWith(personal.id)
  expect(ai.removed).toHaveBeenCalledWith(personal.id)
  // The other account keeps its protected record.
  expect([...state.records].filter(([key, value]) => key.endsWith('/google') && value)).toHaveLength(1)
})

it('a removal whose cache deletion fails after its credentials went is finished at the next start', async () => {
  const { accounts, repo: repos } = await twoAccounts()
  const location = repos.values.get(`account-credentials:${personal.id}`) as string
  const remove = repos.removeAccount
  // A disk too full for the deletion to commit.
  repos.removeAccount = () => { throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' }) }
  await expect(accounts.remove(personal.id)).rejects.toThrow()
  expect(repos.registry.has(personal.id)).toBe(true)
  expect(state.removed).toEqual([join(DIRECTORY, 'accounts', location)])
  repos.removeAccount = remove
  state.removed.length = 0
  const again = root(repos)
  await again.accounts.load()
  expect(repos.removed).toEqual([personal.id])
  expect(state.removed).toEqual([join(DIRECTORY, 'accounts', location)])
  expect(again.accounts.view().accounts.map((entry) => entry.account.id)).toEqual([work.id])
  // The mark went with the account, so a later start removes nothing more.
  await root(repos).accounts.load()
  expect(repos.removed).toEqual([personal.id])
})

it('an account added again after a removal that failed is never removed by a later start', async () => {
  const { accounts, repo: repos } = await twoAccounts()
  const remove = repos.removeAccount
  repos.removeAccount = () => { throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' }) }
  await expect(accounts.remove(personal.id)).rejects.toThrow()
  repos.removeAccount = remove
  state.google = [personal]
  await accounts.connect({ provider: 'gmail' })
  await root(repos).accounts.load()
  expect(repos.removed).toEqual([])
  expect(repos.registry.has(personal.id)).toBe(true)
})

it('a credential folder a lock keeps never stops a removal halfway', async () => {
  const { accounts, repo: repos } = await twoAccounts()
  // A file lock (Windows) keeps the folder; its credential was already written empty.
  state.rmError = true
  await accounts.remove(personal.id)
  expect([...state.records].filter(([key, value]) => key.endsWith('/google') && value)).toHaveLength(1)
  expect(repos.removed).toEqual([personal.id])
  expect(accounts.has(personal.id)).toBe(false)
  expect(repos.values.has(`removing-account:${personal.id}`)).toBe(false)
})

it('an account whose credentials could not be unlocked is removed only once its folder is gone', async () => {
  const broken: Account = { id: 'broken', email: 'broken@example.test', name: 'Broken', provider: 'gmail' }
  const usable: Account = { id: 'usable', email: 'usable@example.test', name: 'Usable', provider: 'gmail' }
  const repos = repo([broken, usable]), directory = seedGoogle(repos, broken, '1')
  seedGoogle(repos, usable, '2'); state.broken.add(directory)
  const { accounts } = root(repos)
  await accounts.load()
  // Its record was never written empty, so a folder a lock keeps stops the removal.
  state.rmError = true
  await expect(accounts.remove(broken.id)).rejects.toThrow()
  expect(accounts.has(broken.id)).toBe(true)
  expect(repos.removed).toEqual([])
  expect(repos.values.get(`removing-account:${broken.id}`)).toBe(false)
  state.rmError = false
  await accounts.remove(broken.id)
  expect(state.removed).toContain(directory)
  expect(repos.removed).toEqual([broken.id])
})

it('a removal whose mark cannot be written stops nothing', async () => {
  const { accounts, repo: repos } = await twoAccounts()
  const save = repos.saveSetting
  repos.saveSetting = (key: string, value: unknown) => {
    if (key.startsWith('removing-account:')) throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' })
    return save(key, value)
  }
  await expect(accounts.remove(personal.id)).rejects.toThrow()
  expect(state.stops).toEqual([])
  expect(state.revoked).toEqual([])
  expect(accounts.has(personal.id)).toBe(true)
})

it('a removal that completes leaves no mark behind', async () => {
  const { accounts, repo: repos } = await twoAccounts()
  expect(repos.values.get(`removing-account:${personal.id}`)).not.toBe(true)
  await accounts.remove(work.id)
  expect(repos.values.has(`removing-account:${work.id}`)).toBe(false)
})

it('removing an account that is not on screen leaves the one on screen where it is', async () => {
  const { accounts } = await twoAccounts()
  accounts.select(personal.id)
  const snapshot = await accounts.remove(work.id)
  expect(snapshot.status.account?.id).toBe(personal.id)
  expect(accounts.selectedId()).toBe(personal.id)
})

it('removing the last account leaves the empty snapshot, which is the sign-in screen', async () => {
  const { accounts } = root()
  await accounts.load()
  state.google = [personal]
  await accounts.connect({ provider: 'gmail' })
  const snapshot = await accounts.remove(personal.id)
  expect(snapshot.status.account).toBeNull()
  expect(snapshot.rows).toEqual([])
  expect(accounts.view().accounts).toEqual([])
  expect(accounts.selectedId()).toBeNull()
})

it('an account whose credential is gone (an earlier Disconnect) can still be removed', async () => {
  const { accounts, repo: repos } = await twoAccounts()
  state.records.set(`${join(DIRECTORY, 'accounts', repos.values.get(`account-credentials:${personal.id}`) as string)}/google`, null)
  await expect(accounts.remove(personal.id)).resolves.toBeDefined()
  expect(accounts.has(personal.id)).toBe(false)
})

it('removal waits while a send is in its Undo delay or on its way, and removes nothing', async () => {
  const { accounts, repo: repos } = await twoAccounts()
  state.sending = true
  await expect(accounts.remove(personal.id)).rejects.toMatchObject({ code: 'busy' })
  expect(repos.removed).toEqual([])
  expect(state.revoked).toEqual([])
  expect(accounts.has(personal.id)).toBe(true)
  expect(accounts.removal(personal.id).sending).toBe(true)
})

it('does not wait on Google: a revocation that fails leaves the account removed all the same', async () => {
  const { accounts } = await twoAccounts()
  const { GoogleAuth } = await import('../src/main/auth/oauth')
  const revoke = vi.spyOn(GoogleAuth.prototype, 'revoke').mockRejectedValue(new Error('offline'))
  try {
    await expect(accounts.remove(personal.id)).resolves.toBeDefined()
    expect(accounts.has(personal.id)).toBe(false)
  } finally { revoke.mockRestore() }
})

it('counts what removal would lose that only this computer holds', async () => {
  const { accounts, repo: repos } = await twoAccounts()
  const draft = (state: string, to = 'someone@example.test', text = 'Hello') => ({ state, fields: { to, cc: '', subject: '', text, attachments: [] } })
  repos.local.schedules = [
    { kind: 'send', state: 'pending' }, { kind: 'send', state: 'overdue' },
    { kind: 'send', state: 'sent' }, { kind: 'reminder', state: 'pending' }
  ]
  repos.local.sends = [{ state: 'failed' }, { state: 'accepted' }]
  repos.local.drafts = [draft('local'), draft('synced'), draft('local', '', ' ')]
  expect(accounts.removal(personal.id)).toEqual({ sending: false, scheduled: 2, outbox: 1, drafts: 1, clean: false })
})

it('clears the in-progress connection after a filesystem setup failure and permits another attempt', async () => {
  const { accounts } = root()
  state.mkdirError = true
  state.google = [personal]
  await expect(accounts.connect({ provider: 'gmail' })).rejects.toThrow()
  expect(accounts.view().connecting).toBe(false)
  state.mkdirError = false
  await expect(accounts.connect({ provider: 'gmail' })).resolves.toBeDefined()
})

it('an account added again leaves its earlier credential folder, and an attempt that fails leaves none', async () => {
  // Saved with its credential gone (expired, or an earlier Disconnect), so it is not connected.
  const repos = repo([personal])
  const earlier = seedGoogle(repos, personal, '1')
  state.records.set(`${earlier}/google`, null)
  const { accounts } = root(repos)
  await accounts.load()
  state.google = [personal]
  await accounts.connect({ provider: 'gmail' })
  const location = repos.values.get(`account-credentials:${personal.id}`) as string
  expect(location).not.toBe(LOCATION('1'))
  // The folder it used before goes with its refresh token; the one it uses now stays.
  expect(state.removed).toEqual([earlier])
  expect(state.records.get(`${join(DIRECTORY, 'accounts', location)}/google`)).toBeTruthy()
  // No sign-in answers: the folder made for the attempt is removed again.
  state.removed.length = 0
  await expect(accounts.connect({ provider: 'gmail' })).rejects.toThrow()
  expect(state.removed).toHaveLength(1)
  expect(state.removed[0]).not.toBe(join(DIRECTORY, 'accounts', location))
  expect(repos.values.get(`account-credentials:${personal.id}`)).toBe(location)
})

it('removing an account empties the single store earlier versions kept it in, so it never comes back', async () => {
  const repos = repo([personal])
  seedGoogle(repos, personal, '1')
  let legacy: unknown = { account: personal, scope: 'https://www.googleapis.com/auth/gmail.modify' }
  let refuses = true
  const legacyStore = {
    credential: () => legacy,
    client: () => ({ client_id: 'isolated-client' }),
    setCredential: async (value: unknown) => {
      if (refuses) throw new Error('isolated protected storage failure')
      legacy = value
    }
  } as unknown as CredentialStore
  const accounts = new Accounts(repos as unknown as MailRepository, DIRECTORY, legacyStore,
    { clear() {} } as unknown as GoogleAuth, async () => {}, vi.fn(), vi.fn())
  await accounts.load()
  // A store that can't be emptied keeps the account, to be removed again.
  await expect(accounts.remove(personal.id)).rejects.toThrow()
  expect(repos.removed).toEqual([])
  expect(accounts.has(personal.id)).toBe(true)
  refuses = false
  await accounts.remove(personal.id)
  expect(legacy).toBeNull()
  expect(repos.removed).toEqual([personal.id])
})

it('continues loading other mailbox sessions when one protected account record is unreadable', async () => {
  const broken: Account = { id: 'broken', email: 'broken@example.test', name: 'Broken', provider: 'gmail' }
  const usable: Account = { id: 'usable', email: 'usable@example.test', name: 'Usable', provider: 'gmail' }
  const repos = repo([broken, usable]), directory = seedGoogle(repos, broken, '1')
  seedGoogle(repos, usable, '2'); state.broken.add(directory)
  const { accounts } = root(repos)
  await expect(accounts.load()).resolves.toBeUndefined()
  expect(accounts.view().accounts.find((entry) => entry.account.id === usable.id)?.connection).toBe('connected')
  expect(accounts.select(usable.id).status.account?.id).toBe(usable.id)
})

it('rejects normalized duplicate labels when renaming', async () => {
  const a: Account = { id: 'a', email: 'a@example.test', name: 'A', provider: 'gmail', label: 'Personal Mail' }
  const b: Account = { id: 'b', email: 'b@example.test', name: 'B', provider: 'gmail' }
  const repos = repo([a, b]); seedGoogle(repos, a, '1'); seedGoogle(repos, b, '2')
  const { accounts } = root(repos); await accounts.load()
  expect(() => accounts.rename(b.id, ' personal   mail ')).toThrow(expect.objectContaining({ code: 'invalid' }))
  expect(accounts.rename(b.id, 'Work').label).toBe('Work')
})

it('drains a cancelled account connection before shutdown completes, leaving no connected record published', async () => {
  const { accounts } = root()
  let entered!: () => void, finish!: () => void
  const started = new Promise<void>((resolve) => { entered = resolve })
  const delayed = new Promise<void>((resolve) => { finish = resolve })
  state.gate = async () => { entered(); await delayed }
  state.google = [personal]
  const connecting = accounts.connect({ provider: 'gmail' })
  const outcome = expect(connecting).rejects.toBeDefined()
  await started
  let stopped = false
  const stopping = accounts.stop().then(() => { stopped = true })
  await Promise.resolve(); expect(stopped).toBe(false)
  finish(); await outcome; await stopping
  expect(accounts.view().accounts).toHaveLength(0)
  expect([...state.records.values()].filter(Boolean)).toHaveLength(0)
  state.google = [work]
  await expect(accounts.connect({ provider: 'gmail' })).rejects.toMatchObject({ code: 'busy' })
})

it('removes Outlook, iCloud and Proton accounts at startup: their credentials, then their cache', async () => {
  const gmail: Account = { id: 'google_kept', email: 'kept@example.test', name: 'Kept', provider: 'gmail' }
  const repos = repo([gmail], [
    { id: 'outlook_old', location: LOCATION('7') },
    { id: 'icloud_old', location: null },
    { id: 'proton_old', location: '../../outside' }
  ])
  seedGoogle(repos, gmail, '1')
  const { accounts } = root(repos)
  await accounts.load()
  expect(repos.removed).toEqual(['outlook_old', 'icloud_old', 'proton_old'])
  // Only a credential folder of Volplane's own shape, inside its accounts folder, is deleted.
  expect(state.removed).toEqual([join(DIRECTORY, 'accounts', LOCATION('7'))])
  expect(accounts.view().accounts.map((entry) => entry.account.id)).toEqual([gmail.id])
  expect(accounts.view().accounts[0]!.connection).toBe('connected')
  // A second start finds nothing left to remove.
  await root(repos).accounts.load()
  expect(repos.removed).toHaveLength(3)
})

it.each(['different-id', 'different-email'])('does not bind a cached account to another Google grant: %s', async (fault) => {
  const a: Account = { id: 'google_a', email: 'a@example.test', name: 'A', provider: 'gmail' }
  const repos = repo([a]), location = '00000000-0000-0000-0000-000000000001'
  repos.values.set(`account-credentials:${a.id}`, location)
  state.records.set(`${join(DIRECTORY, 'accounts', location)}/google`, {
    account: { ...a, ...(fault === 'different-id' ? { id: 'google_b' } : { email: 'b@example.test' }) },
    scope: 'https://www.googleapis.com/auth/gmail.modify'
  })
  const { accounts } = root(repos); await accounts.load()
  const entry = accounts.view().accounts[0]!
  expect(entry.connection).not.toBe('connected')
  expect(entry.canModify).toBe(false)
})

it('shows each account\'s photo, reads Google\'s when the account connects and drops it with the account', async () => {
  const JPEG = 'data:image/jpeg;base64,/9j/AAAA'
  const repos = repo()
  const request = vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('openidconnect') ? Response.json({ picture: 'https://lh3.googleusercontent.com/a/x=s96-c' }) : new Response(new Uint8Array([1])))
  const photos = new AccountPhotos(repos as unknown as MailRepository, () => JPEG, request as unknown as typeof fetch)
  const { accounts } = root(repos, photos)
  await accounts.load()
  state.google = [personal, work]
  await accounts.connect({ provider: 'gmail' })
  await vi.waitFor(() => expect(accounts.view().accounts[0]!.photo).toBe(JPEG))
  expect(accounts.view().accounts[0]!.photoChosen).toBeUndefined()
  // The chosen photo wins and is marked; Use Google photo goes back.
  expect(accounts.setPhoto(personal.id, Buffer.from([1])).accounts[0]!.photoChosen).toBe(true)
  expect(accounts.setPhoto(personal.id, null).accounts[0]!.photoChosen).toBeUndefined()
  await accounts.connect({ provider: 'gmail' })
  await vi.waitFor(() => expect(accounts.view().accounts[1]!.photo).toBe(JPEG))
  await accounts.remove(personal.id)
  expect(photos.photo(personal.id)).toBeNull()
  expect(repos.values.has(`account-photo:${personal.id}`)).toBe(false)
  expect(accounts.view().accounts[0]!.photo).toBe(JPEG)
})

it('changes only the named mailbox after identity checks and never silently falls back to the built-in client', async () => {
  const { accounts, repo: repos } = await twoAccounts()
  const client = { client_id: 'isolated.apps.googleusercontent.com', client_secret: 'isolated' }
  const input = { provider: 'gmail' as const, clientHandle: 'test', replaceAccountId: personal.id }
  const location = () => repos.values.get(`account-credentials:${personal.id}`)
  const before = location()
  state.google = [work, personal, personal, personal]
  await expect(accounts.connect(input, client)).rejects.toMatchObject({ code: 'unauthorized' })
  const calls = state.authCalls.length
  state.sending = true
  await expect(accounts.connect(input, client)).rejects.toMatchObject({ code: 'busy' })
  expect(state.authCalls).toHaveLength(calls)
  expect(location()).toBe(before)
  state.sending = false
  state.gate = async () => { state.sending = true }
  await expect(accounts.connect(input, client)).rejects.toMatchObject({ code: 'busy' })
  expect(state.authCalls).toHaveLength(calls + 1)
  expect(location()).toBe(before)
  state.gate = null
  state.sending = false
  await accounts.connect(input, client)
  const after = location()
  expect(after).not.toBe(before)
  const reopened = root(repos).accounts
  state.broken.add(join(DIRECTORY, 'accounts', after as string))
  await reopened.load()
  const view = reopened.view().accounts
  expect(view.find(item => item.account.id === personal.id)).toMatchObject({ personalClient: true, configured: false })
  expect(view.find(item => item.account.id === work.id)?.personalClient).toBeUndefined()
  await expect(reopened.reconnect(personal.id)).rejects.toMatchObject({ code: 'setup' })
  await expect(reopened.connect({ provider: 'gmail' })).rejects.toMatchObject({ code: 'invalid' })
  expect(location()).toBe(after)
})

it('empties the previous vault after switching and retries locked folder cleanup without touching the new grant', async () => {
  const { accounts, repo: repos } = await twoAccounts()
  const earlier = join(DIRECTORY, 'accounts', repos.values.get(`account-credentials:${personal.id}`) as string)
  state.rmError = true
  state.google = [personal]
  await accounts.connect({ provider: 'gmail', replaceAccountId: personal.id, clientHandle: 'test' },
    { client_id: 'isolated.apps.googleusercontent.com', client_secret: 'isolated' })
  expect(state.records.get(`${earlier}/google`)).toBeNull()
  expect(state.revoked).toEqual([])
  state.rmError = false
  const reopened = root(repos).accounts
  await reopened.load()
  expect(state.removed).toEqual([earlier])
  expect(reopened.view().accounts.every(item => item.connection === 'connected')).toBe(true)
})

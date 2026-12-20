// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { get } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MailRepository } from '../src/data/repository'
import type { Client, Credential, CredentialStore } from '../src/main/auth/credential-store'
import { MODIFY_SCOPE } from '../src/shared/contracts'

// Plain JSON stands in for the Keychain encryption.
vi.mock('electron', () => ({ app: {},
  dialog: {},
  safeStorage: {
    isEncryptionAvailable: () => true,
    decryptString: (buffer: Buffer) => buffer.toString(),
    encryptString: (text: string) => Buffer.from(text)
  }
}))

const development: Client = { client_id: 'development.apps.googleusercontent.com', client_secret: 'isolated' }
const production: Client = { client_id: 'production.apps.googleusercontent.com', client_secret: 'isolated' }
const account = { id: 'google_1', email: 'owner@example.test', name: 'Owner' }
const grant: Credential = { account, refreshToken: 'isolated', scope: MODIFY_SCOPE }
const directories: string[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.doUnmock('../src/main/auth/google-client')
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

// A build with `builtIn` embedded, or without a client (a development build started without
// VOLPLANE_GOOGLE_CLIENT), opening a vault an earlier build wrote.
async function open(builtIn: Client | null, vault: { client: Client | null; credential: Credential | null }) {
  vi.resetModules()
  vi.doMock('../src/main/auth/google-client', () => ({
    RELEASE: !!builtIn,
    BUILT_IN_CLIENT: builtIn
  }))
  const { CredentialStore } = await import('../src/main/auth/credential-store')
  const directory = await mkdtemp(join(tmpdir(), 'volplane-credential-'))
  directories.push(directory)
  await writeFile(join(directory, 'google.encrypted'), JSON.stringify(vault))
  const store = new CredentialStore(directory)
  await store.load()
  return store
}

// The vault's client is the client its grant was issued to; a build refreshes only with its own.
it.each([
  ['a release build, a grant the imported development client made', production, { client: development, credential: grant }, true],
  ['a release build, a grant its own client made', production, { client: production, credential: grant }, false],
  ['a release build, a grant with no recorded client', production, { client: null, credential: grant }, true],
  ['a build with no client, any grant', null, { client: development, credential: grant }, true],
  ['a release build, no grant', production, { client: development, credential: null }, false]
])('%s: stale=%s', async (_, builtIn, vault, stale) => {
  expect((await open(builtIn, vault)).stale()).toBe(stale)
})

it('a stale grant starts as an expired session and refreshes nothing until Reconnect', async () => {
  const store = await open(production, { client: development, credential: grant })
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const { GoogleAuth } = await import('../src/main/auth/oauth')
  const { MailService } = await import('../src/main/service')
  const auth = new GoogleAuth(store, async () => {})
  await expect(auth.token(new AbortController().signal)).rejects.toMatchObject({ code: 'expired' })
  expect(fetch).not.toHaveBeenCalled()
  const repo = {
    sends: () => [],
    schedules: () => [],
    account: () => account,
    state: () => ({ lastSync: 1 }),
    inbox: () => [], inboxCounts: () => ({ total: 0, unread: 0 }), backfill: () => [],
    revision: () => 0,
    skippedThreads: () => 0, compactionProgress: () => null, opened: () => {}
  } as unknown as MailRepository
  const service = new MailService(repo, store as CredentialStore, auth, () => {})
  expect(service.status()).toMatchObject({ connection: 'expired', configured: true, canModify: false })
})

it('a new connection records the client it was issued to', async () => {
  const store = await open(production, { client: development, credential: grant })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === 'https://oauth2.googleapis.com/token')
        return Response.json({
          access_token: 'isolated-access',
          expires_in: 3600,
          refresh_token: 'isolated-token',
          scope: MODIFY_SCOPE,
          token_type: 'Bearer'
        })
      if (url === 'https://openidconnect.googleapis.com/v1/userinfo')
        return Response.json({ sub: '1', email: account.email, email_verified: true, name: account.name })
      if (url === 'https://gmail.googleapis.com/gmail/v1/users/me/profile')
        return Response.json({ emailAddress: account.email })
      throw new Error('Unexpected isolated request')
    })
  )
  const { GoogleAuth } = await import('../src/main/auth/oauth')
  const auth = new GoogleAuth(store, async (url) => {
    const consent = new URL(url)
    expect(consent.searchParams.get('client_id')).toBe(production.client_id)
    const callback = new URL(consent.searchParams.get('redirect_uri')!)
    callback.searchParams.set('state', consent.searchParams.get('state')!)
    callback.searchParams.set('code', 'isolated-code')
    await new Promise<void>((resolve, reject) => {
      get(callback, (response) => {
        response.resume()
        response.on('end', resolve)
      }).on('error', reject)
    })
  })
  await auth.connect(new AbortController().signal, account.email)
  expect(store.issuer()).toEqual(production)
  expect(store.stale()).toBe(false)
  // The shape builds before 0.2.7 read, with the grant's client where they kept the imported one.
  const directory = directories.at(-1)!
  const written = JSON.parse(await readFile(join(directory, 'google.encrypted'), 'utf8'))
  expect(written).toEqual({ client: production, credential: { ...grant, refreshToken: 'isolated-token' } })
})

it('uses the saved personal issuer after restart, even without a built-in client, and keeps it on sign-out', async () => {
  await open(null, { client: development, credential: grant })
  const { CredentialStore } = await import('../src/main/auth/credential-store')
  const store = new CredentialStore(directories.at(-1)!, 'saved')
  await store.load()
  expect(store.client()).toEqual(development)
  expect(store.stale()).toBe(false)
  await store.setCredential(null)
  const reopened = new CredentialStore(directories.at(-1)!, 'saved')
  await reopened.load()
  expect(reopened.credential()).toBeNull()
  expect(reopened.client()).toEqual(development)
})

it('imports only installed client fields, strips file-supplied endpoints and redacts malformed downloads', async () => {
  const { readGoogleClient } = await import('../src/main/auth/import-google-client')
  const directory = await mkdtemp(join(tmpdir(), 'volplane-import-'))
  directories.push(directory)
  const path = join(directory, 'download.json')
  const installed = { ...development, project_id: 'test-project', token_uri: 'https://example.invalid/steal' }
  await writeFile(path, JSON.stringify({ installed }))
  await expect(readGoogleClient(path)).resolves.toEqual({ project: 'test-project', client: development })
  for (const bad of [{ web: installed }, { type: 'service_account' }, { installed, web: installed },
    { installed: { ...installed, project_id: 'bad&other=param' } }, { installed: { client_id: development.client_id } }]) {
    await writeFile(path, JSON.stringify(bad))
    await expect(readGoogleClient(path)).rejects.toMatchObject({ code: 'invalid', message: expect.not.stringMatching(/isolated|download.json/) })
  }
  await writeFile(path, JSON.stringify({ installed, other: 'x'.repeat(65536) }))
  await expect(readGoogleClient(path)).rejects.toMatchObject({ code: 'invalid' })
})

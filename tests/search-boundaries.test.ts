// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { MailService } from '../src/main/service'
import type { MailRepository } from '../src/data/repository'
import type { CredentialStore } from '../src/main/auth/credential-store'
import type { GoogleAuth } from '../src/main/auth/oauth'
import type { Thread } from '../src/shared/contracts'
import { safeDownloadName, previewBytes } from '../src/main/mail/attachments'
const provider = vi.hoisted(() => ({ search: vi.fn(), thread: vi.fn() }))
vi.mock('electron', () => ({ app: {}, dialog: {}, safeStorage: {} }))
vi.mock('../src/main/mail/gmail', () => ({
  Gmail: class {
    search = provider.search
    thread = provider.thread
  }
}))
const account = { id: 'boundary', email: 'boundary@example.invalid', name: '' }
function setup() {
  // Mirrors the repository's revision: a commit counter plus the commit that last changed
  // each conversation.
  let revision = 0
  const changed = new Map<string, number>()
  const commit = (...ids: string[]) => {
    revision++
    ids.forEach((id) => changed.set(id, revision))
  }
  const cached = Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, threadId: `t${i}` }))
  const repo = {
    sends: () => [],
    schedules: () => [],
    account: () => account,
    revision: () => revision,
    changedSince: (_account: string, ids: string[], since: number) =>
      ids.some((id) => (changed.get(id) ?? 0) > since),
    hasThread: () => true,
    downloadedAttachments: () => new Set<string>(),
    cacheSearch: vi.fn((_account: string, threads: Thread[]) =>
      commit(...threads.map((thread) => thread.id))
    ),
    // Whole conversations (opening): written unless a commit changed them since the read began.
    cacheBodies: vi.fn((_account: string, threads: Thread[], since: number) => {
      const fresh = threads.filter((thread) => (changed.get(thread.id) ?? 0) <= since)
      if (fresh.length) commit(...fresh.map((thread) => thread.id))
      return fresh.map((thread) => thread.id)
    }),
    // Nothing on a Gmail search page is cached yet, so every conversation on it is read.
    messagesById: () => [],
    cachedMessages: () => 0,
    row: () => null,
    search: vi.fn((_account: string, _query: unknown, offset: number, count = 20) => ({
      messages: cached.slice(offset, offset + count),
      hasMore: cached.length > offset + count
    }))
  }
  const service = new MailService(
    repo as unknown as MailRepository,
    { credential: () => ({ account }), client: () => ({}), stale: () => false } as unknown as CredentialStore,
    {} as GoogleAuth,
    () => {}
  )
  return { service, repo, commit, cached }
}
const thread = (id: string): Thread => ({
  id,
  messages: [
    {
      id: `${id}_message`,
      threadId: id,
      from: '',
      to: '',
      subject: '',
      date: 1,
      labels: [],
      text: '',
      html: '',
      attachments: []
    }
  ]
})
it('a late obsolete search cannot commit or replace the current account/query session', async () => {
  const { service, repo } = setup()
  let oldResolve!: (value: unknown) => void
  provider.search
    .mockReturnValueOnce(
      new Promise((resolve) => {
        oldResolve = resolve
      })
    )
    .mockResolvedValueOnce({ messages: [], nextPageToken: 'provider-page' })
  const old = service.search({
    accountId: account.id,
    requestId: 'older',
    query: 'older',
    source: 'gmail'
  })
  const current = await service.search({
    accountId: account.id,
    requestId: 'current',
    query: 'current',
    source: 'gmail'
  })
  oldResolve({ messages: [] })
  await expect(old).rejects.toMatchObject({ code: 'cancelled' })
  expect(repo.cacheSearch).toHaveBeenCalledTimes(1)
  expect(() =>
    service.search({
      accountId: account.id,
      requestId: 'current',
      query: 'wrong',
      source: 'gmail',
      pageToken: current.nextPageToken!
    })
  ).toThrow('expired')
  expect(() =>
    service.search({
      accountId: 'other_account',
      requestId: 'current',
      query: 'current',
      source: 'gmail',
      pageToken: current.nextPageToken!
    })
  ).toThrow('active')
})
it('a Gmail search page fails only when a conversation on it changed while loading', async () => {
  const { service, repo, commit } = setup()
  provider.thread.mockImplementation(async (id: string) => thread(id))
  const page = { messages: [{ id: 'hit_message', threadId: 'hit' }] }
  let resolve!: (value: unknown) => void
  const pending = () =>
    new Promise((r) => {
      resolve = r
    })
  provider.search.mockReturnValueOnce(pending())
  const unrelated = service.search({
    accountId: account.id,
    requestId: 'unrelated',
    query: 'mail',
    source: 'gmail'
  })
  // A read-back commit to another conversation lands while the page loads.
  commit('elsewhere')
  resolve(page)
  await expect(unrelated).resolves.toMatchObject({ messageIds: ['hit_message'] })
  expect(repo.cacheSearch).toHaveBeenCalledOnce()
  provider.search.mockReturnValueOnce(pending())
  const conflicting = service.search({
    accountId: account.id,
    requestId: 'conflicting',
    query: 'mail',
    source: 'gmail'
  })
  commit('hit')
  resolve(page)
  await expect(conflicting).rejects.toMatchObject({ code: 'busy' })
  expect(repo.cacheSearch).toHaveBeenCalledOnce()
})
it('a cache search pages through a changed cache without an error or a skipped message', async () => {
  const { service, repo, commit, cached } = setup()
  const first = await service.search({
    accountId: account.id,
    requestId: 'local',
    query: 'mail',
    source: 'cache'
  })
  const second = await service.search({
    accountId: account.id,
    requestId: 'local',
    query: 'mail',
    source: 'cache',
    pageToken: first.nextPageToken!
  })
  expect(repo.search).toHaveBeenLastCalledWith(account.id, expect.anything(), 20)
  expect(second.messageIds).toEqual(cached.map((m) => m.id))
  // A newer page read after a message left the cache would skip one; the session re-reads.
  const again = await service.search({
    accountId: account.id,
    requestId: 'again',
    query: 'mail',
    source: 'cache'
  })
  cached.splice(5, 1)
  commit('t5')
  const next = await service.search({
    accountId: account.id,
    requestId: 'again',
    query: 'mail',
    source: 'cache',
    pageToken: again.nextPageToken!
  })
  expect(repo.search).toHaveBeenLastCalledWith(account.id, expect.anything(), 0, 40)
  expect(next.messageIds).toEqual(cached.map((m) => m.id))
  expect(next.nextPageToken).toBeNull()
})
it('Ask AI reads the matches of the current search session only, by its account and request ID', async () => {
  const { service, cached } = setup()
  await service.search({ accountId: account.id, requestId: 'shown', query: 'mail', source: 'cache' })
  expect(service.searchMatches(account.id, 'shown')).toEqual(cached.slice(0, 20).map((m) => m.id))
  expect(service.searchMatches('other_account', 'shown')).toBeNull()
  await service.search({ accountId: account.id, requestId: 'newer', query: 'mail', source: 'cache' })
  expect(service.searchMatches(account.id, 'shown')).toBeNull()
  service.cancelSearch({ accountId: account.id, requestId: 'newer' })
  expect(service.searchMatches(account.id, 'newer')).toBeNull()
})
it('refreshThread reads again only when its own conversation changed meanwhile', async () => {
  const { service, repo, commit } = setup()
  let reads = 0
  provider.thread.mockImplementation(async (id: string) => {
    if (reads++ === 0) commit('elsewhere')
    return thread(id)
  })
  await expect(service.refreshThread({ accountId: account.id, id: 'open' })).resolves.toMatchObject(
    { id: 'open' }
  )
  expect(reads).toBe(1)
  expect(repo.cacheBodies.mock.results.filter((result) => result.value.length)).toHaveLength(1)
  // Every read races a change to this conversation: read again, then give up after three.
  reads = 0
  provider.thread.mockImplementation(async (id: string) => {
    reads++
    commit('open')
    return thread(id)
  })
  await expect(service.refreshThread({ accountId: account.id, id: 'open' })).rejects.toMatchObject({
    code: 'busy'
  })
  expect(reads).toBe(3)
  expect(repo.cacheBodies.mock.results.filter((result) => result.value.length)).toHaveLength(1)
})
it('filenames cannot traverse paths and HTML/SVG bytes are never executable previews', () => {
  expect(safeDownloadName('../../unsafe\u202e.exe')).not.toMatch(/[\\/\u202e]/)
  expect(safeDownloadName('..')).toBe('attachment')
  // SVG previews only as an image (shown through <img>, where it runs no script and loads nothing).
  expect(previewBytes(Buffer.from('<svg onload="alert(1)">'), 'image/svg+xml')).toMatchObject({
    kind: 'image',
    mimeType: 'image/svg+xml'
  })
  expect(previewBytes(Buffer.from('<html><svg onload="alert(1)"></svg>'), 'text/html').kind).toBe(
    'unavailable'
  )
  expect(previewBytes(Buffer.from('<script>alert(1)</script>'), 'text/html').kind).toBe(
    'unavailable'
  )
  expect(previewBytes(Buffer.from('<b>text</b>'), 'text/plain')).toEqual({
    kind: 'text',
    content: '<b>text</b>'
  })
})

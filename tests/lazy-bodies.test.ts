// @vitest-environment node
// Messages downloaded as list details only (no body yet): how each consumer copes.
import { expect, it, vi } from 'vitest'
import { MailService } from '../src/main/service'
import type { MailRepository } from '../src/data/repository'
import type { CredentialStore } from '../src/main/auth/credential-store'
import type { GoogleAuth } from '../src/main/auth/oauth'
import { MODIFY_SCOPE, hasFiles, type Message, type Thread } from '../src/shared/contracts'
import { PREVIEW_ONLY, body, mailText } from '../src/main/ai/context'
import { sentMessages } from '../src/main/ai/style'
import { candidates } from '../src/main/ai/drafting'
import { messageImages } from '../src/main/mail/remote-images'
import { printDocument } from '../src/main/desktop'
import { splitMatches } from '../src/main/mail/workflow'
import { defaultWorkflow } from '../src/shared/workflow'

vi.mock('electron', () => ({ app: {}, dialog: {}, safeStorage: {}, BrowserWindow: class {}, session: {}, Notification: class {} }))
const provider = vi.hoisted(() => ({ thread: vi.fn(), search: vi.fn(), profile: vi.fn() }))
vi.mock('../src/main/mail/gmail', () => ({
  Gmail: class {
    thread = provider.thread
    search = provider.search
    profile = provider.profile
  }
}))

const account = { id: 'lazy', email: 'owner@example.invalid', name: 'Owner' }
const partial = (id: string, labels = ['INBOX'], files = false): Message => ({
  id: `${id}-m`,
  threadId: id,
  from: 'Ada <ada@example.invalid>',
  to: account.email,
  subject: `Subject ${id}`,
  date: 1_790_000_000_000,
  labels,
  text: '',
  html: '',
  preview: `Snippet of ${id}`,
  attachments: [],
  partial: { attachments: files },
  rfcMessageId: `<${id}@example.invalid>`
})
const whole = (id: string): Message => ({ ...partial(id), text: `The whole text of ${id}`, partial: undefined })

function service(connected: boolean, threads: Map<string, Thread>) {
  const repo = {
    sends: () => [],
    schedules: () => [],
    account: () => account,
    state: () => ({ lastSync: 1, cursor: '1' }),
    inboxCounts: () => ({ total: 0, unread: 0 }),
    backfill: () => [],
    revision: () => 0,
    skippedThreads: () => 0, compactionProgress: () => null, opened: () => {},
    changedSince: () => false,
    hasThread: (_account: string, id: string) => threads.has(id),
    thread: (_account: string, id: string) => threads.get(id) ?? null,
    messagesById: (_account: string, ids: string[]) =>
      [...threads.values()].flatMap((thread) => thread.messages).filter((message) => ids.includes(message.id)),
    cacheSearch: vi.fn(),
    cacheBodies: vi.fn((_account: string, fresh: Thread[]) => {
      for (const thread of fresh) threads.set(thread.id, thread)
      return fresh.map((thread) => thread.id)
    }),
    downloadedAttachments: () => new Set<string>(),
    cachedMessages: () => 0,
    row: () => null
  }
  const mail = new MailService(
    repo as unknown as MailRepository,
    {
      client: () => ({}),
      stale: () => false,
      credential: () => (connected ? { account, scope: MODIFY_SCOPE } : null)
    } as unknown as CredentialStore,
    { token: async () => 'token' } as unknown as GoogleAuth,
    () => {}
  )
  return { mail, repo }
}

it('a reply or forward reads the message whole first, and offline refuses rather than quoting a snippet', async () => {
  const threads = new Map([['t', { id: 't', messages: [partial('t')] }]])
  const online = service(true, threads)
  provider.thread.mockResolvedValueOnce({ id: 't', messages: [whole('t')] })
  // The draft owner itself is out of scope here: it gets the conversation as it is then.
  const created: Message[] = []
  ;(online.mail as unknown as { draftOwner: unknown }).draftOwner = {
    create: () => {
      created.push(threads.get('t')!.messages[0]!)
      return { accountId: account.id, id: 'draft' }
    }
  }
  ;(online.mail as unknown as { workflowOwner: unknown }).workflowOwner = { applySignature: (draft: unknown) => draft }
  ;(online.mail as unknown as { repo: { draft: () => unknown } }).repo.draft = () => ({ accountId: account.id, id: 'draft' })
  await online.mail.createDraft({ accountId: account.id, mode: 'forward', threadId: 't' })
  expect(provider.thread).toHaveBeenCalledWith('t')
  expect(created[0]!.text).toBe('The whole text of t')
  threads.set('t', { id: 't', messages: [partial('t')] })
  const offline = service(false, threads)
  await expect(offline.mail.createDraft({ accountId: account.id, mode: 'reply', threadId: 't' })).rejects.toMatchObject({
    code: 'offline'
  })
})

it('Volplane AI reads a conversation whole when only its list details are here, and offline says it has only the preview', async () => {
  const threads = new Map([['t', { id: 't', messages: [partial('t')] }]])
  const online = service(true, threads)
  provider.thread.mockReset()
  provider.thread.mockResolvedValueOnce({ id: 't', messages: [whole('t')] })
  const read = await online.mail.aiThread(account.id, 't', new AbortController().signal)
  expect(read.messages[0]!.text).toBe('The whole text of t')
  expect(online.repo.cacheBodies).toHaveBeenCalledOnce()
  // A whole copy is read from the cache, without Gmail.
  await online.mail.aiThread(account.id, 't', new AbortController().signal)
  expect(provider.thread).toHaveBeenCalledOnce()
  const preview = partial('p')
  expect(mailText(preview).text).toBe(`Snippet of p\n${PREVIEW_ONLY}`)
  expect(body(preview, 1000)).toContain(PREVIEW_ONLY)
  expect(body(whole('w'), 1000)).toBe('The whole text of w')
  // Learning how the user writes never takes a snippet for the user's own words.
  expect(sentMessages([partial('s', ['SENT']), { ...whole('s2'), labels: ['SENT'] }]).map((m) => m.id)).toEqual(['s2-m'])
})

it('a Gmail search reads only the conversations it lacks, and those as list details', async () => {
  const threads = new Map([['cached', { id: 'cached', messages: [whole('cached')] }]])
  const { mail, repo } = service(true, threads)
  provider.search.mockResolvedValueOnce({
    messages: [
      { id: 'cached-m', threadId: 'cached' },
      { id: 'new-m', threadId: 'new' }
    ]
  })
  provider.thread.mockReset()
  provider.thread.mockImplementation(async (id: string) => ({ id, messages: [partial(id)] }))
  const result = await mail.search({ accountId: account.id, requestId: 'r', query: 'hello', source: 'gmail' })
  expect(provider.thread.mock.calls).toEqual([['new', 'metadata']])
  expect(repo.cacheSearch).toHaveBeenCalledWith(account.id, [{ id: 'new', messages: [partial('new')] }], 0)
  expect(result.messageIds).toEqual(['cached-m', 'new-m'])
})

it('a message only listed prints its snippet and says so; its probable files count in lists and Splits', () => {
  const page = printDocument('Subject', [partial('print')])
  expect(page).toContain('Snippet of print')
  expect(page).toContain('Only the preview of this message is downloaded.')
  expect(hasFiles(partial('a', ['INBOX'], true))).toBe(true)
  expect(hasFiles(partial('b'))).toBe(false)
  const split = { ...defaultWorkflow().splits.find((value) => value.kind === 'other')!, id: 'files', kind: 'custom' as const, name: 'Files', attachment: true, labels: [], from: '', subject: '', active: true }
  expect(splitMatches(split, { id: 'a', messages: [partial('a', ['INBOX'], true)] })).toBe(true)
  expect(splitMatches(split, { id: 'b', messages: [partial('b')] })).toBe(false)
})

it('background drafting waits for a message’s body, and a message only listed names no remote image', () => {
  const now = 1_790_000_100_000
  const repo = {
    setting: (key: string, parse: (value: unknown) => unknown, fallback: unknown) =>
      key.startsWith('ai-autodraft:') ? parse({ enabled: true, enabledAt: now - 3600000, allow: [], block: [] }) : fallback,
    recentThreads: () => [
      { id: 'listed', messages: [partial('listed', ['INBOX', 'UNREAD'])] },
      { id: 'read', messages: [{ ...whole('read'), labels: ['INBOX', 'UNREAD'] }] }
    ]
  } as unknown as MailRepository
  const { fresh, skipped } = candidates(repo, account.id, new Set([account.email]), () => false, now)
  expect(fresh.map((value) => value.thread.id)).toEqual(['read'])
  // Not decided either way, so it is looked at again once its body is here.
  expect(skipped).toEqual([])
  expect(messageImages([partial('img').html])).toEqual(messageImages(['']))
})

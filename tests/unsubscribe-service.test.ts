// @vitest-environment node
import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import type { MailRepository } from '../src/data/repository'
import type { CredentialStore } from '../src/main/auth/credential-store'
import type { GoogleAuth } from '../src/main/auth/oauth'
import { MailService } from '../src/main/service'
import { registerIpc, type TrustedWindow } from '../src/main/ipc'
import { Refused } from '../src/main/mail/remote-images'
import { mailtoFields } from '../src/shared/drafts'
import type { Message, Thread } from '../src/shared/contracts'

const native = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, input: unknown) => Promise<{ ok: boolean; value?: unknown; error?: { code: string; message: string } }>>(),
  openExternal: vi.fn(async () => {})
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (id: string, callback: (event: unknown, input: unknown) => Promise<{ ok: boolean }>) => native.handlers.set(id, callback),
    removeHandler: (id: string) => native.handlers.delete(id)
  },
  shell: { openExternal: native.openExternal },
  Menu: {},
  clipboard: {},
  app: {},
  dialog: {},
  safeStorage: {}
}))
// The one-click POST itself is tested against a local server (unsubscribe.test.ts); here it answers
// as the test says.
const post = vi.hoisted(() => ({ answer: async (): Promise<void> => {} , urls: [] as string[] }))
vi.mock('../src/main/mail/unsubscribe', async (original) => ({
  ...(await original<typeof import('../src/main/mail/unsubscribe')>()),
  oneClick: async (url: string) => {
    post.urls.push(url)
    return post.answer()
  }
}))
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  native.openExternal.mockClear()
  post.urls.length = 0
})

const account = { id: 'list_account', email: 'owner@example.test', name: 'Owner' }
const message = (id: string, unsubscribe?: Message['unsubscribe']): Message => ({
  id,
  threadId: 'list_thread',
  from: 'Brand News <News@Brand.example>',
  to: account.email,
  subject: 'Weekly',
  date: 1,
  labels: ['INBOX'],
  text: '',
  html: '',
  attachments: [],
  ...(unsubscribe ? { unsubscribe } : {})
})
function mount() {
  const thread: Thread = {
    id: 'list_thread',
    messages: [
      message('one_click', { list: '<mailto:leave@brand.example?subject=unsubscribe>, <https://brand.example/u/1>', post: 'List-Unsubscribe=One-Click' }),
      message('by_mail', { list: '<https://brand.example/u/2>, <mailto:leave@brand.example?subject=Unsubscribe%20me&body=Please>' }),
      message('by_browser', { list: '<https://brand.example/u/3>' }),
      message('none')
    ]
  }
  const remembered: [string, string][] = []
  const repo = {
    sends: () => [],
    schedules: () => [],
    account: () => account,
    state: () => ({ lastSync: 1, cursor: '1' }),
    inboxCounts: () => ({ total: 0, unread: 0 }),
    revision: () => 0,
    skippedThreads: () => 0, compactionProgress: () => null, opened: () => {},
    backfill: () => [],
    thread: (_account: string, id: string) => (id === thread.id ? thread : null),
    markUnsubscribed: (accountId: string, address: string) => void remembered.push([accountId, address.toLowerCase()]),
    unsubscribed: (_accountId: string, addresses: string[]) => addresses.filter((value) => remembered.some(([, address]) => address === value))
  } as unknown as MailRepository
  const service = new MailService(repo, { client: () => ({}), stale: () => false, credential: () => null } as unknown as CredentialStore, {} as GoogleAuth, () => {})
  const compose = vi.fn()
  const mainFrame = { url: 'file:///app/index.html' }
  const contents = Object.assign(new EventEmitter(), { id: 1, mainFrame, send: vi.fn(), isDestroyed: () => false })
  const window = { webContents: contents, isDestroyed: () => false } as unknown as BrowserWindow
  const windows = new Map<number, TrustedWindow>([[1, { window, rendererUrl: mainFrame.url }]])
  cleanups.push(
    registerIpc(window, mainFrame.url, service, windows, { popout: async () => {}, popin: async () => {}, discarded: () => {}, compose })
  )
  const invoke = (method: string, input: unknown) => native.handlers.get(`volplane:${method}`)!({ sender: contents, senderFrame: mainFrame }, input)
  const unsubscribe = (messageId: string) => invoke('unsubscribe', { accountId: account.id, threadId: 'list_thread', messageId })
  return { invoke, unsubscribe, compose, window, remembered }
}

it('unsubscribes in one click from main, and remembers the sender once it confirmed', async () => {
  const { unsubscribe, invoke, remembered, compose } = mount()
  expect(await unsubscribe('one_click')).toEqual({ ok: true, value: { result: 'unsubscribed' } })
  expect(post.urls).toEqual(['https://brand.example/u/1'])
  expect(compose).not.toHaveBeenCalled()
  expect(native.openExternal).not.toHaveBeenCalled()
  expect(remembered).toEqual([[account.id, 'news@brand.example']])
  expect(await invoke('unsubscribed', { accountId: account.id, addresses: ['news@brand.example', 'other@brand.example'] })).toEqual({
    ok: true,
    value: { addresses: ['news@brand.example'] }
  })
})

it('reports a sender that refused or didn’t answer, and remembers nothing', async () => {
  const { unsubscribe, remembered } = mount()
  post.answer = async () => {
    throw new Refused(true)
  }
  expect(await unsubscribe('one_click')).toEqual({ ok: true, value: { result: 'failed', message: 'The sender didn’t answer. Try again later.' } })
  post.answer = async () => {
    throw new Refused(false)
  }
  expect(await unsubscribe('one_click')).toEqual({ ok: true, value: { result: 'failed', message: 'The sender refused the request.' } })
  expect(remembered).toEqual([])
  post.answer = async () => {}
})

it('fills a new message from a mailto: link for the user to send, else opens the link in the browser', async () => {
  const { unsubscribe, compose, window, remembered } = mount()
  expect(await unsubscribe('by_mail')).toEqual({ ok: true, value: { result: 'mailto' } })
  expect(compose).toHaveBeenCalledWith('mailto:leave@brand.example?subject=Unsubscribe%20me&body=Please', window)
  // What the composer is filled with: main's RFC 6068 reading of the link.
  expect(mailtoFields(compose.mock.calls[0]![0])).toEqual({ to: 'leave@brand.example', cc: '', bcc: '', subject: 'Unsubscribe me', text: 'Please' })
  expect(post.urls).toEqual([])
  expect(await unsubscribe('by_browser')).toEqual({ ok: true, value: { result: 'browser' } })
  expect(native.openExternal).toHaveBeenCalledWith('https://brand.example/u/3')
  // Neither is remembered: only the sender knows whether it worked.
  expect(remembered).toEqual([])
  expect(await unsubscribe('none')).toMatchObject({ ok: false, error: { code: 'invalid', message: 'This message has no unsubscribe link.' } })
  expect(await unsubscribe('missing')).toMatchObject({ ok: false, error: { code: 'invalid' } })
})

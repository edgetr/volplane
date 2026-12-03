import { aiBridgeStub } from './ai-bridge-stub'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, configure, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/renderer/App'
import type { Bridge, Message, Row, Snapshot } from '../src/shared/contracts'

// Done in the navigation: G O opens it, it shows no count, and its action is Move to Inbox, on E,
// in the row's actions and in the open conversation's header.

configure({ asyncUtilTimeout: 5000 })
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
Range.prototype.getClientRects = () => [] as unknown as DOMRectList
Range.prototype.getBoundingClientRect = () => new DOMRect()
document.elementFromPoint = () => null

const row = (id: string, labels: string[]): Row => ({
  id,
  from: `${id} sender <${id}@example.test>`,
  subject: `${id} subject`,
  snippet: '',
  date: 0,
  unread: false,
  count: 1,
  attachment: false,
  labels
})
const message = (threadId: string, labels: string[]): Message => ({
  id: `${threadId}-message`,
  threadId,
  from: `${threadId} sender <${threadId}@example.test>`,
  to: 'owner@example.test',
  subject: `${threadId} subject`,
  date: 1,
  labels,
  text: 'body',
  html: '',
  attachments: []
})

function mount() {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  Element.prototype.scrollIntoView = () => {}
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
  })
  const inbox = ['r0', 'r1'].map((id) => row(id, ['INBOX']))
  const done = ['d0', 'd1', 'd2'].map((id) => row(id, ['CATEGORY_UPDATES']))
  const status: Snapshot['status'] = {
    connection: 'connected',
    configured: true,
    account: { id: 'done-account', email: 'owner@example.test', name: 'Owner' },
    sync: 'idle',
    notice: null,
    lastSync: 1,
    hasMore: false,
    cachedCount: inbox.length,
    canModify: true
  }
  const bridge = {
    ...aiBridgeStub,
    snapshot: vi.fn(async () => ({ status, rows: inbox })),
    onStatus: () => () => {},
    onDraft: () => () => {},
    onOpenDraft: () => () => {},
    onReaderShortcut: () => () => {},
    onMenuCommand: () => () => {},
    publishCommands: vi.fn(async () => null),
    labels: vi.fn(async () => []),
    operations: vi.fn(async () => []),
    mailbox: vi.fn(async ({ view }: { view: string }) => ({
      status,
      rows: view === 'DONE' ? done : [],
      total: view === 'DONE' ? done.length : 0,
      more: false
    })),
    rearmOlder: vi.fn(async () => null),
    loadOlder: vi.fn(async () => ({ added: 0, more: false })),
    sends: vi.fn(async () => []),
    schedules: vi.fn(async () => []),
    drafts: vi.fn(async () => []),
    contactContext: vi.fn(async () => {
      throw new Error('isolated contact boundary')
    }),
    thread: vi.fn(async ({ id }: { id: string }) => ({ id, messages: [message(id, ['CATEGORY_UPDATES'])] })),
    refreshThread: vi.fn(async ({ id }: { id: string }) => ({ id, messages: [message(id, ['CATEGORY_UPDATES'])] })),
    bindReader: () => new Promise(() => {}),
    releaseReader: async () => null,
    measureMessage: async () => ({ height: 200 }),
    cancelSearch: async () => null,
    workflow: vi.fn(async () => {
      throw new Error('isolated workflow boundary')
    }),
    // Never answers, so the conversation stays out of Done as the action predicts.
    prepareAction: vi.fn(() => new Promise(() => {}))
  }
  window.volplane = bridge as unknown as Bridge
  render(<App />)
  return { bridge, user: userEvent.setup() }
}
const focusedRow = () => document.activeElement?.getAttribute('data-thread') ?? null
const listed = () =>
  [...document.querySelectorAll<HTMLElement>('[data-thread]')].map((item) => item.getAttribute('data-thread'))

it('G O opens Done with no count, and E there moves the conversation back to the Inbox', async () => {
  const { user, bridge } = mount()
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('go')
  await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: 'Done' })).toBeTruthy())
  expect(bridge.mailbox).toHaveBeenLastCalledWith({ accountId: 'done-account', view: 'DONE' })
  expect(bridge.rearmOlder).toHaveBeenCalledWith({ accountId: 'done-account', view: 'DONE' })
  await waitFor(() => expect(focusedRow()).toBe('d0'))
  // The view's entry and its tab carry no count.
  const entry = within(screen.getByRole('complementary', { name: 'Navigation' })).getByRole('button', { name: 'Done' })
  expect(entry.getAttribute('aria-current')).toBe('page')
  expect(entry.querySelector('.count')).toBeNull()
  expect(document.querySelector('.tab.active .tab-count')).toBeNull()
  await user.keyboard('e')
  await waitFor(() => expect(listed()).toEqual(['d1', 'd2']))
  expect(bridge.prepareAction).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ accountId: 'done-account', threadIds: ['d0'], action: 'inbox' })
  )
})

it('the open conversation in Done offers Move to Inbox where Done was', async () => {
  const { user, bridge } = mount()
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  const header = async () => {
    await user.keyboard('{Enter}')
    await waitFor(() => expect(document.querySelector('.thread-view .done-button')).toBeTruthy())
    return document.querySelector<HTMLButtonElement>('.thread-view .done-button')!
  }
  expect((await header()).textContent).toMatch(/^Done/)
  await user.keyboard('{Escape}')
  await waitFor(() => expect(document.querySelector('.thread-view')).toBeNull())
  await user.keyboard('go')
  await waitFor(() => expect(focusedRow()).toBe('d0'))
  const button = await header()
  expect(button.textContent).toMatch(/^Move to Inbox/)
  expect(button.getAttribute('aria-keyshortcuts')).toBe('E')
  await user.click(button)
  await waitFor(() =>
    expect(bridge.prepareAction).toHaveBeenCalledWith(expect.objectContaining({ threadIds: ['d0'], action: 'inbox' }))
  )
}, 20000)

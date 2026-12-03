import { aiBridgeStub } from './ai-bridge-stub'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/renderer/App'
import type { AccountsView } from '../src/shared/accounts'
import type { Bridge, MailOperation, Row, Snapshot } from '../src/shared/contracts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const row = (id: string, name: string, date: number): Row => ({
  id,
  from: `${name} <${id}@example.test>`,
  subject: `${id} subject`,
  snippet: '',
  date,
  unread: false,
  count: 1,
  attachment: false,
  labels: ['INBOX']
})
// The Inbox: four conversations waiting on a reply (Ada twice) among a newsletter and a receipt.
const inbox = [
  row('ada1', 'Ada', 60),
  row('news', 'News', 55),
  row('bob', 'Bob', 50),
  row('ada2', 'Ada', 40),
  row('receipt', 'Shop', 35),
  row('cy', 'Cy', 30),
  row('dee', 'Dee', 20)
]
const waitingIds = ['ada1', 'bob', 'ada2', 'cy', 'dee']

// Conversations still in the Inbox; Done takes one out, its Undo puts it back.
const operation = (id: string, threadId: string, fields: Partial<MailOperation> = {}) =>
  ({
    id,
    accountId: 'work',
    action: 'archive',
    labelId: null,
    createdAt: 10,
    state: 'reconciled',
    inboxThreadIds: [threadId],
    undoneBy: null,
    undoOf: null,
    items: [{
      threadId,
      messageId: `${threadId}-message`,
      before: ['INBOX'],
      delta: { add: [], remove: ['INBOX'] },
      state: 'reconciled',
      confirmedHistory: '7',
      error: null,
      undoable: true
    }],
    ...fields
  }) as MailOperation
function mount({ waiting = waitingIds, accounts = 1 }: { waiting?: string[]; accounts?: number } = {}) {
  const inInbox = new Set(inbox.map((value) => value.id))
  const journal = new Map<string, MailOperation>()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  Element.prototype.scrollIntoView = () => {}
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
  })
  const identity = (id: string) => ({ id, email: `${id}@example.test`, name: 'Owner', label: id, provider: 'gmail' as const })
  const status: Snapshot['status'] = {
    connection: 'connected',
    configured: true,
    account: identity('work'),
    sync: 'idle',
    notice: null,
    lastSync: 1,
    hasMore: false,
    cachedCount: inbox.length,
    canModify: true
  }
  const listed = (window: { waiting?: boolean }) =>
    inbox.filter((value) => inInbox.has(value.id) && (!window.waiting || waiting.includes(value.id)))
  const bridge = {
    ...aiBridgeStub,
    accounts: vi.fn(
      async (): Promise<AccountsView> => ({
        accounts: Array.from({ length: accounts }, (_, index) => ({
          account: identity(index ? `other${index}` : 'work'),
          configured: true,
          connection: 'connected',
          sync: 'idle',
          notice: null,
          unread: 0,
          canModify: true
        })),
        selectedAccountId: 'work',
        connecting: false,
        configured: true
      })
    ),
    onAccounts: () => () => {},
    snapshot: vi.fn(async (window: { waiting?: boolean }) => ({ status, rows: listed(window), total: inbox.length, rest: false })),
    allInboxes: vi.fn(async (window: { waiting?: boolean }) => ({
      rows: listed(window).map((value) => ({ ...value, accountId: 'work' })),
      total: inbox.length,
      rest: false
    })),
    waiting: vi.fn(async () => ({
      rows: inbox.filter((value) => waiting.includes(value.id)).map((value) => ({ ...value, accountId: 'work' })),
      total: waiting.length
    })),
    onStatus: () => () => {},
    onDraft: () => () => {},
    onOpenDraft: () => () => {},
    onReaderShortcut: () => () => {},
    onMenuCommand: () => () => {},
    publishCommands: vi.fn(async () => null),
    labels: vi.fn(async () => []),
    operations: vi.fn(async () => [...journal.values()]),
    thread: vi.fn(async ({ id }: { id: string }) => ({
      id,
      messages: [{
        id: `${id}-message`,
        threadId: id,
        from: `${id} <${id}@example.test>`,
        to: 'work@example.test',
        subject: `${id} subject`,
        date: 1,
        labels: ['INBOX'],
        text: 'body',
        html: '',
        attachments: []
      }]
    })),
    refreshThread: vi.fn(async ({ id }: { id: string }) => ({
      id,
      messages: [{
        id: `${id}-message`,
        threadId: id,
        from: `${id} <${id}@example.test>`,
        to: 'work@example.test',
        subject: `${id} subject`,
        date: 1,
        labels: ['INBOX'],
        text: 'body',
        html: '',
        attachments: []
      }]
    })),
    prepareAction: vi.fn(async ({ threadIds }: { threadIds: string[] }) => {
      const value = operation(`op-${journal.size + 1}`, threadIds[0]!, { state: 'queued' })
      journal.set(value.id, value)
      return value
    }),
    executeAction: vi.fn(async ({ id }: { id: string }) => {
      const value = { ...journal.get(id)!, state: 'reconciled' as const }
      journal.set(id, value)
      inInbox.delete(value.inboxThreadIds[0]!)
      return value
    }),
    undoAction: vi.fn(async ({ id }: { id: string }) => {
      const original = journal.get(id)!
      const threadId = original.inboxThreadIds[0]!
      const undo = operation(`undo-${id}`, threadId, {
        action: 'inbox',
        undoOf: id,
        createdAt: 20,
        items: [{ ...original.items[0]!, before: [], delta: { add: ['INBOX'], remove: [] } }]
      })
      journal.set(id, { ...original, undoneBy: undo.id })
      journal.set(undo.id, undo)
      inInbox.add(threadId)
      return { group: null, operations: [undo], conversations: 1, applied: 1, failed: 0, unsubmitted: 0, queued: 0, missing: 0, error: null }
    }),
    mailbox: vi.fn(async () => ({ status, rows: [] })),
    sends: vi.fn(async () => []),
    workflow: vi.fn(async () => {
      throw new Error('isolated workflow boundary')
    })
  }
  window.volplane = bridge as unknown as Bridge
  render(<App />)
  return { bridge, user: userEvent.setup() }
}
const listed = () => [...document.querySelectorAll('[data-thread]')].map((element) => element.getAttribute('data-thread'))

it('names who waits on a reply over the Inbox, and opens exactly those conversations', async () => {
  const { bridge, user } = mount()
  const line = await screen.findByRole('button', { name: /Waiting on you/ })
  // The newest two people, then how many more (Ada once, however many conversations).
  expect(line.getAttribute('aria-label')).toBe('Waiting on you: Ada, Bob +2')
  expect(bridge.waiting).toHaveBeenCalledWith({})
  await user.click(line)
  await waitFor(() => expect(listed()).toEqual(waitingIds))
  expect(bridge.snapshot).toHaveBeenLastCalledWith(expect.objectContaining({ waiting: true }))
  // A view of its own: the filter shows, the line doesn't, the cursor and keys work on its rows.
  expect(screen.getByRole('button', { name: 'Clear Waiting on you filter' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: /^Waiting on you/ })).toBeNull()
  await waitFor(() => expect(document.activeElement?.getAttribute('data-thread')).toBe('ada1'))
  await user.keyboard('j')
  expect(document.activeElement?.getAttribute('data-thread')).toBe('bob')
  // Escape goes back to the Inbox.
  await user.keyboard('{Escape}')
  await waitFor(() => expect(listed()).toEqual(inbox.map((value) => value.id)))
  expect(screen.queryByRole('button', { name: 'Clear Waiting on you filter' })).toBeNull()
  expect(bridge.snapshot).toHaveBeenLastCalledWith(expect.not.objectContaining({ waiting: true }))
})

it('opens and closes with G W, and the navigation\'s Inbox ends it', async () => {
  const { user } = mount()
  await screen.findByRole('button', { name: /Waiting on you/ })
  ;(await screen.findByRole('button', { name: /ada1 subject/ })).focus()
  await user.keyboard('gw')
  await waitFor(() => expect(listed()).toEqual(waitingIds))
  await user.keyboard('gw')
  await waitFor(() => expect(listed()).toHaveLength(inbox.length))
  await user.keyboard('gw')
  await waitFor(() => expect(listed()).toEqual(waitingIds))
  await user.click(screen.getAllByRole('button', { name: /^Inbox/ }).find((element) => element.classList.contains('nav-item'))!)
  await waitFor(() => expect(listed()).toHaveLength(inbox.length))
  expect(screen.queryByRole('button', { name: 'Clear Waiting on you filter' })).toBeNull()
})

it('shows no line when nobody waits', async () => {
  const { bridge } = mount({ waiting: [] })
  await screen.findByRole('button', { name: /ada1 subject/ })
  await waitFor(() => expect(bridge.waiting).toHaveBeenCalled())
  expect(screen.queryByRole('button', { name: /Waiting on you/ })).toBeNull()
})

it('reads every account’s waiting conversations in All inboxes', async () => {
  const { bridge, user } = mount({ accounts: 2 })
  ;(await screen.findByRole('button', { name: /ada1 subject/ })).focus()
  await user.keyboard('ga')
  await waitFor(() => expect(bridge.waiting).toHaveBeenLastCalledWith({ all: true }))
  await user.click(await screen.findByRole('button', { name: /Waiting on you/ }))
  await waitFor(() => expect(bridge.allInboxes).toHaveBeenLastCalledWith(expect.objectContaining({ waiting: true })))
  await waitFor(() => expect(listed()).toEqual(waitingIds))
})

it('Done in Waiting on you takes the conversation out, and Z brings it back to the list', async () => {
  const { bridge, user } = mount()
  await user.click(await screen.findByRole('button', { name: /Waiting on you/ }))
  await waitFor(() => expect(listed()).toEqual(waitingIds))
  await waitFor(() => expect(document.activeElement?.getAttribute('data-thread')).toBe('ada1'))
  await user.keyboard('e')
  await waitFor(() => expect(listed()).toEqual(waitingIds.slice(1)))
  await waitFor(() => expect(bridge.executeAction).toHaveBeenCalled())
  await screen.findByText(/^Marked done/)
  await user.keyboard('z')
  await waitFor(() => expect(bridge.undoAction).toHaveBeenCalled())
  await waitFor(() => expect(listed()).toEqual(waitingIds))
  // Still Waiting on you, and it stays so once main's answer is read.
  expect(screen.getByRole('button', { name: 'Clear Waiting on you filter' })).toBeTruthy()
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(listed()).toEqual(waitingIds)
})

it('a conversation opened from Waiting on you goes back to Waiting on you', async () => {
  const { user } = mount()
  await user.click(await screen.findByRole('button', { name: /Waiting on you/ }))
  await waitFor(() => expect(listed()).toEqual(waitingIds))
  await waitFor(() => expect(document.activeElement?.getAttribute('data-thread')).toBe('ada1'))
  await user.keyboard('{Enter}')
  await waitFor(() => expect(document.querySelector('.thread-view')).toBeTruthy())
  await user.click(screen.getByRole('button', { name: /^Back/ }))
  await waitFor(() => expect(listed()).toEqual(waitingIds))
  expect(screen.getByRole('button', { name: 'Clear Waiting on you filter' })).toBeTruthy()
  // The cursor is where it was.
  expect(document.querySelector('.mail-row.selected')?.getAttribute('data-thread')).toBe('ada1')
})

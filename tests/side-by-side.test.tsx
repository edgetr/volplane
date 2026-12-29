import { aiBridgeStub } from './ai-bridge-stub'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/renderer/App'
import { setWindows } from '../src/shared/platform'
import { DEFAULT_SETTINGS } from '../src/shared/settings'
import type { AccountsView } from '../src/shared/accounts'
import type { Bridge, MailOperation, Message, Row, Snapshot } from '../src/shared/contracts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  setWindows(false)
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 })
})
Range.prototype.getClientRects = () => [] as unknown as DOMRectList
Range.prototype.getBoundingClientRect = () => new DOMRect()

const row = (id: string, date: number, unread: boolean): Row => ({
  id,
  from: `${id} sender <${id}@example.test>`,
  subject: `${id} subject`,
  snippet: '',
  date,
  unread,
  count: 1,
  attachment: false,
  labels: unread ? ['INBOX', 'UNREAD'] : ['INBOX']
})
// Two accounts whose Inboxes interleave by date in All inboxes: w1, p1, w2, p2, w3.
let inboxes: Record<string, Row[]> = {}
const owner = (id: string) => (id.startsWith('w') ? 'work' : 'personal')
const message = (threadId: string): Message => ({
  id: `${threadId}-message`,
  threadId,
  from: `${threadId} sender <${threadId}@example.test>`,
  to: 'owner@example.test',
  subject: `${threadId} subject`,
  date: 1,
  labels: inboxes[owner(threadId)]!.find((value) => value.id === threadId)!.labels,
  text: 'body',
  html: '',
  attachments: []
})
const operation = (id: string, accountId: string, threadIds: string[], action = 'archive') =>
  ({
    id,
    accountId,
    action,
    labelId: null,
    createdAt: 1,
    state: 'reconciled',
    inboxThreadIds: threadIds,
    undoneBy: null,
    undoOf: null,
    items: threadIds.map((threadId) => ({
      threadId,
      messageId: `${threadId}-message`,
      before: ['INBOX'],
      delta: { add: [], remove: action === 'read' ? ['UNREAD'] : ['INBOX'] },
      state: 'reconciled',
      confirmedHistory: '7',
      error: null,
      undoable: true
    }))
  }) as MailOperation

function mount({
  sideBySide = true,
  width = sideBySide ? 1320 : 1000,
  sidebar = false,
  switchDelay = 0,
  outcome = (value: MailOperation) => value,
  journal = false,
  undoes = false
}: {
  sideBySide?: boolean
  width?: number
  sidebar?: boolean
  switchDelay?: number
  // What Gmail made of an action: confirmed as prepared, or queued, or failed.
  outcome?: (value: MailOperation) => MailOperation
  // Main's journal answers `operations` with every action made, newest first.
  journal?: boolean
  // Main's Undo answers with its compensation, bound to the action in the journal.
  undoes?: boolean
} = {}) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
  inboxes = {
    work: [row('w1', 50, true), row('w2', 30, true), row('w3', 10, false)],
    personal: [row('p1', 40, true), row('p2', 20, false)]
  }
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
    value: (media: string) => ({
      matches: sideBySide && media.includes('min-width: 1100px'),
      addEventListener: () => {},
      removeEventListener: () => {}
    })
  })
  let selected = 'work'
  const identity = (id: string) => ({
    id,
    email: `${id}@example.test`,
    name: 'Owner',
    label: id === 'work' ? 'Work' : 'Personal',
    provider: 'gmail' as const
  })
  const snapshot = (): Snapshot => ({
    status: {
      connection: 'connected',
      configured: true,
      account: identity(selected),
      sync: 'idle',
      notice: null,
      lastSync: 1,
      hasMore: false,
      cachedCount: inboxes[selected]!.length,
      canModify: true
    },
    rows: inboxes[selected]!
  })
  const view = (): AccountsView => ({
    accounts: ['work', 'personal'].map((id) => ({
      account: identity(id),
      configured: true,
      connection: 'connected',
      sync: 'idle',
      notice: null,
      unread: inboxes[id]!.filter((value) => value.unread).length,
      canModify: true,
      revision: revisions[id]
    })),
    selectedAccountId: selected,
    connecting: false,
    configured: true
  })
  const merged = () =>
    Object.entries(inboxes)
      .flatMap(([accountId, rows]) => rows.map((value) => ({ ...value, accountId })))
      .sort((a, b) => b.date - a.date)
  // Main reads a conversation in the account on screen only.
  const here = (id: string) => {
    if (owner(id) !== selected) throw new Error(`${id} is not in ${selected}`)
    return { id, messages: [message(id)] }
  }
  let made = 0
  const ops = new Map<string, MailOperation>()
  const accountsListeners = new Set<(value: AccountsView) => void>()
  const revisions: Record<string, number> = { work: 1, personal: 1 }
  const bridge = {
    ...aiBridgeStub,
    settings: async () => ({ ...DEFAULT_SETTINGS, welcome: 'done' as const, aiCard: 'dismissed' as const, sidebar }),
    accounts: vi.fn(async () => view()),
    onAccounts: (callback: (value: AccountsView) => void) => {
      accountsListeners.add(callback)
      return () => accountsListeners.delete(callback)
    },
    selectAccount: vi.fn(async ({ accountId }: { accountId: string }) => {
      if (switchDelay) await wait(switchDelay)
      selected = accountId
      return snapshot()
    }),
    holdInput: vi.fn(async () => null),
    snapshot: vi.fn(async () => snapshot()),
    allInboxes: vi.fn(async () => ({ rows: merged(), total: 5, rest: false })),
    onStatus: () => () => {},
    onDraft: () => () => {},
    onOpenDraft: () => () => {},
    onReaderShortcut: () => () => {},
    onMenuCommand: () => () => {},
    publishCommands: vi.fn(async () => null),
    labels: vi.fn(async () => []),
    operations: vi.fn(async ({ accountId }: { accountId: string }) =>
      journal ? [...ops.values()].filter((value) => value.accountId === accountId).reverse() : []
    ),
    mailbox: vi.fn(async () => snapshot()),
    drafts: vi.fn(async () => []),
    thread: vi.fn(async ({ id }: { id: string }) => here(id)),
    refreshThread: vi.fn(async ({ accountId, id }: { accountId: string; id: string }) => {
      expect(accountId).toBe(selected)
      return here(id)
    }),
    prepareAction: vi.fn(
      async (input: { accountId: string; threadIds: string[]; action: string }) => {
        expect(input.accountId).toBe(selected)
        // Main's cache takes the change, so a later read shows it.
        if (input.action === 'read')
          for (const value of inboxes[input.accountId]!)
            if (input.threadIds.includes(value.id)) {
              value.unread = false
              value.labels = value.labels.filter((label) => label !== 'UNREAD')
            }
        const value: MailOperation = {
          ...operation(`op-${++made}`, input.accountId, input.threadIds, input.action),
          createdAt: made,
          // Main journals a read the window made by itself as such.
          ...((input as { silent?: boolean }).silent && input.action === 'read' ? { silent: true } : {})
        }
        ops.set(value.id, value)
        return value
      }
    ),
    // Main runs an action, its retry, its cancel and its undo in the account it names.
    executeAction: vi.fn(async ({ accountId, id }: { accountId: string; id: string }) => {
      const value = ops.get(id)!
      expect(accountId).toBe(value.accountId)
      return outcome(value)
    }),
    retryAction: vi.fn(async ({ accountId, id }: { accountId: string; id: string }) => {
      const failed = ops.get(id)!
      expect(accountId).toBe(failed.accountId)
      const value = operation(`op-${++made}`, accountId, failed.inboxThreadIds, failed.action)
      ops.set(value.id, value)
      return value
    }),
    cancelAction: vi.fn(async ({ accountId, id }: { accountId: string; id: string }) => {
      expect(accountId).toBe(ops.get(id)!.accountId)
      return { ...ops.get(id)!, state: 'cancelled' }
    }),
    undoAction: vi.fn(async ({ id }: { accountId: string; id: string }) => {
      const original = ops.get(id)
      const compensation =
        undoes && original
          ? {
              ...operation(`undo-${id}`, original.accountId, original.inboxThreadIds, 'inbox'),
              undoOf: id
            }
          : null
      if (original && compensation) {
        ops.set(id, { ...original, undoneBy: compensation.id })
        ops.set(compensation.id, compensation)
      }
      return {
        group: id,
        operations: compensation ? [compensation] : [],
        conversations: 1,
        applied: 1,
        failed: 0,
        unsubmitted: 0,
        queued: 0,
        missing: 0,
        error: null
      }
    }),
    bindReader: () => new Promise(() => {}),
    releaseReader: async () => null,
    measureMessage: async () => ({ height: 200 }),
    workflow: vi.fn(async () => {
      throw new Error('isolated workflow boundary')
    })
  }
  window.volplane = bridge as unknown as Bridge
  render(<App />)
  return {
    bridge,
    user: userEvent.setup(),
    selected: () => selected,
    // The window closes and opens again: everything is read from main once more.
    reopen: () => {
      cleanup()
      render(<App />)
    },
    // Another account's cache changed (its sync or background download committed mail).
    committed: (id: string) => {
      revisions[id] = (revisions[id] ?? 0) + 1
      act(() => {
        for (const listener of accountsListeners) listener(view())
      })
    }
  }
}
const focusedRow = () => document.activeElement?.getAttribute('data-thread')
const shown = () => document.querySelector('.thread-title h2')?.textContent
const reads = (bridge: ReturnType<typeof mount>['bridge']) =>
  bridge.prepareAction.mock.calls
    .map(([input]) => input)
    .filter((input) => input.action === 'read')
    .map((input) => `${input.accountId}:${input.threadIds.join(',')}`)
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

it('side by side, the cursor shows its conversation beside the list without taking focus, and it is read only once it stayed', async () => {
  const { bridge, user } = mount()
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  // The list keeps focus, and both show at once.
  expect(focusedRow()).toBe('w1')
  expect(document.querySelector('.list-scroll')).toBeTruthy()
  // Stepping on at once: w1 is never marked read on the way.
  await user.keyboard('j')
  expect(focusedRow()).toBe('w2')
  await waitFor(() => expect(shown()).toBe('w2 subject'))
  await wait(400)
  expect(reads(bridge)).toEqual([])
  await wait(800)
  await waitFor(() => expect(reads(bridge)).toEqual(['work:w2']))
  expect(focusedRow()).toBe('w2')
  // Gmail reads it whole only once it stayed, too.
  expect(bridge.refreshThread.mock.calls.map(([input]) => input.id)).toEqual(['w2'])
}, 10000)

it('Enter and Right move focus into the reader and open it at once; Escape and Left go back to the list with the reader kept', async () => {
  const { bridge, user } = mount()
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  await user.keyboard('{Enter}')
  await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'))
  // Opened on purpose: read now, not after a wait, and as silently as any read.
  await waitFor(() => expect(reads(bridge)).toEqual(['work:w1']))
  expect(
    bridge.prepareAction.mock.calls
      .map(([input]) => input as { action: string; silent?: boolean })
      .filter((input) => input.action === 'read')
      .every((input) => input.silent)
  ).toBe(true)
  expect(screen.queryByText('Marked read')).toBeNull()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  expect(shown()).toBe('w1 subject')
  await user.keyboard('{ArrowRight}')
  await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'))
  // In the reader J opens the next conversation, focus staying in the reader.
  await user.keyboard('j')
  await waitFor(() => expect(shown()).toBe('w2 subject'))
  await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'))
  await waitFor(() => expect(reads(bridge)).toEqual(['work:w1', 'work:w2']))
  await user.keyboard('{ArrowLeft}')
  await waitFor(() => expect(focusedRow()).toBe('w2'))
  expect(shown()).toBe('w2 subject')
  // The reader's own rail (Back, previous, next) is not there beside the list.
  expect(document.querySelector('.thread-nav')).toBeNull()
})

it('side by side the pointer leaves the cursor and the reader alone; a click moves both', async () => {
  const { bridge, user } = mount()
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  const rowButton = (id: string) => document.querySelector<HTMLElement>(`[data-thread="${id}"]`)!
  const move = (id: string, y: number) =>
    fireEvent.pointerMove(rowButton(id), { pointerType: 'mouse', clientX: 40, clientY: y })
  move('w1', 10)
  move('w2', 50)
  move('w3', 90)
  await wait(200)
  expect(focusedRow()).toBe('w1')
  expect(shown()).toBe('w1 subject')
  expect(rowButton('w1').classList.contains('selected')).toBe(true)
  expect(bridge.thread.mock.calls.map(([input]) => input.id)).toEqual(['w1'])
  // A click moves the cursor there and shows that conversation beside the list.
  await user.click(rowButton('w3'))
  await waitFor(() => expect(shown()).toBe('w3 subject'))
  expect(rowButton('w3').classList.contains('selected')).toBe(true)
})

it('in a narrow window the list and the reader take turns, as before', async () => {
  const { bridge, user } = mount({ sideBySide: false })
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  await wait(150)
  expect(shown()).toBeUndefined()
  expect(bridge.thread).not.toHaveBeenCalled()
  await user.keyboard('j{Enter}')
  await waitFor(() => expect(shown()).toBe('w2 subject'))
  expect(document.querySelector('.list-scroll')).toBeNull()
  expect(document.querySelector('.thread-nav')).toBeTruthy()
  await user.keyboard('{ArrowLeft}')
  await waitFor(() => expect(focusedRow()).toBe('w2'))
  expect(shown()).toBeUndefined()
})

it('⌘1 to ⌘9 switch to an account and G A opens All inboxes, where the account on screen follows the cursor and actions go to the conversation’s own account', async () => {
  const { bridge, user, selected } = mount()
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  await user.keyboard('{Meta>}2{/Meta}')
  await waitFor(() => expect(selected()).toBe('personal'))
  await waitFor(() => expect(focusedRow()).toBe('p1'))
  await waitFor(() => expect(shown()).toBe('p1 subject'))
  await user.keyboard('ga')
  await screen.findByRole('heading', { name: 'All inboxes' })
  expect(bridge.allInboxes).toHaveBeenCalled()
  const listed = () => [...document.querySelectorAll('.list-scroll [data-thread]')].map((value) => value.getAttribute('data-thread'))
  await waitFor(() => expect(listed()).toEqual(['w1', 'p1', 'w2', 'p2', 'w3']))
  // Each row carries its account's mark.
  expect([...document.querySelectorAll('.row-account')].map((value) => value.textContent)).toEqual(['W', 'P', 'W', 'P', 'W'])
  // The cursor on w1 brings Work on screen before its conversation is read there.
  await waitFor(() => expect(selected()).toBe('work'))
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  await user.keyboard('j')
  expect(focusedRow()).toBe('p1')
  await waitFor(() => expect(selected()).toBe('personal'))
  await waitFor(() => expect(shown()).toBe('p1 subject'))
  // The list stays All inboxes through it.
  expect(listed()).toEqual(['w1', 'p1', 'w2', 'p2', 'w3'])
  await user.keyboard('e')
  await waitFor(() =>
    expect(bridge.prepareAction).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'personal', threadIds: ['p1'], action: 'archive' })
    )
  )
  // The cursor moves on to w2, in Work, which comes on screen.
  await waitFor(() => expect(focusedRow()).toBe('w2'))
  await waitFor(() => expect(selected()).toBe('work'))
  await waitFor(() => expect(screen.getByRole('button', { name: /^Undo/ })).toBeTruthy())
  // Undo goes back to Personal and undoes the archive there.
  await user.keyboard('z')
  await waitFor(() =>
    expect(bridge.undoAction).toHaveBeenCalledWith({ accountId: 'personal', id: 'op-1' })
  )
  await waitFor(() => expect(focusedRow()).toBe('p1'))
  // G I leaves All inboxes for the Inbox of the account on screen.
  await user.keyboard('gi')
  await screen.findByRole('heading', { name: 'Inbox' })
  await waitFor(() => expect(listed()).toEqual(['p1', 'p2']))
  expect(document.querySelector('.row-account')).toBeNull()
}, 15000)

it('the account keys read Ctrl on Windows, in the account menu and in shortcut help', async () => {
  setWindows(true)
  const { user, selected } = mount()
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  await user.click(screen.getByRole('button', { name: 'Account: Work (work@example.test)' }))
  const menu = screen.getByRole('menu', { name: 'Accounts' })
  expect([...menu.querySelectorAll('kbd')].map((cap) => cap.textContent)).toEqual(['Ctrl+1', 'Ctrl+2'])
  await user.keyboard('{Escape}')
  // Ctrl is ⌘ on Windows.
  ;(document.querySelector('.mail-row.selected') as HTMLElement).focus()
  await user.keyboard('{Control>}2{/Control}')
  await waitFor(() => expect(selected()).toBe('personal'))
  await user.keyboard('?')
  const help = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' })
  const entry = within(help).getByText('Switch to Work').parentElement!
  expect(entry.querySelector('kbd')!.textContent).toBe('Ctrl+1')
  expect(within(help).getByText('All inboxes')).toBeTruthy()
  const filter = within(help).getByRole('textbox', { name: 'Filter shortcuts' })
  expect(document.activeElement).toBe(filter)
  await user.keyboard('ctrl+1')
  expect(within(help).getByText('Switch to Work')).toBeTruthy()
  expect(within(help).queryByText('All inboxes')).toBeNull()
  expect(selected()).toBe('personal')
})

it('filters shortcut help without running mail commands and resets on reopen', async () => {
  const { user, bridge } = mount()
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  const row = document.querySelector<HTMLElement>('.mail-row.selected')!
  row.focus()
  await user.keyboard('?')
  const help = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' })
  await user.keyboard('archive')
  expect(within(help).getByText('Mark done')).toBeTruthy()
  expect(within(help).queryByText('Next conversation')).toBeNull()
  await user.keyboard('jk')
  expect(within(help).getByRole('status').textContent).toBe('No matching shortcuts')
  expect(bridge.prepareAction).not.toHaveBeenCalled()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement).toBe(row))
  await user.keyboard('?')
  const reopened = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' })
  expect(within(reopened).getByText('Next conversation')).toBeTruthy()
})

it('in a wide window the navigation’s labels push the mail aside and stay, kept as a setting', async () => {
  const { bridge, user } = mount()
  const saveSettings = vi.fn(async (value: unknown) => value)
  Object.assign(bridge, { saveSettings })
  Object.assign(window.volplane, { saveSettings })
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  const navigation = screen.getByRole('complementary', { name: 'Navigation' })
  await user.click(within(navigation).getByRole('button', { name: 'Navigation' }))
  await waitFor(() => expect(saveSettings).toHaveBeenCalledWith(expect.objectContaining({ sidebar: true })))
  expect(navigation.classList.contains('expanded')).toBe(true)
  expect(navigation.classList.contains('overlay')).toBe(false)
  expect(document.querySelector('.sidebar-scrim')).toBeNull()
  // With more than one account, All inboxes leads the list; the Inbox's splits show under it.
  const items = [...navigation.querySelectorAll('.nav-item')].map((item) => item.querySelector('.nav-label')?.textContent)
  expect(items.slice(0, 3)).toEqual(['All inboxes', 'Inbox', 'Starred'])
  // A view chosen there leaves the labels showing; Escape from inside returns to the list.
  await user.click(within(navigation).getByRole('button', { name: /^Starred/ }))
  await screen.findByRole('heading', { name: 'Starred' })
  expect(navigation.classList.contains('expanded')).toBe(true)
  ;(navigation.querySelector('.nav-item.active') as HTMLElement).focus()
  await user.keyboard('{Escape}')
  expect(navigation.contains(document.activeElement)).toBe(false)
  expect(navigation.classList.contains('expanded')).toBe(true)
})

it('in the Unread filter a conversation read beside the list stays at the cursor, and nothing else is read until the cursor moves', async () => {
  const { bridge, user } = mount()
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  await user.keyboard('{Shift>}u{/Shift}')
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  // The filter changing the cursor marks nothing read.
  await wait(1300)
  expect(reads(bridge)).toEqual([])
  // Moving there on purpose: read once it stayed, and it stays listed and shown.
  await user.keyboard('jk')
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  await waitFor(() => expect(reads(bridge)).toEqual(['work:w1']), { timeout: 2500 })
  await wait(2500)
  expect(reads(bridge)).toEqual(['work:w1'])
  expect(focusedRow()).toBe('w1')
  expect(shown()).toBe('w1 subject')
  const listed = () => [...document.querySelectorAll('.list-scroll [data-thread]')].map((value) => value.getAttribute('data-thread'))
  expect(listed()).toEqual(['w1', 'w2'])
  // The next move lets it go.
  await user.keyboard('j')
  await waitFor(() => expect(listed()).toEqual(['w2']))
  expect(focusedRow()).toBe('w2')
}, 15000)

it('J J through All inboxes faster than the accounts switch lands on the last row, switching no more than it must', async () => {
  const { bridge, user, selected } = mount({ switchDelay: 60 })
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  await user.keyboard('ga')
  await screen.findByRole('heading', { name: 'All inboxes' })
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  const before = bridge.selectAccount.mock.calls.length
  // p1 is Personal's, w2 Work's: the second J comes before Personal is on screen.
  await user.keyboard('jj')
  expect(focusedRow()).toBe('w2')
  await wait(800)
  expect(selected()).toBe('work')
  expect(shown()).toBe('w2 subject')
  expect(focusedRow()).toBe('w2')
  expect(bridge.selectAccount.mock.calls.length - before).toBeLessThanOrEqual(2)
}, 10000)

it('a row’s action in All inboxes runs in that row’s account, whatever account the reader shows', async () => {
  const { bridge, user, selected } = mount()
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  await user.keyboard('ga')
  await screen.findByRole('heading', { name: 'All inboxes' })
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  await user.keyboard('{Enter}')
  await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'))
  expect(selected()).toBe('work')
  // Archive on Personal's p1, from its row.
  fireEvent.click(document.querySelector<HTMLElement>('[data-item="p1"] .row-actions button')!)
  await waitFor(() =>
    expect(bridge.prepareAction).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'personal', threadIds: ['p1'], action: 'archive' })
    )
  )
  expect(
    bridge.prepareAction.mock.calls.some(([input]) => input.accountId === 'work' && input.threadIds.includes('p1'))
  ).toBe(false)
})

it('in a narrow window All inboxes still brings the account at the cursor on screen', async () => {
  const { bridge, user, selected } = mount({ sideBySide: false })
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  await user.keyboard('ga')
  await screen.findByRole('heading', { name: 'All inboxes' })
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  await user.keyboard('j')
  expect(focusedRow()).toBe('p1')
  await waitFor(() => expect(selected()).toBe('personal'))
  // No reader opened; Personal's commands apply to its conversation.
  expect(shown()).toBeUndefined()
  await user.keyboard('e')
  await waitFor(() =>
    expect(bridge.prepareAction).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'personal', threadIds: ['p1'], action: 'archive' })
    )
  )
})

it('All inboxes reads the list again when another account’s download commits mail that changes no count', async () => {
  const { committed } = mount()
  const user = userEvent.setup()
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  // Everything read already, so no action of the window's own reads the list again meanwhile.
  for (const list of Object.values(inboxes))
    for (const value of list) Object.assign(value, { unread: false, labels: ['INBOX'] })
  committed('none')
  await wait(2200)
  await user.keyboard('ga')
  await screen.findByRole('heading', { name: 'All inboxes' })
  const listed = () => [...document.querySelectorAll('.list-scroll [data-thread]')].map((value) => value.getAttribute('data-thread'))
  await waitFor(() => expect(listed()).toEqual(['w1', 'p1', 'w2', 'p2', 'w3']))
  // A read conversation Personal's background download found: no unread count or sync state moves.
  inboxes.personal!.push(row('p3', 5, false))
  committed('personal')
  await waitFor(() => expect(listed()).toEqual(['w1', 'p1', 'w2', 'p2', 'w3', 'p3']), { timeout: 3000 })
}, 10000)

// What is on screen of the mail: whether the list and the reader are side by side, the list, the
// navigation's labels and the conversation shown.
const layout = () => ({
  split: !!document.querySelector('.workspace.split'),
  list: !!document.querySelector('.list-scroll'),
  labels: document.querySelector('.sidebar')!.classList.contains('expanded'),
  shown: shown()
})
const openPanel = () => document.querySelector<HTMLElement>('.ask-panel[data-state="open"]')
// Opens Ask AI with ⌘J and checks it settled open: one panel, heading in, nothing in it inert or
// a leaving copy.
async function openAsk(user: ReturnType<typeof userEvent.setup>) {
  await user.keyboard('{Meta>}j{/Meta}')
  const panel = await waitFor(() => {
    const found = openPanel()
    if (!found) throw new Error('Ask AI is not open')
    return found
  })
  expect(document.querySelectorAll('.ask-panel')).toHaveLength(1)
  expect(panel.hasAttribute('inert')).toBe(false)
  expect(panel.querySelector('.exit-ghost, [inert]')).toBeNull()
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Ask AI' })))
  return panel
}
const askWidth = () => document.querySelector<HTMLElement>('.app-shell')!.style.getPropertyValue('--ask-width')

// The list and the reader show side by side when they fit beside the navigation (its labels counted
// while its setting keeps them), else they take turns. Ask AI changes neither: it docks as a column
// of what the mail spares, narrowing from 420px to 340px before it slides over the reader as a sheet.
it.each([
  [1100, false, true, null],
  [1100, true, true, null],
  [1050, true, false, 'sheet'],
  [1100, true, true, 'sheet'],
  [1200, true, true, 'sheet'],
  [1600, true, true, 420],
  [1400, true, true, 'sheet'],
  // Just under the room for the full column: a narrower column, never one pane.
  [1320, false, true, 396],
  [1264, false, true, 340],
  [1263, false, true, 'sheet']
] as const)('at %ipx (labels kept: %s) side by side is %s, and Ask AI docks as %s', async (width, sidebar, split, dock) => {
  const { user } = mount({ width, sidebar })
  if (!split) {
    await waitFor(() => expect(focusedRow()).toBe('w1'))
    await user.keyboard('{Enter}')
  }
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  const mail = { split, list: split, labels: sidebar, shown: 'w1 subject' }
  expect(layout()).toEqual(mail)
  if (dock === null) return
  const panel = await openAsk(user)
  expect(layout()).toEqual(mail)
  expect(panel.dataset.dock).toBe(dock === 'sheet' ? 'sheet' : 'column')
  expect(askWidth()).toBe(dock === 'sheet' ? '' : `${dock}px`)
})

// A narrow window shows one pane at a time; Ask AI docks beside it while it keeps 480px.
it.each([
  [1000, 420],
  [900, 356],
  [880, 'sheet']
] as const)('in a %ipx window Ask AI docks beside the open conversation as %s', async (width, dock) => {
  const { user } = mount({ sideBySide: false, width })
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  await user.keyboard('{Enter}')
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  const mail = { split: false, list: false, labels: false, shown: 'w1 subject' }
  expect(layout()).toEqual(mail)
  const panel = await openAsk(user)
  expect(layout()).toEqual(mail)
  expect(panel.dataset.dock).toBe(dock === 'sheet' ? 'sheet' : 'column')
  expect(askWidth()).toBe(dock === 'sheet' ? '' : `${dock}px`)
})

it('⌘J opens, closes and, pressed again on the way out, turns the same panel around, never moving the mail', async () => {
  const { user } = mount({ width: 1320 })
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  const mail = layout()
  expect(mail).toEqual({ split: true, list: true, labels: false, shown: 'w1 subject' })
  const panel = await openAsk(user)
  expect(layout()).toEqual(mail)
  // From inside, ⌘J closes it: it heads out with the mail as it was.
  await user.keyboard('{Meta>}j{/Meta}')
  expect(panel.dataset.state).toBe('closed')
  expect(panel.hasAttribute('inert')).toBe(true)
  expect(layout()).toEqual(mail)
  // Again before it has gone: the same panel opens back, settled and focused.
  expect(await openAsk(user)).toBe(panel)
  expect(layout()).toEqual(mail)
  // Closed for good, it leaves; the mail is still as it was.
  await user.keyboard('{Meta>}j{/Meta}')
  await waitFor(() => expect(document.querySelector('.ask-panel')).toBeNull())
  expect(layout()).toEqual(mail)
})

it('beside a conversation on its own, Escape closes Ask AI first, and Back from the conversation is as without it', async () => {
  const { user } = mount({ sideBySide: false, width: 1000 })
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  await user.keyboard('{Enter}')
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  const reading = layout()
  await openAsk(user)
  expect(layout()).toEqual(reading)
  // Escape in the panel closes the panel only.
  await user.keyboard('{Escape}')
  expect(openPanel()).toBeNull()
  await waitFor(() => expect(document.querySelector('.ask-panel')).toBeNull())
  expect(layout()).toEqual(reading)
  // Open again: from the conversation, Escape goes back to the list, and the panel stays open.
  await openAsk(user)
  screen.getByRole('heading', { name: 'w1 subject' }).focus()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(layout()).toEqual({ split: false, list: true, labels: false, shown: undefined }))
  expect(openPanel()).toBeTruthy()
  // Opening the conversation again: it is shown on its own, Ask AI still beside it.
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  await user.keyboard('{Enter}')
  await waitFor(() => expect(layout()).toEqual(reading))
  expect(openPanel()).toBeTruthy()
})

it('a conversation read and then marked unread by hand is not read again when the Unread filter opens', async () => {
  const { bridge, user } = mount()
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  await user.keyboard('j')
  await waitFor(() => expect(reads(bridge)).toEqual(['work:w2']), { timeout: 2500 })
  // U marks it unread again, by hand.
  await user.keyboard('u')
  await waitFor(() =>
    expect(bridge.prepareAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'unread', threadIds: ['w2'] })
    )
  )
  // Main's cache takes the change.
  Object.assign(inboxes.work![1]!, { unread: true, labels: ['INBOX', 'UNREAD'] })
  await user.keyboard('{Shift>}u{/Shift}')
  await waitFor(() => expect(shown()).toBe('w2 subject'))
  await wait(1500)
  expect(reads(bridge)).toEqual(['work:w2'])
}, 10000)

// All inboxes: the archive runs in Work, then the cursor moves on to Personal's p1.
async function archiveWorkThenMoveOn(state: ReturnType<typeof mount>) {
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  await state.user.keyboard('ga')
  await screen.findByRole('heading', { name: 'All inboxes' })
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  await waitFor(() => expect(state.selected()).toBe('work'))
  await state.user.keyboard('e')
  await waitFor(() => expect(focusedRow()).toBe('p1'))
  await waitFor(() => expect(state.selected()).toBe('personal'))
}

it('Cancel on a Work archive queued for reconnect cancels it in Work while Personal is on screen', async () => {
  const state = mount({
    outcome: (value) => ({
      ...value,
      state: 'queued',
      replayOnReconnect: true,
      items: value.items.map((item) => ({ ...item, state: 'queued', confirmedHistory: null, undoable: false }))
    })
  })
  await archiveWorkThenMoveOn(state)
  const toast = await screen.findByText('Mark done applies once Gmail reconnects')
  await state.user.click(within(toast.closest('.toast') as HTMLElement).getByRole('button', { name: 'Cancel' }))
  await waitFor(() => expect(state.bridge.cancelAction).toHaveBeenCalledWith({ accountId: 'work', id: 'op-1' }))
  await waitFor(() => expect(screen.queryByText('Mark done applies once Gmail reconnects')).toBeNull())
  expect(state.selected()).toBe('personal')
})

it('Retry on a failed Work archive retries it in Work while Personal is on screen', async () => {
  const state = mount({
    outcome: (value) =>
      value.id === 'op-1'
        ? {
            ...value,
            state: 'confirmed',
            items: value.items.map((item) => ({ ...item, state: 'failed', error: 'Gmail refused it.', undoable: false }))
          }
        : value
  })
  await archiveWorkThenMoveOn(state)
  await state.user.click(await screen.findByRole('button', { name: 'Retry failed' }))
  await waitFor(() => expect(state.bridge.retryAction).toHaveBeenCalledWith({ accountId: 'work', id: 'op-1' }))
  await waitFor(() => expect(state.bridge.executeAction).toHaveBeenCalledWith({ accountId: 'work', id: 'op-2' }))
  expect(state.bridge.retryAction.mock.calls.every(([input]) => input.accountId === 'work')).toBe(true)
})

it('a read made by a conversation staying beside the list never takes Undo from the archive before it', async () => {
  const state = mount()
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  await state.user.keyboard('ga')
  await screen.findByRole('heading', { name: 'All inboxes' })
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  await waitFor(() => expect(state.selected()).toBe('work'))
  // Archive Work's w1; the cursor moves on to Personal's p1, which stays and is read.
  await state.user.keyboard('e')
  await waitFor(() => expect(focusedRow()).toBe('p1'))
  await waitFor(() => expect(reads(state.bridge)).toEqual(['personal:p1']), { timeout: 3000 })
  await wait(300)
  expect(screen.queryByText('Marked read')).toBeNull()
  expect(screen.getByText(/^Marked done/)).toBeTruthy()
  await state.user.keyboard('z')
  await waitFor(() => expect(state.bridge.undoAction).toHaveBeenCalled())
  expect(state.bridge.undoAction.mock.calls.map(([input]) => input)).toEqual([{ accountId: 'work', id: 'op-1' }])
  await waitFor(() => expect(focusedRow()).toBe('w1'))
}, 10000)

it('turning from the list to search or the palette ends the read on its way', async () => {
  const { bridge, user } = mount()
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  // J, then / at once: w2 is not read while the search field has focus.
  await user.keyboard('j/')
  await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Search mail'))
  await wait(1400)
  expect(reads(bridge)).toEqual([])
  await user.keyboard('{Escape}')
  await waitFor(() => expect(focusedRow()).toBe('w2'))
  // K, then ⌘K at once: w1 is not read behind the palette.
  await user.keyboard('k{Meta>}k{/Meta}')
  await screen.findByRole('dialog', { name: 'Volplane commands' })
  await wait(1400)
  expect(reads(bridge)).toEqual([])
}, 10000)

it('after the window opens again, Z still undoes the archive, not the read the next conversation got by staying', async () => {
  const state = mount({ journal: true })
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  // Archive w1; the cursor moves on to w2, which stays and is read.
  await state.user.keyboard('e')
  await waitFor(() => expect(focusedRow()).toBe('w2'))
  await waitFor(() => expect(reads(state.bridge)).toEqual(['work:w2']), { timeout: 3000 })
  await wait(300)
  state.reopen()
  await waitFor(() => expect(focusedRow()).toBeTruthy())
  await waitFor(() => expect(state.bridge.operations).toHaveBeenCalled())
  await wait(300)
  await state.user.keyboard('z')
  await waitFor(() => expect(state.bridge.undoAction).toHaveBeenCalled())
  expect(state.bridge.undoAction.mock.calls.map(([input]) => input)).toEqual([{ accountId: 'work', id: 'op-1' }])
}, 10000)

it('in All inboxes Z steps back through both accounts’ actions, each undone in its own account', async () => {
  const state = mount({ journal: true, undoes: true })
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  await state.user.keyboard('ga')
  await screen.findByRole('heading', { name: 'All inboxes' })
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  await waitFor(() => expect(state.selected()).toBe('work'))
  // Archive w1 in Work; the cursor moves on to p1, which brings Personal on screen; archive it too.
  await state.user.keyboard('e')
  await waitFor(() => expect(focusedRow()).toBe('p1'))
  await waitFor(() => expect(state.selected()).toBe('personal'))
  await state.user.keyboard('e')
  await waitFor(() => expect(state.bridge.executeAction).toHaveBeenCalledTimes(2))
  await waitFor(() => expect(state.selected()).toBe('work'))
  await state.user.keyboard('z')
  await waitFor(() => expect(state.bridge.undoAction).toHaveBeenCalledTimes(1))
  await state.user.keyboard('z')
  await waitFor(() => expect(state.bridge.undoAction).toHaveBeenCalledTimes(2))
  expect(state.bridge.undoAction.mock.calls.map(([input]) => input)).toEqual([
    { accountId: 'personal', id: 'op-2' },
    { accountId: 'work', id: 'op-1' }
  ])
  // Both are undone; a third Z has nothing left to undo, and never undoes an Undo.
  await wait(300)
  await state.user.keyboard('z')
  await wait(300)
  expect(state.bridge.undoAction).toHaveBeenCalledTimes(2)
}, 15000)

it('after an action on the conversation on screen, only its labels cross again, not its bodies', async () => {
  const { bridge, user } = mount()
  const threadLabels = vi.fn(async ({ id }: { id: string }) => ({
    id,
    messages: [{ id: `${id}-message`, labels: inboxes[owner(id)]!.find((value) => value.id === id)!.labels }]
  }))
  Object.assign(window.volplane, { threadLabels })
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  await user.keyboard('j')
  await waitFor(() => expect(shown()).toBe('w2 subject'))
  // Read by staying: the read completed, and the reader took the labels alone.
  await wait(1300)
  await waitFor(() => expect(reads(bridge)).toEqual(['work:w2']))
  await waitFor(() => expect(threadLabels).toHaveBeenCalledWith({ id: 'w2' }))
  expect(bridge.thread.mock.calls.filter(([input]) => input.id === 'w2')).toHaveLength(1)
  expect(shown()).toBe('w2 subject')
}, 10000)

it('the navigation starts as its kept setting leaves it, sliding only once the window has drawn it so', async () => {
  let answer: (value: typeof DEFAULT_SETTINGS) => void = () => {}
  const settingsCall = new Promise<typeof DEFAULT_SETTINGS>((resolve) => (answer = resolve))
  mount({ sidebar: true })
  // Settings still on their way: the window draws the default navigation, and nothing slides yet.
  Object.assign(window.volplane, { settings: () => settingsCall })
  cleanup()
  render(<App />)
  const shell = () => document.querySelector('.app-shell')
  await waitFor(() => expect(shell()).toBeTruthy())
  expect(shell()!.hasAttribute('data-settled')).toBe(false)
  await act(async () => answer({ ...DEFAULT_SETTINGS, welcome: 'done', aiCard: 'dismissed', sidebar: true }))
  // The kept setting arrives: drawn expanded at once, with no transition (styles.css).
  await waitFor(() => expect(screen.getByRole('complementary', { name: 'Navigation' }).classList.contains('expanded')).toBe(true))
  // Two frames later it slides as usual.
  await waitFor(() => expect(shell()!.hasAttribute('data-settled')).toBe(true))
  const css = readFileSync(resolve('src/renderer/styles.css'), 'utf8')
  expect(css).toMatch(/\.app-shell:not\(\[data-settled\]\) > \.sidebar \{\s*transition: none;\s*\}/)
})

it('suppresses the mailbox toast Undo button while a delivery receipt Undo holds Z', async () => {
  const state = mount({ journal: true, undoes: true })
  const parcelId = '00000000-0000-4000-8000-000000000001'
  const token = '00000000-0000-4000-8000-000000000002'
  let received = false
  Object.assign(window.volplane, {
    aiDeliveries: vi.fn(async () => ({
      rows: received
        ? []
        : [{ accountId: 'work', id: parcelId, name: 'Blue bowl', source: { id: 'w2-message', threadId: 'w2' }, outForDelivery: false, verdict: 'show' as const }],
      offer: null
    })),
    aiReceived: vi.fn(async ({ undo }: { undo?: string }) => {
      received = !undo
      return undo ? null : token
    })
  })
  state.reopen()
  const receive = await screen.findByRole('button', { name: 'Already got it, Blue bowl' })
  await waitFor(() => expect(focusedRow()).toBe('w1'))
  // Archive w1, then click Already got it before the archive toast disappears.
  await state.user.keyboard('e')
  const archiveToast = (await screen.findByText(/Marked done/)).closest('.toast') as HTMLElement
  expect(within(archiveToast).getByRole('button', { name: /Undo/ })).toBeTruthy()
  await state.user.click(receive)
  const receiptToast = (await screen.findByText(/Received/)).closest('.toast') as HTMLElement
  expect(within(receiptToast).getByRole('button', { name: /Undo/ })).toBeTruthy()
  // The archive toast must not offer Undo while Z would undo the delivery receipt instead.
  expect(within(archiveToast).queryByRole('button', { name: /Undo/ })).toBeNull()
  // Undoing the receipt restores the parcel without touching the archive, then archive Undo works.
  await state.user.click(within(receiptToast).getByRole('button', { name: /Undo/ }))
  expect(state.bridge.undoAction).not.toHaveBeenCalled()
  const restoredUndo = await within(archiveToast).findByRole('button', { name: /Undo/ })
  await state.user.click(restoredUndo)
  await waitFor(() => expect(state.bridge.undoAction).toHaveBeenCalledTimes(1))
}, 10000)

it('opening a delivery in split view marks an unread Inbox thread read and preserves cursor for archived sources', async () => {
  const state = mount()
  const archived = {
    id: 'w-archived',
    messages: [
      {
        id: 'w-archived-message',
        threadId: 'w-archived',
        from: 'carrier@example.test',
        to: 'owner@example.test',
        subject: 'Archived parcel subject',
        date: 5,
        labels: [],
        text: 'Archived parcel body',
        html: '',
        attachments: []
      }
    ]
  }
  const baseThread = state.bridge.thread
  const baseRefresh = state.bridge.refreshThread
  Object.assign(window.volplane, {
    thread: vi.fn(async (input: { id: string }) => (input.id === 'w-archived' ? archived : baseThread(input))),
    refreshThread: vi.fn(async (input: { accountId: string; id: string }) =>
      input.id === 'w-archived' ? archived : baseRefresh(input)
    ),
    aiDeliveries: vi.fn(async () => ({
      rows: [
        { accountId: 'work', id: '00000000-0000-4000-8000-000000000010', name: 'Inbox parcel', source: { id: 'w2-message', threadId: 'w2' }, outForDelivery: false, verdict: 'show' as const },
        { accountId: 'work', id: '00000000-0000-4000-8000-000000000011', name: 'Archived parcel', source: { id: 'w-archived-message', threadId: 'w-archived' }, outForDelivery: true, verdict: 'show' as const }
      ],
      offer: null
    }))
  })
  state.reopen()
  const inboxParcel = await screen.findByRole('button', { name: /Expected today Inbox parcel/ })
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  // Clicking an unread parcel outside the current selection must open deliberately (read + refresh), not passively.
  await state.user.click(inboxParcel)
  await waitFor(() => expect(shown()).toBe('w2 subject'))
  await waitFor(() => expect(reads(state.bridge)).toContain('work:w2'))
  expect(window.volplane.refreshThread).toHaveBeenCalledWith({ accountId: 'work', id: 'w2' })
  // Opening an archived parcel opens it in the reader, keeps the Inbox cursor on w2, and Escape returns focus there.
  const archivedParcel = screen.getByRole('button', { name: /Out for delivery Archived parcel/ })
  await state.user.click(archivedParcel)
  await waitFor(() => expect(shown()).toBe('Archived parcel subject'))
  await waitFor(() => expect(document.activeElement?.closest('.thread-view')).toBeTruthy())
  expect(window.volplane.refreshThread).toHaveBeenCalledWith({ accountId: 'work', id: 'w-archived' })
  await state.user.keyboard('{Escape}')
  await waitFor(() => expect(focusedRow()).toBe('w2'))
  await waitFor(() => expect(shown()).toBe('w2 subject'))
}, 10000)

it('Escape during a delayed delivery refresh keeps focus in the list, and archived All inboxes deliveries keep actions', async () => {
  const state = mount()
  let finishRefresh: ((value: { id: string; messages: Message[] }) => void) | null = null
  const archived = {
    id: 'w-archived',
    messages: [
      {
        id: 'w-archived-message',
        threadId: 'w-archived',
        from: 'carrier@example.test',
        to: 'owner@example.test',
        subject: 'Archived parcel subject',
        date: 5,
        labels: [],
        text: 'Archived parcel body',
        html: '',
        attachments: []
      }
    ]
  }
  const baseThread = state.bridge.thread
  const baseRefresh = state.bridge.refreshThread
  Object.assign(window.volplane, {
    thread: vi.fn(async (input: { id: string }) => (input.id === 'w-archived' ? archived : baseThread(input))),
    refreshThread: vi.fn((input: { accountId: string; id: string }) => {
      if (input.id === 'w2')
        return new Promise<{ id: string; messages: Message[] }>((resolve) => {
          finishRefresh = resolve
        })
      return input.id === 'w-archived' ? Promise.resolve(archived) : baseRefresh(input)
    }),
    aiDeliveries: vi.fn(async () => ({
      rows: [
        { accountId: 'work', id: '00000000-0000-4000-8000-000000000020', name: 'Inbox parcel', source: { id: 'w2-message', threadId: 'w2' }, outForDelivery: false, verdict: 'show' as const },
        { accountId: 'work', id: '00000000-0000-4000-8000-000000000021', name: 'Archived parcel', source: { id: 'w-archived-message', threadId: 'w-archived' }, outForDelivery: true, verdict: 'show' as const }
      ],
      offer: null
    }))
  })
  state.reopen()
  const inboxParcel = await screen.findByRole('button', { name: /Expected today Inbox parcel/ })
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  // Open listed delivery, press Escape while Gmail refresh is pending, then resolve refresh.
  await state.user.click(inboxParcel)
  await waitFor(() => expect(shown()).toBe('w2 subject'))
  await waitFor(() => expect(document.activeElement?.closest('.thread-view')).toBeTruthy())
  await waitFor(() => expect(finishRefresh).toBeTruthy())
  await state.user.keyboard('{Escape}')
  await waitFor(() => expect(focusedRow()).toBe('w2'))
  await act(async () => {
    finishRefresh!({ id: 'w2', messages: [{ ...message('w2'), text: 'Refreshed body' }] })
  })
  await wait(80)
  expect(focusedRow()).toBe('w2')
  // In All inboxes, opening an archived delivery in the active account keeps Star / unread / Labels enabled.
  await state.user.keyboard('ga')
  await screen.findByRole('heading', { name: 'All inboxes' })
  const archivedParcel = await screen.findByRole('button', { name: /Out for delivery Archived parcel/ })
  await state.user.click(archivedParcel)
  await waitFor(() => expect(shown()).toBe('Archived parcel subject'))
  await waitFor(() => expect(document.activeElement?.closest('.thread-view')).toBeTruthy())
  await state.user.keyboard('s')
  await waitFor(() =>
    expect(
      state.bridge.prepareAction.mock.calls.some(
        ([input]) => input.accountId === 'work' && input.action === 'star' && input.threadIds.includes('w-archived')
      )
    ).toBe(true)
  )
}, 10000)

it('dialog actions, command palette, Ask AI and same-thread delivery citations keep the right conversation and expand the cited message', async () => {
  const state = mount()
  const multiThread = {
    id: 'w1',
    messages: [
      {
        id: 'w1-older',
        threadId: 'w1',
        from: 'carrier@example.test',
        to: 'owner@example.test',
        subject: 'w1 subject',
        date: 1,
        labels: ['INBOX'],
        text: 'Older cited parcel update',
        html: '',
        attachments: []
      },
      {
        id: 'w1-newer',
        threadId: 'w1',
        from: 'carrier@example.test',
        to: 'owner@example.test',
        subject: 'w1 subject',
        date: 2,
        labels: ['INBOX'],
        text: 'Newer follow-up message',
        html: '',
        attachments: []
      }
    ]
  }
  // The cited update starts inside the folded read history.
  const earlier = multiThread.messages[0]!
  multiThread.messages.unshift({ ...earlier, id: 'first' })
  multiThread.messages.splice(2, 0, ...['a', 'b', 'c'].map((id) => ({ ...earlier, id })))
  const archived = {
    id: 'w-archived',
    messages: [
      {
        id: 'w-archived-message',
        threadId: 'w-archived',
        from: 'carrier@example.test',
        to: 'owner@example.test',
        subject: 'Archived parcel subject',
        date: 5,
        labels: [],
        text: 'Archived parcel body',
        html: '',
        attachments: []
      }
    ]
  }
  const baseThread = state.bridge.thread
  const baseRefresh = state.bridge.refreshThread
  Object.assign(window.volplane, {
    labels: vi.fn(async () => [{ id: 'Label_Orders', name: 'Orders', type: 'user' as const }]),
    thread: vi.fn(async (input: { id: string }) =>
      input.id === 'w1' ? multiThread : input.id === 'w-archived' ? archived : baseThread(input)
    ),
    refreshThread: vi.fn(async (input: { accountId: string; id: string }) =>
      input.id === 'w1' ? multiThread : input.id === 'w-archived' ? archived : baseRefresh(input)
    ),
    aiDeliveries: vi.fn(async () => ({
      rows: [
        { accountId: 'work', id: '00000000-0000-4000-8000-000000000030', name: 'Same-thread parcel', source: { id: 'w1-older', threadId: 'w1' }, outForDelivery: false, verdict: 'show' as const },
        { accountId: 'work', id: '00000000-0000-4000-8000-000000000031', name: 'Archived parcel', source: { id: 'w-archived-message', threadId: 'w-archived' }, outForDelivery: true, verdict: 'show' as const }
      ],
      offer: null
    }))
  })
  state.reopen()
  await waitFor(() => expect(shown()).toBe('w1 subject'))
  // Clicking a delivery citing a collapsed earlier message in the already-previewed thread expands and focuses it.
  const olderHeader = () => document.querySelector<HTMLButtonElement>('[data-message="w1-older"] .message-header')
  await screen.findByRole('button', { name: 'Show 3 more messages' })
  expect(olderHeader()).toBeNull()
  await state.user.click(await screen.findByRole('button', { name: /Expected today Same-thread parcel/ }))
  await waitFor(() => expect(olderHeader()?.getAttribute('aria-expanded')).toBe('true'))
  await waitFor(() => expect(document.activeElement).toBe(olderHeader()))
  // Open the archived delivery in split view: Labels (L), Move (V), Ask AI (⌘J) and Palette Trash must target w-archived, never w1.
  await state.user.click(screen.getByRole('button', { name: /Out for delivery Archived parcel/ }))
  await waitFor(() => expect(shown()).toBe('Archived parcel subject'))
  await waitFor(() => expect(document.activeElement?.closest('.thread-view')).toBeTruthy())
  // Ask AI keeps the archived conversation open instead of snapping back to w1.
  await state.user.keyboard('{Meta>}j{/Meta}')
  await wait(50)
  expect(shown()).toBe('Archived parcel subject')
  await state.user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement?.closest('.thread-view')).toBeTruthy())
  // Labels dialog (L) prepares applyLabel on w-archived.
  await state.user.keyboard('l')
  await state.user.click(await screen.findByRole('button', { name: 'Orders' }))
  await waitFor(() =>
    expect(state.bridge.prepareAction).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'work', action: 'applyLabel', labelId: 'Label_Orders', threadIds: ['w-archived'] })
    )
  )
  // Move dialog (V) prepares move on w-archived.
  await state.user.keyboard('v')
  await state.user.click(await screen.findByRole('button', { name: 'Orders' }))
  await waitFor(() =>
    expect(state.bridge.prepareAction).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'work', action: 'move', labelId: 'Label_Orders', threadIds: ['w-archived'] })
    )
  )
  // Command palette Move to Trash prepares trash on w-archived.
  await state.user.keyboard('{Meta>}k{/Meta}')
  const paletteInput = await screen.findByRole('combobox')
  await state.user.type(paletteInput, 'Move to Trash')
  await state.user.keyboard('{Enter}')
  await waitFor(() =>
    expect(state.bridge.prepareAction).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'work', action: 'trash', threadIds: ['w-archived'] })
    )
  )
  expect(
    state.bridge.prepareAction.mock.calls.some(
      ([input]) => ['applyLabel', 'move', 'trash'].includes(input.action) && input.threadIds.includes('w1')
    )
  ).toBe(false)
}, 15000)

it('right-clicking a row from an open delivery targets that row, and delayed cross-account delivery open keeps its thread', async () => {
  const state = mount()
  const archivedWork = {
    id: 'w-archived',
    messages: [
      {
        id: 'w-archived-message',
        threadId: 'w-archived',
        from: 'carrier@example.test',
        to: 'owner@example.test',
        subject: 'Archived work parcel',
        date: 5,
        labels: [],
        text: 'Archived work body',
        html: '',
        attachments: []
      }
    ]
  }
  const archivedPersonal = {
    id: 'p-archived',
    messages: [
      {
        id: 'p-archived-message',
        threadId: 'p-archived',
        from: 'carrier@example.test',
        to: 'personal@example.test',
        subject: 'Archived personal parcel',
        date: 6,
        labels: [],
        text: 'Archived personal body',
        html: '',
        attachments: []
      }
    ]
  }
  let resolvePersonal: ((value: typeof archivedPersonal) => void) | null = null
  const baseThread = state.bridge.thread
  const baseRefresh = state.bridge.refreshThread
  Object.assign(window.volplane, {
    thread: vi.fn((input: { id: string }) => {
      if (input.id === 'w-archived') return Promise.resolve(archivedWork)
      if (input.id === 'p-archived')
        return new Promise<typeof archivedPersonal>((resolve) => {
          resolvePersonal = resolve
        })
      return baseThread(input)
    }),
    refreshThread: vi.fn(async (input: { accountId: string; id: string }) =>
      input.id === 'w-archived'
        ? archivedWork
        : input.id === 'p-archived'
          ? archivedPersonal
          : baseRefresh(input)
    ),
    aiDeliveries: vi.fn(async ({ all }: { all: boolean }) => ({
      rows: all
        ? [
            { accountId: 'personal', id: '00000000-0000-4000-8000-000000000041', name: 'Personal parcel', source: { id: 'p-archived-message', threadId: 'p-archived' }, outForDelivery: true, verdict: 'show' as const }
          ]
        : [
            { accountId: 'work', id: '00000000-0000-4000-8000-000000000040', name: 'Work parcel', source: { id: 'w-archived-message', threadId: 'w-archived' }, outForDelivery: false, verdict: 'show' as const }
          ],
      offer: null
    }))
  })
  state.reopen()
  await state.user.click(await screen.findByRole('button', { name: /Expected today Work parcel/ }))
  await waitFor(() => expect(shown()).toBe('Archived work parcel'))
  await waitFor(() => expect(document.activeElement?.closest('.thread-view')).toBeTruthy())
  // Right-click another Inbox row (w2) and choose Move to Trash: must target w2, never w-archived.
  const rowW2 = document.querySelector('[data-item="w2"]') as HTMLElement
  fireEvent.contextMenu(rowW2, { clientX: 40, clientY: 80 })
  await state.user.click(await screen.findByRole('menuitem', { name: /Move to Trash/ }))
  await waitFor(() =>
    expect(state.bridge.prepareAction).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'work', action: 'trash', threadIds: ['w2'] })
    )
  )
  // From All inboxes, open another account's archived delivery whose cached read settles after the account-switch frame.
  await state.user.keyboard('ga')
  await screen.findByRole('heading', { name: 'All inboxes' })
  await state.user.click(await screen.findByRole('button', { name: /Out for delivery Personal parcel/ }))
  await waitFor(() => expect(resolvePersonal).toBeTruthy())
  // Let the account-switch focusView frame run before the cached thread resolves.
  await wait(60)
  await act(async () => {
    resolvePersonal!(archivedPersonal)
  })
  await waitFor(() => expect(shown()).toBe('Archived personal parcel'))
  await waitFor(() => expect(document.activeElement?.closest('.thread-view')).toBeTruthy())
  await state.user.keyboard('s')
  await waitFor(() =>
    expect(state.bridge.prepareAction).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'personal', action: 'star', threadIds: ['p-archived'] })
    )
  )
}, 15000)

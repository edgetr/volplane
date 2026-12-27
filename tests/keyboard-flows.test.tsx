import { aiBridgeStub } from './ai-bridge-stub'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/renderer/App'
import { DISCARD_UNDO } from '../src/renderer/DraftDiscard'
import { defaultWorkflow } from '../src/shared/workflow'
import { noiseSource } from '../src/shared/noise'
import { DraftView } from '../src/shared/drafts'
import type { SendView } from '../src/shared/sends'
import type { UpdateStatus } from '../src/shared/updates'
import type { Bridge, MailBulk, MailOperation, Message, Row, Snapshot, Status } from '../src/shared/contracts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})
Range.prototype.getClientRects = () => [] as unknown as DOMRectList
Range.prototype.getBoundingClientRect = () => new DOMRect()
// The editor places the caret from a press's coordinates; jsdom has no layout to find them in.
document.elementFromPoint = () => null

const row = (id: string, fields: Partial<Row> = {}): Row => ({
  id,
  from: `${id} sender <${id}@example.test>`,
  subject: `${id} subject`,
  snippet: '',
  date: 0,
  unread: false,
  count: 1,
  attachment: false,
  labels: ['INBOX'],
  ...fields
})
const message = (threadId: string, fields: Partial<Message> = {}): Message => ({
  id: `${threadId}-message`,
  threadId,
  from: `${threadId} sender <${threadId}@example.test>`,
  to: 'owner@example.test',
  subject: `${threadId} subject`,
  date: 1,
  labels: ['INBOX'],
  text: 'body',
  html: '',
  attachments: [],
  ...fields
})
const draft = (id: string, fields: Partial<DraftView> = {}) =>
  DraftView.parse({
    id,
    accountId: 'flow-account',
    mode: 'new',
    threadId: null,
    inReplyTo: '',
    references: '',
    messageId: `<${id}@invalid>`,
    version: 0,
    revision: 0,
    fields: {
      from: 'owner@example.test',
      to: `${id}@example.test`,
      cc: '',
      bcc: '',
      subject: `${id} subject`,
      html: '<p></p>',
      text: '',
      format: 'rich',
      attachments: []
    },
    updatedAt: 1,
    providerDraftId: null,
    providerMessageId: null,
    syncedRevision: null,
    state: 'local',
    error: null,
    recoveries: [],
    ...fields
  })
// A confirmed, undoable action over these conversations, as main returns one.
const operation = (id: string, threadIds: string[], fields: Partial<MailOperation> = {}) =>
  ({
    id,
    accountId: 'flow-account',
    action: 'archive',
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
      delta: { add: [], remove: ['INBOX'] },
      state: 'reconciled',
      confirmedHistory: '7',
      error: null,
      undoable: true
    })),
    ...fields
  }) as MailOperation

type Options = {
  rows?: Row[]
  connection?: Status['connection']
  // No Google client on this install (a cache-only profile), which a development build imports.
  unconfigured?: boolean
  // No account on this computer at all: the first-run screen.
  signedOut?: boolean
  canModify?: boolean
  splits?: { id: string; name: string; rows: Row[] }[]
  overrides?: Partial<Record<keyof Bridge, unknown>>
}
function mount(options: Options = {}) {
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
  const connection = options.connection ?? 'connected'
  const rows = options.rows ?? ['r0', 'r1', 'r2', 'r3'].map((id) => row(id))
  const snapshot: Snapshot = {
    status: {
      connection,
      configured: !options.unconfigured,
      account: options.signedOut ? null : { id: 'flow-account', email: 'owner@example.test', name: 'Owner' },
      sync: 'idle',
      notice: null,
      lastSync: 1,
      hasMore: false,
      cachedCount: rows.length,
      canModify: options.canModify ?? connection === 'connected'
    },
    rows
  }
  const starred = rows.slice(0, 2).map((value) => ({ ...value, id: `star-${value.id}` }))
  const bridge = {
    ...aiBridgeStub,
    snapshot: vi.fn(async () => snapshot),
    onStatus: () => () => {},
    onDraft: () => () => {},
    onOpenDraft: () => () => {},
    onReaderShortcut: () => () => {},
    onMenuCommand: () => () => {},
    publishCommands: vi.fn(async () => null),
    labels: vi.fn(async () => []),
    operations: vi.fn(async () => []),
    mailbox: vi.fn(async ({ view }: { view: string }) => ({
      status: snapshot.status,
      rows: view === 'STARRED' ? starred : rows
    })),
    sends: vi.fn(async () => []),
    schedules: vi.fn(async () => []),
    drafts: vi.fn(async () => []),
    contactContext: vi.fn(async () => {
      throw new Error('isolated contact boundary')
    }),
    thread: vi.fn(async ({ id }: { id: string }) => ({ id, messages: [message(id)] })),
    refreshThread: vi.fn(async ({ id }: { id: string }) => ({ id, messages: [message(id)] })),
    bindReader: () => new Promise(() => {}),
    releaseReader: async () => null,
    measureMessage: async () => ({ height: 200 }),
    search: vi.fn(async (input: { requestId: string; query: string; source: string }) => ({
      accountId: 'flow-account',
      requestId: input.requestId,
      query: input.query,
      source: input.source,
      rows: rows.slice(0, 1),
      messageIds: [`${rows[0]!.id}-message`],
      nextPageToken: null,
      cachedMessages: rows.length,
      partialCache: true
    })),
    cancelSearch: async () => null,
    workflow: vi.fn(async () => {
      if (!options.splits) throw new Error('isolated workflow boundary')
      return {
        state: {
          revision: 1,
          splits: options.splits.map((split) => ({
            id: split.id,
            name: split.name,
            active: true,
            hidden: false
          })),
          contents: []
        },
        splits: options.splits.map((split) => ({
          id: split.id,
          rows: split.rows,
          count: split.rows.length,
          unread: 0
        }))
      }
    }),
    prepareAction: vi.fn().mockRejectedValue(new Error('isolated action boundary')),
    ...options.overrides
  }
  window.volplane = bridge as unknown as Bridge
  render(<App />)
  return { bridge, user: userEvent.setup(), snapshot }
}
const selectedRow = () =>
  document.querySelector<HTMLElement>('.mail-row.selected')?.getAttribute('data-thread')
const focusedRow = () => document.activeElement?.getAttribute('data-thread') ?? null
const frame = () =>
  act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))

it('the inbox header refreshes mail once, ignores repeat clicks and preserves selection', async () => {
  let finish!: () => void
  const refresh = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
  const { user, snapshot, bridge } = mount({ overrides: { refresh } })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('j')
  const button = within(screen.getByRole('banner')).getByRole('button', { name: 'Refresh inbox' }) as HTMLButtonElement
  await user.click(button)
  expect(refresh).toHaveBeenCalledExactlyOnceWith({})
  // It stays hoverable while it works (its tip says what runs), so it is marked, not disabled.
  expect(button.getAttribute('aria-disabled')).toBe('true')
  await user.click(button)
  expect(refresh).toHaveBeenCalledOnce()
  snapshot.rows = [row('new-mail'), ...snapshot.rows]
  snapshot.status.lastSync = 2
  await act(async () => finish())
  await waitFor(() => expect(button.getAttribute('aria-disabled')).toBe('false'))
  await waitFor(() => expect(document.querySelector('[data-thread="new-mail"]')).toBeTruthy())
  expect(selectedRow()).toBe('r1')
  expect(bridge.snapshot).toHaveBeenCalledTimes(2)
})

it('Noise correction Undo uses the acknowledged correction revision and surfaces a later-window conflict', async () => {
  const initial = defaultWorkflow()
  const saved = { ...initial, revision: 7, corrections: { r0: 'noise' as const }, correctionRevisions: { r0: 7 } }
  const correctSplit = vi.fn().mockResolvedValueOnce(saved).mockRejectedValueOnce(new Error('This conversation was sorted again. Reopen it and try again.'))
  const { user } = mount({ overrides: {
    workflow: vi.fn(async () => ({ state: initial, splits: [], cachedMessages: 4, cachedInboxThreads: 4, coverage: 'downloaded_inbox', overlap: true })),
    correctSplit
  } })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('{Enter}')
  await waitFor(() => expect(document.querySelector('.thread-view')).toBeTruthy())
  await user.click(within(document.querySelector('.thread-actions') as HTMLElement).getByRole('button', { name: /^More$/ }))
  await user.click(screen.getByRole('menuitem', { name: /^Move to Noise$/ }))
  await waitFor(() => expect(correctSplit).toHaveBeenCalledExactlyOnceWith({ accountId: 'flow-account', threadId: 'r0', classification: 'noise', expectedCorrectionRevision: 0, source: noiseSource({ id: 'r0', messages: [message('r0')] }) }))
  await user.click(within(screen.getByText('Conversation sorted').closest('.toast') as HTMLElement).getByRole('button', { name: /Undo/ }))
  await waitFor(() => expect(correctSplit).toHaveBeenLastCalledWith({ accountId: 'flow-account', threadId: 'r0', classification: 'default', expectedCorrectionRevision: 7, undo: true }))
  await screen.findByRole('alert')
})

it('opening unread mail journals read, then U marks it unread', async () => {
  const unread = row('r0', { unread: true, labels: ['INBOX', 'UNREAD'] })
  let labels = ['INBOX', 'UNREAD']
  let prepared: MailOperation
  const prepareAction = vi.fn(async ({ action }: { action: 'read' | 'unread' }) => {
    prepared = operation(`auto-${prepareAction.mock.calls.length}`, ['r0'], {
      action,
      items: [{ ...operation('template', ['r0']).items[0]!, before: labels,
        delta: action === 'read' ? { add: [], remove: ['UNREAD'] } : { add: ['UNREAD'], remove: [] } }]
    })
    return prepared
  })
  const { user, snapshot } = mount({
    rows: [unread],
    overrides: {
      thread: vi.fn(async () => ({ id: 'r0', messages: [message('r0', { labels })] })),
      refreshThread: vi.fn(async () => ({ id: 'r0', messages: [message('r0', { labels })] })),
      prepareAction,
      executeAction: vi.fn(async () => {
        labels = prepared.action === 'read' ? ['INBOX'] : ['INBOX', 'UNREAD']
        snapshot.rows = [row('r0', { labels, unread: labels.includes('UNREAD') })]
        return prepared
      })
    }
  })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  // Selection alone leaves it unread.
  expect(prepareAction).not.toHaveBeenCalled()
  await user.keyboard('{Enter}')
  await waitFor(() => expect(prepareAction).toHaveBeenCalledWith(
    expect.objectContaining({ action: 'read', threadIds: ['r0'] })
  ))
  await waitFor(() => expect(screen.getByRole('button', { name: /^Mark unread/ })).toBeTruthy())
  await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'))
  await user.keyboard('u')
  await waitFor(() => expect(prepareAction).toHaveBeenLastCalledWith(
    expect.objectContaining({ action: 'unread', threadIds: ['r0'] })
  ))
  expect(prepareAction.mock.calls.map(([input]) => input.action)).toEqual(['read', 'unread'])
})

it('an abandoned open never marks its late cached result read', async () => {
  let resolve!: (value: { id: string; messages: Message[] }) => void
  const { user, bridge } = mount({
    overrides: { thread: vi.fn(() => new Promise((done) => { resolve = done })) }
  })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('{Enter}')
  await user.keyboard('gi')
  await act(async () => resolve({ id: 'r0', messages: [message('r0', { labels: ['INBOX', 'UNREAD'] })] }))
  expect(bridge.prepareAction).not.toHaveBeenCalled()
  expect(document.querySelector('.thread-view')).toBeNull()
})

it('at launch and after G S, a filter or Inbox, the view’s selected row has focus, where the view was left', async () => {
  const { user } = mount()
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('j')
  expect(focusedRow()).toBe('r1')
  await user.keyboard('gs')
  await waitFor(() => expect(focusedRow()).toBe('star-r0'))
  expect(screen.getByRole('list', { name: 'Starred conversations' }).contains(document.activeElement)).toBe(true)
  await user.keyboard('{Enter}')
  const back = await screen.findByRole('button', { name: 'Back to list' })
  await user.click(back)
  expect(await screen.findByRole('list', { name: 'Starred conversations' })).toBeTruthy()
  // Back in the Inbox, on the row it was left on: each view keeps its place.
  await user.keyboard('gi')
  await waitFor(() => expect(focusedRow()).toBe('r1'))
  await user.keyboard('{Shift>}u{/Shift}')
  await frame()
  await user.keyboard('{Shift>}u{/Shift}')
  // Under Unread the read r1 left the list, so the selection moved to r0, and stays there.
  await waitFor(() => expect(focusedRow()).toBe('r0'))
})

it('an empty mailbox keeps a keyboard destination between the list, navigation and toolbar', async () => {
  const { user } = mount({
    overrides: {
      mailbox: vi.fn(async () => ({ status: { connection: 'connected' }, rows: [] }))
    }
  })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('gt')
  const empty = await screen.findByRole('heading', { name: 'Trash is empty' })
  await waitFor(() => expect(document.activeElement).toBe(empty))
  await user.keyboard('{ArrowLeft}')
  expect(document.activeElement?.closest('.sidebar')).toBeTruthy()
  await user.keyboard('{ArrowRight}')
  expect(document.activeElement).toBe(empty)
  await user.keyboard('{ArrowUp}')
  expect(document.activeElement?.closest('.topbar')).toBeTruthy()
  await user.keyboard('{ArrowDown}')
  expect(document.activeElement).toBe(empty)
  await user.keyboard('gi')
  await waitFor(() => expect(focusedRow()).toBe('r0'))
})

it('the Starred tab shows every starred conversation main lists, past 400', async () => {
  const many = Array.from({ length: 401 }, (_, index) =>
    row(`s${index}`, { labels: ['STARRED'], date: 1000 - index })
  )
  const { user } = mount({
    overrides: {
      mailbox: vi.fn(async () => ({ status: { connection: 'connected' }, rows: many }))
    }
  })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('gs')
  await waitFor(() => expect(focusedRow()).toBe('s0'))
  expect(document.querySelectorAll('.list-scroll [data-thread]')).toHaveLength(401)
  // 401 rendered rows take over 5 s on a slower Windows laptop under the full suite.
}, 20000)

// The navigation down the left edge; its labels open in place, in a narrow window too.
const navigation = () => screen.getByRole('complementary', { name: 'Navigation' })
const expanded = () => navigation().classList.contains('expanded')

it('the navigation opened from the palette gives focus back to the row on Escape', async () => {
  const { user } = mount()
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('j{Meta>}k{/Meta}')
  await screen.findByRole('dialog', { name: 'Volplane commands' })
  await user.keyboard('Navigation{Enter}')
  await waitFor(() => expect(navigation().contains(document.activeElement)).toBe(true))
  expect(expanded()).toBe(true)
  // Escape gives focus back; the labels stay open, as the user left them.
  await user.keyboard('{Escape}')
  await waitFor(() => expect(focusedRow()).toBe('r1'))
  expect(expanded()).toBe(true)
})

it('the navigation’s keys work while focus is in it, and mail keys stay out of it', async () => {
  const { user, bridge } = mount()
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  const open = async () => {
    await user.keyboard('{Shift>}{Meta>}m{/Meta}{/Shift}')
    await waitFor(() => expect(navigation().contains(document.activeElement)).toBe(true))
    expect(expanded()).toBe(true)
  }
  await open()
  await user.keyboard('gt')
  await waitFor(() =>
    expect(bridge.mailbox).toHaveBeenLastCalledWith({ accountId: 'flow-account', view: 'TRASH' })
  )
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  // A view chosen leaves the labels open in place.
  expect(expanded()).toBe(true)
  await user.keyboard('{Shift>}{Meta>}m{/Meta}{/Shift}')
  await waitFor(() => expect(expanded()).toBe(false))
  await open()
  await user.keyboard('e#')
  expect(bridge.prepareAction).not.toHaveBeenCalled()
  expect(expanded()).toBe(true)
  // ⇧⌘M again hides the labels and gives focus back.
  await user.keyboard('{Shift>}{Meta>}m{/Meta}{/Shift}')
  await waitFor(() => expect(expanded()).toBe(false))
  await waitFor(() => expect(focusedRow()).toBe('r0'))
})

it('the navigation opens and closes on a click, never on hover', async () => {
  const { user } = mount()
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  const toggle = within(navigation()).getByRole('button', { name: 'Navigation' })
  // Resting on or moving over the toggle and the icons opens nothing.
  fireEvent.pointerMove(toggle, { pointerType: 'mouse', clientX: 20, clientY: 60 })
  fireEvent.pointerEnter(toggle, { pointerType: 'mouse' })
  fireEvent.pointerMove(navigation(), { pointerType: 'mouse', clientX: 30, clientY: 200 })
  await new Promise((resolve) => setTimeout(resolve, 450))
  expect(expanded()).toBe(false)
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  // A click shows the labels in place, a narrow window too (nothing over the mail), and leaving it
  // doesn't close it.
  await user.click(toggle)
  expect(expanded()).toBe(true)
  expect(navigation().classList.contains('overlay')).toBe(false)
  expect(document.querySelector('.sidebar-scrim')).toBeNull()
  expect(within(navigation()).getByText('Starred')).toBeTruthy()
  fireEvent.pointerLeave(navigation(), { pointerType: 'mouse' })
  fireEvent.pointerMove(document.querySelector('.list-scroll')!, { pointerType: 'mouse', clientX: 600, clientY: 200 })
  expect(expanded()).toBe(true)
  // A view chosen there leaves it open; the toggle closes it.
  await user.click(within(navigation()).getByRole('button', { name: /^Trash/ }))
  await screen.findByRole('heading', { name: 'Trash' })
  expect(expanded()).toBe(true)
  await user.click(toggle)
  await waitFor(() => expect(expanded()).toBe(false))
})

it('Escape leaves the open navigation for where it was opened from, the labels staying open', async () => {
  const { user } = mount()
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  // From a row, after walking the navigation's list.
  await user.keyboard('j{Shift>}{Meta>}m{/Meta}{/Shift}')
  await waitFor(() => expect(navigation().contains(document.activeElement)).toBe(true))
  await user.keyboard('{ArrowDown}{ArrowDown}{ArrowUp}')
  expect(document.activeElement?.textContent).toMatch(/^Starred/)
  // Modified, Left does nothing here.
  await user.keyboard('{Shift>}{ArrowLeft}{/Shift}{Alt>}{ArrowLeft}{/Alt}')
  expect(expanded()).toBe(true)
  expect(document.activeElement?.textContent).toMatch(/^Starred/)
  await user.keyboard('{Escape}')
  await waitFor(() => expect(focusedRow()).toBe('r1'))
  expect(expanded()).toBe(true)
})

it('Left from a row enters the navigation at the view on screen, and Right returns to the row', async () => {
  const { user } = mount()
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('j{ArrowLeft}')
  expect(navigation().contains(document.activeElement)).toBe(true)
  expect(document.activeElement?.getAttribute('aria-current')).toBe('page')
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Inbox')
  // The collapsed navigation keeps its own keys: Down walks it, letters reach no mail.
  await user.keyboard('{ArrowDown}')
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Starred')
  await user.keyboard('{ArrowRight}')
  await waitFor(() => expect(focusedRow()).toBe('r1'))
  expect(expanded()).toBe(false)
})

it('Up from the first row enters the top bar at the view’s tab; arrows cross it and Down returns', async () => {
  const { user } = mount({
    splits: [{ id: 'split-important', name: 'Important', rows: [row('i0'), row('i1')] }]
  })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await screen.findByRole('button', { name: /^Important/ })
  const name = () =>
    document.activeElement?.getAttribute('aria-label') ??
    document.activeElement?.firstChild?.textContent
  await user.keyboard('j{ArrowUp}')
  expect(focusedRow()).toBe('r0')
  // A held Up stops at the first row.
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp', repeat: true })
  expect(focusedRow()).toBe('r0')
  // The whole Inbox has no tab (the navigation's Inbox is its way in): Up enters at the first split.
  await user.keyboard('{ArrowUp}')
  expect(name()).toBe('Important')
  await user.keyboard('{ArrowDown}')
  expect(focusedRow()).toBe('r0')
  // Enter on a tab opens its view, as a click does.
  await user.keyboard('{ArrowUp}{Enter}')
  await waitFor(() => expect(focusedRow()).toBe('i0'))
  // From the split, Up enters at its own tab; choosing it again goes back to the whole Inbox.
  await user.keyboard('{ArrowUp}')
  expect(name()).toBe('Important')
  await user.keyboard('{Enter}')
  await waitFor(() => expect(focusedRow()).toBe('r0'))
})

it('an update acknowledged in Settings remains visible in the drawer if its final event is missed', async () => {
  const initial: UpdateStatus = { current: '0.1.0', enabled: true, checking: false, checkedAt: null, update: { state: 'idle' } }
  const available: UpdateStatus = { ...initial, checkedAt: 1, update: { state: 'available', version: '0.2.0', notes: ['Faster search'] } }
  let latest = initial
  const { user, bridge } = mount({ overrides: {
    updateStatus: vi.fn(async () => latest),
    onUpdate: () => () => {},
    updateCheck: vi.fn(async () => { latest = available; return latest }),
    identities: async () => []
  } })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('{Meta>},{/Meta}')
  const settings = await screen.findByRole('dialog', { name: 'Settings' })
  await user.click(within(settings).getByRole('button', { name: 'Check for updates' }))
  await waitFor(() => expect(within(settings).getByText('0.2.0 is available')).toBeTruthy())
  await user.click(within(settings).getByRole('button', { name: 'Close settings' }))
  await user.keyboard('{Shift>}{Meta>}m{/Meta}{/Shift}')
  await waitFor(() => expect(expanded()).toBe(true))
  expect(within(navigation()).getByRole('button', { name: 'Download Volplane 0.2.0' })).toBeTruthy()
  expect(bridge.updateCheck).toHaveBeenCalledOnce()
})

it('a sidebar download acknowledged as ready stays restartable when revisited through Settings', async () => {
  const available: UpdateStatus = { current: '0.1.0', enabled: true, checking: false, checkedAt: 1,
    update: { state: 'available', version: '0.2.0', notes: ['Faster search'] } }
  const ready: UpdateStatus = { ...available, update: { state: 'ready', version: '0.2.0', notes: ['Faster search'], waiting: null } }
  let latest = available
  const { user, bridge } = mount({ overrides: {
    updateStatus: vi.fn(async () => latest), onUpdate: () => () => {},
    updateDownload: vi.fn(async () => { latest = ready; return latest }),
    updateInstall: vi.fn(async () => ready), identities: async () => []
  } })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('{Shift>}{Meta>}m{/Meta}{/Shift}')
  await waitFor(() => expect(expanded()).toBe(true))
  await user.click(within(navigation()).getByRole('button', { name: 'Download Volplane 0.2.0' }))
  await waitFor(() => expect(within(navigation()).getByRole('button', { name: 'Restart to update' })).toBeTruthy())
  await user.keyboard('{Escape}')
  fireEvent(window, new Event('focus'))
  await user.keyboard('{Meta>},{/Meta}')
  const settings = await screen.findByRole('dialog', { name: 'Settings' })
  await waitFor(() => expect(within(settings).getByText('0.2.0 is ready to install')).toBeTruthy())
  await user.click(within(settings).getByRole('button', { name: 'Restart to update' }))
  expect(bridge.updateInstall).toHaveBeenCalledOnce()
  expect(bridge.updateDownload).toHaveBeenCalledOnce()
})

it('/ while reading opens the search over the list, and Escape returns to the row read', async () => {
  const { user } = mount()
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('jj{Enter}')
  await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'))
  await user.keyboard('/')
  const field = await screen.findByRole('textbox', { name: 'Search mail' })
  await waitFor(() => expect(document.activeElement).toBe(field))
  expect(screen.queryByRole('heading', { level: 2, name: 'r2 subject' })).toBeNull()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(focusedRow()).toBe('r2'))
  expect(selectedRow()).toBe('r2')
})

it('Escape out of a search keeps the row selected before it, not the first', async () => {
  const { user, bridge } = mount()
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('jjj/')
  const field = await screen.findByRole('textbox', { name: 'Search mail' })
  await waitFor(() => expect(document.activeElement).toBe(field))
  await user.keyboard('notes{Enter}')
  await waitFor(() => expect(bridge.search).toHaveBeenCalled())
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('{Escape}')
  await waitFor(() => expect(focusedRow()).toBe('r3'))
})

it('a disconnected search goes to the local copy', async () => {
  const { user, bridge } = mount({ connection: 'disconnected' })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('/')
  await screen.findByRole('textbox', { name: 'Search mail' })
  await user.type(screen.getByRole('textbox', { name: 'Search mail' }), 'notes{Enter}')
  await waitFor(() =>
    expect(bridge.search).toHaveBeenCalledWith(expect.objectContaining({ source: 'cache' }))
  )
})

it('a connected search asks Gmail', async () => {
  const { user, bridge } = mount()
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('/')
  await user.type(await screen.findByRole('textbox', { name: 'Search mail' }), 'notes{Enter}')
  await waitFor(() =>
    expect(bridge.search).toHaveBeenCalledWith(expect.objectContaining({ source: 'gmail' }))
  )
})

it('G E runs the in:sent search rather than Archive, and Escape returns to the view', async () => {
  const { user, bridge } = mount()
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('jge')
  await waitFor(() =>
    expect(bridge.search).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: 'in:sent', source: 'gmail' })
    )
  )
  expect(bridge.prepareAction).not.toHaveBeenCalled()
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('{Escape}')
  await waitFor(() => expect(focusedRow()).toBe('r1'))
})

// A search that answers only when released, as Gmail does after a while.
const heldSearch = () => {
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const search = vi.fn(async (input: { requestId: string; query: string; source: string }) => {
    await gate
    return {
      accountId: 'flow-account',
      requestId: input.requestId,
      query: input.query,
      source: input.source,
      rows: [row('s0'), row('s1')],
      messageIds: ['s0-message', 's1-message'],
      nextPageToken: null,
      cachedMessages: 4,
      partialCache: true
    }
  })
  return { search, release: () => act(async () => release()) }
}

it('a search from its field leaves focus in Ask AI when it opened before the focus move ran', async () => {
  const held = heldSearch()
  const { user } = mount({ overrides: { search: held.search } })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('/')
  const field = await screen.findByRole('textbox', { name: 'Search mail' })
  await waitFor(() => expect(document.activeElement).toBe(field))
  await user.keyboard('notes{Enter}')
  await waitFor(() => expect(held.search).toHaveBeenCalled())
  const queued: FrameRequestCallback[] = []
  const frames = vi
    .spyOn(window, 'requestAnimationFrame')
    .mockImplementation((callback) => queued.push(callback))
  await held.release()
  await waitFor(() => expect(document.querySelector('[data-thread="s0"]')).toBeTruthy())
  frames.mockRestore()
  await user.keyboard('{Meta>}j{/Meta}')
  await waitFor(() =>
    expect(
      document.querySelector('.ask-panel[data-state="open"]')?.contains(document.activeElement)
    ).toBe(true)
  )
  const typing = document.activeElement
  act(() => queued.splice(0).forEach((callback) => callback(0)))
  await frame()
  expect(document.activeElement).toBe(typing)
})

it('Trash chosen with Enter in the palette leaves focus in a search begun while it loads', async () => {
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const rows = ['r0', 'r1'].map((id) => row(id))
  const { user } = mount({
    rows,
    overrides: {
      mailbox: vi.fn(async () => {
        await gate
        return { status: { connection: 'connected' }, rows: [row('t0')] }
      })
    }
  })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('{Meta>}k{/Meta}')
  await screen.findByRole('dialog', { name: 'Volplane commands' })
  await user.keyboard('Trash{Enter}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  await user.keyboard('/')
  const field = await screen.findByRole('textbox', { name: 'Search mail' })
  await waitFor(() => expect(document.activeElement).toBe(field))
  await user.keyboard('abc')
  await act(async () => release())
  await waitFor(() => expect(document.querySelector('[data-thread="t0"]')).toBeTruthy())
  await frame()
  await frame()
  expect(document.activeElement).toBe(field)
  expect((field as HTMLInputElement).value).toBe('abc')
})

it('⌘J opens Ask AI over an open composer and closing it returns to the composer', async () => {
  const { user } = mount({
    overrides: {
      createDraft: vi.fn(async () => draft('composing')),
      saveDraft: vi.fn(async (input: { id: string; revision: number }) => ({
        ...draft(input.id),
        revision: input.revision + 1
      })),
      releaseComposer: vi.fn(async () => null),
      onComposerCloseCancelled: () => () => {}
    }
  })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('c')
  const composer = await screen.findByRole('region', { name: 'Composer' })
  await waitFor(() => expect(composer.contains(document.activeElement)).toBe(true))
  const origin = document.activeElement
  await user.keyboard('{Meta>}j{/Meta}')
  const ask = await waitFor(() => {
    const panel = document.querySelector<HTMLElement>('.ask-panel[data-state="open"]')
    expect(panel?.contains(document.activeElement)).toBe(true)
    return panel!
  })
  expect(ask).toBeTruthy()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement).toBe(origin))
  expect(screen.getByRole('region', { name: 'Composer' })).toBeTruthy()
})

const composing = () => ({
  createDraft: vi.fn(async () => draft('composing')),
  saveDraft: vi.fn(async (input: { id: string; revision: number }) => ({
    ...draft(input.id),
    revision: input.revision + 1
  })),
  discardDraft: vi.fn(async () => null),
  releaseComposer: vi.fn(async () => null),
  onComposerCloseCancelled: () => () => {}
})

it('a double-click on New message opens one composer and makes one draft', async () => {
  const { bridge } = mount({ overrides: composing() })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  const button = screen.getAllByRole('button', { name: /New message/ })[0]!
  // Both clicks land before the first composer has rendered.
  fireEvent.click(button, { detail: 1 })
  fireEvent.click(button, { detail: 2 })
  await screen.findByRole('region', { name: 'Composer' })
  await frame()
  await frame()
  expect(bridge.createDraft).toHaveBeenCalledOnce()
  expect(screen.getAllByRole('region', { name: 'Composer' })).toHaveLength(1)
  // Closed, the next New message opens as usual.
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull())
  fireEvent.click(button, { detail: 1 })
  await screen.findByRole('region', { name: 'Composer' })
  expect(bridge.createDraft).toHaveBeenCalledTimes(2)
})

it('a click beside the floating composer closes it as Close does, not a drag out of it or a click closing its menu', async () => {
  const { user, bridge } = mount({ overrides: composing() })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('c')
  const composer = await screen.findByRole('region', { name: 'Composer' })
  const backdrop = document.querySelector<HTMLElement>('.compose-backdrop')!
  // A selection dragged from the composer out over the mail.
  const body = within(composer).getByRole('textbox', { name: 'Message body' })
  await user.pointer([
    { keys: '[MouseLeft>]', target: body },
    { target: backdrop },
    { keys: '[/MouseLeft]' }
  ])
  // A press beside it that ends in it.
  await user.pointer([
    { keys: '[MouseLeft>]', target: backdrop },
    { target: body },
    { keys: '[/MouseLeft]' }
  ])
  // A right click.
  await user.pointer({ keys: '[MouseRight]', target: backdrop })
  // Its More menu is open: the click closes the menu only.
  await user.click(within(composer).getByRole('button', { name: 'More' }))
  expect(screen.getByRole('menu')).toBeTruthy()
  await user.click(backdrop)
  expect(screen.queryByRole('menu')).toBeNull()
  await frame()
  expect(screen.getByRole('region', { name: 'Composer' })).toBe(composer)
  expect(bridge.releaseComposer).not.toHaveBeenCalled()
  await user.click(backdrop)
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull())
  // Closed as it was made, the draft made for it goes through the draft owner.
  expect(bridge.discardDraft).toHaveBeenCalledOnce()
  expect(bridge.releaseComposer).toHaveBeenCalledOnce()
  await waitFor(() => expect(focusedRow()).toBe('r0'))
})

it('a click beside a composer holding writing saves it first and keeps the draft', async () => {
  const bridge = composing()
  const { user } = mount({ overrides: bridge })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('c')
  const composer = await screen.findByRole('region', { name: 'Composer' })
  await user.click(within(composer).getByRole('textbox', { name: 'Message body' }))
  await user.keyboard('Hello')
  await user.click(document.querySelector<HTMLElement>('.compose-backdrop')!)
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull())
  expect(bridge.saveDraft).toHaveBeenCalled()
  expect(bridge.saveDraft.mock.invocationCallOrder.at(-1)!).toBeLessThan(
    bridge.releaseComposer.mock.invocationCallOrder[0]!
  )
  expect(bridge.discardDraft).not.toHaveBeenCalled()
})

it('with FileVault off, the sign-in screen says so and opens its settings', async () => {
  const openFileVault = vi.fn(async () => null)
  const { user } = mount({
    connection: 'disconnected',
    signedOut: true,
    rows: [],
    overrides: {
      diskEncryption: vi.fn(async () => ({ state: 'off' })),
      openFileVault,
      identities: async () => []
    }
  })
  expect(await screen.findByRole('button', { name: 'Sign in with Google' })).toBeTruthy()
  expect(await screen.findByText(/FileVault is off/)).toBeTruthy()
  await user.click(screen.getByRole('button', { name: 'Open FileVault Settings' }))
  expect(openFileVault).toHaveBeenCalledTimes(1)
})

it('with no account, the window is the first-run screen with one way to sign in', async () => {
  const connectAccount = vi.fn(() => new Promise(() => {}))
  const cancelAccountConnection = vi.fn(async () => null)
  const { user } = mount({
    connection: 'disconnected',
    signedOut: true,
    rows: [],
    overrides: { connectAccount, cancelAccountConnection, identities: async () => [] }
  })
  await user.click(await screen.findByRole('button', { name: 'Sign in with Google' }))
  expect(connectAccount).toHaveBeenCalledWith({ provider: 'gmail' })
  // No mail shell around it, and no second control for the same thing.
  expect(screen.queryByRole('button', { name: /Add account|Connect account/ })).toBeNull()
  expect(document.querySelector('.sidebar, .topbar')).toBeNull()
  await user.click(await screen.findByRole('button', { name: 'Cancel sign-in' }))
  expect(cancelAccountConnection).toHaveBeenCalledTimes(1)
})

it('Escape cancels the browser handoff and returns the keyboard to sign-in for a retry', async () => {
  let stop: () => void = () => {}
  const connectAccount = vi.fn(() => new Promise<never>((_, reject) => {
    stop = () => reject(new Error('Cancelled'))
  }))
  const cancelAccountConnection = vi.fn(async () => { stop(); return null })
  const { user } = mount({
    connection: 'disconnected',
    signedOut: true,
    rows: [],
    overrides: { connectAccount, cancelAccountConnection, identities: async () => [] }
  })
  const signIn = () => screen.findByRole('button', { name: 'Sign in with Google' })
  await user.click(await signIn())
  expect(document.activeElement).toBe(await screen.findByRole('button', { name: 'Cancel sign-in' }))
  await user.keyboard('{Escape}')
  expect(cancelAccountConnection).toHaveBeenCalledOnce()
  const retry = await signIn()
  expect(document.activeElement).toBe(retry)
  expect(screen.queryByRole('alert')).toBeNull()
  await user.keyboard('{Enter}')
  await waitFor(() => expect(connectAccount).toHaveBeenCalledTimes(2))
  await user.keyboard('{Escape}')
})

it('cancelling during account preparation never starts Google sign-in afterwards', async () => {
  let finish: () => void = () => {}
  const holdInput = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
  const connectAccount = vi.fn()
  const { user } = mount({
    connection: 'disconnected',
    signedOut: true,
    rows: [],
    overrides: { holdInput, connectAccount, cancelAccountConnection: async () => null }
  })
  await user.click(await screen.findByRole('button', { name: 'Sign in with Google' }))
  await waitFor(() => expect(holdInput).toHaveBeenCalled())
  await user.keyboard('{Escape}')
  finish()
  await screen.findByRole('button', { name: 'Sign in with Google' })
  expect(connectAccount).not.toHaveBeenCalled()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('with no embedded Google client, first run leads straight to personal setup', async () => {
  mount({ connection: 'setup', signedOut: true, unconfigured: true, rows: [], overrides: { identities: async () => [] } })
  const user = userEvent.setup()
  const setup = await screen.findByRole('button', { name: 'Set up a Google Cloud project' })
  await user.click(setup)
  expect(await screen.findByRole('button', { name: 'Open Google Cloud' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Sign in with Google' })).toBeNull()
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('dialog')).toBeNull()
  await waitFor(() => expect(document.activeElement).toBe(setup))
})

it('a signed-out account with an empty Inbox offers only Reconnect', async () => {
  mount({ connection: 'disconnected', rows: [], overrides: { identities: async () => [] } })
  expect(await screen.findByRole('button', { name: 'Reconnect' })).toBeTruthy()
  expect(screen.getAllByRole('button', { name: 'Reconnect' })).toHaveLength(1)
  expect(screen.queryByRole('button', { name: /Sign in with Google|Add account|Connect account/ })).toBeNull()
})

it('a sign-in that failed keeps Reconnect on screen', async () => {
  const connect = vi.fn(async () => { throw new Error('Sign-in declined') })
  const { user } = mount({ connection: 'error', rows: [], overrides: { identities: async () => [], connect } })
  expect(await screen.findAllByRole('button', { name: 'Reconnect' })).toHaveLength(1)
  // The one control asks main to connect; main picks the sign-in the account needs (account-ipc).
  await user.click(screen.getByRole('button', { name: 'Reconnect' }))
  await waitFor(() => expect(connect).toHaveBeenCalledWith({}))
})

it('⌘A, ⇧J/⇧K and ⇧-click select ranges; X past the cap says so', async () => {
  const rows = Array.from({ length: 105 }, (_, index) => row(`s${index}`))
  const { user } = mount({ rows })
  await waitFor(() => expect(focusedRow()).toBe('s0'))
  await user.keyboard('{Shift>}jj{/Shift}')
  expect(screen.getByText('3 selected')).toBeTruthy()
  expect(focusedRow()).toBe('s2')
  await user.keyboard('{Shift>}k{/Shift}')
  expect(screen.getByText('2 selected')).toBeTruthy()
  await user.keyboard('{Escape}')
  expect(screen.queryByText(/selected$/)).toBeNull()
  await user.keyboard('j')
  await user.click(screen.getByRole('button', { name: /s4 subject/ }))
  // A plain click opens; back to the list for the range.
  await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'))
  await user.keyboard('{Escape}')
  await waitFor(() => expect(focusedRow()).toBe('s4'))
  await user.keyboard('kkk')
  expect(focusedRow()).toBe('s1')
  await user.keyboard('{Shift>}')
  await user.click(screen.getByRole('button', { name: /s4 subject/ }))
  await user.keyboard('{/Shift}')
  expect(screen.getByText('4 selected')).toBeTruthy()
  expect(focusedRow()).toBe('s4')
  await user.keyboard('{Meta>}a{/Meta}')
  expect(screen.getByText('100 selected')).toBeTruthy()
  // 105 rows and many key presses: a slower machine needs more than the default 5 s.
}, 20_000)

// The batches main returns for a bulk action: one group, in order.
const bulkOf = (
  group: string,
  batches: { id: string; threads: string[]; fields?: Partial<MailOperation> }[],
  counts: Partial<MailBulk>
): MailBulk => ({
  group,
  operations: batches.map((batch, index) =>
    operation(batch.id, batch.threads, { group: { id: group, index }, ...batch.fields })
  ),
  conversations: 0,
  applied: 0,
  failed: 0,
  unsubmitted: 0,
  queued: 0,
  missing: 0,
  error: null,
  ...counts
})

it('a selection’s action runs in main as one bulk action, and Undo reverts it whole', async () => {
  const rows = Array.from({ length: 45 }, (_, index) => row(`b${index}`))
  const ids = rows.map((value) => value.id)
  const bulkAction = vi.fn(async () =>
    bulkOf(
      'group-1',
      [
        { id: 'op-1', threads: ids.slice(0, 20) },
        { id: 'op-2', threads: ids.slice(20, 40) },
        { id: 'op-3', threads: ids.slice(40) }
      ],
      { conversations: 45, applied: 45 }
    )
  )
  const undoAction = vi.fn(async ({ id }: { id: string }) =>
    bulkOf('undo-group', [{ id: `undo-${id}`, threads: ids.slice(0, 20), fields: { undoOf: 'op-1' } }], {
      conversations: 45,
      applied: 45
    })
  )
  const prepareAction = vi.fn()
  const { user } = mount({ rows, overrides: { bulkAction, undoAction, prepareAction } })
  await waitFor(() => expect(focusedRow()).toBe('b0'))
  await user.keyboard('{Meta>}a{/Meta}')
  expect(screen.getByText('45 selected')).toBeTruthy()
  await user.keyboard('e')
  await waitFor(() => expect(bulkAction).toHaveBeenCalledOnce())
  expect(bulkAction).toHaveBeenCalledWith({ accountId: 'flow-account', threadIds: ids, action: 'archive' })
  expect(prepareAction).not.toHaveBeenCalled()
  await screen.findByText('Marked 45 conversations done')
  await user.keyboard('z')
  // Main undoes every batch of the group from the newest.
  await waitFor(() => expect(undoAction).toHaveBeenCalledOnce())
  expect(undoAction).toHaveBeenCalledWith({ accountId: 'flow-account', id: 'op-3' })
})

it('a bulk action that stopped partway says exactly how far it got and keeps Undo for what it changed', async () => {
  const rows = Array.from({ length: 45 }, (_, index) => row(`c${index}`))
  const ids = rows.map((value) => value.id)
  const failed = operation('op-2', ids.slice(20, 40), { state: 'reconciled' })
  // The second batch: one message rejected, the rest of it never submitted.
  failed.items = failed.items.map((item, index) => ({
    ...item,
    state: index < 5 ? 'reconciled' : index === 5 ? 'failed' : 'queued',
    undoable: index < 5,
    confirmedHistory: index < 5 ? '7' : null
  }))
  const bulk = bulkOf('group-2', [{ id: 'op-1', threads: ids.slice(0, 20) }], {
    conversations: 45,
    applied: 25,
    failed: 1,
    unsubmitted: 19,
    error: 'Gmail rejected this action (HTTP 400).'
  })
  bulk.operations.push({ ...failed, group: { id: 'group-2', index: 1 } })
  const bulkAction = vi.fn(async () => bulk)
  const undoAction = vi.fn(async () =>
    bulkOf('undo-group', [{ id: 'undo-x', threads: ids.slice(0, 25), fields: { undoOf: 'op-1' } }], {
      conversations: 25,
      applied: 25
    })
  )
  const { user } = mount({ rows, overrides: { bulkAction, undoAction } })
  await waitFor(() => expect(focusedRow()).toBe('c0'))
  await user.keyboard('{Meta>}a{/Meta}e')
  await screen.findByText(
    'Marked 25 of 45 conversations done; 1 need review; 19 were not changed. Gmail rejected this action (HTTP 400).'
  )
  // The last batch failed, yet the changes before it stay undoable.
  await user.keyboard('z')
  await waitFor(() => expect(undoAction).toHaveBeenCalledWith({ accountId: 'flow-account', id: 'op-2' }))
})

it('after a restart, Undo of a bulk action’s newest batch still reverts the whole group', async () => {
  const ids = Array.from({ length: 25 }, (_, index) => `d${index}`)
  // The newest batch changed nothing; the one before it did.
  const newest = operation('op-2', ids.slice(20), { group: { id: 'group-3', index: 1 }, createdAt: 2 })
  newest.items = newest.items.map((item) => ({ ...item, state: 'failed', undoable: false, confirmedHistory: null }))
  const operations = vi.fn(async () => [
    newest,
    operation('op-1', ids.slice(0, 20), { group: { id: 'group-3', index: 0 } })
  ])
  const undoAction = vi.fn(async () =>
    bulkOf('undo-group', [{ id: 'undo-1', threads: ids.slice(0, 20), fields: { undoOf: 'op-1' } }], {
      conversations: 20,
      applied: 20
    })
  )
  const { user } = mount({ overrides: { operations, undoAction } })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await waitFor(() => expect(operations).toHaveBeenCalled())
  await user.keyboard('z')
  await waitFor(() => expect(undoAction).toHaveBeenCalledWith({ accountId: 'flow-account', id: 'op-2' }))
})

it('Undo stays available for a change Gmail confirmed without a history ID', async () => {
  const confirmed = operation('op-1', ['r0'], { createdAt: 2 })
  confirmed.items = confirmed.items.map((item) => ({
    ...item,
    confirmedResponse: true,
    confirmedHistory: null,
    undoable: false
  }))
  const operations = vi.fn(async () => [confirmed])
  const undoAction = vi.fn(async () =>
    bulkOf('undo-group', [{ id: 'undo-1', threads: ['r0'], fields: { undoOf: 'op-1' } }], {
      conversations: 1,
      applied: 1
    })
  )
  const { user } = mount({ overrides: { operations, undoAction } })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await waitFor(() => expect(operations).toHaveBeenCalled())
  await user.keyboard('z')
  await waitFor(() => expect(undoAction).toHaveBeenCalledWith({ accountId: 'flow-account', id: 'op-1' }))
})

it('an Undo Gmail refused in part says how many conversations it reverted, and Retry undoes the rest', async () => {
  const rows = Array.from({ length: 21 }, (_, index) => row(`u${index}`))
  const ids = rows.map((value) => value.id)
  const bulkAction = vi.fn(async () =>
    bulkOf(
      'group-4',
      [
        { id: 'op-1', threads: ids.slice(0, 20) },
        { id: 'op-2', threads: ids.slice(20) }
      ],
      { conversations: 21, applied: 21 }
    )
  )
  // The newest batch's one message was refused; the older batch of 20 was reverted.
  const partial = bulkOf(
    'undo-4',
    [
      { id: 'undo-op-2', threads: ids.slice(20), fields: { undoOf: 'op-2' } },
      { id: 'undo-op-1', threads: ids.slice(0, 20), fields: { undoOf: 'op-1' } }
    ],
    { conversations: 21, applied: 20, failed: 1, error: 'Gmail rejected this action (HTTP 400).' }
  )
  partial.operations[0]!.items = partial.operations[0]!.items.map((item) => ({
    ...item,
    state: 'failed',
    undoable: false,
    confirmedHistory: null,
    error: 'Gmail rejected this action (HTTP 400).'
  }))
  const undoAction = vi
    .fn()
    .mockResolvedValueOnce(partial)
    .mockResolvedValueOnce(
      bulkOf('undo-5', [{ id: 'undo-again', threads: ids.slice(20), fields: { undoOf: 'op-2' } }], {
        conversations: 21,
        applied: 21
      })
    )
  const { user } = mount({ rows, overrides: { bulkAction, undoAction } })
  await waitFor(() => expect(focusedRow()).toBe('u0'))
  await user.keyboard('{Meta>}a{/Meta}e')
  await screen.findByText('Marked 21 conversations done')
  await user.keyboard('z')
  await screen.findByText('Undid 20 of 21 conversations')
  expect(
    screen.getByText('Undid 20 of 21 conversations; 1 needs review. Gmail rejected this action (HTTP 400).')
  ).toBeTruthy()
  await user.click(screen.getByRole('button', { name: 'Retry failed' }))
  await waitFor(() => expect(undoAction).toHaveBeenCalledTimes(2))
  expect(undoAction).toHaveBeenLastCalledWith({ accountId: 'flow-account', id: 'op-1' })
  await screen.findByText('Undone')
  expect(screen.queryByRole('button', { name: 'Retry failed' })).toBeNull()
})

it('the optimistic toast offers Undo while the action is on its way', async () => {
  let finish: (value: MailOperation) => void = () => {}
  const { user } = mount({
    overrides: {
      prepareAction: vi.fn(async () => ({ id: 'slow' })),
      executeAction: vi.fn(() => new Promise<MailOperation>((resolve) => (finish = resolve)))
    }
  })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('e')
  const toast = await screen.findByText(/^Marked done/)
  expect(within(toast.closest('.toast')!).getByRole('button', { name: /Undo/ })).toBeTruthy()
  await act(async () => finish(operation('slow', ['r0'])))
})

// Starred and the Inbox share r0 and r1, and the Important split holds r0; every action stays on
// its way, so each list shows only its prediction.
function mountStarred() {
  const starredRows = [
    row('r0', { labels: ['INBOX', 'STARRED'] }),
    row('r1', { labels: ['INBOX', 'STARRED'] })
  ]
  const rows = [...starredRows, row('r2'), row('r3')]
  const mounted = mount({
    rows,
    splits: [{ id: 'split-important', name: 'Important', rows: [starredRows[0]!, rows[2]!] }],
    overrides: {
      mailbox: vi.fn(async ({ view }: { view: string }) => ({
        status: { connection: 'connected' },
        rows: view === 'STARRED' ? starredRows : []
      })),
      prepareAction: vi.fn(() => new Promise(() => {}))
    }
  })
  const listed = () =>
    screen
      .queryAllByRole('button', { name: /r\d subject/ })
      .filter((button) => button.matches('[data-thread]'))
      .map((button) => button.getAttribute('data-thread'))
  return { ...mounted, listed }
}

it('an action in Starred predicts the Inbox and each split by their own rules', async () => {
  const { user, bridge, listed } = mountStarred()
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await screen.findByRole('button', { name: /^Important/ })
  await user.keyboard('gs')
  await waitFor(() => expect(listed()).toEqual(['r0', 'r1']))
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  // Unstarred, r0 leaves Starred but stays in the Inbox and in Important.
  await user.keyboard('s')
  await waitFor(() => expect(listed()).toEqual(['r1']))
  expect(bridge.prepareAction).toHaveBeenCalledTimes(1)
  // Archived, r1 stays starred but leaves the Inbox.
  await waitFor(() => expect(focusedRow()).toBe('r1'))
  await user.keyboard('e')
  await frame()
  expect(listed()).toEqual(['r1'])
  await user.keyboard('gi')
  await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: 'Inbox' })).toBeTruthy())
  expect(listed()).toEqual(['r0', 'r2', 'r3'])
  await user.click(screen.getByRole('button', { name: /^Important/ }))
  await waitFor(() => expect(listed()).toEqual(['r0', 'r2']))
  // Back in Starred, the cached rows meet the same predictions.
  await user.keyboard('gs')
  await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: 'Starred' })).toBeTruthy())
  await waitFor(() => expect(listed()).toEqual(['r1']))
})

it('an action in the Inbox predicts Starred by its own rule', async () => {
  const { user, listed } = mountStarred()
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  // Unstarred in the Inbox, r0 stays there; archived there, r1 leaves it.
  await user.keyboard('s')
  await frame()
  expect(listed()).toEqual(['r0', 'r1', 'r2', 'r3'])
  await user.keyboard('j')
  expect(focusedRow()).toBe('r1')
  await user.keyboard('e')
  await waitFor(() => expect(listed()).toEqual(['r0', 'r2', 'r3']))
  // Starred has lost r0 and kept r1, though the cache still lists both.
  await user.keyboard('gs')
  await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: 'Starred' })).toBeTruthy())
  await waitFor(() => expect(listed()).toEqual(['r1']))
})

it('Trash and Spam take a conversation out of Starred though a sibling message was there already', async () => {
  // t0 has a message in Trash and p0 one in Spam beside the starred ones, so their rows carry it.
  const starredRows = [
    row('t0', { labels: ['INBOX', 'STARRED', 'TRASH'] }),
    row('p0', { labels: ['INBOX', 'STARRED', 'SPAM'] }),
    row('r2', { labels: ['INBOX', 'STARRED'] })
  ]
  const { user, bridge } = mount({
    overrides: {
      mailbox: vi.fn(async () => ({ status: { connection: 'connected' }, rows: starredRows })),
      prepareAction: vi.fn(() => new Promise(() => {}))
    }
  })
  const listed = () =>
    screen
      .queryAllByRole('button', { name: /subject/ })
      .filter((button) => button.matches('[data-thread]'))
      .map((button) => button.getAttribute('data-thread'))
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('gs')
  await waitFor(() => expect(focusedRow()).toBe('t0'))
  await user.keyboard('#')
  await waitFor(() => expect(listed()).toEqual(['p0', 'r2']))
  await waitFor(() => expect(focusedRow()).toBe('p0'))
  await user.keyboard('!')
  await waitFor(() => expect(listed()).toEqual(['r2']))
  await waitFor(() => expect(focusedRow()).toBe('r2'))
  // Each key acted on the conversation it was pressed on; the second waits behind the first.
  expect(bridge.prepareAction).toHaveBeenCalledTimes(1)
  expect(bridge.prepareAction).toHaveBeenCalledWith(
    expect.objectContaining({ threadIds: ['t0'], action: 'trash' })
  )
})

// The custom split Flagged holds the starred inbox conversations r0 and r1.
const flaggedSplit = {
  id: 'flagged',
  name: 'Flagged',
  kind: 'custom',
  from: '',
  subject: '',
  labels: ['STARRED'],
  attachment: false,
  active: true,
  hidden: false
}
function mountFlagged(overrides: Options['overrides']) {
  const flagged = [
    row('r0', { labels: ['INBOX', 'STARRED'] }),
    row('r1', { labels: ['INBOX', 'STARRED'] })
  ]
  const workflow = vi.fn(async () => ({
    state: { revision: 1, splits: [flaggedSplit], corrections: {}, signatureId: null, contents: [] },
    splits: [{ id: 'flagged', rows: flagged, count: 2, unread: 0 }]
  }))
  const mounted = mount({ rows: [...flagged, row('r2'), row('r3')], overrides: { workflow, ...overrides } })
  const listed = () =>
    screen
      .queryAllByRole('button', { name: /r\d subject/ })
      .filter((button) => button.matches('[data-thread]'))
      .map((button) => button.getAttribute('data-thread'))
  return { ...mounted, workflow, listed }
}

it('a failed action gives a custom split back its rows, keeping the actions still on their way', async () => {
  const rejects: ((error: Error) => void)[] = []
  const { user, workflow, listed } = mountFlagged({
    prepareAction: vi.fn(() => new Promise((_, reject) => rejects.push(reject)))
  })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await screen.findByRole('button', { name: /^Flagged/ })
  // Unstarred in the Inbox, r0 and r1 stay there and leave Flagged.
  await user.keyboard('s')
  await user.keyboard('j')
  await user.keyboard('s')
  await waitFor(() => expect(rejects).toHaveLength(1))
  await user.click(screen.getByRole('button', { name: /^Flagged/ }))
  await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: 'Flagged' })).toBeTruthy())
  expect(listed()).toEqual([])
  // Gmail can't take r0's (a conversation past the 200 messages one action holds): r0 is back
  // from the cache, and r1, still on its way, stays out.
  const loaded = workflow.mock.calls.length
  await act(async () => rejects[0]!(new Error('This conversation is too long for one action.')))
  await waitFor(() => expect(listed()).toEqual(['r0']))
  expect(workflow.mock.calls.length).toBeGreaterThan(loaded)
  await waitFor(() => expect(rejects).toHaveLength(2))
})

it('an Undo Gmail refuses gives the splits back their cached rows too', async () => {
  const undoAction = vi.fn().mockRejectedValue(new Error('Gmail rejected this action (HTTP 400).'))
  const { user, workflow, listed } = mountFlagged({
    prepareAction: vi.fn(async () => ({ id: 'archived' })),
    executeAction: vi.fn(async () => operation('archived', ['r0'])),
    undoAction
  })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await screen.findByRole('button', { name: /^Flagged/ })
  await user.keyboard('e')
  await screen.findByText(/^Marked done/)
  await waitFor(() => expect(focusedRow()).toBe('r1'))
  const loaded = workflow.mock.calls.length
  await user.keyboard('z')
  await waitFor(() => expect(undoAction).toHaveBeenCalledOnce())
  await waitFor(() => expect(workflow.mock.calls.length).toBeGreaterThan(loaded))
  await user.click(screen.getByRole('button', { name: /^Flagged/ }))
  await waitFor(() => expect(listed()).toEqual(['r0', 'r1']))
})

it('a draft discarded from its menu leaves the list with Undo, which outlasts the list closing', async () => {
  const discardDraft = vi.fn(async () => draft('d1', { state: 'discarded' }))
  const { user } = mount({
    overrides: {
      drafts: vi.fn(async () => [draft('d1'), draft('d2')]),
      discardDraft
    }
  })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('gd')
  const dialog = await screen.findByRole('dialog', { name: 'Drafts' })
  const first = within(dialog).getByRole('button', { name: /d1 subject/ })
  await waitFor(() => expect(document.activeElement).toBe(first))
  await user.keyboard('{Shift>}{F10}{/Shift}')
  const menu = await screen.findByRole('menu', { name: 'Draft actions' })
  await user.click(within(menu).getByRole('menuitem', { name: 'Discard' }))
  expect(within(dialog).queryByRole('button', { name: /d1 subject/ })).toBeNull()
  await waitFor(() =>
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: /d2 subject/ }))
  )
  await user.click(within(dialog).getByRole('button', { name: 'Undo' }))
  expect(within(dialog).getByRole('button', { name: /d1 subject/ })).toBeTruthy()
  expect(discardDraft).not.toHaveBeenCalled()
  within(dialog)
    .getByRole('button', { name: /d1 subject/ })
    .focus()
  // The Undo period is the composer's: it runs out in full, whether or not the list is open.
  const due: (() => void)[] = []
  const later = globalThis.setTimeout
  const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    callback: () => void,
    ms?: number
  ) => {
    if (ms === DISCARD_UNDO) {
      due.push(callback)
      return 0
    }
    return later(callback, ms)
  }) as typeof setTimeout)
  try {
    await user.keyboard('{Shift>}{F10}{/Shift}')
    await user.click(
      within(await screen.findByRole('menu', { name: 'Draft actions' })).getByRole('menuitem', {
        name: 'Discard'
      })
    )
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Drafts' })).toBeNull())
    expect(discardDraft).not.toHaveBeenCalled()
    expect(screen.getByText('Draft discarded')).toBeTruthy()
    // Reopened within the Undo, the list leaves d1 out, and Undo brings it back there.
    await user.keyboard('gd')
    const again = await screen.findByRole('dialog', { name: 'Drafts' })
    expect(within(again).queryByRole('button', { name: /d1 subject/ })).toBeNull()
    await user.click(within(again).getByRole('button', { name: 'Undo' }))
    expect(within(again).getByRole('button', { name: /d1 subject/ })).toBeTruthy()
    within(again)
      .getByRole('button', { name: /d1 subject/ })
      .focus()
    await user.keyboard('{Shift>}{F10}{/Shift}')
    await user.click(
      within(await screen.findByRole('menu', { name: 'Draft actions' })).getByRole('menuitem', {
        name: 'Discard'
      })
    )
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Drafts' })).toBeNull())
    act(() => due.splice(0).forEach((callback) => callback()))
    await waitFor(() =>
      expect(discardDraft).toHaveBeenCalledWith({ accountId: 'flow-account', id: 'd1', revision: 0 })
    )
  } finally {
    timers.mockRestore()
  }
})

const send = (id: string, fields: Partial<SendView>): SendView =>
  ({
    id,
    accountId: 'flow-account',
    draftId: `draft-${id}`,
    scheduleId: null,
    scheduleGeneration: null,
    revision: 1,
    messageId: `<${id}@invalid>`,
    sha256: 'a'.repeat(64),
    subject: `${id} subject`,
    to: 'ada@example.test',
    createdAt: new Date(2026, 9, 18, 9, 5).getTime(),
    deadline: 0,
    state: 'accepted',
    attempts: 1,
    priorUncertain: false,
    history: [],
    attemptedAt: 1,
    checkedAt: null,
    providerMessageId: null,
    providerThreadId: null,
    providerRfcMessageId: null,
    confirmation: null,
    matchingMessageIds: [],
    identityConflict: false,
    threadId: null,
    archive: 'none',
    archiveOperationId: null,
    archiveMessageIds: [],
    draftCleanup: 'none',
    error: null,
    archiveError: null,
    cleanupError: null,
    paused: false,
    ...fields
  }) as SendView

it('Outbox lists sends needing a decision first, and Enter edits a cancelled one', async () => {
  const showDraft = vi.fn(() => new Promise(() => {}))
  const sends = [
    send('sent', { providerThreadId: 'r1' }),
    send('cancelled', {
      state: 'cancelled',
      error: 'Not sent. The draft is ready to edit.'
    }),
    send('unsure', { state: 'uncertain' })
  ]
  const { user } = mount({
    overrides: {
      sends: vi.fn(async () => sends),
      drafts: vi.fn(async () => [draft('draft-cancelled')]),
      showDraft
    }
  })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('{Meta>}k{/Meta}')
  await screen.findByRole('dialog', { name: 'Volplane commands' })
  await user.keyboard('Outbox{Enter}')
  const dialog = await screen.findByRole('dialog', { name: 'Outbox' })
  const items = await waitFor(() => {
    const found = [...dialog.querySelectorAll<HTMLElement>('[data-list-item]')]
    expect(found).toHaveLength(3)
    return found
  })
  expect(items.map((item) => item.getAttribute('aria-label'))).toEqual([
    'unsure subject',
    'sent subject',
    'cancelled subject'
  ])
  await waitFor(() => expect(document.activeElement).toBe(items[0]))
  await user.keyboard('{End}')
  await waitFor(() => expect(within(items[2]!).getByRole('button', { name: 'Edit draft' })).toBeTruthy())
  expect(document.activeElement).toBe(items[2])
  await user.keyboard('{Enter}')
  expect(showDraft).toHaveBeenCalledWith({ accountId: 'flow-account', id: 'draft-cancelled' })
})

it('a successful toast expires even when an older operation needs review', async () => {
  const old = operation('old-review', ['r3'], { state: 'uncertain' })
  const applied = operation('new-archive', ['r0'])
  const { bridge } = mount({ overrides: {
    operations: vi.fn(async () => [old]),
    prepareAction: vi.fn(async () => applied), executeAction: vi.fn(async () => applied)
  } })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'e' }) })
  expect(screen.getByText(/^Marked done/)).toBeTruthy()
  await act(async () => { await vi.advanceTimersByTimeAsync(3100) })
  expect(screen.queryByText(/^Marked done/)).toBeNull()
  vi.useRealTimers()
  // Dismissing a toast never deletes the journal or its keyboard Undo.
  expect((bridge.publishCommands as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0].commands.find((value: { id: string }) => value.id === 'undo')?.enabled).toBe(true)
})

it('an action toast waits under the pointer, then goes after 3 seconds', async () => {
  const applied = operation('new-archive', ['r0'])
  mount({ overrides: { prepareAction: vi.fn(async () => applied), executeAction: vi.fn(async () => applied) } })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'e' }) })
    const toast = screen.getByText(/^Marked done/).closest('.toast') as HTMLElement
    await act(async () => { await vi.advanceTimersByTimeAsync(2900) })
    expect(screen.getByText(/^Marked done/)).toBeTruthy()
    fireEvent.pointerEnter(toast)
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
    expect(screen.getByText(/^Marked done/)).toBeTruthy()
    fireEvent.pointerLeave(toast)
    await act(async () => { await vi.advanceTimersByTimeAsync(2900) })
    expect(screen.getByText(/^Marked done/)).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(screen.queryByText(/^Marked done/)).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('a toast for an action that needs the user stays until it is dismissed', async () => {
  const unsure = operation('unsure', ['r0'], { state: 'uncertain' })
  unsure.items = unsure.items.map((item) => ({ ...item, state: 'uncertain', confirmedHistory: null, undoable: false }))
  mount({ overrides: { prepareAction: vi.fn(async () => unsure), executeAction: vi.fn(async () => unsure) } })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'e' }) })
    expect(screen.getByText('Mark done uncertain')).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(screen.getByText('Mark done uncertain')).toBeTruthy()
  } finally {
    vi.useRealTimers()
  }
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(screen.queryByText('Mark done uncertain')).toBeNull()
})

// Archives made one after another, each confirmed as prepared; Undo answers as main does, with a
// compensation for every batch of the action, each bound to its action.
function mountSteps(journal: MailOperation[] = []) {
  const known = new Map(journal.map((value) => [value.id, value]))
  let count = 0
  const prepareAction = vi.fn(async ({ threadIds }: { threadIds: string[] }) => {
    const value = operation(`op-${++count}`, threadIds, { createdAt: 10 + count })
    known.set(value.id, value)
    return value
  })
  const undoAction = vi.fn(async ({ id }: { accountId: string; id: string }) => {
    const original = known.get(id)!
    const batches = original.group
      ? [...known.values()].filter((value) => value.group?.id === original.group!.id)
      : [original]
    return bulkOf(
      `undo-of-${id}`,
      batches
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((batch) => ({
          id: `undo-${batch.id}`,
          threads: batch.inboxThreadIds,
          fields: { undoOf: batch.id, action: 'inbox' as const, createdAt: 100 }
        })),
      { conversations: 1, applied: 1 }
    )
  })
  const mounted = mount({
    overrides: {
      prepareAction,
      executeAction: vi.fn(async ({ id }: { id: string }) => known.get(id)!),
      undoAction,
      operations: vi.fn(async () => journal)
    }
  })
  return { ...mounted, prepareAction, undoAction }
}
const undone = (undoAction: ReturnType<typeof mountSteps>['undoAction']) =>
  undoAction.mock.calls.map(([input]) => input.id)

it('Z steps back through the actions one at a time, and an Undo is never undone', async () => {
  const { user, prepareAction, undoAction } = mountSteps()
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  for (const n of [1, 2, 3]) {
    await user.keyboard('e')
    await waitFor(() => expect(prepareAction).toHaveBeenCalledTimes(n))
  }
  expect(prepareAction.mock.calls.map(([input]) => input.threadIds)).toEqual([['r0'], ['r1'], ['r2']])
  // Pressed at once, each Z waits for the one before it and takes the next action back.
  await user.keyboard('zzz')
  await waitFor(() => expect(undoAction).toHaveBeenCalledTimes(3))
  expect(undone(undoAction)).toEqual(['op-3', 'op-2', 'op-1'])
  expect(undoAction.mock.calls.every(([input]) => input.accountId === 'flow-account')).toBe(true)
  // Nothing is left but the Undos themselves, which Z leaves alone.
  await screen.findByRole('button', { name: 'Dismiss' })
  await user.keyboard('z')
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)) })
  expect(undoAction).toHaveBeenCalledTimes(3)
})

it('after Z the toast says Undone and offers Undo only for the action before it', async () => {
  const { user, prepareAction, undoAction } = mountSteps()
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  for (const n of [1, 2]) {
    await user.keyboard('e')
    await waitFor(() => expect(prepareAction).toHaveBeenCalledTimes(n))
  }
  await user.keyboard('z')
  await waitFor(() => expect(undoAction).toHaveBeenCalledTimes(1))
  // The settled toast (it has Dismiss; the placeholder while Undo runs has not).
  await screen.findByRole('button', { name: 'Dismiss' })
  const toast = screen.getByText('Undone').closest('.toast') as HTMLElement
  await user.click(within(toast).getByRole('button', { name: /Undo/ }))
  await waitFor(() => expect(undoAction).toHaveBeenCalledTimes(2))
  expect(undone(undoAction)).toEqual(['op-2', 'op-1'])
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Dismiss' })).toHaveLength(1))
  await waitFor(() =>
    expect(within(screen.getByText('Undone').closest('.toast') as HTMLElement).queryByRole('button', { name: /Undo/ })).toBeNull()
  )
})

it('the history is the journal: after a reload Z skips an Undo, what it reverted, a silent read, automatic cleanup and an action with nothing to undo', async () => {
  const done = (id: string, thread: string, createdAt: number, fields: Partial<MailOperation> = {}) =>
    operation(id, [thread], { createdAt, ...fields })
  const refused = done('op-refused', 'r3', 2, { state: 'confirmed' })
  refused.items = refused.items.map((item) => ({
    ...item,
    state: 'failed',
    confirmedHistory: null,
    undoable: false,
    error: 'Gmail rejected this action (HTTP 400).'
  }))
  const { user, undoAction, bridge } = mountSteps([
    done('op-read', 'r3', 9, { action: 'read', silent: true }),
    done('op-cleanup', 'r3', 8, { action: 'trash', automatic: true }),
    done('undo-c', 'r2', 5, { undoOf: 'op-c', action: 'inbox' }),
    done('op-c', 'r2', 4, { undoneBy: 'undo-c' }),
    done('op-b', 'r1', 3),
    refused,
    done('op-a', 'r0', 1)
  ])
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await waitFor(() => expect(bridge.operations).toHaveBeenCalled())
  await user.keyboard('z')
  await waitFor(() => expect(undoAction).toHaveBeenCalledTimes(1))
  await user.keyboard('z')
  await waitFor(() => expect(undoAction).toHaveBeenCalledTimes(2))
  expect(undone(undoAction)).toEqual(['op-b', 'op-a'])
  await user.keyboard('z')
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)) })
  expect(undoAction).toHaveBeenCalledTimes(2)
})

it('a bulk action is one step: Z undoes all its batches together, once', async () => {
  const batch = (id: string, thread: string, createdAt: number, index: number) =>
    operation(id, [thread], { createdAt, group: { id: 'group-x', index } })
  const { user, undoAction, bridge } = mountSteps([
    operation('op-single', ['r3'], { createdAt: 5 }),
    batch('op-x2', 'r2', 4, 1),
    batch('op-x1', 'r1', 3, 0)
  ])
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await waitFor(() => expect(bridge.operations).toHaveBeenCalled())
  await user.keyboard('z')
  await waitFor(() => expect(undoAction).toHaveBeenCalledTimes(1))
  await user.keyboard('z')
  await waitFor(() => expect(undoAction).toHaveBeenCalledTimes(2))
  expect(undone(undoAction)).toEqual(['op-single', 'op-x2'])
  await user.keyboard('z')
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)) })
  expect(undoAction).toHaveBeenCalledTimes(2)
})

// A read by opening is silent (no Undo of its own): marking the conversation unread by hand is
// what must hold against the opening's late refresh.
it('marking unread by hand survives a late opening refresh',async()=>{
let labels=['INBOX','UNREAD'];let completeRefresh!:(value:{id:string;messages:Message[]})=>void;let prepared:MailOperation;let snapshotRef:Snapshot;
const update=()=>{snapshotRef.rows=[row('r0',{labels,unread:labels.includes('UNREAD')})]};
const prepareAction=vi.fn(async({action}:{action:'read'|'unread'})=>{prepared=operation('auto-'+prepareAction.mock.calls.length,['r0'],{action,items:[{...operation('template',['r0']).items[0]!,before:labels,delta:action==='read'?{add:[],remove:['UNREAD']}:{add:['UNREAD'],remove:[]}}]});return prepared});
const undoAction=vi.fn(async()=>{labels=['INBOX','UNREAD'];update();return {group:null,operations:[operation('undo-auto',['r0'],{action:'read',undoOf:'auto-1',items:[{...operation('template',['r0']).items[0]!,before:['INBOX'],delta:{add:['UNREAD'],remove:[]}}]})],conversations:1,applied:1,failed:0,unsubmitted:0,queued:0,missing:0,error:null}});
const {user,snapshot,bridge}=mount({rows:[row('r0',{labels,unread:true})],overrides:{thread:vi.fn(async()=>({id:'r0',messages:[message('r0',{labels})]})),refreshThread:vi.fn(()=>new Promise(resolve=>{completeRefresh=resolve})),prepareAction,executeAction:vi.fn(async()=>{labels=prepared.action==='read'?['INBOX']:['INBOX','UNREAD'];update();return prepared}),undoAction}});snapshotRef=snapshot;
await waitFor(()=>expect(focusedRow()).toBe('r0'));await user.keyboard('{Enter}');await waitFor(()=>expect(bridge.refreshThread).toHaveBeenCalledOnce());await waitFor(()=>expect(screen.getByRole('button',{name:/^Mark unread/})).toBeTruthy());await waitFor(()=>expect(document.activeElement?.tagName).toBe('H2'));
await user.keyboard('u');await waitFor(()=>expect(prepareAction).toHaveBeenCalledTimes(2));await waitFor(()=>expect(screen.getByRole('button',{name:/^Mark read/})).toBeTruthy());
await act(async()=>completeRefresh({id:'r0',messages:[message('r0',{labels})]}));
await act(async()=>{await new Promise(resolve=>setTimeout(resolve,60))});
expect(prepareAction.mock.calls.map(([i])=>i.action)).toEqual(['read','unread']);expect(labels).toEqual(['INBOX','UNREAD']);expect(undoAction).not.toHaveBeenCalled();
});

it('Tab steps through the split strip only: the whole Inbox, then each split, and nothing outside the Inbox', async () => {
  const { user, bridge } = mount({
    splits: [{ id: 'split-important', name: 'Important', rows: [row('i0'), row('i1')] }]
  })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  const tab = await screen.findByRole('button', { name: /^Important/ })
  const reveal = vi.fn()
  tab.scrollIntoView = reveal
  await user.keyboard('{Tab}')
  await waitFor(() => expect(focusedRow()).toBe('i0'))
  expect(reveal).toHaveBeenCalledWith(expect.objectContaining({ inline: 'nearest' }))
  // Past the last split it comes back to the whole Inbox, never to Starred.
  await user.keyboard('{Tab}')
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  expect(bridge.mailbox).not.toHaveBeenCalledWith(expect.objectContaining({ view: 'STARRED' }))
  // In Trash there is no strip: Tab changes no view.
  await user.keyboard('gt')
  const mailbox = bridge.mailbox as unknown as ReturnType<typeof vi.fn>
  await waitFor(() => expect(mailbox).toHaveBeenLastCalledWith(expect.objectContaining({ view: 'TRASH' })))
  const calls = mailbox.mock.calls.length
  await user.keyboard('{Tab}')
  expect(mailbox.mock.calls.length).toBe(calls)
  expect(screen.queryByRole('button', { name: /^Important/ })).toBeNull()
})

it('a split chosen under the Unread filter reads the Inbox again without it, and the open search field has no strip for Tab', async () => {
  const { user, bridge } = mount({
    splits: [{ id: 'split-important', name: 'Important', rows: [row('i0'), row('i1')] }]
  })
  const snapshot = bridge.snapshot as unknown as ReturnType<typeof vi.fn>
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await screen.findByRole('button', { name: /^Important/ })
  await user.keyboard('{Shift>}u{/Shift}')
  await waitFor(() => expect(snapshot).toHaveBeenLastCalledWith(expect.objectContaining({ unread: true })))
  // Into the split (which clears the filter): the Inbox is read again without it at once.
  await user.keyboard('{Tab}')
  await waitFor(() => expect(focusedRow()).toBe('i0'))
  await waitFor(() => expect(snapshot.mock.calls.at(-1)?.[0]).not.toHaveProperty('unread'))
  // With the search field open the strip is gone, and Tab is not the split command.
  await user.keyboard('/')
  await waitFor(() => expect(screen.queryByRole('button', { name: /^Important/ })).toBeNull())
  await user.keyboard('x')
  act(() => document.querySelector<HTMLElement>('[data-thread="i0"]')!.focus())
  await user.keyboard('{Tab}')
  await settleTurns()
  // Still the split with its search waiting: Tab moved no view.
  expect(document.querySelector('[data-thread="i0"]')).toBeTruthy()
  expect(document.querySelector('[data-thread="r0"]')).toBeNull()
})
const settleTurns = async () => {
  for (let turn = 0; turn < 10; turn++) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
}

it('Starred, read slowly, comes back on the row it was left on', async () => {
  const starredRows = [row('s0', { labels: ['STARRED'] }), row('s1', { labels: ['STARRED'] }), row('s2', { labels: ['STARRED'] })]
  const { user } = mount({
    overrides: {
      mailbox: vi.fn(async ({ view }: { view: string }) => {
        await new Promise((resolve) => setTimeout(resolve, 40))
        return { status: { connection: 'connected' }, rows: view === 'STARRED' ? starredRows : [] }
      })
    }
  })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('gs')
  await waitFor(() => expect(focusedRow()).toBe('s0'))
  await user.keyboard('j')
  expect(focusedRow()).toBe('s1')
  await user.keyboard('gi')
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('gs')
  await waitFor(() => expect(focusedRow()).toBe('s1'))
})

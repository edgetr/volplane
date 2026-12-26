import { aiBridgeStub, disconnectedAi } from './ai-bridge-stub'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/renderer/App'
import {
  commandForKey,
  createCommands,
  MAIL_COMMAND_IDS,
  readerShortcut
} from '../src/shared/commands'
import {
  type Bridge,
  type Snapshot,
  type Status,
  type MailOperation
} from '../src/shared/contracts'

afterEach(cleanup)
const handlers = Object.fromEntries(
  MAIL_COMMAND_IDS.map((id) => [id, vi.fn()])
) as unknown as Parameters<typeof createCommands>[1]
it('mail commands defer to typing, native text undo, IME and already handled events across logical layouts', () => {
  const commands = createCommands(
    {
      connected: true,
      busy: false,
      hasRows: true,
      reading: true,
      hasMessage: true,
      hasResources: true,
      hasAccount: true
    },
    handlers
  )
  const input = document.createElement('textarea')
  document.body.append(input)
  const letter = new KeyboardEvent('keydown', { key: 'r', bubbles: true })
  input.dispatchEvent(letter)
  expect(commandForKey(commands, letter)).toBeUndefined()
  const globalPalette = new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true })
  input.dispatchEvent(globalPalette)
  expect(commandForKey(commands, globalPalette)?.id).toBe('palette')
  const nativeUndo = new KeyboardEvent('keydown', { key: 'z', metaKey: true })
  expect(commandForKey(commands, nativeUndo)).toBeUndefined()
  expect(
    commandForKey(commands, new KeyboardEvent('keydown', { key: 'r', isComposing: true }))
  ).toBeUndefined()
  expect(
    commandForKey(commands, new KeyboardEvent('keydown', { key: 'Process', keyCode: 229 }))
  ).toBeUndefined()
  expect(
    commandForKey(commands, new KeyboardEvent('keydown', { key: 'ş', code: 'KeyR' }))
  ).toBeUndefined()
  expect(
    commandForKey(commands, new KeyboardEvent('keydown', { key: 'n', code: 'KeyN' }))?.id
  ).toBe('nextMessage')
  const handled = new KeyboardEvent('keydown', { key: 'r', cancelable: true })
  handled.preventDefault()
  expect(commandForKey(commands, handled)).toBeUndefined()
  input.remove()
})
it('scroll keys belong to the reader, repeat while held, and leave Shift+arrows and typing alone', () => {
  const context = {
    connected: true,
    busy: false,
    hasRows: true,
    reading: true,
    hasMessage: true,
    hasAccount: true
  }
  const reading = createCommands(context, handlers)
  const key = (init: KeyboardEventInit, commands = reading) =>
    commandForKey(commands, new KeyboardEvent('keydown', init))?.id
  expect(key({ key: 'ArrowDown' })).toBe('scrollDown')
  expect(key({ key: 'ArrowUp' })).toBe('scrollUp')
  expect(key({ key: ' ' })).toBe('pageDown')
  expect(key({ key: ' ', shiftKey: true })).toBe('pageUp')
  expect(key({ key: 'ArrowUp', metaKey: true })).toBe('scrollTop')
  expect(key({ key: 'ArrowDown', metaKey: true })).toBe('scrollBottom')
  expect(key({ key: 'ArrowDown', repeat: true })).toBe('scrollDown')
  expect(key({ key: 'n', repeat: true })).toBeUndefined()
  expect(key({ key: 'ArrowDown', shiftKey: true })).toBeUndefined()
  expect(key({ key: 'ArrowUp', metaKey: true, shiftKey: true })).toBeUndefined()
  // Keys from inside the message body map the same way.
  const plain = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }
  expect(readerShortcut({ ...plain, key: 'ArrowDown', metaKey: true })).toBe('scrollBottom')
  // The inbox keeps its arrows for the selection.
  const inbox = createCommands({ ...context, reading: false }, handlers)
  expect(key({ key: 'ArrowDown' }, inbox)).toBe('next')
  expect(key({ key: ' ' }, inbox)).toBeUndefined()
  const input = document.createElement('textarea')
  document.body.append(input)
  for (const init of [{ key: ' ' }, { key: 'ArrowDown' }, { key: 'End' }]) {
    const typed = new KeyboardEvent('keydown', { ...init, bubbles: true })
    input.dispatchEvent(typed)
    expect(commandForKey(reading, typed)).toBeUndefined()
  }
  input.remove()
})
it('enabled state follows the context: list ends, filters, the composer, the connection and a pending action', () => {
  const base = {
    connected: true,
    busy: false,
    hasRows: true,
    reading: false,
    hasAccount: true,
    signedIn: true,
    canModify: true,
    hasTarget: true,
    singleTarget: true
  }
  const enabled = (context: Partial<typeof base> & Record<string, unknown>, id: string) =>
    createCommands({ ...base, ...context }, handlers).find((command) => command.id === id)!
      .enabled
  expect(enabled({ hasNext: false }, 'next')).toBe(false)
  expect(enabled({ hasNext: true }, 'next')).toBe(true)
  expect(enabled({ hasPrevious: false }, 'previous')).toBe(false)
  expect(enabled({}, 'filterAll')).toBe(false)
  expect(enabled({ filtered: true }, 'filterAll')).toBe(true)
  // A composer is open: mail commands step aside, Ask AI still opens over it.
  expect(enabled({ hasAccount: false }, 'askAi')).toBe(true)
  expect(enabled({ hasAccount: false, signedIn: false }, 'askAi')).toBe(false)
  expect(enabled({ connected: false }, 'remind')).toBe(false)
  expect(enabled({ busy: true, canUndo: true }, 'undo')).toBe(false)
  expect(enabled({ busy: true, canUndo: true, actionPending: true }, 'undo')).toBe(true)
  for (const id of ['selectAll', 'selectNext', 'selectPrevious'])
    expect([id, enabled({ reading: true }, id)]).toEqual([id, false])
})
it('selection and navigation keys: ⌘A, ⇧J/⇧K, ⇧↓/⇧↑ and ⇧⌘M, never while typing', () => {
  const commands = createCommands(
    { connected: true, busy: false, hasRows: true, reading: false, hasAccount: true },
    handlers
  )
  const key = (init: KeyboardEventInit) =>
    commandForKey(commands, new KeyboardEvent('keydown', init))?.id
  expect(key({ key: 'a', metaKey: true })).toBe('selectAll')
  expect(key({ key: 'J', shiftKey: true })).toBe('selectNext')
  expect(key({ key: 'ArrowDown', shiftKey: true })).toBe('selectNext')
  expect(key({ key: 'K', shiftKey: true })).toBe('selectPrevious')
  expect(key({ key: 'ArrowUp', shiftKey: true })).toBe('selectPrevious')
  expect(key({ key: 'j' })).toBe('next')
  expect(key({ key: 'M', metaKey: true, shiftKey: true })).toBe('navigation')
  expect(key({ key: 'm', metaKey: true })).toBeUndefined()
  const input = document.createElement('input')
  document.body.append(input)
  for (const init of [{ key: 'a', metaKey: true }, { key: 'J', shiftKey: true }]) {
    const typed = new KeyboardEvent('keydown', { ...init, bubbles: true })
    input.dispatchEvent(typed)
    expect(commandForKey(commands, typed)).toBeUndefined()
  }
  input.remove()
})

function mount(
  operations: MailOperation[] = [],
  overrides: Partial<Bridge> = {},
  ids = ['focus-a', 'focus-b']
) {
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
    value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
  })
  const row = (id: string) => ({
    id,
    from: '',
    subject: id,
    snippet: '',
    date: 0,
    unread: true,
    count: 1,
    attachment: false,
    labels: ['INBOX', 'UNREAD']
  })
  let snapshot: Snapshot = {
    status: {
      connection: 'connected',
      configured: true,
      account: { id: 'focus-account', email: 'owner@example.test', name: 'Owner' },
      sync: 'idle',
      notice: null,
      lastSync: 1,
      hasMore: false,
      cachedCount: 2,
      canModify: true
    },
    rows: ids.map(row)
  }
  let statusListener: (status: Status) => void = () => {}
  let menuListener: (id: string) => void = () => {}
  const prepare = vi.fn().mockRejectedValue(new Error('isolated preview boundary'))
  window.volplane = {
    ...aiBridgeStub,
    snapshot: vi.fn(async () => snapshot),
    onStatus: (callback: (status: Status) => void) => {
      statusListener = callback
      return () => {}
    },
    onDraft: () => () => {},
    onOpenDraft: () => () => {},
    onReaderShortcut: () => () => {},
    onMenuCommand: (callback: (id: string) => void) => {
      menuListener = callback
      return () => {}
    },
    publishCommands: vi.fn(async () => null),
    labels: vi.fn(async () => []),
    operations: vi.fn(async () => operations),
    mailbox: vi.fn(async () => snapshot),
    prepareAction: prepare,
    sends: vi.fn(async () => []),
    workflow: vi.fn(async () => {
      throw new Error('isolated workflow boundary')
    }),
    ...overrides
  } as unknown as Bridge
  render(<App />)
  return {
    prepare,
    update: () => {
      snapshot = { ...snapshot, rows: [row('focus-b')] }
      statusListener({ ...snapshot.status, lastSync: 2 })
    },
    menu: (id: string) => menuListener(id),
    server: (next: string[]) => {
      snapshot = { ...snapshot, rows: next.map(row) }
    }
  }
}
it('keeps an older offline failure reachable when a newer action succeeds', async () => {
  const operation = (id: string, failed: boolean): MailOperation => ({
    id,
    accountId: 'focus-account',
    action: 'read',
    labelId: null,
    createdAt: failed ? 1 : 2,
    state: 'reconciled',
    inboxThreadIds: ['focus-a'],
    undoneBy: null,
    undoOf: null,
    replayOnReconnect: true,
    queuedHistory: 'baseline',
    items: [
      {
        threadId: 'focus-a',
        messageId: 'message',
        before: ['UNREAD'],
        delta: { add: [], remove: ['UNREAD'] },
        state: failed ? 'failed' : 'reconciled',
        confirmedHistory: null,
        error: failed ? 'Concurrent label change preserved.' : null,
        undoable: false
      }
    ]
  })
  mount([operation('newer-success', false), operation('older-failure', true)])
  await userEvent.click(await screen.findByText('Details'))
  const history = screen.getByRole('combobox', { name: 'Mail action history' })
  await userEvent.selectOptions(history, 'newer-success')
  await userEvent.selectOptions(history, 'older-failure')
  expect(screen.getByText(/Concurrent label change preserved/)).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Retry failed' }).hasAttribute('disabled')).toBe(false)
})
it('sync removing the selected ID leaves a reachable survivor and actions target only it', async () => {
  const state = mount()
  const user = userEvent.setup()
  await screen.findByRole('button', { name: /Selected.*focus-a/ })
  const navigation = screen.getByRole('complementary', { name: 'Navigation' })
  await user.click(within(navigation).getByRole('button', { name: 'Starred' }))
  const first = screen.getByRole('button', { name: /Selected.*focus-a/ })
  first.focus()
  state.update()
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: /focus-a.*1 message\.$/ })).toBeNull()
  )
  const survivor = await screen.findByRole('button', { name: /Selected.*focus-b/ })
  expect(survivor.tabIndex).toBe(0)
  await user.keyboard('e')
  await waitFor(() =>
    expect(state.prepare).toHaveBeenCalledWith(expect.objectContaining({ threadIds: ['focus-b'] }))
  )
})
it('Outbox Escape closes one overlay, restores its trigger and rejects stale native menu actions', async () => {
  const state = mount()
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'Navigation' }))
  // The navigation shows its labels over the mail; choosing Outbox closes it and opens the list,
  // and closing that list gives focus back to the Outbox entry, still there among the icons.
  await user.click(screen.getByRole('button', { name: /^Outbox/ }))
  expect(screen.getByRole('dialog', { name: 'Outbox' })).toBeTruthy()
  state.menu('archive')
  expect(state.prepare).not.toHaveBeenCalled()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Outbox' })))
  expect(screen.getByRole('heading', { name: 'Inbox' })).toBeTruthy()
})

it('search-field global palette opens once and Escape restores the typing destination', async () => {
  mount()
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'Search mail' }))
  const input = screen.getByRole('textbox', { name: 'Search mail' })
  await user.click(input)
  await user.keyboard('r')
  expect(screen.queryByRole('dialog')).toBeNull()
  await user.keyboard('{Meta>}k{/Meta}')
  expect(screen.getByRole('dialog', { name: 'Volplane commands' })).toBeTruthy()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement).toBe(input))
  expect((input as HTMLInputElement).value).toBe('r')
})

it('Edit → Select All selects a field’s text while typing, and the conversations otherwise', async () => {
  const state = mount()
  const user = userEvent.setup()
  const selectAll = vi.fn(() => true)
  Object.defineProperty(document, 'execCommand', { configurable: true, value: selectAll })
  ;(await screen.findByRole('button', { name: /Selected.*focus-a/ })).focus()
  act(() => state.menu('selectAll'))
  expect(screen.getByText('2 selected')).toBeTruthy()
  expect(selectAll).not.toHaveBeenCalled()
  await user.keyboard('{Escape}')
  await user.click(await screen.findByRole('button', { name: 'Search mail' }))
  const input = screen.getByRole('textbox', { name: 'Search mail' })
  await user.click(input)
  act(() => state.menu('selectAll'))
  expect(selectAll).toHaveBeenCalledWith('selectAll')
  expect(screen.queryByText(/selected$/)).toBeNull()
  // From Ask AI's controls it leaves the mail behind the panel alone.
  await user.keyboard('{Escape}{Escape}')
  await user.keyboard('{Meta>}j{/Meta}')
  const panel = await screen.findByRole('complementary', { name: 'Ask AI' })
  ;(panel.querySelector<HTMLElement>('button') as HTMLElement).focus()
  act(() => state.menu('selectAll'))
  expect(screen.queryByText(/selected$/)).toBeNull()
})

it('mail actions execute immediately and offer Undo in a toast', async () => {
  const operation: MailOperation = {
    id: 'archive-op',
    accountId: 'focus-account',
    action: 'archive',
    labelId: null,
    createdAt: 1,
    state: 'queued',
    inboxThreadIds: ['focus-a'],
    undoneBy: null,
    undoOf: null,
    items: [
      {
        threadId: 'focus-a',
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
  const done: MailOperation = {
    ...operation,
    state: 'reconciled',
    items: operation.items.map((item) => ({
      ...item,
      state: 'reconciled',
      confirmedResponse: true,
      confirmedHistory: 'history',
      undoable: true
    }))
  }
  const execute = vi.fn(async () => done)
  const undo = vi.fn(async () => ({
    group: 'undo-group',
    operations: [{ ...done, id: 'undo-op', undoOf: 'archive-op' }],
    conversations: 1,
    applied: 1,
    failed: 0,
    unsubmitted: 0,
    queued: 0,
    missing: 0,
    error: null
  }))
  const state = mount([], { executeAction: execute, undoAction: undo })
  state.prepare.mockResolvedValue(operation)
  const user = userEvent.setup()
  ;(await screen.findByRole('button', { name: /Selected.*focus-a/ })).focus()
  await user.keyboard('e')
  await waitFor(() =>
    expect(execute).toHaveBeenCalledWith({ accountId: 'focus-account', id: 'archive-op' })
  )
  expect(screen.queryByRole('dialog')).toBeNull()
  // The conversation has left the list, so the toast names it.
  expect((await screen.findByText(/^Marked done/)).textContent).toMatch(/^Marked done: .*focus-a/)
  await user.click(screen.getByRole('button', { name: 'Undo' }))
  await waitFor(() =>
    expect(undo).toHaveBeenCalledWith({ accountId: 'focus-account', id: 'archive-op' })
  )
  expect(await screen.findByText('Undone')).toBeTruthy()
})

it('an earlier archive settling never brings back a later queued archive or moves the selection onto it', async () => {
  const archive = (threadId: string, state: 'queued' | 'reconciled'): MailOperation => ({
    id: `archive-${threadId}`,
    accountId: 'focus-account',
    action: 'archive',
    labelId: null,
    createdAt: 1,
    state,
    inboxThreadIds: [threadId],
    undoneBy: null,
    undoOf: null,
    items: [
      {
        threadId,
        messageId: `${threadId}-message`,
        before: ['INBOX'],
        delta: { add: [], remove: ['INBOX'] },
        state,
        confirmedHistory: null,
        error: null,
        undoable: state === 'reconciled'
      }
    ]
  })
  const finish: Record<string, () => void> = {}
  const state = mount(
    [],
    {
      executeAction: vi.fn(
        ({ id }: { id: string }) =>
          new Promise<MailOperation>((resolve) => {
            finish[id] = () => resolve(archive(id.replace('archive-', ''), 'reconciled'))
          })
      ) as unknown as Bridge['executeAction']
    },
    ['focus-a', 'focus-b', 'focus-c']
  )
  state.prepare.mockImplementation(async ({ threadIds }: { threadIds: string[] }) =>
    archive(threadIds[0]!, 'queued')
  )
  const user = userEvent.setup()
  ;(await screen.findByRole('button', { name: /Selected.*focus-a/ })).focus()
  await user.keyboard('e')
  await screen.findByRole('button', { name: /Selected.*focus-b/ })
  await user.keyboard('e')
  await screen.findByRole('button', { name: /Selected.*focus-c/ })
  await waitFor(() => expect(finish['archive-focus-a']).toBeTruthy())
  // Gmail has applied only the first archive when it settles.
  state.server(['focus-b', 'focus-c'])
  finish['archive-focus-a']!()
  await waitFor(() => expect(finish['archive-focus-b']).toBeTruthy())
  expect(screen.queryByRole('button', { name: /focus-b/ })).toBeNull()
  expect(screen.getByRole('button', { name: /Selected.*focus-c/ })).toBeTruthy()
  state.server(['focus-c'])
  finish['archive-focus-b']!()
  await waitFor(() => expect(screen.queryByRole('button', { name: /focus-b/ })).toBeNull())
  expect(screen.getByRole('button', { name: /Selected.*focus-c/ })).toBeTruthy()
})

it('a conversation opened from a row menu takes focus even when a frame comes before React draws it', async () => {
  const message = { id: 'ma', threadId: 'focus-a', from: 'Ada <ada@example.invalid>', to: 'owner@example.test', subject: 'focus-a', date: 1, labels: [], text: 'ma body', html: '', attachments: [] }
  let load: () => void = () => {}
  mount([], {
    thread: vi.fn(({ id }: { id: string }) => new Promise((resolve) => (load = () => resolve({ id, messages: [message] })))),
    refreshThread: vi.fn(async ({ id }: { id: string }) => ({ id, messages: [message] })),
    bindReader: vi.fn(async () => ({ token: '1b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10', name: 'volplane-message-body:test' })),
    releaseReader: vi.fn(async () => null),
    contactContext: vi.fn(async () => null)
  } as unknown as Partial<Bridge>)
  const user = userEvent.setup()
  fireEvent.contextMenu(await screen.findByRole('button', { name: /Selected.*focus-a/ }), { clientX: 20, clientY: 20 })
  await user.click(screen.getByRole('menuitem', { name: /^Open conversation/ }))
  // Frames wait in a queue that runs once the conversation has arrived, before React's own
  // scheduled render: the order a busy window can see.
  const frames: FrameRequestCallback[] = []
  const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => frames.push(callback))
  load()
  for (let tick = 0; tick < 10; tick++) await Promise.resolve()
  frame.mockRestore()
  expect(frames.length).toBeGreaterThan(0)
  frames.forEach((callback) => callback(0))
  await waitFor(() => expect(document.querySelector('[data-message="ma"]')).toBeTruthy())
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
  expect(document.activeElement?.tagName).toBe('H2')
})

it('a conversation that finishes loading after Ask AI opens leaves focus in the question', async () => {
  const message = { id: 'ma', threadId: 'focus-a', from: 'Ada <ada@example.invalid>', to: 'owner@example.test', subject: 'focus-a', date: 1, labels: [], text: 'ma body', html: '', attachments: [] }
  let release!: () => void
  const state = mount([], {
    thread: vi.fn(async ({ id }: { id: string }) => ({ id, messages: [message] })),
    refreshThread: vi.fn(async ({ id }: { id: string }) => {
      await new Promise<void>((resolve) => (release = resolve))
      return { id, messages: [message] }
    }),
    bindReader: vi.fn(async () => ({ token: '1b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10', name: 'volplane-message-body:test' })),
    releaseReader: vi.fn(async () => null),
    contactContext: vi.fn(async () => null)
  } as unknown as Partial<Bridge>)
  const user = userEvent.setup()
  ;(await screen.findByRole('button', { name: /Selected.*focus-a/ })).focus()
  await user.keyboard('{Enter}')
  await waitFor(() => expect(document.querySelector('[data-message="ma"]')).toBeTruthy())
  await user.keyboard('{Meta>}j{/Meta}')
  const ask = await screen.findByRole('textbox', { name: 'Ask AI' })
  await user.keyboard('mail')
  await act(async () => release())
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
  expect(document.activeElement).toBe(ask)
  await user.keyboard('e')
  expect((ask as HTMLInputElement).value).toBe('maile')
  expect(state.prepare).not.toHaveBeenCalled()
})

it('an Ask AI citation in another conversation stays focused on the cited message after the refresh', async () => {
  const message = (id: string, threadId: string, date: number) => ({ id, threadId, from: 'Ada <ada@example.invalid>', to: 'owner@example.test', subject: threadId, date, labels: [], text: `${id} body`, html: '', attachments: [] })
  const threads: Record<string, { id: string; messages: ReturnType<typeof message>[] }> = {
    'focus-a': { id: 'focus-a', messages: [message('ma', 'focus-a', 1)] },
    'focus-b': { id: 'focus-b', messages: [message('mb1', 'focus-b', 1), message('mb2', 'focus-b', 2), message('mb3', 'focus-b', 3)] }
  }
  const source = { accountId: 'focus-account', threadId: 'focus-a', revision: 'a'.repeat(64), messageIds: ['mb1'], messages: [{ id: 'mb1', threadId: 'focus-b', from: 'Ada', subject: 'focus-b', date: 1, reason: 'topic' }], subject: '', context: { people: [], period: null } }
  const ready = { ...disconnectedAi, connection: 'connected', provider: 'openrouter', selectedModel: 'm', modelState: 'ready', models: [{ slug: 'm', name: 'M' }] }
  const answered = { ...ready, request: { id: '0b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10', provider: 'openrouter', model: 'm', source, task: 'ask', action: null, draft: null, replies: null, citations: { cited: ['mb1'], invalid: [] }, state: 'completed', text: 'First mention [m:mb1]', responseId: 'x', error: null, startedAt: 1, completedAt: 2 } }
  mount([], {
    thread: vi.fn(async ({ id }: { id: string }) => threads[id]),
    refreshThread: vi.fn(async ({ id }: { id: string }) => { await new Promise((resolve) => setTimeout(resolve, 150)); return threads[id] }),
    aiStatus: vi.fn(async () => ready),
    aiGenerate: vi.fn(async () => answered),
    bindReader: vi.fn(async () => ({ token: '1b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10', name: 'volplane-message-body:test' })),
    releaseReader: vi.fn(async () => null),
    contactContext: vi.fn(async () => null)
  } as unknown as Partial<Bridge>)
  const user = userEvent.setup()
  ;(await screen.findByRole('button', { name: /Selected.*focus-a/ })).focus()
  await user.keyboard('{Enter}')
  await waitFor(() => expect(document.querySelector('[data-message="ma"]')).toBeTruthy())
  await user.keyboard('{Meta>}j{/Meta}')
  await user.type(await screen.findByRole('textbox', { name: 'Ask AI' }), 'When?{Enter}')
  // The open conversation goes with the question; main chooses the rest of the mail.
  expect(window.volplane.aiGenerate).toHaveBeenCalledWith(
    expect.objectContaining({ task: 'ask', ask: { accountId: 'focus-account', senderAccountId: null, threadId: 'focus-a', search: null, chat: expect.any(String), history: [], view: 'inbox' } })
  )
  await user.click(await screen.findByRole('button', { name: /Ada.*focus-b/ }))
  await new Promise((resolve) => setTimeout(resolve, 400))
  await waitFor(() => expect(document.activeElement?.closest('[data-message="mb1"]')).toBeTruthy())
  // The panel stays open beside the opened source and is not a modal layer.
  expect(screen.getByRole('complementary', { name: 'Ask AI' })).toBeTruthy()
  expect(screen.queryByRole('dialog')).toBeNull()
  // From outside, the command brings focus back to the question; from inside, it closes.
  await user.keyboard('{Meta>}j{/Meta}')
  expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Ask AI' }))
  await user.keyboard('{Meta>}j{/Meta}')
  await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Ask AI' })).toBeNull())
  expect(document.activeElement?.closest('[data-message="mb1"]')).toBeTruthy()
})

it('a citation in the open conversation keeps focus once its first refresh lands', async () => {
  const message = { id: 'ma', threadId: 'focus-a', from: 'Ada <ada@example.invalid>', to: 'owner@example.test', subject: 'focus-a', date: 1, labels: [], text: 'ma body', html: '', attachments: [] }
  const source = { accountId: 'focus-account', threadId: 'focus-a', revision: 'a'.repeat(64), messageIds: ['ma'], messages: [{ id: 'ma', threadId: 'focus-a', from: 'Ada', subject: 'focus-a', date: 1, reason: 'topic' }], subject: '', context: { people: [], period: null } }
  const ready = { ...disconnectedAi, connection: 'connected', provider: 'openrouter', selectedModel: 'm', modelState: 'ready', models: [{ slug: 'm', name: 'M' }] }
  const answered = { ...ready, request: { id: '0b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10', provider: 'openrouter', model: 'm', source, task: 'ask', action: null, draft: null, replies: null, citations: { cited: ['ma'], invalid: [] }, state: 'completed', text: 'First mention [m:ma]', responseId: 'x', error: null, startedAt: 1, completedAt: 2 } }
  let release!: () => void
  mount([], {
    thread: vi.fn(async ({ id }: { id: string }) => ({ id, messages: [message] })),
    refreshThread: vi.fn(async ({ id }: { id: string }) => {
      await new Promise<void>((resolve) => (release = resolve))
      return { id, messages: [message] }
    }),
    aiStatus: vi.fn(async () => ready),
    aiGenerate: vi.fn(async () => answered),
    bindReader: vi.fn(async () => ({ token: '1b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10', name: 'volplane-message-body:test' })),
    releaseReader: vi.fn(async () => null),
    contactContext: vi.fn(async () => null)
  } as unknown as Partial<Bridge>)
  const user = userEvent.setup()
  ;(await screen.findByRole('button', { name: /Selected.*focus-a/ })).focus()
  await user.keyboard('{Enter}')
  await waitFor(() => expect(document.querySelector('[data-message="ma"]')).toBeTruthy())
  await user.keyboard('{Meta>}j{/Meta}')
  await user.type(await screen.findByRole('textbox', { name: 'Ask AI' }), 'When?{Enter}')
  await waitFor(() => expect(document.querySelector('.ask-sources button')).toBeTruthy())
  await user.click(document.querySelector<HTMLButtonElement>('.ask-sources button')!)
  await waitFor(() => expect(document.activeElement?.closest('[data-message="ma"]')).toBeTruthy())
  // The conversation's own refresh, still on its way from before, doesn't take focus back.
  await act(async () => release())
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
  expect(document.activeElement?.closest('[data-message="ma"]')).toBeTruthy()
})

it('a question typed while a cited conversation refreshes keeps focus in Ask AI', async () => {
  const message = (id: string, threadId: string, date: number) => ({ id, threadId, from: 'Ada <ada@example.invalid>', to: 'owner@example.test', subject: threadId, date, labels: [], text: `${id} body`, html: '', attachments: [] })
  const threads: Record<string, { id: string; messages: ReturnType<typeof message>[] }> = {
    'focus-a': { id: 'focus-a', messages: [message('ma', 'focus-a', 1)] },
    'focus-b': { id: 'focus-b', messages: [message('mb1', 'focus-b', 1), message('mb2', 'focus-b', 2), message('mb3', 'focus-b', 3)] }
  }
  const source = { accountId: 'focus-account', threadId: 'focus-a', revision: 'a'.repeat(64), messageIds: ['mb1'], messages: [{ id: 'mb1', threadId: 'focus-b', from: 'Ada', subject: 'focus-b', date: 1, reason: 'topic' }], subject: '', context: { people: [], period: null } }
  const ready = { ...disconnectedAi, connection: 'connected', provider: 'openrouter', selectedModel: 'm', modelState: 'ready', models: [{ slug: 'm', name: 'M' }] }
  const answered = { ...ready, request: { id: '0b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10', provider: 'openrouter', model: 'm', source, task: 'ask', action: null, draft: null, replies: null, citations: { cited: ['mb1'], invalid: [] }, state: 'completed', text: 'First mention [m:mb1]', responseId: 'x', error: null, startedAt: 1, completedAt: 2 } }
  mount([], {
    thread: vi.fn(async ({ id }: { id: string }) => threads[id]),
    refreshThread: vi.fn(async ({ id }: { id: string }) => { await new Promise((resolve) => setTimeout(resolve, 150)); return threads[id] }),
    aiStatus: vi.fn(async () => ready),
    aiGenerate: vi.fn(async () => answered),
    bindReader: vi.fn(async () => ({ token: '1b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10', name: 'volplane-message-body:test' })),
    releaseReader: vi.fn(async () => null),
    contactContext: vi.fn(async () => null)
  } as unknown as Partial<Bridge>)
  const user = userEvent.setup()
  ;(await screen.findByRole('button', { name: /Selected.*focus-a/ })).focus()
  await user.keyboard('{Enter}')
  await waitFor(() => expect(document.querySelector('[data-message="ma"]')).toBeTruthy())
  await user.keyboard('{Meta>}j{/Meta}')
  await user.type(await screen.findByRole('textbox', { name: 'Ask AI' }), 'When?{Enter}')
  await user.click(await screen.findByRole('button', { name: /Ada.*focus-b/ }))
  await waitFor(() => expect(document.activeElement?.closest('[data-message="mb1"]')).toBeTruthy())
  // Back to the question before the refresh lands: the refresh doesn't take focus again.
  const input = screen.getByRole('textbox', { name: 'Ask AI' })
  await user.click(input)
  await user.keyboard('And')
  await new Promise((resolve) => setTimeout(resolve, 400))
  expect(document.activeElement).toBe(input)
  expect((input as HTMLInputElement).value).toBe('And')
})

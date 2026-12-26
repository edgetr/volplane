import { aiBridgeStub } from './ai-bridge-stub'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/renderer/App'
import { DEFAULT_SETTINGS, type Settings } from '../src/shared/settings'
import type { Bridge, MailBulk, MailOperation, Message, Row, Snapshot } from '../src/shared/contracts'

// The one-time welcome on the Inbox: coach marks that move on when the user does the thing, Skip
// or Escape at any step, saved as done once, and Help → Show the basics again.
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})
Range.prototype.getClientRects = () => [] as unknown as DOMRectList
Range.prototype.getBoundingClientRect = () => new DOMRect()
document.elementFromPoint = () => null

const row = (id: string): Row => ({
  id,
  from: `${id} sender <${id}@example.test>`,
  subject: `${id} subject`,
  snippet: '',
  date: 0,
  unread: false,
  count: 1,
  attachment: false,
  labels: ['INBOX']
})
const message = (threadId: string): Message => ({
  id: `${threadId}-message`,
  threadId,
  from: `${threadId} sender <${threadId}@example.test>`,
  to: 'owner@example.test',
  subject: `${threadId} subject`,
  date: 1,
  labels: ['INBOX'],
  text: 'body',
  html: '',
  attachments: []
})
// A confirmed archive Undo can revert, as main keeps one in the action history.
const archived = {
  id: 'op-1',
  accountId: 'tour-account',
  action: 'archive',
  labelId: null,
  createdAt: 2,
  state: 'reconciled',
  inboxThreadIds: ['r0'],
  undoneBy: null,
  undoOf: null,
  items: [
    {
      threadId: 'r0',
      messageId: 'r0-message',
      before: ['INBOX'],
      delta: { add: [], remove: ['INBOX'] },
      state: 'reconciled',
      confirmedHistory: '7',
      error: null,
      undoable: true
    }
  ]
} as MailOperation

function mount(settings: Partial<Settings> = {}, count = 3) {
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
  const rows = ['r0', 'r1', 'r2'].slice(0, count).map(row)
  const snapshot: Snapshot = {
    status: {
      connection: 'connected',
      configured: true,
      account: { id: 'tour-account', email: 'owner@example.test', name: 'Owner' },
      sync: 'idle',
      notice: null,
      lastSync: 1,
      hasMore: false,
      cachedCount: rows.length,
      canModify: true
    },
    rows
  }
  let saved: Settings = { ...DEFAULT_SETTINGS, aiCard: 'dismissed', ...settings }
  let menu: (id: string) => void = () => {}
  const saveSettings = vi.fn(async (value: Settings) => (saved = { ...value }))
  const undoAction = vi.fn(
    async (): Promise<MailBulk> => ({
      group: 'undo-group',
      operations: [{ ...archived, id: 'undo-1', undoOf: 'op-1', action: 'inbox' }],
      conversations: 1,
      applied: 1,
      failed: 0,
      unsubmitted: 0,
      queued: 0,
      missing: 0,
      error: null
    })
  )
  const bridge = {
    ...aiBridgeStub,
    settings: vi.fn(async () => saved),
    saveSettings,
    snapshot: vi.fn(async () => snapshot),
    onStatus: () => () => {},
    onDraft: () => () => {},
    onOpenDraft: () => () => {},
    onReaderShortcut: () => () => {},
    onMenuCommand: (listener: (id: string) => void) => {
      menu = listener
      return () => {}
    },
    publishCommands: vi.fn(async () => null),
    labels: vi.fn(async () => []),
    operations: vi.fn(async () => [archived]),
    mailbox: vi.fn(async () => snapshot),
    sends: vi.fn(async () => []),
    schedules: vi.fn(async () => []),
    drafts: vi.fn(async () => []),
    thread: vi.fn(async ({ id }: { id: string }) => ({ id, messages: [message(id)] })),
    refreshThread: vi.fn(async ({ id }: { id: string }) => ({ id, messages: [message(id)] })),
    bindReader: () => new Promise(() => {}),
    releaseReader: async () => null,
    measureMessage: async () => ({ height: 200 }),
    workflow: vi.fn(async () => {
      throw new Error('isolated workflow boundary')
    }),
    prepareAction: vi.fn().mockRejectedValue(new Error('isolated action boundary')),
    createDraft: vi.fn().mockRejectedValue(new Error('isolated draft boundary')),
    cleanPreview: vi.fn(async ({ before }: { before: number }) => ({ token: 'count-1', before, conversations: 12, messages: 14 })),
    undoAction
  }
  window.volplane = bridge as unknown as Bridge
  render(<App />)
  return { bridge, user: userEvent.setup(), saveSettings, menu: (id: string) => act(() => menu(id)) }
}
const coach = () => document.querySelector<HTMLElement>('.coach:not([hidden])')
const focusedRow = () => document.activeElement?.getAttribute('data-thread') ?? null

it('shows once on the real Inbox without taking focus, and Escape ends it for good', async () => {
  const { user, saveSettings } = mount()
  await waitFor(() => expect(coach()?.textContent).toContain('Move through your mail'))
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  // Nothing in the welcome is focused or opened for the user.
  expect(coach()!.contains(document.activeElement)).toBe(false)
  expect(screen.queryByRole('dialog')).toBeNull()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(coach()).toBeNull())
  expect(saveSettings).toHaveBeenCalledWith(
    expect.objectContaining({ welcome: 'done', sendHint: 'pending' })
  )
  // Escape belonged to the welcome, not to the list.
  expect(focusedRow()).toBe('r0')
})

it('a finished welcome never shows again, and Show the basics again plays it from the start', async () => {
  const { saveSettings, menu } = mount({ welcome: 'done' })
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  expect(coach()).toBeNull()
  await menu('welcome')
  await waitFor(() => expect(coach()?.textContent).toContain('Move through your mail'))
  expect(saveSettings).toHaveBeenCalledWith(expect.objectContaining({ welcome: 'pending' }))
  await userEvent.click(screen.getByRole('button', { name: /Skip/ }))
  await waitFor(() => expect(coach()).toBeNull())
  expect(saveSettings).toHaveBeenLastCalledWith(expect.objectContaining({ welcome: 'done' }))
})

it('moves on only when the user does each thing: J, E, Z, R and ⌘K, then offers Clean start once', async () => {
  const { user, bridge, saveSettings } = mount()
  await waitFor(() => expect(coach()?.textContent).toContain('Move through your mail'))
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  // A key the step doesn't teach changes nothing.
  await user.keyboard('u')
  expect(coach()!.textContent).toContain('Move through your mail')
  await user.keyboard('j')
  await waitFor(() => expect(coach()?.textContent).toContain("when you're done with a conversation"))
  await user.keyboard('e')
  await waitFor(() => expect(coach()?.textContent).toContain('to bring it back'))
  // Undo is taught on the user's own mail: Z undoes in main.
  await user.keyboard('z')
  await waitFor(() => expect(bridge.undoAction).toHaveBeenCalled())
  await waitFor(() => expect(coach()?.textContent).toContain('to reply'))
  // The welcome only points at the reply bar; R opens nothing by itself here.
  await user.keyboard('{Enter}')
  await waitFor(() => expect(coach()?.textContent).toContain('You write in the bar below'))
  await user.keyboard('r')
  await waitFor(() => expect(coach()?.textContent).toContain('to find any command'))
  await user.keyboard('{Meta>}k{/Meta}')
  expect(await screen.findByRole('dialog', { name: 'Volplane commands' })).toBeTruthy()
  // Out of the way while the palette is open.
  await waitFor(() => expect(coach()).toBeNull())
  await user.keyboard('{Escape}')
  await waitFor(() => expect(coach()?.textContent).toContain('Archive everything before a date'))
  expect(saveSettings).not.toHaveBeenCalledWith(expect.objectContaining({ welcome: 'done' }))
  await user.click(screen.getByRole('button', { name: 'Not now' }))
  await waitFor(() => expect(coach()).toBeNull())
  expect(saveSettings).toHaveBeenCalledWith(expect.objectContaining({ welcome: 'done', sendHint: 'pending' }))
})

it('Choose a date at the end opens Clean start', async () => {
  const { user } = mount()
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  for (const key of ['j', 'e', 'z']) await user.keyboard(key)
  await waitFor(() => expect(coach()?.textContent).toContain('to reply'))
  await user.keyboard('{Enter}')
  await waitFor(() => expect(coach()?.textContent).toContain('You write in the bar below'))
  await user.keyboard('r{Meta>}k{/Meta}')
  await screen.findByRole('dialog', { name: 'Volplane commands' })
  await user.keyboard('{Escape}')
  await waitFor(() => expect(coach()?.textContent).toContain('Archive everything before a date'))
  await user.click(screen.getByRole('button', { name: 'Choose a date' }))
  expect(await screen.findByRole('dialog', { name: 'Archive everything before a date' })).toBeTruthy()
  expect(await screen.findByRole('button', { name: 'Archive 12 conversations' })).toBeTruthy()
})

it('Escape goes to the welcome only when nothing above it is open: menus, dialogs, Ask AI and the composer come first', async () => {
  const { escapeFor } = await import('../src/renderer/layers')
  document.body.innerHTML = `
    <aside data-layer="ask" data-state="open"><input id="ask"></aside>
    <div class="coach" data-layer="tour"></div>
    <button id="row"></button>`
  // Whether the welcome owns this Escape: it may act on it and the view below may not.
  const owner = (id: string) => {
    let tour = false,
      view = false
    const record = (event: KeyboardEvent) => {
      tour = escapeFor(event, 'tour')
      view = escapeFor(event, 'view')
    }
    window.addEventListener('keydown', record)
    document.getElementById(id)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    window.removeEventListener('keydown', record)
    return tour && !view
  }
  expect(owner('ask')).toBe(false)
  expect(owner('row')).toBe(true)
  document.body.insertAdjacentHTML('beforeend', '<section data-layer="composer"></section>')
  expect(owner('row')).toBe(false)
  document.querySelector('[data-layer="composer"]')!.remove()
  document.querySelector('.coach')!.setAttribute('hidden', '')
  expect(owner('row')).toBe(false)
})

it('an account that can’t change mail now skips archiving and its Undo rather than asking for them', async () => {
  const { user } = mount()
  window.volplane.snapshot = vi.fn(async () => ({
    status: {
      connection: 'expired',
      configured: true,
      account: { id: 'tour-account', email: 'owner@example.test', name: 'Owner' },
      sync: 'idle',
      notice: null,
      lastSync: 1,
      hasMore: false,
      cachedCount: 3,
      canModify: false
    },
    rows: ['r0', 'r1', 'r2'].map(row)
  })) as unknown as Bridge['snapshot']
  cleanup()
  render(<App />)
  await waitFor(() => expect(coach()?.textContent).toContain('Move through your mail'))
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('j')
  await waitFor(() => expect(coach()?.textContent).toContain('to reply'))
})

it('finishes an empty Inbox welcome from the palette without suggesting a bulk archive', async () => {
  const { user, saveSettings } = mount({}, 0)
  await waitFor(() => expect(coach()?.textContent).toContain('write a message'))
  await user.keyboard('{Meta>}k{/Meta}')
  await screen.findByRole('dialog', { name: 'Volplane commands' })
  await user.keyboard('{Escape}')
  await waitFor(() => expect(coach()).toBeNull())
  expect(saveSettings).toHaveBeenCalledWith(expect.objectContaining({ welcome: 'done' }))
})

it('offers a new message on an empty Inbox and lets the user start it directly', async () => {
  const { user, bridge, saveSettings } = mount({}, 0)
  await waitFor(() => expect(coach()?.textContent).toContain('write a message'))
  await user.keyboard('c')
  await waitFor(() => expect(bridge.createDraft).toHaveBeenCalledOnce())
  expect(saveSettings).toHaveBeenCalledWith(expect.objectContaining({ welcome: 'done' }))
})

it('teaches Reply with one conversation, where neither J nor K can move', async () => {
  const { user } = mount({}, 1)
  await waitFor(() => expect(coach()?.textContent).toContain('to reply'))
  await waitFor(() => expect(focusedRow()).toBe('r0'))
  await user.keyboard('{Enter}')
  await waitFor(() => expect(coach()?.textContent).toContain('You write in the bar below'))
  await user.keyboard('r')
  await waitFor(() => expect(coach()?.textContent).toContain('to find any command'))
})

import { aiBridgeStub } from './ai-bridge-stub'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/renderer/App'
import type { Bridge, Message, Row, Snapshot } from '../src/shared/contracts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 })
})

const ACCOUNT = 'sender-account'
const row = (id: string, from: string, date: number, subject = `${id} subject`): Row => ({
  id,
  from,
  subject,
  snippet: '',
  date,
  unread: false,
  count: 1,
  attachment: false,
  labels: ['INBOX']
})
const message = (threadId: string, id: string, from: string, extra: Partial<Message> = {}): Message => ({
  id,
  threadId,
  from,
  to: 'owner@example.test',
  subject: `${threadId} subject`,
  date: 10,
  labels: ['INBOX'],
  text: `${id} body`,
  html: '',
  attachments: [],
  ...extra
})
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>').toString('base64')

// The Inbox with a person's conversation and a newsletter's, the reader on its own (a narrow window).
function mount({ wide = false }: { wide?: boolean } = {}) {
  if (wide) Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1320 })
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
    value: (media: string) => ({ matches: wide && media.includes('min-width: 1100px'), addEventListener: () => {}, removeEventListener: () => {} })
  })
  const rows = [row('ada', 'Ada Lovelace <ada@example.test>', 20), row('news', 'Brand News <news@brand.example>', 10, 'Weekly news')]
  const threads: Record<string, Message[]> = {
    ada: [message('ada', 'ada-1', 'Ada Lovelace <ada@example.test>')],
    news: [
      message('news', 'news-1', 'Brand News <news@brand.example>', {
        date: 5,
        unsubscribe: { list: '<https://brand.example/u/1>', post: 'List-Unsubscribe=One-Click' }
      }),
      message('news', 'news-2', 'Brand News <news@brand.example>', {
        unsubscribe: { list: '<https://brand.example/u/2>', post: 'List-Unsubscribe=One-Click' }
      })
    ]
  }
  const snapshot = (): Snapshot => ({
    status: {
      connection: 'connected',
      configured: true,
      account: { id: ACCOUNT, email: 'owner@example.test', name: 'Owner' },
      sync: 'idle',
      notice: null,
      lastSync: 1,
      hasMore: false,
      cachedCount: rows.length,
      canModify: true
    },
    // A copy, as each answer over IPC is.
    rows: [...rows]
  })
  const unsubscribed = new Set<string>()
  const statusListeners = new Set<(status: Snapshot['status']) => void>()
  // Main's answer: the brand's logo while the newsletter's newest message is the brand's.
  const brandShows = () => rows.find((value) => value.id === 'news')!.from.includes('brand.example')
  const bridge = {
    ...aiBridgeStub,
    snapshot: vi.fn(async () => snapshot()),
    onStatus: (listener: (status: Snapshot['status']) => void) => {
      statusListeners.add(listener)
      return () => statusListeners.delete(listener)
    },
    onDraft: () => () => {},
    onOpenDraft: () => () => {},
    onReaderShortcut: () => () => {},
    onMenuCommand: () => () => {},
    publishCommands: vi.fn(async () => null),
    labels: vi.fn(async () => []),
    operations: vi.fn(async () => []),
    mailbox: vi.fn(async () => snapshot()),
    sends: vi.fn(async () => []),
    thread: vi.fn(async ({ id }: { id: string }) => ({ id, messages: threads[id]! })),
    refreshThread: vi.fn(async ({ id }: { id: string }) => ({ id, messages: threads[id]! })),
    bindReader: () => new Promise(() => {}),
    releaseReader: vi.fn(async () => null),
    measureMessage: vi.fn(async () => ({ height: 200 })),
    createDraft: vi.fn(() => new Promise(() => {})),
    workflow: vi.fn(async () => {
      throw new Error('isolated workflow boundary')
    }),
    contactContext: vi.fn(async ({ address }: { address: string }) => ({
      address,
      names: ['Ada Lovelace'],
      threads: [row('ada', 'Ada Lovelace <ada@example.test>', 20), row('older', 'Ada Lovelace <ada@example.test>', 2, 'Lunch plans')],
      cachedMessages: 3,
      provenance: 'downloaded_headers' as const
    })),
    copyContact: vi.fn(async () => null),
    aiPeople: vi.fn(async () => [
      { address: 'ada@example.test', name: 'Ada', note: 'Warm and brief, signs off with “Best”.', source: 'user', updatedAt: 1, samples: 0 }
    ]),
    search: vi.fn(() => new Promise(() => {})),
    senderLogos: vi.fn(async ({ items }: { items: { threadId: string; messageId?: string }[] }) => ({
      items: items.map((item) => ({ ...item, domain: item.threadId === 'news' && (item.messageId || brandShows()) ? 'brand.example' : null })),
      logos: items.some((item) => item.threadId === 'news') ? [{ domain: 'brand.example', mimeType: 'image/svg+xml' as const, content: SVG }] : []
    })),
    unsubscribe: vi.fn(async () => {
      unsubscribed.add('news@brand.example')
      return { result: 'unsubscribed' as const }
    }),
    unsubscribed: vi.fn(async ({ addresses }: { addresses: string[] }) => ({ addresses: addresses.filter((value) => unsubscribed.has(value)) })),
    waiting: vi.fn(async () => ({ rows: [], total: 0 }))
  }
  window.volplane = bridge as unknown as Bridge
  render(<App />)
  return {
    bridge,
    user: userEvent.setup(),
    rows,
    // Main's mail changed (a sync committed): the window reads its lists again.
    synced: (lastSync: number) =>
      act(() => statusListeners.forEach((listener) => listener({ ...snapshot().status, lastSync, revision: lastSync })))
  }
}
async function openThread(user: ReturnType<typeof userEvent.setup>, name: RegExp) {
  ;(await screen.findByRole('button', { name })).focus()
  await user.keyboard('{Enter}')
  await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'))
}

// First: the window keeps what it learned of logos for the file's later tests.
it('shows brand logos in the list and the reader, and unsubscribes a newsletter in one click', async () => {
  const { bridge, user } = mount()
  // The newsletter's row shows its logo; in one-line rows the person's keeps an empty slot.
  await waitFor(() => expect(document.querySelector('[data-thread="news"] .sender-mark img')).toBeTruthy())
  expect(document.querySelector('[data-thread="ada"] .sender-mark')?.childElementCount).toBe(0)
  expect(bridge.senderLogos).toHaveBeenCalledWith({ accountId: ACCOUNT, items: [{ threadId: 'ada' }, { threadId: 'news' }] })
  await openThread(user, /Brand News\. Weekly news/)
  await waitFor(() => expect(document.querySelector('[data-message="news-2"] .message-head .sender-mark img')).toBeTruthy())
  const unsubscribe = screen.getByRole('button', { name: 'Unsubscribe' })
  await user.click(unsubscribe)
  expect(bridge.unsubscribe).toHaveBeenCalledWith({ accountId: ACCOUNT, threadId: 'news', messageId: 'news-2' })
  const done = await screen.findByRole('button', { name: 'Unsubscribed' })
  expect((done as HTMLButtonElement).disabled).toBe(true)
  // The sender's other message says so too once shown.
  await user.click(screen.getByRole('button', { name: /Brand News.*news subject/, expanded: false }))
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Unsubscribed' })).toHaveLength(2))
})

it('opens the sender popover on a click, with the account’s mail and how the user writes to them', async () => {
  const { bridge, user } = mount()
  await openThread(user, /Ada Lovelace\. ada subject/)
  const trigger = screen.getByRole('button', { name: 'Ada Lovelace, ada@example.test' })
  await user.click(trigger)
  const popover = await screen.findByRole('dialog', { name: 'Ada Lovelace' })
  expect(bridge.contactContext).toHaveBeenCalledWith({ accountId: ACCOUNT, address: 'ada@example.test' })
  expect(bridge.aiPeople).toHaveBeenCalledWith({ accountId: ACCOUNT })
  expect(within(popover).getByText('ada@example.test')).toBeTruthy()
  expect(await within(popover).findByText('Warm and brief, signs off with “Best”.')).toBeTruthy()
  // The open conversation isn't among the recent ones.
  expect(await within(popover).findByRole('button', { name: /Lunch plans/ })).toBeTruthy()
  expect(within(popover).queryByRole('button', { name: /ada subject/ })).toBeNull()
  // Copy goes through main, in the conversation's account.
  await user.click(within(popover).getByRole('button', { name: 'Copy address' }))
  expect(bridge.copyContact).toHaveBeenCalledWith({ accountId: ACCOUNT, address: 'ada@example.test' })
  expect(await within(popover).findByRole('button', { name: 'Copied' })).toBeTruthy()
  // Escape closes it (and nothing under it), focus back on the sender.
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Ada Lovelace' })).toBeNull())
  expect(document.activeElement).toBe(trigger)
  expect(document.querySelector('.reader')).toBeTruthy()
})

it('opens with I for the focused message, walks its buttons with arrows, and acts in the conversation’s account', async () => {
  const { bridge, user } = mount()
  await openThread(user, /Ada Lovelace\. ada subject/)
  const heading = document.activeElement
  await user.keyboard('i')
  const popover = await screen.findByRole('dialog', { name: 'Ada Lovelace' })
  await waitFor(() => expect(popover.contains(document.activeElement)).toBe(true))
  const buttons = () => [...popover.querySelectorAll('button')]
  ;(buttons()[0] as HTMLElement).focus()
  await user.keyboard('{ArrowDown}')
  expect(document.activeElement).toBe(buttons()[1])
  // Single-letter commands don't fire inside it.
  await user.keyboard('e')
  expect(screen.getByRole('dialog', { name: 'Ada Lovelace' })).toBeTruthy()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  // Back where focus was when I opened it.
  expect(document.activeElement).toBe(heading)
  await user.keyboard('i')
  await user.click(within(await screen.findByRole('dialog', { name: 'Ada Lovelace' })).getByRole('button', { name: 'New message' }))
  await waitFor(() => expect(bridge.createDraft).toHaveBeenCalledWith({ accountId: ACCOUNT, mode: 'new' }))
  expect(screen.queryByRole('dialog', { name: 'Ada Lovelace' })).toBeNull()
})

it('searches mail from the sender', async () => {
  const { bridge, user } = mount()
  await openThread(user, /Ada Lovelace\. ada subject/)
  await user.click(screen.getByRole('button', { name: 'Ada Lovelace, ada@example.test' }))
  await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Search mail' }))
  await waitFor(() =>
    expect(bridge.search).toHaveBeenCalledWith(expect.objectContaining({ accountId: ACCOUNT, query: 'from:ada@example.test' }))
  )
})

it('remembers an unsubscribe across openings', async () => {
  const { bridge, user } = mount()
  bridge.unsubscribed.mockImplementation(async ({ addresses }: { addresses: string[] }) => ({ addresses }))
  await openThread(user, /Brand News\. Weekly news/)
  expect(await screen.findByRole('button', { name: 'Unsubscribed' })).toBeTruthy()
  expect(bridge.unsubscribed).toHaveBeenCalledWith({ accountId: ACCOUNT, addresses: ['news@brand.example'] })
  expect(screen.queryByRole('button', { name: 'Unsubscribe' })).toBeNull()
})

it('opens from the list beside the reader with I, and gives focus back to the row', async () => {
  const { user } = mount({ wide: true })
  const first = await screen.findByRole('button', { name: /Ada Lovelace\. ada subject/ })
  first.focus()
  // Beside the reader a sender without a logo takes no room: the name lines up with the subject.
  expect(document.querySelector('[data-thread="ada"] .sender-mark')).toBeNull()
  // The reader beside the list shows the conversation at the cursor.
  await waitFor(() => expect(document.querySelector('[data-message="ada-1"] .sender-button')).toBeTruthy())
  expect(document.activeElement).toBe(first)
  await user.keyboard('i')
  expect(await screen.findByRole('dialog', { name: 'Ada Lovelace' })).toBeTruthy()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(document.activeElement).toBe(first)
})

it('asks again for a conversation’s logo when its newest sender changes, and after a week', async () => {
  const { bridge, rows, synced } = mount()
  await waitFor(() => expect(document.querySelector('[data-thread="news"] .sender-mark img')).toBeTruthy())
  // Someone else replies in the newsletter's conversation: its row no longer shows the brand.
  const news = rows.findIndex((value) => value.id === 'news')
  rows[news] = { ...rows[news]!, from: 'Grace Hopper <grace@example.test>', date: 30, count: 2 }
  await synced(2)
  await waitFor(() => expect(document.querySelector('[data-thread="news"] .sender-mark img')).toBeNull())
  // A decided answer is asked for again once it is a week old, as main's cache keeps it.
  const asked = bridge.senderLogos.mock.calls.length
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 8 * 86400000)
  await synced(3)
  await waitFor(() => expect(bridge.senderLogos.mock.calls.length).toBeGreaterThan(asked))
  clock.mockRestore()
})

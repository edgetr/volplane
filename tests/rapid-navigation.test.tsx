import { aiBridgeStub } from './ai-bridge-stub'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { App } from '../src/renderer/App'
import type { Bridge, Message, Snapshot } from '../src/shared/contracts'

// A burst of j/k faster than the browser runs its scheduler tasks: each key gets its own sync
// render and effects, but nothing in between. Any effect that queues an update on every move
// then keeps React's nested-update count climbing until it throws "Maximum update depth
// exceeded" (React error 185), which the built app hit at automated key rates.
const width = Object.getOwnPropertyDescriptor(window, 'innerWidth')!
const media = Object.getOwnPropertyDescriptor(window, 'matchMedia')
const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')!.get!
const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')!.get!
let restoreGeometry: () => void = () => {}

beforeEach(() => {
  // jsdom's zero-height list renders every cached row. Give it an ordinary viewport so each
  // key exercises the real virtual window, including focusRow bringing offscreen rows into it.
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1400 })
  const listHeight = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
    return this.classList.contains('list-scroll') ? 640 : clientHeight.call(this)
  })
  const rowHeight = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('row') ? 40 : offsetHeight.call(this)
  })
  restoreGeometry = () => {
    listHeight.mockRestore()
    rowHeight.mockRestore()
    Object.defineProperty(window, 'innerWidth', width)
    if (media) Object.defineProperty(window, 'matchMedia', media)
    else delete (window as Partial<Window>).matchMedia
  }
})

afterEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  try {
    cleanup()
  } finally {
    restoreGeometry()
    vi.unstubAllGlobals()
  }
})

const HOUR = 3_600_000

function mount() {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  Element.prototype.scrollIntoView = () => {}
  // Wide, so the reader follows the list's selection too.
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (media: string) => ({
      matches: media.includes('min-width'),
      addEventListener: () => {},
      removeEventListener: () => {}
    })
  })
  const now = Date.now()
  // Rows spread over weeks, so the list carries date headers between them.
  const rows = Array.from({ length: 90 }, (_, index) => ({
    id: `row-${index}`,
    from: `Sender ${index % 5} <sender${index % 5}@example.test>`,
    subject: `Subject ${index}`,
    snippet: '',
    date: now - index * 5 * HOUR,
    unread: index % 3 === 0,
    count: 2,
    attachment: false,
    labels: ['INBOX']
  }))
  const snapshot: Snapshot = {
    status: {
      connection: 'disconnected',
      configured: true,
      account: { id: 'rapid-account', email: 'owner@example.test', name: 'Owner' },
      sync: 'idle',
      notice: null,
      lastSync: 1,
      hasMore: false,
      cachedCount: rows.length,
      canModify: false
    },
    rows
  }
  const message = (threadId: string, index: number): Message => ({
    id: `${threadId}-m${index}`,
    threadId,
    from: `Sender ${index % 2} <sender${index % 2}@example.test>`,
    to: 'owner@example.test',
    rfcMessageId: `<${threadId}-${index}@example.test>`,
    subject: `Subject ${threadId}`,
    date: index,
    labels: ['INBOX'],
    text: 'Notes',
    html: '<p>Notes</p>',
    attachments: []
  })
  window.volplane = {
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
    mailbox: vi.fn(async () => snapshot),
    sends: vi.fn(async () => []),
    schedules: vi.fn(async () => []),
    contactContext: vi.fn(async ({ address }: { address: string }) => ({
      address,
      names: [address],
      threads: [],
      cachedMessages: 1,
      provenance: 'downloaded_headers' as const
    })),
    thread: vi.fn(async ({ id }: { id: string }) => ({
      id,
      messages: [0, 1, 2, 3, 4].map((index) => message(id, index))
    })),
    bindReader: () => new Promise(() => {}),
    releaseReader: async () => null,
    aiSource: () => new Promise(() => {}),
    aiScope: () => new Promise(() => {}),
    workflow: vi.fn(async () => {
      throw new Error('isolated workflow boundary')
    })
  } as unknown as Bridge
  render(<App />)
}

// Keys dispatched the way the browser delivers them, with only microtasks (where React runs
// sync work) between one key and the next.
async function burst(keys: string, times: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const errors: string[] = []
  const caught = (event: ErrorEvent) => {
    errors.push(String(event.error ?? event.message))
    event.preventDefault()
  }
  const original = console.error
  const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    const text = args.map(String).join(' ')
    if (text.includes('Maximum update depth')) errors.push(text)
    else if (!text.includes('not wrapped in act')) original(...args)
  })
  window.addEventListener('error', caught)
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false
  try {
    for (let index = 0; index < times; index++) {
      signal.throwIfAborted()
      const key = keys[index % keys.length]!
      const target = document.activeElement ?? document.body
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      target.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true }))
      for (let tick = 0; tick < 5; tick++) await Promise.resolve()
      signal.throwIfAborted()
    }
  } finally {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    window.removeEventListener('error', caught)
    spy.mockRestore()
  }
  return errors
}

const selectedLabel = () =>
  document.querySelector('.mail-row.selected')?.getAttribute('aria-label') ?? ''

// Hundreds of keys through the whole window: a ceiling for slower machines, not a speed budget.
// This full renderer burst takes about 121 s on Windows under suite load; no keys are omitted.
const burstTimeout = process.platform === 'win32' ? 180_000 : 90_000
it(
  'a burst of j/k in the inbox never trips the update-depth limit',
  { timeout: burstTimeout },
  async ({ signal }) => {
    mount()
    const first = await screen.findByRole('button', { name: /Selected.*Subject 0\./ })
    signal.throwIfAborted()
    await waitFor(() => expect(document.querySelectorAll('.mail-row').length).toBeLessThan(90))
    signal.throwIfAborted()
    act(() => first.focus())
    expect(await burst('j', 60, signal)).toEqual([])
    // Every key moved the selection, so none was lost on the way.
    expect(selectedLabel()).toMatch(/Subject 60\./)
    expect(await burst('jjk', 60, signal)).toEqual([])
    expect(selectedLabel()).toMatch(/Subject 80\./)
    expect(await burst('k', 70, signal)).toEqual([])
    expect(selectedLabel()).toMatch(/Subject 10\./)
    expect(document.activeElement).toBe(document.querySelector('.mail-row.selected'))
  }
)

it(
  'a burst of j/k and p in a conversation never trips the update-depth limit',
  { timeout: burstTimeout },
  async ({ signal }) => {
    mount()
    const first = await screen.findByRole('button', { name: /Selected.*Subject 0\./ })
    signal.throwIfAborted()
    await waitFor(() => expect(document.querySelectorAll('.mail-row').length).toBeLessThan(90))
    signal.throwIfAborted()
    act(() => first.focus())
    await act(async () => {
      first.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      )
    })
    await waitFor(() => expect(document.querySelectorAll('.message')).toHaveLength(5))
    expect(await burst('j', 60, signal)).toEqual([])
    expect(await burst('jk', 60, signal)).toEqual([])
    expect(await burst('p', 60, signal)).toEqual([])
    expect(await burst('kp', 60, signal)).toEqual([])
    await waitFor(() => expect(document.querySelectorAll('.message')).toHaveLength(5))
  }
)

import { aiBridgeStub } from './ai-bridge-stub'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/renderer/App'
import type { Bridge, Snapshot } from '../src/shared/contracts'

afterEach(cleanup)

const message = (id: string, date: number) => ({
  id,
  threadId: 'long',
  from: 'Ada Lovelace <ada@example.test>',
  to: 'owner@example.test',
  subject: 'Long conversation',
  date,
  labels: [] as string[],
  text: `${id} body`,
  html: '',
  attachments: []
})

// The reader open on a two-message conversation whose scroller is 400px tall over 2000px.
async function mountReading(messages = [message('first', 1), message('second', 2)]) {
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
  const snapshot: Snapshot = {
    status: {
      connection: 'connected',
      configured: true,
      account: { id: 'scroll-account', email: 'owner@example.test', name: 'Owner' },
      sync: 'idle',
      notice: null,
      lastSync: 1,
      hasMore: false,
      cachedCount: 1,
      canModify: true
    },
    rows: [
      {
        id: 'long',
        from: 'Ada Lovelace <ada@example.test>',
        subject: 'Long conversation',
        snippet: '',
        date: 0,
        unread: false,
        count: messages.length,
        attachment: false,
        labels: ['INBOX']
      }
    ]
  }
  const thread = { id: 'long', messages }
  let readerListener: (id: string, repeat: boolean) => void = () => {}
  window.volplane = {
    ...aiBridgeStub,
    snapshot: vi.fn(async () => snapshot),
    onStatus: () => () => {},
    onDraft: () => () => {},
    onOpenDraft: () => () => {},
    onReaderShortcut: (listener: (id: string, repeat: boolean) => void) => {
      readerListener = listener
      return () => {}
    },
    onMenuCommand: () => () => {},
    publishCommands: vi.fn(async () => null),
    labels: vi.fn(async () => []),
    operations: vi.fn(async () => []),
    mailbox: vi.fn(async () => snapshot),
    sends: vi.fn(async () => []),
    contactContext: vi.fn(async () => {
      throw new Error('isolated contact boundary')
    }),
    thread: vi.fn(async () => thread),
    refreshThread: vi.fn(async () => thread),
    bindReader: vi.fn(async ({ messageId }: { messageId: string }) => ({
      token:
        messageId === 'first'
          ? '1b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10'
          : '3b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10',
      name: `volplane-message-body:${messageId === 'first' ? '2' : '4'}b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10`
    })),
    releaseReader: vi.fn(async () => null),
    measureMessage: vi.fn(async () => ({ height: 900 })),
    // The reply field asks for a draft when it takes focus; it stays a field here.
    createDraft: vi.fn(() => new Promise(() => {})),
    workflow: vi.fn(async () => {
      throw new Error('isolated workflow boundary')
    })
  } as unknown as Bridge
  render(<App />)
  const user = userEvent.setup()
  ;(await screen.findByRole('button', { name: /Long conversation/ })).focus()
  await user.keyboard('{Enter}')
  await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'))
  const scroller = document.querySelector<HTMLElement>('.reader-scroll')!
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 })
  return {
    user,
    scroller,
    heading: document.activeElement as HTMLElement,
    // A key main forwards from the focused message body.
    readerShortcut: (id: string, repeat = false) => act(() => readerListener(id, repeat))
  }
}

const chain = () => Array.from({ length: 12 }, (_, index) => message('m' + index, index + 1))
const headerFor = (index: number) =>
  document.querySelector<HTMLButtonElement>(`[data-message="m${index}"] .message-header`)

it('keeps unread mail visible and reveals history without skipping a message on P or N', async () => {
  const messages = chain()
  messages[4]!.labels = ['UNREAD']
  const { user } = await mountReading(messages)
  expect(headerFor(0)).toBeTruthy()
  expect(headerFor(4)?.getAttribute('aria-expanded')).toBe('true')
  expect(headerFor(9)).toBeNull()
  await user.keyboard('pp')
  await waitFor(() => expect(document.activeElement).toBe(headerFor(9)))
  await user.keyboard('on')
  await waitFor(() => expect(document.activeElement).toBe(headerFor(10)))
  expect(headerFor(9)?.getAttribute('aria-expanded')).toBe('true')
  await user.click(screen.getByRole('button', { name: 'Show 3 more messages' }))
  await waitFor(() => expect(document.activeElement).toBe(headerFor(1)))
  expect(document.querySelectorAll('.message-header')).toHaveLength(12)
})

it('reveals all headers on Shift+O and keeps them reachable after collapse', async () => {
  const { user } = await mountReading(chain())
  expect(headerFor(5)).toBeNull()
  await user.keyboard('{Shift>}o{/Shift}')
  expect(document.querySelectorAll('.message.expanded')).toHaveLength(12)
  await user.keyboard('{Shift>}o{/Shift}')
  expect(document.querySelectorAll('.message.collapsed')).toHaveLength(12)
})

it('keeps the message toggle focused across repeated expansion and collapse', async () => {
  const { user } = await mountReading()
  await user.keyboard('p')
  const header = document.querySelector('[data-message="first"] .message-header')!
  await waitFor(() => expect(document.activeElement).toBe(header))
  for (const key of ['{Enter}', 'o']) {
    await user.keyboard(key)
    expect(header.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(header)
    await user.keyboard(key)
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(header)
  }
})

it('collapsing a message from its isolated body returns to its header', async () => {
  const { readerShortcut } = await mountReading()
  const frame = document.querySelector<HTMLIFrameElement>('[data-message="second"] iframe.mail-body')!
  frame.focus()
  readerShortcut('expandMessage')
  expect(document.activeElement).toBe(document.querySelector('[data-message="second"] .message-header'))
  expect(document.activeElement?.getAttribute('aria-expanded')).toBe('false')
})

it('the scroll keys move the conversation from the heading and a message header', async () => {
  const { user, scroller, heading } = await mountReading()
  const keys: [string, number][] = [
    ['{ArrowDown}', 40],
    ['{ArrowDown}', 80],
    [' ', 440],
    ['{Shift>} {/Shift}', 80],
    ['{PageDown}', 440],
    ['{PageUp}', 80],
    ['{End}', 1600],
    ['{ArrowDown}', 1600],
    ['{Home}', 0],
    ['{Meta>}{ArrowDown}{/Meta}', 1600],
    ['{Meta>}{ArrowUp}{/Meta}', 0]
  ]
  for (const [key, top] of keys) {
    await user.keyboard(key)
    expect([key, scroller.scrollTop]).toEqual([key, top])
  }
  expect(document.activeElement).toBe(heading)
  // A held key keeps scrolling.
  fireEvent.keyDown(heading, { key: 'ArrowDown', repeat: true })
  fireEvent.keyDown(heading, { key: 'ArrowDown', repeat: true })
  expect(scroller.scrollTop).toBe(80)
  // Space on a message header pages instead of collapsing it; Enter and O still expand.
  const header = document.querySelector<HTMLElement>('[data-message="second"] .message-header')!
  header.focus()
  await user.keyboard(' ')
  expect(scroller.scrollTop).toBe(440)
  expect(header.getAttribute('aria-expanded')).toBe('true')
  await user.keyboard('{ArrowUp}{Shift>} {/Shift}')
  expect(scroller.scrollTop).toBe(40)
  // Shift+arrows are text selection, not scrolling.
  await user.keyboard('{Shift>}{ArrowDown}{/Shift}')
  expect(scroller.scrollTop).toBe(40)
})

it('keys from inside a message body scroll through main’s reader shortcuts, never while typing', async () => {
  const { user, scroller, readerShortcut } = await mountReading()
  const body = await waitFor(() => {
    const frame = document.querySelector<HTMLIFrameElement>(
      '[data-message="second"] iframe.mail-body'
    )
    expect(frame?.name).toMatch(/^volplane-message-body:4b6a/)
    return frame!
  })
  body.focus()
  readerShortcut('pageDown')
  expect(scroller.scrollTop).toBe(360)
  readerShortcut('scrollDown')
  readerShortcut('scrollDown')
  expect(scroller.scrollTop).toBe(440)
  readerShortcut('scrollBottom')
  expect(scroller.scrollTop).toBe(1600)
  readerShortcut('pageUp')
  expect(scroller.scrollTop).toBe(1240)
  readerShortcut('scrollTop')
  expect(scroller.scrollTop).toBe(0)
  expect(document.activeElement).toBe(body)
  // A forwarded key that arrives once focus has left the body does nothing.
  const field = screen.getByRole('textbox')
  field.focus()
  readerShortcut('scrollBottom')
  expect(scroller.scrollTop).toBe(0)
  // Typing keeps its arrows and spaces.
  await user.keyboard('a b{ArrowDown}{End}{Meta>}{ArrowDown}{/Meta}')
  expect(scroller.scrollTop).toBe(0)
  expect((field as HTMLTextAreaElement).value).toBe('a b')
})

it('Up scrolls to the top of the conversation, then enters its controls; Down returns to where it was', async () => {
  const { user, scroller, heading } = await mountReading()
  const control = (name: string) => screen.getByRole('button', { name })
  await user.keyboard('{ArrowDown}{ArrowDown}{ArrowUp}{ArrowUp}')
  expect(scroller.scrollTop).toBe(0)
  expect(document.activeElement).toBe(heading)
  // A held Up stops at the top.
  fireEvent.keyDown(heading, { key: 'ArrowUp', repeat: true })
  expect(document.activeElement).toBe(heading)
  await user.keyboard('{ArrowUp}')
  expect(document.activeElement).toBe(control('Back to list'))
  // Left and Right cross the controls in visual order, past the disabled previous and next
  // conversation buttons (this is the only one), and stop at the ends.
  const order: [string, string][] = [
    ['{ArrowLeft}', 'Back to list'],
    ['{ArrowRight}', 'New message'],
    ['{ArrowRight}', 'New message'],
    ['{ArrowLeft}', 'Back to list']
  ]
  for (const [key, name] of order) {
    await user.keyboard(key)
    expect([key, document.activeElement?.getAttribute('aria-label')]).toEqual([key, name])
  }
  await user.keyboard('{ArrowDown}')
  expect(document.activeElement).toBe(heading)
  expect(scroller.scrollTop).toBe(0)
  // From a message header, and back to it.
  const header = document.querySelector<HTMLElement>('[data-message="second"] .message-header')!
  header.focus()
  await user.keyboard('{ArrowUp}')
  expect(document.activeElement).toBe(control('Back to list'))
  await user.keyboard('{ArrowDown}')
  expect(document.activeElement).toBe(header)
  // Never from the reply field.
  const field = screen.getByRole('textbox')
  field.focus()
  await user.keyboard('{ArrowUp}')
  expect(document.activeElement).toBe(field)
})

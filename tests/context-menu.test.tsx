import { aiBridgeStub } from './ai-bridge-stub'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/renderer/App'
import { textMenu } from '../src/main/text-menu'
import type { Bridge, Snapshot } from '../src/shared/contracts'

afterEach(cleanup)

function mount(ids = ['menu-a', 'menu-b', 'menu-c']) {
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
  const snapshot: Snapshot = {
    status: {
      connection: 'connected',
      configured: true,
      account: { id: 'menu-account', email: 'owner@example.test', name: 'Owner' },
      sync: 'idle',
      notice: null,
      lastSync: 1,
      hasMore: false,
      cachedCount: ids.length,
      canModify: true
    },
    rows: ids.map((id) => ({
      id,
      from: '',
      subject: id,
      snippet: '',
      date: 0,
      unread: true,
      count: 1,
      attachment: false,
      labels: ['INBOX', 'UNREAD']
    }))
  }
  const prepare = vi.fn().mockRejectedValue(new Error('isolated preview boundary'))
  const bulk = vi.fn().mockRejectedValue(new Error('isolated bulk boundary'))
  const thread = vi.fn()
  let statusListener: (status: Snapshot['status']) => void = () => {}
  window.volplane = {
    ...aiBridgeStub,
    snapshot: vi.fn(async () => ({ ...snapshot, rows: [...snapshot.rows] })),
    onStatus: (listener: typeof statusListener) => {
      statusListener = listener
      return () => {}
    },
    onDraft: () => () => {},
    onOpenDraft: () => () => {},
    onReaderShortcut: () => () => {},
    onMenuCommand: () => () => {},
    publishCommands: vi.fn(async () => null),
    labels: vi.fn(async () => [{ id: 'Label_1', name: 'Projects', type: 'user' }]),
    operations: vi.fn(async () => []),
    mailbox: vi.fn(async () => snapshot),
    prepareAction: prepare,
    bulkAction: bulk,
    thread,
    sends: vi.fn(async () => []),
    workflow: vi.fn(async () => {
      throw new Error('isolated workflow boundary')
    })
  } as unknown as Bridge
  render(<App />)
  // A sync that drops conversations, as when another client archives them.
  const syncWithout = (id: string) => {
    snapshot.rows = snapshot.rows.filter((row) => row.id !== id)
    act(() => statusListener(snapshot.status))
  }
  return { prepare, bulk, thread, syncWithout }
}
const row = (id: string) => screen.getByRole('button', { name: new RegExp(`${id}\\. 1 message\\.$`) })

it('right-click selects the row without opening it and acts on it', async () => {
  const state = mount()
  await screen.findByRole('button', { name: /Selected.*menu-a/ })
  expect(fireEvent.contextMenu(row('menu-b'), { clientX: 140, clientY: 90 })).toBe(false)
  expect(screen.getByRole('menu', { name: 'Conversation actions' })).toBeTruthy()
  expect(row('menu-b').getAttribute('aria-label')).toMatch(/^Selected\./)
  expect(state.thread).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('menuitem', { name: /^Mark done/ }))
  await waitFor(() =>
    expect(state.prepare).toHaveBeenCalledWith(expect.objectContaining({ threadIds: ['menu-b'] }))
  )
  expect(screen.queryByRole('menu')).toBeNull()
})

it('Shift+F10 opens the menu on the focused row, letters stay inert and Escape returns focus', async () => {
  const state = mount()
  const user = userEvent.setup()
  const first = await screen.findByRole('button', { name: /Selected.*menu-a/ })
  first.focus()
  await user.keyboard('{Shift>}{F10}{/Shift}')
  expect(screen.getByRole('menu', { name: 'Conversation actions' })).toBeTruthy()
  expect(document.activeElement?.textContent).toMatch(/^Open conversation/)
  await user.keyboard('{ArrowDown}')
  expect(document.activeElement?.textContent).toMatch(/^Mark done/)
  const enabled = screen.getAllByRole('menuitem').filter((item) => !item.hasAttribute('disabled'))
  await user.keyboard('{End}')
  expect(document.activeElement).toBe(enabled.at(-1))
  await user.keyboard('{Home}')
  expect(document.activeElement).toBe(enabled[0])
  await user.keyboard('e')
  expect(state.prepare).not.toHaveBeenCalled()
  expect(screen.getByRole('menu')).toBeTruthy()
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('menu')).toBeNull()
  expect(document.activeElement).toBe(first)
  fireEvent.keyDown(first, { key: 'ContextMenu' })
  expect(screen.getByRole('menu', { name: 'Conversation actions' })).toBeTruthy()
  await user.keyboard('{Tab}')
  expect(screen.queryByRole('menu')).toBeNull()
  expect(document.activeElement).toBe(first)
})

it('a checked row acts on the checked set; an unchecked row acts alone and keeps the checks', async () => {
  const state = mount()
  const user = userEvent.setup()
  ;(await screen.findByRole('button', { name: /Selected.*menu-a/ })).focus()
  await user.keyboard('xjx')
  expect(screen.getByText('2 selected')).toBeTruthy()
  fireEvent.contextMenu(row('menu-c'), { clientX: 10, clientY: 10 })
  expect(screen.getByText('2 selected')).toBeTruthy()
  expect(screen.getByRole('menuitem', { name: /Remind me/ }).hasAttribute('disabled')).toBe(false)
  await user.click(screen.getByRole('menuitem', { name: /Move to Trash/ }))
  await waitFor(() =>
    expect(state.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'trash', threadIds: ['menu-c'] })
    )
  )
  expect(screen.getByText('2 selected')).toBeTruthy()
  fireEvent.contextMenu(row('menu-c'), { clientX: 10, clientY: 10 })
  await user.click(screen.getByRole('menuitem', { name: /Labels/ }))
  await user.click(await screen.findByRole('button', { name: 'Projects' }))
  await waitFor(() =>
    expect(state.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'applyLabel', labelId: 'Label_1', threadIds: ['menu-c'] })
    )
  )
  fireEvent.contextMenu(row('menu-a'), { clientX: 10, clientY: 10 })
  expect(screen.getByRole('menuitem', { name: /Deselect conversation/ })).toBeTruthy()
  expect(screen.getByRole('menuitem', { name: /Remind me/ }).hasAttribute('disabled')).toBe(true)
  await user.click(screen.getByRole('menuitem', { name: /Mark read/ }))
  await waitFor(() =>
    expect(state.bulk).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'read', threadIds: ['menu-a', 'menu-b'] })
    )
  )
})

it('an open menu acts only on checked rows still in the list', async () => {
  const state = mount()
  const user = userEvent.setup()
  ;(await screen.findByRole('button', { name: /Selected.*menu-a/ })).focus()
  await user.keyboard('xjx')
  fireEvent.contextMenu(row('menu-a'), { clientX: 10, clientY: 10 })
  state.syncWithout('menu-b')
  await waitFor(() => expect(screen.queryByRole('button', { name: /menu-b\. 1 message\.$/ })).toBeNull())
  expect(screen.getByRole('menu', { name: 'Conversation actions' })).toBeTruthy()
  expect(screen.getByRole('menuitem', { name: /Remind me/ }).hasAttribute('disabled')).toBe(false)
  await user.click(screen.getByRole('menuitem', { name: /Move to Trash/ }))
  await waitFor(() =>
    expect(state.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'trash', threadIds: ['menu-a'] })
    )
  )
})

it('native text menu offers Copy Link only for web and mail links', () => {
  const actions = { lookUp: vi.fn(), copyLink: vi.fn() }
  const params = (selectionText: string, linkURL = '', canCopy = !!selectionText) =>
    ({ selectionText, linkURL, editFlags: { canCopy } }) as Parameters<typeof textMenu>[0]
  const labels = (value: ReturnType<typeof textMenu>) =>
    value.map((item) => item.label ?? item.role ?? item.type)
  expect(textMenu(params(''), actions)).toEqual([])
  for (const unsafe of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x'])
    expect(textMenu(params('', unsafe), actions)).toEqual([])
  const link = textMenu(params('', 'mailto:owner@example.test'), actions)
  expect(labels(link)).toEqual(['Copy Link'])
  link[0]?.click?.({} as never, undefined, {} as never)
  expect(actions.copyLink).toHaveBeenCalledWith('mailto:owner@example.test')
})

it('a selection offers Look Up only where the system has it (macOS); elsewhere Copy alone', () => {
  const params = { selectionText: 'volplane', linkURL: '', editFlags: { canCopy: true } } as Parameters<typeof textMenu>[0]
  const labels = (value: ReturnType<typeof textMenu>) => value.map((item) => item.label ?? item.role ?? item.type)
  expect(labels(textMenu(params, { lookUp: vi.fn(), copyLink: vi.fn() }))).toEqual(['Look Up “volplane”', 'separator', 'copy'])
  expect(labels(textMenu(params, { copyLink: vi.fn() }))).toEqual(['copy'])
})

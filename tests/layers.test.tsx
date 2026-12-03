import { aiBridgeStub } from './ai-bridge-stub'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/renderer/App'
import { Composer } from '../src/renderer/Composer'
import { escapeFor, focusHeld, heldSince, type Layer } from '../src/renderer/layers'
import { DraftView } from '../src/shared/drafts'
import type { Bridge, Snapshot, Status } from '../src/shared/contracts'

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
})

it('one Escape belongs to the topmost layer: menu, dialog, drawer, Ask AI, composer, view', () => {
  document.body.innerHTML = `
    <section data-layer="composer"><textarea id="composer"></textarea></section>
    <aside data-layer="ask" data-state="open"><input id="ask"></aside>
    <div role="dialog" data-layer="drawer" data-state="open"></div>
    <div role="dialog" data-state="open"></div>
    <div role="menu"></div>`
  const layers: Layer[] = ['menu', 'dialog', 'drawer', 'ask', 'composer', 'view']
  const owners = (target: string) => {
    const seen: Layer[] = []
    const record = (event: KeyboardEvent) => {
      seen.push(...layers.filter((layer) => escapeFor(event, layer)))
    }
    window.addEventListener('keydown', record)
    fireEvent.keyDown(document.getElementById(target)!, { key: 'Escape' })
    window.removeEventListener('keydown', record)
    // Exactly the owner and the layers above it (which are closed) may act on it.
    expect(seen).toEqual(layers.slice(0, layers.indexOf(seen.at(-1)!) + 1))
    return seen.at(-1)
  }
  const remove = (selector: string) => document.querySelector(selector)!.remove()
  expect(owners('ask')).toBe('menu')
  remove('[role="menu"]')
  expect(owners('ask')).toBe('dialog')
  remove('[role="dialog"]:not([data-layer])')
  expect(owners('ask')).toBe('drawer')
  // A drawer that is animating closed no longer counts.
  document.querySelector('[data-layer="drawer"]')!.setAttribute('data-state', 'closed')
  expect(owners('ask')).toBe('ask')
  // Ask AI takes Escape only from inside the panel.
  expect(owners('composer')).toBe('composer')
  remove('[data-layer="composer"]')
  expect(owners('ask')).toBe('ask')
  remove('[data-layer="ask"]')
  document.body.append(Object.assign(document.createElement('input'), { id: 'view' }))
  expect(owners('view')).toBe('view')
})

it('automatic focus moves wait for an open menu or dialog, not for the drawer sliding out', () => {
  document.body.innerHTML = `
    <div role="dialog" data-layer="drawer" data-state="open"><button id="item"></button></div>
    <button id="row"></button>`
  const row = document.getElementById('row')!
  row.focus()
  const held = heldSince()
  expect(focusHeld()).toBe(true)
  expect(held()).toBe(true)
  // Closed by a view's key or entry, it stays in the document while it slides out.
  document.querySelector('[data-layer="drawer"]')!.setAttribute('data-state', 'closed')
  expect(focusHeld()).toBe(false)
  expect(held()).toBe(false)
  document.body.insertAdjacentHTML('beforeend', '<div role="menu"></div>')
  expect(focusHeld()).toBe(true)
})

it('an Escape already handled, or typed while composing, belongs to no layer', () => {
  document.body.innerHTML = '<input id="field">'
  const field = document.getElementById('field')!
  const results: boolean[] = []
  const record = (event: KeyboardEvent) => results.push(escapeFor(event, 'view'))
  field.addEventListener('keydown', (event) => {
    if ((event.target as HTMLInputElement).value === 'handled') event.preventDefault()
  })
  window.addEventListener('keydown', record)
  fireEvent.keyDown(field, { key: 'Escape', isComposing: true })
  ;(field as HTMLInputElement).value = 'handled'
  fireEvent.keyDown(field, { key: 'Escape' })
  ;(field as HTMLInputElement).value = ''
  fireEvent.keyDown(field, { key: 'Escape' })
  fireEvent.keyDown(field, { key: 'Enter' })
  window.removeEventListener('keydown', record)
  expect(results).toEqual([false, false, true, false])
})

const row = (id: string, unread = true) => ({
  id,
  from: 'Ada <ada@example.invalid>',
  subject: id,
  snippet: '',
  date: 0,
  unread,
  count: 1,
  attachment: false,
  labels: unread ? ['INBOX', 'UNREAD'] : ['INBOX']
})

// The inbox with Ask AI open and focus in its input; `keys` are pressed on the selected row first.
async function mountAsk(keys = '') {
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
      account: { id: 'layer-account', email: 'owner@example.test', name: 'Owner' },
      sync: 'idle',
      notice: null,
      lastSync: 1,
      hasMore: false,
      cachedCount: 2,
      canModify: true
    },
    rows: [row('layer-a'), row('layer-b')]
  }
  let pushStatus: (status: Status) => void = () => {}
  window.volplane = {
    ...aiBridgeStub,
    snapshot: vi.fn(async () => snapshot),
    onStatus: (listener: (status: Status) => void) => {
      pushStatus = listener
      return () => {}
    },
    onDraft: () => () => {},
    onOpenDraft: () => () => {},
    onReaderShortcut: () => () => {},
    onMenuCommand: () => () => {},
    publishCommands: vi.fn(async () => null),
    labels: vi.fn(async () => []),
    operations: vi.fn(async () => []),
    mailbox: vi.fn(async () => snapshot),
    prepareAction: vi.fn().mockRejectedValue(new Error('isolated preview boundary')),
    sends: vi.fn(async () => []),
    workflow: vi.fn(async () => {
      throw new Error('isolated workflow boundary')
    })
  } as unknown as Bridge
  render(<App />)
  const user = userEvent.setup()
  const selected = await screen.findByRole('button', { name: /Selected.*layer-a/ })
  selected.focus()
  if (keys) await user.keyboard(keys)
  await user.keyboard('{Meta>}j{/Meta}')
  const input = await screen.findByRole('textbox', { name: 'Ask AI' })
  expect(document.activeElement).toBe(input)
  const ask = () => screen.queryByRole('complementary', { name: 'Ask AI' })
  // A finished sync that leaves the cache holding `rows`.
  const sync = (rows: Snapshot['rows']) =>
    act(async () => {
      snapshot.rows = rows
      snapshot.status = { ...snapshot.status, lastSync: snapshot.status.lastSync! + 1 }
      pushStatus(snapshot.status)
    })
  return { user, input, ask, selected, sync }
}

it('sync taking the selected row out of a filter leaves focus in Ask AI', async () => {
  const { user, input, sync } = await mountAsk('{Shift>}U{/Shift}')
  // Read in another client, so it leaves the unread filter: selection moves on, focus stays put.
  await sync([row('layer-a', false), row('layer-b')])
  await screen.findByRole('button', { name: /Selected.*layer-b/ })
  await act(() => new Promise((resolve) => requestAnimationFrame(resolve)))
  expect(document.activeElement).toBe(input)
  await user.keyboard('e')
  expect((input as HTMLTextAreaElement).value).toBe('e')
})

it('Escape closes a dialog or a menu over Ask AI and leaves the panel open', async () => {
  const { user, input, ask } = await mountAsk()
  await user.keyboard('{Meta>}k{/Meta}')
  expect(screen.getByRole('dialog', { name: 'Volplane commands' })).toBeTruthy()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(ask()?.getAttribute('data-state')).toBe('open')
  await waitFor(() => expect(document.activeElement).toBe(input))

  fireEvent.contextMenu(screen.getByRole('button', { name: /layer-b/ }), {
    clientX: 20,
    clientY: 20
  })
  const menu = screen.getByRole('menu')
  expect(menu.contains(document.activeElement)).toBe(true)
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('menu')).toBeNull()
  expect(ask()?.getAttribute('data-state')).toBe('open')
})

it('Escape in Ask AI over an open composer closes only Ask AI', async () => {
  const view = DraftView.parse({
    id: 'layer_draft',
    accountId: 'account',
    mode: 'new',
    threadId: null,
    inReplyTo: '',
    references: '',
    messageId: '<layer_draft@invalid>',
    version: 0,
    revision: 0,
    fields: {
      from: 'owner@example.invalid',
      to: '',
      cc: '',
      bcc: '',
      subject: '',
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
    recoveries: []
  })
  const closed = vi.fn(),
    askClosed = vi.fn()
  window.volplane = {
    schedules: async () => [],
    sends: async () => [],
    onDraft: () => () => {},
    onCloseDraft: () => () => {},
    onComposerCloseCancelled: () => () => {},
    releaseComposer: vi.fn(async () => null)
  } as unknown as Bridge
  const status = {
    connection: 'disconnected',
    configured: true,
    account: { id: 'account', email: 'owner@example.invalid', name: 'Owner' },
    sync: 'idle',
    notice: null,
    lastSync: 1,
    hasMore: false,
    cachedCount: 0,
    canModify: false
  } as Status
  render(
    <>
      <Composer initial={view} status={status} popup={false} onClose={closed} />
      <aside
        data-layer="ask"
        data-state="open"
        onKeyDown={(event) => {
          if (escapeFor(event.nativeEvent, 'ask')) askClosed()
        }}
      >
        <input aria-label="Question" />
      </aside>
    </>
  )
  await act(async () => {
    fireEvent.keyDown(screen.getByLabelText('Question'), { key: 'Escape' })
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  expect(askClosed).toHaveBeenCalledOnce()
  expect(closed).not.toHaveBeenCalled()
  await act(async () => {
    fireEvent.keyDown(screen.getByLabelText('Subject'), { key: 'Escape' })
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  expect(closed).toHaveBeenCalled()
  expect(askClosed).toHaveBeenCalledOnce()
})

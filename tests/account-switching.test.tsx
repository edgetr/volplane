import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useLayoutEffect } from 'react'
import { App } from '../src/renderer/App'
import { DraftView } from '../src/shared/drafts'
import { type Bridge, type Label, MailOperation, type Snapshot, type Thread } from '../src/shared/contracts'
import type { AccountsView } from '../src/shared/accounts'
import { aiBridgeStub } from './ai-bridge-stub'

const composer = vi.hoisted(() => ({
  close: undefined as undefined | (() => Promise<boolean>),
  closes: 0
}))
vi.mock('../src/renderer/Composer', () => ({
  Composer: ({
    closeRef,
    onClose
  }: {
    closeRef?: { current: (() => Promise<boolean>) | null }
    onClose: () => void
  }) => {
    useLayoutEffect(() => {
      if (closeRef)
        closeRef.current = async () => {
          composer.closes++
          const saved = (await composer.close?.()) ?? true
          if (saved) onClose()
          return saved
        }
      return () => {
        if (closeRef) closeRef.current = null
      }
    }, [closeRef, onClose])
    return <div data-layer="composer">Original account composer</div>
  }
}))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  composer.close = undefined
  composer.closes = 0
})
const identity = (id: string) => ({
  id,
  email: `${id}@example.test`,
  name: id,
  label: id === 'work' ? 'Work' : 'Personal',
  provider: 'gmail' as const
})
// `opened`: the window was made for a notification, whose conversation preload hands over as soon
// as the window listens, before its first list has come.
function mount(connected = false, opened?: { accountId: string; id: string }) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  })
  Element.prototype.scrollIntoView = () => {}
  let selected = 'work',
    statusListener: (value: Snapshot['status']) => void = () => {},
    threadListener: (value: { accountId: string; id: string }) => void = () => {},
    menuListener: Parameters<Bridge['onMenuCommand']>[0] = () => {},
    draftListener: (value: { accountId: string; id: string }) => void = () => {}
  const snapshot = (id = selected): Snapshot => ({
    status: {
      account: identity(id),
      configured: true,
      connection: connected ? 'connected' : 'disconnected',
      sync: 'idle',
      notice: null,
      lastSync: 1,
      cachedCount: 1,
      hasMore: false,
      canModify: connected
    },
    rows: [
      {
        id: 'same-remote-id',
        from: 'Sender',
        subject: `${id} cached conversation`,
        snippet: '',
        date: 1,
        unread: false,
        count: 1,
        attachment: false,
        labels: ['INBOX']
      }
    ]
  })
  const view = (): AccountsView => ({
    accounts: ['work', 'personal'].map((id) => ({
      account: identity(id),
      configured: true,
      connection: connected ? 'connected' : 'disconnected',
      sync: 'idle',
      notice: null,
      unread: 0,
      canModify: connected
    })),
    selectedAccountId: selected,
    connecting: false,
    configured: true
  })
  const selectAccount = vi.fn(async ({ accountId }: { accountId: string }) => {
    selected = accountId
    return snapshot()
  })
  const holdInput = vi.fn(async () => null)
  const api = {
    ...aiBridgeStub,
    accounts: vi.fn(async () => view()),
    onAccounts: () => () => {},
    selectAccount,
    holdInput,
    snapshot: vi.fn(async () => snapshot()),
    onStatus: (callback: typeof statusListener) => {
      statusListener = callback
      return () => {}
    },
    onDraft: () => () => {},
    onOpenDraft: () => () => {},
    onOpenAccountThread: (callback: typeof threadListener) => {
      threadListener = callback
      // Handed over once, as preload does.
      const value = opened
      opened = undefined
      if (value) queueMicrotask(() => callback(value))
      return () => {}
    },
    onOpenAccountDraft: (callback: typeof draftListener) => {
      draftListener = callback
      return () => {}
    },
    onReaderShortcut: () => () => {},
    onMenuCommand: (callback: typeof menuListener) => { menuListener = callback; return () => {} },
    publishCommands: vi.fn<Bridge['publishCommands']>(async () => null),
    labels: vi.fn<Bridge['labels']>(async () => []),
    operations: vi.fn<Bridge['operations']>(async () => []),
    workflow: async () => ({ state: { splits: [], snippets: [], signatures: [] }, splits: [] }),
    identities: async () => [],
    drafts: async () => [],
    mailbox: async () => snapshot(),
    thread: vi.fn<({ id }: { id: string }) => Promise<Thread>>(),
    showDraft: vi.fn(async () =>
      DraftView.parse({
        id: 'same-draft',
        accountId: 'work',
        mode: 'new',
        threadId: null,
        inReplyTo: '',
        references: '',
        messageId: '<same@example.test>',
        version: 0,
        revision: 0,
        fields: {
          from: 'work@example.test',
          to: '',
          cc: '',
          bcc: '',
          subject: '',
          html: '',
          text: '',
          format: 'plain',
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
    ),
    bindReader: () => new Promise(() => {}),
    releaseReader: async () => null,
    aiSource: () => new Promise(() => {}),
    aiScope: () => new Promise(() => {})
  }
  window.volplane = api as unknown as Bridge
  render(<App />)
  return {
    api,
    snapshot,
    selectAccount,
    holdInput,
    status: (value: Snapshot['status']) => statusListener(value),
    thread: (value: { accountId: string; id: string }) => threadListener(value),
    menu: (id: Parameters<typeof menuListener>[0]) => menuListener(id),
    draft: (value: { accountId: string; id: string }) => draftListener(value)
  }
}
async function switchTo(name: 'Work' | 'Personal') {
  fireEvent.click(await screen.findByRole('button', { name: /^Account:/ }))
  fireEvent.click(await screen.findByRole('menuitemradio', { name: new RegExp(`^${name}`) }))
}
// Edit label and Remove are in each account row's More menu (Settings → Account).
const rowMenu = (index: number, item: string) => {
  fireEvent.click(screen.getAllByRole('button', { name: /^More for / })[index]!)
  fireEvent.click(screen.getByRole('menuitem', { name: item }))
}
it('fences late same-ID thread and status callbacks after switching account', async () => {
  const mounted = mount()
  let resolve!: (thread: Thread) => void
  mounted.api.thread.mockImplementation(
    () =>
      new Promise<Thread>((done) => {
        resolve = done
      })
  )
  fireEvent.click(await screen.findByRole('button', { name: /work cached conversation/ }))
  await waitFor(() => expect(mounted.api.thread).toHaveBeenCalled())
  await switchTo('Personal')
  await screen.findByRole('button', { name: /personal cached conversation/ })
  await act(async () => {
    resolve({
      id: 'same-remote-id',
      messages: [
        {
          id: 'same-message',
          threadId: 'same-remote-id',
          from: 'Sender',
          to: 'work@example.test',
          subject: 'Old Work response',
          date: 1,
          labels: ['INBOX'],
          text: 'Private Work body',
          html: '',
          attachments: []
        }
      ]
    })
    mounted.status(mounted.snapshot('work').status)
  })
  expect(screen.queryByText('Private Work body')).toBeNull()
  expect(screen.queryByRole('heading', { name: 'Old Work response' })).toBeNull()
  expect(screen.getByRole('button', { name: /personal cached conversation/ })).toBeTruthy()
  expect(mounted.holdInput).toHaveBeenCalledWith({ held: false })
})
it('waits for the original composer durable close before selecting the other account', async () => {
  const mounted = mount()
  await screen.findByRole('button', { name: /work cached conversation/ })
  await act(async () => mounted.draft({ accountId: 'work', id: 'same-draft' }))
  await screen.findByText('Original account composer')
  let finish!: (value: boolean) => void
  composer.close = () =>
    new Promise<boolean>((resolve) => {
      finish = resolve
    })
  await switchTo('Personal')
  await waitFor(() => expect(composer.closes).toBe(1))
  expect(mounted.selectAccount).not.toHaveBeenCalled()
  await act(async () => finish(true))
  await waitFor(() => expect(mounted.selectAccount).toHaveBeenCalledWith({ accountId: 'personal' }))
  expect(screen.queryByText('Original account composer')).toBeNull()
})
it('keeps the original account and composer when its durable save fails', async () => {
  const mounted = mount()
  await screen.findByRole('button', { name: /work cached conversation/ })
  await act(async () => mounted.draft({ accountId: 'work', id: 'same-draft' }))
  await screen.findByText('Original account composer')
  composer.close = async () => false
  await switchTo('Personal')
  await screen.findByRole('alert')
  expect(mounted.selectAccount).not.toHaveBeenCalled()
  expect(screen.getByText('Original account composer')).toBeTruthy()
})

it('a late startup operation read cannot paint the newly selected account', async () => {
  const mounted = mount()
  let resolve!: (value: unknown[]) => void
  const operations = vi.fn(({ accountId }: { accountId: string }) => accountId === 'work' ? new Promise<unknown[]>(done => { resolve = done }) : Promise.resolve([]))
  mounted.api.operations = operations as unknown as typeof mounted.api.operations
  await screen.findByRole('button', { name: /work cached conversation/ })
  await waitFor(() => expect(operations).toHaveBeenCalledWith({ accountId: 'work' }))
  await switchTo('Personal')
  await screen.findByRole('button', { name: /personal cached conversation/ })
  await waitFor(() => expect(operations).toHaveBeenCalledWith({ accountId: 'personal' }))
  await act(async () => resolve([{ id: 'work_operation', accountId: 'work', action: 'archive', labelId: null, state: 'uncertain', createdAt: 1, updatedAt: 1, undoOf: null, undoneBy: null, items: [{ threadId: 'same-remote-id', messageId: 'work_message', before: ['INBOX'], delta: {add: [], remove: ['INBOX']}, state: 'uncertain', confirmedHistory: null, error: null, undoable: false }] }]))
  expect(screen.queryByText('Mark done uncertain')).toBeNull()
})

it.each(['success', 'failure'] as const)('ignores a prior account label read %s after a switch', async (outcome) => {
  const mounted = mount(true)
  const reads: { accountId: string; resolve: (value: Label[]) => void; reject: (error: Error) => void }[] = []
  mounted.api.labels.mockImplementation(({ accountId }) => new Promise<Label[]>((resolve, reject) => reads.push({ accountId, resolve, reject })))
  const work = await screen.findByRole('button', { name: /work cached conversation/ })
  work.focus()
  fireEvent.keyDown(work, { key: 'l' })
  await screen.findByRole('textbox', { name: 'Find label' })
  await waitFor(() => expect(reads.some(value => value.accountId === 'work')).toBe(true))
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  await switchTo('Personal')
  const personal = await screen.findByRole('button', { name: /personal cached conversation/ })
  personal.focus()
  fireEvent.keyDown(personal, { key: 'l' })
  await screen.findByRole('textbox', { name: 'Find label' })
  await act(async () => reads.filter(value => value.accountId === 'personal').forEach(value => value.resolve([{ id: 'Label_1', name: 'Personal folder', type: 'user' }])))
  await screen.findByRole('button', { name: 'Personal folder' })
  await act(async () => reads.filter(value => value.accountId === 'work').forEach(value => {
    if (outcome === 'success') value.resolve([{ id: 'Label_1', name: 'Private Work folder', type: 'user' }])
    else value.reject(new Error('Private Work label error'))
  }))
  expect(screen.getByRole('button', { name: 'Personal folder' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Private Work folder' })).toBeNull()
  expect(screen.queryByText('Private Work label error')).toBeNull()
})

it('opens the conversation named by a cross-account notification after selecting its mailbox', async () => {
  const mounted = mount()
  mounted.api.thread.mockImplementation(async ({ id }) => ({ id, messages: [{
    id: 'personal-message', threadId: id, from: 'Sender', to: 'personal@example.test',
    subject: 'Personal notification conversation', date: 1, labels: ['INBOX'], text: 'Personal body', html: '', attachments: []
  }] }))
  await screen.findByRole('button', { name: /work cached conversation/ })
  await act(async () => mounted.thread({ accountId: 'personal', id: 'same-remote-id' }))
  await waitFor(() => expect(mounted.selectAccount).toHaveBeenCalledWith({ accountId: 'personal' }))
  await waitFor(() => expect(mounted.api.thread).toHaveBeenCalledWith({ id: 'same-remote-id' }))
  expect(await screen.findByRole('heading', { name: 'Personal notification conversation' })).toBeTruthy()
})

it('a window made for a notification shows its list and the conversation, not Loading… for good', async () => {
  const mounted = mount(false, { accountId: 'work', id: 'same-remote-id' })
  mounted.api.thread.mockImplementation(async ({ id }) => ({ id, messages: [{
    id: 'work-message', threadId: id, from: 'Sender', to: 'work@example.test',
    subject: 'Work notification conversation', date: 1, labels: ['INBOX'], text: 'Work body', html: '', attachments: []
  }] }))
  await waitFor(() => expect(mounted.selectAccount).toHaveBeenCalledWith({ accountId: 'work' }))
  expect(await screen.findByRole('heading', { name: 'Work notification conversation' })).toBeTruthy()
  // Back from the conversation (one pane at a time here), the list is there.
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
  expect(await screen.findByRole('button', { name: /work cached conversation/ })).toBeTruthy()
  expect(screen.queryByRole('heading', { name: 'Loading…' })).toBeNull()
})

it('opens a cross-account draft only after its target mailbox is selected', async () => {
  const mounted = mount()
  const stored = await mounted.api.showDraft()
  mounted.api.showDraft.mockResolvedValue({ ...stored, id: 'personal-draft', accountId: 'personal', fields: { ...stored.fields, from: 'personal@example.test' } })
  mounted.api.showDraft.mockClear()
  await screen.findByRole('button', { name: /work cached conversation/ })
  await act(async () => mounted.draft({ accountId: 'personal', id: 'personal-draft' }))
  await waitFor(() => expect(mounted.selectAccount).toHaveBeenCalledWith({ accountId: 'personal' }))
  await waitFor(() => expect(mounted.api.showDraft).toHaveBeenCalledWith({ accountId: 'personal', id: 'personal-draft' }))
  expect(await screen.findByText('Original account composer')).toBeTruthy()
})

it('does not publish a late created label into the account opened by a notification', async () => {
  const mounted = mount(true)
  let finish!: (value: Label) => void
  const createLabel = vi.fn<Bridge['createLabel']>(() => new Promise(resolve => { finish = resolve }))
  Object.assign(mounted.api, { createLabel })
  mounted.api.labels.mockImplementation(async ({ accountId }) => accountId === 'personal' ? [{ id: 'Label_1', name: 'Personal folder', type: 'user' }] : [])
  mounted.api.thread.mockImplementation(async ({ id }) => ({ id, messages: [{
    id: 'personal-message', threadId: id, from: 'Sender', to: 'personal@example.test',
    subject: 'Personal notification conversation', date: 1, labels: ['INBOX'], text: 'Personal body', html: '', attachments: []
  }] }))
  const work = await screen.findByRole('button', { name: /work cached conversation/ })
  fireEvent.keyDown(work, { key: 'l' })
  const input = await screen.findByRole('textbox', { name: 'New label name' })
  fireEvent.change(input, { target: { value: 'Private Work folder' } })
  fireEvent.submit(input.closest('form')!)
  await waitFor(() => expect(createLabel).toHaveBeenCalledWith({ accountId: 'work', name: 'Private Work folder' }))
  await act(async () => mounted.thread({ accountId: 'personal', id: 'same-remote-id' }))
  await screen.findByRole('heading', { name: 'Personal notification conversation' })
  fireEvent.keyDown(document.body, { key: 'l' })
  await screen.findByRole('button', { name: 'Personal folder' })
  await act(async () => finish({ id: 'Label_1', name: 'Private Work folder', type: 'user' }))
  expect(screen.queryByRole('button', { name: 'Private Work folder' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Personal folder' })).toBeTruthy()
  expect(screen.getByRole('textbox', { name: 'New label name' })).toHaveProperty('value', '')
  expect(screen.getByRole('textbox', { name: 'Find label' })).toHaveProperty('value', '')
})

it('disables and rejects native mail commands behind Settings → Account without moving modal focus', async () => {
  const mounted = mount(true), prepareAction = vi.fn()
  Object.assign(mounted.api, { prepareAction })
  await screen.findByRole('button', { name: /work cached conversation/ })
  // Settings opens on Account from the navigation's gear, its one way in.
  await waitFor(() => expect(document.querySelector('[data-command="settings"]')).toBeTruthy())
  fireEvent.click(document.querySelector<HTMLElement>('[data-command="settings"]')!)
  rowMenu(0, 'Edit label')
  const input = screen.getByRole('textbox', { name: 'Label for work@example.test' })
  input.focus()
  await waitFor(() => expect(mounted.api.publishCommands.mock.calls.at(-1)?.[0].commands.find(value => value.id === 'archive')?.enabled).toBe(false))
  await act(async () => { mounted.menu('archive'); mounted.menu('settings') })
  expect(prepareAction).not.toHaveBeenCalled()
  expect(screen.getAllByRole('dialog')).toHaveLength(1)
  expect(document.activeElement).toBe(input)
})

it('Settings → Account lists the accounts without switching to one: the account menu does that', async () => {
  const mounted = mount(true)
  await screen.findByRole('button', { name: /work cached conversation/ })
  // Settings opens on Account from the navigation's gear, its one way in.
  await waitFor(() => expect(document.querySelector('[data-command="settings"]')).toBeTruthy())
  fireEvent.click(document.querySelector<HTMLElement>('[data-command="settings"]')!)
  expect(await screen.findByRole('heading', { name: 'Account' })).toBeTruthy()
  const personal = [...document.querySelectorAll<HTMLElement>('.accounts-settings .account-identity')].find((row) => row.textContent?.startsWith('Personal'))!
  fireEvent.click(personal)
  expect(mounted.selectAccount).not.toHaveBeenCalled()
  expect(screen.getByRole('dialog')).toBeTruthy()
})

const removal = { sending: false, scheduled: 0, outbox: 0, drafts: 0, clean: false }
async function openAccountSettings() {
  await screen.findByRole('button', { name: /work cached conversation/ })
  // Settings opens on Account from the navigation's gear, its one way in.
  await waitFor(() => expect(document.querySelector('[data-command="settings"]')).toBeTruthy())
  fireEvent.click(document.querySelector<HTMLElement>('[data-command="settings"]')!)
}
it('removing the account on screen from Settings → Account brings the next account on screen and keeps Settings open', async () => {
  const mounted = mount(true)
  const removeAccount = vi.fn(async () => mounted.snapshot('personal'))
  Object.assign(mounted.api, { accountRemoval: vi.fn(async () => removal), removeAccount })
  await openAccountSettings()
  rowMenu(0, 'Remove')
  fireEvent.click(within(await screen.findByRole('group', { name: 'Remove work@example.test' })).getByRole('button', { name: 'Remove' }))
  await waitFor(() => expect(removeAccount).toHaveBeenCalledWith({ accountId: 'work' }))
  // The reply and composer of the account were closed first, as for any account change.
  expect(mounted.holdInput).toHaveBeenCalledWith({ held: false })
  expect(mounted.selectAccount).not.toHaveBeenCalled()
  // Behind the open Settings, the account menu now names Personal.
  await waitFor(() => expect(screen.getByRole('button', { name: /^Account: Personal/, hidden: true })).toBeTruthy())
  expect(screen.getByRole('dialog')).toBeTruthy()
})

it('removing the last account shows the sign-in screen', async () => {
  const mounted = mount(true)
  const empty: Snapshot = {
    status: { account: null, configured: true, connection: 'disconnected', sync: 'idle', notice: null, lastSync: null, cachedCount: 0, hasMore: false, canModify: false },
    rows: []
  }
  // Once the last account is removed, main's list of accounts is empty.
  const removeAccount = vi.fn(async () => {
    mounted.api.accounts.mockImplementation(async () => ({ accounts: [], selectedAccountId: null, connecting: false, configured: true }))
    return empty
  })
  Object.assign(mounted.api, { accountRemoval: vi.fn(async () => removal), removeAccount })
  await openAccountSettings()
  rowMenu(0, 'Remove')
  fireEvent.click(within(await screen.findByRole('group', { name: 'Remove work@example.test' })).getByRole('button', { name: 'Remove' }))
  await waitFor(() => expect(removeAccount).toHaveBeenCalledWith({ accountId: 'work' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(await screen.findByRole('button', { name: /sign in with google/i })).toBeTruthy()
})

it('removing an account that is not on screen leaves the one on screen where it is', async () => {
  const mounted = mount(true)
  const removeAccount = vi.fn(async () => mounted.snapshot('work'))
  Object.assign(mounted.api, { accountRemoval: vi.fn(async () => removal), removeAccount })
  await openAccountSettings()
  rowMenu(1, 'Remove')
  fireEvent.click(within(await screen.findByRole('group', { name: 'Remove personal@example.test' })).getByRole('button', { name: 'Remove' }))
  await waitFor(() => expect(removeAccount).toHaveBeenCalledWith({ accountId: 'personal' }))
  expect(mounted.holdInput).not.toHaveBeenCalled()
  expect(screen.getByRole('dialog')).toBeTruthy()
})

it.each(['success', 'failure'] as const)('waits for Work reconciliation %s before switching and keeps its journal out of Personal', async (outcome) => {
  const mounted = mount(true)
  const operation = MailOperation.parse({ id: 'work_operation', accountId: 'work', action: 'archive', labelId: null,
    state: 'uncertain', createdAt: 1, undoOf: null, undoneBy: null, inboxThreadIds: ['same-remote-id'],
    items: [{ threadId: 'same-remote-id', messageId: 'work_message', before: ['INBOX'], delta: { add: [], remove: ['INBOX'] },
      state: 'uncertain', confirmedHistory: null, error: 'Private Work operation detail', undoable: false }] })
  mounted.api.operations.mockImplementation(async ({ accountId }) => accountId === 'work' ? [operation] : [])
  let finish!: (value: MailOperation) => void, fail!: (error: Error) => void
  const reconcileAction = vi.fn<Bridge['reconcileAction']>(() => new Promise((resolve, reject) => { finish = resolve; fail = reject }))
  Object.assign(mounted.api, { reconcileAction })
  await screen.findByText('Mark done uncertain')
  fireEvent.click(await screen.findByRole('button', { name: 'Check again' }))
  await waitFor(() => expect(reconcileAction).toHaveBeenCalledWith({ accountId: 'work', id: operation.id }))
  await switchTo('Personal')
  expect(mounted.selectAccount).not.toHaveBeenCalled()
  await act(async () => { if (outcome === 'success') finish(operation); else fail(new Error('Private Work reconcile error')) })
  await screen.findByRole('button', { name: /personal cached conversation/ })
  expect(mounted.selectAccount).toHaveBeenCalledWith({ accountId: 'personal' })
  expect(screen.queryByText('Mark done uncertain')).toBeNull()
  expect(screen.queryByText('Private Work operation detail')).toBeNull()
  expect(screen.queryByText('Private Work reconcile error')).toBeNull()
})

it('closing Add account returns to Account settings without changing mailboxes', async () => {
  const mounted = mount(true)
  await openAccountSettings()
  fireEvent.click(await screen.findByRole('button', { name: 'Add account' }))
  const dialog = await screen.findByRole('dialog', { name: 'Add account' })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
  await screen.findByRole('button', { name: 'Add account' })
  expect(screen.getAllByRole('dialog')).toHaveLength(1)
  expect(mounted.selectAccount).not.toHaveBeenCalled()
})

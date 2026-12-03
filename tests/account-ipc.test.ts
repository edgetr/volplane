// @vitest-environment node
import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import type { Accounts } from '../src/main/accounts'
import type { AiService } from '../src/main/ai/service'
import type { MailService } from '../src/main/service'
import type { Desktop } from '../src/main/desktop'
import { registerIpc, type TrustedWindow } from '../src/main/ipc'
import { DraftView } from '../src/shared/drafts'
import { CloseHandshake } from '../src/main/close'
import type { MailOperation, Snapshot, Thread } from '../src/shared/contracts'
import { disconnectedAi } from './ai-bridge-stub'

const native = vi.hoisted(() => ({ handlers: new Map<string,
  (event: unknown, input: unknown) => Promise<{ ok: boolean; value?: unknown; error?: { code: string } }>>() }))
vi.mock('electron', () => ({
  ipcMain: { handle: (id: string, callback: (event: unknown, input: unknown) => Promise<{ ok: boolean }>) => native.handlers.set(id, callback),
    removeHandler: (id: string) => native.handlers.delete(id) },
  shell: {}, Menu: {}, clipboard: {}
}))
const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

function harness(ai?: AiService) {
  let selected = 'account_a'
  const snapshot = (id: string): Snapshot => ({ rows: [], status: {
    account: { id, email: `${id}@example.test`, name: id, provider: 'gmail' }, connection: 'connected',
    configured: true, sync: 'idle', notice: null, lastSync: 1, hasMore: false, cachedCount: 0, canModify: true
  } })
  const thread = (id: string): Thread => ({ id: 'same_thread', messages: [{ id: 'same_message', threadId: 'same_thread',
    from: `${id}@example.test`, to: 'recipient@example.test', subject: id, date: 1,
    labels: ['INBOX'], text: `Mail from ${id}`, html: '', attachments: [] }] })
  const services = new Map(['account_a', 'account_b'].map((id) => [id, {
    status: () => snapshot(id).status, snapshot: () => snapshot(id),
    mailbox: vi.fn(() => snapshot(id)), thread: vi.fn(() => thread(id)),
    refreshThread: vi.fn(async () => thread(id)), prepareAction: vi.fn(), reconcileAction: vi.fn(),
    senderLogos: vi.fn(async () => ({ items: [], logos: [] })), unsubscribe: vi.fn()
  }]))
  const accounts = {
    selectedId: () => selected, has: (id: string) => services.has(id),
    service: (id?: string) => services.get(id || selected),
    select: vi.fn((id: string) => { selected = id; return snapshot(id) }),
    snapshot: (id?: string) => snapshot(id || selected)
  } as unknown as Accounts
  const windows = new Map<number, TrustedWindow>()
  function add(id: number, accountId?: string) {
    const mainFrame = { url: `file:///app/${id}.html` }
    const send = vi.fn()
    const contents = Object.assign(new EventEmitter(), { id, mainFrame, send, isDestroyed: () => false })
    const window = { webContents: contents, isDestroyed: () => false } as unknown as BrowserWindow
    const owner: TrustedWindow = { window, rendererUrl: mainFrame.url,
      ...(accountId ? { accountId, draftId: 'same_draft', composerId: 'same_draft', composerAccountId: accountId } : {}) }
    windows.set(id, owner)
    return { owner, contents, mainFrame, send,
      invoke: (method: string, input: unknown) => native.handlers.get(`volplane:${method}`)!({ sender: contents, senderFrame: mainFrame }, input) }
  }
  const main = add(1), popup = add(2, 'account_a'), print = vi.fn(async () => ({ saved: true }))
  cleanups.push(registerIpc(main.owner.window, main.owner.rendererUrl,
    services.get('account_a') as unknown as MailService, windows, undefined, undefined, undefined, ai, undefined,
    { print, badge: vi.fn() } as unknown as Desktop, undefined, accounts))
  return { main, popup, services, accounts, print, windows, snapshot, thread }
}

it('admits send-card controls only through the window source account and rejects a supplied target', async () => {
  const send = vi.fn(async () => { throw new Error('Admitted source request') })
  const h = harness({ send, accountChanged: vi.fn(), status: () => disconnectedAi } as unknown as AiService)
  const request = { accountId: 'account_a', chat: '00000000-0000-4000-8000-000000000001',
    turn: '00000000-0000-4000-8000-000000000002', proposal: 'approved_send', action: 'status' }
  await h.main.invoke('aiSend', request)
  expect(send).toHaveBeenCalledWith(request)
  send.mockClear()
  expect(await h.main.invoke('aiSend', { ...request, accountId: 'account_b' })).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
  expect(send).not.toHaveBeenCalled()
  expect(await h.main.invoke('aiSend', { ...request, targetAccountId: 'account_b' })).toMatchObject({ ok: false })
  expect(send).not.toHaveBeenCalled()
  expect(await h.main.invoke('selectAccount', { accountId: 'account_b' })).toMatchObject({ ok: true })
  expect(await h.main.invoke('aiSend', request)).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
  await h.popup.invoke('aiSend', request)
  expect(send).toHaveBeenCalledWith(request)
})

it('Reconnect signs in again for an account whose credentials no longer unlock, and refreshes the grant of any other', async () => {
  const h = harness()
  const connect = vi.fn(async () => h.snapshot('account_a').status)
  const reconnect = vi.fn(async (id: string) => h.snapshot(id))
  let locked = false
  Object.assign(h.services.get('account_a')!, { connect })
  Object.assign(h.accounts, { locked: () => locked, reconnect })
  expect(await h.main.invoke('connect', {})).toMatchObject({ ok: true, value: { account: { id: 'account_a' } } })
  expect(connect).toHaveBeenCalledOnce()
  expect(reconnect).not.toHaveBeenCalled()
  locked = true
  expect(await h.main.invoke('connect', {})).toMatchObject({ ok: true, value: { account: { id: 'account_a' } } })
  expect(reconnect).toHaveBeenCalledWith('account_a')
  expect(connect).toHaveBeenCalledOnce()
})

it('routes ordinary main requests to the selected account, and refuses a renderer-supplied other account', async () => {
  const h = harness()
  expect(await h.main.invoke('mailbox', { accountId: 'account_b', view: 'TRASH' })).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
  expect(h.services.get('account_b')!.mailbox).not.toHaveBeenCalled()
  expect(await h.main.invoke('mailbox', { accountId: 'account_a', view: 'TRASH' })).toMatchObject({ ok: true, value: { status: { account: { id: 'account_a' } } } })
  expect(await h.main.invoke('selectAccount', { accountId: 'account_b' })).toMatchObject({ ok: true })
  expect(await h.main.invoke('mailbox', { accountId: 'account_b', view: 'TRASH' })).toMatchObject({ ok: true, value: { status: { account: { id: 'account_b' } } } })
  expect(await h.main.invoke('mailbox', { accountId: 'account_a', view: 'TRASH' })).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
})

it('keeps a detached composer pinned while the main window switches, including print and snapshot requests', async () => {
  const h = harness()
  await h.main.invoke('selectAccount', { accountId: 'account_b' })
  expect(await h.popup.invoke('snapshot', {})).toMatchObject({ ok: true, value: { status: { account: { id: 'account_a' } } } })
  expect(await h.popup.invoke('mailbox', { accountId: 'account_b', view: 'TRASH' })).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
  expect(await h.popup.invoke('selectAccount', { accountId: 'account_b' })).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
  const request = { accountId: 'account_a', threadId: 'same_thread', messageIds: ['same_message'], pdf: true }
  expect(await h.popup.invoke('printMessages', request)).toMatchObject({ ok: true })
  expect(h.print).toHaveBeenCalledWith(h.popup.owner.window, 'account_a', 'same_thread', ['same_message'], true)
  expect(await h.main.invoke('printMessages', request)).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
  expect(h.print).toHaveBeenCalledTimes(1)
})

it.each(['prepareAction', 'reconcileAction'] as const)('an admitted %s finishes in its own account and holds no account selection back', async (method) => {
  const h = harness()
  let finish!: (operation: MailOperation) => void
  h.services.get('account_a')![method].mockImplementation(() => new Promise<MailOperation>((resolve) => { finish = resolve }))
  const request = h.main.invoke(method, method === 'prepareAction'
    ? { accountId: 'account_a', threadIds: ['same_thread'], action: 'archive' }
    : { accountId: 'account_a', id: 'operation' })
  // All inboxes moves on to another account's conversation while the action is on its way.
  expect(await h.main.invoke('selectAccount', { accountId: 'account_b' })).toMatchObject({ ok: true })
  const operation: MailOperation = { id: 'operation', accountId: 'account_a', action: 'archive', labelId: null,
    createdAt: 1, state: 'queued', inboxThreadIds: ['same_thread'], undoneBy: null, undoOf: null,
    items: [{ threadId: 'same_thread', messageId: 'same_message', before: ['INBOX'], delta: { add: [], remove: ['INBOX'] },
      state: 'queued', confirmedHistory: null, error: null, undoable: false }] }
  finish(operation)
  expect(await request).toMatchObject({ ok: true, value: { accountId: 'account_a' } })
  expect(h.services.get('account_b')![method]).not.toHaveBeenCalled()
})

it('a draft on its way still holds account selection back', async () => {
  const h = harness()
  let finish!: (value: unknown) => void
  const createDraft = vi.fn(() => new Promise((resolve) => { finish = resolve }))
  Object.assign(h.services.get('account_a')!, { createDraft })
  const request = h.main.invoke('createDraft', { accountId: 'account_a', mode: 'new' })
  expect(h.main.owner.mailTasks).toBe(1)
  expect(await h.main.invoke('selectAccount', { accountId: 'account_b' })).toMatchObject({ ok: false, error: { code: 'busy' } })
  finish(null)
  await request
  expect(h.main.owner.mailTasks).toBe(0)
  expect(await h.main.invoke('selectAccount', { accountId: 'account_b' })).toMatchObject({ ok: true })
})

it('an earlier read finishes in its admitted source service when the main selection changes', async () => {
  const h = harness()
  let finish!: (thread: Thread) => void
  h.services.get('account_a')!.refreshThread.mockImplementation(() => new Promise<Thread>((resolve) => { finish = resolve }))
  const read = h.main.invoke('refreshThread', { accountId: 'account_a', id: 'same_thread' })
  expect(await h.main.invoke('selectAccount', { accountId: 'account_b' })).toMatchObject({ ok: true })
  finish(h.thread('account_a'))
  expect(await read).toMatchObject({ ok: true, value: { messages: [{ subject: 'account_a' }] } })
  expect(h.services.get('account_b')!.refreshThread).not.toHaveBeenCalled()
  expect(await h.main.invoke('refreshThread', { accountId: 'account_b', id: 'same_thread' })).toMatchObject({ ok: true, value: { messages: [{ subject: 'account_b' }] } })
})

it('a draft tombstone settles only the matching account when two composer windows reuse the same draft ID', () => {
  const h = harness()
  const other = { ...h.popup.owner, window: { webContents: { id: 3, send: vi.fn() }, isDestroyed: () => false },
    accountId: 'account_b', composerAccountId: 'account_b' } as unknown as TrustedWindow
  h.windows.set(3, other)
  const destroy = vi.fn()
  const closer = new CloseHandshake(h.windows, { token: () => '00000000-0000-4000-8000-000000000001',
    destroy, settled: vi.fn(), resumed: vi.fn(), discard: async () => false, stalled: async () => false,
    discardDraft: async () => false, draining: () => false })
  closer.discarded('same_draft', 'account_a')
  expect(h.popup.owner.composerId).toBeUndefined()
  expect(other.composerId).toBe('same_draft')
  expect(destroy).toHaveBeenCalledTimes(1)
  expect(destroy).toHaveBeenCalledWith(h.popup.owner)
})

it('delayed discard has a single-use window/account/revision permit across selection and Undo revokes it', async () => {
  vi.useFakeTimers()
  try {
    const h = harness()
    const draft = DraftView.parse({ id: 'discarded_a', accountId: 'account_a', revision: 2, mode: 'new', threadId: null,
      inReplyTo: '', references: '', messageId: '<isolated@example.test>', fields: { from: 'account_a@example.test', to: '', cc: '', bcc: '', subject: '', html: '', text: '', format: 'plain', attachments: [] },
      updatedAt: 1, providerDraftId: null, providerMessageId: null, syncedRevision: null, state: 'local', error: null, recoveries: [] })
    const discarded = vi.fn(async () => ({ ...draft, state: 'discarded' }))
    Object.assign(h.services.get('account_a')!, { draft: () => draft, discardDraft: discarded })
    const key = { accountId: draft.accountId, id: draft.id, revision: draft.revision }
    const reserved = await h.main.invoke('prepareDraftDiscard', key)
    expect(reserved.ok).toBe(true)
    const { permit } = reserved.value as { permit: string }
    await h.main.invoke('selectAccount', { accountId: 'account_b' })
    expect(await h.main.invoke('discardDraft', key)).toMatchObject({ ok: false })
    expect(await h.main.invoke('discardDraft', { ...key, permit })).toMatchObject({ ok: false })
    await vi.advanceTimersByTimeAsync(10000)
    expect(await h.popup.invoke('discardDraft', { ...key, permit })).toMatchObject({ ok: false })
    expect(await h.main.invoke('discardDraft', { ...key, permit })).toMatchObject({ ok: true, value: { accountId: 'account_a', state: 'discarded' } })
    expect(discarded).toHaveBeenCalledTimes(1)
    expect(await h.main.invoke('discardDraft', { ...key, permit })).toMatchObject({ ok: false })
    await h.main.invoke('selectAccount', { accountId: 'account_a' })
    const next = await h.main.invoke('prepareDraftDiscard', key)
    const cancelled = (next.value as { permit: string }).permit
    expect(await h.main.invoke('cancelDraftDiscard', { permit: cancelled })).toMatchObject({ ok: true })
    await vi.advanceTimersByTimeAsync(10000)
    expect(await h.main.invoke('discardDraft', { ...key, permit: cancelled })).toMatchObject({ ok: false })
    expect(discarded).toHaveBeenCalledTimes(1)
  } finally { vi.useRealTimers() }
})

it('All inboxes belongs to the main window, which reads every account together', async () => {
  const h = harness()
  const allInboxes = vi.fn(() => ({ rows: [], total: 0, rest: false }))
  Object.assign(h.accounts, { allInboxes })
  expect(await h.main.invoke('allInboxes', { limit: 50 })).toMatchObject({ ok: true, value: { rows: [], total: 0, rest: false } })
  expect(allInboxes).toHaveBeenCalledWith({ limit: 50 })
  // A composer window has one account.
  expect(await h.popup.invoke('allInboxes', {})).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
  expect(allInboxes).toHaveBeenCalledTimes(1)
})

it('a mail action names its account: the main window’s finishes there after All inboxes moved on, a composer’s stays in its own', async () => {
  const h = harness()
  const operation = (accountId: string): MailOperation => ({ id: 'op_1', accountId, action: 'archive', labelId: null, createdAt: 1,
    state: 'reconciled', inboxThreadIds: ['same_thread'], undoneBy: null, undoOf: null, items: [{ threadId: 'same_thread',
      messageId: 'same_message', before: ['INBOX'], delta: { add: [], remove: ['INBOX'] }, state: 'reconciled',
      confirmedHistory: '1', error: null, undoable: true }] })
  const execute = new Map(['account_a', 'account_b'].map((id) => [id, vi.fn(async () => operation(id))]))
  for (const [id, service] of h.services)
    Object.assign(service, { executeAction: execute.get(id), operations: vi.fn(() => [operation(id)]) })
  // Account B is on screen now; an archive prepared while A was there still runs in A.
  expect(await h.main.invoke('selectAccount', { accountId: 'account_b' })).toMatchObject({ ok: true })
  expect(await h.main.invoke('executeAction', { accountId: 'account_a', id: 'op_1' })).toMatchObject({ ok: true, value: { accountId: 'account_a' } })
  expect(execute.get('account_a')).toHaveBeenCalledOnce()
  expect(execute.get('account_b')).not.toHaveBeenCalled()
  expect(await h.main.invoke('operations', { accountId: 'account_a' })).toMatchObject({ ok: true, value: [{ accountId: 'account_a' }] })
  // Reading a conversation still needs its account on screen.
  expect(await h.main.invoke('refreshThread', { accountId: 'account_a', id: 'same_thread' })).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
  // The composer window bound to A never reaches B.
  expect(await h.popup.invoke('executeAction', { accountId: 'account_b', id: 'op_1' })).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
  expect(execute.get('account_b')).not.toHaveBeenCalled()
})

it('the label picker for a retried action reads and creates labels in that action’s own account', async () => {
  const h = harness()
  const labels = new Map(['account_a', 'account_b'].map((id) => [id, vi.fn(async () => [])]))
  const createLabel = new Map(['account_a', 'account_b'].map((id) => [id, vi.fn(async () => ({ id: `label_${id}`, name: 'New', type: 'user' }))]))
  for (const [id, service] of h.services) Object.assign(service, { labels: labels.get(id), createLabel: createLabel.get(id) })
  expect(await h.main.invoke('selectAccount', { accountId: 'account_b' })).toMatchObject({ ok: true })
  expect(await h.main.invoke('labels', { accountId: 'account_a' })).toMatchObject({ ok: true })
  expect(await h.main.invoke('createLabel', { accountId: 'account_a', name: 'New' })).toMatchObject({ ok: true })
  expect(labels.get('account_a')).toHaveBeenCalledOnce()
  expect(createLabel.get('account_a')).toHaveBeenCalledOnce()
  expect(labels.get('account_b')).not.toHaveBeenCalled()
  // A composer window keeps to its account.
  expect(await h.popup.invoke('labels', { accountId: 'account_b' })).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
})

it('a read the window makes by itself reaches main marked silent', async () => {
  const h = harness()
  const prepared = h.services.get('account_a')!.prepareAction
  prepared.mockImplementation(async () => ({}) as never)
  await h.main.invoke('prepareAction', { accountId: 'account_a', threadIds: ['same_thread'], action: 'read', silent: true })
  expect(prepared).toHaveBeenCalledWith({ accountId: 'account_a', threadIds: ['same_thread'], action: 'read', silent: true })
})

it('asks each account for its own rows’ sender logos (All inboxes), but unsubscribes only on screen', async () => {
  const h = harness()
  const request = (accountId: string) => ({ accountId, items: [{ threadId: 'same_thread' }] })
  expect(await h.main.invoke('senderLogos', request('account_b'))).toMatchObject({ ok: true })
  expect(h.services.get('account_b')!.senderLogos).toHaveBeenCalledWith(request('account_b'))
  expect(h.services.get('account_a')!.senderLogos).not.toHaveBeenCalled()
  expect(await h.main.invoke('unsubscribe', { accountId: 'account_b', threadId: 'same_thread', messageId: 'same_message' })).toMatchObject({
    ok: false,
    error: { code: 'unauthorized' }
  })
  expect(h.services.get('account_b')!.unsubscribe).not.toHaveBeenCalled()
  // A composer window keeps its one account for logos too.
  expect(await h.popup.invoke('senderLogos', request('account_b'))).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
})

it('Remove account belongs to the main window: it ends the account\'s AI work, closes its composer windows and refuses a composer', async () => {
  const removing = vi.fn(), removed = vi.fn(async () => {}), accountChanged = vi.fn()
  const ai = { accountRemoving: removing, accountRemoved: removed, accountChanged, status: () => disconnectedAi } as unknown as AiService
  const h = harness(ai)
  const remove = vi.fn(async (id: string, _hooks?: unknown) => { h.services.delete(id); return h.snapshot('account_b') })
  const removal = { sending: false, scheduled: 1, outbox: 0, drafts: 2, clean: false }
  Object.assign(h.accounts, { remove, removal: vi.fn(() => removal) })
  const destroy = vi.fn()
  Object.assign(h.popup.owner.window, { destroy })
  // A composer window cannot remove an account, or even ask what that would lose.
  expect(await h.popup.invoke('removeAccount', { accountId: 'account_a' })).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
  expect(await h.popup.invoke('accountRemoval', { accountId: 'account_a' })).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
  expect(remove).not.toHaveBeenCalled()
  expect(await h.main.invoke('accountRemoval', { accountId: 'account_a' })).toMatchObject({ ok: true, value: removal })
  expect(await h.main.invoke('removeAccount', { accountId: 'account_a' })).toMatchObject({ ok: true, value: { status: { account: { id: 'account_b' } } } })
  // The AI owner is told before and after, and the account on screen changed.
  expect(remove).toHaveBeenCalledWith('account_a', expect.objectContaining({ removing: expect.any(Function), removed: expect.any(Function) }))
  const hooks = remove.mock.calls[0]![1] as { removing(id: string): void; removed(id: string): Promise<void> }
  hooks.removing('account_a'); await hooks.removed('account_a')
  expect(removing).toHaveBeenCalledWith('account_a')
  expect(removed).toHaveBeenCalledWith('account_a')
  expect(accountChanged).toHaveBeenCalledTimes(1)
  // Its composer window has nothing left to write to.
  expect(destroy).toHaveBeenCalledTimes(1)
})

it('Remove account keeps a reply or composer open in this window from being lost silently', async () => {
  const h = harness()
  const remove = vi.fn(async () => h.snapshot('account_b'))
  Object.assign(h.accounts, { remove })
  h.main.owner.input = true
  expect(await h.main.invoke('removeAccount', { accountId: 'account_a' })).toMatchObject({ ok: false, error: { code: 'busy' } })
  expect(remove).not.toHaveBeenCalled()
  // Another account's removal does not touch what is open for this one.
  expect(await h.main.invoke('removeAccount', { accountId: 'account_b' })).toMatchObject({ ok: true })
  expect(remove).toHaveBeenCalledTimes(1)
})

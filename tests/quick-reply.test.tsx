import { aiBridgeStub } from './ai-bridge-stub'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/renderer/App'
import { DraftView, type MailtoFields } from '../src/shared/drafts'
import type { Bridge, Message, Snapshot } from '../src/shared/contracts'

afterEach(() => {
  cleanup()
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 })
})

const message = (fields: Partial<Message> = {}): Message => ({
  id: 'quick-message',
  threadId: 'quick-thread',
  from: '"Ada Lovelace" <ada@example.test>',
  to: 'owner@example.test',
  rfcMessageId: '<quick@example.test>',
  subject: 'Engine notes',
  date: 1,
  labels: ['INBOX'],
  text: 'Notes',
  html: '<p>Notes</p>',
  attachments: [],
  ...fields
})
const draft = (id: string, mode: 'reply' | 'replyAll' | 'forward' = 'reply') =>
  DraftView.parse({
    id,
    accountId: 'quick-account',
    mode,
    threadId: mode === 'forward' ? null : 'quick-thread',
    inReplyTo: '',
    references: '',
    messageId: `<${id}@invalid>`,
    version: 0,
    revision: 0,
    fields: {
      from: 'owner@example.test',
      to: 'ada@example.test',
      cc: '',
      bcc: '',
      subject: 'Re: Engine notes',
      html: '<p></p><blockquote><p>Notes</p></blockquote>',
      text: '\n\n> Notes',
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

// The real App against cached conversations; createDraft resolves only when the test says so.
// `drafts` lists the drafts made and saved here, so a kept reply shows in its conversation;
// 'held', each listing waits for `listDrafts()`. `stored` drafts exist before the App starts.
// `strict` saves as main's draft owner does: an edit made on an older revision is kept aside and
// the draft becomes a conflict (`stale` lists them). `width` 1400 lays the list and reader side
// by side.
function mount(
  options: {
    connected?: boolean
    signature?: string
    drafts?: boolean | 'held'
    stored?: DraftView[]
    strict?: boolean
    width?: number
  } = {}
) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: options.width ?? 1024 })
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
    value: (media: string) => ({
      matches: (options.width ?? 1024) >= 1100 && media.includes('min-width: 1100px'),
      addEventListener: () => {},
      removeEventListener: () => {}
    })
  })
  const row = (id: string, subject: string) => ({
    id,
    from: 'Ada Lovelace',
    subject,
    snippet: '',
    date: 1,
    unread: false,
    count: 1,
    attachment: false,
    labels: ['INBOX']
  })
  const snapshot: Snapshot = {
    status: {
      connection: options.connected ? 'connected' : 'disconnected',
      configured: true,
      account: { id: 'quick-account', email: 'owner@example.test', name: 'Owner' },
      sync: 'idle',
      notice: null,
      lastSync: 1,
      hasMore: false,
      cachedCount: 2,
      canModify: !!options.connected
    },
    rows: [row('quick-thread', 'Engine notes'), row('other-thread', 'Loom cards')]
  }
  const pending: {
    mode: string
    threadId: string
    resolve: (value: DraftView) => void
    reject: (error: Error) => void
  }[] = []
  const createDraft = vi.fn(
    (input: { mode: string; threadId: string }) =>
      new Promise<DraftView>((resolve, reject) =>
        pending.push({ mode: input.mode, threadId: input.threadId, resolve, reject })
      )
  )
  const stored = new Map<string, DraftView>(options.stored?.map((value) => [value.id, value]))
  const listings: (() => void)[] = []
  const listed = () => [...stored.values()].filter((value) => value.state !== 'discarded')
  const stale: { id: string; revision: number }[] = []
  const saveDraft = vi.fn(
    async (input: { id: string; revision: number; fields: DraftView['fields'] }) => {
      const current = stored.get(input.id) ?? draft(input.id)
      if (options.strict && current.revision !== input.revision) {
        stale.push({ id: input.id, revision: input.revision })
        const conflict = {
          ...current,
          state: 'conflict' as const,
          error: 'A newer edit exists. Your attempted edit is preserved.'
        }
        stored.set(input.id, conflict)
        return conflict
      }
      const saved = {
        ...current,
        revision: input.revision + 1,
        version: input.revision + 1,
        fields: input.fields
      }
      stored.set(input.id, saved)
      return saved
    }
  )
  const discardDraft = vi.fn(async (input: { id: string }) => {
    const value = { ...(stored.get(input.id) ?? draft(input.id)), state: 'discarded' as const }
    stored.set(input.id, value)
    return value
  })
  const releaseComposer = vi.fn(async () => null)
  const ackComposerClose = vi.fn(async () => null)
  const cancelComposerClose = vi.fn(async () => null)
  const queueSend = vi.fn(async () => null)
  const prepareAction = vi.fn().mockRejectedValue(new Error('isolated action boundary'))
  const holdInput = vi.fn(async (_input: { held: boolean }) => null)
  const flushedInput = vi.fn(async (_input: { token: string; unsaved: boolean }) => null)
  const droppedInput = vi.fn(
    async (_input: {
      token: string
      unsaved: boolean
      drafts: { accountId: string; id: string; revision: number }[]
    }) => null
  )
  const discardListeners = new Set<(token: string) => void>()
  const closeListeners = new Set<(request: { id: string; token: string }) => void>()
  const flushListeners = new Set<(token: string) => void>()
  const resumeListeners = new Set<() => void>()
  let menuListener: (id: string) => void = () => {}
  let openDraftListener: (id: string) => void = () => {}
  let composeListener: (fields: MailtoFields) => void = () => {}
  window.volplane = {
    ...aiBridgeStub,
    onCompose: (callback: (fields: MailtoFields) => void) => {
      composeListener = callback
      return () => {}
    },
    snapshot: vi.fn(async () => snapshot),
    onStatus: () => () => {},
    onDraft: () => () => {},
    onOpenDraft: (callback: (id: string) => void) => {
      openDraftListener = callback
      return () => {}
    },
    onReaderShortcut: () => () => {},
    onMenuCommand: (callback: (id: string) => void) => {
      menuListener = callback
      return () => {}
    },
    onCloseDraft: (callback: (request: { id: string; token: string }) => void) => {
      closeListeners.add(callback)
      return () => closeListeners.delete(callback)
    },
    onComposerCloseCancelled: () => () => {},
    onFlushInput: (callback: (token: string) => void) => {
      flushListeners.add(callback)
      return () => flushListeners.delete(callback)
    },
    onInputResumed: (callback: () => void) => {
      resumeListeners.add(callback)
      return () => resumeListeners.delete(callback)
    },
    onDiscardInput: (callback: (token: string) => void) => {
      discardListeners.add(callback)
      return () => discardListeners.delete(callback)
    },
    holdInput,
    flushedInput,
    droppedInput,
    publishCommands: vi.fn(async () => null),
    labels: vi.fn(async () => []),
    operations: vi.fn(async () => []),
    mailbox: vi.fn(async () => snapshot),
    thread: vi.fn(async ({ id }: { id: string }) => ({
      id,
      messages: [
        id === 'quick-thread'
          ? message()
          : message({ id: 'other-message', threadId: id, subject: 'Loom cards' })
      ]
    })),
    bindReader: () => new Promise(() => {}),
    aiSource: () => new Promise(() => {}),
    aiScope: () => new Promise(() => {}),
    releaseReader: async () => null,
    prepareAction,
    sends: vi.fn(async () => []),
    schedules: vi.fn(async () => []),
    workflow: vi.fn(async () => {
      if (!options.signature) throw new Error('isolated workflow boundary')
      return {
        state: {
          splits: [],
          contents: [{ id: 'quick-signature', kind: 'signature', text: options.signature }]
        },
        splits: []
      }
    }),
    draft: vi.fn(async ({ id }: { id: string }) => stored.get(id) ?? draft(id)),
    ...(options.drafts
      ? {
          drafts: vi.fn(() =>
            options.drafts === 'held'
              ? new Promise<DraftView[]>((resolve) => listings.push(() => resolve(listed())))
              : Promise.resolve(listed())
          )
        }
      : {}),
    showDraft: vi.fn(async ({ id }: { id: string }) => stored.get(id) ?? draft(id)),
    contacts: vi.fn(async () => []),
    createDraft,
    saveDraft,
    discardDraft,
    releaseComposer,
    ackComposerClose,
    cancelComposerClose,
    queueSend
  } as unknown as Bridge
  render(<App />)
  const resolve = async (id = 'quick-draft', fields: Partial<DraftView> = {}) => {
    const next = pending.shift()!
    const value = { ...draft(id, next.mode as 'reply'), threadId: next.threadId, ...fields }
    if (next.mode === 'forward') value.threadId = null
    stored.set(id, value)
    await act(async () => next.resolve(value))
  }
  const fail = async () => {
    const next = pending.shift()!
    await act(async () => next.reject(new Error('Supplemental draft storage failure')))
  }
  const close = async (id: string) => {
    await act(async () => {
      for (const listener of closeListeners) listener({ id, token: 'close-token' })
    })
  }
  // Main asks the window to save its typed reply text before a native close or quit.
  const flush = async (token = 'flush-token') => {
    await act(async () => {
      for (const listener of flushListeners) listener(token)
    })
  }
  // The user chose Discard: main asks the window to drop the text it reported under the token.
  const discardInput = async (token = 'flush-token') => {
    await act(async () => {
      for (const listener of discardListeners) listener(token)
    })
  }
  // Main cancelled the close (Keep Editing, or a composer that could not save).
  const resumeInput = async () => {
    await act(async () => {
      for (const listener of resumeListeners) listener()
    })
  }
  const menu = async (id: string) => {
    await act(async () => menuListener(id))
  }
  // Main asks this window to show another draft (a pop-in from a composer window).
  const popIn = async (id: string) => {
    await act(async () => openDraftListener(id))
  }
  // Main parsed a mailto link the user followed.
  const compose = async (fields: MailtoFields) => {
    await act(async () => composeListener(fields))
  }
  // The drafts listings asked for so far are answered.
  const listDrafts = async () => {
    await act(async () => {
      for (const answer of listings.splice(0)) answer()
    })
  }
  return {
    listDrafts,
    listings,
    stale,
    createDraft,
    saveDraft,
    discardDraft,
    releaseComposer,
    ackComposerClose,
    cancelComposerClose,
    queueSend,
    prepareAction,
    holdInput,
    flushedInput,
    droppedInput,
    discardInput,
    pending,
    resolve,
    fail,
    close,
    flush,
    resumeInput,
    menu,
    popIn,
    compose
  }
}
const openThread = async (subject = 'Engine notes', signal?: AbortSignal) => {
  signal?.throwIfAborted()
  const row = await screen.findByRole('button', { name: new RegExp(`${subject}\\. 1 message\\.$`) })
  signal?.throwIfAborted()
  await userEvent.click(row)
  signal?.throwIfAborted()
  return screen.findByRole('textbox', { name: 'Reply' }) as Promise<HTMLTextAreaElement>
}
const body = () => screen.getByRole('textbox', { name: 'Message body' })

it('focusing the bar opens a reply and every key typed before the draft exists reaches its body', async () => {
  const state = mount()
  const bar = await openThread()
  const user = userEvent.setup()
  await user.click(bar)
  expect(state.createDraft).toHaveBeenCalledOnce()
  expect(state.createDraft.mock.calls[0]![0]).toMatchObject({
    mode: 'reply',
    threadId: 'quick-thread',
    sourceMessageId: 'quick-message'
  })
  // Single-letter mail commands (e archive, r reply, f forward) stay text while typing.
  await user.keyboard('Sure, ref')
  expect(state.createDraft).toHaveBeenCalledOnce()
  expect(state.prepareAction).not.toHaveBeenCalled()
  await state.resolve()
  expect(screen.queryByRole('textbox', { name: 'Reply' })).toBeNull()
  expect(body().textContent).toContain('Sure, ref')
  expect(body().contains(document.activeElement)).toBe(true)
  await waitFor(() => expect(state.saveDraft).toHaveBeenCalled())
  expect(state.saveDraft.mock.calls.at(-1)![0].fields.text).toMatch(/^Sure, ref\n\n> Notes/)
})

it('waits for an IME composition to finish before the composer replaces the bar', async () => {
  const state = mount()
  const bar = await openThread()
  fireEvent.focus(bar)
  fireEvent.compositionStart(bar)
  fireEvent.change(bar, { target: { value: 'にほ' } })
  await state.resolve()
  expect(screen.getByRole('textbox', { name: 'Reply' })).toBe(bar)
  fireEvent.change(bar, { target: { value: '日本' } })
  await act(async () => {
    fireEvent.compositionEnd(bar)
  })
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Reply' })).toBeNull())
  expect(body().textContent).toContain('日本')
  expect(body().textContent).not.toContain('にほ')
})

it('Escape on an empty bar gives up the reply; Escape in the composer brings the bar back', async () => {
  const state = mount()
  const bar = await openThread()
  const user = userEvent.setup()
  await user.click(bar)
  await user.keyboard('{Escape}')
  expect(document.activeElement?.tagName).toBe('H2')
  await state.resolve('given-up')
  expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull()
  await waitFor(() => expect(state.releaseComposer).toHaveBeenCalled())
  expect(state.discardDraft).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'given-up', revision: 0 })
  )

  // A reply closed exactly as it was made is discarded too, so no empty draft is left behind.
  await user.click(screen.getByRole('textbox', { name: 'Reply' }))
  await state.resolve('untouched')
  expect(screen.getByRole('region', { name: 'Composer' })).toBeTruthy()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull())
  expect(screen.getByRole('textbox', { name: 'Reply' })).toBeTruthy()
  expect(state.discardDraft).toHaveBeenCalledTimes(2)
  // At the stored revision: the editor's own normalising save counts as no edit.
  expect(state.discardDraft).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: 'untouched', revision: state.saveDraft.mock.calls.length })
  )
})

it('a reply with writing in it is kept on Escape, and Discard takes it at once with Undo', async () => {
  const state = mount()
  const bar = await openThread()
  const user = userEvent.setup()
  await user.click(bar)
  await user.keyboard('Kept')
  await state.resolve('written')
  await waitFor(() => expect(state.saveDraft).toHaveBeenCalled())
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull())
  expect(state.discardDraft).not.toHaveBeenCalled()

  // Discard asks nothing: the composer closes and the draft waits out its Undo untouched.
  await state.popIn('written')
  await waitFor(() => expect(body().textContent).toContain('Kept'))
  await user.click(screen.getByRole('button', { name: 'Discard draft' }))
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull())
  expect(state.discardDraft).not.toHaveBeenCalled()
  // Z brings it back, before any mail action.
  await user.keyboard('z')
  await waitFor(() => expect(body().textContent).toContain('Kept'))
  expect(state.prepareAction).not.toHaveBeenCalled()
  expect(state.discardDraft).not.toHaveBeenCalled()
})

it('typed text survives Escape, a failed open and leaving the conversation', async () => {
  const state = mount()
  let bar = await openThread()
  fireEvent.focus(bar)
  fireEvent.change(bar, { target: { value: 'Draft thought' } })
  fireEvent.keyDown(bar, { key: 'Escape' })
  // The open already started still carries the text into the draft.
  await state.resolve()
  expect(body().textContent).toContain('Draft thought')
  expect(state.discardDraft).not.toHaveBeenCalled()
  cleanup()

  const next = mount()
  bar = await openThread()
  fireEvent.focus(bar)
  fireEvent.change(bar, { target: { value: 'Second thought' } })
  await next.fail()
  expect(await screen.findByText('Supplemental draft storage failure')).toBeTruthy()
  expect(bar.value).toBe('Second thought')
  await userEvent.click(screen.getByRole('button', { name: 'Back to inbox' }))
  bar = await openThread()
  expect(bar.value).toBe('Second thought')
  await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'))
  await userEvent.keyboard('r')
  await next.resolve()
  expect(body().textContent).toContain('Second thought')
})

it('composer shortcuts stay in the composer: keys in Ask AI never send or close the reply', async () => {
  const state = mount({ connected: true })
  await openThread()
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'Ask AI' }))
  await user.click(screen.getByRole('textbox', { name: 'Reply' }))
  await state.resolve()
  expect(body().contains(document.activeElement)).toBe(true)
  // Past the composer's own focus on the next frame.
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
  const ask = screen.getByRole('textbox', { name: 'Ask AI' })
  await user.click(ask)
  expect(document.activeElement).toBe(ask)
  await user.keyboard('{Meta>}{Enter}{/Meta}')
  await act(async () => {})
  expect(state.queueSend).not.toHaveBeenCalled()
  await user.keyboard('{Escape}')
  expect(screen.getByRole('region', { name: 'Composer' })).toBeTruthy()
  // Back in the reply that replaced the bar Ask AI was opened from, they still work.
  await waitFor(() => expect(body().contains(document.activeElement)).toBe(true))
  await user.keyboard('{Meta>}{Enter}{/Meta}')
  await waitFor(() => expect(state.queueSend).toHaveBeenCalledOnce())
})

it('a reply created after focus moved on to Ask AI takes the typed text and leaves focus in the question', async () => {
  const state = mount({ connected: true })
  const user = userEvent.setup()
  await user.click(await openThread())
  await user.keyboard('reply text')
  await user.keyboard('{Meta>}j{/Meta}')
  const ask = await screen.findByRole('textbox', { name: 'Ask AI' })
  await user.keyboard('mail')
  await state.resolve()
  // Past the composer's own focus on the next frame.
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
  expect(document.activeElement).toBe(ask)
  expect(body().textContent).toContain('reply text')
  await user.keyboard(' question')
  expect((ask as HTMLInputElement).value).toBe('mail question')
  expect(body().textContent).not.toContain('question')
  await user.keyboard('{Meta>}{Enter}{/Meta}')
  await act(async () => {})
  expect(state.queueSend).not.toHaveBeenCalled()
})

const frame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
// The conversation's refresh from Gmail lands only when the test says so.
const deferRefresh = () => {
  const refresh = { release: () => {} }
  window.volplane.refreshThread = vi.fn(async ({ id }: { id: string }) => {
    const value = await window.volplane.thread({ id })
    await new Promise<void>((resolve) => (refresh.release = resolve))
    return value
  }) as unknown as Bridge['refreshThread']
  return () => act(async () => refresh.release())
}

it('a conversation refresh landing while the reply field is typed in leaves typing there', async () => {
  const state = mount({ connected: true })
  const release = deferRefresh()
  const user = userEvent.setup()
  const bar = await openThread()
  await user.click(bar)
  await user.keyboard('reply')
  await release()
  await frame()
  expect(document.activeElement).toBe(bar)
  await user.keyboard(' text, else')
  expect(state.prepareAction).not.toHaveBeenCalled()
  await state.resolve()
  expect(body().textContent).toContain('reply text, else')
})

it('Reply from the palette with its draft made at once leaves typing in the reply', async () => {
  const state = mount()
  await openThread()
  const user = userEvent.setup()
  await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'))
  state.createDraft.mockImplementation(async (input) => draft('at-once', input.mode as 'reply'))
  await user.keyboard('{Meta>}k{/Meta}')
  const option = screen
    .getAllByRole('option')
    .find((item) => item.querySelector('span')?.textContent === 'Reply')!
  await user.click(option)
  await screen.findByRole('textbox', { name: 'Message body' })
  // Past the palette's own focus restoration.
  await frame()
  await frame()
  await user.keyboard('Next')
  expect(body().contains(document.activeElement)).toBe(true)
  expect(body().textContent).toContain('Next')
})

it('an archive finishing after the next conversation opened leaves typing in its reply', async () => {
  const state = mount({ connected: true })
  window.volplane.refreshThread = vi.fn(async ({ id }: { id: string }) =>
    window.volplane.thread({ id })
  ) as unknown as Bridge['refreshThread']
  const item = {
    threadId: 'quick-thread',
    messageId: 'quick-message',
    before: ['INBOX'],
    delta: { add: [], remove: ['INBOX'] },
    state: 'queued',
    confirmedHistory: null,
    error: null,
    undoable: false
  }
  const operation = {
    id: 'archive-earlier',
    accountId: 'quick-account',
    action: 'archive',
    labelId: null,
    createdAt: 1,
    state: 'queued',
    inboxThreadIds: ['quick-thread'],
    undoneBy: null,
    undoOf: null,
    items: [item]
  }
  state.prepareAction.mockResolvedValue(operation as never)
  let finish: (() => void) | null = null
  window.volplane.executeAction = vi.fn(
    () =>
      new Promise((resolve) => {
        finish = () =>
          resolve({
            ...operation,
            state: 'reconciled',
            items: [{ ...item, state: 'reconciled', undoable: true }]
          } as never)
      })
  ) as unknown as Bridge['executeAction']
  const user = userEvent.setup()
  await openThread()
  await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'))
  // Archive moves on to the next conversation at once; Gmail confirms later.
  await user.keyboard('e')
  await screen.findByRole('heading', { name: 'Loom cards' })
  await waitFor(() => expect(finish).toBeTruthy())
  await frame()
  const bar = screen.getByRole('textbox', { name: 'Reply' }) as HTMLTextAreaElement
  await user.click(bar)
  await user.keyboard('reply ')
  await state.resolve('reply-next')
  await frame()
  const destination = body()
  expect(destination.contains(document.activeElement)).toBe(true)
  await act(async () => finish!())
  await frame()
  expect(destination.contains(document.activeElement)).toBe(true)
  await user.keyboard('e')
  expect(state.prepareAction).toHaveBeenCalledOnce()
})

it('a native close while the reply waits on an IME saves the typed text into its draft', async () => {
  const state = mount()
  const bar = await openThread()
  fireEvent.focus(bar)
  fireEvent.change(bar, { target: { value: 'Before close' } })
  fireEvent.compositionStart(bar)
  fireEvent.change(bar, { target: { value: 'Before close にほ' } })
  await state.resolve()
  expect(screen.getByRole('textbox', { name: 'Reply' })).toBe(bar)
  await state.close('quick-draft')
  await waitFor(() => expect(state.ackComposerClose).toHaveBeenCalledOnce())
  expect(state.saveDraft).toHaveBeenCalledOnce()
  expect(state.saveDraft.mock.calls[0]![0]).toMatchObject({ id: 'quick-draft', revision: 0 })
  expect(state.saveDraft.mock.calls[0]![0].fields.html).toMatch(
    /^<p>Before close にほ<\/p><p><\/p><blockquote>/
  )
  expect(state.ackComposerClose).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'quick-draft', token: 'close-token', revision: 1 })
  )
})

it('Reply all while the reply is still opening opens reply all with the typed text', async () => {
  const state = mount()
  const bar = await openThread()
  const user = userEvent.setup()
  await user.click(bar)
  await user.keyboard('Keep me')
  await user.click(screen.getByRole('button', { name: 'Reply all' }))
  expect(document.activeElement).toBe(bar)
  await state.resolve('first')
  for (const id of ['second', 'third']) if (state.pending.length) await state.resolve(id)
  expect(body().textContent).toContain('Keep me')
  expect(state.createDraft.mock.calls.at(-1)![0]).toMatchObject({ mode: 'replyAll' })
  await waitFor(() =>
    expect(state.saveDraft.mock.calls.map((call) => call[0].fields.text).join('')).toContain(
      'Keep me'
    )
  )
})

it('a composer replaced by another draft still saves its last edits', async () => {
  const state = mount()
  const bar = await openThread()
  fireEvent.focus(bar)
  fireEvent.change(bar, { target: { value: 'Unsaved words' } })
  await state.resolve('replaced')
  expect(state.saveDraft).not.toHaveBeenCalled()
  await state.popIn('popped-in')
  expect(body().textContent).not.toContain('Unsaved words')
  await waitFor(() =>
    expect(state.saveDraft).toHaveBeenCalledWith(expect.objectContaining({ id: 'replaced' }))
  )
  expect(
    state.saveDraft.mock.calls.find((call) => call[0].id === 'replaced')![0].fields.text
  ).toMatch(/^Unsaved words/)
})

// Several editor/autosave/navigation journeys share this case; five seconds is too short on Windows.
it('each conversation keeps its own reply text, and a draft takes it after leaving', { timeout: 15_000 }, async ({ signal }) => {
  const state = mount()
  let bar = await openThread('Engine notes', signal)
  signal.throwIfAborted()
  fireEvent.focus(bar)
  fireEvent.change(bar, { target: { value: 'For the engine' } })
  await state.fail()
  signal.throwIfAborted()
  await userEvent.click(screen.getByRole('button', { name: 'Back to inbox' }))
  signal.throwIfAborted()
  bar = await openThread('Loom cards', signal)
  signal.throwIfAborted()
  expect(bar.value).toBe('')
  fireEvent.focus(bar)
  fireEvent.change(bar, { target: { value: 'For the loom' } })
  await state.fail()
  signal.throwIfAborted()
  await userEvent.click(screen.getByRole('button', { name: 'Back to inbox' }))
  signal.throwIfAborted()
  bar = await openThread('Engine notes', signal)
  signal.throwIfAborted()
  expect(bar.value).toBe('For the engine')
  await userEvent.click(screen.getByRole('button', { name: 'Back to inbox' }))
  signal.throwIfAborted()
  bar = await openThread('Loom cards', signal)
  signal.throwIfAborted()
  expect(bar.value).toBe('For the loom')
  // Text typed while its reply opens reaches that draft even after the conversation closes; the
  // reply stays that conversation's draft rather than opening over other mail.
  fireEvent.focus(bar)
  fireEvent.change(bar, { target: { value: 'For the loom, later' } })
  await userEvent.click(screen.getByRole('button', { name: 'Back to inbox' }))
  signal.throwIfAborted()
  await state.resolve('left-behind')
  signal.throwIfAborted()
  await waitFor(() =>
    expect(state.saveDraft).toHaveBeenCalledWith(expect.objectContaining({ id: 'left-behind' }))
  )
  signal.throwIfAborted()
  expect(state.saveDraft.mock.calls.at(-1)![0].fields.text).toMatch(/^For the loom, later\n/)
  expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull()
  await waitFor(() => expect(state.releaseComposer).toHaveBeenCalled())
  signal.throwIfAborted()
  expect(state.discardDraft).not.toHaveBeenCalled()
})

it('the reply key moves typing into the reply field before the draft exists', async () => {
  const state = mount()
  await openThread()
  const user = userEvent.setup()
  await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'))
  await user.keyboard('r')
  const bar = screen.getByRole('textbox', { name: 'Reply' })
  expect(document.activeElement).toBe(bar)
  await user.keyboard('fine, see you')
  expect(state.createDraft).toHaveBeenCalledOnce()
  await state.resolve()
  expect(body().textContent).toContain('fine, see you')
})

it('handed-over text goes above an automatic signature', async () => {
  const state = mount({ signature: 'Ada Sig' })
  const bar = await openThread()
  fireEvent.focus(bar)
  fireEvent.change(bar, { target: { value: 'Sure' } })
  await state.resolve('signed', {
    signatureContentId: 'quick-signature',
    fields: {
      ...draft('signed').fields,
      html: '<p></p><p>Ada Sig</p><p></p><blockquote><p>Notes</p></blockquote>',
      text: '\nAda Sig\n\n\n> Notes'
    }
  })
  expect(body().firstElementChild?.textContent).toBe('Sure')
  await waitFor(() => expect(state.saveDraft).toHaveBeenCalled())
  expect(state.saveDraft.mock.calls.at(-1)![0].fields.text).toMatch(/^Sure\n\nAda Sig\n/)
})

it('typing after an autosave carries on where the caret was', async () => {
  const state = mount()
  const bar = await openThread()
  fireEvent.focus(bar)
  fireEvent.change(bar, { target: { value: 'Sure' } })
  await state.resolve()
  await waitFor(() => expect(state.saveDraft).toHaveBeenCalledOnce())
  await act(async () => {})
  await userEvent.keyboard('!')
  expect(body().firstElementChild?.textContent).toBe('Sure!')
})

it('a native close keeps saving text typed while its save is on the way, and freezes the field', async () => {
  const state = mount()
  const bar = await openThread()
  fireEvent.focus(bar)
  fireEvent.compositionStart(bar)
  fireEvent.change(bar, { target: { value: 'before' } })
  await state.resolve()
  expect(screen.getByRole('textbox', { name: 'Reply' })).toBe(bar)
  let finish!: () => void
  state.saveDraft.mockImplementationOnce(
    (input) =>
      new Promise((resolve) => {
        finish = () => resolve({ ...draft(input.id), revision: 1, version: 1, fields: input.fields })
      })
  )
  await state.close('quick-draft')
  expect(state.saveDraft).toHaveBeenCalledOnce()
  // Nothing more can be typed while the window closes.
  expect(bar.readOnly).toBe(true)
  // An edit that still lands (an IME committing as the field freezes) is saved too.
  fireEvent.change(bar, { target: { value: 'before AFTER' } })
  await act(async () => finish())
  await waitFor(() => expect(state.ackComposerClose).toHaveBeenCalledOnce())
  const saves = state.saveDraft.mock.calls.map((call) => call[0])
  expect(saves).toHaveLength(2)
  // The later save replaces the earlier text rather than adding to it.
  expect(saves[1]).toMatchObject({ id: 'quick-draft', revision: 1 })
  expect(saves[1]!.fields.html).toMatch(/^<p>before AFTER<\/p><p><\/p><blockquote>/)
  expect(state.ackComposerClose).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'quick-draft', token: 'close-token', revision: 2 })
  )
})

it('a close while the reply draft is still being created saves the typed text into it', async () => {
  const state = mount()
  const bar = await openThread()
  fireEvent.focus(bar)
  fireEvent.change(bar, { target: { value: 'Waiting text' } })
  await state.flush()
  expect(bar.readOnly).toBe(true)
  expect(state.flushedInput).not.toHaveBeenCalled()
  await state.resolve()
  await waitFor(() =>
    expect(state.flushedInput).toHaveBeenCalledWith({ token: 'flush-token', unsaved: false })
  )
  expect(state.saveDraft).toHaveBeenCalledOnce()
  expect(state.saveDraft.mock.calls[0]![0]).toMatchObject({ id: 'quick-draft', revision: 0 })
  expect(state.saveDraft.mock.calls[0]![0].fields.html).toMatch(
    /^<p>Waiting text<\/p><p><\/p><blockquote>/
  )
  // The composer opens only if the close is cancelled, with the saved text in it once.
  expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull()
  await state.resumeInput()
  await waitFor(() => expect(screen.getByRole('region', { name: 'Composer' })).toBeTruthy())
  expect(body().textContent!.split('Waiting text')).toHaveLength(2)
})

it('a close after the reply draft could not be made reports the text unsaved and keeps it', async () => {
  const state = mount()
  const bar = await openThread()
  fireEvent.focus(bar)
  fireEvent.change(bar, { target: { value: 'Nowhere yet' } })
  await state.fail()
  await state.flush('second-token')
  await waitFor(() =>
    expect(state.flushedInput).toHaveBeenCalledWith({ token: 'second-token', unsaved: true })
  )
  expect(state.saveDraft).not.toHaveBeenCalled()
  expect(bar.value).toBe('Nowhere yet')
  expect(bar.readOnly).toBe(true)
  // Keep Editing: the field is the user's again, text intact.
  await state.resumeInput()
  expect(bar.readOnly).toBe(false)
  expect(bar.value).toBe('Nowhere yet')
})

// The flush waits five seconds for reply drafts still being made before it reports text unsaved.
const flushPastWait = async (state: ReturnType<typeof mount>, token = 'flush-token') => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await state.flush(token)
    await act(() => vi.advanceTimersByTimeAsync(5000))
  } finally {
    vi.useRealTimers()
  }
  await waitFor(() => expect(state.flushedInput).toHaveBeenCalledWith({ token, unsaved: true }))
}
const made = { accountId: 'quick-account', id: 'quick-draft', revision: 0 }

it('Discard drops the reported text before a late reply draft can take it, and hands that draft back', async () => {
  const state = mount()
  const bar = await openThread()
  fireEvent.focus(bar)
  fireEvent.change(bar, { target: { value: 'Discarded text' } })
  await flushPastWait(state)
  // The reply draft arrives while main asks; then the user chooses Discard.
  await state.resolve()
  expect(state.saveDraft).not.toHaveBeenCalled()
  await state.discardInput()
  await waitFor(() =>
    expect(state.droppedInput).toHaveBeenCalledWith({
      token: 'flush-token',
      unsaved: false,
      drafts: [made]
    })
  )
  expect(bar.value).toBe('')
  // A composer stage that still follows has nothing to save into the draft.
  await state.close('quick-draft')
  await waitFor(() => expect(state.ackComposerClose).toHaveBeenCalledOnce())
  expect(state.saveDraft).not.toHaveBeenCalled()
})

it('a reply draft arriving after the Discard gets none of the dropped text and is given up', async () => {
  const state = mount()
  const bar = await openThread()
  fireEvent.focus(bar)
  fireEvent.change(bar, { target: { value: 'Discarded later' } })
  await flushPastWait(state)
  await state.discardInput()
  expect(bar.value).toBe('')
  // The drop waits briefly for the reply still being made, so its draft goes back unused.
  expect(state.droppedInput).not.toHaveBeenCalled()
  await state.resolve()
  await waitFor(() =>
    expect(state.droppedInput).toHaveBeenCalledWith({
      token: 'flush-token',
      unsaved: false,
      drafts: [made]
    })
  )
  expect(state.saveDraft).not.toHaveBeenCalled()
  // If the close is cancelled after all, the reply is given up, not opened.
  await state.resumeInput()
  await waitFor(() =>
    expect(state.discardDraft).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'quick-draft', revision: 0 })
    )
  )
  expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull()
  expect(state.saveDraft).not.toHaveBeenCalled()
})

it('Discard drops only the text reported under its token; text that changed since stays', async () => {
  const state = mount()
  const bar = await openThread()
  fireEvent.focus(bar)
  fireEvent.change(bar, { target: { value: 'Reported' } })
  await state.fail()
  await state.flush()
  await waitFor(() =>
    expect(state.flushedInput).toHaveBeenCalledWith({ token: 'flush-token', unsaved: true })
  )
  // An edit that landed after the report (an IME committing as the field froze) is kept.
  fireEvent.change(bar, { target: { value: 'Reported, then more' } })
  await state.discardInput()
  await waitFor(() =>
    expect(state.droppedInput).toHaveBeenLastCalledWith({
      token: 'flush-token',
      unsaved: true,
      drafts: []
    })
  )
  expect(bar.value).toBe('Reported, then more')
  // Main asks again; a second Discard drops what the window reported this time.
  await state.discardInput()
  await waitFor(() =>
    expect(state.droppedInput).toHaveBeenLastCalledWith({
      token: 'flush-token',
      unsaved: false,
      drafts: []
    })
  )
  expect(bar.value).toBe('')
  // A token the window reported nothing under drops nothing.
  fireEvent.change(bar, { target: { value: 'Never reported' } })
  await state.discardInput('other-token')
  await waitFor(() =>
    expect(state.droppedInput).toHaveBeenLastCalledWith({
      token: 'other-token',
      unsaved: true,
      drafts: []
    })
  )
  expect(bar.value).toBe('Never reported')
  expect(state.saveDraft).not.toHaveBeenCalled()
})

it('the window tells main while it holds reply text no composer has taken', async () => {
  const state = mount()
  const bar = await openThread()
  const user = userEvent.setup()
  await user.click(bar)
  await user.keyboard('Held')
  expect(state.holdInput.mock.calls.map((call) => call[0])).toEqual([{ held: true }])
  await state.resolve()
  expect(body().textContent).toContain('Held')
  expect(state.holdInput.mock.calls.map((call) => call[0])).toEqual([
    { held: true },
    { held: false }
  ])
})

it('Escape closes an inline reply while focus is elsewhere in the reader; its shortcuts stay in it', async () => {
  const state = mount({ connected: true })
  await openThread()
  const user = userEvent.setup()
  await user.click(screen.getByRole('textbox', { name: 'Reply' }))
  await state.resolve()
  // Past the composer's own focus on the next frame.
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
  const heading = screen.getByRole('heading', { name: 'Engine notes', level: 2 })
  await act(async () => heading.focus())
  expect(document.activeElement).toBe(heading)
  await user.keyboard('{Meta>}{Enter}{/Meta}')
  await act(async () => {})
  expect(state.queueSend).not.toHaveBeenCalled()
  expect(screen.getByRole('region', { name: 'Composer' })).toBeTruthy()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull())
  expect(screen.getByRole('textbox', { name: 'Reply' })).toBeTruthy()
})

it('a mailto link opens a new message with the fields main parsed, starting at Subject', async () => {
  const state = mount()
  const row = await screen.findByRole('button', { name: /Engine notes\. 1 message\.$/ })
  row.focus()
  await state.compose({
    to: 'ada@example.test',
    cc: 'cy@example.test',
    bcc: '',
    subject: '',
    text: 'First line\nSecond <line>'
  })
  expect(state.createDraft).toHaveBeenCalledWith({ accountId: 'quick-account', mode: 'new' })
  const blank = draft('mailto-draft')
  await state.resolve('mailto-draft', {
    threadId: null,
    fields: { ...blank.fields, to: '', subject: '', html: '<p></p>', text: '' }
  })
  await waitFor(() => expect(state.saveDraft).toHaveBeenCalledTimes(1))
  expect(state.saveDraft.mock.calls[0]![0].fields).toMatchObject({
    to: 'ada@example.test',
    cc: 'cy@example.test',
    bcc: '',
    subject: '',
    text: 'First line\nSecond <line>',
    html: '<p>First line</p><p>Second &lt;line&gt;</p><p></p>'
  })
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Subject' }))
  )
  // Closing it returns focus to where the link was followed.
  await userEvent.keyboard('{Escape}')
  await waitFor(() => expect(state.releaseComposer).toHaveBeenCalled())
  await waitFor(() => expect(document.activeElement).toBe(row))
})

it('a draft is discarded on close only by the composer it was made for', async () => {
  const state = mount({ drafts: true })
  const user = userEvent.setup()
  const blank = { ...draft('blank').fields, to: '', subject: '', html: '<p></p>', text: '' }
  const row = await screen.findByRole('button', { name: /Engine notes\. 1 message\.$/ })
  row.focus()
  // A new message whose only change is its recipient.
  await user.keyboard('c')
  await state.resolve('addressed', { mode: 'new', threadId: null, fields: blank })
  await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('To'))
  await user.keyboard('grace@example.test')
  await waitFor(() =>
    expect(state.saveDraft.mock.calls.at(-1)![0]).toMatchObject({
      id: 'addressed',
      fields: { to: 'grace@example.test' }
    })
  )
  // A mailto link replaces it with a message of its own, closed as it was made.
  await state.compose({ to: 'cy@example.test', cc: '', bcc: '', subject: '', text: '' })
  await state.resolve('linked', { mode: 'new', threadId: null, fields: blank })
  await waitFor(() =>
    expect(screen.getByRole('button', { name: /^To: cy@example\.test\. Edit$/ })).toBeTruthy()
  )
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull())
  expect(state.discardDraft).toHaveBeenCalledWith(expect.objectContaining({ id: 'linked' }))

  // Opened again from Drafts, the addressed message closes as a draft, never discarded.
  await user.keyboard('gd')
  await user.click(await screen.findByRole('button', { name: /grace@example\.test/ }))
  await waitFor(() =>
    expect(screen.getByRole('button', { name: /^To: grace@example\.test\. Edit$/ })).toBeTruthy()
  )
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull())
  expect(state.discardDraft).not.toHaveBeenCalledWith(
    expect.objectContaining({ id: 'addressed' })
  )
})

it('focus returns to where a composer was opened from, even when a frame runs before it leaves', async () => {
  const state = mount()
  const user = userEvent.setup()
  const row = await screen.findByRole('button', { name: /Engine notes\. 1 message\.$/ })
  row.focus()
  await user.keyboard('c')
  await state.resolve('new-message', { mode: 'new', threadId: null })
  await waitFor(() => expect(screen.getByLabelText('Subject')).toBeTruthy())
  // A frame that runs ahead of the commit removing the composer must not decide where focus goes.
  const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    callback(0)
    return 0
  })
  try {
    await user.click(screen.getByLabelText('Subject'))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull())
    expect(document.activeElement?.getAttribute('data-thread')).toBe('quick-thread')

    // The inline reply returns focus to the conversation, not to the reply field it replaced.
    const bar = await openThread()
    await user.click(bar)
    await state.resolve('inline-reply')
    await user.keyboard('Noted')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull())
    expect(document.activeElement?.tagName).toBe('H2')
  } finally {
    frame.mockRestore()
  }
})

it('a reply kept as a draft shows in its conversation, and Reply opens it again instead of a second', async () => {
  const state = mount({ drafts: true })
  const bar = await openThread()
  const user = userEvent.setup()
  await user.click(bar)
  await state.resolve('kept-reply')
  await user.keyboard('Thanks, Ada')
  await waitFor(() =>
    expect(state.saveDraft.mock.calls.at(-1)![0].fields.text).toMatch(/^Thanks, Ada/)
  )
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull())
  expect(state.discardDraft).not.toHaveBeenCalled()
  expect(document.activeElement?.tagName).toBe('H2')

  // R opens that draft; nothing new is made.
  await user.keyboard('r')
  await waitFor(() => expect(body().textContent).toContain('Thanks, Ada'))
  expect(window.volplane.showDraft).toHaveBeenCalledWith({
    accountId: 'quick-account',
    id: 'kept-reply'
  })
  expect(state.createDraft).toHaveBeenCalledOnce()
  // Closed again unchanged, it stays a draft: it was not made for this composer.
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull())
  expect(state.discardDraft).not.toHaveBeenCalled()
})

it('a mailto link followed with unsaved text in the composer replaces it only once that text is saved', async () => {
  const state = mount()
  const row = await screen.findByRole('button', { name: /Engine notes\. 1 message\.$/ })
  row.focus()
  const fields = { to: 'ada@example.test', cc: '', bcc: '', subject: '', text: '' }
  await state.compose(fields)
  const blank = draft('first-mailto')
  await state.resolve('first-mailto', {
    threadId: null,
    fields: { ...blank.fields, to: '', subject: '', html: '<p></p>', text: '' }
  })
  const subject = (await screen.findByRole('textbox', { name: 'Subject' })) as HTMLInputElement
  await waitFor(() => expect(state.saveDraft).toHaveBeenCalledTimes(1))
  const save = state.saveDraft.getMockImplementation()!
  // Storage refuses the composer's save: the text typed into it must stay on screen.
  state.saveDraft.mockRejectedValue(new Error('Supplemental storage refusal'))
  const user = userEvent.setup()
  await user.type(subject, 'Unsaved plan')
  await state.compose({ ...fields, to: 'cy@example.test' })
  await waitFor(() => expect(screen.getByText('Supplemental storage refusal')).toBeTruthy())
  expect(state.createDraft).toHaveBeenCalledTimes(1)
  expect(state.releaseComposer).not.toHaveBeenCalled()
  expect((screen.getByRole('textbox', { name: 'Subject' }) as HTMLInputElement).value).toBe(
    'Unsaved plan'
  )
  // Once the save goes through, the next link replaces it.
  state.saveDraft.mockImplementation(save)
  await state.compose({ ...fields, to: 'cy@example.test' })
  await waitFor(() => expect(state.releaseComposer).toHaveBeenCalledTimes(1))
  const saved = state.saveDraft.mock.calls.at(-1)![0]
  expect(saved.id).toBe('first-mailto')
  expect(saved.fields.subject).toBe('Unsaved plan')
  await waitFor(() => expect(state.createDraft).toHaveBeenCalledTimes(2))
})

it('Reply waits for the lookup of a kept reply draft rather than making a second', async () => {
  const kept = draft('kept-reply')
  kept.fields.text = 'Noted\n\n> Notes'
  const state = mount({ drafts: 'held', stored: [kept] })
  const user = userEvent.setup()
  const reopened = async () => {
    await waitFor(() => expect(state.listings.length).toBeGreaterThan(0))
    expect(state.createDraft).not.toHaveBeenCalled()
    await state.listDrafts()
    await waitFor(() => expect(screen.getByRole('region', { name: 'Composer' })).toBeTruthy())
    expect(window.volplane.showDraft).toHaveBeenLastCalledWith({
      accountId: 'quick-account',
      id: 'kept-reply'
    })
    expect(state.createDraft).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull())
  }
  // R, while the conversation's drafts are still being read.
  await openThread()
  await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'))
  expect(state.listings.length).toBeGreaterThan(0)
  await user.keyboard('r')
  await reopened()
  // Focusing the reply bar.
  await user.click(screen.getByRole('textbox', { name: 'Reply' }))
  await reopened()
  expect(state.discardDraft).not.toHaveBeenCalled()
})

const rowFor = (subject: string) =>
  screen.getByRole('button', { name: new RegExp(`${subject}\\. 1 message\\.$`) })

// The owner's report: a reply typed while offline, then another conversation clicked, showed a
// conflict between the typed reply and an empty one in the next conversation. The reply's
// composer moved there and, mounted again from the draft as it first opened, saved that over the
// newer revision.
it('leaving a conversation keeps its reply there as a draft, never over the next one or in conflict', async () => {
  const state = mount({ drafts: true, strict: true, width: 1400 })
  const user = userEvent.setup()
  await user.click(await openThread('Engine notes'))
  await state.resolve('engine-reply')
  await user.keyboard('test')
  await waitFor(() =>
    expect(state.saveDraft.mock.calls.at(-1)![0].fields.text).toMatch(/^test\n/)
  )
  await user.click(rowFor('Loom cards'))
  await waitFor(() =>
    expect(state.releaseComposer).toHaveBeenCalledWith({
      accountId: 'quick-account',
      id: 'engine-reply'
    })
  )
  expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull()
  expect((screen.getByRole('textbox', { name: 'Reply' }) as HTMLTextAreaElement).value).toBe('')
  expect(state.discardDraft).not.toHaveBeenCalled()
  // Back on its conversation the bar shows the kept reply, which opens again with its text.
  await user.click(rowFor('Engine notes'))
  await waitFor(() => expect(screen.getByText('Draft')).toBeTruthy())
  await user.click(screen.getByRole('textbox', { name: 'Reply' }))
  await waitFor(() => expect(body().textContent).toContain('test'))
  expect(window.volplane.showDraft).toHaveBeenLastCalledWith({
    accountId: 'quick-account',
    id: 'engine-reply'
  })
  expect(state.createDraft).toHaveBeenCalledOnce()
  await act(async () => {})
  expect(screen.queryByText(/A newer edit exists/)).toBeNull()
  expect(state.stale).toEqual([])
})

it('a reply left as it was made goes when its conversation leaves the screen', async () => {
  const state = mount({ drafts: true, width: 1400 })
  const user = userEvent.setup()
  await user.click(await openThread('Engine notes'))
  await state.resolve('untouched-reply')
  await user.click(rowFor('Loom cards'))
  await waitFor(() =>
    expect(state.discardDraft).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'untouched-reply' })
    )
  )
  expect(state.releaseComposer).toHaveBeenCalledWith({
    accountId: 'quick-account',
    id: 'untouched-reply'
  })
  expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull()
})

it('after a restart, a reply the reply box made and kept is discarded once its writing is emptied again', async () => {
  // Made before the restart: main kept it with how it was made.
  const kept = draft('restarted')
  const made = { ...kept.fields }
  kept.fields = { ...kept.fields, html: '<p>Sure</p><blockquote><p>Notes</p></blockquote>', text: 'Sure\n\n> Notes' }
  kept.made = made
  const state = mount({ drafts: true, stored: [kept], width: 1400 })
  const user = userEvent.setup()
  await openThread('Engine notes')
  await waitFor(() => expect(screen.getByText('Draft')).toBeTruthy())
  await user.click(screen.getByRole('textbox', { name: 'Reply' }))
  await waitFor(() => expect(body().textContent).toContain('Sure'))
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
  await user.keyboard('{Delete>4/}')
  await waitFor(() => expect(body().textContent).not.toContain('ur'))
  await user.keyboard('{Escape}')
  await waitFor(() =>
    expect(state.discardDraft).toHaveBeenCalledWith(expect.objectContaining({ id: 'restarted' }))
  )
})

// Both close/discard and keep/reopen/autosave journeys must finish; retain their keys on slower Windows runs.
it('a reply emptied of its writing again is discarded on close, also opened again after leaving', { timeout: 15_000 }, async ({ signal }) => {
  const state = mount({ drafts: true, width: 1400 })
  const user = userEvent.setup()
  // Typed and deleted in the same reply.
  const bar = await openThread('Engine notes', signal)
  signal.throwIfAborted()
  fireEvent.focus(bar)
  fireEvent.change(bar, { target: { value: 'Sure' } })
  await state.resolve('emptied')
  signal.throwIfAborted()
  await waitFor(() =>
    expect(state.saveDraft.mock.calls.at(-1)![0].fields.text).toMatch(/^Sure\n/)
  )
  signal.throwIfAborted()
  await act(async () => {})
  signal.throwIfAborted()
  await user.keyboard('{Backspace>4/}')
  signal.throwIfAborted()
  await waitFor(() => expect(body().textContent).not.toContain('Sur'))
  signal.throwIfAborted()
  await user.keyboard('{Escape}')
  signal.throwIfAborted()
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Composer' })).toBeNull())
  signal.throwIfAborted()
  expect(state.discardDraft).toHaveBeenCalledWith(expect.objectContaining({ id: 'emptied' }))

  // Typed, kept as its conversation's draft on leaving, opened again from the bar and emptied.
  await user.click(screen.getByRole('textbox', { name: 'Reply' }))
  signal.throwIfAborted()
  await state.resolve('reopened')
  signal.throwIfAborted()
  await user.keyboard('Sure')
  signal.throwIfAborted()
  await waitFor(() =>
    expect(state.saveDraft.mock.calls.at(-1)![0].fields.text).toMatch(/^Sure\n/)
  )
  signal.throwIfAborted()
  await user.click(rowFor('Loom cards'))
  signal.throwIfAborted()
  await waitFor(() =>
    expect(state.releaseComposer).toHaveBeenCalledWith({
      accountId: 'quick-account',
      id: 'reopened'
    })
  )
  signal.throwIfAborted()
  await user.click(rowFor('Engine notes'))
  signal.throwIfAborted()
  await waitFor(() => expect(screen.getByText('Draft')).toBeTruthy())
  signal.throwIfAborted()
  await user.click(screen.getByRole('textbox', { name: 'Reply' }))
  signal.throwIfAborted()
  await waitFor(() => expect(body().textContent).toContain('Sure'))
  signal.throwIfAborted()
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
  signal.throwIfAborted()
  await user.keyboard('{Delete>4/}')
  signal.throwIfAborted()
  await waitFor(() => expect(body().textContent).not.toContain('ur'))
  signal.throwIfAborted()
  expect(state.discardDraft).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'reopened' }))
  await user.keyboard('{Escape}')
  signal.throwIfAborted()
  await waitFor(() =>
    expect(state.discardDraft).toHaveBeenCalledWith(expect.objectContaining({ id: 'reopened' }))
  )
  signal.throwIfAborted()
})

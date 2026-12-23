import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Composer } from '../src/renderer/Composer'
import { DISCARD_UNDO, useDraftDiscard } from '../src/renderer/DraftDiscard'
import { DraftView, type DraftView as View } from '../src/shared/drafts'
import type { Bridge, Status } from '../src/shared/contracts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const draft = (id: string, fields: Partial<View['fields']> = {}, extra: Partial<View> = {}) =>
  DraftView.parse({
    id,
    accountId: 'account',
    mode: 'new',
    threadId: null,
    inReplyTo: '',
    references: '',
    messageId: `<${id}@invalid>`,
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
      attachments: [],
      ...fields
    },
    updatedAt: 1,
    providerDraftId: null,
    providerMessageId: null,
    syncedRevision: null,
    state: 'local',
    error: null,
    recoveries: [],
    ...extra
  })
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
const bridge = () => {
  const discard = vi.fn(async (input: { id: string; revision: number }) => ({
    ...draft(input.id),
    revision: input.revision,
    state: 'discarded' as const
  }))
  const save = vi.fn(async (input: { id: string; revision: number; fields: View['fields'] }) => ({
    ...draft(input.id),
    revision: input.revision + 1,
    version: input.revision + 1,
    fields: input.fields
  }))
  const release = vi.fn(async () => null)
  window.volplane = {
    schedules: async () => [],
    sends: async () => [],
    contacts: async () => [],
    onDraft: () => () => {},
    onCloseDraft: () => () => {},
    onComposerCloseCancelled: () => () => {},
    saveDraft: save,
    discardDraft: discard,
    releaseComposer: release
  } as unknown as Bridge
  return { discard, save, release }
}
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)))
const escape = async () => {
  await act(async () => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
  })
  await settle()
}

it('a draft closed as it was made is discarded; one with an edit, or reopened, stays', async () => {
  let api = bridge()
  const closed = vi.fn()
  render(<Composer initial={draft('made')} status={status} popup={false} onClose={closed} fresh />)
  await settle()
  await escape()
  expect(api.discard).toHaveBeenCalledWith({ accountId: 'account', id: 'made', revision: 0 })
  expect(api.release).toHaveBeenCalled()
  expect(closed).toHaveBeenCalledOnce()
  cleanup()

  api = bridge()
  render(<Composer initial={draft('edited')} status={status} popup={false} onClose={closed} fresh />)
  fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'Plans' } })
  await escape()
  expect(api.save).toHaveBeenCalled()
  expect(api.discard).not.toHaveBeenCalled()
  expect(api.release).toHaveBeenCalled()
  cleanup()

  // An existing draft opened again is never discarded for being empty.
  api = bridge()
  render(<Composer initial={draft('existing')} status={status} popup={false} onClose={closed} />)
  await settle()
  await escape()
  expect(api.discard).not.toHaveBeenCalled()
  expect(api.release).toHaveBeenCalled()
  cleanup()

  // Changed and changed back, it is the user's draft all the same.
  api = bridge()
  render(<Composer initial={draft('reverted')} status={status} popup={false} onClose={closed} fresh />)
  fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'Plans' } })
  await settle()
  fireEvent.change(screen.getByLabelText('Subject'), { target: { value: '' } })
  await escape()
  expect(api.save).toHaveBeenCalled()
  expect(api.discard).not.toHaveBeenCalled()
})

it('a reply closed with only its quote and prefilled recipients is untouched', async () => {
  const api = bridge()
  const reply = draft(
    'reply',
    {
      to: '"Ada Lovelace" <ada@example.invalid>',
      subject: 'Re: Notes',
      html: '<p></p><blockquote><p>Notes</p></blockquote>',
      text: '\n\n> Notes'
    },
    { mode: 'reply', threadId: 'thread' }
  )
  render(<Composer initial={reply} status={status} popup={false} onClose={() => {}} fresh />)
  await settle()
  await escape()
  expect(api.discard).toHaveBeenCalledWith(expect.objectContaining({ id: 'reply' }))
})

const replyDraft = (id: string, fields: Partial<View['fields']> = {}) =>
  draft(
    id,
    {
      to: '"Ada Lovelace" <ada@example.invalid>',
      subject: 'Re: Notes',
      html: '<p></p><blockquote><p>Notes</p></blockquote>',
      text: '\n\n> Notes',
      ...fields
    },
    { mode: 'reply', threadId: 'thread' }
  )
const bodyEditor = () =>
  (screen.getByRole('textbox', { name: 'Message body' }) as HTMLElement & {
    editor: {
      commands: {
        insertContentAt: (position: number, text: string) => boolean
        deleteRange: (range: { from: number; to: number }) => boolean
      }
    }
  }).editor

it('a reply whose writing is emptied again is as it was made, also one the reply box opens again', async () => {
  // Plain text: typed, then deleted down to the blank lines above the quote.
  let api = bridge()
  render(
    <Composer
      initial={replyDraft('plain', { format: 'plain' })}
      status={status}
      popup={false}
      onClose={() => {}}
      fresh
    />
  )
  const area = screen.getByLabelText('Plain text message')
  fireEvent.change(area, { target: { value: 'Sure\n\n> Notes' } })
  await settle()
  fireEvent.change(area, { target: { value: '\n\n\n> Notes' } })
  await escape()
  expect(api.discard).toHaveBeenCalledWith(expect.objectContaining({ id: 'plain' }))
  cleanup()

  // A kept reply opened again, compared with the reply as the reply box made it: emptied, it goes.
  const kept = (id: string) => ({
    ...replyDraft(id),
    revision: 3,
    version: 3,
    fields: {
      ...replyDraft(id).fields,
      html: '<p>Sure</p><p></p><blockquote><p>Notes</p></blockquote>',
      text: 'Sure\n\n> Notes'
    }
  })
  api = bridge()
  render(
    <Composer
      initial={kept('again')}
      made={replyDraft('again')}
      status={status}
      popup={false}
      onClose={() => {}}
    />
  )
  await act(async () => bodyEditor().commands.deleteRange({ from: 1, to: 5 }))
  await escape()
  expect(api.discard).toHaveBeenCalledWith(expect.objectContaining({ id: 'again' }))
  cleanup()

  // One the reply box didn't make here stays, emptied or not.
  api = bridge()
  render(<Composer initial={kept('other')} status={status} popup={false} onClose={() => {}} />)
  await act(async () => bodyEditor().commands.deleteRange({ from: 1, to: 5 }))
  await escape()
  expect(api.save).toHaveBeenCalled()
  expect(api.discard).not.toHaveBeenCalled()
})

it('a docked reply taken away with its conversation closes as Close does', async () => {
  let api = bridge()
  const closed = vi.fn()
  const closeRef: { current: (() => Promise<boolean>) | null } = { current: null }
  let view = render(
    <Composer
      initial={replyDraft('docked')}
      status={status}
      popup={false}
      onClose={closed}
      closeRef={closeRef}
      fresh
      docked
    />
  )
  // Typed and taken away before the autosave: the edit is saved, then the draft let go.
  await act(async () => bodyEditor().commands.insertContentAt(1, 'Sure'))
  view.unmount()
  const leaving = closeRef.current
  expect(leaving).not.toBeNull()
  await act(async () => expect(await leaving!()).toBe(true))
  expect(api.save.mock.calls.at(-1)![0].fields.text).toMatch(/^Sure/)
  expect(api.discard).not.toHaveBeenCalled()
  expect(api.release).toHaveBeenCalledWith({ accountId: 'account', id: 'docked' })
  expect(closed).toHaveBeenCalledOnce()
  expect(closeRef.current).toBeNull()

  // Left as it was made, it goes.
  api = bridge()
  view = render(
    <Composer
      initial={replyDraft('untouched')}
      status={status}
      popup={false}
      onClose={() => {}}
      fresh
      docked
    />
  )
  await settle()
  view.unmount()
  await settle()
  expect(api.discard).toHaveBeenCalledWith(expect.objectContaining({ id: 'untouched' }))
  expect(api.release).toHaveBeenCalled()

  // Written, saved, emptied again and taken away before the next autosave: it is as it was made,
  // and goes by the revision its last save made, the only one main accepts.
  api = bridge()
  view = render(
    <Composer
      initial={replyDraft('emptied', { format: 'plain' })}
      status={status}
      popup={false}
      onClose={() => {}}
      fresh
      docked
    />
  )
  const area = screen.getByLabelText('Plain text message')
  fireEvent.change(area, { target: { value: 'Sure\n\n> Notes' } })
  await waitFor(() => expect(api.save).toHaveBeenCalledOnce())
  await settle()
  fireEvent.change(area, { target: { value: '\n\n\n> Notes' } })
  view.unmount()
  await settle()
  expect(api.save).toHaveBeenCalledTimes(2)
  const saved = api.save.mock.calls[1]![0].revision + 1
  expect(api.discard).toHaveBeenCalledWith(expect.objectContaining({ id: 'emptied', revision: saved }))
})

it('an edit anywhere in the signature or quote keeps a draft made for the composer', async () => {
  // The editor behind the body, for placing the caret where a click would.
  const editorOf = () =>
    (screen.getByRole('textbox', { name: 'Message body' }) as HTMLElement & {
      editor: { commands: { focus: (position: number) => boolean } }
    }).editor
  // The position at the end of paragraph `index`, as ProseMirror counts it: one per character
  // plus the opening and closing of each paragraph.
  const after = (paragraphs: string[], index: number) =>
    paragraphs.slice(0, index + 1).reduce((size, text) => size + text.length + 2, 0) - 1
  const signed = (id: string) =>
    draft(
      id,
      {
        html: '<p></p><p>Ada Lovelace</p><p>Analytical Engines</p>',
        text: '\nAda Lovelace\nAnalytical Engines'
      },
      { signatureContentId: 'signature' }
    )
  const sign = () => {
    const api = bridge()
    window.volplane.workflow = (async () => ({
      state: {
        contents: [
          { id: 'signature', kind: 'signature', text: 'Ada Lovelace\nAnalytical Engines' }
        ]
      }
    })) as unknown as typeof window.volplane.workflow
    return api
  }
  const type = async (position: number, text: string) => {
    await act(async () => {
      editorOf().commands.focus(position)
    })
    await settle()
    await userEvent.keyboard(text)
    await settle()
  }

  // The second line of a two-line signature, below its unchanged first line.
  let api = sign()
  render(
    <Composer initial={signed('signature')} status={status} popup={false} onClose={() => {}} fresh />
  )
  await settle()
  await type(after(['', 'Ada Lovelace', 'Analytical Engines'], 2), ' Ltd')
  expect(screen.getByRole('textbox', { name: 'Message body' }).textContent).toContain(
    'Analytical Engines Ltd'
  )
  await escape()
  expect(api.save).toHaveBeenCalled()
  expect(api.save.mock.calls.at(-1)![0].fields.text).toContain('Analytical Engines Ltd')
  expect(api.discard).not.toHaveBeenCalled()
  cleanup()

  // Inside the quoted message of a reply.
  api = sign()
  const reply = draft(
    'quoted',
    {
      to: 'ada@example.invalid',
      subject: 'Re: Notes',
      html: '<p></p><blockquote><p>Notes</p></blockquote>',
      text: '\n\n> Notes'
    },
    { mode: 'reply', threadId: 'thread' }
  )
  render(<Composer initial={reply} status={status} popup={false} onClose={() => {}} fresh />)
  await settle()
  await type(after(['', 'Notes'], 1) + 1, ' and more')
  await escape()
  expect(api.discard).not.toHaveBeenCalled()
  cleanup()

  // Discard on it offers Undo rather than taking it at once.
  api = sign()
  const onDiscard = vi.fn()
  render(
    <Composer
      initial={signed('undo')}
      status={status}
      popup={false}
      onClose={() => {}}
      onDiscard={onDiscard}
      fresh
    />
  )
  await settle()
  await type(after(['', 'Ada Lovelace', 'Analytical Engines'], 2), ' Ltd')
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Discard draft' })))
  await settle()
  expect(api.discard).not.toHaveBeenCalled()
  expect(onDiscard).toHaveBeenCalledWith(expect.objectContaining({ id: 'undo' }))
  cleanup()

  // Left exactly as it was made, signature and all, it still goes.
  api = sign()
  render(
    <Composer initial={signed('as-made')} status={status} popup={false} onClose={() => {}} fresh />
  )
  await settle()
  await escape()
  expect(api.discard).toHaveBeenCalledWith(expect.objectContaining({ id: 'as-made' }))
})

it('Discard on an empty draft asks nothing; with content it goes with Undo, or asks in a composer window', async () => {
  let api = bridge()
  const closed = vi.fn()
  render(<Composer initial={draft('empty')} status={status} popup={false} onClose={closed} />)
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Discard draft' })))
  await settle()
  expect(screen.queryByText('Discard this draft?')).toBeNull()
  expect(api.discard).toHaveBeenCalledWith({ accountId: 'account', id: 'empty', revision: 0 })
  expect(closed).toHaveBeenCalledOnce()
  cleanup()

  api = bridge()
  const onDiscard = vi.fn()
  render(
    <Composer
      initial={draft('written', { to: 'ada@example.invalid' })}
      status={status}
      popup={false}
      onClose={closed}
      onDiscard={onDiscard}
    />
  )
  fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'Plans' } })
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Discard draft' })))
  await settle()
  expect(screen.queryByText('Discard this draft?')).toBeNull()
  // Saved first, then handed over; nothing is discarded yet.
  expect(api.save).toHaveBeenCalledOnce()
  expect(api.discard).not.toHaveBeenCalled()
  expect(api.release).toHaveBeenCalled()
  expect(onDiscard).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'written', revision: 1, fields: expect.objectContaining({ subject: 'Plans' }) })
  )
  cleanup()

  api = bridge()
  render(
    <Composer
      initial={draft('window', { to: 'ada@example.invalid' })}
      status={status}
      popup
      onClose={closed}
    />
  )
  fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }))
  expect(screen.getByText('Discard this draft?')).toBeTruthy()
  expect(api.discard).not.toHaveBeenCalled()
})

it('a discarded draft goes from storage only after Undo has passed', async () => {
  vi.useFakeTimers()
  const api = bridge()
  const reopen = vi.fn(),
    report = vi.fn()
  const { result } = renderHook(() => useDraftDiscard(reopen, report))
  act(() => result.current.start(draft('first', {}, { revision: 3 })))
  expect(result.current.pending?.id).toBe('first')
  act(() => vi.advanceTimersByTime(DISCARD_UNDO - 1))
  expect(api.discard).not.toHaveBeenCalled()
  // Undo opens the untouched draft again and discards nothing.
  act(() => result.current.undo())
  expect(reopen).toHaveBeenCalledWith('first')
  expect(result.current.pending).toBeNull()
  act(() => vi.advanceTimersByTime(DISCARD_UNDO))
  expect(api.discard).not.toHaveBeenCalled()

  // Gmail edits keep the draft for review, and the window says so.
  api.discard.mockResolvedValueOnce({ ...draft('fourth'), state: 'conflict' } as never)
  act(() => result.current.start(draft('fourth')))
  await act(async () => {
    vi.advanceTimersByTime(DISCARD_UNDO)
  })
  expect(report).toHaveBeenCalledWith('Gmail changed this draft, so it was kept. Review it in Drafts.')
})

it('each discarded draft waits out its own Undo, and Undo brings back the newest first', async () => {
  vi.useFakeTimers()
  const api = bridge()
  const reopen = vi.fn()
  const { result, unmount } = renderHook(() => useDraftDiscard(reopen, () => {}))
  act(() => result.current.start(draft('first', {}, { revision: 2 })))
  act(() => vi.advanceTimersByTime(4000))
  // A second discard leaves the first its whole period; both are out of view.
  act(() => result.current.start(draft('second')))
  expect(api.discard).not.toHaveBeenCalled()
  expect(result.current.pending?.id).toBe('second')
  expect(result.current.hidden).toEqual(['first', 'second'])
  await act(async () => {
    vi.advanceTimersByTime(DISCARD_UNDO - 4000 - 1)
  })
  expect(api.discard).not.toHaveBeenCalled()
  await act(async () => {
    vi.advanceTimersByTime(1)
  })
  expect(api.discard).toHaveBeenCalledExactlyOnceWith({
    accountId: 'account',
    id: 'first',
    revision: 2
  })
  expect(result.current.pending?.id).toBe('second')
  await act(async () => {
    vi.advanceTimersByTime(4000)
  })
  expect(api.discard).toHaveBeenLastCalledWith({ accountId: 'account', id: 'second', revision: 0 })
  expect(result.current.pending).toBeNull()

  // Undo takes the newest, then the one before it; each opens again and is never discarded.
  api.discard.mockClear()
  act(() => result.current.start(draft('third')))
  act(() => result.current.start(draft('fourth')))
  act(() => result.current.start(draft('fifth')))
  act(() => result.current.undo())
  expect(reopen).toHaveBeenLastCalledWith('fifth')
  expect(result.current.pending?.id).toBe('fourth')
  act(() => result.current.undo())
  expect(reopen).toHaveBeenLastCalledWith('fourth')
  expect(result.current.hidden).toEqual(['third'])
  await act(async () => {
    vi.advanceTimersByTime(DISCARD_UNDO)
  })
  expect(api.discard).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'third' }))

  // A window closed while discards wait keeps every one of them.
  api.discard.mockClear()
  act(() => result.current.start(draft('sixth')))
  act(() => vi.advanceTimersByTime(4000))
  act(() => result.current.start(draft('seventh')))
  unmount()
  await act(async () => {
    vi.advanceTimersByTime(DISCARD_UNDO * 2)
  })
  expect(api.discard).not.toHaveBeenCalled()
})

it('reserves account-scoped delayed discard before a switch and cancels that permit on Undo', async () => {
  vi.useFakeTimers()
  const api = bridge()
  const permit = '00000000-0000-4000-8000-000000000001'
  const prepare = vi.fn(async () => ({ permit, dueAt: Date.now() + DISCARD_UNDO }))
  const cancel = vi.fn(async () => null)
  Object.assign(window.volplane, { prepareDraftDiscard: prepare, cancelDraftDiscard: cancel })
  const hook = renderHook(() => useDraftDiscard(vi.fn(), vi.fn()))
  act(() => hook.result.current.start(draft('a')))
  expect(prepare).toHaveBeenCalledWith({ accountId: 'account', id: 'a', revision: 0 })
  await act(async () => { await vi.advanceTimersByTimeAsync(DISCARD_UNDO) })
  expect(api.discard).toHaveBeenCalledWith({ accountId: 'account', id: 'a', revision: 0, permit })
  act(() => hook.result.current.start(draft('b')))
  act(() => hook.result.current.undo())
  await act(async () => { await Promise.resolve() })
  expect(cancel).toHaveBeenCalledWith({ permit })
  await act(async () => { await vi.advanceTimersByTimeAsync(DISCARD_UNDO) })
  expect(api.discard).toHaveBeenCalledTimes(1)
})

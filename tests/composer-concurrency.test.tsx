import { it, expect, vi } from 'vitest'
import { render, fireEvent, screen, act, cleanup } from '@testing-library/react'
import { Composer } from '../src/renderer/Composer'
import { DraftView, type DraftView as View } from '../src/shared/drafts'
import type { Bridge, Status } from '../src/shared/contracts'

const draft = (id: string, fields: Partial<View['fields']>) =>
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
    recoveries: []
  })
const status = (connected: boolean) =>
  ({
    connection: connected ? 'connected' : 'disconnected',
    configured: true,
    account: { id: 'account', email: 'owner@example.invalid', name: 'Boundary' },
    sync: 'idle',
    notice: null,
    lastSync: 1,
    hasMore: false,
    cachedCount: 0,
    canModify: connected
  }) as Status
it('a dirty composer keeps its original edit revision when another window broadcasts a newer ACK', async () => {
  let broadcast: (value: View) => void = () => {}
  const view = draft('draft', {
    to: 'peer@example.invalid',
    subject: 'base',
    html: '<p>base</p>',
    text: 'base'
  })
  const save = vi.fn(async (input) => ({
    ...view,
    version: 2,
    revision: 1,
    fields: { ...view.fields, subject: 'window A' },
    state: 'conflict',
    error: 'Both versions preserved',
    recoveries: [
      {
        id: 'recovery',
        kind: 'window',
        createdAt: 2,
        fields: input.fields,
        providerMessageId: null
      }
    ]
  }))
  window.volplane = {
    schedules: async () => [],
    sends: async () => [],
    onDraft: (listener: (value: View) => void) => {
      broadcast = listener
      return () => {}
    },
    onComposerCloseCancelled: vi.fn(() => () => {}),
    onCloseDraft: () => () => {},
    saveDraft: save
  } as unknown as Bridge
  render(<Composer initial={view} status={status(true)} popup={false} onClose={() => {}} />)
  fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'window B unsaved' } })
  await act(async () =>
    broadcast({ ...view, revision: 1, version: 1, fields: { ...view.fields, subject: 'window A' } })
  )
  expect((screen.getByLabelText('Subject') as HTMLInputElement).value).toBe('window B unsaved')
  fireEvent.click(screen.getByRole('button', { name: 'More' }))
  await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Save draft' })))
  expect(save).toHaveBeenCalledOnce()
  expect(save.mock.calls[0]![0].revision).toBe(0)
  expect(save.mock.calls[0]![0].fields.subject).toBe('window B unsaved')
  expect(screen.getByText('Unsaved edit')).toBeTruthy()
  cleanup()
})

it('ordinary native close waits for durable ACK and a failed save keeps the composer open', async () => {
  let close: (request: { id: string; token: string }) => void = () => {}
  const token = '4e3b5b22-efbc-4a3b-9b62-d24f7654eabc'
  let resume: (id: string) => void = () => {}
  const view = draft('close_draft', { subject: 'base' })
  let succeed = false
  const ack = vi.fn(async () => null),
    cancel = vi.fn(async () => null)
  const save = vi.fn(async (input) => {
    if (!succeed) throw new Error('Supplemental local storage failure')
    return { ...view, version: 1, revision: 1, fields: input.fields }
  })
  window.volplane = {
    schedules: async () => [],
    sends: async () => [],
    onDraft: () => () => {},
    onComposerCloseCancelled: (listener: (id: string) => void) => {
      resume = listener
      return () => {}
    },
    onCloseDraft: (listener: (request: { id: string; token: string }) => void) => {
      close = listener
      return () => {}
    },
    saveDraft: save,
    ackComposerClose: ack,
    cancelComposerClose: cancel
  } as unknown as Bridge
  render(
    <Composer
      initial={view}
      status={status(false)}
      popup={false}
      onClose={() => {
        throw new Error('Closed without ACK')
      }}
    />
  )
  fireEvent.change(screen.getByLabelText('Subject'), {
    target: { value: 'last ordinary-close edit' }
  })
  await act(async () => {
    close({ id: view.id, token })
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  expect(ack).not.toHaveBeenCalled()
  expect(cancel).toHaveBeenCalledOnce()
  expect((screen.getByLabelText('Subject') as HTMLInputElement).value).toBe(
    'last ordinary-close edit'
  )
  expect((screen.getByLabelText('Subject') as HTMLInputElement).readOnly).toBe(true)
  fireEvent.change(screen.getByLabelText('Subject'), {
    target: { value: 'must not change while closing' }
  })
  await act(async () => resume(view.id))
  expect((screen.getByLabelText('Subject') as HTMLInputElement).readOnly).toBe(false)
  expect((screen.getByLabelText('Subject') as HTMLInputElement).value).toBe(
    'last ordinary-close edit'
  )
  fireEvent.change(screen.getByLabelText('Subject'), {
    target: { value: 'edit after cancelled close' }
  })
  succeed = true
  await act(async () => {
    close({ id: view.id, token })
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  expect(ack).toHaveBeenCalledWith({ accountId: 'account', id: view.id, revision: 1, token })
  cleanup()
})

it('thawing a clean acknowledged composer does not create a phantom edit or revision', async () => {
  let close: (request: { id: string; token: string }) => void = () => {}
  let resume: (id: string) => void = () => {}
  const view = draft('clean_close', {
    subject: 'unchanged',
    html: '<p>unchanged</p>',
    text: 'unchanged'
  })
  const save = vi.fn(async () => {
    throw new Error('No content edit was made')
  })
  const ack = vi.fn(async () => null)
  window.volplane = {
    schedules: async () => [],
    sends: async () => [],
    onDraft: () => () => {},
    onCloseDraft: (listener: typeof close) => {
      close = listener
      return () => {}
    },
    onComposerCloseCancelled: (listener: typeof resume) => {
      resume = listener
      return () => {}
    },
    saveDraft: save,
    ackComposerClose: ack
  } as unknown as Bridge
  render(<Composer initial={view} status={status(false)} popup={false} onClose={() => {}} />)
  await act(async () => {
    close({ id: view.id, token: 'eb1b8c99-7357-4868-9fbb-dd62d69d25cc' })
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  expect(ack).toHaveBeenCalledOnce()
  await act(async () => {
    resume(view.id)
    await new Promise((resolve) => setTimeout(resolve, 350))
  })
  expect(save).not.toHaveBeenCalled()
  expect((screen.getByLabelText('Subject') as HTMLInputElement).readOnly).toBe(false)
  cleanup()
})

it('composer shortcuts leave an external dialog in control of Escape and text editing', async () => {
  const view = draft('modal_focus', {
    subject: 'preserved',
    html: '<p>preserved</p>',
    text: 'preserved'
  })
  const release = vi.fn(async () => null),
    closed = vi.fn(),
    save = vi.fn()
  window.volplane = {
    schedules: async () => [],
    sends: async () => [],
    onDraft: () => () => {},
    onCloseDraft: () => () => {},
    onComposerCloseCancelled: () => () => {},
    releaseComposer: release,
    saveDraft: save
  } as unknown as Bridge
  render(
    <>
      <Composer initial={view} status={status(false)} popup={false} onClose={closed} />
      <div role="dialog">
        <input aria-label="External dialog input" />
      </div>
      <details open>
        <summary>Actions</summary>
        <button aria-label="External menu item">Item</button>
      </details>
    </>
  )
  const input = screen.getByLabelText('External dialog input')
  await act(async () => {
    fireEvent.keyDown(input, { key: 'Escape' })
    await Promise.resolve()
  })
  expect(release).not.toHaveBeenCalled()
  expect(closed).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: 'k', metaKey: true })
  expect(screen.queryByLabelText('Link URL')).toBeNull()
  expect(save).not.toHaveBeenCalled()
  await act(async () => {
    fireEvent.keyDown(screen.getByLabelText('External menu item'), { key: 'Escape' })
    await Promise.resolve()
  })
  expect(release).not.toHaveBeenCalled()
  expect(closed).not.toHaveBeenCalled()
  await act(async () => {
    fireEvent.keyDown(document.body, { key: 'Escape' })
    await Promise.resolve()
  })
  expect(release).not.toHaveBeenCalled()
  expect(closed).not.toHaveBeenCalled()
  cleanup()
})

it('confirming discard freezes edits so a late autosave cannot race it', async () => {
  const view = draft('discard_race', { subject: 'base' })
  let settle: { resolve: (value: View) => void; reject: (error: Error) => void } | null = null
  const save = vi.fn(async (input) => ({ ...view, version: 1, revision: 1, fields: input.fields }))
  const discard = vi.fn(
    () => new Promise<View>((resolve, reject) => (settle = { resolve, reject }))
  )
  const closed = vi.fn()
  window.volplane = {
    schedules: async () => [],
    sends: async () => [],
    onDraft: () => () => {},
    onCloseDraft: () => () => {},
    onComposerCloseCancelled: () => () => {},
    saveDraft: save,
    discardDraft: discard
  } as unknown as Bridge
  render(<Composer initial={view} status={status(false)} popup={false} onClose={closed} />)
  const subject = () => screen.getByLabelText('Subject') as HTMLInputElement
  fireEvent.change(subject(), { target: { value: 'saved before discard' } })
  fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }))
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  expect(save).toHaveBeenCalledOnce()
  expect(discard).toHaveBeenCalledWith({ accountId: 'account', id: view.id, revision: 1 })
  expect(subject().readOnly).toBe(true)
  fireEvent.change(subject(), { target: { value: 'typed while discarding' } })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350))
  })
  expect(save).toHaveBeenCalledOnce()
  await act(async () => settle!.reject(new Error('Supplemental discard rejection')))
  expect(subject().readOnly).toBe(false)
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  expect(discard).toHaveBeenCalledTimes(2)
  await act(async () => settle!.resolve({ ...view, version: 2, revision: 1, state: 'discarded' }))
  expect(closed).toHaveBeenCalled()
  expect(save).toHaveBeenCalledOnce()
  cleanup()
})

it('a discard that Gmail edits turned into a conflict leaves the draft editable', async () => {
  const view = draft('discard_conflict', { subject: 'base' })
  const conflict = {
    ...view,
    version: 1,
    state: 'conflict',
    error: 'Gmail changed this draft. Both versions are preserved.'
  } as View
  const discard = vi.fn(async () => conflict)
  const closed = vi.fn()
  window.volplane = {
    schedules: async () => [],
    sends: async () => [],
    onDraft: () => () => {},
    onCloseDraft: () => () => {},
    onComposerCloseCancelled: () => () => {},
    saveDraft: vi.fn(),
    discardDraft: discard
  } as unknown as Bridge
  render(<Composer initial={view} status={status(false)} popup={false} onClose={closed} />)
  fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }))
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  expect(discard).toHaveBeenCalledOnce()
  expect(closed).not.toHaveBeenCalled()
  expect((screen.getByLabelText('Subject') as HTMLInputElement).readOnly).toBe(false)
  expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull()
  cleanup()
})

it('pop out saves, hands the draft to its window, then closes this composer', async () => {
  const view = draft('popout_draft', { subject: 'base' })
  const order: string[] = []
  let fail = true
  const save = vi.fn(async (input) => {
    order.push('save')
    return { ...view, version: 1, revision: 1, fields: input.fields }
  })
  const popout = vi.fn(async () => {
    order.push('popout')
    if (fail) throw new Error('Supplemental window failure')
    return null
  })
  const release = vi.fn(async () => {
    order.push('release')
    return null
  })
  const closed = vi.fn()
  window.volplane = {
    schedules: async () => [],
    sends: async () => [],
    onDraft: () => () => {},
    onCloseDraft: () => () => {},
    onComposerCloseCancelled: () => () => {},
    saveDraft: save,
    popoutDraft: popout,
    releaseComposer: release
  } as unknown as Bridge
  render(<Composer initial={view} status={status(false)} popup={false} onClose={closed} />)
  const subject = () => screen.getByLabelText('Subject') as HTMLInputElement
  fireEvent.change(subject(), { target: { value: 'moving to a window' } })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Open in new window' }))
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  // A window that could not open leaves this composer as it was, editable.
  expect(order).toEqual(['save', 'popout'])
  expect(closed).not.toHaveBeenCalled()
  expect(subject().readOnly).toBe(false)
  expect(screen.getByText('Supplemental window failure')).toBeTruthy()
  fail = false
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Open in new window' }))
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  expect(order).toEqual(['save', 'popout', 'popout', 'release'])
  expect(closed).toHaveBeenCalledOnce()
  cleanup()
})

it('reads back a dropped attachment reply and clears the warning on a successful drop', async () => {
  const view = draft('files', { subject: 'Work' })
  let stored = view
  const read = vi.fn(async () => stored)
  const drop = vi.fn(async ({ filename }: { filename: string }) => {
    const revision = stored.revision + 1
    const file = { id: 'file' + revision, filename, size: 1, mimeType: 'text/plain', contentDisposition: 'attachment' as const }
    stored = {
      ...stored, version: revision, revision,
      fields: { ...stored.fields, attachments: [...stored.fields.attachments, file] }
    } as View
    if (filename === 'two.txt') throw new Error('lost reply')
    return stored
  })
  window.volplane = {
    schedules: async () => [], sends: async () => [],
    onDraft: () => () => {}, onComposerCloseCancelled: () => () => {}, onCloseDraft: () => () => {},
    draft: read, dropDraft: drop
  } as unknown as Bridge
  try {
    render(<Composer initial={view} status={status(true)} popup={false} onClose={() => {}} />)
    const files = (...names: string[]) => act(async () => {
      fireEvent.drop(screen.getByLabelText('Subject'), {
        dataTransfer: { files: names.map((name) => ({
          name, type: 'text/plain', size: 1, arrayBuffer: async () => new Uint8Array([1]).buffer
        })) }
      })
    })
    await files('one.txt', 'two.txt', 'three.txt')
    expect(screen.getByRole('alert').textContent).toContain('add only missing files')
    expect(screen.getByRole('alert').textContent).not.toContain('1 file added')
    expect(screen.getByRole('button', { name: 'Remove two.txt' })).toBeTruthy()
    expect(read).toHaveBeenCalledExactlyOnceWith({ accountId: 'account', id: 'files' })
    expect(drop).toHaveBeenCalledTimes(2)
    await files('three.txt')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(stored.fields.attachments.map((file) => file.filename)).toEqual(['one.txt', 'two.txt', 'three.txt'])
    expect(drop).toHaveBeenCalledTimes(3)
  } finally {
    cleanup()
  }
})

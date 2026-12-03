import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { WorkflowSettings } from '../src/renderer/WorkflowSettings'
import type { Label, Result } from '../src/shared/contracts'
import { defaultWorkflow, type WorkflowContent, type WorkflowState } from '../src/shared/workflow'

const content = (id: string, title: string, kind: 'snippet' | 'signature' = 'snippet'): WorkflowContent => ({
  id,
  title,
  html: `<p>${title}</p>`,
  text: title,
  files: [],
  updatedAt: 1,
  kind,
  from: 'person@example.invalid',
  newMessage: true,
  reply: true,
  forward: false
})
const labels: Label[] = [
  { id: 'STARRED', name: 'STARRED', type: 'system' },
  { id: 'Label_7', name: 'Clients', type: 'user' },
  { id: 'Label_9', name: 'Receipts', type: 'user' }
]

let server: WorkflowState
type Mock = ReturnType<typeof vi.fn>
let bridge: Record<
  'workflow' | 'labels' | 'saveSplits' | 'deleteContent' | 'selectSignature' | 'saveContent',
  Mock
>
const view = (): Result<'workflow'> => ({
  state: server,
  splits: server.splits.map((split) => ({ id: split.id, rows: [], count: 3, unread: 0 })),
  cachedInboxThreads: 12,
  cachedMessages: 20,
  coverage: 'downloaded_inbox',
  overlap: true
})
const edit = (revision: number, change: (state: WorkflowState) => void) => {
  if (revision !== server.revision) throw new Error('Personal settings changed. Reopen and try again.')
  server = structuredClone(server)
  change(server)
  server.revision++
  return server
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  const defaults = defaultWorkflow()
  server = {
    ...defaults,
    // A split the user made, beside the default Important and Other.
    splits: [
      ...defaults.splits,
      { ...defaults.splits[0]!, id: 'flagged', name: 'Flagged', kind: 'custom', labels: ['STARRED'] }
    ],
    revision: 4,
    contents: [content('one', 'Thanks'), content('two', 'Pricing'), content('sig', 'Work', 'signature')],
    signatureId: 'sig'
  }
  bridge = {
    workflow: vi.fn(async () => view()),
    labels: vi.fn(async () => labels),
    saveSplits: vi.fn(async ({ revision, splits }) => edit(revision, (state) => (state.splits = splits))),
    deleteContent: vi.fn(async ({ revision, id }) =>
      edit(revision, (state) => {
        state.contents = state.contents.filter((item) => item.id !== id)
        if (state.signatureId === id) state.signatureId = null
      })
    ),
    selectSignature: vi.fn(async ({ revision, id }) => edit(revision, (state) => (state.signatureId = id))),
    saveContent: vi.fn()
  }
  vi.stubGlobal('volplane', bridge)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function Page({ section }: { section: 'splits' | 'snippets' | 'signatures' }) {
  const [data, setData] = useState(view)
  return (
    <WorkflowSettings
      section={section}
      accountId="account"
      accountEmail="person@example.invalid"
      data={data}
      onChange={async () => setData(await window.volplane.workflow({ accountId: 'account' }))}
    />
  )
}
const user = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
// The new split's editor (closed splits keep their editors in the DOM).
const fresh = () => within(document.querySelector<HTMLElement>('.workflow-new')!)

it('a deleted snippet leaves at once with Undo, and Undo brings it back without writing', async () => {
  const keys = user()
  render(<Page section="snippets" />)
  await keys.click(screen.getByRole('button', { name: 'Delete Thanks' }))
  expect(screen.queryByRole('button', { name: 'Delete Thanks' })).toBeNull()
  // Focus moves on to the next snippet.
  expect(document.activeElement?.textContent).toContain('Pricing')
  await keys.click(screen.getByRole('button', { name: /Undo/ }))
  expect(screen.getByRole('button', { name: 'Delete Thanks' })).toBeTruthy()
  expect(document.activeElement?.textContent).toContain('Thanks')
  await act(() => vi.advanceTimersByTimeAsync(10000))
  expect(bridge.deleteContent).not.toHaveBeenCalled()
  expect(server.contents.map((item) => item.id)).toEqual(['one', 'two', 'sig'])
})

it('a delete nobody undoes is written once the toast times out', async () => {
  const keys = user()
  render(<Page section="snippets" />)
  await keys.click(screen.getByRole('button', { name: 'Delete Pricing' }))
  await act(() => vi.advanceTimersByTimeAsync(5000))
  expect(bridge.deleteContent).not.toHaveBeenCalled()
  await act(() => vi.advanceTimersByTimeAsync(1500))
  expect(bridge.deleteContent).toHaveBeenCalledTimes(1)
  expect(bridge.deleteContent).toHaveBeenCalledWith({ accountId: 'account', revision: 4, id: 'two' })
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  expect(screen.queryByRole('button', { name: 'Delete Pricing' })).toBeNull()
})

it('Z undoes from the page, and a second delete writes the first before waiting itself', async () => {
  const keys = user()
  render(<Page section="snippets" />)
  await keys.click(screen.getByRole('button', { name: 'Delete Thanks' }))
  await keys.keyboard('z')
  expect(screen.getByRole('button', { name: 'Delete Thanks' })).toBeTruthy()
  await keys.click(screen.getByRole('button', { name: 'Delete Thanks' }))
  await keys.click(screen.getByRole('button', { name: 'Delete Pricing' }))
  await waitFor(() => expect(bridge.deleteContent).toHaveBeenCalledTimes(1))
  expect(bridge.deleteContent).toHaveBeenLastCalledWith({ accountId: 'account', revision: 4, id: 'one' })
  await act(() => vi.advanceTimersByTimeAsync(6500))
  expect(bridge.deleteContent).toHaveBeenCalledTimes(2)
  expect(bridge.deleteContent).toHaveBeenLastCalledWith({ accountId: 'account', revision: 5, id: 'two' })
})

it('a delete being written stays hidden until it lands, so it cannot be deleted again', async () => {
  const keys = user()
  let land = () => {}
  const write = bridge.deleteContent.getMockImplementation() as (input: unknown) => unknown
  bridge.deleteContent.mockImplementationOnce(
    (input: unknown) => new Promise((resolve) => (land = () => resolve(write(input))))
  )
  render(<Page section="snippets" />)
  await keys.click(screen.getByRole('button', { name: 'Delete Thanks' }))
  await keys.click(screen.getByRole('button', { name: 'Delete Pricing' }))
  await waitFor(() => expect(bridge.deleteContent).toHaveBeenCalledTimes(1))
  // Thanks is still being written: it doesn't come back, and Undo only restores Pricing.
  expect(screen.queryByRole('button', { name: 'Delete Thanks' })).toBeNull()
  await keys.click(screen.getByRole('button', { name: /Undo/ }))
  expect(screen.getByRole('button', { name: 'Delete Pricing' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Delete Thanks' })).toBeNull()
  await act(async () => land())
  await waitFor(() => expect(server.contents.map((item) => item.id)).toEqual(['two', 'sig']))
  expect(screen.queryByRole('button', { name: 'Delete Thanks' })).toBeNull()
})

it('a waiting delete still lands after a composer moved the settings on', async () => {
  const keys = user()
  const view = render(<Page section="snippets" />)
  await keys.click(screen.getByRole('button', { name: 'Delete Thanks' }))
  // A composer saves a snippet meanwhile, so the page's revision is stale.
  server = { ...structuredClone(server), revision: server.revision + 1 }
  view.unmount()
  await waitFor(() => expect(server.contents.map((item) => item.id)).toEqual(['two', 'sig']))
  expect(bridge.deleteContent).toHaveBeenCalledTimes(2)
})

it('leaving Settings writes a delete still waiting for Undo', async () => {
  const keys = user()
  const { unmount } = render(<Page section="signatures" />)
  await keys.click(screen.getByRole('button', { name: 'Delete Work' }))
  unmount()
  await waitFor(() => expect(bridge.deleteContent).toHaveBeenCalledTimes(1))
  expect(server.signatureId).toBeNull()
})

it('a split delete waits for Undo too, then saves the splits without it', async () => {
  const keys = user()
  render(<Page section="splits" />)
  await keys.click(screen.getByText('Flagged'))
  await keys.click(screen.getByRole('button', { name: 'Delete split' }))
  expect(screen.queryByText('Flagged')).toBeNull()
  expect(bridge.saveSplits).not.toHaveBeenCalled()
  await act(() => vi.advanceTimersByTimeAsync(6500))
  expect(bridge.saveSplits).toHaveBeenCalledTimes(1)
  expect(bridge.saveSplits.mock.calls[0]![0].splits.map((split: { id: string }) => split.id)).toEqual([
    'important',
    'other',
    'noise'
  ])
})

it('labels are chosen by name and saved as Gmail label IDs', async () => {
  const keys = user()
  render(<Page section="splits" />)
  await keys.click(screen.getByRole('button', { name: 'Create split' }))
  await keys.type(fresh().getByRole('textbox', { name: 'Split name' }), 'Clients')
  await keys.type(fresh().getByRole('combobox', { name: 'Split labels' }), 'clie')
  expect(fresh().getAllByRole('option').map((option) => option.textContent)).toEqual(['Clients'])
  await keys.keyboard('{Enter}')
  // Escape closes the list and goes no further, so an open dialog stays open.
  const beyond = vi.fn()
  window.addEventListener('keydown', beyond)
  await keys.keyboard('{ArrowDown}')
  expect(fresh().getByRole('listbox')).toBeTruthy()
  await keys.keyboard('{Escape}')
  expect(fresh().queryByRole('listbox')).toBeNull()
  expect(beyond.mock.calls.filter(([event]) => event.key === 'Escape')).toEqual([])
  window.removeEventListener('keydown', beyond)
  // With nothing typed or chosen, Enter saves the split.
  await keys.keyboard('{Enter}')
  await waitFor(() => expect(bridge.saveSplits).toHaveBeenCalledTimes(1))
  const saved = bridge.saveSplits.mock.calls[0]![0].splits.at(-1)
  expect(saved).toMatchObject({ name: 'Clients', labels: ['Label_7'], kind: 'custom' })
})

it('shows every grouped sender and replacing the field removes all earlier sender rules', async () => {
  server.splits.push({ ...server.splits[0]!, id: 'school', name: 'School', kind: 'custom', from: '', senders: ['old@school.invalid', 'admin@school.invalid'] })
  const keys = user()
  render(<Page section="splits" />)
  await keys.click(screen.getByText('School'))
  const editor = within(screen.getByText('School').closest('details')!)
  const field = editor.getByRole('textbox', { name: 'Split sender' }) as HTMLInputElement
  expect(field.value.split(',').map((value) => value.trim())).toEqual(['old@school.invalid', 'admin@school.invalid'])
  await keys.clear(field)
  await keys.type(field, 'new@school.invalid, team@school.invalid')
  await keys.click(editor.getByRole('button', { name: 'Save split' }))
  await waitFor(() => expect(bridge.saveSplits).toHaveBeenCalledOnce())
  expect(server.splits.find((split) => split.id === 'school')).toMatchObject({ from: '', senders: ['new@school.invalid', 'team@school.invalid'] })
})

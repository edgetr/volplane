import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { CleanStartDialog, CleanToast, cutoff } from '../src/renderer/CleanStart'
import type { CleanStart } from '../src/shared/contracts'

// Clean start's window side: the count main lists from Gmail for a day, Start, the progress main
// reports as the run goes (Status.clean), Cancel, Resume and Undo. The run itself, Gmail and the
// journal are main's (tests/clean-start-native-check.ts).
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const run = (fields: Partial<CleanStart> = {}): CleanStart => ({
  id: 'run-1',
  accountId: 'account',
  before: new Date(2026, 8, 30).getTime(),
  createdAt: Date.now(),
  conversations: 1234,
  messages: 1500,
  archived: 0,
  failed: 0,
  state: 'running',
  undo: 'none',
  undone: 0,
  kept: 0,
  left: 0,
  error: null,
  ...fields
})
function bridge() {
  const value = {
    cleanPreview: vi.fn(async ({ before }: { before: number }) => ({
      token: `count-${before}`,
      before,
      conversations: 1234,
      messages: 1500
    })),
    cleanStart: vi.fn(async () => run()),
    cleanControl: vi.fn(async ({ action }: { action: string }) => run({ state: action === 'cancel' ? 'cancelled' : 'running' }))
  }
  vi.stubGlobal('volplane', value)
  return value
}

it('the cut-off is the start of the chosen day in this computer’s zone', () => {
  const now = new Date(2026, 9, 30, 15, 42)
  expect(cutoff('week', '', now)).toBe(new Date(2026, 9, 23).getTime())
  expect(cutoff('month', '', now)).toBe(new Date(2026, 8, 30).getTime())
  expect(cutoff('quarter', '', now)).toBe(new Date(2026, 6, 30).getTime())
  expect(cutoff('date', '2026-01-05', now)).toBe(new Date(2026, 0, 5).getTime())
  expect(cutoff('date', '', now)).toBeNull()
})

it('counts what Gmail lists for the day, recounts for another, and archives exactly that count', async () => {
  const api = bridge()
  render(<CleanStartDialog open onOpenChange={() => {}} accountId="account" run={null} canModify />)
  await waitFor(() => expect(api.cleanPreview).toHaveBeenCalledWith({ accountId: 'account', before: cutoff('month', '') }))
  expect(await screen.findByText(/1,234 conversations in the Inbox from before/)).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: '1 week' }))
  await waitFor(() => expect(api.cleanPreview).toHaveBeenLastCalledWith({ accountId: 'account', before: cutoff('week', '') }))
  const archive = await screen.findByRole('button', { name: 'Archive 1,234 conversations' })
  await userEvent.click(archive)
  expect(api.cleanStart).toHaveBeenCalledWith({ accountId: 'account', token: `count-${cutoff('week', '')}` })
})

it('a day with nothing older says so and offers nothing to archive', async () => {
  const api = bridge()
  api.cleanPreview.mockImplementation(async ({ before }) => ({ token: 't', before, conversations: 0, messages: 0 }))
  render(<CleanStartDialog open onOpenChange={() => {}} accountId="account" run={null} canModify />)
  expect(await screen.findByText(/Nothing in the Inbox is from before/)).toBeTruthy()
  expect((screen.getByRole('button', { name: 'Archive' }) as HTMLButtonElement).disabled).toBe(true)
})

it('shows the progress main reports, and Cancel stops it between batches', async () => {
  const api = bridge()
  const { rerender } = render(
    <CleanStartDialog open onOpenChange={() => {}} accountId="account" run={run({ archived: 400 })} canModify />
  )
  expect(screen.getByText('Archiving 400 of 1,234 conversations…')).toBeTruthy()
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('32')
  // No new count while a run goes on.
  expect(api.cleanPreview).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(api.cleanControl).toHaveBeenCalledWith({ accountId: 'account', id: 'run-1', action: 'cancel' })
  rerender(<CleanStartDialog open onOpenChange={() => {}} accountId="account" run={run({ archived: 1000, state: 'cancelled' })} canModify />)
  expect(screen.getByText('Cancelled. 1,000 of 1,234 conversations archived.')).toBeTruthy()
  // What is done stays done and can be undone, or the rest archived after all.
  expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
  expect(api.cleanControl).toHaveBeenLastCalledWith({ accountId: 'account', id: 'run-1', action: 'undo' })
})

it('a run waiting for Gmail after a restart or offline shows it goes on by itself', () => {
  bridge()
  render(<CleanStartDialog open onOpenChange={() => {}} accountId="account" run={run({ archived: 600, state: 'waiting', error: 'Cannot reach Gmail.' })} canModify />)
  expect(screen.getByText('Clean start waits for Gmail. 600 of 1,234 conversations archived.')).toBeTruthy()
  expect(screen.getByText('Cannot reach Gmail.')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
})

it('a stopped run offers Resume; a finished one Undo, and the Undo’s own progress and result', async () => {
  const api = bridge()
  const { rerender } = render(
    <CleanStartDialog open onOpenChange={() => {}} accountId="account" run={run({ archived: 1000, failed: 30, state: 'stopped', error: 'Gmail rejected this action (HTTP 400).' })} canModify />
  )
  expect(screen.getByText('Gmail rejected this action (HTTP 400).')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Resume' }))
  expect(api.cleanControl).toHaveBeenCalledWith({ accountId: 'account', id: 'run-1', action: 'resume' })
  rerender(<CleanStartDialog open onOpenChange={() => {}} accountId="account" run={run({ archived: 1234, state: 'done' })} canModify />)
  expect(screen.getByText(/Archived 1,234 conversations from before/)).toBeTruthy()
  rerender(<CleanStartDialog open onOpenChange={() => {}} accountId="account" run={run({ archived: 1234, state: 'done', undo: 'running', undone: 500 })} canModify />)
  expect(screen.getByText('Bringing back 500 of 1,234 conversations…')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
  rerender(<CleanStartDialog open onOpenChange={() => {}} accountId="account" run={run({ archived: 1234, state: 'done', undo: 'done', undone: 1232, kept: 2 })} canModify />)
  expect(screen.getByText('Brought back 1,232 conversations. 2 conversations changed since and stay as they are.')).toBeTruthy()
  // A new Clean start can be counted again.
  await userEvent.click(screen.getByRole('button', { name: 'Choose another date' }))
  await waitFor(() => expect(api.cleanPreview).toHaveBeenCalled())
})

it('the toast follows the run while the dialog is closed, and opens it', async () => {
  bridge()
  const open = vi.fn()
  const { rerender } = render(<CleanToast accountId="account" run={run({ archived: 200 })} onOpen={open} />)
  expect(screen.getByRole('status').textContent).toContain('Archiving 200 of 1,234 conversations…')
  await userEvent.click(screen.getByRole('button', { name: /Archiving/ }))
  expect(open).toHaveBeenCalled()
  rerender(<CleanToast accountId="account" run={run({ archived: 1234, state: 'done' })} onOpen={open} />)
  expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(screen.queryByRole('status')).toBeNull()
})

it('a run longer than an hour still shows how it ended, also once the dialog was open over it; an old one this window never saw run does not', () => {
  bridge()
  const createdAt = Date.now() - 2 * 3600000
  const toast = (fields: Partial<CleanStart>) => render(<CleanToast accountId="account" run={run({ createdAt, ...fields })} onOpen={() => {}} />)
  let view = toast({ id: 'long-run', archived: 900 })
  expect(screen.getByRole('status').textContent).toContain('Archiving 900 of 1,234 conversations…')
  // The dialog opens over the run, which takes the toast off the screen, and the run ends meanwhile.
  view.unmount()
  view = toast({ id: 'long-run', archived: 1234, state: 'done' })
  expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy()
  view.unmount()
  // Seen running only in the dialog: its end is news once the dialog closes.
  const dialog = render(
    <CleanStartDialog open onOpenChange={() => {}} accountId="account" run={run({ id: 'dialog-run', createdAt, archived: 10 })} canModify />
  )
  dialog.unmount()
  view = toast({ id: 'dialog-run', archived: 1234, state: 'done' })
  expect(screen.getByRole('status').textContent).toContain('Archived 1,234 conversations from before')
  expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy()
  // Dismissed, it stays away when the dialog is opened and closed again.
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(screen.queryByRole('status')).toBeNull()
  view.unmount()
  view = toast({ id: 'dialog-run', archived: 1234, state: 'done' })
  expect(screen.queryByRole('status')).toBeNull()
  view.unmount()
  // Its Undo is news again: while it runs, and how it ends, which is dismissed on its own.
  const undone = { id: 'dialog-run', archived: 1234, state: 'done' as const }
  view = toast({ ...undone, undo: 'running', undone: 600 })
  expect(screen.getByRole('status').textContent).toContain('Bringing back 600 of 1,234 conversations…')
  view.unmount()
  view = toast({ ...undone, undo: 'done', undone: 1000, left: 234, error: 'Gmail did not give them back.' })
  expect(screen.getByRole('status').textContent).toContain('Brought back 1,000 conversations. 234 conversations are still archived.')
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  view.unmount()
  view = toast({ ...undone, undo: 'done', undone: 1000, left: 234, error: 'Gmail did not give them back.' })
  expect(screen.queryByRole('status')).toBeNull()
  view.unmount()
  // Undo again ends with the same outcome as the one dismissed: its result still shows.
  view = toast({ ...undone, undo: 'running', undone: 1000 })
  expect(screen.getByRole('status').textContent).toContain('Bringing back 1,000 of 1,234 conversations…')
  view.unmount()
  view = toast({ ...undone, undo: 'done', undone: 1000, left: 234, error: 'Gmail did not give them back.' })
  expect(screen.getByRole('status').textContent).toContain('234 conversations are still archived.')
  view.unmount()
  toast({ id: 'unseen-run', archived: 1234, state: 'done' })
  expect(screen.queryByRole('status')).toBeNull()
})

it('an Undo Gmail failed says how many stay archived and why, and Undo again retries them', async () => {
  const api = bridge()
  const failed = run({ archived: 20, conversations: 20, state: 'done', undo: 'done', undone: 0, left: 20, error: 'Gmail did not make this change.' })
  const { unmount } = render(<CleanStartDialog open onOpenChange={() => {}} accountId="account" run={failed} canModify />)
  expect(screen.getByText('Brought back 0 conversations. 20 conversations are still archived.')).toBeTruthy()
  expect(screen.getByText('Gmail did not make this change.')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Undo again' }))
  expect(api.cleanControl).toHaveBeenCalledWith({ accountId: 'account', id: 'run-1', action: 'undo' })
  unmount()
  render(<CleanToast accountId="account" run={failed} onOpen={() => {}} />)
  expect(screen.getByRole('button', { name: 'Undo again' })).toBeTruthy()
})

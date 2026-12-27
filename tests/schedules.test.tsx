import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Delivery, Outbox } from '../src/renderer/Delivery'
import { ReminderPicker, Schedules } from '../src/renderer/Schedules'
import type { SaveSchedule, Schedule } from '../src/shared/schedules'
import type { SendView } from '../src/shared/sends'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const schedule = (id: string): Schedule =>
  ({
    id, accountId: 'a', generation: 1, kind: 'reminder', state: 'pending', dueAt: Date.now() + 86400000,
    zone: 'UTC', condition: 'always', snooze: true, threadId: `t-${id}`, draftId: null, subject: id
  }) as Schedule

it('going back from Change time returns focus to the row it was opened from', async () => {
  vi.stubGlobal('volplane', { platform: 'darwin', schedules: async () => [schedule('one'), schedule('two')] })
  const user = userEvent.setup()
  render(<Schedules accountId="a" openThread={() => {}} openDraft={() => {}} />)
  await user.click((await screen.findAllByRole('button', { name: 'Change time' }))[1]!)
  expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'When' }))
  await user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('region', { name: 'two' })))
})

it('an archive Gmail did not confirm never reads as not archived', () => {
  vi.stubGlobal('volplane', { platform: 'darwin' })
  const value = { id: 's', accountId: 'a', state: 'accepted', createdAt: 1, matchingMessageIds: [], archive: 'uncertain', error: null, archiveError: null, cleanupError: null } as unknown as SendView
  const show = (archive: SendView['archive']) => <Delivery value={{ ...value, archive }} refresh={() => {}} />
  const { rerender } = render(show('uncertain'))
  expect(screen.getByText('Archive not confirmed')).toBeTruthy()
  rerender(show('failed'))
  expect(screen.getByText('Not archived')).toBeTruthy()
})

it('an older pending read cannot revive a cancelled timer, and a new read clears a read error', async () => {
  vi.useFakeTimers()
  try {
    const pending = schedule('one')
    let finish!: (rows: Schedule[]) => void
    const schedules = vi.fn(async (): Promise<Schedule[]> => [])
      .mockRejectedValueOnce(new Error('private detail'))
      .mockResolvedValueOnce([pending])
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const cancelSchedule = vi.fn(async () => null)
    vi.stubGlobal('volplane', { schedules, cancelSchedule })
    render(<Schedules accountId="a" openThread={() => {}} openDraft={() => {}} />)
    await act(async () => {})
    expect(screen.getByRole('alert').textContent).not.toContain('private detail')
    expect(screen.queryByText('Nothing scheduled')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(screen.queryByRole('alert')).toBeNull()
    await act(async () => screen.getByRole('button', { name: 'Cancel' }).click())
    await act(async () => finish([pending]))
    expect(cancelSchedule).toHaveBeenCalledExactlyOnceWith({ accountId: 'a', id: 'one', generation: 1 })
    expect(screen.getByText('Nothing scheduled')).toBeTruthy()
  } finally {
    vi.useRealTimers()
  }
})

it('slow Outbox reads settle, and confirmation is retired when delivery is resolved', async () => {
  vi.useFakeTimers()
  try {
    const value = {
      id: 'send', accountId: 'a', subject: 'Notes', state: 'uncertain',
      createdAt: 1, matchingMessageIds: [], archive: 'none'
    } as unknown as SendView
    let finish!: (rows: SendView[]) => void
    const sends = vi.fn(async () => [{ ...value, state: 'accepted' } as SendView])
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const retrySend = vi.fn()
    vi.stubGlobal('volplane', { sends, retrySend })
    render(<Outbox accountId="a" />)
    await act(async () => { await vi.advanceTimersByTimeAsync(800) })
    expect(sends).toHaveBeenCalledOnce()
    await act(async () => finish([value]))
    fireEvent.click(screen.getByRole('button', { name: 'Send again…' }))
    expect(screen.getByRole('button', { name: 'Send again' })).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(700) })
    expect(screen.getByText('Sent')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Send again/ })).toBeNull()
    expect(retrySend).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

it('rechecks a dropped retry reply without issuing another retry', async () => {
  const value = {
    id: 'send', accountId: 'a', subject: 'Notes', state: 'uncertain',
    createdAt: 1, matchingMessageIds: [], archive: 'none'
  } as unknown as SendView
  const sends = vi.fn(async () => [structuredClone(value)])
  const retrySend = vi.fn(async () => {
    value.state = 'delayed'
    value.deadline = Date.now() + 10000
    throw new Error('lost reply')
  })
  vi.stubGlobal('volplane', { sends, retrySend })
  render(<Outbox accountId="a" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Send again…' }))
  fireEvent.click(screen.getByRole('button', { name: 'Send again' }))
  expect(await screen.findByRole('button', { name: 'Undo' })).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByRole('button', { name: /Send again/ })).toBeNull()
  expect(retrySend).toHaveBeenCalledExactlyOnceWith({ accountId: 'a', id: 'send', possibleDuplicate: true })
})

function openReminder() {
  const saved = vi.fn(), close = vi.fn()
  const { unmount } = render(
    <ReminderPicker accountId="a" threadId="t-one" saved={saved} close={close} />
  )
  return { saved, close, unmount }
}

it('requires a successful lookup before editing the existing reminder', async () => {
  const user = userEvent.setup()
  const previous = schedule('one')
  const schedules = vi.fn(async () => [previous])
    .mockRejectedValueOnce(new Error('private detail'))
    .mockRejectedValueOnce(new Error('private detail'))
  const saveSchedule = vi.fn(async () => previous)
  vi.stubGlobal('volplane', { schedules, saveSchedule })
  const { saved } = openReminder()
  for (let i = 0; i < 2; i++) {
    expect((await screen.findByRole('alert')).textContent).not.toContain('private detail')
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(saveSchedule).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Check again' }))
  }
  expect((await screen.findByRole('textbox', { name: 'When' }) as HTMLInputElement).value).toBeTruthy()
  await user.click(await screen.findByRole('button', { name: 'Someday' }))
  expect(saveSchedule).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    accountId: 'a', threadId: 't-one', id: 'one', generation: 1, snooze: true
  }))
  expect(saved).toHaveBeenCalledOnce()
})

it('rechecks a lost reminder reply without submitting the form again', async () => {
  const user = userEvent.setup()
  const stored: Schedule[] = []
  const schedules = vi.fn(async () => stored).mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockRejectedValueOnce(new Error('unavailable'))
  const saveSchedule = vi.fn(async (input: SaveSchedule) => {
    stored.push({ ...schedule('one'), ...input, id: input.creationId!, generation: 0 })
    throw new Error('reply lost')
  })
  vi.stubGlobal('volplane', { schedules, saveSchedule })
  const { saved, close } = openReminder()
  const field = await screen.findByRole('textbox', { name: 'When' }) as HTMLInputElement
  await user.type(field, 'tomorrow 9am{Enter}')
  await screen.findByRole('alert')
  fireEvent.submit(field.form!)
  expect(field.value).toBe('tomorrow 9am')
  expect(field.readOnly).toBe(true)
  await user.click(screen.getByRole('button', { name: 'Check again' }))
  expect(saved).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Check again' }))
  expect(stored).toHaveLength(1)
  expect(stored[0]!.id).toBeTruthy()
  expect(saveSchedule).toHaveBeenCalledOnce()
  expect(saved).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
})

it('another reminder at the same time cannot confirm a failed save', async () => {
  const user = userEvent.setup()
  const stored: Schedule[] = []
  const saveSchedule = vi.fn(async (input: SaveSchedule) => {
    stored.push({ ...schedule('one'), ...input, id: 'different', generation: 0 })
    throw new Error('Account offline.')
  })
  vi.stubGlobal('volplane', { schedules: async () => stored, saveSchedule })
  const { saved } = openReminder()
  const field = await screen.findByRole('textbox', { name: 'When' }) as HTMLInputElement
  await user.type(field, 'tomorrow 9am{Enter}')
  expect((await screen.findByRole('alert')).textContent).toContain('Account offline.')
  expect(field.readOnly).toBe(false)
  expect(field.value).toBe('tomorrow 9am')
  expect(saved).not.toHaveBeenCalled()
})

it('a save finishing after leaving its account cannot dismiss another picker', async () => {
  let finish!: () => void
  const saveSchedule = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
  vi.stubGlobal('volplane', { schedules: async () => [], saveSchedule })
  const { unmount, saved, close } = openReminder()
  fireEvent.click(await screen.findByRole('button', { name: 'Someday' }))
  unmount()
  await act(async () => finish())
  expect(saved).not.toHaveBeenCalled()
  expect(close).not.toHaveBeenCalled()
})

it('only clears a cancellation error once the same timer is confirmed cancelled', async () => {
  const row = schedule('one')
  let stored = row
  const cancelSchedule = vi.fn(async () => {
    throw new Error('Cancel failed.')
  })
  vi.stubGlobal('volplane', { schedules: async () => [stored], cancelSchedule })
  render(<Schedules accountId="a" openThread={() => {}} openDraft={() => {}} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
  expect((await screen.findByRole('alert')).textContent).toBe('Cancel failed.')
  cancelSchedule.mockImplementationOnce(async () => {
    stored = { ...row, generation: 2, state: 'cancelled' }
    throw new Error('Reply lost.')
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
  await screen.findByText('Nothing scheduled')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(cancelSchedule).toHaveBeenCalledTimes(2)
})

import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Delivery } from '../src/renderer/Delivery'
import { Schedules } from '../src/renderer/Schedules'
import type { Schedule } from '../src/shared/schedules'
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

import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Composer } from '../src/renderer/Composer'
import { DraftView, type DraftView as View } from '../src/shared/drafts'
import type { UiCommand } from '../src/shared/commands'
import type { Bridge, Status } from '../src/shared/contracts'

afterEach(cleanup)

const draft = (mode: View['mode'], fields: Partial<View['fields']> = {}) =>
  DraftView.parse({
    id: `layout-${mode}`,
    accountId: 'account',
    mode,
    threadId: mode === 'new' || mode === 'forward' ? null : 'thread',
    inReplyTo: '',
    references: '',
    messageId: `<layout-${mode}@invalid>`,
    version: 0,
    revision: 0,
    fields: {
      from: 'owner@example.invalid',
      to: mode === 'new' ? '' : 'ada@example.invalid',
      cc: '',
      bcc: '',
      subject: mode === 'new' ? '' : 'Re: Notes',
      html: mode === 'new' ? '<p></p>' : '<p></p><blockquote><p>Notes</p></blockquote>',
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
const status = {
  connection: 'connected',
  configured: true,
  account: { id: 'account', email: 'owner@example.invalid', name: 'Owner' },
  sync: 'idle',
  notice: null,
  lastSync: 1,
  hasMore: false,
  cachedCount: 0,
  canModify: true
} as Status
const bridge = () => {
  window.volplane = {
    schedules: async () => [],
    sends: async () => [],
    contacts: async () => [],
    onDraft: () => () => {},
    onCloseDraft: () => () => {},
    onComposerCloseCancelled: () => () => {},
    saveDraft: vi.fn(async (input: { fields: View['fields'] }) => ({
      ...draft('new'),
      fields: input.fields
    }))
  } as unknown as Bridge
}
const frames = () => act(async () => new Promise((resolve) => setTimeout(resolve, 30)))

it('Tab goes from To to the next field, never through the row tools', async () => {
  bridge()
  let commands: UiCommand[] = []
  render(
    <Composer
      initial={draft('new')}
      status={status}
      popup={false}
      onClose={() => {}}
      onCommands={(value) => (commands = value)}
    />
  )
  await frames()
  const user = userEvent.setup()
  const to = screen.getByLabelText('To')
  to.focus()
  await user.tab()
  expect(document.activeElement).toBe(screen.getByLabelText('Subject'))
  await user.tab()
  expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Message body' }))
  // Cc from the command registry shows the field and moves into it; Tab then runs To, Cc, Subject.
  await act(async () => commands.find((command) => command.id === 'cc')!.execute())
  await frames()
  expect(document.activeElement).toBe(screen.getByLabelText('Cc'))
  to.focus()
  await user.tab()
  expect(document.activeElement).toBe(screen.getByLabelText('Cc'))
  await user.tab()
  expect(document.activeElement).toBe(screen.getByLabelText('Subject'))
  for (const name of ['Open in new window', 'Close draft'])
    expect(screen.getByRole('button', { name }).tabIndex).toBe(-1)
})

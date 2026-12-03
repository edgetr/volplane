import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Composer, lastRecipientStart, recipientText } from '../src/renderer/Composer'
import { DraftView, parseDraftAddresses, type DraftView as View } from '../src/shared/drafts'
import type { Bridge, Status } from '../src/shared/contracts'

afterEach(cleanup)

const draft = (fields: Partial<View['fields']> = {}) =>
  DraftView.parse({
    id: 'recipients',
    accountId: 'account',
    mode: 'new',
    threadId: null,
    inReplyTo: '',
    references: '',
    messageId: '<recipients@invalid>',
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

function mount(
  options: {
    save?: (input: { fields: View['fields'] }) => Promise<View>
    connected?: boolean
    account?: Partial<NonNullable<Status['account']>>
    from?: string
  } = {}
) {
  const contacts = vi.fn(async ({ query }: { query: string }) =>
    ['"Ada Lovelace" <ada@example.invalid>', 'adam@example.invalid'].filter((value) =>
      value.toLowerCase().includes(query.toLowerCase())
    )
  )
  const save = vi.fn(
    options.save ??
      (async (input: { fields: View['fields'] }) => ({
        ...draft(),
        revision: 1,
        version: 1,
        fields: input.fields
      }))
  )
  const release = vi.fn(async () => null)
  // Like main, a send refuses a recipient list that does not parse.
  const queueSend = vi.fn(async () => {
    for (const id of ['to', 'cc', 'bcc'] as const)
      parseDraftAddresses(save.mock.calls.at(-1)?.[0].fields[id] ?? '')
    return null
  })
  const closed = vi.fn()
  window.volplane = {
    schedules: async () => [],
    sends: async () => [],
    onDraft: () => () => {},
    onCloseDraft: () => () => {},
    onComposerCloseCancelled: () => () => {},
    contacts,
    saveDraft: save,
    releaseComposer: release,
    queueSend,
    // The stored copy is the last save.
    draft: async () => save.mock.results.at(-1)!.value
  } as unknown as Bridge
  render(
    <Composer
      initial={draft(options.from ? { from: options.from } : {})}
      status={{
        ...(options.connected ? { ...status, connection: 'connected', canModify: true } : status),
        account: { ...status.account!, ...options.account }
      }}
      popup={false}
      onClose={closed}
    />
  )
  const to = () => screen.getByLabelText('To') as HTMLTextAreaElement
  const type = async (value: string) => {
    await act(async () => {
      fireEvent.change(to(), { target: { value } })
      await Promise.resolve()
    })
  }
  return { contacts, save, release, queueSend, closed, to, type }
}

it('finds where the address being typed starts, past quoted commas', () => {
  expect(lastRecipientStart('ada@example.invalid, gr')).toBe(20)
  expect(lastRecipientStart('"Hopper, Grace" <g@example.invalid>')).toBe(0)
  expect(lastRecipientStart('"Hopper, Grace" <g@example.invalid>; x')).toBe(36)
  expect(recipientText('ada@example.invalid\r\nbob@example.invalid\t')).toBe(
    'ada@example.invalid, bob@example.invalid '
  )
})

it('picks a suggestion with the arrow keys and Enter, and Escape closes the list before the composer', async () => {
  const state = mount()
  state.to().focus()
  await state.type('ad')
  expect(state.contacts).toHaveBeenLastCalledWith({ accountId: 'account', query: 'ad' })
  expect(screen.getByRole('listbox', { name: 'Contacts' })).toBeTruthy()
  // Enter with nothing highlighted keeps what was typed and never adds a line break.
  expect(fireEvent.keyDown(state.to(), { key: 'Enter' })).toBe(false)
  expect(state.to().value).toBe('ad')
  await state.type('a')
  await state.type('ad')
  fireEvent.keyDown(state.to(), { key: 'ArrowDown' })
  fireEvent.keyDown(state.to(), { key: 'ArrowDown' })
  fireEvent.keyDown(state.to(), { key: 'ArrowUp' })
  expect(screen.getAllByRole('option')[0]!.getAttribute('aria-selected')).toBe('true')
  expect(fireEvent.keyDown(state.to(), { key: 'Enter' })).toBe(false)
  expect(state.to().value).toBe('"Ada Lovelace" <ada@example.invalid>, ')
  expect(screen.queryByRole('listbox')).toBeNull()
  // Tab accepts the highlighted suggestion for the next address too.
  await state.type('"Ada Lovelace" <ada@example.invalid>, adam')
  fireEvent.keyDown(state.to(), { key: 'ArrowDown' })
  expect(fireEvent.keyDown(state.to(), { key: 'Tab' })).toBe(false)
  expect(state.to().value).toBe('"Ada Lovelace" <ada@example.invalid>, adam@example.invalid, ')
  await state.type('"Ada Lovelace" <ada@example.invalid>, adam@example.invalid, a')
  expect(screen.getByRole('listbox')).toBeTruthy()
  await act(async () => {
    fireEvent.keyDown(state.to(), { key: 'Escape' })
    await Promise.resolve()
  })
  expect(screen.queryByRole('listbox')).toBeNull()
  expect(state.release).not.toHaveBeenCalled()
  expect(state.closed).not.toHaveBeenCalled()
  await act(async () => {
    fireEvent.keyDown(state.to(), { key: 'Escape' })
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  expect(state.release).toHaveBeenCalled()
  expect(state.closed).toHaveBeenCalled()
})

it('sends with ⌘↵ straight after a suggestion, its trailing separator dropped', async () => {
  const state = mount({ connected: true })
  state.to().focus()
  await state.type('ad')
  fireEvent.keyDown(state.to(), { key: 'ArrowDown' })
  fireEvent.keyDown(state.to(), { key: 'Enter' })
  expect(state.to().value).toBe('"Ada Lovelace" <ada@example.invalid>, ')
  await act(async () => {
    fireEvent.keyDown(state.to(), { key: 'Enter', metaKey: true })
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  expect(state.save).toHaveBeenCalled()
  expect(state.save.mock.calls.at(-1)![0].fields.to).toBe('"Ada Lovelace" <ada@example.invalid>')
  expect(state.queueSend).toHaveBeenCalledOnce()
  await expect(state.queueSend.mock.results[0]!.value).resolves.toBeNull()
})

it('saves recipients without empty entries or stray separators', async () => {
  const state = mount()
  state.to().focus()
  await state.type('ada@example.invalid, , bob@example.invalid;')
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350))
  })
  expect(state.save.mock.calls.at(-1)![0].fields.to).toBe(
    'ada@example.invalid, bob@example.invalid'
  )
})

it('the From control names the account by its label with the address in its tooltip, joined with nothing', () => {
  mount({ account: { label: 'School' } })
  const from = document.querySelector('.compose-from-inline') as HTMLElement
  expect(from.textContent).toBe('From School')
  expect(from.title).toBe('owner@example.invalid')
  cleanup()
  // An account with no label shows its address; another sending address shows as itself.
  mount()
  expect((document.querySelector('.compose-from-inline') as HTMLElement).textContent).toBe('From owner@example.invalid')
  cleanup()
  mount({ account: { label: 'School' }, from: 'alias@example.invalid' })
  expect((document.querySelector('.compose-from-inline') as HTMLElement).textContent).toBe('From alias@example.invalid')
})

it('the save status is one plain sentence at a time: offline says where the draft is', async () => {
  mount()
  expect((await screen.findByText(/^Offline\. Saved on this (Mac|PC)\.$/)).textContent).not.toContain('·')
})

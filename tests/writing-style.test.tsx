import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StyleStudio, WritingStyleSettings } from '../src/renderer/WritingStyle'
import type { AiStatus, StyleRun } from '../src/shared/ai'
import type { Bridge } from '../src/shared/contracts'
import { readyAi } from './ai-bridge-stub'

afterEach(() => cleanup())
const account = { id: 'work', email: 'owner@work.invalid', name: 'Owner', label: 'Work' }
const accounts = {
  selectedAccountId: 'work',
  connecting: false,
  configured: true,
  accounts: [
    { account, connection: 'connected', sync: 'idle', notice: null, unread: 0, configured: true, canModify: true },
    { account: { id: 'home', email: 'owner@home.invalid', name: 'Owner', label: 'Home' }, connection: 'connected', sync: 'idle', notice: null, unread: 0, configured: true, canModify: true }
  ]
}
const status = (extra: Partial<AiStatus> = {}): AiStatus => ({
  ...readyAi,
  accountId: 'work',
  accountProviders: [
    { accountId: 'work', provider: 'openrouter', connected: true },
    { accountId: 'home', provider: 'openrouter', connected: true }
  ],
  ...extra
})
const run = (extra: Partial<StyleRun>): StyleRun => ({
  id: crypto.randomUUID(),
  accountId: 'work',
  state: 'completed',
  startedAt: 1,
  completedAt: 2,
  log: [{ kind: 'search', label: 'Your sent mail on this Mac', count: 30, at: 1 }],
  view: null,
  text: '## Overall vibe\n- **Direct** Short.',
  draft: {
    about: { describe: 'Founder', signOff: 'Thanks, Ege', schedulingLink: '' },
    prompt: 'Write briefly.',
    audiences: [{ id: crypto.randomUUID(), name: 'Clients', who: 'People hiring him', rules: 'Lead with the ask.' }],
    advanced: null,
    summary: '## Overall vibe\n- **Direct** Short.'
  },
  samples: 20,
  people: 9,
  provider: 'openrouter',
  model: 'model',
  cost: null,
  error: null,
  ...extra
})

it('lists every account; one whose keys are ready opens the studio, one without keys cannot', async () => {
  window.volplane = { accounts: vi.fn(async () => accounts), onAccounts: () => () => {}, aiStyle: vi.fn(async () => null) } as unknown as Bridge
  const onOpen = vi.fn()
  const view = render(<WritingStyleSettings ai={{ status: status(), setStatus: vi.fn(), setup: vi.fn() }} accountId="work" onOpen={onOpen} />)
  let buttons = await screen.findAllByRole('button', { name: 'Create my writing style' })
  expect(buttons).toHaveLength(2)
  // An entered key is all either account needs.
  expect(buttons.every((button) => !(button as HTMLButtonElement).disabled)).toBe(true)
  fireEvent.click(buttons[0]!)
  expect(onOpen).toHaveBeenCalledWith('work')
  const keyless = status({ accountProviders: [{ accountId: 'work', provider: 'openrouter', connected: true }, { accountId: 'home', provider: null, connected: false }] })
  view.rerender(<WritingStyleSettings ai={{ status: keyless, setStatus: vi.fn(), setup: vi.fn() }} accountId="work" onOpen={onOpen} />)
  buttons = await screen.findAllByRole('button', { name: 'Create my writing style' })
  expect((buttons[1] as HTMLButtonElement).disabled).toBe(true)
  expect(screen.getByText('Add an API key in Settings → AI to use a writing style.')).toBeTruthy()
})

it('learns, reviews and saves only on Save, with the run it came from', async () => {
  const completed = run({})
  const aiSaveStyle = vi.fn(async () => ({ ...completed.draft!, learnedAt: 2, samples: 20, updatedAt: 3 }))
  const aiLearnStyle = vi.fn(async () => status({ style: run({ state: 'reading', draft: null, text: '' }) }))
  window.volplane = {
    aiStyle: vi.fn(async () => null),
    aiLearnStyle,
    aiSaveStyle,
    aiCancelStyle: vi.fn(async () => status()),
    aiCancelPreview: vi.fn(async () => status()),
    aiStyleConversations: vi.fn(async () => [])
  } as unknown as Bridge
  const setStatus = vi.fn()
  const view = (value: AiStatus) => <StyleStudio ai={{ status: value, setStatus, setup: vi.fn() }} accountId="work" account={account} onClose={vi.fn()} />
  const { rerender } = render(view(status()))
  fireEvent.click(await screen.findByRole('button', { name: 'Find my writing style' }))
  await waitFor(() => expect(aiLearnStyle).toHaveBeenCalledWith({ accountId: 'work' }))
  rerender(view(status({ style: completed })))
  expect(await screen.findByText('Your writing style')).toBeTruthy()
  expect(aiSaveStyle).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Review my style' }))
  const prompt = screen.getByRole('textbox', { name: 'Default style' }) as HTMLTextAreaElement
  expect(prompt.value).toBe('Write briefly.')
  fireEvent.change(prompt, { target: { value: 'Write briefly and warmly.' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(aiSaveStyle).toHaveBeenCalledOnce())
  expect(aiSaveStyle).toHaveBeenCalledWith(
    expect.objectContaining({ accountId: 'work', run: completed.id, style: expect.objectContaining({ prompt: 'Write briefly and warmly.', advanced: null }) })
  )
  expect(await screen.findByText('Saved. New drafts follow this style.')).toBeTruthy()
})

it('the advanced guide starts from the parts as variables and turning it off goes back to them', async () => {
  window.volplane = {
    aiStyle: vi.fn(async () => ({ ...run({}).draft!, learnedAt: null, samples: 0, updatedAt: 1 })),
    aiCancelPreview: vi.fn(async () => status()),
    aiStyleConversations: vi.fn(async () => [])
  } as unknown as Bridge
  render(<StyleStudio ai={{ status: status(), setStatus: vi.fn(), setup: vi.fn() }} accountId="work" account={account} onClose={vi.fn()} />)
  const toggle = (await screen.findByRole('switch')) as HTMLInputElement
  fireEvent.click(toggle)
  const guide = screen.getByRole('textbox', { name: 'Writing guide' }) as HTMLTextAreaElement
  expect(guide.value).toContain('{style}')
  fireEvent.click(toggle)
  expect(screen.getByRole('textbox', { name: 'Default style' })).toBeTruthy()
})

it('keeps unsaved edits for the next opening, asks before learning again replaces them, and a save marks only what it sent', async () => {
  const savedStyle = { ...run({}).draft!, learnedAt: null, samples: 0, updatedAt: 1 }
  let finish!: (value: unknown) => void
  const aiSaveStyle = vi.fn(() => new Promise((resolve) => (finish = resolve)))
  const aiLearnStyle = vi.fn(async () => status())
  window.volplane = {
    aiStyle: vi.fn(async () => savedStyle),
    aiSaveStyle,
    aiLearnStyle,
    aiCancelStyle: vi.fn(async () => status()),
    aiCancelPreview: vi.fn(async () => status()),
    aiStyleConversations: vi.fn(async () => [])
  } as unknown as Bridge
  const studio = () => <StyleStudio ai={{ status: status(), setStatus: vi.fn(), setup: vi.fn() }} accountId="work" account={account} onClose={vi.fn()} />
  const first = render(studio())
  fireEvent.change(await screen.findByRole('textbox', { name: 'Default style' }), { target: { value: 'Edited once.' } })
  first.unmount()
  render(studio())
  const prompt = (await screen.findByRole('textbox', { name: 'Default style' })) as HTMLTextAreaElement
  await waitFor(() => expect(prompt.value).toBe('Edited once.'))
  expect(screen.getByText('Unsaved changes from before.')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Learn again' }))
  expect(aiLearnStyle).not.toHaveBeenCalled()
  expect(screen.getByText('Learning again replaces your unsaved changes.')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.change(prompt, { target: { value: 'Edited twice.' } })
  finish({ ...savedStyle, prompt: 'Edited once.' })
  await screen.findByText('Saved. New drafts follow this style.')
  expect(aiSaveStyle).toHaveBeenCalledWith(expect.objectContaining({ style: expect.objectContaining({ prompt: 'Edited once.' }) }))
  // What was typed meanwhile is still unsaved.
  expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
})

it('a guide written under Advanced alone can be saved', async () => {
  const aiSaveStyle = vi.fn(async () => ({ about: { describe: '', signOff: '', schedulingLink: '' }, prompt: '', audiences: [], advanced: 'Be brief.', summary: '', learnedAt: null, samples: 0, updatedAt: 1 }))
  window.volplane = {
    aiStyle: vi.fn(async () => null),
    aiSaveStyle,
    aiCancelStyle: vi.fn(async () => status()),
    aiCancelPreview: vi.fn(async () => status()),
    aiStyleConversations: vi.fn(async () => [])
  } as unknown as Bridge
  render(<StyleStudio ai={{ status: status({ accountId: 'home' }), setStatus: vi.fn(), setup: vi.fn() }} accountId="home" account={account} onClose={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Write it myself' }))
  fireEvent.click(screen.getByRole('switch'))
  fireEvent.change(screen.getByRole('textbox', { name: 'Writing guide' }), { target: { value: 'Be brief.' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(aiSaveStyle).toHaveBeenCalledWith(expect.objectContaining({ style: expect.objectContaining({ prompt: '', advanced: 'Be brief.' }) })))
})

it('an analysis that finished after the last edits is offered for review when the studio opens again', async () => {
  window.volplane = {
    aiStyle: vi.fn(async () => null),
    aiCancelStyle: vi.fn(async () => status()),
    aiCancelPreview: vi.fn(async () => status()),
    aiStyleConversations: vi.fn(async () => [])
  } as unknown as Bridge
  const studio = (value: AiStatus) => <StyleStudio ai={{ status: value, setStatus: vi.fn(), setup: vi.fn() }} accountId="later" account={account} onClose={vi.fn()} />
  const first = render(studio(status({ accountId: 'later' })))
  fireEvent.click(await screen.findByRole('button', { name: 'Write it myself' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Default style' }), { target: { value: 'Mine.' } })
  first.unmount()
  render(studio(status({ accountId: 'later', style: run({ accountId: 'later', completedAt: Date.now() + 1000 }) })))
  expect(await screen.findByRole('button', { name: 'Review my style' })).toBeTruthy()
})

it('a preview that stopped partway says so', async () => {
  window.volplane = {
    aiStyle: vi.fn(async () => ({ ...run({}).draft!, learnedAt: null, samples: 0, updatedAt: 1 })),
    aiCancelStyle: vi.fn(async () => status()),
    aiCancelPreview: vi.fn(async () => status()),
    aiStyleConversations: vi.fn(async () => [{ id: 't1', subject: 'Plan', from: 'Ali <ali@one.invalid>', date: 1 }]),
    thread: vi.fn(async () => ({ id: 't1', messages: [] })),
    aiPreviewStyle: vi.fn(async () => status({ stylePreview: { id: '7f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b', accountId: 'work', threadId: 't1', provider: 'openrouter', model: 'model', state: 'streaming', text: '', error: null, cost: null } }))
  } as unknown as Bridge
  const setStatus = vi.fn()
  const view = (value: AiStatus) => <StyleStudio ai={{ status: value, setStatus, setup: vi.fn() }} accountId="work" account={account} onClose={vi.fn()} />
  const { rerender } = render(view(status()))
  const button = (await screen.findByRole('button', { name: 'Preview my writing style' })) as HTMLButtonElement
  await waitFor(() => expect(button.disabled).toBe(false))
  fireEvent.click(button)
  await waitFor(() => expect(setStatus).toHaveBeenCalled())
  rerender(view(status({ stylePreview: { id: '7f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b', accountId: 'work', threadId: 't1', provider: 'openrouter', model: 'model', state: 'cancelled', text: 'Hi Ali, the plan', error: null, cost: null } })))
  expect(await screen.findByText('Stopped before it finished.')).toBeTruthy()
})

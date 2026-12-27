import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  SuggestedReplies,
  ThreadSummary,
  generate,
  type Ai
} from '../src/renderer/Ai'
import { AiProviderSettings } from '../src/renderer/AiProvider'
import { Composer } from '../src/renderer/Composer'
import { disconnectedAi } from './ai-bridge-stub'
import type { AiRequest, AiSource, AiStatus } from '../src/shared/ai'
import type { Bridge, Result, Status } from '../src/shared/contracts'
import { DraftView } from '../src/shared/drafts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
)
// jsdom has no layout; ProseMirror only needs empty geometry while scrolling the selection.
const source: AiSource = {
  accountId: 'account',
  threadId: 'thread',
  revision: 'a'.repeat(64),
  messageIds: ['m1', 'm2'],
  messages: [],
  subject: 'Isolated subject',
  context: null
}
const ready: AiStatus = {
  ...disconnectedAi,
  connection: 'connected',
  provider: 'openai',
  providers: disconnectedAi.providers.map((value) =>
    value.provider === 'openai' ? { ...value, configured: true, lastFour: 'ated', verifiedAt: 1 } : value
  ),
  selectedModel: 'model-one',
  modelState: 'ready',
  models: [{ slug: 'model-one', name: 'Model One' }]
}
const request = (overrides: Partial<AiRequest>): AiRequest => ({
  id: '0b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10',
  provider: 'openai',
  model: 'model-one',
  reasoning: 'default',
  source,
  task: 'summary',
  action: null,
  draft: null,
  replies: null,
  citations: null,
  state: 'streaming',
  text: '',
  responseId: null,
  cost: null,
  error: null,
  startedAt: 10,
  completedAt: null,
  ...overrides
})
const harness = (status: AiStatus | null) => {
  const ai: Ai = { status, setStatus: vi.fn(), setup: vi.fn() }
  return ai
}

// A key entered is all AI needs: the request goes out at once, with nothing to allow first.
it('a ready key sends at once; without a key, setup opens instead', async () => {
  const send = vi.fn(async () => ({ ...ready, request: request({}) }))
  window.volplane = { aiGenerate: send } as unknown as Bridge
  const ai = harness({ ...ready })
  expect(await generate(ai, { source, task: 'summary', prompt: '' })).not.toBeNull()
  expect(send).toHaveBeenCalledWith({ source, task: 'summary', prompt: '' })
  expect(ai.setup).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).toBeNull()
  const none = harness({ ...disconnectedAi })
  expect(await generate(none, { source, task: 'summary', prompt: '' })).toBeNull()
  expect(none.setup).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledOnce()
})

// Settings → AI has no mail-sharing switch to turn AI on.
it('Settings → AI shows no switch to allow mail sharing', () => {
  window.volplane = {} as unknown as Bridge
  render(<AiProviderSettings status={ready} onChange={vi.fn()} />)
  expect(screen.queryByRole('switch', { name: /OpenAI/ })).toBeNull()
  expect(screen.queryByText(/Attachments are never sent/)).toBeNull()
})

it('a cached outdated summary is never regenerated without an explicit request', async () => {
  const send = vi.fn()
  window.volplane = {
    aiGenerate: send,
    aiSummary: vi.fn(async () => ({
      text: '- Meeting moved [m:m1]',
      model: 'model-one',
      completedAt: 5,
      stale: true,
      citations: { cited: ['m1'], invalid: [] }
    }))
  } as unknown as Bridge
  const summarize = vi.fn()
  render(
    <ThreadSummary
      ai={harness(ready)}
      accountId="account"
      threadId="thread"
      messageKey="m1"
      onSummarize={summarize}
      onCite={() => {}}
    />
  )
  expect(await screen.findByText('Outdated')).toBeTruthy()
  expect(send).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  expect(summarize).toHaveBeenCalledOnce()
})

it('a summary card cancels its own request and hides without regenerating', async () => {
  const cancel = vi.fn(async () => ready)
  window.volplane = { aiSummary: vi.fn(async () => null), aiCancel: cancel } as unknown as Bridge
  const summarize = vi.fn()
  const view = (status: AiStatus) => (
    <ThreadSummary
      ai={harness(status)}
      accountId="account"
      threadId="thread"
      messageKey="m1"
      onSummarize={summarize}
      onCite={() => {}}
    />
  )
  const { rerender } = render(view(ready))
  await screen.findByRole('button', { name: /Summarize/ })
  rerender(view({ ...ready, request: request({}) }))
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(cancel).toHaveBeenCalledWith({ id: request({}).id })
  rerender(view({ ...ready, request: request({ state: 'completed', text: '- Moved to Friday [m:m1]' }) }))
  await userEvent.click(screen.getByRole('button', { name: 'Hide' }))
  await userEvent.click(screen.getByRole('button', { name: 'Show summary' }))
  expect(summarize).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'Regenerate' }))
  expect(summarize).toHaveBeenCalledOnce()
})

const SUMMARY_ID = '9b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10'
const ANSWER_ID = '8b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10'
const asked: AiSource = {
  ...source,
  messages: [{ id: 'm1', threadId: 'thread', from: 'Ali <ali@example.invalid>', subject: 'Plan', date: 1, reason: 'conversation' }],
  messageIds: ['m1'],
  context: { people: [], period: null }
}
const stored = (chat: NonNullable<Result<'aiSummary'>>['chat'] = null): Result<'aiSummary'> => ({
  id: SUMMARY_ID,
  text: '- Moved to Friday [m:m1]',
  model: 'model-one',
  completedAt: 5,
  stale: false,
  citations: { cited: ['m1'], invalid: [] },
  chat
})

it('the summary card ends with a chat about its conversation that starts with the summary', async () => {
  const user = userEvent.setup()
  const generate = vi
    .fn()
    .mockResolvedValueOnce({ ...ready, request: request({ id: ANSWER_ID, task: 'ask', source: asked }) })
    .mockResolvedValueOnce({ ...ready, request: request({ id: '6b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10', task: 'ask', source: asked }) })
  const leave = vi.fn(),
    cite = vi.fn()
  window.volplane = {
    aiSummary: vi.fn(async () => stored()),
    aiGenerate: generate,
    aiCancel: vi.fn(async () => ready)
  } as unknown as Bridge
  const view = (status: AiStatus) => (
    <ThreadSummary
      ai={harness(status)}
      accountId="account"
      threadId="thread"
      messageKey="m1"
      view="inbox"
      onSummarize={() => {}}
      onCite={cite}
      onLeave={leave}
    />
  )
  const { rerender } = render(view(ready))
  const field = await screen.findByRole('textbox', { name: 'Ask about this conversation' })
  await user.type(field, 'Who moved it?{Enter}')
  // The summary is the chat's first turn; the question is about this conversation.
  await waitFor(() =>
    expect(generate).toHaveBeenCalledWith({
      task: 'ask',
      prompt: 'Who moved it?',
      ask: { accountId: 'account', senderAccountId: null, threadId: 'thread', search: null, chat: expect.any(String), history: [SUMMARY_ID], view: 'inbox' }
    })
  )
  const chat = generate.mock.calls[0]![0].ask.chat as string
  rerender(view({ ...ready, request: request({ id: ANSWER_ID, task: 'ask', source: asked, text: 'Ali did' }) }))
  const card = screen.getByRole('region', { name: 'Summary' })
  // A follow-up asked while the answer is written waits, then follows it.
  await user.type(field, 'And when?{Enter}')
  expect(within(card).getByText('And when?')).toBeTruthy()
  expect(generate).toHaveBeenCalledTimes(1)
  rerender(
    view({ ...ready, request: request({ id: ANSWER_ID, task: 'ask', source: asked, state: 'completed', text: 'Ali did [m:m1]' }) })
  )
  await waitFor(() => expect(generate).toHaveBeenCalledTimes(2))
  expect(generate.mock.calls[1]![0].ask).toMatchObject({ chat, history: [SUMMARY_ID, ANSWER_ID] })
  // Its sources in this conversation open the message in the reader.
  await user.click(within(within(card).getByRole('list', { name: 'Sources' })).getByRole('button'))
  expect(cite).toHaveBeenCalledWith('m1')
  // Escape gives focus back to the reader without closing anything else.
  field.focus()
  await user.keyboard('{Escape}')
  expect(leave).toHaveBeenCalledOnce()
  expect(document.activeElement).not.toBe(field)
})

it('after a restart the card shows the stored chat under its summary and continues it', async () => {
  const user = userEvent.setup()
  const CHAT_ID = '7b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10'
  const generate = vi.fn(async () => ({ ...ready, request: request({ id: '6b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10', task: 'ask', source: asked }) }))
  window.volplane = {
    aiSummary: vi.fn(async () =>
      stored({
        id: CHAT_ID,
        kind: 'summary',
        threadId: 'thread',
        title: 'Plan',
        createdAt: 5,
        updatedAt: 6,
        turns: [
          { question: '', summary: true, request: request({ id: SUMMARY_ID, state: 'completed', text: '- Moved to Friday [m:m1]', completedAt: 5 }) },
          { question: 'Who moved it?', summary: false, request: request({ id: ANSWER_ID, task: 'ask', source: asked, state: 'completed', text: 'Ali did [m:m1]', completedAt: 6 }) }
        ]
      })
    ),
    aiGenerate: generate,
    aiCancel: vi.fn(async () => ready)
  } as unknown as Bridge
  render(
    <ThreadSummary ai={harness(ready)} accountId="account" threadId="thread" messageKey="m1" onSummarize={() => {}} onCite={() => {}} />
  )
  const card = await screen.findByRole('region', { name: 'Summary' })
  expect(await within(card).findByText('Who moved it?')).toBeTruthy()
  // The summary shows once, as the card's own text.
  expect(within(card).getAllByText(/Moved to Friday/)).toHaveLength(1)
  const field = within(card).getByRole('textbox', { name: 'Ask about this conversation' })
  await user.type(field, 'And then?{Enter}')
  await waitFor(() => expect(generate).toHaveBeenCalledOnce())
  expect((generate.mock.calls[0] as unknown as [{ ask: { chat: string; history: string[] } }])[0].ask).toMatchObject({
    chat: CHAT_ID,
    history: [SUMMARY_ID, ANSWER_ID]
  })
})

it('suggested replies insert only completed chips', async () => {
  window.volplane = { aiUsage: vi.fn(async () => null) } as unknown as Bridge
  const use = vi.fn(),
    suggest = vi.fn()
  const view = (value: Partial<AiRequest>) => (
    <SuggestedReplies
      ai={harness({ ...ready, request: request({ task: 'replies', ...value }) })}
      accountId="account"
      threadId="thread"
      onUse={use}
      onSuggest={suggest}
    />
  )
  const { container, rerender } = render(view({}))
  const placeholders = container.querySelectorAll('.reply-chip.skeleton')
  expect(placeholders.length).toBeGreaterThan(0)
  for (const placeholder of placeholders) await userEvent.click(placeholder)
  expect(use).not.toHaveBeenCalled()
  expect(suggest).not.toHaveBeenCalled()
  rerender(view({ state: 'completed', replies: [{ label: 'Confirm', body: 'Works for me.' }] }))
  await userEvent.click(screen.getByRole('button', { name: /Confirm/ }))
  expect(use).toHaveBeenCalledWith('Works for me.')
})

it('provider settings verify a pasted key, clear it on success and keep it on rejection', async () => {
  const setKey = vi.fn(async ({ provider, key }: { provider: string; key: string }) => {
    if (key.endsWith('bad')) throw new Error('OpenRouter rejected the API key. Check it in Settings.')
    return {
      ...ready,
      provider,
      providers: ready.providers.map((value) =>
        value.provider === provider ? { ...value, configured: true, lastFour: key.slice(-4), verifiedAt: 2 } : value
      )
    } as AiStatus
  })
  window.volplane = { aiSetKey: setKey, aiProvider: vi.fn(async () => ready) } as unknown as Bridge
  const onChange = vi.fn()
  render(<AiProviderSettings status={disconnectedAi} onChange={onChange} />)
  await userEvent.click(screen.getByRole('button', { name: 'OpenRouter' }))
  const field = screen.getByLabelText('OpenRouter API key') as HTMLInputElement
  expect(field.type).toBe('password')
  await userEvent.type(field, 'sk-or-isolated-key-that-is-bad')
  await userEvent.click(screen.getByRole('button', { name: 'Verify and save key' }))
  expect((await screen.findByRole('alert')).textContent).toContain('rejected the API key')
  expect(setKey).toHaveBeenCalledOnce()
  expect(field.value).toBe('sk-or-isolated-key-that-is-bad')
  expect(onChange).not.toHaveBeenCalled()
  await userEvent.clear(field)
  await userEvent.type(field, 'sk-or-isolated-key-that-is-fine')
  await userEvent.keyboard('{Enter}')
  await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ provider: 'openrouter' })))
  expect(setKey).toHaveBeenCalledTimes(2)
  expect(setKey).toHaveBeenLastCalledWith({ provider: 'openrouter', key: 'sk-or-isolated-key-that-is-fine' })
  expect(field.value).toBe('')
})

it('provider settings sign in with ChatGPT, then show the account and Manage usage by the model', async () => {
  let finish!: (value: AiStatus) => void
  const signedIn: AiStatus = {
    ...ready,
    provider: 'chatgpt',
    providers: ready.providers.map((value) =>
      value.provider === 'chatgpt' ? { ...value, configured: true, lastFour: '', verifiedAt: 2, account: 'person@example.com' } : value
    ),
    models: [{ slug: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' }],
    selectedModel: 'gpt-6.2-sol',
    notice: "You're using your ChatGPT plan."
  }
  const aiChatGpt = vi.fn(() => new Promise<AiStatus>((resolve) => (finish = resolve)))
  const aiChatGptCancel = vi.fn(async () => disconnectedAi)
  const aiUsage = vi.fn(async () => null)
  window.volplane = { aiChatGpt, aiChatGptCancel, aiUsage } as unknown as Bridge
  const onChange = vi.fn()
  const { rerender } = render(<AiProviderSettings status={disconnectedAi} onChange={onChange} />)
  await userEvent.click(screen.getByRole('button', { name: 'ChatGPT' }))
  expect(screen.queryByLabelText(/API key/)).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Continue with ChatGPT' }))
  expect(aiChatGpt).toHaveBeenCalledWith({})
  expect(screen.getByText('Finish signing in in your browser.')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Cancel sign-in' }))
  expect(aiChatGptCancel).toHaveBeenCalled()
  await act(async () => finish(signedIn))
  expect(onChange).toHaveBeenCalledWith(signedIn)
  rerender(<AiProviderSettings status={signedIn} onChange={onChange} />)
  expect(screen.getByText('Signed in as person@example.com')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Continue with ChatGPT' })).toBeNull()
  // One usage button, by the model.
  expect(screen.getAllByRole('button', { name: 'Manage usage' })).toHaveLength(1)
  await userEvent.click(screen.getByRole('button', { name: 'Manage usage' }))
  expect(aiUsage).toHaveBeenCalled()
})

function draft(text: string) {
  return DraftView.parse({
    id: 'ai_draft',
    accountId: 'account',
    mode: 'reply',
    threadId: 'thread',
    inReplyTo: '',
    references: '',
    messageId: '<ai@invalid>',
    version: 0,
    revision: 0,
    fields: {
      from: 'owner@example.invalid',
      to: 'peer@example.invalid',
      cc: '',
      bcc: '',
      subject: 'Re: plans',
      html: `<p>${text}</p>`,
      text,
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
}
const mailStatus = {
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
const composerBridge = (extra: object) =>
  ({
    schedules: async () => [],
    sends: async () => [],
    onDraft: () => () => {},
    onCloseDraft: () => () => {},
    onComposerCloseCancelled: () => () => {},
    contacts: async () => [],
    saveDraft: vi.fn(async (input: { fields: DraftView['fields'] }) => ({
      ...draft(''),
      fields: input.fields
    })),
    ...extra
  }) as unknown as Bridge

it('composer AI previews a rewrite, applies it in one undoable step and never auto-applies', async () => {
  const send = vi.fn(async () => ({
    ...ready,
    request: request({ task: 'write', action: 'shorten' })
  }))
  window.volplane = composerBridge({ aiSource: vi.fn(async () => source), aiGenerate: send })
  const ai = harness(ready)
  const view = (status: AiStatus) => (
    <Composer
      initial={draft('My original words')}
      status={mailStatus}
      popup={false}
      onClose={() => {}}
      ai={{ ...ai, status }}
    />
  )
  const { rerender, container } = render(view(ready))
  await userEvent.click(screen.getByRole('button', { name: 'Write with AI' }))
  await userEvent.click(screen.getByRole('menuitem', { name: 'Shorten' }))
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        task: 'write',
        action: 'shorten',
        draft: { id: 'ai_draft', revision: 0, text: 'My original words' }
      })
    )
  )
  rerender(
    view({ ...ready, request: request({ task: 'write', state: 'cancelled', text: 'Partial' }) })
  )
  expect(screen.getByText('Partial')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Apply' })).toBeNull()
  rerender(
    view({ ...ready, request: request({ task: 'write', state: 'completed', text: 'Short words' }) })
  )
  const editor = container.querySelector<HTMLElement>('.compose-editor')!
  expect(editor.textContent).toBe('My original words')
  await userEvent.click(screen.getByRole('button', { name: 'Apply' }))
  expect(editor.textContent).toBe('Short words')
  await act(async () => {
    fireEvent.keyDown(editor, { key: 'z', ctrlKey: true })
  })
  expect(editor.textContent).toBe('My original words')
})

it('an inserted suggested reply appends without replacing the user’s text', async () => {
  window.volplane = composerBridge({})
  const props = {
    initial: draft('Already typed'),
    status: mailStatus,
    popup: false,
    onClose: () => {}
  }
  const { rerender, container } = render(<Composer {...props} insert={{ id: 1, text: 'Old' }} />)
  const editor = container.querySelector<HTMLElement>('.compose-editor')!
  expect(editor.textContent).toBe('Already typed')
  rerender(<Composer {...props} insert={{ id: 2, text: 'Sounds good.' }} />)
  await waitFor(() => expect(editor.textContent).toBe('Already typedSounds good.'))
})

it('switches providers only on activation and keeps focus through rejection and retry', async () => {
  const user = userEvent.setup()
  const work: AiStatus = {
    ...ready,
    accountId: 'work',
    providers: ready.providers.map((item) =>
      item.provider === 'anthropic' ? { ...item, configured: true, lastFour: 'demo', verifiedAt: 1 } : item
    )
  }
  let finish!: (value: AiStatus) => void
  let fail!: (error: Error) => void
  const aiProvider = vi.fn(() => new Promise<AiStatus>((resolve, reject) => {
    finish = resolve
    fail = reject
  }))
  window.volplane = { aiProvider } as unknown as Bridge
  const onChange = vi.fn()
  const { rerender } = render(<AiProviderSettings status={work} onChange={onChange} />)
  const choices = within(screen.getByRole('group', { name: 'AI provider' }))
  const current = choices.getByRole('button', { name: 'OpenAI', pressed: true })
  const target = choices.getByRole('button', { name: 'Anthropic', pressed: false })
  current.focus()
  await user.keyboard('{ArrowRight}{Tab}')
  expect(document.activeElement).toBe(target)
  expect(aiProvider).not.toHaveBeenCalled()
  await user.keyboard('{Enter}{Enter}')
  expect(aiProvider).toHaveBeenCalledOnce()
  expect(target.getAttribute('aria-disabled')).toBe('true')
  expect((target as HTMLButtonElement).disabled).toBe(false)
  expect(document.activeElement).toBe(target)
  await act(async () => fail(new Error('Switch declined')))
  expect(screen.getByRole('alert').textContent).toBe('Switch declined')
  expect(current.getAttribute('aria-pressed')).toBe('true')
  expect(document.activeElement).toBe(target)
  expect(onChange).not.toHaveBeenCalled()
  await user.keyboard(' ')
  expect(aiProvider).toHaveBeenCalledTimes(2)
  await user.tab({ shift: true })
  expect(document.activeElement).toBe(current)
  const changed = { ...work, provider: 'anthropic' } as const
  await act(async () => finish(changed))
  expect(onChange).toHaveBeenCalledWith(changed)
  rerender(<AiProviderSettings status={changed} onChange={onChange} />)
  expect(choices.getByRole('button', { name: 'Anthropic', pressed: true })).toBe(target)
  expect(document.activeElement).toBe(current)
})

it('a key setting that answers after another account came on screen is not shown, and names the account it was made for', async () => {
  let answer!: (value: AiStatus) => void
  const aiProvider = vi.fn(() => new Promise<AiStatus>((resolve) => (answer = resolve)))
  vi.stubGlobal('volplane', { aiProvider } as unknown as Bridge)
  window.volplane = { aiProvider } as unknown as Bridge
  const onChange = vi.fn()
  const work: AiStatus = {
    ...ready,
    accountId: 'work',
    providers: ready.providers.map((value) => ({ ...value, configured: true, lastFour: 'abcd', verifiedAt: 1 }))
  }
  const { rerender } = render(<AiProviderSettings status={work} onChange={onChange} />)
  fireEvent.click(screen.getByRole('button', { name: 'Anthropic' }))
  expect(aiProvider).toHaveBeenCalledWith({ provider: 'anthropic', accountId: 'work' })
  rerender(<AiProviderSettings status={{ ...ready, accountId: 'personal' }} onChange={onChange} />)
  await act(async () => answer({ ...work, provider: 'anthropic' }))
  expect(onChange).not.toHaveBeenCalled()
})

it('with a place among the reader’s actions, Summarize is one button there until a summary is on screen', async () => {
  const summary = { id: 's1', text: 'Moved to Friday [m:m1]', model: 'model-one', completedAt: 5, stale: false, citations: { cited: ['m1'], invalid: [] }, chat: null }
  let stored: typeof summary | null = null
  window.volplane = { aiSummary: vi.fn(async () => stored) } as unknown as Bridge
  const summarize = vi.fn()
  const slot = document.body.appendChild(document.createElement('span'))
  const view = (key: string) => (
    <ThreadSummary ai={harness(ready)} accountId="account" threadId="thread" messageKey={key} slot={slot} onSummarize={summarize} onCite={() => {}} />
  )
  const { container, rerender } = render(view('m1'))
  // Nothing stands over the mail: the control is in the slot.
  const button = await within(slot).findByRole('button', { name: 'Summarize' })
  expect(container.querySelector('.ai-line')).toBeNull()
  await userEvent.click(button)
  expect(summarize).toHaveBeenCalledOnce()
  // Once a summary shows, the card has Regenerate and the slot is empty.
  stored = summary
  rerender(view('m1,m2'))
  const card = await screen.findByRole('region', { name: 'Summary' })
  await waitFor(() => expect(within(slot).queryByRole('button')).toBeNull())
  // Hidden, the same place brings it back without asking the provider again.
  await userEvent.click(within(card).getByRole('button', { name: 'Hide' }))
  await userEvent.click(await within(slot).findByRole('button', { name: 'Show summary' }))
  expect(await screen.findByRole('region', { name: 'Summary' })).toBeTruthy()
  expect(summarize).toHaveBeenCalledOnce()
  slot.remove()
})

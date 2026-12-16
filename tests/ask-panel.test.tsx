import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Ai } from '../src/renderer/Ai'
import { AskAi } from '../src/renderer/AskAi'
import { disconnectedAi, readyAi } from './ai-bridge-stub'
import type { AiChatItem, AiChatView, AiReason, AiRequest, AiSource, AiStatus, AskInput } from '../src/shared/ai'
import type { Bridge } from '../src/shared/contracts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
const IDS = [
  '0b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10',
  '1b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10',
  '2b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10'
]
const ALI = 'Ali Kaya <ali@example.invalid>'
const sourced = (reasons: [string, AiReason][], context: AiSource['context']): AiSource => ({
  accountId: 'account',
  threadId: 'thread',
  revision: 'a'.repeat(64),
  messageIds: reasons.map(([id]) => id),
  messages: reasons.map(([id, reason], index) => ({
    id,
    threadId: `t-${id}`,
    from: id === 'm4' ? 'Cem <cem@example.invalid>' : ALI,
    subject: id === 'm4' ? 'Q3 numbers' : `Subject ${id}`,
    date: Date.UTC(2026, 8, 1 + index),
    reason
  })),
  subject: 'Budget',
  context
})
const source = sourced(
  [
    ['m1', 'conversation'],
    ['m2', 'correspondent'],
    ['m3', 'correspondent'],
    ['m4', 'topic']
  ],
  { people: ['Ali Kaya', 'Bora'], period: null }
)
const request = (overrides: Partial<AiRequest>): AiRequest => ({
  id: IDS[0]!,
  provider: 'openrouter',
  model: 'openrouter/free',
  reasoning: 'default',
  source,
  task: 'ask',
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
const ai = (status: AiStatus): Ai => ({ status, setStatus: vi.fn(), setup: vi.fn() })
function panel(props: { search?: string | null; accountId?: string } = {}) {
  const close = vi.fn(),
    openSource = vi.fn()
  const view = (open: boolean, status: AiStatus, accountId = props.accountId ?? 'account') => (
    <AskAi
      open={open}
      onClose={close}
      ai={ai(status)}
      accountId={accountId}
      threadId="thread"
      search={props.search ?? null}
      onOpenSource={openSource}
    />
  )
  return { close, openSource, view }
}

it('is a docked panel: focus moves in and back, Escape works only inside', async () => {
  const origin = document.createElement('button')
  origin.textContent = 'Origin'
  document.body.append(origin)
  origin.focus()
  const { close, view } = panel()
  const { rerender } = render(view(true, readyAi))
  expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Ask AI' }))
  await userEvent.keyboard('{Escape}')
  expect(close).toHaveBeenCalledTimes(1)
  rerender(view(false, readyAi))
  expect(document.activeElement).toBe(origin)
  await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Ask AI' })).toBeNull())
  rerender(view(true, readyAi))
  origin.focus()
  await userEvent.keyboard('{Escape}')
  expect(close).toHaveBeenCalledTimes(1)
  origin.remove()
})

it('a conversation: follow-ups carry earlier turns, sources open with the panel kept open, New chat clears', async () => {
  const first = request({ id: IDS[0], state: 'streaming' })
  const second = request({ id: IDS[1], state: 'streaming' })
  const generate = vi
    .fn()
    .mockResolvedValueOnce({ ...readyAi, request: first })
    .mockResolvedValueOnce({ ...readyAi, request: second })
  const cancel = vi.fn(async () => readyAi)
  window.volplane = { aiGenerate: generate, aiCancel: cancel } as unknown as Bridge
  const { close, openSource, view } = panel({ search: 'search-1' })
  const { rerender } = render(view(true, readyAi))
  const input = screen.getByRole('textbox', { name: 'Ask AI' }) as HTMLInputElement
  await userEvent.type(input, 'What did Ali decide?{Enter}')
  // The search by its request ID and the chat by its own; main reads the matches and the answers.
  await waitFor(() =>
    expect(generate).toHaveBeenCalledWith({
      task: 'ask',
      prompt: 'What did Ali decide?',
      ask: { accountId: 'account', senderAccountId: null, threadId: 'thread', search: 'search-1', chat: expect.any(String), history: [] }
    })
  )
  const chat = generate.mock.calls[0]![0].ask.chat as string
  await waitFor(() => expect(input.value).toBe(''))
  rerender(view(true, { ...readyAi, request: { ...first, text: 'Friday [m:m4]' } }))
  // A follow-up asked while the answer is written waits in the log and is asked once it ends.
  await userEvent.type(input, 'And the price?{Enter}')
  expect(input.value).toBe('')
  expect(generate).toHaveBeenCalledTimes(1)
  const answered = {
    ...first,
    state: 'completed' as const,
    text: 'Friday [m:m4] [m:m9]',
    citations: { cited: ['m4'], invalid: ['m9'] }
  }
  rerender(view(true, { ...readyAi, request: answered }))
  const sources = screen.getByRole('list', { name: 'Sources' })
  // An ID outside the request's own mail is never offered as a source.
  expect(within(sources).getAllByRole('button')).toHaveLength(1)
  await userEvent.click(within(sources).getByRole('button', { name: /Cem.*Q3 numbers/ }))
  expect(openSource).toHaveBeenCalledWith(
    expect.objectContaining({ threadId: 't-m4', subject: 'Q3 numbers' }),
    'm4'
  )
  expect(close).not.toHaveBeenCalled()
  expect(screen.getByRole('complementary', { name: 'Ask AI' })).toBeTruthy()
  await waitFor(() =>
    expect(generate).toHaveBeenLastCalledWith({
      task: 'ask',
      prompt: 'And the price?',
      ask: { accountId: 'account', senderAccountId: null, threadId: 'thread', search: 'search-1', chat, history: [IDS[0]] }
    })
  )
  rerender(view(true, { ...readyAi, request: { ...second, text: 'About 4,000.' } }))
  // A new chat drops the conversation and stops the answer still being written.
  await userEvent.click(screen.getByRole('button', { name: 'New chat' }))
  expect(cancel).toHaveBeenCalledWith({ id: IDS[1] })
  expect(screen.queryByText('What did Ali decide?')).toBeNull()
  // The next question starts another chat.
  generate.mockResolvedValueOnce({ ...readyAi, request: request({ id: IDS[2], state: 'completed', text: 'Yes.' }) })
  await userEvent.type(input, 'Anything new?{Enter}')
  await waitFor(() => expect(generate).toHaveBeenCalledTimes(3))
  expect(generate.mock.calls[2]![0].ask).toMatchObject({ history: [] })
  expect(generate.mock.calls[2]![0].ask.chat).not.toBe(chat)
})

it('closing while an answer streams cancels it once', async () => {
  const streaming = request({})
  const cancel = vi.fn(async () => ({
    ...readyAi,
    request: { ...streaming, state: 'cancelled' as const }
  }))
  window.volplane = {
    aiGenerate: vi.fn(async () => ({ ...readyAi, request: streaming })),
    aiCancel: cancel
  } as unknown as Bridge
  const { view } = panel()
  const { rerender, unmount } = render(view(true, readyAi))
  await userEvent.type(screen.getByRole('textbox', { name: 'Ask AI' }), 'Why?{Enter}')
  await waitFor(() => expect(window.volplane.aiGenerate).toHaveBeenCalled())
  rerender(view(true, { ...readyAi, request: streaming }))
  // The parent closes the panel (the command, a notification) without its own control.
  rerender(view(false, { ...readyAi, request: streaming }))
  await waitFor(() => expect(cancel).toHaveBeenCalledWith({ id: streaming.id }))
  unmount()
  expect(cancel).toHaveBeenCalledTimes(1)
})

it('another account starts a new chat', async () => {
  window.volplane = {
    aiGenerate: vi.fn(async () => ({
      ...readyAi,
      request: request({ state: 'completed', text: 'Done' })
    }))
  } as unknown as Bridge
  const { view } = panel()
  const { rerender } = render(view(true, readyAi))
  await userEvent.type(screen.getByRole('textbox', { name: 'Ask AI' }), 'Why?{Enter}')
  expect(await screen.findByText('Why?')).toBeTruthy()
  rerender(view(true, readyAi, 'other-account'))
  expect(screen.queryByText('Why?')).toBeNull()
})

// The reply to aiGenerate arrives after the panel moved on: main admitted a request nobody sees.
function waiting() {
  const replies: ((value: AiStatus) => void)[] = []
  const cancel = vi.fn(async () => readyAi)
  const generate = vi.fn(() => new Promise<AiStatus>((resolve) => replies.push(resolve)))
  window.volplane = { aiGenerate: generate, aiCancel: cancel } as unknown as Bridge
  return { replies, cancel, generate }
}

it('a question still waiting for main when the panel closes is cancelled on arrival and never shown', async () => {
  const { replies, cancel, generate } = waiting()
  const { view } = panel()
  const { rerender } = render(view(true, readyAi))
  const input = screen.getByRole('textbox', { name: 'Ask AI' }) as HTMLInputElement
  await userEvent.type(input, 'Why?{Enter}')
  await waitFor(() => expect(generate).toHaveBeenCalledTimes(1))
  rerender(view(false, readyAi))
  expect(cancel).not.toHaveBeenCalled()
  await act(async () => replies[0]!({ ...readyAi, request: request({ id: IDS[0] }) }))
  expect(cancel).toHaveBeenCalledWith({ id: IDS[0] })
  rerender(view(true, readyAi))
  expect(screen.queryByText('Why?')).toBeNull()
  // The question stays in the field to ask again.
  expect(input.value).toBe('Why?')
})

it('a waiting follow-up and text typed after it both go back to the field on New chat', async () => {
  const generate = vi.fn().mockResolvedValueOnce({ ...readyAi, request: request({ id: IDS[0] }) })
  window.volplane = { aiGenerate: generate, aiCancel: vi.fn(async () => readyAi) } as unknown as Bridge
  const { view } = panel()
  render(view(true, readyAi))
  const input = screen.getByRole('textbox', { name: 'Ask AI' }) as HTMLInputElement
  await userEvent.type(input, 'First?{Enter}')
  await waitFor(() => expect(input.value).toBe(''))
  await userEvent.type(input, 'Then?{Enter}and also')
  await userEvent.click(screen.getByRole('button', { name: 'New chat' }))
  expect(input.value).toBe('Then? and also')
  expect(generate).toHaveBeenCalledTimes(1)
})

it('a waiting follow-up main had not accepted when the account changed never reaches the new account', async () => {
  const { replies, generate } = waiting()
  const { view } = panel()
  const { rerender } = render(view(true, readyAi))
  const input = screen.getByRole('textbox', { name: 'Ask AI' }) as HTMLInputElement
  await userEvent.type(input, 'First?{Enter}')
  await waitFor(() => expect(generate).toHaveBeenCalledTimes(1))
  await act(async () => replies[0]!({ ...readyAi, request: request({ id: IDS[0] }) }))
  await userEvent.type(input, 'Then?{Enter}')
  const done = { ...readyAi, request: request({ id: IDS[0], state: 'completed', text: 'Done' }) }
  rerender(view(true, done))
  // The follow-up is with main when the account changes.
  await waitFor(() => expect(generate).toHaveBeenCalledTimes(2))
  rerender(view(true, done, 'other'))
  await act(async () => replies[1]!({ ...readyAi, request: request({ id: IDS[1] }) }))
  expect(input.value).toBe('')
  expect(screen.queryByText('Then?')).toBeNull()
})

it('a question main has not accepted yet is asked once, and text typed meanwhile stays', async () => {
  const { replies, generate } = waiting()
  const { view } = panel()
  render(view(true, readyAi))
  const input = screen.getByRole('textbox', { name: 'Ask AI' }) as HTMLInputElement
  await userEvent.type(input, 'Why?{Enter}{Enter}')
  expect(input.value).toBe('')
  await userEvent.type(input, 'draft')
  await act(async () => replies[0]!({ ...readyAi, request: request({ id: IDS[0] }) }))
  expect(generate).toHaveBeenCalledTimes(1)
  expect(input.value).toBe('draft')
})

const CHATS = [
  '3b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10',
  '4b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10',
  '5b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10'
]
const item = (id: string, title: string, kind: AiChatItem['kind'] = 'ask'): AiChatItem => ({
  id,
  kind,
  threadId: kind === 'summary' ? 'thread' : null,
  title,
  createdAt: Date.UTC(2026, 8, 1),
  updatedAt: Date.UTC(2026, 8, 3)
})
const summaryTurn = (id: string) => ({
  question: '',
  summary: true,
  request: request({ id, task: 'summary', state: 'completed', text: '- The budget moved to Q4 [m:m1]', source: { ...source, context: null } })
})
const answerTurn = (id: string, question: string, text: string) => ({
  question,
  summary: false,
  request: request({ id, state: 'completed', text })
})

it('⌘J reopens the chat it showed last; a summary’s chat shows its summary first and keeps it first in follow-ups', async () => {
  const stored: AiChatView = {
    ...item(CHATS[0]!, 'Budget review', 'summary'),
    turns: [summaryTurn(IDS[0]!), answerTurn(IDS[1]!, 'Who moved it?', 'Ali did [m:m2]')]
  }
  const chat = vi.fn(async ({ id }: { id: string | null }) => (id === null ? stored : null))
  const generate = vi.fn(async () => ({ ...readyAi, request: request({ id: IDS[2] }) }))
  window.volplane = { aiChat: chat, aiGenerate: generate, aiCancel: vi.fn(async () => readyAi) } as unknown as Bridge
  const { view } = panel()
  const { rerender } = render(view(false, readyAi))
  expect(chat).not.toHaveBeenCalled()
  rerender(view(true, readyAi))
  expect(await screen.findByText('Who moved it?')).toBeTruthy()
  expect(chat).toHaveBeenCalledWith({ accountId: 'account', id: null })
  expect(screen.getByText(/The budget moved to Q4/)).toBeTruthy()
  const input = screen.getByRole('textbox', { name: 'Ask AI' })
  await userEvent.type(input, 'And the amount?{Enter}')
  await waitFor(() => expect(generate).toHaveBeenCalledOnce())
  expect((generate.mock.calls[0] as unknown as [{ ask: AskInput }])[0].ask).toMatchObject({
    chat: CHATS[0],
    history: [IDS[0], IDS[1]]
  })
  // New chat is remembered, so ⌘J after a restart opens it empty.
  await userEvent.click(screen.getByRole('button', { name: 'New chat' }))
  expect(chat).toHaveBeenLastCalledWith({ accountId: 'account', id: expect.not.stringMatching(CHATS[0]!) })
  expect(screen.queryByText('Who moved it?')).toBeNull()
})

it('the chat history: Up and Down move, Enter opens, Escape goes back, Delete removes with Undo', async () => {
  const user = userEvent.setup()
  const items = [item(CHATS[0]!, 'Invoice due'), item(CHATS[1]!, 'Budget review', 'summary'), item(CHATS[2]!, 'Lunch')]
  const opened: AiChatView = {
    ...items[1]!,
    turns: [summaryTurn(IDS[0]!), answerTurn(IDS[1]!, 'Who moved it?', 'Ali did [m:m2]')]
  }
  const bridge = {
    aiChat: vi.fn(async ({ id }: { id: string | null }) => (id === CHATS[1] ? opened : null)),
    aiChats: vi.fn(async () => ({ chats: items, more: false })),
    aiDeleteChat: vi.fn(async () => null),
    aiRestoreChat: vi.fn(async ({ id }: { id: string }) => items.find((value) => value.id === id) ?? null),
    aiGenerate: vi.fn(),
    aiCancel: vi.fn(async () => readyAi)
  }
  window.volplane = bridge as unknown as Bridge
  const { close, view } = panel()
  render(view(true, readyAi))
  await user.click(screen.getByRole('button', { name: 'Chat history' }))
  const list = await screen.findByRole('list', { name: 'Chats' })
  const rows = () => [...screen.getByRole('list', { name: 'Chats' }).querySelectorAll<HTMLButtonElement>('button[data-chat]')]
  expect(bridge.aiChats).toHaveBeenCalledWith({ accountId: 'account' })
  await waitFor(() => expect(document.activeElement).toBe(rows()[0]))
  await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}')
  expect(document.activeElement).toBe(rows()[2])
  await user.keyboard('{ArrowUp}')
  expect(document.activeElement).toBe(rows()[1])
  // Escape goes back to the chat, not out of the panel.
  await user.keyboard('{Escape}')
  expect(close).not.toHaveBeenCalled()
  expect(screen.queryByRole('list', { name: 'Chats' })).toBeNull()
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Ask AI' })))

  await user.click(screen.getByRole('button', { name: 'Chat history' }))
  await screen.findByRole('list', { name: 'Chats' })
  await waitFor(() => expect(document.activeElement).toBe(rows()[0]))
  await user.keyboard('{ArrowDown}{Delete}')
  expect(bridge.aiDeleteChat).toHaveBeenCalledWith({ accountId: 'account', id: CHATS[1] })
  expect(await screen.findByText('Chat deleted')).toBeTruthy()
  await waitFor(() => expect(rows().map((row) => row.dataset.chat)).toEqual([CHATS[0], CHATS[2]]))
  await waitFor(() => expect(document.activeElement).toBe(rows()[1]))
  // Z undoes the deletion and focus returns to the restored chat.
  await user.keyboard('z')
  expect(bridge.aiRestoreChat).toHaveBeenCalledWith({ accountId: 'account', id: CHATS[1] })
  await waitFor(() => expect(rows()).toHaveLength(3))
  await waitFor(() => expect(document.activeElement).toBe(rows()[1]))
  // Enter opens it with its turns; the question field takes focus to continue it.
  await user.keyboard('{Enter}')
  expect(bridge.aiChat).toHaveBeenCalledWith({ accountId: 'account', id: CHATS[1] })
  expect(await screen.findByText('Who moved it?')).toBeTruthy()
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Ask AI' })))
  expect(list.isConnected).toBe(false)
})

it('the history loads older chats a page at a time as Down reaches its end', async () => {
  const user = userEvent.setup()
  const first = [item(CHATS[0]!, 'Invoice due'), { ...item(CHATS[1]!, 'Budget review'), updatedAt: Date.UTC(2026, 8, 2) }]
  const older = [{ ...item(CHATS[2]!, 'Lunch'), updatedAt: Date.UTC(2026, 8, 1) }]
  const bridge = {
    aiChat: vi.fn(async () => null),
    aiChats: vi.fn(async ({ before }: { before?: unknown }) =>
      before ? { chats: older, more: false } : { chats: first, more: true }
    ),
    aiGenerate: vi.fn(),
    aiCancel: vi.fn(async () => readyAi)
  }
  window.volplane = bridge as unknown as Bridge
  const { view } = panel()
  render(view(true, readyAi))
  await user.click(screen.getByRole('button', { name: 'Chat history' }))
  await screen.findByRole('list', { name: 'Chats' })
  const rows = () => [...screen.getByRole('list', { name: 'Chats' }).querySelectorAll<HTMLButtonElement>('button[data-chat]')]
  await waitFor(() => expect(document.activeElement).toBe(rows()[0]))
  await user.keyboard('{ArrowDown}')
  expect(bridge.aiChats).toHaveBeenLastCalledWith({
    accountId: 'account',
    before: { updatedAt: Date.UTC(2026, 8, 2), id: CHATS[1] }
  })
  await waitFor(() => expect(rows()).toHaveLength(3))
  expect(document.activeElement).toBe(rows()[1])
  await user.keyboard('{ArrowDown}{ArrowDown}')
  expect(document.activeElement).toBe(rows()[2])
  expect(bridge.aiChats).toHaveBeenCalledTimes(2)
})

it('a deletion that answers after the account changed leaves the other account’s history alone', async () => {
  const user = userEvent.setup()
  const mine = [item(CHATS[0]!, 'Invoice due'), item(CHATS[1]!, 'Budget review')]
  const theirs = [item(CHATS[2]!, 'Lunch')]
  let answer!: (value: null) => void
  const bridge = {
    aiChat: vi.fn(async () => null),
    aiChats: vi.fn(async ({ accountId }: { accountId: string }) => ({
      chats: accountId === 'account' ? mine : theirs,
      more: false
    })),
    aiDeleteChat: vi.fn(() => new Promise<null>((resolve) => (answer = resolve))),
    aiRestoreChat: vi.fn(async () => mine[0]!),
    aiGenerate: vi.fn(),
    aiCancel: vi.fn(async () => readyAi)
  }
  window.volplane = bridge as unknown as Bridge
  const { view } = panel()
  const { rerender } = render(view(true, readyAi))
  await user.click(screen.getByRole('button', { name: 'Chat history' }))
  await screen.findByRole('list', { name: 'Chats' })
  const rows = () => [...screen.getByRole('list', { name: 'Chats' }).querySelectorAll<HTMLButtonElement>('button[data-chat]')]
  await waitFor(() => expect(document.activeElement).toBe(rows()[0]))
  await user.keyboard('{Delete}')
  expect(bridge.aiDeleteChat).toHaveBeenCalledWith({ accountId: 'account', id: CHATS[0] })
  rerender(view(true, readyAi, 'other-account'))
  await user.click(screen.getByRole('button', { name: 'Chat history' }))
  await waitFor(() => expect(rows().map((row) => row.dataset.chat)).toEqual([CHATS[2]]))
  await act(async () => answer(null))
  expect(rows().map((row) => row.dataset.chat)).toEqual([CHATS[2]])
  expect(screen.queryByText('Chat deleted')).toBeNull()
})

it('preserves each account’s unsent question without showing it in another account', async () => {
  vi.stubGlobal('volplane', { aiChat: async () => null, aiChats: async () => ({ chats: [], more: false }), aiCancel: async () => readyAi })
  const p = panel()
  const mounted = render(p.view(true, readyAi, 'work'))
  const question = () => screen.getByRole('textbox') as HTMLInputElement
  fireEvent.change(question(), { target: { value: 'Private work question, still typing' } })
  mounted.rerender(p.view(true, readyAi, 'personal'))
  await waitFor(() => expect(question().value).toBe(''))
  fireEvent.change(question(), { target: { value: 'Personal question' } })
  mounted.rerender(p.view(true, readyAi, 'work'))
  await waitFor(() => expect(question().value).toBe('Private work question, still typing'))
  mounted.rerender(p.view(true, readyAi, 'personal'))
  await waitFor(() => expect(question().value).toBe('Personal question'))
})

it('an empty chat beside a conversation offers its prompts and asks one on a click', async () => {
  const generate = vi.fn(async () => ({ ...readyAi, request: request({ id: IDS[0] }) }))
  window.volplane = { aiGenerate: generate, aiChat: vi.fn(async () => null), aiCancel: vi.fn(async () => readyAi) } as unknown as Bridge
  render(
    <AskAi
      open
      onClose={vi.fn()}
      ai={ai(readyAi)}
      accountId="account"
      threadId="thread"
      search={null}
      onOpenSource={vi.fn()}
      name="Gökay"
    />
  )
  expect(screen.getByRole('heading', { name: 'Hi Gökay' })).toBeTruthy()
  const conversation = screen.getByRole('group', { name: 'This conversation' })
  expect(within(conversation).getAllByRole('button')).toHaveLength(4)
  await userEvent.click(within(conversation).getByRole('button', { name: /Summarize this/ }))
  await waitFor(() =>
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ task: 'ask', prompt: 'Summarize this conversation' }))
  )
})

// The panel's own transition ending, as Chromium reports it.
const transitionEnd = (target: Element, propertyName: string) => {
  const event = new Event('transitionend', { bubbles: true })
  Object.defineProperty(event, 'propertyName', { value: propertyName })
  act(() => void target.dispatchEvent(event))
}

it('opens and closes as one transition: closing keeps the panel until it ends, opening again turns it around', async () => {
  window.volplane = { aiChat: vi.fn(async () => null), aiCancel: vi.fn(async () => readyAi) } as unknown as Bridge
  const view = (open: boolean, sheet = false) => (
    <AskAi open={open} sheet={sheet} onClose={vi.fn()} ai={ai(readyAi)} accountId="account" threadId="thread" search={null} onOpenSource={vi.fn()} />
  )
  const { rerender } = render(view(true))
  const panel = screen.getByRole('complementary', { name: 'Ask AI' })
  const field = screen.getByRole('textbox', { name: 'Ask AI' }) as HTMLInputElement
  expect(panel.dataset.state).toBe('open')
  expect(panel.hasAttribute('inert')).toBe(false)
  await userEvent.type(field, 'Kept')
  // Closing: still there, heading out, taking no focus.
  rerender(view(false))
  expect(panel.isConnected).toBe(true)
  expect(panel.dataset.state).toBe('closed')
  expect(panel.hasAttribute('inert')).toBe(true)
  // A transition of its content, or one that isn't its width, changes nothing.
  transitionEnd(panel.querySelector('.ask-head')!, 'width')
  transitionEnd(panel, 'opacity')
  expect(panel.isConnected).toBe(true)
  // Opened again on the way out: the same panel, turned around, nothing remounted or left faded.
  rerender(view(true))
  expect(screen.getByRole('complementary', { name: 'Ask AI' })).toBe(panel)
  expect(panel.dataset.state).toBe('open')
  expect(panel.hasAttribute('inert')).toBe(false)
  expect(screen.getByRole('textbox', { name: 'Ask AI' })).toBe(field)
  expect(field.value).toBe('Kept')
  // The cancelled closing transition's end, arriving now, leaves it open.
  transitionEnd(panel, 'width')
  expect(panel.isConnected).toBe(true)
  // Closed again: its width transition ending unmounts it.
  rerender(view(false))
  transitionEnd(panel, 'width')
  expect(screen.queryByRole('complementary', { name: 'Ask AI' })).toBeNull()
  // A sheet slides: its transform ending is the one that counts.
  rerender(view(true, true))
  const sheet = screen.getByRole('complementary', { name: 'Ask AI' })
  expect(sheet.dataset.dock).toBe('sheet')
  rerender(view(false, true))
  transitionEnd(sheet, 'width')
  expect(sheet.isConnected).toBe(true)
  transitionEnd(sheet, 'transform')
  expect(screen.queryByRole('complementary', { name: 'Ask AI' })).toBeNull()
})

it('unmounts after closing even when no transition ends', async () => {
  window.volplane = { aiChat: vi.fn(async () => null), aiCancel: vi.fn(async () => readyAi) } as unknown as Bridge
  const view = (open: boolean) => (
    <AskAi open={open} onClose={vi.fn()} ai={ai(readyAi)} accountId="account" threadId="thread" search={null} onOpenSource={vi.fn()} />
  )
  const { rerender } = render(view(true))
  rerender(view(false))
  expect(screen.getByRole('complementary', { name: 'Ask AI' }).dataset.state).toBe('closed')
  await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Ask AI' })).toBeNull())
})

it('without an open conversation the empty chat offers the mail prompts only', () => {
  render(<AskAi open onClose={vi.fn()} ai={ai(readyAi)} accountId="account" threadId={null} search={null} onOpenSource={vi.fn()} />)
  expect(screen.queryByRole('group', { name: 'This conversation' })).toBeNull()
  expect(within(screen.getByRole('group', { name: 'Your mail' })).getAllByRole('button').map((button) => button.textContent)).toEqual([
    expect.stringMatching(/^Catch me up/),
    expect.stringMatching(/^What needs my attention/),
    expect.stringMatching(/^Reply to what's waiting/),
    expect.stringMatching(/^Find attachments/)
  ])
})

it('the history takes the chat’s place with Back in the header, and Back returns to the chat', async () => {
  window.volplane = { aiChats: vi.fn(async () => ({ chats: [], more: false })), aiChat: vi.fn(async () => null), aiCancel: vi.fn(async () => readyAi) } as unknown as Bridge
  const close = vi.fn()
  render(<AskAi open onClose={close} ai={ai(readyAi)} accountId="account" threadId="thread" search={null} onOpenSource={vi.fn()} />)
  await userEvent.click(screen.getByRole('button', { name: 'Chat history' }))
  await screen.findByText('No chats yet')
  // The chat and its question field are gone while the history shows.
  expect(screen.queryByRole('textbox', { name: 'Ask AI' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Chat history' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Back to chat' }))
  expect(screen.queryByText('No chats yet')).toBeNull()
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Ask AI' })))
  expect(close).not.toHaveBeenCalled()
})

it('docks as a column, or slides over the reader as a sheet when there is no room beside it', () => {
  const view = (sheet: boolean) => (
    <AskAi open sheet={sheet} onClose={vi.fn()} ai={ai(readyAi)} accountId="account" threadId="thread" search={null} onOpenSource={vi.fn()} />
  )
  const { rerender } = render(view(false))
  expect(screen.getByRole('complementary', { name: 'Ask AI' }).dataset.dock).toBe('column')
  rerender(view(true))
  expect(screen.getByRole('complementary', { name: 'Ask AI' }).dataset.dock).toBe('sheet')
})

// A key entered is all Ask AI needs: a question goes straight to the provider, with nothing to allow.
it('a ready key answers at once: no disclosure, no Allow', async () => {
  const user = userEvent.setup()
  const generate = vi.fn(async () => ({ ...readyAi, request: request({ id: IDS[0] }) }))
  window.volplane = { aiGenerate: generate, aiChat: vi.fn(async () => null), aiCancel: vi.fn(async () => readyAi) } as unknown as Bridge
  render(<AskAi open onClose={vi.fn()} ai={ai({ ...readyAi, accountId: 'account' })} accountId="account" threadId="thread" search={null} onOpenSource={vi.fn()} />)
  expect(screen.queryByRole('region', { name: 'Mail sharing' })).toBeNull()
  expect(screen.getByRole('group', { name: 'This conversation' })).toBeTruthy()
  await user.type(screen.getByRole('textbox', { name: 'Ask AI' }), 'What did Ali decide?{Enter}')
  await waitFor(() => expect(generate).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'What did Ali decide?' })))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('with no AI key the panel sets AI up in place, and the key is all it needs', async () => {
  const user = userEvent.setup()
  const keyed: AiStatus = { ...readyAi, accountId: 'account', provider: 'anthropic', models: [], selectedModel: 'claude-haiku', modelState: 'ready' }
  const bridge = {
    aiSetKey: vi.fn(async () => keyed),
    aiChat: vi.fn(async () => null),
    aiCancel: vi.fn(async () => readyAi)
  }
  window.volplane = bridge as unknown as Bridge
  const close = vi.fn(),
    setup = vi.fn()
  const status = { current: { ...disconnectedAi, accountId: 'account' } as AiStatus }
  const view = () => (
    <AskAi
      open
      onClose={close}
      ai={{ status: status.current, setStatus: (next) => (status.current = next), setup }}
      accountId="account"
      threadId="thread"
      search={null}
      onOpenSource={vi.fn()}
    />
  )
  const { rerender } = render(view())
  const card = screen.getByRole('region', { name: 'Set up AI' })
  const input = screen.getByRole('textbox', { name: 'Ask AI' }) as HTMLInputElement
  expect(document.activeElement).toBe(input)
  // A question typed first stays in the field while the key field takes focus.
  await user.type(input, 'What did Ali decide?{Enter}')
  expect(document.activeElement).toBe(within(card).getByLabelText('API key'))
  expect(input.value).toBe('What did Ali decide?')
  await user.keyboard('sk-ant-test-key{Enter}')
  await waitFor(() => expect(bridge.aiSetKey).toHaveBeenCalledWith({ provider: 'anthropic', key: 'sk-ant-test-key', accountId: 'account' }))
  rerender(view())
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Set up AI' })).toBeNull())
  expect(screen.getByRole('group', { name: 'This conversation' })).toBeTruthy()
  // Focus that left with the card goes back to the question, ready to ask.
  expect(document.activeElement).toBe(input)
  expect(input.value).toBe('What did Ali decide?')
  expect(setup).not.toHaveBeenCalled()
  expect(close).not.toHaveBeenCalled()
})

it('a restore still being read when the panel closes is dropped, even once it opens again', async () => {
  const reads: ((value: AiChatView) => void)[] = []
  const aiChat = vi.fn(() => new Promise<AiChatView>((done) => reads.push(done)))
  window.volplane = { aiChat, aiCancel: vi.fn(async () => readyAi) } as unknown as Bridge
  const view = (open: boolean) => (
    <AskAi open={open} onClose={vi.fn()} ai={ai(readyAi)} accountId="account" threadId="thread" search={null} onOpenSource={vi.fn()} />
  )
  const { rerender } = render(view(true))
  await waitFor(() => expect(aiChat).toHaveBeenCalledOnce())
  // Closed and opened again on the way out: the first read lands late.
  rerender(view(false))
  rerender(view(true))
  await waitFor(() => expect(aiChat).toHaveBeenCalledTimes(2))
  await act(async () =>
    reads[0]!({ id: IDS[2]!, kind: 'ask', title: 'Old', threadId: null, createdAt: 1, updatedAt: 1, turns: [{ question: 'Old question', summary: false, request: request({ id: IDS[1], state: 'completed', text: 'Old answer' }) }] } as AiChatView)
  )
  expect(screen.queryByText('Old question')).toBeNull()
  expect(screen.getByRole('group', { name: 'This conversation' })).toBeTruthy()
})

it('closing while the chat shown last is read lets the next opening read it again', async () => {
  const aiChat = vi.fn(() => new Promise<AiChatView | null>(() => {}))
  window.volplane = { aiChat, aiCancel: vi.fn(async () => readyAi) } as unknown as Bridge
  const view = (open: boolean) => (
    <AskAi open={open} onClose={vi.fn()} ai={ai(readyAi)} accountId="account" threadId="thread" search={null} onOpenSource={vi.fn()} />
  )
  const { rerender } = render(view(true))
  await waitFor(() => expect(aiChat).toHaveBeenCalledOnce())
  rerender(view(false))
  rerender(view(true))
  await waitFor(() => expect(aiChat).toHaveBeenCalledTimes(2))
})

it('a late read for another account never clears the pending restore of the account on screen', async () => {
  const pending: ((value: AiChatView | null) => void)[] = []
  const aiChat = vi.fn(() => new Promise<AiChatView | null>((done) => pending.push(done)))
  window.volplane = { aiChat, aiCancel: vi.fn(async () => readyAi) } as unknown as Bridge
  const view = (open: boolean, accountId: string) => (
    <AskAi open={open} onClose={vi.fn()} ai={ai(readyAi)} accountId={accountId} threadId="thread" search={null} onOpenSource={vi.fn()} />
  )
  const { rerender } = render(view(true, 'work'))
  await waitFor(() => expect(aiChat).toHaveBeenCalledTimes(1))
  rerender(view(true, 'personal'))
  await waitFor(() => expect(aiChat).toHaveBeenCalledTimes(2))
  await act(async () => pending[0]!(null))
  rerender(view(false, 'personal'))
  rerender(view(true, 'personal'))
  await waitFor(() => expect(aiChat).toHaveBeenCalledTimes(3))
})

it('shows the context meter, original history beyond ten turns, manual compaction and its memory without replacing the chat', async () => {
  const turns = Array.from({ length: 13 }, (_, i) => answerTurn(crypto.randomUUID(), 'Question ' + i, 'Answer ' + i))
  const stored: AiChatView = { ...item(CHATS[0]!, 'Long conversation'), turns }
  const usage = { input: 4000, window: 16000, measured: false, outside: 0 }
  turns.at(-1)!.request.contextUsage = usage
  const live = request({ id: IDS[2], compacting: true })
  const generate = vi.fn(async () => ({ ...readyAi, request: live }))
  window.volplane = { aiChat: async () => stored, aiGenerate: generate, aiCancel: vi.fn(async () => readyAi) } as unknown as Bridge
  const { view } = panel()
  const { rerender } = render(view(true, readyAi))
  await userEvent.click(await screen.findByRole('button', { name: /25% context/ }))
  await userEvent.click(screen.getByRole('button', { name: 'Compact conversation' }))
  expect(await screen.findByText('Compacting conversation…')).toBeTruthy()
  expect(generate).toHaveBeenCalledWith(expect.objectContaining({
    ask: expect.objectContaining({ compact: true, history: turns.map(turn => turn.request.id) })
  }))
  rerender(view(true, { ...readyAi, request: { ...live, state: 'completed', compacting: false, compacted: 12, cost: 0.03, memory: 'Keep the dates', contextUsage: usage } }))
  expect(await screen.findByText('Compacted 12 earlier turns')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: /25% context/ }))
  expect(screen.getByText('Cost $0.03')).toBeTruthy()
  expect((screen.getByRole('button', { name: 'Compact conversation' }) as HTMLButtonElement).disabled).toBe(true)
  await userEvent.click(screen.getByText('View memory'))
  expect(screen.getByText('Keep the dates')).toBeTruthy()
  expect(screen.getByText('Question 0')).toBeTruthy()
})

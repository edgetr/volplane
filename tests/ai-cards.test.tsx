import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Ai } from '../src/renderer/Ai'
import { AskAi } from '../src/renderer/AskAi'
import { readyAi } from './ai-bridge-stub'
import { createHash } from 'node:crypto'
import {
  shownPayload,
  type AiChatView,
  type AiEvent,
  type AiProposalEvent,
  type AiRequest,
  type AiSource,
  type AiStatus
} from '../src/shared/ai'
import type { Bridge } from '../src/shared/contracts'
import { SendView } from '../src/shared/sends'
import { ProposalCard } from '../src/renderer/AiCards'
import type { AccountsView } from '../src/shared/accounts'
import { defaultAgentSettings, type AgentsView } from '../src/shared/agents'

// Volplane AI's cards and tool lines in the Ask panel: drawn from main's proposal, answered
// through aiDecide, with ⌘↵ for the focused or newest waiting card and Escape never approving.
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
const CHAT = '7b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10'
const TURN = '8b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10'
const source: AiSource = {
  accountId: 'account',
  threadId: 'thread',
  revision: 'a'.repeat(64),
  messageIds: ['m1'],
  messages: [
    {
      id: 'm1',
      threadId: 'thread',
      from: 'Ali <ali@example.invalid>',
      subject: 'Budget',
      date: 1,
      reason: 'conversation'
    }
  ],
  subject: 'Budget',
  context: { people: [], period: null }
}
const send: AiProposalEvent = {
  type: 'proposal',
  id: 'card-send',
  tool: 'draft_new',
  state: 'pending',
  outcome: null,
  proposal: {
    kind: 'message',
    intent: 'send',
    mode: 'new',
    threadId: null,
    messageId: null,
    from: 'owner@example.invalid',
    to: [{ address: 'g.counterpart@example.invalid', name: '', new: true }],
    cc: [{ address: 'ali@example.invalid', name: 'Ali Kaya', new: false }],
    bcc: [],
    subject: 'Hi',
    body: 'Hi GLA-0003',
    signature: 'Owner',
    quoted: '',
    attachments: [{ name: 'plan.pdf', size: 2048 }],
    draft: null,
    dueAt: null,
    zone: null
  }
}
const threads = Array.from({ length: 5 }, (_, index) => ({
  id: `t${index}`,
  from: `Sender ${index} <s${index}@example.invalid>`,
  subject: `Newsletter ${index}`,
  date: Date.UTC(2026, 8, 1 + index)
}))
const archive: AiProposalEvent = {
  type: 'proposal',
  id: 'card-archive',
  tool: 'bulk_by_query',
  state: 'pending',
  outcome: null,
  proposal: { kind: 'mailbox', action: 'archive', label: null, query: 'newsletter', threads }
}
const request = (events: AiEvent[], overrides: Partial<AiRequest> = {}): AiRequest => ({
  id: TURN,
  provider: 'openrouter',
  model: 'openrouter/free',
  reasoning: 'default',
  source,
  task: 'ask',
  action: null,
  draft: null,
  replies: null,
  citations: { cited: [], invalid: [] },
  state: 'completed',
  text: 'Two cards are ready.',
  responseId: null,
  cost: null,
  error: null,
  startedAt: 1,
  completedAt: 2,
  events,
  tools: 'on',
  ...overrides
})
const stored = (events: AiEvent[], overrides: Partial<AiRequest> = {}): AiChatView => ({
  id: CHAT,
  kind: 'ask',
  threadId: null,
  title: 'Cards',
  createdAt: 1,
  updatedAt: 2,
  turns: [
    {
      question: 'Send a hi and archive the newsletters',
      summary: false,
      request: request(events, overrides)
    }
  ]
})
const ai = (status: AiStatus): Ai => ({ status, setStatus: vi.fn(), setup: vi.fn() })
function open(view: AiChatView, decide = vi.fn(), accounts?: AccountsView) {
  const close = vi.fn()
  window.volplane = {
    aiChat: vi.fn(async () => view),
    aiChats: vi.fn(async () => ({ chats: [], more: false })),
    aiDecide: decide,
    aiCancel: vi.fn(async () => readyAi),
    aiSend: vi.fn(async () => delivered()),
    sends: vi.fn(async () => []),
    ...(accounts ? { accounts: async () => accounts, onAccounts: () => () => {} } : {})
  } as unknown as Bridge
  render(
    <AskAi
      open
      onClose={close}
      ai={ai(readyAi)}
      accountId="account"
      threadId="thread"
      search={null}
      onOpenSource={vi.fn()}
    />
  )
  return { close, decide }
}

it('a send card shows the whole message from main’s fields and sends only on its own click', async () => {
  const user = userEvent.setup()
  const decide = vi.fn(async ({ decision }: { decision: string }) =>
    decision === 'approve'
      ? { ...send, state: 'approved', outcome: { at: 3, draftId: 'draft-1', sendId: 'send-1' } }
      : send
  )
  open(stored([send]), decide)
  const card = await screen.findByRole('region', { name: 'New message' })
  const fields = within(card)
  for (const value of ['owner@example.invalid', 'g.counterpart@example.invalid', '<ali@example.invalid>', 'Hi GLA-0003', 'plan.pdf'])
    expect(fields.getByText(value)).toBeTruthy()
  expect(decide).not.toHaveBeenCalled()
  await user.click(fields.getByRole('button', { name: /Send/ }))
  // The click carries the token of exactly the proposal this card shows.
  await waitFor(() =>
    expect(decide).toHaveBeenCalledWith({
      accountId: 'account',
      chat: CHAT,
      turn: TURN,
      proposal: 'card-send',
      decision: 'approve',
      shown: createHash('sha256').update(shownPayload(send.proposal)).digest('hex')
    })
  )
  // Sent cards follow the send through the Outbox, with its Undo while it waits.
  await waitFor(() => expect(within(card).queryByRole('button', { name: /Send/ })).toBeNull())
  expect(window.volplane.aiSend).toHaveBeenCalledWith({ accountId: 'account', chat: CHAT, turn: TURN, proposal: send.id, action: 'status' })
  expect(window.volplane.sends).not.toHaveBeenCalled()
})

it('Open in composer carries the token of the proposal the card shows', async () => {
  const user = userEvent.setup()
  const decide = vi.fn(async () => send)
  open(stored([send]), decide)
  const card = await screen.findByRole('region', { name: 'New message' })
  await user.click(within(card).getByRole('button', { name: 'Open in composer' }))
  await waitFor(() =>
    expect(decide).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: 'open',
        shown: createHash('sha256').update(shownPayload(send.proposal)).digest('hex')
      })
    )
  )
})

function delivered(overrides: Partial<SendView> = {}): SendView {
  return SendView.parse({
    id: 'send-1', accountId: 'personal-account', draftId: 'draft-1', revision: 1,
    messageId: '<isolated-send@example.invalid>', sha256: 'a'.repeat(64), subject: 'Budget',
    to: 'ali@example.invalid', createdAt: Date.now(), deadline: Date.now() + 10000,
    state: 'delayed', attempts: 0, attemptedAt: null, checkedAt: null,
    providerMessageId: null, providerThreadId: null, threadId: null, archive: 'none',
    archiveOperationId: null, archiveMessageIds: [], draftCleanup: 'none', error: null,
    archiveError: null, cleanupError: null, ...overrides
  })
}

it('keeps cross-account send status, Undo, Check and deliberate retry bound to the source proposal', async () => {
  const user = userEvent.setup()
  let value = delivered()
  const aiSend = vi.fn(async (input: Parameters<Bridge['aiSend']>[0]) => {
    if (input.action === 'undo') value = { ...value, state: 'cancelled' }
    if (input.action === 'retry') value = { ...value, state: 'delayed' }
    return value
  })
  const forbidden = vi.fn(async () => { throw new Error('General target-account RPC is not authorized.') })
  window.volplane = { aiSend, sends: forbidden, drafts: forbidden, cancelSend: forbidden, reconcileSend: forbidden, retrySend: forbidden } as unknown as Bridge
  if (send.proposal.kind !== 'message') throw new Error('Expected a message fixture.')
  const event: AiProposalEvent = {
    ...send, state: 'approved',
    proposal: { ...send.proposal, kind: 'message', accountId: 'personal-account', sourceAccountId: 'account', accountLabel: 'Personal', from: 'personal@example.invalid' },
    outcome: { at: 3, draftId: 'draft-1', sendId: 'send-1' }
  }
  const props = { event, accountId: 'account', chat: CHAT, turn: TURN, actionable: true, onEvent: vi.fn() }
  const rendered = render(<ProposalCard {...props} />)
  const key = { accountId: 'account', chat: CHAT, turn: TURN, proposal: send.id }
  await screen.findByRole('button', { name: 'Undo' })
  expect(aiSend).toHaveBeenCalledWith({ ...key, action: 'status' })
  await user.click(screen.getByRole('button', { name: 'Undo' }))
  await waitFor(() => expect(aiSend).toHaveBeenCalledWith({ ...key, action: 'undo' }))
  expect(await screen.findByText('Send cancelled')).toBeTruthy()
  // A remounted stored card recovers the same send when delivery needs a decision.
  rendered.unmount()
  value = delivered({ state: 'uncertain' })
  render(<ProposalCard {...props} />)
  await user.click(await screen.findByRole('button', { name: /^Check/ }))
  await waitFor(() => expect(aiSend).toHaveBeenCalledWith({ ...key, action: 'check' }))
  await user.click(screen.getByRole('button', { name: 'Send again…' }))
  expect(aiSend.mock.calls.some(([input]) => input.action === 'retry')).toBe(false)
  await user.click(screen.getByRole('button', { name: 'Send again' }))
  await waitFor(() => expect(aiSend).toHaveBeenCalledWith({ ...key, action: 'retry', possibleDuplicate: true }))
  expect(await screen.findByRole('button', { name: 'Undo' })).toBeTruthy()
  expect(forbidden).not.toHaveBeenCalled()
})

it('a card in an answer still being written cannot be approved', async () => {
  const decide = vi.fn()
  open(stored([send], { state: 'cancelled' }), decide)
  const card = await screen.findByRole('region', { name: 'New message' })
  expect((within(card).getByRole('button', { name: /Send/ }) as HTMLButtonElement).disabled).toBe(
    true
  )
  expect(
    (within(card).getByRole('button', { name: 'Discard' }) as HTMLButtonElement).disabled
  ).toBe(true)
})

it('⌘↵ approves the newest waiting card, or the focused one; Escape closes the panel and approves nothing', async () => {
  const user = userEvent.setup()
  const decide = vi.fn(async ({ proposal }: { proposal: string }) => ({
    ...(proposal === archive.id ? archive : send),
    state: 'approved' as const,
    outcome: { at: 3, operations: ['op-1'], draftId: 'draft-1' }
  }))
  const { close } = open(stored([send, archive]), decide)
  await screen.findByRole('region', { name: 'Archive 5 conversations' })
  await user.click(screen.getByRole('textbox', { name: 'Ask AI' }))
  await user.keyboard('{Meta>}{Enter}{/Meta}')
  expect(decide).toHaveBeenCalledOnce()
  expect(decide).toHaveBeenLastCalledWith(
    expect.objectContaining({ proposal: 'card-archive', decision: 'approve' })
  )
  expect(await screen.findByText('Archived 5 conversations')).toBeTruthy()
  const card = screen.getByRole('region', { name: 'New message' })
  card.focus()
  await user.keyboard('{Escape}')
  expect(close).toHaveBeenCalled()
  expect(decide).toHaveBeenCalledOnce()
  card.focus()
  await user.keyboard('{Meta>}{Enter}{/Meta}')
  expect(decide).toHaveBeenLastCalledWith(
    expect.objectContaining({ proposal: 'card-send', decision: 'approve' })
  )
})

it('a bulk card has one Undo for the whole batch', async () => {
  const user = userEvent.setup()
  const decide = vi.fn(async ({ decision }: { decision: string }) =>
    decision === 'undo'
      ? { ...archive, state: 'undone' as const, outcome: { at: 4, operations: ['op-1', 'op-2'] } }
      : { ...archive, state: 'approved' as const, outcome: { at: 3, operations: ['op-1', 'op-2'] } }
  )
  open(stored([archive]), decide)
  const card = await screen.findByRole('region', { name: 'Archive 5 conversations' })
  await user.click(within(card).getByRole('button', { name: /^Archive/ }))
  expect(await within(card).findByText('Archived 5 conversations')).toBeTruthy()
  await user.click(within(card).getByRole('button', { name: 'Undo' }))
  expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ decision: 'undo' }))
  expect(await within(card).findByText('Undone')).toBeTruthy()
})

const twoAccounts: AccountsView = {
  accounts: [
    { account: { id: 'account', email: 'owner@example.invalid', name: 'Owner', provider: 'gmail' }, connection: 'connected', sync: 'idle', notice: null, unread: 0, configured: true, canModify: true },
    { account: { id: 'personal', email: 'personal@example.invalid', name: 'Owner', provider: 'gmail' }, connection: 'connected', sync: 'idle', notice: null, unread: 0, configured: true, canModify: true }
  ], selectedAccountId: 'account', configured: true, connecting: false
}
it('chooses a sender locally and edits all message fields without approving the card', async () => {
  const user = userEvent.setup()
  const event = { ...send, proposal: { ...send.proposal, accountId: 'account' } } as AiProposalEvent
  const decide = vi.fn(async (input) => ({ ...event, editApplied: true, proposal: { ...event.proposal, accountId: input.edit.senderAccountId, from: 'personal@example.invalid', to: [{ address: input.edit.to, name: '', new: true }], subject: input.edit.subject, body: input.edit.body } }))
  open(stored([event]), decide, twoAccounts)
  const card = await screen.findByRole('region', { name: 'New message' })
  await user.click(within(card).getByRole('button', { name: 'Edit message' }))
  expect(document.activeElement).toBe(within(card).getByRole('textbox', { name: 'To' }))
  await user.click(within(card).getByRole('button', { name: 'Cancel' }))
  expect(document.activeElement).toBe(within(card).getByRole('button', { name: 'Edit message' }))
  expect(decide).not.toHaveBeenCalled()
  await user.keyboard('{Enter}')
  expect(document.activeElement).toBe(within(card).getByRole('textbox', { name: 'To' }))
  await user.click(await within(card).findByRole('button', { name: 'From: owner@example.invalid' }))
  const choice = await screen.findByRole('menuitemradio', { name: /personal@example.invalid/ })
  await user.click(choice)
  const to = within(card).getByRole('textbox', { name: 'To' })
  await user.clear(to); await user.type(to, 'edited@example.invalid')
  const subject = within(card).getByRole('textbox', { name: 'Subject' })
  await user.clear(subject); await user.type(subject, 'Edited')
  const body = within(card).getByRole('textbox', { name: 'Message body' })
  await user.clear(body); await user.type(body, 'Written by the user')
  expect((within(card).getByRole('button', { name: /Send/ }) as HTMLButtonElement).disabled).toBe(true)
  await user.click(within(card).getByRole('button', { name: 'Save changes' }))
  await waitFor(() => expect(decide).toHaveBeenCalledWith(expect.objectContaining({ decision: 'edit', edit: expect.objectContaining({ senderAccountId: 'personal', to: 'edited@example.invalid', subject: 'Edited', body: 'Written by the user' }) })))
  expect(decide).toHaveBeenCalledOnce()
  await waitFor(() => expect(within(card).queryByRole('textbox', { name: 'Message body' })).toBeNull())
  expect(document.activeElement).toBe(within(card).getByRole('button', { name: 'Edit message' }))
})

it('preserves unapplied text and warns when a stale editor receives another window’s newer card', async () => {
  const user = userEvent.setup()
  const event = { ...send, proposal: { ...send.proposal, accountId: 'account' } } as AiProposalEvent
  const newer = { ...event, editApplied: false, proposal: { ...event.proposal, body: 'Saved in the other window' } } as AiProposalEvent
  const decide = vi.fn(async () => newer)
  open(stored([event]), decide, twoAccounts)
  const card = await screen.findByRole('region', { name: 'New message' })
  await user.click(within(card).getByRole('button', { name: 'Edit message' }))
  const body = within(card).getByRole('textbox', { name: 'Message body' }) as HTMLTextAreaElement
  await user.clear(body); await user.type(body, 'My unapplied edits')
  await user.click(within(card).getByRole('button', { name: 'Save changes' }))
  await waitFor(() => expect(within(card).getByRole('alert').textContent).toContain('have not been applied'))
  expect(body.value).toBe('My unapplied edits')
  expect(within(card).getByRole('button', { name: 'Save changes' })).toBeTruthy()
  expect(decide).toHaveBeenCalledOnce()
})

it('keeps the original edit token across a live card refresh until a conflict is explicitly resolved', async () => {
  const user = userEvent.setup()
  const event = { ...send, proposal: { ...send.proposal, accountId: 'account' } } as AiProposalEvent
  const newer = { ...event, proposal: { ...event.proposal, subject: 'Changed elsewhere', body: 'Newer saved text' } } as AiProposalEvent
  window.volplane = { accounts: async () => twoAccounts, onAccounts: () => () => {}, aiDecide: vi.fn(async () => ({ ...newer, editApplied: false })) } as unknown as Bridge
  const props = { accountId: 'account', chat: CHAT, turn: TURN, actionable: true, onEvent: vi.fn() }
  const view = render(<ProposalCard {...props} event={event} />)
  await user.click(screen.getByRole('button', { name: 'Edit message' }))
  const body = screen.getByRole('textbox', { name: 'Message body' }) as HTMLTextAreaElement
  await user.clear(body); await user.type(body, 'Local text')
  view.rerender(<ProposalCard {...props} event={newer} />)
  await user.click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() => expect(window.volplane.aiDecide).toHaveBeenCalledWith(expect.objectContaining({ decision: 'edit', shown: createHash('sha256').update(shownPayload(event.proposal)).digest('hex') })))
  expect(body.value).toBe('Local text')
  expect(screen.getByRole('alert').textContent).toContain('have not been applied')
})

it('allows saving a body correction when only Bcc contains a recipient', async () => {
  const user = userEvent.setup()
  const proposal = send.proposal
  if (proposal.kind !== 'message') throw Error('Expected message')
  const event: AiProposalEvent = { ...send, proposal: { ...proposal, accountId: 'account', to: [], cc: [], bcc: [{ address: 'g.counterpart@example.invalid', name: '', new: false }] } }
  const decide = vi.fn(async () => ({ ...event, editApplied: true }))
  open(stored([event]), decide, twoAccounts)
  await user.click(await screen.findByRole('button', { name: 'Edit message' }))
  expect((screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled).toBe(false)
  await user.click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() => expect(decide).toHaveBeenCalledWith(expect.objectContaining({ edit: expect.objectContaining({ to: '', cc: '', bcc: 'g.counterpart@example.invalid' }) })))
})

it('passes the From dropdown choice as an account ID while keeping the question free of sender text', async () => {
  const user = userEvent.setup()
  open(stored([]), vi.fn(), twoAccounts)
  const generate = vi.fn(async () => ({ ...readyAi, request: request([]) }))
  window.volplane.aiGenerate = generate
  // From starts on the mailbox on screen; another account is one choice away.
  await user.click(await screen.findByRole('button', { name: 'From: owner@example.invalid' }))
  await user.click(await screen.findByRole('menuitemradio', { name: /personal@example.invalid/ }))
  const input = screen.getByRole('textbox', { name: 'Ask AI' })
  await user.type(input, 'Send a hello to edited@example.invalid{Enter}')
  await waitFor(() => expect(generate).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'Send a hello to edited@example.invalid', ask: expect.objectContaining({ accountId: 'account', senderAccountId: 'personal' }) })))
})

it('a coding card runs with no project, lists what goes along with Remove, and starts with what the user kept', async () => {
  const user = userEvent.setup()
  const proposal = {
    kind: 'agent' as const,
    agent: 'codex' as const,
    project: null,
    newProject: null,
    task: 'Check whether the invoice is ready to submit.',
    threadId: 'thread',
    subject: 'Invoice',
    access: 'workspace' as const,
    resume: null,
    context: { conversation: true, summary: false, chat: true },
    attachments: [
      { messageId: 'm1', id: '2', name: 'invoice.pdf', size: 2048 },
      { messageId: 'm1', id: '3', name: 'logo.png', size: 512 }
    ]
  }
  const event: AiProposalEvent = { type: 'proposal', id: 'card-agent', tool: 'start_coding_task', state: 'pending', outcome: null, proposal }
  const settings = defaultAgentSettings()
  settings.agents.codex.enabled = true
  settings.projects = [{ path: '/work/app', name: 'App', agents: ['codex'] }]
  const view: AgentsView = { installs: { claude: null, codex: { agent: 'codex', path: '/bin/codex', version: '1.0.0' } }, settings, discovered: [], tasks: [] }
  const decide = vi.fn(async (input: { decision: string; agentEdit?: { attachments: string[]; context: object } }) =>
    input.decision === 'edit'
      ? { ...event, editApplied: true, proposal: { ...proposal, context: input.agentEdit!.context, attachments: [proposal.attachments[0]!] } }
      : { ...event, state: 'approved', outcome: { at: 1, run: { id: 'run', state: 'running', summary: '', error: null } } })
  window.volplane = { agents: vi.fn(async () => view), onAgents: () => () => {}, aiDecide: decide } as unknown as Bridge
  render(<ProposalCard accountId="account" chat={CHAT} turn={TURN} actionable onEvent={vi.fn()} event={event} />)
  // No project is a choice of its own, chosen when the model named none, and Start needs nothing more.
  const option = await screen.findByRole('option', { name: 'No project (a folder of its own)' })
  expect((option as HTMLOptionElement).selected).toBe(true)
  const start = screen.getByRole('button', { name: /Start/ }) as HTMLButtonElement
  expect(start.disabled).toBe(false)
  const along = screen.getByRole('list', { name: 'Goes along' })
  expect(within(along).getAllByRole('listitem')).toHaveLength(4)
  expect(within(along).getByText('“Invoice”')).toBeTruthy()
  expect(within(along).getByText('2 KB')).toBeTruthy()
  await user.click(within(along).getByRole('button', { name: 'Remove This chat' }))
  await user.click(within(along).getByRole('button', { name: 'Remove logo.png' }))
  expect(within(along).getAllByRole('listitem')).toHaveLength(2)
  await user.click(start)
  await waitFor(() => expect(decide).toHaveBeenCalledTimes(2))
  expect(decide.mock.calls[0]![0]).toMatchObject({
    decision: 'edit',
    agentEdit: { project: null, newProject: null, attachments: ['m1/2'], context: { conversation: true, summary: false, chat: false } }
  })
  expect(decide.mock.calls[1]![0]).toMatchObject({ decision: 'approve' })
})

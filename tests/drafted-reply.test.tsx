import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { DraftedReply } from '../src/renderer/Ai'
import type { AiChatView, AiProposalEvent } from '../src/shared/ai'
import type { Bridge } from '../src/shared/contracts'

afterEach(cleanup)

// A drafted reply's chat, with its Save draft card for message m1. Synthetic.
const card: AiProposalEvent = {
  type: 'proposal',
  id: 'card',
  tool: 'draft_reply',
  state: 'pending',
  outcome: null,
  proposal: {
    kind: 'message', intent: 'draft', mode: 'reply', threadId: 't1', messageId: 'm1', from: 'owner@example.invalid',
    to: [{ address: 'ali@example.invalid', name: 'Ali', new: false }], cc: [], bcc: [], subject: 'Re: Plan',
    body: 'Friday works.', signature: '', quoted: '', attachments: [], draft: null, dueAt: null, zone: null
  }
}
const view: AiChatView = {
  id: '6f0c1a7e-2b3d-4c5e-8f9a-0b1c2d3e4f5b', kind: 'ask', threadId: null, title: 'Reply: Plan', createdAt: 1, updatedAt: 1,
  turns: [{
    question: 'Draft a reply', summary: false,
    request: {
      id: '6f0c1a7e-2b3d-4c5e-8f9a-0b1c2d3e4f5c', provider: 'openrouter', model: 'm', reasoning: 'default', source: null,
      task: 'ask', action: null, draft: null, replies: null, citations: null, state: 'completed', text: 'Asks about Friday.',
      responseId: null, cost: null, error: null, startedAt: 1, completedAt: 2, events: [card]
    }
  }]
}

it('a drafted reply being approved stays on screen until main answers, then shows the result', async () => {
  let finish: (event: AiProposalEvent) => void = () => {}
  window.volplane = {
    aiAutoDraft: vi.fn(async () => view),
    aiDecide: vi.fn(() => new Promise<AiProposalEvent>((resolve) => (finish = resolve))),
    accounts: async () => ({ accounts: [], selectedAccountId: null }),
    onAccounts: () => () => {}
  } as unknown as Bridge
  const props = { accountId: 'a', threadId: 't1', latest: 'm1', onContinue: () => {} }
  const { rerender } = render(<DraftedReply {...props} waiting />)
  await userEvent.click(await screen.findByRole('button', { name: /Save draft/ }))
  // Main marks the card approving and stops listing the draft as waiting before it answers, and a
  // newer message arrives meanwhile.
  rerender(<DraftedReply {...props} waiting={false} />)
  rerender(<DraftedReply {...props} latest="m2" waiting={false} />)
  expect(screen.getByRole('region', { name: 'Drafted reply' })).toBeTruthy()
  await act(async () => finish({ ...card, state: 'approved', outcome: { at: 3, draftId: 'd1' } }))
  expect(screen.getByText('Saved to Drafts')).toBeTruthy()
  // Acted on, it stays however the conversation goes on.
  rerender(<DraftedReply {...props} latest="m3" waiting={false} />)
  expect(screen.getByText('Saved to Drafts')).toBeTruthy()
})

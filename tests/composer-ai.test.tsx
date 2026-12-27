import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Ai } from '../src/renderer/Ai'
import { Composer } from '../src/renderer/Composer'
import { disconnectedAi } from './ai-bridge-stub'
import type { AiRequest, AiSource, AiStatus } from '../src/shared/ai'
import type { Bridge, Status } from '../src/shared/contracts'
import { DraftView } from '../src/shared/drafts'

// Quoted third-party mail must never be sent to the model as the user's text, and applying a
// result must replace only the user's own writing, keeping the quote and signature.
afterEach(cleanup)
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
document.elementFromPoint = () => null
const source: AiSource = { accountId: 'account', threadId: 'thread', revision: 'a'.repeat(64), messageIds: ['m1'], messages: [], subject: 's', context: null }
const ready: AiStatus = { ...disconnectedAi, connection: 'connected', provider: 'openrouter', selectedModel: 'model-one', modelState: 'ready', models: [{ slug: 'model-one', name: 'Model One' }] }
const request = (value: Partial<AiRequest>): AiRequest => ({ id: '0b6a3f5e-6c1b-4f3a-9a52-5c1f2b9d7a10', provider: 'openrouter', model: 'model-one', reasoning: 'default', source, task: 'write', action: 'shorten', draft: null, replies: null, citations: null, state: 'streaming', text: '', responseId: null, cost: null, error: null, startedAt: 10, completedAt: null, ...value })
const mailStatus = { connection: 'connected', configured: true, account: { id: 'account', email: 'o@example.invalid', name: 'O' }, sync: 'idle', notice: null, lastSync: 1, hasMore: false, cachedCount: 0, canModify: true } as Status
const draft = (html: string, text: string, format: 'rich' | 'plain', signatureContentId: string | null = null) =>
  DraftView.parse({ id: 'ai_draft', accountId: 'account', mode: 'reply', threadId: 'thread', inReplyTo: '', references: '', messageId: '<ai@invalid>', version: 0, revision: 0, signatureContentId,
    fields: { from: 'o@example.invalid', to: 'p@example.invalid', cc: '', bcc: '', subject: 'Re: x', html, text, format, attachments: [] },
    updatedAt: 1, providerDraftId: null, providerMessageId: null, syncedRevision: null, state: 'local', error: null, recoveries: [] })

async function shorten(initial: DraftView, action: 'Apply' | 'Discard' = 'Apply') {
  const generate = vi.fn(async () => ({ ...ready, request: request({}) }))
  window.volplane = {
    schedules: async () => [], sends: async () => [], contacts: async () => [],
    onDraft: () => () => {}, onCloseDraft: () => () => {}, onComposerCloseCancelled: () => () => {},
    saveDraft: vi.fn(async (input: { fields: DraftView['fields'] }) => ({ ...initial, fields: input.fields })),
    workflow: vi.fn(async () => ({ state: { contents: [{ id: 'sig', text: 'Best,\nEge' }] } })),
    aiSource: vi.fn(async () => source),
    aiGenerate: generate
  } as unknown as Bridge
  const ai: Ai = { status: ready, setStatus: vi.fn(), setup: vi.fn() }
  const view = (status: AiStatus) => <Composer initial={initial} status={mailStatus} popup={false} onClose={() => {}} ai={{ ...ai, status }} />
  const result = render(view(ready))
  await new Promise((resolve) => setTimeout(resolve, 0))
  await userEvent.click(screen.getByRole('button', { name: 'Write with AI' }))
  await userEvent.click(screen.getByRole('menuitem', { name: 'Shorten' }))
  await waitFor(() => expect(generate).toHaveBeenCalled())
  const sent = (generate.mock.calls[0] as unknown as [{ draft: { text: string } }])[0].draft.text
  result.rerender(view({ ...ready, request: request({ state: 'completed', text: 'AI words' }) }))
  const suggestion = screen.getByRole('region', { name: 'AI suggestion' })
  const button = within(suggestion).getByRole('button', { name: action })
  if (action === 'Discard') {
    button.focus()
    await userEvent.keyboard('{Enter}')
  } else await userEvent.click(button)
  return { sent, container: result.container }
}

it('discarding a suggestion returns to the original writing without changing it', async () => {
  const { container } = await shorten(draft('', 'Mine', 'plain'), 'Discard')
  const body = container.querySelector<HTMLTextAreaElement>('textarea.plain-editor')!
  expect(document.activeElement).toBe(body)
  expect(body.value).toBe('Mine')
})

it('rich reply sends and replaces only the text above the quote', async () => {
  const { sent, container } = await shorten(draft('<p>Mine</p><p></p><blockquote><p>Quoted third party</p></blockquote>', '', 'rich'))
  expect(sent).toBe('Mine')
  const html = container.querySelector('.ProseMirror')!.innerHTML
  expect(html).toContain('AI words')
  expect(html).not.toContain('Mine')
  expect(html).toContain('<blockquote><p>Quoted third party</p></blockquote>')
})

it('plain reply keeps its marked quote out of the request and after Apply', async () => {
  const { sent, container } = await shorten(draft('', 'Mine\n\nPeer <p@example.invalid> wrote:\n> Quoted third party', 'plain'))
  expect(sent).toBe('Mine')
  await waitFor(() =>
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('AI words\n\nPeer <p@example.invalid> wrote:\n> Quoted third party')
  )
})

it('a line-break signature stays out of the request and survives Apply', async () => {
  const { sent, container } = await shorten(draft('<p>Mine</p><p>Best,<br>Ege</p><p></p><blockquote><p>Q</p></blockquote>', '', 'rich', 'sig'))
  expect(sent).toBe('Mine')
  const html = container.querySelector('.ProseMirror')!.innerHTML
  expect(html).toContain('Best,<br>Ege')
  expect(html).toContain('<blockquote><p>Q</p></blockquote>')
})

it('quoted text keeps one "> " line per original line and nests deeper quotes', async () => {
  const save = vi.fn(async (input: { fields: DraftView['fields'] }) => ({ ...initial, fields: input.fields }))
  const initial = draft('<p>Mine</p><blockquote><p>line one<br>line two</p><blockquote><p>inner</p></blockquote></blockquote>', '', 'rich')
  window.volplane = {
    schedules: async () => [], sends: async () => [], contacts: async () => [],
    onDraft: () => () => {}, onCloseDraft: () => () => {}, onComposerCloseCancelled: () => () => {},
    saveDraft: save, workflow: vi.fn(async () => ({ state: { contents: [] } }))
  } as unknown as Bridge
  const { container } = render(<Composer initial={initial} status={mailStatus} popup={false} onClose={() => {}} ai={{ status: ready, setStatus: vi.fn(), setup: vi.fn() }} />)
  await userEvent.click(container.querySelector('.ProseMirror p')!)
  await userEvent.keyboard('!')
  await waitFor(() => expect(save).toHaveBeenCalled())
  const text = (save.mock.calls.at(-1) as unknown as [{ fields: { text: string } }])[0].fields.text
  expect(text).toContain('> line one\n> line two\n> > inner')
})

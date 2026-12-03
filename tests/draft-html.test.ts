// @vitest-environment node
// Supplemental, synthetic drafts. Draft and snippet HTML reaches a window only once main's probe
// window prepared it (src/main/draft-html.ts); what it calls heavy is handed over as its text.
import { expect, it, vi } from 'vitest'
import { DraftView } from '../src/shared/drafts'
import { defaultWorkflow } from '../src/shared/workflow'

const answers = vi.hoisted(() => ({ probeBody: vi.fn(async (_html: string): Promise<'ok' | 'heavy' | 'unknown'> => 'ok') }))
vi.mock('../src/main/probe', () => answers)
const { passedDraft, passedResult } = await import('../src/main/draft-html')
const { heavyText } = await import('../src/main/mail/drafts')

const quote = `<p></p><blockquote>${'<p>Quoted line</p>'.repeat(250)}</blockquote>`
const view = DraftView.parse({
  id: 'draft',
  accountId: 'account',
  mode: 'reply',
  threadId: null,
  inReplyTo: '',
  references: '',
  messageId: '<draft@invalid>',
  version: 3,
  revision: 2,
  fields: { from: 'owner@example.invalid', to: 'peer@example.invalid', cc: '', bcc: '', subject: 'Re: x', html: quote, text: '> Quoted line', format: 'rich', attachments: [] },
  made: { from: 'owner@example.invalid', to: 'peer@example.invalid', cc: '', bcc: '', subject: 'Re: x', html: quote, text: '> Quoted line', format: 'rich', attachments: [] },
  updatedAt: 1,
  providerDraftId: null,
  providerMessageId: null,
  syncedRevision: null,
  state: 'local',
  error: null,
  recoveries: []
})

it('hands a draft over as it is once its HTML passed', async () => {
  answers.probeBody.mockImplementation(async () => 'ok')
  expect(await passedDraft(view)).toEqual(view)
})

it('hands a heavy draft over with its HTML as text, the same in what it was made as, its revision unchanged', async () => {
  answers.probeBody.mockImplementation(async () => 'heavy')
  const passed = await passedDraft(view)
  expect(passed.fields.html).toBe(heavyText(quote))
  expect(passed.fields.html).toContain('Quoted line')
  expect(passed.made?.html).toBe(passed.fields.html)
  expect(passed.revision).toBe(view.revision)
  expect(passed.version).toBe(view.version)
  expect(passed.state).toBe('local')
})

it('asks once more when a run said nothing, then hands it over as text rather than unchecked', async () => {
  answers.probeBody.mockReset()
  answers.probeBody.mockImplementationOnce(async () => 'unknown').mockImplementationOnce(async () => 'ok')
  expect((await passedDraft(view)).fields.html).toBe(quote)
  answers.probeBody.mockImplementation(async () => 'unknown')
  expect((await passedDraft(view)).fields.html).toBe(heavyText(quote))
})

it('passes the drafts and snippets every IPC result carries', async () => {
  answers.probeBody.mockReset()
  answers.probeBody.mockImplementation(async () => 'heavy')
  const listed = (await passedResult('drafts', [view], {})) as DraftView[]
  expect(listed[0]!.fields.html).toBe(heavyText(quote))
  const state = { ...defaultWorkflow(), contents: [{ id: 'snippet', title: 'Long', html: quote, text: 'x', files: [], updatedAt: 1, kind: 'snippet' as const, from: '', newMessage: true, reply: true, forward: true }] }
  const workflow = (await passedResult('workflow', { state, splits: [] }, {})) as { state: typeof state }
  expect(workflow.state.contents[0]!.html).toBe(heavyText(quote))
})

it('hands back a body the window wrote as written, through main’s cleaning, on the save and later, whatever the probe would say', async () => {
  const { cleanDraftHtml } = await import('../src/main/mail/drafts')
  // As the composer's editor writes a body: <br>, &nbsp; and a link the cleaner rewrites.
  const sent = `<p>Hi there<br>line two <a target="_blank" rel="noopener noreferrer nofollow" href="https://example.invalid/x">link</a> a&nbsp;b</p><blockquote>${'<p>Quoted <strong>line</strong></p>'.repeat(120)}</blockquote>`
  const stored = cleanDraftHtml(sent)
  expect(stored).not.toBe(sent)
  answers.probeBody.mockReset()
  answers.probeBody.mockImplementation(async () => 'heavy')
  const own = { ...view, id: 'own', made: undefined, fields: { ...view.fields, html: stored } }
  const saved = (await passedResult('saveDraft', own, { accountId: 'account', id: 'own', revision: 2, fields: { ...view.fields, html: sent } })) as DraftView
  expect(saved.fields.html).toBe(stored)
  // An upload or check later hands back the same stored body.
  answers.probeBody.mockImplementation(async () => 'unknown')
  expect(((await passedResult('uploadDraft', own, { accountId: 'account', id: 'own' })) as DraftView).fields.html).toBe(stored)
  expect(answers.probeBody).not.toHaveBeenCalled()
  // A body main changed (a snippet inserted) is another string: it is probed.
  const inserted = { ...own, fields: { ...own.fields, html: `<p>Inserted snippet</p>${stored}` } }
  answers.probeBody.mockImplementation(async () => 'ok')
  expect(((await passedResult('insertContent', inserted, { accountId: 'account', id: 'own' })) as DraftView).fields.html).toBe(inserted.fields.html)
  expect(answers.probeBody).toHaveBeenCalledTimes(1)
})

it('gives the same HTML one answer within a result, so a reply and what it was made as never part', async () => {
  answers.probeBody.mockReset()
  // The first run says nothing and the next calls it heavy: both copies get that one answer.
  answers.probeBody.mockImplementationOnce(async () => 'unknown').mockImplementation(async () => 'ok')
  const withRecovery = { ...view, id: 'memo', recoveries: [{ id: 'r', kind: 'window' as const, createdAt: 1, fields: view.fields, providerMessageId: null, hasOriginal: false }] }
  const passed = await passedDraft(withRecovery)
  expect(passed.made?.html).toBe(passed.fields.html)
  expect(passed.recoveries[0]!.fields.html).toBe(passed.fields.html)
  expect(answers.probeBody).toHaveBeenCalledTimes(2)
})

it('covers every method whose result carries draft or snippet HTML', async () => {
  const { results } = await import('../src/shared/contracts')
  const { WorkflowState } = await import('../src/shared/workflow')
  const gate = await import('../src/main/draft-html')
  // A result is found by what it is declared as: a method added later with one of these shapes
  // must be named in the gate, or its HTML would reach a window unprepared.
  const carries = (schema: unknown, wanted: unknown, seen = new Set<unknown>()): boolean => {
    if (schema === wanted) return true
    if (!schema || typeof schema !== 'object' || seen.has(schema)) return false
    seen.add(schema)
    // Through optional, nullable, default, pipe, lazy and refined wrappers, arrays, records, unions
    // and objects alike: whatever the result declares inside.
    const def = (schema as { _zod?: { def?: Record<string, unknown> } })._zod?.def ?? {}
    const inner = [def.innerType, def.element, def.valueType, def.in, def.out, ...(Array.isArray(def.options) ? def.options : []),
      ...(typeof def.getter === 'function' ? [(def.getter as () => unknown)()] : []),
      ...Object.values((def.shape as Record<string, unknown> | undefined) ?? {})]
    return inner.some((value) => carries(value, wanted, seen))
  }
  const named = new Set([...gate.DRAFT_RESULTS, ...gate.DRAFT_LISTS, ...gate.WORKFLOW_RESULTS, ...gate.WITH_WORKFLOW])
  const carrying = Object.entries(results)
    .filter(([, schema]) => carries(schema, DraftView) || carries(schema, WorkflowState))
    .map(([method]) => method)
  expect(carrying.length).toBeGreaterThan(20)
  expect(carrying.filter((method) => !named.has(method))).toEqual([])
})

import type { DraftView } from '../shared/drafts'
import type { WorkflowState } from '../shared/workflow'
import { cleanDraftHtml, heavyText } from './mail/drafts'
import { probeBody } from './probe'

// Draft HTML (a draft's body, the version it was made as, its recovery versions) and the snippets
// and signatures the settings editors open reach a window only once the probe window has prepared
// them (probe.ts): a composer never holds a body it may not prepare, so nothing typed can stand in
// for one. HTML the probe calls heavy is handed over as its text (`heavyText`, the form main uses for
// HTML too heavy for its own parser), so a quote survives as text. Only the view changes: what is
// stored stays as it is, with its revision, until the user's own save writes what they saw. The
// body a window's own editor wrote is never probed (`written`).
async function passed(html: string) {
  let answer = await probeBody(html)
  // A run that said nothing of it (the window didn't load, or was closed under it) once more.
  if (answer === 'unknown') answer = await probeBody(html)
  // Within what a draft's body may hold (DraftFields), which escaped text can pass where its HTML didn't.
  return answer === 'ok' ? html : heavyText(html).slice(0, 1_000_000)
}
// One answer for each distinct HTML a result carries, so the same body never comes back in two
// forms (a reply's body and the version it was made as compare equal as they were).
function passing(trusted: ReadonlySet<string>) {
  const answers = new Map<string, Promise<string>>()
  return (html: string) => {
    if (!html || trusted.has(html)) return Promise.resolve(html)
    let answer = answers.get(html)
    if (!answer) answers.set(html, (answer = passed(html)))
    return answer
  }
}

// The body each draft's window last wrote (as it sent it, and as main cleaned it to store): HTML the
// window's own editor made, which comes back as written, whatever the probe would say of it: a
// user's own draft is never flattened to text by a save, an upload or a check. A body main changed
// (a snippet or signature inserted, a quote added, Gmail's copy) is another string, and is probed.
const written = new Map<string, Set<string>>()
const draftKey = (view: { accountId: string; id: string }) => `${view.accountId}\u0000${view.id}`
function wrote(input: unknown) {
  const edit = input as { accountId?: unknown; id?: unknown; fields?: { html?: unknown } } | null
  const html = edit?.fields?.html
  if (typeof edit?.accountId !== 'string' || typeof edit.id !== 'string' || typeof html !== 'string') return
  const key = draftKey({ accountId: edit.accountId, id: edit.id })
  written.delete(key)
  written.set(key, new Set([html, cleanDraftHtml(html)]))
  if (written.size > 200) written.delete(written.keys().next().value!)
}

// `trusted`: HTML the window itself wrote.
export async function passedDraft(view: DraftView, trusted: ReadonlySet<string> = written.get(draftKey(view)) ?? new Set()): Promise<DraftView> {
  const pass = passing(trusted)
  const fields = { ...view.fields, html: await pass(view.fields.html) }
  const made = view.made && { ...view.made, html: await pass(view.made.html) }
  const recoveries = await Promise.all(
    view.recoveries.map(async (recovery) => ({ ...recovery, fields: { ...recovery.fields, html: await pass(recovery.fields.html) } }))
  )
  return { ...view, fields, ...(made ? { made } : {}), recoveries }
}

export async function passedWorkflow(state: WorkflowState): Promise<WorkflowState> {
  const pass = passing(new Set())
  const contents = await Promise.all(state.contents.map(async (content) => ({ ...content, html: await pass(content.html) })))
  return { ...state, contents }
}

// The results of IPC methods that carry draft or snippet HTML, passed.
export const DRAFT_RESULTS = new Set(['insertContent', 'includeDraftAttachments', 'showDraft', 'draft', 'createDraft', 'saveDraft', 'uploadDraft', 'checkDraft', 'discardDraft', 'resolveDraft', 'recoverDraftEdit', 'attachDraft', 'inlineDraft', 'dropDraft'])
export const DRAFT_LISTS = new Set(['drafts', 'adoptDrafts'])
export const WORKFLOW_RESULTS = new Set(['saveAutomation', 'saveSplits', 'correctSplit', 'restoreNoiseFeedback', 'assignSplit', 'saveContent', 'deleteContent', 'contentFromDraft', 'selectSignature'])
export const WITH_WORKFLOW = new Set(['workflow', 'forgetNoiseFeedback'])
export async function passedResult(method: string, value: unknown, input: unknown): Promise<unknown> {
  if (!value || typeof value !== 'object') return value
  // A save sends the body the window's editor wrote: it comes back as written, then and later.
  if (method === 'saveDraft') wrote(input)
  if (DRAFT_RESULTS.has(method)) return passedDraft(value as DraftView)
  if (DRAFT_LISTS.has(method)) return Promise.all((value as DraftView[]).map((view) => passedDraft(view)))
  if (WORKFLOW_RESULTS.has(method)) return passedWorkflow(value as WorkflowState)
  if (WITH_WORKFLOW.has(method)) return { ...value, state: await passedWorkflow((value as { state: WorkflowState }).state) }
  return value
}

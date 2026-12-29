import { Plugin, PluginKey } from '@tiptap/pm/state'
import type { Editor } from '@tiptap/react'
import { afterEach, it, expect, vi } from 'vitest'
import { render, act, cleanup } from '@testing-library/react'
import { copiedTasks } from './sayzen-fixture'
import { Composer } from '../src/renderer/Composer'
import { DraftView, type DraftView as View } from '../src/shared/drafts'
import type { Bridge, Status } from '../src/shared/contracts'
import type { UiCommand } from '../src/shared/commands'

// A check that fails before its own cleanup must not leave its editor for the next one to read.
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const draft = (id: string, fields: Partial<View['fields']>) =>
  DraftView.parse({
    id,
    accountId: 'account',
    mode: 'new',
    threadId: null,
    inReplyTo: '',
    references: '',
    messageId: `<${id}@invalid>`,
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
const status = (connected: boolean) =>
  ({
    connection: connected ? 'connected' : 'disconnected',
    configured: true,
    account: { id: 'account', email: 'owner@example.invalid', name: 'Boundary' },
    sync: 'idle',
    notice: null,
    lastSync: 1,
    hasMore: false,
    cachedCount: 0,
    canModify: connected
  }) as Status
// Supplemental, synthetic drafts. Main hands a window draft HTML only once its probe window has
// prepared it (src/main/draft-html.ts), so the composer takes every body it is given as it is: what
// is typed into a reply to long mail is saved and sent at once, a body main changes goes in at once,
// and HTML pasted from elsewhere that the window doesn't know goes in as its text.
const quote = (tag: string) => `<p></p><blockquote>${`<p>Quoted line ${tag}</p>`.repeat(250)}</blockquote>`
const typeInto = async (text: string) => {
  const editor = (document.querySelector('.compose-editor') as unknown as { editor: { commands: { insertContent(text: string): void } } }).editor
  await act(async () => editor.commands.insertContent(text))
}
function mount(view: View, probeBody = vi.fn((_input: { html: string }) => new Promise<'ok' | 'heavy'>(() => {}))) {
  const save = vi.fn(async (input: { fields: View['fields']; revision: number }) => ({ ...view, version: input.revision + 1, revision: input.revision + 1, fields: input.fields }))
  const queueSend = vi.fn(async () => ({}))
  const releaseComposer = vi.fn(async () => null)
  const listeners: ((value: View) => void)[] = []
  let commands: UiCommand[] = []
  window.volplane = {
    schedules: async () => [],
    sends: async () => [],
    // As the real bridge: a composer that subscribes again (its editor made) drops its earlier listener.
    onDraft: (listener: (value: View) => void) => {
      listeners.push(listener)
      return () => void listeners.splice(listeners.indexOf(listener) >>> 0, 1)
    },
    onComposerCloseCancelled: () => () => {},
    onCloseDraft: () => () => {},
    saveDraft: save,
    probeBody,
    queueSend,
    releaseComposer,
    discardDraft: async () => view
  } as unknown as Bridge
  render(<Composer initial={view} status={status(true)} popup={false} onClose={() => {}} onCommands={(value) => (commands = value)} />)
  return {
    probeBody,
    save,
    queueSend,
    releaseComposer,
    push: (value: View) => act(async () => listeners.forEach((listener) => listener(value))),
    run: (id: string) => act(async () => commands.find((command) => command.id === id)?.execute())
  }
}
const editorText = () => document.querySelector('.compose-editor')?.textContent ?? ''

it('saves and sends what is typed at once into a reply to long mail, quote and all, asking main nothing', async () => {
  const view = { ...draft('reply-send', { to: 'peer@example.invalid', subject: 'Re: notes', html: quote('a'), text: '> Quoted line a' }), mode: 'reply' as const }
  const c = mount(view)
  await act(async () => {})
  expect(editorText()).toContain('Quoted line a')
  await typeInto('Thanks, see you Monday')
  await c.run('send')
  await vi.waitFor(() => expect(c.queueSend).toHaveBeenCalled(), { timeout: 5000 })
  const saved = c.save.mock.calls.at(-1)![0]
  expect(saved.fields.html).toContain('Thanks, see you Monday')
  expect(saved.fields.html).toContain('Quoted line a')
  expect(c.queueSend).toHaveBeenCalledWith(expect.objectContaining({ revision: saved.revision + 1 }))
  expect(c.probeBody).not.toHaveBeenCalled()
  cleanup()
})

it('saves what is typed into a reply to long mail when it closes at once', async () => {
  const view = { ...draft('reply-close', { to: 'peer@example.invalid', subject: 'Re: notes', html: quote('b'), text: '> Quoted line b' }), mode: 'reply' as const }
  const c = mount(view)
  await act(async () => {})
  await typeInto('Short answer')
  await c.run('close')
  await vi.waitFor(() => expect(c.releaseComposer).toHaveBeenCalled(), { timeout: 5000 })
  expect(c.save).toHaveBeenCalled()
  expect(c.save.mock.calls.at(-1)![0].fields.html).toContain('Short answer')
  expect(c.save.mock.calls.at(-1)![0].fields.html).toContain('Quoted line b')
  expect(c.releaseComposer).toHaveBeenCalled()
  cleanup()
})

it('puts a body main changes into the editor at once, so what is typed next is saved with it', async () => {
  const view = draft('snippet', { to: 'peer@example.invalid', subject: 'Notes', html: quote('c'), text: '> Quoted line c' })
  const c = mount(view)
  await act(async () => {})
  await vi.waitFor(() => expect(editorText()).toContain('Quoted line c'), { timeout: 5000 })
  // Main inserted a snippet (or a signature, a resolved version, Gmail's copy).
  await c.push({ ...view, version: 1, revision: 1, fields: { ...view.fields, html: `<p>Inserted snippet</p>${quote('c')}` } })
  // The editor takes main's body on its next update, which a loaded machine can run a little later.
  await vi.waitFor(() => expect(editorText()).toContain('Inserted snippet'), { timeout: 5000 })
  await typeInto('typed')
  // Once the autosave has run.
  await vi.waitFor(() => expect(c.save).toHaveBeenCalled(), { timeout: 5000 })
  const saved = c.save.mock.calls.at(-1)![0]
  expect(saved.revision).toBe(1)
  expect(saved.fields.html).toContain('Inserted snippet')
  expect(saved.fields.html).toContain('typed')
  expect(c.probeBody).not.toHaveBeenCalled()
  cleanup()
})

it('takes a body main changes after the editor was focused, which tidies a quote but is no edit', async () => {
  const view = draft('focused', { to: 'peer@example.invalid', subject: 'Notes', html: quote('d'), text: '> Quoted line d' })
  const c = mount(view)
  await act(async () => {})
  await vi.waitFor(() => expect(editorText()).toContain('Quoted line d'), { timeout: 5000 })
  // Focusing adds the empty line the editor keeps after a quote: no save, and main's next body goes in.
  await act(async () => void editorOf().commands.focus())
  await c.push({ ...view, version: 1, revision: 1, fields: { ...view.fields, html: `<p>Signature added</p>${quote('d')}` } })
  await vi.waitFor(() => expect(editorText()).toContain('Signature added'), { timeout: 5000 })
  expect(c.save).not.toHaveBeenCalled()
})

it('keeps a quote main handed over as text (its HTML too heavy) when the reply is typed and saved', async () => {
  // What main hands over for a quote its probe window called heavy: the quote's text (heavyText).
  const asText = `<p></p><blockquote><p>${Array.from({ length: 250 }, (_, at) => `Quoted line ${at}`).join('<br>')}</p></blockquote>`
  const view = { ...draft('heavy', { to: 'peer@example.invalid', subject: 'Re: notes', html: asText, text: '> Quoted line 0' }), mode: 'reply' as const }
  const c = mount(view)
  await act(async () => {})
  expect(editorText()).toContain('Quoted line 249')
  await typeInto('Hi')
  await vi.waitFor(() => expect(c.save).toHaveBeenCalled(), { timeout: 5000 })
  const saved = c.save.mock.calls.at(-1)![0].fields.html
  expect(saved).toContain('Hi')
  expect(saved).toContain('Quoted line 249')
  cleanup()
})

// A paste or a copy, as the editor sees it: an event carrying a clipboard.
function clipboard(type: 'paste' | 'copy' | 'cut', data: Record<string, string> = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown }
  event.clipboardData = {
    getData: (kind: string) => data[kind] ?? '',
    setData: (kind: string, value: string) => void (data[kind] = value),
    clearData: () => Object.keys(data).forEach((kind) => delete data[kind]),
    types: Object.keys(data)
  }
  return act(async () => void document.querySelector('.compose-editor')!.dispatchEvent(event))
}
const editorOf = () =>
  (document.querySelector('.compose-editor') as unknown as { editor: Editor }).editor
// Each check pastes HTML of its own: the window keeps what main answered.
const rich = `<p>Pasted <b>rich</b> table</p>${'<p>row</p>'.repeat(300)}`

it('pastes HTML from elsewhere as its text at once, then as written once main passed it, Undo going back to before the paste', async () => {
  // jsdom has no ClipboardEvent, which the editor makes for a paste of text.
  vi.stubGlobal('ClipboardEvent', class extends Event {})
  let answer!: (verdict: 'ok') => void
  const c = mount(draft('paste', { to: 'peer@example.invalid', subject: 'Notes', html: '<p>Before</p>' }), vi.fn(() => new Promise<'ok'>((resolve) => (answer = resolve))))
  await act(async () => {})
  await clipboard('paste', { 'text/html': rich, 'text/plain': 'Pasted rich table as text' })
  expect(editorText()).toContain('Pasted rich table as text')
  expect(c.probeBody).toHaveBeenCalledTimes(1)
  await act(async () => answer('ok'))
  await vi.waitFor(() => expect(editorOf().getHTML()).toContain('<strong>rich</strong>'), { timeout: 5000 })
  expect(editorText()).not.toContain('as text')
  // One Undo: the paste is gone whole, text and formatting.
  await act(async () => void editorOf().commands.undo())
  expect(editorText()).toBe('Before')
  cleanup()
  vi.unstubAllGlobals()
})

it('leaves a paste as its text when the editor changed before main answered, or main called it heavy', async () => {
  vi.stubGlobal('ClipboardEvent', class extends Event {})
  let answer!: (verdict: 'ok' | 'heavy') => void
  const probe = () => vi.fn(() => new Promise<'ok' | 'heavy'>((resolve) => (answer = resolve)))
  mount(draft('changed', { to: 'peer@example.invalid', subject: 'Notes', html: '<p></p>' }), probe())
  await act(async () => {})
  await clipboard('paste', { 'text/html': `<p>changed</p>${rich}`, 'text/plain': 'Pasted rich table as text' })
  await typeInto(' and more')
  await act(async () => answer('ok'))
  expect(editorText()).toContain('Pasted rich table as text and more')
  expect(editorOf().getHTML()).not.toContain('<strong>')
  cleanup()
  mount(draft('heavy-paste', { to: 'peer@example.invalid', subject: 'Notes', html: '<p></p>' }), probe())
  await act(async () => {})
  await clipboard('paste', { 'text/html': `${rich}<p>other</p>`, 'text/plain': 'Pasted heavy as text' })
  await act(async () => answer('heavy'))
  expect(editorText()).toContain('Pasted heavy as text')
  expect(editorOf().getHTML()).not.toContain('<strong>')
  cleanup()
  vi.unstubAllGlobals()
})

it('pastes what it copied itself with its formatting, asking main nothing', async () => {
  const body = `<p>Mine <strong>bold</strong></p>${'<p>line</p>'.repeat(300)}`
  const c = mount(draft('copy', { to: 'peer@example.invalid', subject: 'Notes', html: body }))
  await act(async () => {})
  await act(async () => void editorOf().commands.selectAll())
  const data: Record<string, string> = {}
  await clipboard('copy', data)
  expect(data['text/html']).toContain('bold')
  await act(async () => void editorOf().commands.insertContent('x'))
  await clipboard('paste', { ...data })
  expect(editorOf().getHTML()).toContain('<strong>bold</strong>')
  expect(c.probeBody).not.toHaveBeenCalled()
  cleanup()
})

it('inserts literal, editable follow-ups at the caret without changing adjacent text or headers', async () => {
  const view = draft('follow-ups', {
    to: 'peer@example.invalid',
    subject: 'Notes',
    html: '<p>BeforeAfter</p>'
  })
  const c = mount(view)
  await act(async () => {})
  await act(async () => void editorOf().commands.setTextSelection(7))
  const label = '@Petal  **review** e\u0301 <b>draft</b> https://example.invalid'
  await clipboard('paste', copiedTasks(label, label))
  const list =
    '<ul>' +
    ('<li><p>' + label.replace('<b>draft</b>', '&lt;b&gt;draft&lt;/b&gt;') + '</p></li>').repeat(
      2
    ) +
    '</ul>'
  await vi.waitFor(() => expect(c.save).toHaveBeenCalled())
  const { fields } = c.save.mock.calls.at(-1)![0]
  expect(fields).toEqual({
    ...view.fields,
    html: '<p>Before</p>' + list + '<p>After</p>',
    text: expect.any(String)
  })
  expect(fields.text.split(/\n+/)).toEqual(['Before', label, label, 'After'])
  expect(editorOf().getHTML()).toBe(fields.html)
  expect(c.queueSend).not.toHaveBeenCalled()
  expect(c.probeBody).not.toHaveBeenCalled()
  await act(async () => void editorOf().commands.undo())
  expect(editorOf().getHTML()).toBe(view.fields.html)
})

it('leaves ordinary, incomplete, oversized and mixed pastes on the usual path', async () => {
  mount(draft('ordinary', {}))
  await act(async () => {})
  for (const text of ['One\nTwo', 'Follow-ups from Sayzen\n- [ ] A', 'One\n\n\n\nTwo']) {
    await act(async () => void editorOf().commands.selectAll())
    await clipboard('paste', { 'text/plain': text })
    expect(editorText()).toBe(text.replaceAll('\n', ''))
    expect(editorOf().getHTML()).not.toContain('<ul>')
  }
  const marked = copiedTasks('Rich')['text/html'].replace('>Rich<', '><b>Rich</b><')
  for (const data of [
    { 'text/html': marked.replace(' class="sz-open-tasks-v1-1"', ''), 'text/plain': 'Rich' },
    { 'text/html': marked, 'text/plain': 'A\nB' },
    { 'text/html': marked, 'text/plain': 'x'.repeat(32_769) },
    { 'text/html': marked, 'text/plain': 'Mixed', 'text/rtf': 'other' },
    { 'text/html': marked, 'text/plain': 'Mixed', Files: '' },
    { 'text/html': marked, 'text/plain': 'Mixed', 'image/png': '' },
    { 'text/html': marked }
  ] as Record<string, string>[]) {
    await act(async () => void editorOf().commands.selectAll())
    await clipboard('paste', data)
    expect(editorOf().getHTML()).toBe('<p><strong>Rich</strong></p>')
  }
})

it('undoes a list pasted immediately after typing without removing the typing', async () => {
  mount(draft('typing', {}))
  await act(async () => {})
  await typeInto('Intro')
  await clipboard('paste', copiedTasks('Read'))
  expect(editorOf().getHTML()).toContain('<li><p>Read</p></li>')
  await act(async () => void editorOf().commands.undo())
  expect(editorOf().getHTML()).toBe('<p>Intro</p>')
})

it('does not convert a task in a read-only composer', async () => {
  const c = mount(draft('locked', { html: '<p>Locked</p>' }))
  await act(async () => editorOf().setEditable(false, false))
  await clipboard('paste', copiedTasks('Read'))
  expect(editorOf().getHTML()).toBe('<p>Locked</p>')
  expect(c.save).not.toHaveBeenCalled()
})

it.each([
  ['start', '<p>After</p>', 1],
  ['end', '<p>Intro</p>', 6],
  ['end of a list item', '<ul><li><p>Existing</p></li></ul>', 11]
] as const)('keeps the caret in the last pasted bullet at the %s', async (_case, html, pos) => {
  const before = html + '<p>Thanks,<br>Alex</p>'
  mount(draft('boundary-' + pos, { html: before }))
  await act(async () => {})
  await act(async () => void editorOf().commands.setTextSelection(pos))
  await clipboard('paste', copiedTasks('Read', 'Review'))
  await typeInto('X')
  expect(editorOf().getHTML()).toContain('<li><p>ReviewX</p></li>')
  expect(editorOf().getHTML()).toMatch(/<p>Thanks,<br>Alex<\/p>$/)
  await act(async () => void editorOf().commands.undo())
  expect(editorOf().getHTML()).toContain('<li><p>Review</p></li>')
  await act(async () => void editorOf().commands.undo())
  expect(editorOf().getHTML()).toBe(before)
})

it('separates immediate typing from the paste in undo history', async () => {
  mount(draft('immediate', {}))
  await act(async () => {})
  await clipboard('paste', copiedTasks('Review'))
  const pasted = editorOf().getHTML()
  await typeInto('X')
  expect(editorOf().getHTML()).toContain('ReviewX')
  await act(async () => void editorOf().commands.undo())
  expect(editorOf().getHTML()).toBe(pasted)
  await act(async () => void editorOf().commands.undo())
  expect(editorOf().getHTML()).toBe('<p></p>')
})

it('preserves a tab and repeated spaces across autosave and undo', async () => {
  const c = mount(draft('tabbed', {}))
  await act(async () => {})
  await clipboard('paste', { 'text/plain': 'A\tB' })
  const before = editorOf().getHTML()
  expect(before).toContain('A\tB')
  await clipboard('paste', copiedTasks('Check  this'))
  const pasted = editorOf().getHTML()
  await vi.waitFor(() => expect(c.save).toHaveBeenCalled())
  expect(editorOf().getHTML()).toBe(pasted)
  await act(async () => void editorOf().commands.undo())
  expect(editorOf().getHTML()).toBe(before)
})

it('forgets a paste intercepted by another plugin before parsing a later drop or paste', async () => {
  mount(draft('interrupted', {}))
  await act(async () => {})
  const editor = editorOf()
  const key = new PluginKey()
  const plugin = new Plugin({
    key,
    props: {
      handleDOMEvents: {
        paste: (_view, event) => {
          event.preventDefault()
          return true
        }
      }
    }
  })
  editor.registerPlugin(plugin)
  const pair = copiedTasks('Read')
  await clipboard('paste', pair)
  expect(editor.getHTML()).toBe('<p></p>')
  editor.unregisterPlugin(key)
  const transform = editor.view.props.transformPastedHTML!
  expect(transform(pair['text/html'], editor.view)).toBe('<p>Read</p>')
  await clipboard('paste', { 'text/plain': 'Rich', 'text/html': '<p><b>Rich</b></p>' })
  expect(editor.getHTML()).toBe('<p><strong>Rich</strong></p>')
})

it('takes literal labels only from plain text, without probing heavy marked HTML', async () => {
  const c = mount(draft('marked', {}))
  await act(async () => {})
  const pair = copiedTasks(...Array<string>(40).fill('HTML'))
  await clipboard('paste', { ...pair, 'text/plain': Array<string>(40).fill('Plain').join('\n\n\n\n') })
  expect(c.probeBody).not.toHaveBeenCalled()
  expect(editorText()).toBe('Plain'.repeat(40))
})

it('keeps normal HTML whitespace folding for ordinary drafts and indented lists', async () => {
  for (const html of ['<p>A  B</p> <p>C</p>', '<ul>\n  <li><p>A  B</p></li>\n</ul><p>C</p>']) {
    mount(draft('ordinary', { html }))
    await act(async () => {})
    expect(editorText()).toBe('A BC')
    cleanup()
  }
})

it('preserves label spacing on reopening a saved list', async () => {
  const html = '<p>A\tB</p><ul><li><p>Check  this</p></li></ul>'
  mount(draft('reopen', { html }))
  await act(async () => {})
  expect(editorOf().getHTML()).toBe(html)
})

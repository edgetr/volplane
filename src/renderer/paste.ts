import type { EditorView } from '@tiptap/pm/view'
import { DOMParser as SchemaParser } from '@tiptap/pm/model'
import { TextSelection } from '@tiptap/pm/state'
import type { DraftView } from '../shared/drafts'
import { safeHtml } from './safe-html'
import { passed, whenProbed, type EditorHtml } from './verdicts'

// The bodies main handed an editor (draft HTML reaches a window only once it passed,
// src/main/draft-html.ts): those it started with for good, the latest ones in their place.
export function handDraft(editor: EditorHtml, view: DraftView, start = false) {
  const bodies = [view.fields.html, view.made?.html ?? '', ...view.recoveries.map((recovery) => recovery.fields.html)].filter(Boolean)
  if (start) for (const body of bodies) editor.kept.add(body)
  else editor.latest = new Set(bodies)
}

// What the editor itself puts on the clipboard (a copy or cut) may come back as a paste with its
// formatting: read once ProseMirror has written it, while the event is still being dispatched.
export function copied(editor: EditorHtml, event: ClipboardEvent) {
  queueMicrotask(() => {
    const html = event.clipboardData?.getData('text/html')
    if (html) editor.copied = html
  })
  return false
}

// HTML pasted or dropped from elsewhere that the window doesn't know as passed goes in as its plain
// text at once (parsing it here could take as long as a hostile message's body), and main's probe
// window is asked about it. Once it answers `ok`, if nothing changed meanwhile, the text is replaced
// with the formatted paste in the same undo step, so Undo goes back to before the paste; else the
// text stays.
export function pasted(view: EditorView, data: DataTransfer | null, drop?: DragEvent) {
  // A drag within the editor moves its own document.
  if (drop && view.dragging) return false
  const html = data?.getData('text/html') ?? ''
  if (!html || passed(html)) return false
  const text = data?.getData('text/plain') ?? ''
  if (drop) {
    drop.preventDefault()
    const at = view.posAtCoords({ left: drop.clientX, top: drop.clientY })
    if (!at) return true
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at.pos)))
  }
  const from = view.state.selection.from
  if (text) view.pasteText(text)
  const after = view.state.doc,
    to = view.state.selection.to
  void whenProbed(html).then((verdict) => {
    if (verdict !== 'ok' || view.isDestroyed || view.state.doc !== after) return
    const body = new window.DOMParser().parseFromString(safeHtml(html), 'text/html').body
    const slice = SchemaParser.fromSchema(view.state.schema).parseSlice(body)
    const transaction = view.state.tr.replaceRange(from, to, slice)
    // Part of the paste's own undo step.
    transaction.setMeta('appendedTransaction', view.state.tr).setMeta('paste', true)
    view.dispatch(transaction.scrollIntoView())
  })
  return true
}

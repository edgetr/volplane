import { closeHistory } from '@tiptap/pm/history'
import type { Slice } from '@tiptap/pm/model'
import { Selection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'

const maxBytes = 32_768
const separator = '\n\n\n\n'

// Inspect just the first tag after optional platform wrappers. Consume each
// quoted value whole so a class in a style string cannot act as a marker.
const envelope =
  /^(?:<!doctype html>\s*)?(?:<html>\s*)?(?:<head>\s*)?(?:<meta charset=["']?utf-8["']?\s*\/?>\s*)?(?:<\/head>\s*)?(?:<body>\s*)?(?:<!--StartFragment-->\s*)?/i
const meta = /^<meta charset=["']?utf-8["']?\s*\/?>\s*/i

function taskCount(html: string) {
  const start = html.slice(0, 2048).trimStart().replace(envelope, '').replace(meta, '')
  const root = /^<(p|ul)\b/i.exec(start)
  if (!root) return null
  const attrs = new Map<string, string>()
  const attribute =
    /[ \t\n\r\f]+(class|style|data-type|data-pm-slice)\s*=\s*(?:"([^"<>]*)"|'([^'<>]*)')/iy
  attribute.lastIndex = root[0].length
  while (!/^\s*>/.test(start.slice(attribute.lastIndex))) {
    const match = attribute.exec(start)
    if (!match) return null
    const key = match[1]!.toLowerCase()
    if (attrs.has(key)) return null
    attrs.set(key, match[2] ?? match[3]!)
  }
  const token = /^sz-open-tasks-v1-([1-9]\d?|100)$/.exec(attrs.get('class') ?? '')
  if (!token) return null
  const count = Number(token[1])
  if (root[1]!.toLowerCase() === 'ul')
    return count > 1 && attrs.get('data-type') === 'taskList' ? count : null
  const slice = attrs.get('data-pm-slice') ?? ''
  return count === 1 &&
    slice.startsWith('1 1 ') &&
    slice.includes('taskItem') &&
    !slice.includes(':true')
    ? count
    : null
}

export function followUpLabels(html: string, readText: () => string): string[] | null {
  // Leave room for escaped text, rich formatting and 100 checkboxes.
  if (html.length > 262_144) return null
  const count = taskCount(html)
  if (!count || /<(?:img|picture|svg|video|audio|object|iframe|canvas)\b/i.test(html)) return null
  if (/<li\b[^<>]*\sdata-checked\s*=\s*["']true["']/i.test(html)) return null
  const close = count === 1 ? '</p>' : '</ul>'
  const end = html.indexOf(close)
  if (
    end < 0 ||
    !/^\s*(?:<!--EndFragment-->\s*)?(?:<\/body>\s*)?(?:<\/html>\s*)?$/i.test(
      html.slice(end + close.length)
    )
  )
    return null

  const text = readText()
  if (text.length > maxBytes + 4 * 99) return null
  const canonical = text.replaceAll('\r\n', '\n')
  const labels = canonical.split(separator)
  if (labels.length !== count || new TextEncoder().encode(canonical).length > maxBytes) return null
  if (labels.some((label) => !label.trim() || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(label)))
    return null
  return labels
}

// ProseMirror supplies the clipboard event before parsing, the HTML only on its
// rich path, then the parsed slice. Keep that state inside this editor and event.
export function followUpPaste() {
  let pending: { event: ClipboardEvent; labels?: string[] | null } | null = null
  return {
    prepare(view: EditorView, event: ClipboardEvent) {
      pending = null
      const data = event.clipboardData
      if (
        view.editable &&
        !view.composing &&
        data &&
        !data.files?.length &&
        data.types.length === 2 &&
        data.types.includes('text/plain') &&
        data.types.includes('text/html')
      ) {
        pending = { event }
        // Another plugin may consume this paste before handlePaste runs.
        queueMicrotask(() => {
          if (pending?.event === event) pending = null
        })
      }
      return false
    },
    recognizes(html: string) {
      const data = pending?.event.clipboardData
      if (!pending || !data || pending.event.eventPhase === Event.NONE) return false
      pending.labels = followUpLabels(html, () => data.getData('text/plain'))
      return !!pending.labels
    },
    insert(view: EditorView, event: ClipboardEvent, slice: Slice) {
      const current = pending
      pending = null
      const data = event.clipboardData
      if (!data || current?.event !== event) return false
      // Shift-paste bypassed the HTML transform. Keep the editor's plain
      // slice and prevent the normal rich-paste probe from replacing it.
      const plain = current.labels === undefined
      const labels = plain
        ? followUpLabels(data.getData('text/html'), () => data.getData('text/plain'))
        : current.labels
      return !!labels && pasteFollowUps(view, labels, plain ? slice : null)
    }
  }
}

function pasteFollowUps(view: EditorView, labels: string[], literal: Slice | null) {
  const { schema, tr } = view.state
  if (literal) tr.replaceSelection(literal)
  else {
    const items = labels.map((label) =>
      schema.node('listItem', null, schema.node('paragraph', null, schema.text(label)))
    )
    const list = schema.node('bulletList', null, items)
    tr.replaceSelectionWith(list, false)
    // Block insertion normally puts the caret in the next paragraph, which may
    // be the signature. Leave it at the end of the last editable label instead.
    // At a paragraph boundary the insertion can be outside the original
    // selection. Use the actual replacement range recorded by ProseMirror.
    tr.mapping.maps.at(-1)?.forEach((_oldFrom, _oldTo, from, to) => {
      tr.doc.nodesBetween(from, to, (node, pos) => {
        if (node !== list) return
        tr.setSelection(Selection.near(tr.doc.resolve(pos + node.nodeSize), -1))
        return false
      })
    })
  }
  // Keep this edit separate from preceding typing. Skip Tiptap's Markdown paste rules
  // (uiEvent = paste) so even markup-looking labels stay literal.
  view.dispatch(closeHistory(tr).setMeta('paste', true).scrollIntoView())
  // Immediate typing belongs to the next undo step.
  view.dispatch(closeHistory(view.state.tr))
  return true
}

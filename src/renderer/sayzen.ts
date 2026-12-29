import { closeHistory } from '@tiptap/pm/history'
import type { Slice } from '@tiptap/pm/model'
import { Selection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'

const header = 'Follow-ups from Sayzen'
const prefix = '- [ ] '
const maxBytes = 32_768
const maxItems = 100

export function followUpLabels(text: string): string[] | null {
  // Allow one extra CR per line and a final CRLF before measuring the LF form.
  if (text.length > maxBytes + maxItems + 2 || !text.startsWith(header)) return null
  const canonical = text.replaceAll('\r\n', '\n').replace(/\n$/, '')
  const [first, ...lines] = canonical.split('\n')
  if (first !== header || !lines.length || lines.length > maxItems) return null
  if (new TextEncoder().encode(canonical).length > maxBytes) return null

  const labels: string[] = []
  for (const line of lines) {
    if (!line.startsWith(prefix)) return null
    const label = line.slice(prefix.length)
    if (!label.trim() || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(label)) return null
    labels.push(label)
  }
  return labels
}

// Only the message editor opts in. Rich data and drops keep their own paste and safety paths.
export function pasteFollowUps(view: EditorView, data: DataTransfer | null, literal: Slice | null) {
  if (!view.editable || data?.types.length !== 1 || data.types[0] !== 'text/plain') return false
  const labels = followUpLabels(data.getData('text/plain'))
  if (!labels) return false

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

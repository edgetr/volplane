import { createContext, useContext, useMemo, useRef, type ReactNode } from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { CITATION, citationIds, citationOrder, common, Fresh } from './ai-text'
import { linkKey } from '../shared/ai'
export { plainText } from './ai-text'

// AI text is untrusted: mail can carry instructions the model repeats. It renders as Markdown
// without raw HTML (HTML stays visible as text) and without images (their alt text stands in).
// Mail can also steer a model into a link whose address carries other mail behind innocent text,
// so an http(s) link opens (through the validated openLink capability) only when main found its
// exact address in what the request sent (`links`); any other shows its host after its text and
// opens nothing, and a mailto link is its text and address, since messages go through cards.
// Citations ([m:ID], [m:a, m:b]) become numbered chips for messages the request actually sent.
// Pattern adapted from shadcn-ui/chatbot-template (MIT), components/parts/text-part.tsx.

// Models also write "•" bullets, which Markdown reads as text.
const bullets = (text: string) => text.replace(/^(\s*)•\s+/gm, '$1- ')

const SAFE_LINK = /^(https?:\/\/|mailto:)/i
// Anything else (javascript:, data:, file:, relative and fragment links) is dropped here and the
// link renders as its text.
const urlTransform = (url: string) => (SAFE_LINK.test(url) ? url : '')

// Partial text arrives mid-token. Before a streaming render, an open code fence is closed, a
// marker that has not started its content yet (a trailing "**", a half-written "[m:" citation)
// is held back, open **, *, ~~ and ` in the last block are closed, and a closer that has only
// begun ("**Topic*") is completed, so markers never flash as literal characters and the text
// does not reflow when the closing marker arrives.
export function closeMarkdown(text: string) {
  let fence: string | null = null
  for (const line of text.split('\n')) {
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (!open) continue
    if (fence === null) fence = open
    else if (open[0] === fence[0] && open.length >= fence.length && line.trim() === open) fence = null
  }
  if (fence !== null) return `${text}${text.endsWith('\n') ? '' : '\n'}${fence}`
  // A dangling opener (after a space or a line start, nothing after it yet), a citation being
  // written, or a link whose address is still arriving (its text shows meanwhile).
  const body = text
    .replace(/\s+$/, '')
    .replace(/\[(?:m(?::[A-Za-z0-9_,:\s-]*)?)?$/, '')
    .replace(/\[([^\]\n]*)\]\([^)\s]*$/, '$1')
    .replace(/(^|\s)(\*{1,3}|~{1,2}|`+)$/, '$1')
    .replace(/\s+$/, '')
  const blank = body.lastIndexOf('\n\n')
  const block = body.slice(Math.max(blank === -1 ? 0 : blank + 2, lastBlockStart(body)))
  const open: string[] = []
  // What completes a half-written closer at the end; it closes the innermost span, before the rest.
  let tail = ''
  const toggle = (marker: string) => {
    if (open.at(-1) === marker) open.pop()
    else open.push(marker)
  }
  for (let index = 0; index < block.length; ) {
    const char = block[index]!
    if (char === '\\') {
      index += 2
      continue
    }
    if (char === '`') {
      const run = /^`+/.exec(block.slice(index))![0]
      const end = block.indexOf(run, index + run.length)
      if (end === -1) {
        const closing = /`+$/.exec(block)
        const missing =
          closing && closing.index >= index + run.length && closing[0].length < run.length
            ? run.length - closing[0].length
            : run.length
        return body + '`'.repeat(missing) + tail + open.reverse().join('')
      }
      index = end + run.length
      continue
    }
    if (char === '~' && block[index + 1] === '~') {
      toggle('~~')
      index += 2
      continue
    }
    const ending = index === block.length - 1 && !/\s/.test(block[index - 1] ?? ' ')
    if (char === '~' && ending && open.at(-1) === '~~') {
      open.pop()
      tail += '~'
      index++
      continue
    }
    if (char === '*') {
      const run = /^\*+/.exec(block.slice(index))![0]
      const before = block[index - 1] ?? '\n',
        after = block[index + run.length] ?? '\n'
      // A list bullet or a spaced-out asterisk ("2 * 3") is not emphasis.
      if (/\s/.test(after) && /\s/.test(before)) {
        index += run.length
        continue
      }
      let count = run.length
      const last = index + run.length === block.length && !/\s/.test(before)
      while (count > 0) {
        if (open.at(-1) === '*') {
          open.pop()
          count -= 1
        } else if (open.at(-1) === '**' && count >= 2) {
          open.pop()
          count -= 2
        } else if (open.at(-1) === '**' && last) {
          open.pop()
          tail += '*'
          count -= 1
        } else if (count >= 2) {
          open.push('**')
          count -= 2
        } else {
          open.push('*')
          count -= 1
        }
      }
      index += run.length
      continue
    }
    index++
  }
  return body + tail + open.reverse().join('')
}
// Inline markers do not cross a block boundary: a list item, heading, quote or table row starts one.
function lastBlockStart(text: string) {
  const lines = text.split('\n')
  let offset = text.length
  for (let index = lines.length - 1; index >= 0; index--) {
    offset -= lines[index]!.length
    if (/^\s*([-*+]|\d+[.)]|#{1,6}|>|\|)\s/.test(lines[index]!)) return offset
    offset -= 1
  }
  return 0
}

// Minimal syntax-tree shapes for the two plugins below (mdast and hast nodes).
type Point = { offset?: number }
type TreeNode = {
  type: string
  value?: string
  tagName?: string
  properties?: Record<string, unknown>
  children?: TreeNode[]
  position?: { start: Point; end: Point }
  data?: Record<string, unknown>
}
const textOf = (node: TreeNode): string =>
  node.value ?? (node.children ?? []).map(textOf).join('')
const cite = (ids: string[]): TreeNode => ({
  type: 'citation',
  data: { hName: 'cite', hProperties: { dataIds: ids.join(' ') }, hChildren: [] }
})

// Citation brackets become their own nodes; a link or reference whose text is a citation is a
// citation too, so mail cannot dress a link up as a source chip, and a link around a citation
// is dropped (its text stays), so a chip never opens an address. Only brackets written out in
// the source count, as for the numbering and main's validation: one that an entity or escape
// spells out ("[m:&#109;1]") stays text. A single line break stays a line break, as models mean it.
function remarkAiText() {
  let source = ''
  const written = (node: TreeNode) => {
    const start = node.position?.start.offset,
      end = node.position?.end.offset
    return start === undefined || end === undefined ? '' : source.slice(start, end)
  }
  const key = (ids: string[]) => ids.join(' ')
  const walk = (node: TreeNode) => {
    if (!node.children) return
    const next: TreeNode[] = []
    for (const child of node.children) {
      if (child.type === 'link' || child.type === 'linkReference') {
        const label = textOf(child)
        const cited = /^m:/.test(label)
        if (cited) {
          const ids = citationIds(`[${label}]`)
          const [before, bracket = ''] = written(child).split(CITATION)
          if (ids.length && before === '' && key(citationIds(bracket)) === key(ids)) {
            next.push(cite(ids))
            continue
          }
        }
        if (cited || label.split(CITATION).some((part) => citationIds(part).length)) {
          walk(child)
          next.push(...(child.children ?? []))
          continue
        }
      }
      // Models sometimes set a citation in code: `[m:ID]` alone is still a citation.
      if (child.type === 'inlineCode' && child.value) {
        const ids = citationIds(child.value.trim())
        if (ids.length) {
          next.push(cite(ids))
          continue
        }
      }
      if (child.type !== 'text' || !child.value || !/\n|\[m:/.test(child.value)) {
        walk(child)
        next.push(child)
        continue
      }
      const brackets = written(child)
        .split(CITATION)
        .map((part) => key(citationIds(part)))
        .filter(Boolean)
      let at = child.position?.start.offset
      const text = (value: string) => {
        if (value)
          next.push({
            type: 'text',
            value,
            ...(at !== undefined ? { position: { start: { offset: at }, end: { offset: at + value.length } } } : {})
          })
        if (at !== undefined) at += value.length
      }
      for (const part of child.value.split(CITATION)) {
        const ids = citationIds(part)
        const match = ids.length ? brackets.indexOf(key(ids)) : -1
        if (match !== -1) {
          brackets.splice(match, 1)
          next.push(cite(ids))
          if (at !== undefined) at += part.length
          continue
        }
        part.split('\n').forEach((line, index) => {
          if (index) {
            next.push({ type: 'break' })
            if (at !== undefined) at += 1
          }
          text(line)
        })
      }
    }
    node.children = next
  }
  return (tree: TreeNode, file: { value?: unknown }) => {
    source = String(file.value ?? '')
    walk(tree)
  }
}

// While text streams, characters past `from` (in the rendered source) are wrapped so they fade
// in, and the caret follows the last text.
function rehypeStreaming(options: { from: number }) {
  const { from } = options
  return (tree: TreeNode) => {
    let last: { parent: TreeNode; index: number } | null = null
    const walk = (node: TreeNode) => {
      const children = node.children
      if (!children) return
      for (let index = 0; index < children.length; index++) {
        const child = children[index]!
        if (child.type === 'element') {
          walk(child)
          if (child.tagName === 'cite') last = { parent: node, index }
          continue
        }
        if (child.type !== 'text' || !child.value?.trim()) continue
        last = { parent: node, index }
        const start = child.position?.start.offset,
          end = child.position?.end.offset
        if (start === undefined || end === undefined || end <= from) continue
        const fresh = Math.min(child.value.length, end - Math.max(start, from))
        if (fresh <= 0) continue
        const split = child.value.length - fresh
        const parts: TreeNode[] = [
          ...(split ? [{ type: 'text', value: child.value.slice(0, split) }] : []),
          {
            type: 'element',
            tagName: 'span',
            properties: { className: ['ai-fresh'], dataFrom: String(from) },
            children: [{ type: 'text', value: child.value.slice(split) }]
          }
        ]
        children.splice(index, 1, ...parts)
        index += parts.length - 1
        last = { parent: node, index }
      }
    }
    walk(tree)
    if (last) {
      const { parent, index } = last as { parent: TreeNode; index: number }
      parent.children!.splice(index + 1, 0, {
        type: 'element',
        tagName: 'span',
        properties: { className: ['ai-caret'], ariaHidden: 'true' },
        children: []
      })
    }
  }
}
// Where a link that does not open goes: an http(s) link's host, a mailto link's address.
function destination(href: string) {
  try {
    if (/^mailto:/i.test(href)) return decodeURIComponent(href.slice(7).split('?')[0] ?? '')
    return new URL(href).host
  } catch {
    return ''
  }
}
function Link({ href, label, children }: { href?: string; label: string; children?: ReactNode }) {
  const { links } = useContext(Citations)
  if (!href || !SAFE_LINK.test(href)) return <>{children}</>
  const key = linkKey(href)
  if (!key || !links.has(key)) {
    const where = destination(href)
    return (
      <>
        {children}
        {where && !label.toLowerCase().includes(where.toLowerCase()) && (
          <>
            {' '}
            <span className="ai-link-host">({where})</span>
          </>
        )}
      </>
    )
  }
  // A label that names a site other than the one the link opens gets that one beside it.
  const where = destination(href)
  const named = label.match(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/gi) ?? []
  const elsewhere = !!where && named.some((name) => !`.${where.toLowerCase()}`.endsWith(`.${name.toLowerCase()}`))
  return (
    <>
      <a
        href={href}
        title={href}
        onClick={(event) => {
          event.preventDefault()
          void window.volplane.openLink({ url: href }).catch(() => {})
        }}
      >
        {children}
      </a>
      {elsewhere && (
        <>
          {' '}
          <span className="ai-link-host">({where})</span>
        </>
      )}
    </>
  )
}

// What citation chips need from the surface that shows the text. The Markdown components below
// stay the same between renders, so a streaming update never remounts a chip or a link.
type CitationScope = {
  order: string[]
  valid: (id: string) => boolean
  onCite?: (id: string) => void
  describe?: (id: string) => string
  // The links that may open, by `linkKey`.
  links: ReadonlySet<string>
}
const Citations = createContext<CitationScope>({ order: [], valid: () => false, links: new Set() })

function Cite({ node }: { node?: { properties?: Record<string, unknown> } }) {
  const { order, valid, onCite, describe } = useContext(Citations)
  const ids = String(node?.properties?.dataIds ?? '')
    .split(' ')
    .filter(Boolean)
  return (
    <>
      {ids.map((id, position) =>
        valid(id) ? (
          <sup key={position}>
            <button
              type="button"
              className="citation"
              aria-label={`Source ${order.indexOf(id) + 1}`}
              title={describe?.(id) ?? id}
              disabled={!onCite}
              onClick={(event) => {
                event.stopPropagation()
                onCite?.(id)
              }}
            >
              {order.indexOf(id) + 1}
            </button>
          </sup>
        ) : (
          <span key={position} className="citation-invalid" title="Not in the selected mail">
            [unmatched source]
          </span>
        )
      )}
    </>
  )
}

const components: Components = {
  a: ({ node, href, children }) => (
    <Link href={href} label={node ? textOf(node as TreeNode) : ''}>
      {children}
    </Link>
  ),
  img: ({ alt }) => (alt ? <span className="ai-image-alt">{alt}</span> : null),
  span: ({ node, className, children }) =>
    className === 'ai-fresh' ? (
      <Fresh from={String(node?.properties?.dataFrom ?? '')}>{children}</Fresh>
    ) : (
      <span className={className} aria-hidden={className === 'ai-caret' || undefined}>
        {children}
      </span>
    ),
  cite: Cite
}

export function AiText({
  text,
  onCite,
  describe,
  valid,
  links,
  streaming = false
}: {
  text: string
  onCite?: (id: string) => void
  describe?: (id: string) => string
  // Only messages actually sent with the request may be shown as sources.
  valid: (id: string) => boolean
  // The links main allowed to open (`AiCitations.links`); without them none opens.
  links?: readonly string[]
  // Partial text: open markers are closed, new text fades in and a caret follows it.
  streaming?: boolean
}) {
  const source = streaming ? closeMarkdown(bullets(text)) : bullets(text)
  const shown = useRef({ source: '', from: 0 })
  if (shown.current.source !== source)
    shown.current = { source, from: streaming ? common(shown.current.source, source) : source.length }
  // Parsed again only when the text changes: citations reach it through the context, so an
  // answer already written isn't parsed for every token of the next one.
  const from = shown.current.from
  const markdown = useMemo(
    () => (
      <Markdown
        remarkPlugins={[remarkGfm, remarkAiText]}
        rehypePlugins={streaming ? [[rehypeStreaming, { from }]] : []}
        components={components}
        urlTransform={urlTransform}
      >
        {source}
      </Markdown>
    ),
    [source, streaming, from]
  )
  const allowed = useMemo(() => new Set(links ?? []), [links])
  return (
    <Citations.Provider value={{ order: citationOrder(text).filter(valid), valid, onCite, describe, links: allowed }}>
      <div className="ai-text">{markdown}</div>
    </Citations.Provider>
  )
}

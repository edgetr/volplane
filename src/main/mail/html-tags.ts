import { Tokenizer } from 'htmlparser2'

// The tags of untrusted HTML, read in time linear in its length. htmlparser2's Parser keeps its open
// elements in an array it shifts and searches (deep nesting and stray close tags cost quadratic
// time there), so only its Tokenizer is used, with a stack of our own where one is needed.

export type TagHandlers = {
  open(name: string, attributes: Record<string, string>): void
  close(name: string): void
  text?(text: string): void
}
const character = (point: number) => {
  try {
    return String.fromCodePoint(point)
  } catch {
    return '�'
  }
}
export function readTags(html: string, handlers: TagHandlers) {
  let tag = '',
    attributes: Record<string, string> | null = null,
    name = '',
    value = ''
  const opened = () => {
    if (attributes) handlers.open(tag, attributes)
    attributes = null
  }
  const tokenizer = new Tokenizer(
    { decodeEntities: true },
    {
      onopentagname(start, end) {
        tag = html.slice(start, end).toLowerCase()
        attributes = {}
      },
      onattribname(start, end) {
        name = html.slice(start, end).toLowerCase()
        value = ''
      },
      onattribdata(start, end) {
        value += html.slice(start, end)
      },
      onattribentity(point) {
        value += character(point)
      },
      onattribend() {
        if (attributes && !Object.prototype.hasOwnProperty.call(attributes, name)) attributes[name] = value
        value = ''
      },
      onopentagend: opened,
      onselfclosingtag: opened,
      onclosetag(start, end) {
        handlers.close(html.slice(start, end).toLowerCase())
      },
      ontext(start, end) {
        handlers.text?.(html.slice(start, end))
      },
      ontextentity(point) {
        handlers.text?.(character(point))
      },
      oncdata() {},
      oncomment() {},
      ondeclaration() {},
      onend() {},
      onprocessinginstruction() {}
    }
  )
  tokenizer.write(html)
  tokenizer.end()
}

export const VOID_TAGS = new Set([
  'area',
  'base',
  'basefont',
  'br',
  'col',
  'command',
  'embed',
  'frame',
  'hr',
  'img',
  'input',
  'isindex',
  'keygen',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr'
])

// Whether htmlparser2's Parser (behind sanitize-html and mailparser) would spend more than `budget`
// steps on this HTML: it shifts every open element onto an array and searches it for each close
// tag, so deep nesting and stray close tags cost the product of the two. Read linearly here.
// sanitize-html 2.18.0 also sanitizes a discarded <iframe>'s raw text again, once per <iframe>
// nested in it, and overflows the stack about a thousand deep; mail with more than 100 counts
// as heavy whatever the version.
export function heavyForParser(html: string, budget = 20_000_000) {
  const iframes = /<iframe/gi
  for (let count = 0; iframes.exec(html); ) if (++count > 100) return true
  let depth = 0,
    cost = 0
  const counts = new Map<string, number>()
  const names: string[] = []
  readTags(html, {
    open(name) {
      if (VOID_TAGS.has(name) || cost > budget) return
      cost += depth
      depth++
      names.push(name)
      counts.set(name, (counts.get(name) ?? 0) + 1)
    },
    close(name) {
      if (VOID_TAGS.has(name) || cost > budget) return
      cost += depth
      if (!counts.get(name)) return
      while (names.length) {
        const closed = names.pop()!
        counts.set(closed, counts.get(closed)! - 1)
        depth--
        if (closed === name) break
      }
    }
  })
  return cost > budget
}

// The text of HTML, read linearly: no tags, nothing from style, script or head, entities decoded,
// a line break for each block. For mail too heavy for htmlparser2's Parser.
const SKIPPED = new Set(['style', 'script', 'head', 'title', 'template', 'noscript'])
const BREAKS = new Set(['br', 'p', 'div', 'tr', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'table', 'hr'])
export function htmlText(html: string) {
  const parts: string[] = []
  let skipping = 0
  readTags(html, {
    open(name) {
      if (SKIPPED.has(name)) skipping++
      else if (BREAKS.has(name)) parts.push('\n')
    },
    close(name) {
      if (SKIPPED.has(name) && skipping) skipping--
    },
    text(text) {
      if (!skipping) parts.push(text)
    }
  })
  return parts
    .join('')
    .replace(/[ \t ]+/g, ' ')
    .replace(/\n\s*\n\s*/g, '\n\n')
    .trim()
}

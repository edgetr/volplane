import { Parser, html as spec, type Token, type TreeAdapter, type TreeAdapterTypeMap } from 'parse5'
import { fewTags } from './html-size'

// Whether a browser's HTML parser would spend far more on this mail than its length: the window
// that shows mail parses it in Chromium (DOMParser, DOMPurify, <template>), which can't be stopped
// once it starts, and the HTML parsing algorithm itself has inputs that cost the square of their
// size or build millions of elements from a few kilobytes:
// - elements nested thousands deep (every tag walks the open elements);
// - unclosed formatting elements (<b a=1><b a=2>…), which the algorithm opens again inside every
//   block that follows, so 3,000 of them before 3,000 <div>s are nine million elements.
//   Each carries its attributes, so a long one is written out again every time.
// The same algorithm is run here first by parse5, as the reader has Chromium run it (in a body,
// after an element: see READ_IN_BODY), adding up what Chromium's parse would cost and stopping at
// the bounds below. Nothing else is kept: the tree it builds into (`counting`) holds no text or
// comments and no order among siblings, so that every step parse5 takes costs what Chromium's
// does or less, and the answer comes in time linear in the mail. Mail no real sender writes.
const MAX_ELEMENTS = 200_000
// The open elements each tag walks, added up over the mail: 20,000 nested <div>s are 200 million
// and cost Chromium 0.4 s a parse; a long thread of ordinary mail is a few million.
const MAX_NESTING_WORK = 50_000_000
// The formatting elements still open, added up over every tag and every element made: Chromium
// spends about 80 ns on each (300 of them opened again in 300 blocks are 27 million and 2.3 s).
const MAX_FORMATTING_WORK = 3_000_000
// The attributes of every element made, in characters and 16 more for each: what the parsed
// mail takes to write out, and to sanitize.
const MAX_ATTRIBUTE_TEXT = 16_000_000
const PER_ATTRIBUTE = 16
// parse5 compares each attribute's name with every earlier one on its tag.
const MAX_ATTRIBUTES = 128
// The characters Chromium copies when text goes on being added to the same text node after a tag
// that made nothing (a stray end tag): the node's length each time, up to this much of it. A
// megabyte of "x</a>" is 6 s a parse.
const TEXT_COPIED = 65_536
const MAX_TEXT_WORK = 500_000_000
// Elements a document does something about each time one comes or goes (its style sheets, its
// base address, its title, a form's controls, a group of radio buttons), which costs Chromium or
// the sanitizer the number already there: 30,000 empty <style> are 14 s. Mail has a handful.
const DOCUMENT_WIDE = new Set(['style', 'link', 'base', 'title', 'details', 'input', 'form', 'picture', 'source', 'video', 'audio', 'bdi'])
const MAX_DOCUMENT_WIDE = 1000
// What each element added inside a dir=auto element (or a <bdi>) costs, for each child that one
// already has: Chromium reads through them again for the direction.
const PER_SIBLING_IN_AUTO = 4
// Where Chromium and parse5 read the same HTML differently, found by parsing random documents
// both ways (nothing else was undercounted): Chromium keeps the elements inside a <select> that
// the older algorithm drops and fills a <selectedcontent> with copies; a <template>'s contents
// and a <frameset> are read by rules of their own, which the two don't share in every case; and
// inside <svg> and <math> they disagree on where a CDATA section may start and which end tags
// leave them. (A <datalist> is renamed with them for what it costs Chromium, not for how it is
// read: each <input list> looks through its options again.) The reader shows none of these elements (the sanitizer removes each), so in mail
// with enough tags to count they are renamed before anything parses it: ordinary elements to both
// parsers, read the same way, and still removed. HIDDEN_CONTENTS names the ones whose contents
// the sanitizer must drop with them, as it does for the elements they were.
const UNSHARED = /<(\/?)(svg|math|select|selectedcontent|template|frameset|datalist)(?=[\s/>])/gi
export const HIDDEN_CONTENTS = ['vp-svg', 'vp-math', 'vp-template', 'vp-datalist']
// Every parse of mail in the window starts with this element, which puts the parser in a body
// for a document and for a <template>'s contents alike (those otherwise start by rules of their
// own), so one counted parse stands for both.
export const READ_IN_BODY = '<remove></remove>'

type Counted = {
  parent: Counted | null
  // In no order, each child knowing its place, so that adding, removing and taking any one of
  // them cost the same however many there are.
  children: Counted[]
  place: number
  tag: string
  namespace: spec.NS
  attrs: Token.Attribute[]
  content: Counted | null
  mode: spec.DOCUMENT_MODE
  // The length of the text at its end, and the nearest dir=auto element it is or is inside.
  tail: number
  auto: Counted | null
}
type CountedMap = TreeAdapterTypeMap<Counted, Counted, Counted, Counted, Counted, Counted, Counted, Counted, Counted, Counted>
const node = (tag: string, namespace: spec.NS, attrs: Token.Attribute[]): Counted => ({
  parent: null, children: [], place: 0, tag, namespace, attrs, content: null, mode: spec.DOCUMENT_MODE.NO_QUIRKS, tail: 0, auto: null
})
// What stands for every text, comment and doctype: never put in the tree.
const NOTHING = node('#nothing', spec.NS.HTML, [])
const detach = (child: Counted) => {
  const siblings = child.parent?.children
  if (!siblings) return
  const last = siblings.pop()!
  if (last !== child) {
    siblings[child.place] = last
    last.place = child.place
  }
  child.parent = null
}
// What the parse reports as it builds: each is a cost to add up.
type Costs = {
  element(tag: string, attrs: Token.Attribute[]): void
  comment(): void
  text(parent: Counted, length: number): void
  appended(parent: Counted, child: Counted): void
  adopted(recipient: Counted, attrs: Token.Attribute[]): void
}
const counting = (costs: Costs): TreeAdapter<CountedMap> => {
  const append = (parent: Counted, child: Counted) => {
    if (child === NOTHING) return
    detach(child)
    child.place = parent.children.push(child) - 1
    child.parent = parent
    costs.appended(parent, child)
  }
  return {
    createDocument: () => node('#document', spec.NS.HTML, []),
    createDocumentFragment: () => node('#fragment', spec.NS.HTML, []),
    createElement(tag, namespace, attrs) {
      costs.element(tag, attrs)
      return node(tag, namespace, attrs)
    },
    createCommentNode() {
      costs.comment()
      return NOTHING
    },
    createTextNode: () => NOTHING,
    appendChild: append,
    insertBefore: append,
    setTemplateContent: (template, content) => void (template.content = content),
    getTemplateContent: (template) => template.content!,
    setDocumentType() {},
    setDocumentMode: (document, mode) => void (document.mode = mode),
    getDocumentMode: (document) => document.mode,
    detachNode: detach,
    insertText: (parent, text) => costs.text(parent, text.length),
    insertTextBefore: (parent, text) => costs.text(parent, text.length),
    adoptAttributes: (recipient, attrs) => costs.adopted(recipient, attrs),
    getFirstChild: (parent) => parent.children[parent.children.length - 1] ?? null,
    getChildNodes: (parent) => parent.children,
    getParentNode: (child) => child.parent,
    getAttrList: (element) => element.attrs,
    getTagName: (element) => element.tag,
    getNamespaceURI: (element) => element.namespace,
    getTextNodeContent: () => '',
    getCommentNodeContent: () => '',
    getDocumentTypeNodeName: () => '',
    getDocumentTypeNodePublicId: () => '',
    getDocumentTypeNodeSystemId: () => '',
    isTextNode: (_value): _value is Counted => false,
    isCommentNode: (_value): _value is Counted => false,
    isDocumentTypeNode: (_value): _value is Counted => false,
    isElementNode: (value): value is Counted => value !== NOTHING,
    setNodeSourceCodeLocation() {},
    getNodeSourceCodeLocation: () => null,
    updateNodeSourceCodeLocation() {}
  }
}

class Heavy extends Error {}
// The elements the algorithm makes of a document; null past a bound.
export function parsedElements(html: string): number | null {
  let elements = 0,
    nesting = 0,
    formatting = 0,
    attributeText = 0,
    textWork = 0,
    documentWide = 0,
    interrupted = false
  const within = () => {
    if (
      elements > MAX_ELEMENTS ||
      nesting > MAX_NESTING_WORK ||
      formatting > MAX_FORMATTING_WORK ||
      attributeText > MAX_ATTRIBUTE_TEXT ||
      textWork > MAX_TEXT_WORK ||
      documentWide > MAX_DOCUMENT_WIDE
    )
      throw new Heavy()
  }
  // The formatting elements a walk of them passes: back to the last table cell or the like,
  // where Chromium's stops too.
  const formattingOpen = () => {
    const entries = parser.activeFormattingElements.entries
    let open = 0
    while (open < entries.length && 'element' in entries[open]!) open++
    return open
  }
  const adapter = counting({
    element(tag, attrs) {
      elements++
      formatting += formattingOpen()
      attributeText += attrs.length * PER_ATTRIBUTE
      for (const attr of attrs) attributeText += attr.name.length + attr.value.length
      if (DOCUMENT_WIDE.has(tag)) {
        documentWide++
        // The title and the base address are looked for through the whole document.
        if (tag === 'title' || tag === 'base') nesting += elements
      }
      within()
    },
    // A comment is a node to make, walk and sanitize like any other.
    comment() {
      elements++
      interrupted = true
      within()
    },
    // Text right after text is one run to Chromium however parse5 hands it over; only a tag or
    // a comment in between makes it add to the node again.
    text(parent, length) {
      if (interrupted) textWork += Math.min(parent.tail, TEXT_COPIED)
      interrupted = false
      parent.tail += length
      within()
    },
    appended(parent, child) {
      parent.tail = 0
      const auto = child.tag === 'bdi' || child.attrs.some((attr) => attr.name === 'dir' && attr.value.trim().toLowerCase() === 'auto')
      child.auto = auto ? child : parent.auto
      if (parent.auto) {
        nesting += parent.auto.children.length * PER_SIBLING_IN_AUTO
        within()
      }
    },
    // Chromium puts every new attribute of a repeated <html> or <body> on the first one.
    adopted(recipient, attrs) {
      for (const attr of attrs) if (!recipient.attrs.some((held) => held.name === attr.name)) recipient.attrs.push(attr)
      if (recipient.attrs.length > MAX_ATTRIBUTES) throw new Heavy()
    }
  })
  const parser: Parser<CountedMap> = new Parser({ treeAdapter: adapter, scriptingEnabled: false })
  // What each tag costs before it makes anything: a walk of the open elements, and of the
  // formatting elements (a start tag is compared with each of those, attribute by attribute).
  const tag = (attrs: number) => {
    interrupted = true
    nesting += parser.openElements.stackTop + 1
    formatting += formattingOpen() * (1 + (attrs * attrs) / 256)
    within()
  }
  const onStartTag = parser.onStartTag.bind(parser),
    onEndTag = parser.onEndTag.bind(parser)
  parser.onStartTag = (token) => (tag(token.attrs.length), onStartTag(token))
  parser.onEndTag = (token) => (tag(0), onEndTag(token))
  // parse5's own cost per attribute is the number already on the tag.
  const tokenizer = parser.tokenizer as unknown as { _createAttr(first: string): void; currentToken: { attrs?: unknown[] } | null }
  const createAttr = tokenizer._createAttr.bind(tokenizer)
  tokenizer._createAttr = (first) => {
    if ((tokenizer.currentToken?.attrs?.length ?? 0) >= MAX_ATTRIBUTES) throw new Heavy()
    createAttr(first)
  }
  try {
    parser.tokenizer.write(html, true)
  } catch (error) {
    if (!(error instanceof Heavy)) throw error
    return null
  }
  return elements
}

// The mail as the window may parse it: as written when it is too short to be heavy however it
// is arranged; else with the elements above renamed; null when it is heavy.
const readable = new Map<string, string | null>()
export function parseable(html: string): string | null {
  if (fewTags(html)) return html
  const known = readable.get(html)
  if (known !== undefined) return known
  const shared = html.replace(UNSHARED, '<$1vp-$2')
  const read = parsedElements(READ_IN_BODY + shared) === null ? null : shared
  readable.set(html, read)
  if (readable.size > 32) readable.delete(readable.keys().next().value!)
  return read
}
export const heavyForBrowser = (html: string) => parseable(html) === null

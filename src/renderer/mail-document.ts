import DOMPurify from 'dompurify'
import { linkifyText } from '../shared/text'
import { HIDDEN_CONTENTS, parseable, READ_IN_BODY } from '../shared/html-cost'
import { readerFont } from '../shared/platform'
import { admit, verdictOf } from './verdicts'
// For whoever prepares a body as soon as main has answered for it (the composer, the desktop checks).
export { whenProbed } from './verdicts'
import type { RemoteImage, Result } from '../shared/contracts'
import type { Declared } from '../shared/reader-colors'
import {
  BACKGROUND_ELEMENTS,
  REMOTE_IMAGE_COUNT,
  backgroundAttributeUrl,
  remoteImageUrl,
  srcsetCandidate,
  styleUrls
} from '../shared/remote-images'
import {
  DARK,
  LIGHT,
  adapt,
  adaptValue,
  formatColor,
  parseColor,
  roleOf,
  type Mode
} from '../shared/mail-colors'

// Scripts stay disabled; popups are allowed only so a clicked link reaches main's validated opener.
export const READER_SANDBOX = 'allow-popups allow-popups-to-escape-sandbox'

const TAGS = [
  'p',
  'br',
  'div',
  'span',
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'strike',
  'small',
  'big',
  'sub',
  'sup',
  'font',
  'center',
  'blockquote',
  'pre',
  'code',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'caption',
  'colgroup',
  'col',
  'tr',
  'td',
  'th',
  'a',
  'img',
  'style'
]
const ATTRIBUTES = [
  'colspan',
  'rowspan',
  'dir',
  'lang',
  'src',
  'alt',
  'href',
  'title',
  'style',
  'class',
  'align',
  'valign',
  'bgcolor',
  'color',
  'face',
  'size',
  'width',
  'height',
  'border',
  'cellpadding',
  'cellspacing',
  'span'
]

// A body image resolved from the message's own parts: its data URL and, when its header says,
// the size it lays out at.
export type InlineImage = { src: string; width?: number; height?: number; darkOnClear?: boolean }
// An image a part of the message carries: loaded, or (`waiting`) still loading, or never shown.
export type InlinePart = InlineImage | { waiting: boolean }
// A remote image as the reader holds it: loaded (decoded here, with its size), a tracker or
// tracking pixel main never asked for or dropped, or one that didn't load.
export type RemoteView =
  | { status: 'loaded'; src: string; width?: number; height?: number; svg: boolean; darkOnClear?: boolean }
  | { status: 'blocked' }
  | { status: 'failed'; retry: boolean }
// What main answered for a shown body's remote images, by URL.
export type RemoteImages = Record<string, RemoteView>
const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp|svg\+xml);base64,[a-zA-Z0-9+/=]+$/
const RASTER_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,[a-zA-Z0-9+/=]+$/
// The light ground a dark logo on a transparent background gets there, so it stays readable.
const BACKDROP: [string, string][] = [
  ['background-color', '#e4e6ec'],
  ['padding', '4px 6px'],
  ['border-radius', '6px'],
  ['box-sizing', 'border-box']
]
// A transparent pixel: an image's declared space, holding nothing, with no request.
const TRANSPARENT = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
// A colour as mail writes it on <body>: hex (also without its #), a name, rgb() or hsl().
const COLOR = /^(#[0-9a-f]{3,8}|[a-z]{3,30}|(?:rgb|hsl)a?\([\d\s.,%/a-z-]{1,60}\))$/i
const color = (value: string | null | undefined) => {
  const trimmed = (value ?? '').trim()
  const hex = /^[0-9a-f]{6}$/i.test(trimmed) ? `#${trimmed}` : trimmed
  return COLOR.test(hex) ? hex : ''
}
// `value` with each "url(" (any case) up to its first ")" replaced by a space, in one pass: once
// no ")" follows, no later "url(" can close either.
function withoutUrls(value: string) {
  const find = /url\(/gi
  let out = '',
    from = 0
  for (let match = find.exec(value); match; match = find.exec(value)) {
    const close = value.indexOf(')', match.index + 4)
    if (close < 0) break
    out += `${value.slice(from, match.index)} `
    from = find.lastIndex = close + 1
  }
  return out + value.slice(from)
}
// The colour-like tokens of a background shorthand: hex, rgb()/hsl() and words. A function is only
// looked for before the value's last ")", so no "rgb(" ever scans to the end in vain.
const TOKENS = /#[0-9a-f]{3,8}\b|(?:rgb|hsl)a?\([^)]*\)|\b[a-z]{3,30}\b/gi
const WORDS = /#[0-9a-f]{3,8}\b|\b[a-z]{3,30}\b/gi
function colorWords(value: string) {
  const cut = value.lastIndexOf(')') + 1
  return [...(value.slice(0, cut).match(TOKENS) ?? []), ...(value.slice(cut).match(WORDS) ?? [])]
}
// The colour a body style declares: the property itself, or the colour in a background shorthand.
// Each declaration is read in passes linear in its length, however long or malformed it is.
export function declaredColor(style: string, property: 'color' | 'background-color') {
  let found = ''
  for (const part of style.split(';')) {
    const colon = part.indexOf(':')
    const name = colon < 0 ? '' : part.slice(0, colon).trim().toLowerCase()
    if (name !== property && !(property === 'background-color' && name === 'background')) continue
    let written = part.slice(colon + 1).trim()
    if (written.slice(-10).toLowerCase() === '!important') written = written.slice(0, -10).trimEnd()
    const value = withoutUrls(written)
    found =
      name === property
        ? color(value)
        : colorWords(value)
            .map(color)
            .find((token) => token && !/^(none|url|top|left|right|bottom|center|repeat|no|fixed|scroll|local|cover|contain|auto|inherit|initial|unset|border|padding|content|box|space|round|x|y)$/i.test(token)) ?? found
  }
  return found
}

// A style with what could load or run neutralized: each url() but a bare data:image/ one, each
// @import up to its ";", and each expression( becomes "none". One pass: a url() ends at its first
// ")", and one no ")" follows (which CSS closes at the end of the text) takes the rest with it.
export function neutralizedStyle(value: string, tokens = false) {
  const find = /url\(|@import|expression\s*\(/gi
  let out = '',
    from = 0,
    // The first ")" at or after the url() looked at, -1 once there is none.
    close = -2
  for (let match = find.exec(value); match; match = find.exec(value)) {
    const at = match.index
    let end: number
    if (match[0].length === 4) {
      const inside = at + 4
      if (close !== -1 && close < inside) close = value.indexOf(')', inside)
      // One CSS would close at the end of the text: everything from it goes.
      if (close < 0) {
        out += `${value.slice(from, at)}none`
        return out
      }
      // A data: image, and a numbered remote image's token (src/main/measure.ts), stay, quoted as
      // the engine writes them or not.
      const quoted = value[inside] === '"' || value[inside] === "'" ? inside + 1 : inside
      if (!/\s/.test(value[quoted] ?? '') && (/^data:image\//i.test(value.slice(quoted, quoted + 11)) || (tokens && TOKEN_URL.test(value.slice(quoted, quoted + 48))))) {
        find.lastIndex = at + 1
        continue
      }
      end = close + 1
    } else if (match[0][0] === '@') {
      const semicolon = value.indexOf(';', at + 7)
      end = semicolon < 0 ? value.length : semicolon + 1
    } else end = at + match[0].length
    out += `${value.slice(from, at)}none`
    from = find.lastIndex = end
  }
  return out + value.slice(from)
}

// Whether a mail says it is made for dark backgrounds too, read from the whole message before
// sanitizing: a color-scheme (meta, supported-color-schemes, or CSS) that includes dark, and
// prefers-color-scheme: dark rules (and whether they repaint a background). "only light" is no
// such claim.
const NONE: Declared = { scheme: false, media: false, mediaBackground: false }
const darkScheme = (value: string | null | undefined) => /(^|\s)dark(\s|$)/i.test((value ?? '').slice(0, 200).trim())
function declaredDark(root: HTMLElement, sheets: string): Declared {
  const found = { ...NONE }
  for (const meta of root.querySelectorAll('meta[name]')) {
    const name = (meta.getAttribute('name') ?? '').trim().toLowerCase()
    if ((name === 'color-scheme' || name === 'supported-color-schemes') && darkScheme(meta.getAttribute('content')))
      found.scheme = true
  }
  const css = sheets.slice(0, 2_000_000)
  const lower = css.toLowerCase()
  for (let at = lower.indexOf('color-scheme'); at >= 0; at = lower.indexOf('color-scheme', at + 12)) {
    if (lower[at - 1] === '-' && lower.slice(at - 7, at) !== 'ported-') continue
    let index = at + 12
    while (lower[index] === ' ' || lower[index] === '\t' || lower[index] === '\n') index++
    if (lower[index] !== ':') continue
    const end = lower.slice(index + 1, index + 201).search(/[;}]/)
    if (darkScheme(lower.slice(index + 1, end < 0 ? index + 201 : index + 1 + end))) found.scheme = true
  }
  // Each @media prelude once; a dark one's block is read up to its closing brace, so blocks are
  // read once each.
  for (let at = lower.indexOf('@media'); at >= 0; ) {
    const open = lower.indexOf('{', at)
    if (open < 0) break
    const prelude = lower.slice(at, open)
    if (/prefers-color-scheme\s*:\s*dark/.test(prelude.slice(0, 500))) {
      found.media = true
      let depth = 1,
        index = open + 1
      for (; index < lower.length && depth; index++) {
        if (lower[index] === '{') depth++
        else if (lower[index] === '}') depth--
      }
      if (/background/.test(lower.slice(open, index))) found.mediaBackground = true
      at = lower.indexOf('@media', index)
    } else at = lower.indexOf('@media', open)
  }
  return found
}

// ---- Style text read as CSS reads it ----

// The tokens of style text by the tokenizing rules of CSS Syntax Level 3 (comments; strings with
// their escapes and line ends; escapes elsewhere; url() tokens; numbers with their units; hash and
// at-keyword names; CDO and CDC), one walk linear in its length. Each token is reported by its
// kind, its extent, its name as CSS reads it (escapes resolved: an ident, function, at-keyword or
// hash) and whether it runs unclosed to the end (a comment, string or url()). The visitor
// returning false ends the walk. Nothing is decided by matching text.
const SPACE = 0,
  COMMENT = 1,
  IDENT = 2,
  FUNCTION = 3,
  AT = 4,
  HASH = 5,
  STRING = 6,
  URL_TOKEN = 7,
  NUMBER = 8,
  DELIM = 9,
  OPEN = 10,
  CLOSE = 11,
  SEMICOLON = 12,
  COLON = 13,
  CDO = 14,
  CDC = 15
type CssVisit = (kind: number, start: number, end: number, name: string, unclosed: boolean) => boolean | void
const isNewline = (c: number) => c === 10 || c === 12 || c === 13
const isSpace = (c: number) => c === 32 || c === 9 || isNewline(c)
const isDigit = (c: number) => c >= 48 && c <= 57
const isHex = (c: number) => isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)
// (U+0000 reads as U+FFFD, a name code point.)
const isNameStart = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c >= 0x80 || c === 0
const isNameChar = (c: number) => isNameStart(c) || isDigit(c) || c === 45
const nonPrintable = (c: number) => (c >= 1 && c <= 8) || c === 11 || (c >= 14 && c <= 31) || c === 127
// The bracket that closes one ("{", "(" or "[").
const closerOf = (c: number) => (c === 123 ? 125 : c === 40 ? 41 : 93)
function cssTokens(text: string, visit: CssVisit) {
  const n = text.length
  const code = (i: number) => (i < n ? text.charCodeAt(i) : -1)
  // A backslash at i that escapes what follows it (not a line end).
  const escapes = (i: number) => code(i) === 92 && !isNewline(code(i + 1))
  // An escape whose backslash is just before i: where it ends, and the code point it stands for.
  const escape = (i: number): [number, number] => {
    if (!isHex(code(i))) return i < n ? [i + 1, code(i)] : [i, 0xfffd]
    let end = i
    while (end - i < 6 && isHex(code(end))) end++
    let point = Number.parseInt(text.slice(i, end), 16)
    if (!point || (point >= 0xd800 && point <= 0xdfff) || point > 0x10ffff) point = 0xfffd
    if (code(end) === 13 && code(end + 1) === 10) end += 2
    else if (isSpace(code(end))) end++
    return [end, point]
  }
  const startsName = (i: number) =>
    code(i) === 45 ? isNameStart(code(i + 1)) || code(i + 1) === 45 || escapes(i + 1) : isNameStart(code(i)) || escapes(i)
  const startsNumber = (i: number) => {
    const c = code(i)
    if (c === 43 || c === 45) return isDigit(code(i + 1)) || (code(i + 1) === 46 && isDigit(code(i + 2)))
    return c === 46 ? isDigit(code(i + 1)) : isDigit(c)
  }
  // A name from i: where it ends, and what it reads as (its first 256 code points).
  const nameOf = (i: number): [number, string] => {
    const start = i
    while (i < n && code(i) !== 0 && isNameChar(code(i))) i++
    let value = text.slice(start, Math.min(i, start + 256))
    if (!escapes(i) && code(i) !== 0) return [i, value]
    for (;;) {
      const c = code(i)
      if (c >= 0 && isNameChar(c)) {
        if (value.length < 256) value += c === 0 ? '\ufffd' : String.fromCharCode(c)
        i++
      } else if (escapes(i)) {
        const [end, point] = escape(i + 1)
        if (value.length < 256) value += String.fromCodePoint(point)
        i = end
      } else return [i, value]
    }
  }
  const number = (i: number) => {
    if (code(i) === 43 || code(i) === 45) i++
    while (isDigit(code(i))) i++
    if (code(i) === 46 && isDigit(code(i + 1))) for (i += 2; isDigit(code(i)); ) i++
    const e = code(i)
    if ((e === 69 || e === 101) && (isDigit(code(i + 1)) || ((code(i + 1) === 43 || code(i + 1) === 45) && isDigit(code(i + 2)))))
      for (i += isDigit(code(i + 1)) ? 1 : 2; isDigit(code(i)); ) i++
    return i
  }
  // A string from just after its quote: past its closing quote, or up to (not past) the line end
  // that ends it unclosed; and whether it ran to the end.
  const string = (i: number, quote: number): [number, boolean] => {
    for (;;) {
      const c = code(i)
      if (c === -1) return [n, true]
      if (c === quote) return [i + 1, false]
      if (isNewline(c)) return [i, false]
      if (c !== 92) i++
      else if (i + 1 >= n) return [n, true]
      else if (isNewline(code(i + 1))) i += code(i + 1) === 13 && code(i + 2) === 10 ? 3 : 2
      else i = escape(i + 1)[0]
    }
  }
  // What is left of a malformed url() token: up to and past its ")".
  const remnants = (i: number): [number, boolean] => {
    for (;;) {
      const c = code(i)
      if (c === -1) return [n, true]
      if (c === 41) return [i + 1, false]
      i = escapes(i) ? escape(i + 1)[0] : i + 1
    }
  }
  // An unquoted url() token from its first code point after "url(" and white space.
  const url = (i: number): [number, boolean] => {
    for (;;) {
      const c = code(i)
      if (c === -1) return [n, true]
      if (c === 41) return [i + 1, false]
      if (isSpace(c)) {
        while (isSpace(code(i))) i++
        return code(i) === 41 ? [i + 1, false] : code(i) === -1 ? [n, true] : remnants(i)
      }
      if (c === 34 || c === 39 || c === 40 || nonPrintable(c)) return remnants(i + 1)
      if (c === 92) {
        if (!escapes(i)) return remnants(i + 1)
        i = escape(i + 1)[0]
      } else i++
    }
  }
  for (let i = 0; i < n; ) {
    const c = code(i),
      start = i
    let kind = DELIM,
      name = '',
      unclosed = false
    if (c === 47 && code(i + 1) === 42) {
      const end = text.indexOf('*/', i + 2)
      unclosed = end < 0
      i = unclosed ? n : end + 2
      kind = COMMENT
    } else if (isSpace(c)) {
      while (isSpace(code(i))) i++
      kind = SPACE
    } else if (c === 34 || c === 39) {
      ;[i, unclosed] = string(i + 1, c)
      kind = STRING
    } else if (c === 40 || c === 91 || c === 123) {
      i++
      kind = OPEN
    } else if (c === 41 || c === 93 || c === 125) {
      i++
      kind = CLOSE
    } else if (c === 59) {
      i++
      kind = SEMICOLON
    } else if (c === 58) {
      i++
      kind = COLON
    } else if (startsNumber(i)) {
      i = number(i)
      if (startsName(i)) i = nameOf(i)[0]
      else if (code(i) === 37) i++
      kind = NUMBER
    } else if (c === 45 && code(i + 1) === 45 && code(i + 2) === 62) {
      i += 3
      kind = CDC
    } else if (c === 60 && code(i + 1) === 33 && code(i + 2) === 45 && code(i + 3) === 45) {
      i += 4
      kind = CDO
    } else if (startsName(i)) {
      ;[i, name] = nameOf(i)
      kind = IDENT
      if (code(i) === 40) {
        i++
        kind = FUNCTION
        if (name.toLowerCase() === 'url') {
          let first = i
          while (isSpace(code(first))) first++
          if (code(first) !== 34 && code(first) !== 39) {
            ;[i, unclosed] = url(first)
            kind = URL_TOKEN
          }
        }
      }
    } else if (c === 35 && (isNameChar(code(i + 1)) || escapes(i + 1))) {
      ;[i, name] = nameOf(i + 1)
      kind = HASH
    } else if (c === 64 && startsName(i + 1)) {
      ;[i, name] = nameOf(i + 1)
      kind = AT
    } else i++
    if (visit(kind, start, i, name, unclosed) === false) return
  }
}

// Chromium's CSS parser recurses on nested blocks, brackets and functions, and some thousands deep
// it crashes the window's renderer outright (no code can catch that); every parse of mail HTML
// (DOMParser, DOMPurify) parses its <style> sheets, and the frame resolves var() references
// recursively, crashing on chains some thousands long. So no style text nesting deeper than this,
// and no body with more var() references than that, reaches the engine.
const MAX_CSS_DEPTH = 128
const MAX_CSS_VARS = 4000
// How deep style text nests (blocks, brackets and functions as CSS pairs them; a closing bracket
// closes only the block opened last, and only if of its kind) past the bound (`deep`), and how many
// var() references it makes.
function cssShape(text: string, limit = MAX_CSS_DEPTH) {
  const open: number[] = []
  let deep = false,
    vars = 0
  cssTokens(text, (kind, start, _end, name) => {
    if (kind === OPEN || kind === FUNCTION) {
      if (kind === FUNCTION && name.toLowerCase() === 'var') vars++
      if (open.push(kind === FUNCTION ? 41 : closerOf(text.charCodeAt(start))) <= limit) return
      deep = true
      return false
    }
    if (kind === CLOSE && open[open.length - 1] === text.charCodeAt(start)) open.pop()
  })
  return { deep, vars }
}
// Below this many characters that can open a block (brackets, and character references, which can
// be one in an attribute or an SVG sheet), no style text in a body can nest or refer that deep.
const FEW_OPENERS = 1000
function fewOpeners(html: string) {
  let count = 0
  for (let at = 0; at < html.length; at++) {
    const c = html.charCodeAt(at)
    const opener =
      c === 123 || c === 40 || c === 91 || (c === 38 && (html.charCodeAt(at + 1) === 35 || /^l(?:cub|brace|par|sqb|brack)/i.test(html.slice(at + 1, at + 7))))
    if (opener && ++count >= FEW_OPENERS) return false
  }
  return true
}
// The elements a body may have for the reader to build its document.
const MAX_ELEMENTS = 200_000
// Past this many documents (nested <template>s) or styles a body isn't looked through.
const MAX_INERT_ROOTS = 200
const MAX_INERT_STYLES = 20_000
const boundedBodies = new Map<string, string>()
// Mail HTML whose styles stay within the bounds, for every parse of it: as written when its raw text
// has too few characters that could open a block for any to matter; otherwise read first in an
// inert <template> (whose contents parse no CSS; character references and CDATA read as the frame
// reads them), each style sheet and style attribute too deep left out, and, past the body's var()
// bound, each one that refers to any, then written again (its <html> and <body> attributes don't
// survive that). Empty when even that can't be read within bounds, or when parsing it at all
// would cost far more than its length (`parseable`, which also renames the few elements Chromium
// reads by rules of its own): the message then shows its text. Empty too while main hasn't said the
// window may prepare it (`verdictOf`): every parse of mail in the window comes through here.
export function boundedHtml(written: string) {
  if (!written) return written
  if (verdictOf(written) !== 'ok') return ''
  const html = parseable(written)
  if (html === null) return ''
  if (fewOpeners(html)) return html
  const known = boundedBodies.get(html)
  if (known !== undefined) return known
  let bounded = ''
  try {
    const read = (written: string) => {
      // Read in a body, as every other parse of the mail is (and as `parseable` counted it).
      const template = document.createElement('template')
      template.innerHTML = READ_IN_BODY + written
      template.content.firstChild?.remove()
      const roots: DocumentFragment[] = [template.content]
      const styles: { text: string; drop: () => void }[] = []
      for (let at = 0; at < roots.length; at++) {
        if (at >= MAX_INERT_ROOTS) return null
        const root = roots[at]!
        for (const sheet of root.querySelectorAll('style')) styles.push({ text: sheet.textContent ?? '', drop: () => void (sheet.textContent = '') })
        for (const element of root.querySelectorAll('[style]'))
          styles.push({ text: element.getAttribute('style') ?? '', drop: () => element.removeAttribute('style') })
        for (const inner of root.querySelectorAll('template')) roots.push((inner as HTMLTemplateElement).content)
        if (styles.length > MAX_INERT_STYLES) return null
      }
      const shapes = styles.map((style) => cssShape(style.text))
      const vars = shapes.reduce((sum, shape) => sum + (shape.deep ? 0 : shape.vars), 0)
      return { template, drops: styles.filter((_style, at) => shapes[at]!.deep || (vars > MAX_CSS_VARS && shapes[at]!.vars > 0)) }
    }
    const first = read(html)
    if (first && !first.drops.length) bounded = html
    else if (first) {
      for (const style of first.drops) style.drop()
      const written = first.template.innerHTML
      // Written again, it must read the same way: every style within bounds.
      const again = read(written)
      if (again && !again.drops.length) bounded = written
    }
  } catch {
    bounded = ''
  }
  boundedBodies.set(html, bounded)
  if (boundedBodies.size > 8) boundedBodies.delete(boundedBodies.keys().next().value!)
  return bounded
}

// Where a link goes, for its tooltip: the address that opens, its host as the browser resolves it
// (a look-alike name shows as xn--…) and without the "name@" that can pose as one, cut to what a
// tooltip shows.
function linkTitle(href: string) {
  try {
    const url = new URL(href)
    if (url.protocol !== 'mailto:') url.username = url.password = ''
    return url.href.length > 300 ? `${url.href.slice(0, 299)}…` : url.href
  } catch {
    return ''
  }
}

// What only a full parse of the message can keep, done before sanitizing:
// - Each <style> sheet as written, its @import statements gone and each "<" that could read as
//   markup made something CSS reads the same (see escapedCss()), so DOMPurify keeps it (Outlook
//   writes <style><!-- p.MsoNormal{margin:0} --></style>).
// - <video> and <audio>, which DOMPurify removes with their fallback: their poster inside a link to
//   the source (or the link alone), then the fallback content.
// - An <img> named only by its srcset: its candidate as its src. A legacy background attribute
//   (body, table, td, th, tr): as a background-image on the element's style.
// - The colours on <body>, which sanitizing drops with the element, and the attributes its rules
//   can select it by (class, dir, lang): returned to be set again on the reader's own body.
// - Whether the mail declares dark support.
// The images the prepared body names (`sources`, each src as written, posters included) are what
// the reader loads for it, so discovery and the document come from this one pass.
function prepare(html: string) {
  const document = new DOMParser().parseFromString(READ_IN_BODY + html, 'text/html')
  // A body past this many elements is shown as its text part instead (see safely()).
  if (document.getElementsByTagName('*').length > MAX_ELEMENTS) throw new RangeError('This message has too many elements to show.')
  for (const style of document.querySelectorAll('style')) style.textContent = editSheet(style.textContent ?? '', () => false, () => undefined)
  for (const media of document.querySelectorAll('video, audio')) {
    const video = media.localName === 'video'
    const source =
      media.getAttribute('src') || media.querySelector('source[src]')?.getAttribute('src') || ''
    const poster = video ? media.getAttribute('poster') : null
    const replacement = document.createDocumentFragment()
    let url = false
    try {
      url = ['http:', 'https:'].includes(new URL(source).protocol)
    } catch {
      url = false
    }
    if (url || poster) {
      const link = document.createElement(url ? 'a' : 'span')
      if (url) link.setAttribute('href', source)
      if (poster) {
        const image = document.createElement('img')
        image.setAttribute('src', poster)
        image.setAttribute('alt', video ? 'Video' : 'Audio')
        link.append(image)
      } else link.textContent = video ? 'Open video' : 'Open audio'
      replacement.append(link)
    }
    for (const child of [...media.childNodes])
      if (!(child instanceof Element && ['source', 'track'].includes(child.localName))) replacement.append(child)
    media.replaceWith(replacement)
  }
  const body = document.body
  // An <img> with only a srcset shows its candidate at that candidate's density (a 2x one at half
  // its pixels), as a browser draws it.
  const densities = new Map<string, number>()
  for (const img of body.querySelectorAll('img[srcset]')) {
    if ((img.getAttribute('src') ?? '').trim()) continue
    const srcset = img.getAttribute('srcset') ?? ''
    const candidate = srcsetCandidate(srcset)
    if (!candidate) continue
    img.setAttribute('src', candidate)
    const at = srcset.indexOf(candidate)
    const density = at < 0 ? null : /^\s+(\d*\.?\d+)x(?=\s|,|$)/i.exec(srcset.slice(at + candidate.length))
    const value = density ? Number.parseFloat(density[1]!) : 1
    if (value > 0 && value !== 1 && value <= 8) densities.set(candidate.trim(), value)
  }
  for (const element of body.querySelectorAll('[background]')) {
    const url = BACKGROUND_ELEMENTS.has(element.localName) ? backgroundAttributeUrl(element.getAttribute('background')) : null
    // Before the style's own declarations, which outweigh it as they outweigh the attribute.
    if (url) addStyle(element, [['background-image', `url(${url})`]], true)
  }
  const sources = [...new Set([...body.querySelectorAll('img[src]')].map((img) => (img.getAttribute('src') ?? '').trim()))]
  const style = body.getAttribute('style') ?? ''
  const colors = {
    background: color(body.getAttribute('bgcolor')),
    text: color(body.getAttribute('text')),
    link: color(body.getAttribute('link')),
    styleBackground: declaredColor(style, 'background-color'),
    styleText: declaredColor(style, 'color')
  }
  const sheets = [...body.querySelectorAll('style')].map((sheet) => sheet.textContent ?? '').join('\n')
  const declared = declaredDark(body, `${sheets}\n${style}\n${document.documentElement.getAttribute('style') ?? ''}`)
  return { html: body.innerHTML, colors, attributes: bodyAttributes(body), sources, declared, densities, background: bodyBackground(body) }
}
// The picture a <body> paints behind the mail (its background attribute, then its style's
// background images and how they are placed), as declarations for the reader's own body, which
// numbers its images and is measured like any element's. Its colour is the body's colours' (above),
// so the dark reader adapts it like theirs.
function bodyBackground(body: HTMLElement) {
  const declarations: string[] = []
  const attribute = backgroundAttributeUrl(body.getAttribute('background'))
  if (attribute) declarations.push(`background-image:url(${attribute})`)
  const style = body.getAttribute('style') ?? ''
  for (const declaration of writtenStyle(style, false).declarations) {
    const name = declaration.name.toLowerCase()
    const colon = style.indexOf(':', declaration.start)
    if (colon < 0 || colon >= declaration.end) continue
    let value = style.slice(colon + 1, declaration.end).trim()
    if (value.slice(-10).toLowerCase() === '!important') value = value.slice(0, -10).trimEnd()
    if (name === 'background-image' && declaration.loads) declarations.push(`background-image:${value}`)
    else if (name === 'background' && declaration.loads) {
      // The shorthand's pictures only: its colour is the body's colour, read above.
      const urls = styleUrls(value)
      if (urls.length) declarations.push(`background-image:${urls.map((url) => value.slice(url.start, url.end)).join(',')}`)
    } else if (['background-repeat', 'background-position', 'background-size', 'background-attachment'].includes(name))
      declarations.push(`${name}:${value}`)
  }
  return declarations.some((value) => value.startsWith('background-image:')) ? declarations.join(';') : ''
}
// The body's class, dir and lang as attribute text, each only in a form that can't leave its quotes.
function bodyAttributes(body: HTMLElement) {
  const classes = (body.getAttribute('class') ?? '')
    .split(/\s+/)
    .filter((name) => /^[^"'<>&=`]{1,100}$/.test(name))
    .slice(0, 20)
  const dir = (body.getAttribute('dir') ?? '').trim().toLowerCase()
  const lang = (body.getAttribute('lang') ?? '').trim()
  return [
    classes.length ? ` class="${classes.join(' ')}"` : '',
    ['ltr', 'rtl', 'auto'].includes(dir) ? ` dir="${dir}"` : '',
    /^[a-zA-Z]{1,8}(?:-[a-zA-Z0-9]{1,8}){0,4}$/.test(lang) ? ` lang="${lang}"` : ''
  ].join('')
}
const SANITIZE = {
  ALLOWED_TAGS: TAGS,
  ALLOWED_ATTR: ATTRIBUTES,
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  ADD_FORBID_CONTENTS: HIDDEN_CONTENTS,
  FORCE_BODY: true
}

// Whether a body shows anything, read from the document the reader would make of it (a video or
// audio already its poster or link, what sanitizing removes gone): text other than style sheets,
// an image or a rule. Plain text counts when it isn't blank.
export function showsBody(html: string, text: string) {
  if (text.trim()) return true
  const bounded = boundedHtml(html)
  if (!bounded) return false
  try {
    const document = new DOMParser().parseFromString(`<body>${DOMPurify.sanitize(prepare(bounded).html, SANITIZE)}`, 'text/html')
    for (const style of document.querySelectorAll('style')) style.remove()
    return !!document.body.textContent?.replace(/[\s​]/g, '') || !!document.querySelector('img, hr')
  } catch {
    // Shown, so the reader's own fallback (its text, or the line saying it can't) appears.
    return true
  }
}

// Whether an image decodes, in the engine the reader's frame draws it with, and its size as decoded
// (a photo's orientation applied). A raster image is decoded to a bitmap that is let go at once: an
// <img> decoded in the window would stay in its decode cache at full size (107 MB of them after 20
// conversations), though the window never paints it. An SVG (no bitmap) is decoded as an <img>.
// A part whose bytes only start like an image (a PNG signature and nothing after it) doesn't decode.
export async function decodedImage(value: { mimeType: string; content: string }): Promise<{ width: number; height: number } | null> {
  if (value.mimeType !== 'image/svg+xml' && typeof createImageBitmap === 'function')
    try {
      const binary = atob(value.content)
      const bytes = new Uint8Array(binary.length)
      for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
      const bitmap = await createImageBitmap(new Blob([bytes], { type: value.mimeType }))
      const size = { width: bitmap.width, height: bitmap.height }
      bitmap.close()
      return size
    } catch {
      return null
    }
  const image = new Image()
  image.src = `data:${value.mimeType};base64,${value.content}`
  try {
    await image.decode()
    return { width: image.naturalWidth, height: image.naturalHeight }
  } catch {
    return null
  } finally {
    image.src = ''
  }
}
export const imageDecodes = async (value: { mimeType: string; content: string }) => !!(await decodedImage(value))

// What main answered for a body's remote images, as the reader shows them: each loaded one decoded
// here first (one that doesn't decode didn't load; one that decodes to 2×2 or less is a tracking
// pixel), with the size it lays out at.
export async function remoteViews(images: RemoteImage[]): Promise<Record<string, RemoteView>> {
  const views: Record<string, RemoteView> = {}
  // Three decodes at a time: each one holds its whole bitmap.
  let next = 0
  const decode = async () => {
    while (next < images.length) await view(images[next++]!)
  }
  const view = async (image: RemoteImage) => {
    if (image.status !== 'loaded') {
      views[image.url] = image.status === 'blocked' ? { status: 'blocked' } : { status: 'failed', retry: image.retry }
      return
    }
    const src = `data:${image.mimeType};base64,${image.content}`
    const decoded = await decodedImage(image)
    if (!decoded) {
      views[image.url] = { status: 'failed', retry: false }
      return
    }
    // Its size as decoded (a photo's orientation applied, as Chromium draws it); an SVG's as main read it.
    const svg = image.mimeType === 'image/svg+xml'
    const width = (svg ? image.width : decoded.width) || image.width || decoded.width,
      height = (svg ? image.height : decoded.height) || image.height || decoded.height
    if (width && height && width <= 2 && height <= 2) {
      views[image.url] = { status: 'blocked' }
      return
    }
    views[image.url] = {
      status: 'loaded',
      src,
      svg: image.mimeType === 'image/svg+xml',
      ...(image.darkOnClear ? { darkOnClear: true } : {}),
      ...(width > 0 && height > 0 ? { width, height } : {})
    }
  }
  await Promise.all([decode(), decode(), decode()])
  return views
}

// The reader's zoom for the app's text size, as both documents and the measurer read it.
export const readerZoom = (scale: number) => Math.min(Math.max(scale, 0.5), 3)

// How the reader shows a body: `light` in the light theme; in the dark theme `native`, `plain` or
// `designed`, as measuring decides it (reader-colors.ts), and `plain` until it has.
export type ReaderMode = 'light' | Mode
// What measuring returned for a body's colours in the dark theme.
export type MeasuredColors = NonNullable<Result<'measureMessage'>['colors']>

const QUOTE = 'blockquote, .gmail_quote, .gmail_quote_container'
// Elements marked for the measuring window, and remote images numbered, at most.
const MAX_MARKED = 20000
// The marker of the document's root (<html>), which a mail's sheets may paint too.
const ROOT = 100000
const MAX_IMAGES = REMOTE_IMAGE_COUNT * 3
// The URL a numbered remote image goes by in the document the measuring window lays out. Nothing
// ever loads it: that window allows data: only, and .invalid never resolves.
const TOKEN = 'https://image.volplane.invalid/'
// A whole token url(): the token and its number, closed.
const TOKEN_URL = /^https:\/\/image\.volplane\.invalid\/\d{1,3}["']?\)/
// An image's space while it loads when it declares no size.
const UNSIZED = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"/>')}`

const px = (value: string | null | undefined) => {
  const match = /^\s*([\d.]+)\s*(px)?\s*$/i.exec(value ?? '')
  return match ? Number(match[1]) : 0
}
type Template = {
  // Sanitized, hardened, marked (`data-vp`, quotes `data-vp-quote`), remote <img> numbered
  // (`data-vp-image`); colours as the sender wrote them.
  document: Document
  // In the dark theme, the same with plain mail's colours applied statically: what shows until
  // measuring returns the real ones, or if it fails.
  fallback: Document | null
  dark: boolean
  // The remote images the body names, by number.
  images: string[]
  numbers: Map<string, number>
  declared: Declared
  // The body's own colours and attributes, for the reader's <body>: as written, and for the fallback.
  colors: { css: string; own: string }
  fallbackColors: { css: string; own: string }
  attributes: string
  // The body's own background picture, its images numbered as tokens (`bodyBackground`).
  background: string
  // Inline !important colours and images, moved to rules on their element's mark (as written, and
  // for the fallback), so the reader's own rules on the mark can override them from the head.
  important: Moved[]
  // The name of the reader's own cascade layer, unknown to the mail: its !important rules win over
  // every rule the mail writes.
  layer: string
  // The density of the srcset candidate an <img> shows, by URL, where not 1x.
  densities: Map<string, number>
  fallbackImportant: Moved[]
}
// An element's inline !important declarations of managed properties, as the engine read them
// (name and value; each !important), moved to a rule on its mark.
type Moved = { id: number; declarations: [string, string][] }

// The properties the reader's own layer sets on an element (its colours, painted images and logo
// backdrops), as the engine lists a style's longhands (and their shorthands, where an engine lists
// those too): a mail's inline !important declaration of one moves to a rule on the element's mark
// ahead of the reader's (an inline !important declaration would win over every rule).
const MANAGED =
  /^(?:all|background|border(?:-(?:top|right|bottom|left|block|inline|color))?|-webkit-text-stroke|list-style|border-image|padding|border-radius|color|-webkit-text-fill-color|-webkit-text-stroke-color|background-(?:color|image)|border-(?:top|right|bottom|left|block-start|block-end|inline-start|inline-end)-color|list-style-image|border-image-source|content|padding-(?:top|right|bottom|left|block-start|block-end|inline-start|inline-end)|border-(?:top-left|top-right|bottom-left|bottom-right|start-start|start-end|end-start|end-end)-radius|box-sizing)$/
// A value as the engine serialised it that can stand in a rule of the head: outside its strings,
// nothing that ends or opens a block or a comment, its brackets balanced.
const contained = (value: string) => {
  const bare = value.replace(/"(?:[^"\\\n]|\\[^])*"|'(?:[^'\\\n]|\\[^])*'/g, '""')
  if (/[{};<"']|\/\*|\*\//.test(bare.replace(/""/g, ''))) return false
  let depth = 0
  for (const char of bare) {
    if (char === '(') depth++
    else if (char === ')' && --depth < 0) return false
  }
  return depth === 0
}

// ---- Styles edited where they are written ----
// The reader edits a mail's styles declaration by declaration in place: each declaration it has to
// change is read by the engine on its own and written back alone, and everything else stays as the
// sender wrote it. (A whole rule or style written back by the engine loses what it can't serialise:
// the longhands of a var() shorthand that a later longhand overrode.)
type Edit = { remove: true } | { value: string; important: boolean } | undefined
type Editor = (name: string, value: string, important: boolean) => Edit

// The engine's shorthands by each longhand they set, read once from the engine itself (a shorthand
// set to inherit lists its longhands): unprefixed ones first, `all` last.
let shorthands: Map<string, string[]> | null = null
// And the longhands each shorthand sets.
const longhands = new Map<string, string[]>()
function shorthandsOf(longhand: string) {
  if (!shorthands) {
    const found = new Map<string, string[]>()
    shorthands = found
    try {
      const scratch = document.createElement('div').style
      const names = new Set<string>()
      for (const key in scratch) {
        if (typeof (scratch as unknown as Record<string, unknown>)[key] !== 'string' || key === 'cssText') continue
        names.add(key.includes('-') ? key : key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`).replace(/^webkit-/, '-webkit-'))
      }
      const ordered = [...names].sort((one, two) => Number(one.startsWith('-')) - Number(two.startsWith('-')))
      for (const name of [...ordered, 'all']) {
        scratch.cssText = ''
        scratch.setProperty(name, 'inherit')
        if (scratch.length < 2 && scratch.item(0) === name) continue
        const parts: string[] = []
        for (let index = 0; index < scratch.length; index++) {
          const part = scratch.item(index)
          if (part === name) continue
          parts.push(part)
          found.set(part, [...(found.get(part) ?? []), name])
        }
        longhands.set(name, parts)
      }
    } catch {
      /* An engine that can't list them leaves such longhands as they read. */
    }
  }
  return shorthands.get(longhand) ?? []
}
// A declaration as written: its extent in its text (up to the semicolon or block end that ends it;
// `after`: past that semicolon),
// its name as CSS reads it (escapes resolved), whether it ends in !important, and whether its value
// names anything that could load (a url() or an image function).
type WrittenDeclaration = { start: number; end: number; after: number; name: string; important: boolean; loads: boolean; descriptor: boolean }
// The at-rules whose blocks hold descriptors, not properties (a style declaration can't read them).
const DESCRIPTOR_RULES = new Set([
  'property',
  'font-face',
  'counter-style',
  'font-palette-values',
  'font-feature-values',
  'swash',
  'annotation',
  'ornaments',
  'stylistic',
  'styleset',
  'character-variant',
  'view-transition',
  'color-profile'
])
const LOADS = new Set(['url', 'src', 'image', 'image-set', '-webkit-image-set', 'cross-fade', '-webkit-cross-fade', 'element', '-moz-element', 'paint', 'expression'])
// What of style text an edit can touch, in one walk, read as CSS reads rules and declarations (CSS
// Syntax Level 3, nesting included): every declaration at every depth (in style rules, the rules
// nested in them and the declarations after those, at-rule blocks, keyframes, descriptor blocks;
// a style attribute's own list; a descriptor of an at-rule such as @property or @font-face marked
// so), every @import statement and every @media rule's prelude. What is still open at the end
// closes there, as CSS closes it. `clean`: nothing is left open at the end.
function writtenStyle(text: string, sheet: boolean) {
  const declarations: WrittenDeclaration[] = []
  const imports: [number, number][] = []
  const media: [number, number][] = []
  // The blocks open around what is being read: true for the sheet's own level, which holds only
  // rules (whose preludes run on past semicolons); false for a block, which holds declarations and
  // rules alike.
  const blocks: { rules: boolean; at: string | null }[] = [{ rules: sheet, at: null }]
  type Item = { kind: 'maybe' | 'declaration' | 'rule' | 'at'; start: number; name: string; prelude: number; loads: boolean; last: number; before: number }
  let item: Item | null = null
  // Brackets and functions open within the item, by the code point that closes each.
  const nested: number[] = []
  let unclosed = false
  const done = (end: number, after = end) => {
    if (item?.kind === 'declaration')
      declarations.push({
        start: item.start,
        end,
        after,
        name: item.name,
        important: item.before === 33 && item.last === -2,
        loads: item.loads,
        descriptor: DESCRIPTOR_RULES.has(blocks[blocks.length - 1]!.at ?? '')
      })
    else if (item?.kind === 'at' && item.name.toLowerCase() === 'import') imports.push([item.start, end])
    item = null
  }
  const close = (start: number) => {
    done(start)
    if (blocks.length > 1) blocks.pop()
  }
  cssTokens(text, (kind, start, end, name, open) => {
    unclosed = open
    if (kind === SPACE || kind === COMMENT) return
    const code = text.charCodeAt(start)
    const loads = kind === URL_TOKEN || (kind === FUNCTION && LOADS.has(name.toLowerCase()))
    if (nested.length) {
      if (kind === OPEN || kind === FUNCTION) nested.push(kind === FUNCTION ? 41 : closerOf(code))
      else if (kind === CLOSE && nested[nested.length - 1] === code) nested.pop()
      if (item && loads) item.loads = true
      return
    }
    const rulesOnly = blocks[blocks.length - 1]!.rules
    if (!item) {
      if (kind === SEMICOLON || kind === CDO || kind === CDC) return
      if (kind === CLOSE) {
        if (code === 125 && blocks.length > 1) blocks.pop()
        return
      }
      item = { kind: kind === AT ? 'at' : kind === IDENT && !rulesOnly ? 'maybe' : 'rule', start, name, prelude: end, loads: false, last: 0, before: 0 }
      if (item.kind !== 'rule') return
    }
    if (item.kind === 'maybe') {
      if (kind === COLON) {
        item.kind = 'declaration'
        return
      }
      item.kind = 'rule'
    }
    if (item.kind === 'declaration') {
      if (kind === SEMICOLON) return done(start, end)
      if (kind === CLOSE && code === 125) return close(start)
      if (kind === OPEN && code === 123 && !item.name.startsWith('--')) {
        // Not a declaration but a rule nested in the block ("a:hover {…}").
        item = null
        blocks.push({ rules: false, at: null })
        return
      }
      if (kind === OPEN || kind === FUNCTION) nested.push(kind === FUNCTION ? 41 : closerOf(code))
      if (loads) item.loads = true
      item.before = item.last
      item.last = kind === DELIM && code === 33 ? 33 : kind === IDENT && name.toLowerCase() === 'important' ? -2 : 1
      return
    }
    // A rule's prelude, or an at-rule's.
    if (kind === OPEN && code === 123) {
      if (item.kind === 'at' && item.name.toLowerCase() === 'media') media.push([item.prelude, start])
      blocks.push({ rules: false, at: item.kind === 'at' ? item.name.toLowerCase() : null })
      item = null
    } else if (kind === OPEN || kind === FUNCTION) nested.push(kind === FUNCTION ? 41 : closerOf(code))
    else if (kind === SEMICOLON && item.kind === 'at') done(end)
    else if (kind === SEMICOLON && !rulesOnly) item = null
    else if (kind === CLOSE && code === 125 && blocks.length > 1) close(start)
  })
  done(text.length)
  return { declarations, imports, media, clean: !unclosed && !nested.length }
}
// One declaration as written, read by the engine on its own: the shorthand it sets whole, where it
// is one and `whole` asks for it or its longhands read empty (a shorthand written with var(), until
// the cascade substitutes it), else each longhand it sets. Empty where the engine can't read it as
// a style declaration (an at-rule's descriptor, an invalid one).
let scratch: CSSStyleDeclaration | null = null
// (Mail repeats its declarations: each is read once.)
const readDeclarations = new Map<string, [string, string, boolean][]>()
function declarationsOf(written: string, whole: boolean | ((shorthand: string) => boolean)): [string, string, boolean][] {
  const key = `${typeof whole === 'function' ? 'f' : whole ? 'w' : 'l'}\u0000${written}`
  const known = readDeclarations.get(key)
  if (known) return known
  const found = engineDeclarations(written, whole)
  if (readDeclarations.size >= 4096) readDeclarations.clear()
  readDeclarations.set(key, found)
  return found
}
function engineDeclarations(written: string, whole: boolean | ((shorthand: string) => boolean)): [string, string, boolean][] {
  const style = (scratch ??= document.createElement('div').style)
  style.cssText = written
  let names = Array.from({ length: style.length }, (_, index) => style.item(index))
  if (!names.length) return []
  shorthandsOf(names[0]!)
  // (An engine that lists a shorthand beside its longhands: the longhands.)
  if (names.some((name) => !longhands.has(name))) names = names.filter((name) => !longhands.has(name))
  const read = (name: string): [string, string, boolean] => [name, style.getPropertyValue(name), style.getPropertyPriority(name) === 'important']
  const readable = names.every((name) => style.getPropertyValue(name))
  if (names.length > 1 && (whole || !readable)) {
    const shorthand = shorthandsOf(names[0]!).find((candidate) => style.getPropertyValue(candidate) && names.every((name) => longhands.get(candidate)?.includes(name)))
    if (shorthand && (!readable || whole === true || (whole && whole(shorthand)))) return [read(shorthand)]
  }
  return readable ? names.map(read) : []
}
// An @media rule's prelude as the engine reads its query, or null.
let mediaSheet: CSSStyleSheet | null = null
function queryOf(prelude: string) {
  try {
    mediaSheet ??= new CSSStyleSheet()
    mediaSheet.replaceSync(`@media ${prelude}{}`)
    const rule = mediaSheet.cssRules[0] as CSSMediaRule | undefined
    return rule?.type === 4 ? rule.media.mediaText : null
  } catch {
    return null
  }
}
// How many declarations (and @media queries) one edit of a style may read; past it the style is
// left out.
const MAX_READ_DECLARATIONS = 20_000
// Style text with each declaration `wanted` picks read by the engine on its own and written back
// as `editor` leaves it, alone, in its own place (one the engine can't read stays as written, or
// goes where it names anything that could load or `drop` says so); in a sheet each @import goes
// and each @media query, as the engine reads it, passes through `media`. Everything else stays as
// written. Null past the number of declarations an edit may read.
// `descriptors`: what a descriptor naming something that could load becomes (as written by default).
type EditOptions = { media?: (query: string) => string; drop?: boolean; whole?: boolean | ((shorthand: string) => boolean); descriptors?: (written: string) => string }
function editStyle(text: string, sheet: boolean, wanted: (declaration: WrittenDeclaration) => boolean, editor: Editor, options: EditOptions = {}) {
  const pieces = writtenStyle(text, sheet)
  const edits: [number, number, string][] = []
  let read = 0
  if (sheet) for (const [start, end] of pieces.imports) edits.push([start, end, ''])
  if (sheet && options.media)
    for (const [start, end] of pieces.media) {
      if (++read > MAX_READ_DECLARATIONS) return null
      const query = queryOf(text.slice(start, end))
      const next = query === null ? null : options.media(query)
      if (query !== null && next !== query) edits.push([start, end, ` ${next} `])
    }
  // What each declaration as written becomes (null: as written), once per text.
  const outcomes = new Map<string, string | null>()
  for (const declaration of pieces.declarations) {
    // An at-rule's descriptor stays as written, but for what it names that could load.
    if (declaration.descriptor) {
      if (!declaration.loads || !options.descriptors) continue
      if (++read > MAX_READ_DECLARATIONS) return null
      const written = text.slice(declaration.start, declaration.end)
      const next = options.descriptors(written)
      if (next !== written) edits.push([declaration.start, declaration.end, next])
      continue
    }
    if (!wanted(declaration)) continue
    if (++read > MAX_READ_DECLARATIONS) return null
    const written = text.slice(declaration.start, declaration.end)
    let outcome = outcomes.get(written)
    if (outcome === undefined) {
      const found = declarationsOf(written, options.whole ?? true)
      let changed = !found.length && (declaration.loads || !!options.drop)
      const out: string[] = []
      for (const [name, value, important] of found) {
        const change = editor(name, value, important)
        if (change) changed = true
        const next = change ? ('remove' in change ? null : change) : { value, important }
        if (next?.value.trim()) out.push(`${name}:${next.value}${next.important ? '!important' : ''}`)
      }
      outcome = changed ? out.join(';') : null
      outcomes.set(written, outcome)
    }
    if (outcome !== null) edits.push(outcome ? [declaration.start, declaration.end, outcome] : [declaration.start, declaration.after, ''])
  }
  let out = text
  for (const [start, end, replacement] of edits.sort((one, two) => two[0] - one[0])) out = out.slice(0, start) + replacement + out.slice(end)
  return out
}
// A sheet edited so, written for a <style> element (see escapedCss()); left out past the bound.
const editSheet = (text: string, wanted: (declaration: WrittenDeclaration) => boolean, editor: Editor, options: EditOptions = {}) =>
  escapedCss(editStyle(text, true, wanted, editor, options) ?? '')
// An element's style attribute edited so; left out past the bound.
function restyle(element: Element, wanted: (declaration: WrittenDeclaration) => boolean, editor: Editor, options: EditOptions = {}) {
  const written = element.getAttribute('style')
  if (written === null) return
  const next = editStyle(written, false, wanted, editor, options)
  if (next === written) return
  if (next?.trim()) element.setAttribute('style', next)
  else element.removeAttribute('style')
}
// Declarations of the reader's own added to an element's style, after the sender's where its text
// ends with nothing left open (a comment, string, url() or bracket), so they take the place of its
// own declarations (but not its !important ones), else before it.
function addStyle(element: Element, declarations: [string, string][], before = false) {
  const written = element.getAttribute('style') ?? ''
  const ours = declarations.map(([name, value]) => `${name}:${value}`).join(';')
  if (!written.trim()) element.setAttribute('style', ours)
  else if (!before && writtenStyle(written, false).clean) element.setAttribute('style', `${written};${ours}`)
  else element.setAttribute('style', `${ours};${written}`)
}
// Moved declarations (already read by the engine) edited so; one that would no longer stand in a
// rule of the head goes.
const reedited = (declarations: [string, string][], editor: Editor) =>
  declarations.flatMap(([name, value]): [string, string][] => {
    const change = editor(name, value, true)
    if (!change) return [[name, value]]
    return 'remove' in change || !contained(change.value) ? [] : [[name, change.value]]
  })
const ruleText = (declarations: [string, string][]) => declarations.map(([name, value]) => `${name}:${value}!important`).join(';')
// The URL a url() token or a string names, as CSS reads it: quotes and "url(" gone, escapes
// resolved, an escaped line end in a string dropped.
function cssValue(written: string, url: boolean) {
  let inner = url ? written.slice(written.indexOf('(') + 1, written.endsWith(')') ? -1 : undefined).trim() : written.slice(1)
  // A string's closing quote, where it has one (an even run of backslashes before it).
  if (!url && inner.endsWith(written[0]!)) {
    let slashes = 0
    while (inner[inner.length - 2 - slashes] === '\\') slashes++
    if (slashes % 2 === 0) inner = inner.slice(0, -1)
  }
  let out = ''
  for (let at = 0; at < inner.length; at++) {
    const char = inner[at]!
    if (char !== '\\' || at + 1 >= inner.length) {
      out += char
      continue
    }
    const hex = /^[0-9a-fA-F]{1,6}/.exec(inner.slice(at + 1, at + 7))
    if (hex) {
      const point = Number.parseInt(hex[0], 16)
      out += String.fromCodePoint(!point || (point >= 0xd800 && point <= 0xdfff) || point > 0x10ffff ? 0xfffd : point)
      at += hex[0].length
      if (/[ \t\n\f]/.test(inner[at + 1] ?? '')) at++
      else if (inner[at + 1] === '\r') at += inner[at + 2] === '\n' ? 2 : 1
    } else if (inner[at + 1] === '\n' || inner[at + 1] === '\f') at++
    else if (inner[at + 1] === '\r') at += inner[at + 2] === '\n' ? 2 : 1
    else out += inner[++at]
  }
  return out
}
// Each url() in style text written as `replace` gives for the URL it names (a url() token, or the
// url() function and its string; null keeps it as written), read by the same walk as everything
// else; the rest as written.
function replacedUrls(text: string, replace: (url: string) => string | null) {
  const edits: [number, number, string][] = []
  let opened: number | null = null
  cssTokens(text, (kind, start, end, name) => {
    if (kind === URL_TOKEN) {
      const replacement = replace(cssValue(text.slice(start, end), true))
      if (replacement !== null) edits.push([start, end, replacement])
    }
    else if (kind === FUNCTION && name.toLowerCase() === 'url') opened = start
    else if (opened !== null && kind === STRING) {
      let close = end
      while (close < text.length && /\s/.test(text[close]!)) close++
      const replacement = text[close] === ')' ? replace(cssValue(text.slice(start, end), false)) : null
      if (replacement !== null) edits.push([opened, close + 1, replacement])
      opened = null
    } else if (kind !== SPACE && kind !== COMMENT) opened = null
  })
  let out = text
  for (const [start, end, replacement] of edits.reverse()) out = out.slice(0, start) + replacement + out.slice(end)
  return out
}
// Style text with each "<" that could read as markup (before "/", "!" or a letter or digit) made
// something else that CSS reads the same, so the text never ends its <style> element and the
// sanitizer never takes it for markup: in a string, url() or name as an escape (an escaped "<"
// too), in a comment as a space, a CDO at a sheet's own level as spaces (CSS ignores it there) and
// within a block as an escape (as invalid as it was), and any other "<" with a space after it.
function escapedCss(text: string) {
  if (!text.includes('<')) return text
  let out = '',
    from = 0
  const open: number[] = []
  cssTokens(text, (kind, start, end) => {
    const code = text.charCodeAt(start)
    if (kind === OPEN || kind === FUNCTION) open.push(kind === FUNCTION ? 41 : closerOf(code))
    else if (kind === CLOSE && open[open.length - 1] === code) open.pop()
    const written = text.slice(start, end)
    let replacement: string | null = null
    if (kind === CDO) replacement = open.length ? '\\3c !--' : '    '
    else if (kind === DELIM) replacement = code === 60 && /^[/\w!]/.test(text.slice(end, end + 1)) ? '< ' : null
    else if (kind === COMMENT) replacement = written.includes('<') ? written.replace(/</g, ' ') : null
    else if (kind !== SPACE && written.includes('<')) {
      let escaped = ''
      for (let at = 0; at < written.length; at++) {
        const char = written[at]!
        if (char === '\\' && at + 1 < written.length) {
          escaped += written[at + 1] === '<' ? '\\3c ' : char + written[at + 1]
          at++
        } else escaped += char === '<' ? '\\3c ' : char
      }
      replacement = escaped
    }
    if (replacement === null) return
    out += text.slice(from, start) + replacement
    from = end
  })
  return out + text.slice(from)
}
// What the reader does to every mail style: an overlay positioned outside the flow stays in it, a
// sender's color-scheme never paints the frame's backdrop (the reader's root decides the scheme).
const flowing: Editor = (name, value, important) => {
  if (name === 'color-scheme') return { remove: true }
  if (name === 'position' && /^(?:fixed|absolute|sticky)$/i.test(value.trim())) return { value: 'static', important }
  return undefined
}
// Which declarations each edit reads, by their names as written (escapes resolved): those whose
// names the engine may read as one the edit changes.
const named = (pattern: RegExp) => (declaration: WrittenDeclaration) => !declaration.name.startsWith('--') && pattern.test(declaration.name.toLowerCase())
const flows = named(/^(?:position|color-scheme)$/)
const settles = named(/^(?:-webkit-|-moz-|-o-)?(?:animation|transition)(?:-|$)|^(?:pointer-events|position|color-scheme)$/)
const colours = named(/color|background|border|outline|column-rule|text-decoration|emphasis|stroke|fill/)
const loads = (declaration: WrittenDeclaration) => declaration.loads
// And to inline styles: every painted box stays hittable, transitions go and animations lose their
// !important, so the reader's layer settles each at its end state at once.
const settling: Editor = (name, value, important) => {
  if (name === 'pointer-events' || /^transition(?:-|$)/.test(name)) return { remove: true }
  if (/^animation(?:-|$)/.test(name)) return important ? { value, important: false } : undefined
  return flowing(name, value, important)
}
// Plain mail's colours, statically (the dark theme until colours are measured): white backgrounds
// and near-black text drop out so the app's surface and ink show, other colours kept readable; a
// colour that can't be read without the cascade (var(), color-mix() and the like) goes too, so no
// white slab is left that couldn't be seen.
const plainly: Editor = (name, value, important) => {
  const role = roleOf(name)
  if (!role) return undefined
  // (A longhand of a shorthand written with var() reads empty until the cascade substitutes it.)
  if (!value.trim() || UNRESOLVED.test(value)) {
    if (role === 'text') return { remove: true }
    if (name === 'background' || name === 'background-color') return { value: 'transparent', important }
    if (name.startsWith('background')) return { remove: true }
    return undefined
  }
  const adapted = adaptValue(value, role, 'plain', DARK)
  if (adapted === value) return undefined
  return adapted === null ? { remove: true } : { value: adapted, important }
}

// A body's colour attributes (<body bgcolor text link> and its style) as page CSS: `shade` maps each.
function pageColors(
  page: ReturnType<typeof prepare>['colors'] | null,
  shade: (value: string, role: 'text' | 'background', link?: boolean) => string
) {
  if (!page) return { css: '', own: '' }
  const background = shade(page.background, 'background'),
    text = shade(page.text, 'text'),
    link = shade(page.link, 'text', true),
    styleBackground = shade(page.styleBackground, 'background'),
    styleText = shade(page.styleText, 'text')
  return {
    css: `${background || text ? `body{${background ? `background-color:${background};` : ''}${text ? `color:${text}` : ''}}` : ''}${link ? `a{color:${link}}` : ''}`,
    own: `${styleBackground ? `background-color:${styleBackground};` : ''}${styleText ? `color:${styleText}` : ''}`
  }
}

// A style without the colours it can't be read for without the cascade (var(), env(), color-mix(),
// light-dark(), currentcolor and the like): a background goes transparent, a text colour goes, so
// the plain treatment never leaves a white slab it couldn't see.
const UNRESOLVED = /\b(?:var|env|attr|color-mix|light-dark|calc|clamp|min|max|color|lab|lch|oklab|oklch|hwb)\s*\(|\bcurrentcolor\b|\b(?:inherit|unset|revert|revert-layer)\b/i

// The body as the reader shows it, before any image is placed or colour measured: sanitized,
// hardened, each element marked and each remote image numbered for the measuring window. In the
// dark theme a mail's dark rules apply when it has them (it may be shown natively) and its
// light-only ones don't; otherwise the reverse. Never left to the frame's preference, so the
// measurer lays out the same.
function buildTemplate(written: string, text: string, dark: boolean, density: number): Template {
  const html = boundedHtml(written)
  const prepared = html
    ? prepare(html)
    : { html: `<pre>${linkifyText(text)}</pre>`, colors: null, attributes: '', declared: NONE, densities: new Map<string, number>(), background: '' }
  const safe = DOMPurify.sanitize(prepared.html, SANITIZE)
  // A leading <style> would otherwise be hoisted into <head> and lost.
  const document = new DOMParser().parseFromString(`<body>${safe}`, 'text/html')
  const body = document.body
  // A mail's dark rules apply when it has them (dark theme) and its light-only ones don't, or the
  // reverse: never left to the frame's preference, so the measurer lays out the same.
  const darkRules = dark && prepared.declared.media
  const schemes = (query: string) =>
    query
      .replace(/\(\s*prefers-color-scheme\s*:\s*dark\s*\)/gi, darkRules ? '(min-width:0)' : '(max-width:0px)')
      .replace(/\(\s*prefers-color-scheme\s*:\s*light\s*\)/gi, darkRules ? '(max-width:0px)' : '(min-width:0)')
      .replace(/prefers-color-scheme\s*:\s*(dark|light)/gi, 'prefers-color-scheme:volplane-never')
  for (const sheet of body.querySelectorAll('style')) sheet.textContent = editSheet(sheet.textContent ?? '', flows, flowing, { media: schemes })
  for (const element of body.querySelectorAll('[style]')) restyle(element, settles, settling, { drop: true })
  // Every painted box stays hittable, so the measuring window can tell what covers a picture
  // without touching the document (rules are overridden from the reader's own layer).
  for (const element of body.querySelectorAll('[inert]')) element.removeAttribute('inert')
  for (const link of body.querySelectorAll('a')) {
    let safeLink = false
    try {
      safeLink = ['http:', 'https:', 'mailto:'].includes(new URL(link.getAttribute('href') ?? '').protocol)
    } catch {
      safeLink = false
    }
    // A link's tooltip is where it goes, never what the sender wrote there.
    link.removeAttribute('title')
    if (safeLink) {
      link.setAttribute('target', '_blank')
      link.setAttribute('rel', 'noopener noreferrer')
      link.setAttribute('title', linkTitle(link.getAttribute('href') ?? ''))
    } else link.removeAttribute('href')
  }
  // Remote images by number, in document order: <img> sources, then style images.
  const numbers = new Map<string, number>()
  const images: string[] = []
  const number = (value: string | null | undefined) => {
    const url = remoteImageUrl(value)
    if (!url) return undefined
    let found = numbers.get(url)
    if (found === undefined && images.length < MAX_IMAGES) {
      found = images.length
      numbers.set(url, found)
      images.push(url)
    }
    return found
  }
  // Style images by their number's token (an image-set as the one candidate this screen draws),
  // anything else that could load or run gone: each declaration naming one as the engine reads it
  // alone, inline and in every sheet, and the moved declarations too, so both copies name the same
  // images.
  const tokenText = (written: string) => {
    const value = chosenImageSets(written, density)
    const urls = styleUrls(value)
    let out = '',
      from = 0
    for (const url of urls) {
      const key = remoteImageUrl(url.value)
      const found = key === null ? undefined : number(key)
      out += value.slice(from, url.start) + (key === null ? value.slice(url.start, url.end) : found === undefined ? 'none' : `url(${TOKEN}${found})`)
      from = url.end
    }
    return neutralizedStyle(out + value.slice(from), true)
  }
  // A URL an at-rule's descriptor names (a registered property's initial image, a font): a remote
  // one by its number's token, a data: image as written, anything else none.
  const tokenUrl = (url: string) => {
    const key = remoteImageUrl(url)
    if (key === null) return /^data:image\//i.test(url.trim()) ? null : 'none'
    const found = number(key)
    return found === undefined ? 'none' : `url(${TOKEN}${found})`
  }
  const tokenizing: Editor = (_name, value, important) => {
    if (!/url\(|image-set|expression|@import/i.test(value)) return undefined
    const next = tokenText(value)
    return next === value ? undefined : { value: next, important }
  }
  // The body first, as in document order: its background picture's images numbered as tokens.
  const background = prepared.background ? tokenText(prepared.background) : ''
  // Each element marked, in document order (style sheets aren't drawn), its images numbered as it
  // comes: its source, then its style's.
  let marked = 0
  const important: Moved[] = []
  for (const element of body.getElementsByTagName('*')) {
    if (element.localName === 'style') {
      element.textContent = editSheet(element.textContent ?? '', loads, tokenizing, { drop: true, descriptors: (written) => replacedUrls(written, tokenUrl) })
      continue
    }
    const id = marked < MAX_MARKED ? ++marked : 0
    if (id) element.setAttribute('data-vp', String(id))
    if (element.matches(QUOTE)) element.setAttribute('data-vp-quote', '')
    // Its inline !important colours and images go to a rule on its mark, where the reader's own
    // rules can follow them (an inline !important declaration wins over every rule).
    const moved: [string, string][] = []
    if (id)
      restyle(
        element,
        (declaration) => declaration.important,
        (name, value, priority) => {
          if (!priority || !value.trim() || !MANAGED.test(name) || !contained(value)) return undefined
          moved.push([name, value])
          return { remove: true }
        },
        { whole: false }
      )
    if (element.localName === 'img') {
      const found = number(element.getAttribute('src'))
      if (found !== undefined) element.setAttribute('data-vp-image', String(found))
    }
    restyle(element, loads, tokenizing, { drop: true })
    if (moved.length) important.push({ id, declarations: reedited(moved, tokenizing) })
  }
  const raw = pageColors(prepared.colors, (value) => value)
  let fallback: Document | null = null
  let fallbackColors = raw
  let fallbackImportant = important
  if (dark) {
    // Plain mail's colours, statically: white backgrounds and near-black text drop out so the
    // app's surface and ink show, other colours kept readable on the surface.
    fallback = document.cloneNode(true) as Document
    fallbackImportant = important.map((rule) => ({ id: rule.id, declarations: reedited(rule.declarations, plainly) }))
    // (A shorthand the plain treatment reads whole where it has a colour role of its own.)
    const plainWhole = (shorthand: string) => roleOf(shorthand) !== null
    for (const sheet of fallback.querySelectorAll('style')) sheet.textContent = editSheet(sheet.textContent ?? '', colours, plainly, { whole: plainWhole })
    for (const element of fallback.querySelectorAll('[style], [bgcolor], [color]')) {
      restyle(element, colours, plainly, { whole: plainWhole })
      for (const name of ['bgcolor', 'color'] as const) {
        const written = parseColor(element.getAttribute(name) ?? '')
        if (!written) continue
        const role = name === 'bgcolor' ? 'background' : element.localName === 'hr' ? 'border' : 'text'
        const adapted = adapt(written, role, 'plain', DARK)
        if (adapted) element.setAttribute(name, formatColor(adapted))
        else element.removeAttribute(name)
      }
    }
    fallbackColors = pageColors(prepared.colors, (value, role, link) => {
      const parsed = parseColor(value)
      if (!parsed || link) return ''
      const adapted = adapt(parsed, role, 'plain', DARK)
      return adapted ? formatColor(adapted) : ''
    })
  }
  return {
    document,
    fallback,
    dark,
    images,
    numbers,
    declared: prepared.declared,
    colors: raw,
    fallbackColors,
    attributes: prepared.attributes,
    background,
    important,
    fallbackImportant,
    densities: prepared.densities,
    layer: `vp${Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, '0')).join('')}`
  }
}

// Templates of recently shown bodies, so images arriving or the frame being measured again doesn't
// parse a body again. Each is a whole parsed document, so they are bounded by the size of the mail
// they were made from as well as by count: a few very large bodies never hold two dozen of them.
const templates = new Map<string, Template>()
const TEMPLATE_COUNT = 24,
  TEMPLATE_CHARS = 8_000_000
let templateChars = 0
// The screen's pixel density: which image-set candidate a body names.
const screenDensity = () => (typeof devicePixelRatio === 'number' && devicePixelRatio > 0 ? devicePixelRatio : 1)
function template(html: string, text: string, dark: boolean, density = screenDensity()) {
  // A body the window may not prepare (yet) is its text's document, kept as that.
  if (html && verdictOf(html) !== 'ok') html = ''
  const key = `${dark ? 'd' : 'l'}\u0000${density}\u0000${html}\u0000${html ? '' : text}`
  const found = templates.get(key)
  if (found) {
    templates.delete(key)
    templates.set(key, found)
    return found
  }
  const built = buildTemplate(html, text, dark, density)
  templates.set(key, built)
  templateChars += key.length
  // The oldest go first; the one just built always stays.
  while (templates.size > TEMPLATE_COUNT || (templateChars > TEMPLATE_CHARS && templates.size > 1)) {
    const oldest = templates.keys().next().value!
    templates.delete(oldest)
    templateChars -= oldest.length
  }
  return built
}
// The remote images a body names, by the numbers measuring reports them by, and what its markup
// declares about dark mode (for measuring its colours).
export function readerTemplate(html: string, text: string, dark: boolean) {
  const built = safely(html, (body) => template(body, text, dark))
  return { images: built.images, declared: built.declared }
}
// A body's documents, or where making them fails (a mail no bound foresaw), its text part's: the
// message then reads as escaped plain text. A failure of that too is the reader's to show.
function safely<T>(html: string, make: (html: string) => T) {
  try {
    return make(html)
  } catch (error) {
    if (!html) throw error
    return make('')
  }
}

// A marked element, or its ::before or ::after, by a selector specific enough to win over the
// mail's own rules (three ids' worth), for the reader's generated rules.
const marked = (id: number, pseudo: number = 0) =>
  `[data-vp="${id}"]:not(#vp-x):not(#vp-x):not(#vp-x)${pseudo === 1 ? '::before' : pseudo === 2 ? '::after' : ''}`
// What the measuring window found for a body: its colours (dark theme) and the CSS images it paints.
export type MeasuredPaints = Result<'measureMessage'>['paints']

// Each image-set() (or -webkit-image-set()) in style text written as the one candidate Chromium
// would draw on this screen, so the frame and the measuring window name the same image whatever
// their density: of the candidates the reader can show (a url() or a gradient, of no type or of a
// type it decodes), by resolution, the first at or above the screen's density, or else the densest;
// a picture of another density than 1x stays in a set of itself, so both draw it at that density.
// None left gives none. Linear in the text.
const SHOWN_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml'])
export function chosenImageSets(value: string, density: number) {
  const find = /(?<![\w-])(?:-webkit-)?image-set\(/gi
  let out = '',
    from = 0
  for (let match = find.exec(value); match; match = find.exec(value)) {
    // Its end, strings and nested functions included.
    let depth = 1,
      at = find.lastIndex,
      quote = ''
    for (; at < value.length && depth; at++) {
      const char = value[at]
      if (quote) {
        if (char === '\\') at++
        else if (char === quote) quote = ''
      } else if (char === '"' || char === "'") quote = char
      else if (char === '(') depth++
      else if (char === ')') depth--
    }
    if (depth) break
    out += value.slice(from, match.index) + chosenCandidate(value.slice(find.lastIndex, at - 1), density)
    from = find.lastIndex = at
  }
  return out + value.slice(from)
}
function chosenCandidate(inner: string, density: number) {
  const candidates: { image: string; resolution: number }[] = []
  for (const candidate of topLayers(inner)) {
    // The image: a url() or a gradient function (a string, or anything else, isn't drawn here).
    const image = /^(?:url\(\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"'()]*)\s*\)|(?:-webkit-)?(?:repeating-)?(?:linear|radial|conic)-gradient\((?:[^()]|\([^()]*\))*\))/i.exec(candidate)
    if (!image) continue
    const rest = candidate.slice(image[0].length)
    const type = /\btype\(\s*(["'])(.*?)\1\s*\)/i.exec(rest)
    if (type && !SHOWN_TYPES.has(type[2]!.trim().toLowerCase())) continue
    const resolution = /(?:^|\s)(\d*\.?\d+)(x|dppx|dpi|dpcm)(?=\s|$)/i.exec(rest.replace(/\btype\([^)]*\)/i, ' '))
    const factor = !resolution ? 1 : /dpi/i.test(resolution[2]!) ? 1 / 96 : /dpcm/i.test(resolution[2]!) ? 2.54 / 96 : 1
    const value = resolution ? Number.parseFloat(resolution[1]!) * factor : 1
    if (value > 0) candidates.push({ image: image[0], resolution: value })
  }
  if (!candidates.length) return 'none'
  const sorted = [...candidates].sort((a, b) => a.resolution - b.resolution)
  const chosen = sorted.find((candidate) => candidate.resolution >= density) ?? sorted[sorted.length - 1]!
  // A picture drawn at another density than 1x keeps it (in a set of itself), so it paints at the
  // size Chromium gives it: a 64px 2x candidate is 32 CSS pixels.
  return chosen.resolution === 1 || !/^url\(/i.test(chosen.image) ? chosen.image : `image-set(${chosen.image} ${Math.round(chosen.resolution * 10000) / 10000}x)`
}

// A value's top-level comma-separated parts (a background's layers), strings kept whole.
function topLayers(value: string) {
  const parts: string[] = []
  let depth = 0,
    from = 0,
    quote = ''
  for (let at = 0; at < value.length; at++) {
    const char = value[at]
    if (quote) {
      if (char === '\\') at++
      else if (char === quote) quote = ''
    } else if (char === '"' || char === "'") quote = char
    else if (char === '(') depth++
    else if (char === ')') depth--
    else if (char === ',' && depth === 0) {
      parts.push(value.slice(from, at).trim())
      from = at + 1
    }
  }
  parts.push(value.slice(from).trim())
  return parts
}

// A body as the reader's isolated frame shows it (`shown`), and the same document for the hidden
// measurer (`measured`): the two bodies are the same in every element and attribute a selector can
// see (marks, stand-ins, style text), so what the measurer finds drawn is what the frame draws.
// Only <img> elements and elements' own backgrounds load remote images, painted from the frame's
// own head: an <img> keeps a blank stand-in of its size as its source in both, and the shown head
// gives it the loaded image as its content; a style image keeps its number's TOKEN URL in both
// (which nothing loads), and for an element's background the shown head paints the loaded image in
// its place as the measuring window computed the layers (`paints`). A ::before or ::after, a list
// marker or a border image naming a remote image never loads it. Until main answers, an image holds
// the space it declares (24px if none); a tracker is left out, and one that didn't load shows its
// alt text.
// In the dark theme the colours measuring returned (`colors`) are !important rules of the shown
// head on each mark (and its ::before and ::after), after the rules a style's own !important
// colours and images moved to; the measured document is the body as written, which colours are
// measured from in the same pass as its images and height. Until they return, the frame shows the
// plain treatment.
export function readerDocuments(
  html: string,
  text: string,
  dark: boolean,
  inline: Record<string, InlinePart> = {},
  scale = 1,
  remote: RemoteImages = {},
  colors?: MeasuredColors | null,
  paints: MeasuredPaints = []
): ReturnType<typeof documentsOf> {
  return safely(html, (body) => documentsOf(body, text, dark, inline, scale, remote, colors, paints))
}
function documentsOf(
  html: string,
  text: string,
  dark: boolean,
  inline: Record<string, InlinePart>,
  scale: number,
  remote: RemoteImages,
  colors: MeasuredColors | null | undefined,
  paints: MeasuredPaints
) {
  const built = template(html, text, dark)
  const measuredColors = dark ? (colors ?? null) : null
  const darkened = new Set(measuredColors?.darkened ?? [])
  // Each element's background layers as the dark reader adapted its gradients (its pictures as
  // none), to paint its fetched pictures among.
  const gradientLayers = new Map<number, string[]>()
  for (const group of measuredColors?.groups ?? [])
    if (group.gradient && !group.pseudo) for (const id of group.ids) gradientLayers.set(id, topLayers(group.gradient))
  const standIn = (width: number, height: number) =>
    `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"/>`)}`
  const declared = (img: Element) => px(img.getAttribute('width')) > 2 && px(img.getAttribute('height')) > 2
  // A loaded raster or SVG image as main answered it (`loaded`), by its number.
  const loaded = (number: number) => {
    const view = remote[built.images[number] ?? '']
    return view?.status === 'loaded' && DATA_IMAGE.test(view.src) ? view : undefined
  }
  // A copy of `base`, its images placed as stand-ins (the same in both documents) with the rules
  // that paint them: `shown` gives each loaded image, `measured` holds its space.
  const assemble = (base: Document, moved: Moved[]) => {
    const document = base.cloneNode(true) as Document
    const shown: string[] = [],
      measured: string[] = []
    const image = (img: Element, src: string, width: number | undefined, height: number | undefined, darkOnClear: boolean | undefined, density = 1) => {
      const id = Number(img.getAttribute('data-vp'))
      const backdrop = darkened.has(id) && darkOnClear ? ruleText(BACKDROP) : ''
      if (img.hasAttribute('data-vp') && width && height) {
        img.setAttribute('src', standIn(width / density, height / density))
        shown.push(`${marked(id)}{content:${density === 1 ? `url(${src})` : `image-set(url(${src}) ${density}x)`}!important;${backdrop}}`)
        if (backdrop) measured.push(`${marked(id)}{${backdrop}}`)
      } else {
        // No size to hold, or no mark: the image itself, in both.
        img.setAttribute('src', src)
        if (backdrop) addStyle(img, BACKDROP)
      }
    }
    for (const img of [...document.querySelectorAll('img')]) {
      const written = (img.getAttribute('src') ?? '').trim()
      const part = inline[written]
      if (part && 'src' in part && DATA_IMAGE.test(part.src)) {
        img.removeAttribute('data-vp-image')
        image(img, part.src, part.width, part.height, part.darkOnClear)
        continue
      }
      // A part of the message, not a remote image, whatever URL names it: its space while it
      // loads, its alt text if it won't.
      if (part) {
        img.removeAttribute('data-vp-image')
        if (!('waiting' in part) || !part.waiting) img.replaceWith(document.createTextNode(img.getAttribute('alt') || ''))
        else if (declared(img)) img.setAttribute('src', TRANSPARENT)
        else img.remove()
        continue
      }
      const url = remoteImageUrl(written)
      const view = url ? remote[url] : undefined
      if (view?.status === 'loaded' && DATA_IMAGE.test(view.src)) {
        image(img, view.src, view.width, view.height, view.darkOnClear, built.densities.get(url!) ?? 1)
        continue
      }
      if (url && built.numbers.has(url) && view?.status !== 'failed') {
        if (view?.status === 'blocked') {
          img.removeAttribute('data-vp-image')
          if (declared(img)) img.setAttribute('src', TRANSPARENT)
          else img.remove()
        } else {
          // Its space while it loads: blank, of the size (and so the shape) it declares.
          const width = px(img.getAttribute('width')),
            height = px(img.getAttribute('height'))
          img.setAttribute('src', width > 0 && height > 0 ? standIn(width, height) : UNSIZED)
        }
        continue
      }
      img.replaceWith(document.createTextNode(img.getAttribute('alt') || ''))
    }
    // The inline !important declarations moved to their marks.
    const important = moved.flatMap((rule) => (rule.declarations.length ? [`${marked(rule.id)}{${ruleText(rule.declarations)}}`] : []))
    // Background images where the measuring window found them, loaded rasters painted from the
    // shown head (an SVG only ever as an <img>) among the element's other layers, its gradients as
    // the dark reader adapted them. A background never changes layout, so the measured copy holds
    // nothing for them.
    for (const paint of paints) {
      let any = false
      const adapted = gradientLayers.get(paint.id)
      const value = paint.layers
        .map((layer, at) => {
          if (typeof layer === 'string') return adapted?.length === paint.layers.length ? adapted[at]! : layer
          const [number, density] = typeof layer === 'number' ? [layer, 1] : layer
          const view = loaded(number)
          if (!view || view.svg || !RASTER_IMAGE.test(view.src)) return `url(${TRANSPARENT})`
          any = true
          // An image-set() candidate keeps its density, so it paints at the size Chromium gives it.
          return density === 1 ? `url(${view.src})` : `image-set(url(${view.src}) ${density}x)`
        })
        .join(', ')
      if (any) shown.push(`${marked(paint.id)}{background-image:${value}!important}`)
    }
    return { document, shown, measured, important }
  }
  // The colours measuring returned, as rules on each marked element (the body and root too) and on
  // its ::before and ::after: the bodies stay as written.
  const colorRules: string[] = []
  for (const group of measuredColors?.groups ?? []) {
    const declaration = [
      group.color ? `color:${group.color}!important;-webkit-text-fill-color:${group.color}!important` : '',
      group.stroke ? `-webkit-text-stroke-color:${group.stroke}!important` : '',
      group.background ? `background-color:${group.background}!important` : '',
      group.gradient ? `background-image:${group.gradient}!important` : '',
      ...(group.borders ?? []).map((border, side) => (border ? `border-${['top', 'right', 'bottom', 'left'][side]}-color:${border}!important` : ''))
    ]
      .filter(Boolean)
      .join(';')
    for (const id of group.ids) colorRules.push(`${marked(id, group.pseudo ?? 0)}{${declaration}}`)
  }
  // An opaque-origin iframe, no script permission, and a deny-all CSP form the isolation boundary.
  // Long words break only where they would overflow (break-word, not anywhere, which lets a table
  // squeeze a column to a letter a line); a body still wider than the frame is fitted to it.
  // `wide` (a body still wider than the frame once fitted) scrolls sideways; `scroll` is the
  // fallback for a body that couldn't be measured, which scrolls rather than being cut off.
  // The body has no background of its own: it sits on the message card's surface.
  const ink = dark ? formatColor(DARK.ink) : LIGHT.ink
  const page = (document: Document, body: { css: string; own: string }, rules: string[]) => {
    const own = [body.own, built.background].filter(Boolean).join(';').replace(/"/g, '&quot;')
    return `<!doctype html><html lang="en" data-vp="${ROOT}"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'none'; form-action 'none'; base-uri 'none'"><style>
    ${fitted(built.layer, readerZoom(scale), null)}
    @layer ${built.layer}{
    a[href]:focus-visible{outline:2px solid currentColor!important;outline-offset:1px!important}
    *,*::before,*::after{pointer-events:auto!important;transition:none!important;animation-duration:0s!important;animation-delay:0s!important;animation-iteration-count:1!important;animation-fill-mode:forwards!important;animation-play-state:running!important;animation-timeline:auto!important}
    ::-webkit-scrollbar{width:${READER_SCROLLBAR}px!important;height:${READER_SCROLLBAR}px!important;background:transparent!important}
    ::-webkit-scrollbar-track{background:transparent!important}
    ::-webkit-scrollbar-thumb{border:3px solid transparent!important;border-radius:8px!important;background-clip:content-box!important;background-color:rgba(128,128,128,0.4)!important}
    :root{color-scheme:${dark ? 'dark' : 'light'}!important} html,body{overflow:hidden}
    body{margin:0;padding:4px 0 8px;background:transparent;color:${ink};font:15px/1.6 ${readerFont()};overflow-wrap:break-word}
    img{max-width:100%;height:auto} table{max-width:100%} pre{white-space:pre-wrap;font:inherit;margin:0}
    blockquote{margin:12px 0;padding-left:14px;border-left:2px solid ${dark ? formatColor(DARK.line) : LIGHT.line};color:${dark ? formatColor(DARK.muted) : LIGHT.muted}}
    a{color:${dark ? formatColor(DARK.accent) : LIGHT.accent}}${body.css}
    ${escapedCss(rules.join('\n'))}
    }
    </style></head><body${built.attributes} data-vp="0"${own ? ` style="${own}"` : ''}>${document.body.innerHTML}</body></html>`
  }
  // The document as written is what is measured, colours and drawn images alike, in one pass; the
  // frame shows the same body with the colours measured (or, in the dark theme until they are,
  // the plain treatment).
  const written = assemble(built.document, built.important)
  const measured = page(written.document, built.colors, [...written.important, ...written.measured])
  const plain = dark && !measuredColors
  const parts = plain ? assemble(built.fallback!, built.fallbackImportant) : written
  const shown = page(parts.document, plain ? built.fallbackColors : built.colors, [...parts.important, ...colorRules, ...parts.shown])
  return {
    shown,
    measured,
    mode: (dark ? (measuredColors?.mode ?? 'plain') : 'light') as ReaderMode,
    images: built.images,
    declared: built.declared,
    // The name of the reader's own layer in these documents (the one `measured` carries).
    layer: built.layer
  }
}

export function mailDocument(
  html: string,
  text: string,
  dark: boolean,
  inline: Record<string, InlinePart> = {},
  scale = 1,
  remote: RemoteImages = {},
  colors?: MeasuredColors | null,
  paints: MeasuredPaints = []
) {
  return readerDocuments(html, text, dark, inline, scale, remote, colors, paints).shown
}

// The shown document with what measuring found: the zoom that fits it, and its scroll mode.
// The room a frame's scrollbar takes (a body too wide, or one that scrolls): the reader's own layer
// sizes them, so it is the same on every platform and in the measuring window (SCROLLBAR in
// src/main/measure.ts).
const READER_SCROLLBAR = 10

// How the reader fits a body: its zoom, and for one still too wide (`wide`) or one that couldn't be
// measured (`scroll`) the frame's scrolling, as !important rules of the reader's own layer at the
// start of its sheet, so no attribute of the document changes (the measuring window rewrites the
// same rules as it fits a body) and no rule of the mail's outweighs them.
export function fitted(layer: string, zoom: number, mode: 'wide' | 'scroll' | null) {
  const scrolling =
    mode === 'wide'
      ? 'html{overflow-x:auto!important;overflow-y:hidden!important}html body{overflow:visible!important}'
      : mode === 'scroll'
        ? 'html{overflow-x:auto!important;overflow-y:scroll!important}html body{overflow:visible!important}'
        : ''
  return `@layer ${layer}{html{zoom:${zoom}!important}${scrolling}}/*fit*/`
}
export function fittedDocument(source: string, zoom: number, mode: 'wide' | 'scroll' | null) {
  return source.replace(/@layer (vp[0-9a-f]+)\{html\{zoom:[^}]*\}(?:html(?: body)?\{[^}]*\})*\}\/\*fit\*\//, (_match, layer: string) => fitted(layer, zoom, mode))
}

// The image sources a body names, as written: its images and its videos' posters, read from the
// same preparation that builds the reader's document.
export function imageSources(html: string) {
  if (!html || !/<(?:img|video)\b/i.test(html)) return []
  try {
    const bounded = boundedHtml(html)
    return bounded ? prepare(bounded).sources : []
  } catch {
    return []
  }
}

type InlineCandidate = { contentId: string | null; contentLocation?: string | null; filename: string }
// The message part an img source names: a cid: URL by Content-ID, any URL by Content-Location,
// and a bare file name ("image001.png") by file name. Remote images stay remote. Where several
// parts match, the first does.
export function inlinePart<T extends InlineCandidate>(src: string, parts: T[]): T | undefined {
  return inlineResolver(parts)(src)
}
// `inlinePart` for many sources over the same parts: the parts are indexed once, so resolving a
// body's sources is linear in sources and parts, however many of each a message has.
export function inlineResolver<T extends InlineCandidate>(parts: T[]): (src: string) => T | undefined {
  const index = <K>(key: (part: T) => K | null | undefined) => {
    const found = new Map<K, number>()
    parts.forEach((part, at) => {
      const value = key(part)
      if (value !== null && value !== undefined && value !== '' && !found.has(value)) found.set(value, at)
    })
    return found
  }
  const ids = index((part) => part.contentId)
  const foldedIds = index((part) => part.contentId?.toLowerCase())
  const locations = index((part) => part.contentLocation)
  const names = index((part) => part.filename.toLowerCase())
  const tails = index((part) => part.contentLocation?.split('/').pop()?.toLowerCase())
  const part = (at: number | undefined) => (at === undefined ? undefined : parts[at])
  return (src) => {
    if (!src) return undefined
    if (/^cid:/i.test(src)) {
      let id = src.slice(4)
      try {
        id = decodeURIComponent(id)
      } catch {
        /* A malformed escape is matched as written. */
      }
      id = id.trim().replace(/^<|>$/g, '')
      if (!id) return undefined
      return part(ids.get(id) ?? foldedIds.get(id.toLowerCase()))
    }
    const located = part(locations.get(src))
    if (located || /^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//')) return located
    let name = src.split(/[?#]/)[0]!.split('/').pop() ?? ''
    try {
      name = decodeURIComponent(name)
    } catch {
      /* As written. */
    }
    if (!name) return undefined
    const byName = names.get(name.toLowerCase()),
      byTail = tails.get(name.toLowerCase())
    return part(byName === undefined ? byTail : byTail === undefined ? byName : Math.min(byName, byTail))
  }
}

// The links of a body for the links list; plain-text mail's URLs count as its links.
export function mailLinks(html: string, text = ''): { label: string; url: string }[] {
  // None until main answers, rather than the text's links first and the body's after.
  if (verdictOf(html) === 'pending') return []
  try {
    return linksOf(boundedHtml(html) || (text ? linkifyText(text) : ''))
  } catch {
    return []
  }
}
function linksOf(source: string) {
  const document = new DOMParser().parseFromString(DOMPurify.sanitize(source), 'text/html')
  const seen = new Set<string>()
  return [...document.querySelectorAll('a[href]')]
    .flatMap((a) => {
      const url = a.getAttribute('href') ?? ''
      try {
        const parsed = new URL(url)
        if (!['http:', 'https:'].includes(parsed.protocol) || seen.has(url) || url.length > 4096)
          return []
        seen.add(url)
        return [{ url, label: (a.textContent?.trim() || parsed.hostname).slice(0, 100) }]
      } catch {
        return []
      }
    })
    .slice(0, 30)
}

// The quoted history at the end of a reply, folded away as Gmail does. Folding is conservative:
// only a quote whose bounds the sending client marks (Gmail's quote block, Apple Mail's cited
// blockquote) and that nothing visible follows, never a forward, and only when the reply shows
// something of its own. Anything ambiguous (Outlook's and Yahoo's unbounded history) stays whole.
const FORWARD = /forwarded message|begin forwarded message|iletilen ileti|message transféré|weitergeleitete nachricht/i
// An attribution starts like one ("On …", "Am …", "… tarihinde"), ends in "wrote:" and names an
// address in angle brackets or a time of day, as mail clients write them; a sentence of the reply
// that happens to end in "wrote:" does not.
const ATTRIBUTION_START = /^(on|am|le|el|il|op|den|em|w dniu)\s|tarihinde/i
const ATTRIBUTION_END =
  /(wrote|yazdı|a écrit|schrieb|escribió|scrisse|schreef|skrev|napisał|написал|escreveu)\s*:\s*$/i
const ATTRIBUTION_EVIDENCE = /<[^\s@<>]+@[^\s@<>]+>|\b\d{1,2}[:.]\d{2}\b/
const attribution = (value: string) =>
  value.length < 400 &&
  ATTRIBUTION_START.test(value) &&
  ATTRIBUTION_END.test(value) &&
  ATTRIBUTION_EVIDENCE.test(value)
const QUOTES = '.gmail_quote_container, .gmail_quote, blockquote[type="cite"]'
const BLOCKS = 'br,div,p,table,blockquote,ul,ol,pre,h1,h2,h3,h4,h5,h6'
const HIDDEN =
  /display\s*:\s*none|visibility\s*:\s*hidden|mso-hide\s*:\s*all|(?:^|[;\s])(?:max-)?height\s*:\s*0(?![.\d])|font-size\s*:\s*0(?![.\d])|opacity\s*:\s*0(?![.\d])/i
// Past this much style text, or this many quotes, folding is skipped rather than scanned.
const STYLE_BUDGET = 200_000
const QUOTE_BUDGET = 200

export function foldQuote(written: string, text: string) {
  const html = boundedHtml(written)
  try {
    if (!html) return foldText(html, text)
    const folded = foldHtml(html, text)
    // The probe window folded the same body with this code and prepared what it folded to.
    if (folded.folded) admit(folded.html)
    return folded
  } catch {
    return { html, text, folded: false }
  }
}

// The selectors of the style rules that hide content, read from the style text in one pass:
// comments dropped, then each "selector { declarations }" outside at-rule preludes.
function hidingSelectors(css: string) {
  let plain = ''
  for (let at = 0; at < css.length; ) {
    const open = css.indexOf('/*', at)
    if (open < 0) {
      plain += css.slice(at)
      break
    }
    plain += css.slice(at, open)
    const close = css.indexOf('*/', open + 2)
    if (close < 0) break
    at = close + 2
  }
  const selectors: string[] = []
  let start = 0
  for (let at = 0; at < plain.length; at++) {
    const char = plain[at]
    if (char === '{') {
      const prelude = plain.slice(start, at).trim()
      const close = plain.indexOf('}', at)
      const inner = plain.indexOf('{', at + 1)
      // An at-rule (@media) opens a block of rules; its prelude is no selector.
      if (prelude.startsWith('@') || (inner >= 0 && (close < 0 || inner < close))) start = at + 1
      else {
        if (close < 0) break
        if (HIDDEN.test(plain.slice(at + 1, close))) selectors.push(prelude)
        at = close
        start = close + 1
      }
    } else if (char === '}') start = at + 1
  }
  return selectors.slice(0, 500)
}

// What a reader would see of a body: text without style sheets and without what inline styles or
// the message's own rules hide (a preheader), and images that render (inline ones, or alt text).
function shows(root: HTMLElement, selectors: string[]) {
  const copy = root.cloneNode(true) as HTMLElement
  for (const selector of selectors)
    try {
      for (const hidden of copy.querySelectorAll(selector)) hidden.remove()
    } catch {
      /* A selector this parser cannot match hides nothing here. */
    }
  for (const node of copy.querySelectorAll('style')) node.remove()
  for (const node of copy.querySelectorAll<HTMLElement>('[style]'))
    if (HIDDEN.test(node.getAttribute('style') ?? '')) node.remove()
  return !!copy.textContent?.trim() || [...copy.querySelectorAll('img')].some(image)
}
const image = (img: HTMLImageElement) =>
  (img.getAttribute('src') ?? '').startsWith('cid:') || !!img.getAttribute('alt')?.trim()

function foldHtml(html: string, text: string) {
  const whole = { html, text, folded: false }
  const document = new DOMParser().parseFromString(html, 'text/html')
  const body = document.body
  const css = [...document.querySelectorAll('style')].map((style) => style.textContent ?? '').join('\n')
  if (css.length > STYLE_BUDGET) return whole
  // Read before anything is removed: a rule may sit inside the quote and still hide the reply's text.
  const selectors = hidingSelectors(css)
  const blank = (node: Node | null) =>
    !node ||
    (node.nodeType === Node.TEXT_NODE
      ? !node.textContent?.trim()
      : node instanceof HTMLElement &&
        !(node instanceof HTMLStyleElement) &&
        !node.textContent?.trim() &&
        !(node instanceof HTMLImageElement && image(node)) &&
        ![...node.querySelectorAll('img')].some(image) &&
        !node.querySelector('style'))
  // The text above a node, climbing out of wrappers, up to a few hundred characters: enough to
  // reach a forward's marker over the From, Date, Subject and To lines below it.
  const above = (node: Node) => {
    let found = ''
    for (let at: Node | null = node; at && at !== body && found.length < 800; ) {
      const previous: Node | null = at.previousSibling
      if (!previous) at = at.parentNode
      else {
        found = `${previous.textContent ?? ''}\n${found}`
        at = previous
      }
    }
    return found
  }
  // The outermost marked quote that nothing visible follows. Only the last quote and the quotes
  // around it can end the message, so only that chain is checked, outermost first; a message with
  // more quotes than any reply carries is left whole.
  const candidates = body.querySelectorAll<HTMLElement>(QUOTES)
  const last = candidates[candidates.length - 1]
  if (!last || candidates.length > QUOTE_BUDGET) return whole
  const chain = [...candidates].filter((candidate) => candidate === last || candidate.contains(last))
  const quote = chain.find((candidate) => {
    const range = document.createRange()
    range.setStartAfter(candidate)
    range.setEndAfter(body)
    const after = range.cloneContents()
    return !after.textContent?.trim() && ![...after.querySelectorAll('img')].some(image)
  })
  if (!quote || FORWARD.test(above(quote)) || FORWARD.test((quote.textContent ?? '').slice(0, 400)))
    return whole
  // Gmail's block is bounded only when it holds nothing but its attribution and quotes: an answer
  // written inside it, below the quoted text, keeps the whole block.
  if (!quote.matches('blockquote')) {
    const rest = quote.cloneNode(true) as HTMLElement
    for (const node of rest.querySelectorAll('blockquote, .gmail_attr')) node.remove()
    if (!blank(rest)) return whole
  }
  const parts: Node[] = [quote]
  let before = quote.previousSibling
  while (before && blank(before) && !(before instanceof HTMLHRElement)) before = before.previousSibling
  // The attribution goes only when it stands alone on one line: a block or text that also holds
  // the reply stays, attribution and all.
  const said = before?.textContent?.trim() ?? ''
  const alone =
    !said.includes('\n') &&
    (before?.nodeType === Node.TEXT_NODE ||
      (before instanceof HTMLElement && !before.querySelector(BLOCKS) && !before.querySelector('img')))
  if (before && alone && attribution(said)) parts.unshift(before)
  for (const part of parts) part.parentNode?.removeChild(part)
  // Breaks and empty blocks that led up to the quote go with it.
  for (let tail = body.lastChild; tail && blank(tail); tail = body.lastChild) body.removeChild(tail)
  if (!shows(body, selectors)) return whole
  // Styles in the head go along, as sanitizing would have kept them, and so does the body's own
  // tag, whose colours the reader carries over.
  const styles = [...document.head.querySelectorAll('style')].map((style) => style.outerHTML)
  const attributes = [...body.attributes]
    .map((attribute) => ` ${attribute.name}="${attribute.value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`)
    .join('')
  return { html: styles.join('') + (attributes ? `<body${attributes}>` : '') + body.innerHTML, text, folded: true }
}

function foldText(html: string, text: string) {
  const whole = { html, text, folded: false }
  const lines = text.split('\n')
  const line = (index: number) => (lines[index] ?? '').trim()
  let start = lines.length
  while (start > 0 && (/^>/.test(line(start - 1)) || !line(start - 1))) start--
  if (!lines.slice(start).some((value) => /^\s*>/.test(value))) return whole
  // Quoted lines count as history only under an attribution: one line, or one a client wrapped
  // mid-address ("… Bea <" then "b@x.test> wrote:").
  let before = start - 1
  while (before >= 0 && !line(before)) before--
  const said = line(before)
  const wrapped =
    before > 0 && (line(before - 1).endsWith('<') || /^<?[^\s@<>]+@[^\s@<>]+>?\s/.test(said))
  if (before >= 0 && attribution(said)) start = before
  else if (wrapped && attribution(`${line(before - 1)}${line(before - 1).endsWith('<') ? '' : ' '}${said}`))
    start = before - 1
  else return whole
  if (FORWARD.test(lines.slice(Math.max(0, start - 8), start + 1).join('\n'))) return whole
  const kept = lines.slice(0, start).join('\n').trimEnd()
  return kept.trim() ? { html, text: kept, folded: true } : whole
}

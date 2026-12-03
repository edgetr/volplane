import { Tokenizer } from 'htmlparser2'

// Whether an SVG from mail or the network is cheap enough to hand a window as an <img>. There it
// runs no script and loads nothing, but what it draws isn't bounded by its bytes: each <use> draws
// its target again, so 26 levels of two <use> each (1.5 KB) are 2^26 shapes and a renderer that
// never answers. Mail rarely carries an SVG at all (a BIMI logo, now and then a picture), so only a
// plain profile of it is shown, and anything else is no image:
// - Read as Chromium's XML parser reads it, or not at all: UTF-8 (it reads a UTF-16 file by its
//   byte order mark, where this reading would see nothing), at most an XML declaration and an SVG
//   doctype with no internal subset (entities and default attributes would put elements and
//   references where this reading can't see them; an XHTML doctype gives it HTML's named
//   entities, so `&num;a` is a reference), no entity but XML's own five, no other processing
//   instruction or declaration. Where the two readings could still part, the file is malformed
//   and Chromium stops drawing there, so this one sees at least what it draws.
// - Nothing whose cost isn't what is written: filters, shadows and blending (per pixel), patterns
//   and markers (per tile and per vertex), dashed strokes (a short line can be a million dashes),
//   <foreignObject>, <image> and CSS images (a document or a picture inside, drawn unread: no
//   data: URL anywhere a URL can be), animation (it can retarget a reference), a path given by a
//   style sheet (one rule, every element); no @import.
// - At most MAX_ELEMENTS elements, and MAX_DRAWN drawn once every reference is followed. An
//   element draws itself (one; one more for each PER_UNIT characters of its attributes, a path
//   being as long as it is written; one for each character of its text, which is laid out and may
//   need another font; a layer if it has an opacity), its children, and for a <use> its target;
//   a url(#id) that isn't a gradient (a mask, a clip) costs its target and a layer for the
//   element that names it and for each element inside that one, which can inherit it (through a
//   custom property too); one in a style sheet, for every element in the file. A reference that
//   leads back to itself is refused.
// `tiny` also holds a BIMI logo to what SVG Tiny PS draws: no script, link or mask.
const MAX_ELEMENTS = 20_000
const MAX_DRAWN = 50_000
const MAX_REFERENCES = 50_000
// What a mask or a clip costs each element it applies to, besides its own shapes.
const LAYER = 25
const PER_UNIT = 8
const REFUSED = new Set([
  'foreignObject', 'image', 'filter', 'pattern', 'marker', 'animate', 'animateTransform', 'animateMotion', 'animateColor', 'set', 'discard',
  'iframe', 'video', 'audio', 'canvas', 'object', 'embed'
])
const NOT_TINY = new Set(['script', 'a', 'mask'])
const GRADIENTS = new Set(['linearGradient', 'radialGradient'])
const CSS_IMAGES = ['gradient(', 'image(', 'image-set(', 'cross-fade(', 'element(', 'paint(']
const DECLARATION = /^<\?xml(?:\s+[\w:.-]+\s*=\s*(?:"[^"<>]*"|'[^'<>]*'))*\s*\?>/
const DOCTYPE = /^<!DOCTYPE\s+svg(?:\s+PUBLIC\s+"-\/\/W3C\/\/DTD SVG [^"<>[\]]*"\s+"[^"<>[\]]*"|\s+SYSTEM\s+"[^"<>[\]]*")?\s*>/
// Longer than either is ever written.
const PROLOG = 400
const ENTITY = /&(?!(?:amp|lt|gt|quot|apos|#[0-9]{1,7}|#x[0-9a-f]{1,6});)/i
const local = (name: string) => name.slice(name.lastIndexOf(':') + 1)
// Text as CSS reads it: its escapes resolved.
const cssText = (value: string) =>
  value.replace(/\\([0-9a-f]{1,6})[ \t\n\r\f]?|\\([^\n])/gi, (_escape, hex: string | undefined, char: string | undefined) => {
    if (char !== undefined) return char
    const point = Number.parseInt(hex!, 16)
    return point > 0 && point <= 0x10ffff && (point < 0xd800 || point > 0xdfff) ? String.fromCodePoint(point) : '\ufffd'
  })
// The same without the characters a URL ignores, to find a scheme or a keyword in.
const squeezed = (css: string) => css.replace(/[\t\n\r\f]/g, '').toLowerCase()
// Every id a "#fragment" may name, however the reader of it treats spaces and %-escapes (as
// written, without the breaks a URL drops, and decoded); null when it can't be decoded at all.
function fragments(written: string) {
  const ids = new Set<string>()
  for (const form of [written, written.trim(), written.replace(/[\t\n\r]/g, ''), written.replace(/[\t\n\r]/g, '').trim()]) {
    ids.add(form)
    try {
      ids.add(decodeURIComponent(form))
    } catch {
      return null
    }
  }
  return ids
}
// The ids a text refers to as url(#id), quoted or not, closed or not; null when one can't be read.
function urlIds(text: string) {
  const ids: string[] = []
  for (const match of text.matchAll(/url\(\s*(?:"([^"]*)|'([^']*)|([^)]*))/gi)) {
    const url = (match[1] ?? match[2] ?? match[3] ?? '').trim()
    if (!url.startsWith('#')) continue
    const named = fragments(url.slice(1))
    if (named === null) return null
    ids.push(...named)
  }
  return ids
}
// The declaration and the doctype are the only "<?" and "<!" (besides comments and CDATA), each
// once and each in its plain form.
function plainProlog(text: string) {
  let declared = false,
    typed = false
  for (let at = text.indexOf('<'); at >= 0; at = text.indexOf('<', at + 1)) {
    const next = text[at + 1]
    if (next === '?') {
      if (declared || at > 0 || !DECLARATION.test(text.slice(at, at + PROLOG))) return false
      declared = true
    } else if (next === '!' && !text.startsWith('<!--', at) && !text.startsWith('<![CDATA[', at)) {
      if (typed || !DOCTYPE.test(text.slice(at, at + PROLOG))) return false
      typed = true
    }
  }
  return true
}

export function svgWithinBudget(bytes: Buffer, tiny = false): boolean {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return false
  }
  if (text.includes('\0') || ENTITY.test(text) || !plainProlog(text)) return false

  // Elements in document order: each one's parent, its name, and what it draws by reference
  // (`times`: once for a <use>; for a url(#id), once for the element and each one inside it).
  const parents: number[] = [],
    names: string[] = [],
    written: number[] = [],
    letters: number[] = [],
    layers: number[] = [],
    uses: (string[] | undefined)[] = [],
    paints: (string[] | undefined)[] = [],
    ids = new Map<string, number>(),
    sheetIds: string[] = []
  const open: number[] = []
  let refused = false,
    references = 0,
    tag = '',
    attributes: Record<string, string> | null = null,
    name = '',
    value = '',
    sheet: string[] | null = null,
    sheetAt = -1,
    sheetLayers = 0
  const refer = (list: (string[] | undefined)[], at: number, id: string) => {
    if (++references > MAX_REFERENCES) refused = true
    else (list[at] ??= []).push(id)
  }
  // What no style may hold, a style attribute or a sheet, but as the value that turns it off
  // (design tools write "stroke-dasharray:none" and "mix-blend-mode:normal" into plain shapes).
  const STYLE_REFUSED = ['data:', '@import', 'filter', 'dasharray', 'shadow', 'blend', 'isolation', 'path(', ...CSS_IMAGES]
  const styled = (read: string) => {
    const plain = read.replace(/(?:stroke-dasharray\s*:\s*none|mix-blend-mode\s*:\s*normal|isolation\s*:\s*auto)(?![\w-])/g, '')
    return !STYLE_REFUSED.some((word) => plain.includes(word))
  }
  const fades = (read: string) => /(?:^|[;{\s])opacity\s*:/.test(read)
  const opened = (selfClosing: boolean) => {
    if (!attributes || refused) return
    const at = parents.length
    if (at >= MAX_ELEMENTS) return void (refused = true)
    const element = local(tag)
    parents.push(open.length ? open[open.length - 1]! : -1)
    names.push(element)
    written.push(0)
    letters.push(0)
    layers.push(0)
    if (REFUSED.has(element) || /^fe[A-Z]/.test(element) || (tiny && NOT_TINY.has(element))) refused = true
    for (const [key, raw] of Object.entries(attributes)) {
      const attribute = local(key)
      written[at]! += raw.length
      const read = squeezed(cssText(raw))
      if (/dasharray|blend|isolation/i.test(attribute) && !['none', 'normal', 'auto'].includes(raw.trim())) refused = true
      if (key === 'id' && !ids.has(raw)) ids.set(raw, at)
      if (attribute === 'filter' || (attribute === 'style' && !styled(read))) refused = true
      // A data: URL wherever a value can name one (url(), image-set() and the like take it bare),
      // and the images CSS makes of nothing.
      if (/(?:^|["'(,\s])data:/.test(read) || CSS_IMAGES.some((word) => read.includes(word))) refused = true
      if (attribute === 'opacity' || (attribute === 'style' && fades(read))) layers[at] = LAYER
      if (attribute === 'href') {
        if (raw.replace(/[\t\n\r]/g, '').trim().toLowerCase().startsWith('data:')) refused = true
        const href = raw.trim()
        if (element === 'use' && href.startsWith('#')) {
          const named = fragments(href.slice(1))
          if (named === null) refused = true
          else for (const id of named) refer(uses, at, id)
        }
        continue
      }
      const named = /url\(/i.test(raw) || raw.includes('\\') ? urlIds(cssText(raw)) : []
      if (named === null) refused = true
      else for (const id of named) refer(paints, at, id)
    }
    attributes = null
    if (selfClosing) return
    open.push(at)
    // A style sheet is all the text up to its own end tag.
    if (element === 'style' && !sheet) {
      sheet = []
      sheetAt = at
    }
  }
  const tokenizer = new Tokenizer(
    { xmlMode: true, decodeEntities: true },
    {
      onopentagname(start, end) {
        tag = text.slice(start, end)
        attributes = {}
      },
      onattribname(start, end) {
        name = text.slice(start, end)
        value = ''
      },
      // As XML reads an attribute: a line break or a tab written in it is a space.
      onattribdata(start, end) {
        value += text.slice(start, end).replace(/\r\n?|[\n\t]/g, ' ')
      },
      onattribentity(point) {
        value += String.fromCodePoint(point)
      },
      onattribend() {
        if (attributes && !Object.prototype.hasOwnProperty.call(attributes, name)) attributes[name] = value
        value = ''
      },
      onopentagend: () => opened(false),
      onselfclosingtag: () => opened(true),
      onclosetag() {
        if (open.pop() === sheetAt && sheet) {
          const css = cssText(sheet.join(''))
          const read = squeezed(css)
          const named = urlIds(css)
          if (fades(read)) sheetLayers++
          if (!styled(read) || named === null) refused = true
          else
            for (const id of named) {
              if (++references > MAX_REFERENCES) refused = true
              else sheetIds.push(id)
            }
          sheet = null
          sheetAt = -1
        }
      },
      ontext(start, end) {
        if (sheet) sheet.push(text.slice(start, end))
        else if (open.length) letters[open[open.length - 1]!]! += text.slice(start, end).replace(/\s+/g, '').length
      },
      ontextentity(point) {
        if (sheet) sheet.push(String.fromCodePoint(point))
        else if (open.length) letters[open[open.length - 1]!]!++
      },
      oncdata(start, end) {
        if (sheet) sheet.push(text.slice(start, end))
        else if (open.length) letters[open[open.length - 1]!]! += end - start
      },
      oncomment() {},
      ondeclaration() {},
      onend() {},
      onprocessinginstruction() {}
    }
  )
  try {
    tokenizer.write(text)
    tokenizer.end()
  } catch {
    return false
  }
  if (refused || sheet) return false

  const count = parents.length
  // Each element's own subtree: itself and every element inside it.
  const inside = new Float64Array(count).fill(1)
  for (let at = count - 1; at > 0; at--) if (parents[at]! >= 0) inside[parents[at]!]! += inside[at]!
  const children: number[][] = Array.from({ length: count }, () => [])
  for (let at = 0; at < count; at++) if (parents[at]! >= 0) children[parents[at]!]!.push(at)
  const target = (id: string) => {
    const at = ids.get(id)
    return at === undefined || GRADIENTS.has(names[at]!) ? undefined : at
  }
  // What an element needs drawn before it is: its children and its <use> targets once, and each
  // url(#id) target with its layer `times` over.
  const needs = (at: number) => {
    const needed: { at: number; times: number; layer: number }[] = children[at]!.map((child) => ({ at: child, times: 1, layer: 0 }))
    for (const id of uses[at] ?? []) {
      const used = ids.get(id)
      if (used !== undefined) needed.push({ at: used, times: 1, layer: 0 })
    }
    for (const id of paints[at] ?? []) {
      const painted = target(id)
      if (painted !== undefined) needed.push({ at: painted, times: inside[at]!, layer: LAYER })
    }
    return needed
  }
  // Found without recursion (a chain of references is as long as the file); counts stop just past
  // the budget, so they stay small.
  const drawn = new Float64Array(count),
    state = new Uint8Array(count)
  const weigh = (root: number) => {
    const stack = [{ at: root, needs: needs(root), next: 0 }]
    state[root] = 1
    while (stack.length) {
      const top = stack[stack.length - 1]!
      if (top.next < top.needs.length) {
        const need = top.needs[top.next++]!.at
        if (state[need] === 1) return false
        if (state[need] === 0) {
          state[need] = 1
          stack.push({ at: need, needs: needs(need), next: 0 })
        }
        continue
      }
      let sum = 1 + Math.floor(written[top.at]! / PER_UNIT) + letters[top.at]! + layers[top.at]!
      for (const need of top.needs) sum += (drawn[need.at]! + need.layer) * need.times
      drawn[top.at] = Math.min(sum, MAX_DRAWN + 1)
      state[top.at] = 2
      stack.pop()
    }
    return true
  }
  let total = 0
  for (let at = 0; at < count; at++) {
    if (state[at] === 0 && !weigh(at)) return false
    if (parents[at] === -1) total += drawn[at]!
  }
  // A sheet's opacity may be every element's.
  total += sheetLayers * LAYER * count
  for (const id of sheetIds) {
    const painted = target(id)
    if (painted !== undefined) total += (drawn[painted]! + LAYER) * count
  }
  return total <= MAX_DRAWN
}

// Supplemental: synthetic and seeded random style text and image references for the reader's
// document, which reads untrusted mail on the window's thread. No real mail.
import { describe, expect, it } from 'vitest'
import { declaredColor, inlinePart, inlineResolver, neutralizedStyle, readerDocuments } from '../src/renderer/mail-document'
import { prepareEverything } from '../src/renderer/verdicts'
// The preparation itself, as the probe window runs it (src/renderer/probe.ts); the window's own
// gate on main's verdicts is checked in verdicts.test.ts.
prepareEverything()

// Generous for a slow machine: each input below takes a few milliseconds here, and the
// backtracking patterns they replace took seconds on the smallest of them.
const BOUND = 400
// The one input that builds a whole document in jsdom, on a cold start, takes about 130 ms here:
// BOUND would be only 3 times that. 1,000 ms is 7 times, and the backtracking it replaced took
// seconds.
const DOCUMENT_BOUND = 1000
const timed = <T,>(task: () => T, bound = BOUND) => {
  const started = performance.now()
  const value = task()
  expect(performance.now() - started).toBeLessThan(bound)
  return value
}
function random(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}
const text = (next: () => number, pieces: string[], count: number) =>
  Array.from({ length: Math.floor(next() * count) }, () => pieces[Math.floor(next() * pieces.length)]).join('')

// The patterns these functions replaced, kept here to show they read every short input the same
// (the style one keeping a quoted data: image too).
const QUOTED_STYLE = /url\((?!["']?data:image\/)[^)]*\)|@import[^;]*;?|expression\s*\(/gi
const OLD_DECLARATION = /^\s*([a-z-]+)\s*:\s*([^;]*?)\s*(?:!important)?\s*$/i
function oldDeclared(style: string, property: 'color' | 'background-color') {
  const COLOR = /^(#[0-9a-f]{3,8}|[a-z]{3,30}|(?:rgb|hsl)a?\([\d\s.,%/a-z-]{1,60}\))$/i
  const color = (value: string) => {
    const trimmed = value.trim()
    const hex = /^[0-9a-f]{6}$/i.test(trimmed) ? `#${trimmed}` : trimmed
    return COLOR.test(hex) ? hex : ''
  }
  let found = ''
  for (const part of style.split(';')) {
    const match = OLD_DECLARATION.exec(part)
    const name = match?.[1]?.toLowerCase()
    if (!match || (name !== property && !(property === 'background-color' && name === 'background'))) continue
    const value = match[2]!.replace(/url\([^)]*\)/gi, ' ')
    found =
      name === property
        ? color(value)
        : (value.match(/#[0-9a-f]{3,8}\b|(?:rgb|hsl)a?\([^)]*\)|\b[a-z]{3,30}\b/gi) ?? [])
            .map(color)
            .find((token) => token && !/^(none|url|top|left|right|bottom|center|repeat|no|fixed|scroll|local|cover|contain|auto|inherit|initial|unset|border|padding|content|box|space|round|x|y)$/i.test(token)) ?? found
  }
  return found
}

describe('style text', () => {
  it('neutralizes what the earlier pattern did, for 5,000 random short styles', () => {
    const next = random(7)
    const pieces = ['url(', 'URL(', ')', ' ', '\t', '"', "'", 'data:image/', 'DATA:IMAGE/', 'data:', '@import', '@IMPORT', ';', 'expression', 'Expression', '(', 'x', 'a.png', 'position:fixed', '\n']
    for (let run = 0; run < 5000; run++) {
      const style = text(next, pieces, 12)
      // As the earlier pattern did, but a data: image stays quoted too (as the engine writes every
      // url()); a url() no ")" follows (which CSS closes at the end of the text) now goes with the
      // rest of the text.
      const out = neutralizedStyle(style)
      if (!/url\(/i.test(style.slice(style.lastIndexOf(')') + 1))) expect(out).toBe(style.replace(QUOTED_STYLE, 'none'))
      else {
        expect(out.slice(out.lastIndexOf(')') + 1)).not.toMatch(/url\(/i)
        expect(out).not.toMatch(/@import|expression\s*\(/i)
      }
    }
  })

  it('reads body colours as the earlier pattern did, for 5,000 random short styles', () => {
    const next = random(11)
    const pieces = ['color', 'background', 'background-color', ':', ';', ' ', '\t', '!important', '!IMPORTANT', 'red', '#fff', '#123456', '123456', 'rgb(', 'hsla(', '1, 2, 3', ')', 'url(', 'x.png', 'none', 'center', 'transparent', 'Navy']
    for (let run = 0; run < 5000; run++) {
      const style = text(next, pieces, 14)
      for (const property of ['color', 'background-color'] as const)
        expect(declaredColor(style, property)).toBe(oldDeclared(style, property))
    }
  })

  it('reads long malformed styles in time linear in their length', () => {
    for (const style of [
      `color:a${' '.repeat(200000)}b`,
      `background:${'url('.repeat(200000)}`,
      `background:${'rgb('.repeat(200000)}`,
      `background:${'hsla('.repeat(100000)}) ${'rgb('.repeat(100000)}`,
      `background:${'url(x'.repeat(100000)})${' red'.repeat(50000)}`,
      `color:${'!important'.repeat(50000)}`
    ]) {
      timed(() => declaredColor(style, 'background-color'))
      timed(() => declaredColor(style, 'color'))
    }
    for (const style of [`a{b:${'url('.repeat(500000)}}`, `${'url( data:image/'.repeat(100000)}`, `${'expression'.repeat(100000)}${' '.repeat(100000)}`, `@import${' '.repeat(1000000)}`])
      timed(() => neutralizedStyle(style))
  })

  it('builds the reader’s document from a body whose styles hold unclosed functions and long spaces', () => {
    const html = `<body style="background:${'rgb('.repeat(20000)}; color:navy${' '.repeat(20000)}x"><style>p{background:${'url('.repeat(100000)}}</style><p style="color:${'url('.repeat(20000)}">Hello</p></body>`
    const { shown } = timed(() => readerDocuments(html, '', false), DOCUMENT_BOUND)
    expect(shown).toContain('Hello')
  })
})

describe('image references', () => {
  type Part = { id: string; contentId: string | null; contentLocation?: string | null; filename: string }
  // The earlier lookup: a search of every part for every source.
  function oldInlinePart(src: string, parts: Part[]) {
    if (!src) return undefined
    if (/^cid:/i.test(src)) {
      let id = src.slice(4)
      try {
        id = decodeURIComponent(id)
      } catch {
        /* As written. */
      }
      id = id.trim().replace(/^<|>$/g, '')
      if (!id) return undefined
      return parts.find((part) => part.contentId === id) ?? parts.find((part) => part.contentId?.toLowerCase() === id.toLowerCase())
    }
    const located = parts.find((part) => part.contentLocation && part.contentLocation === src)
    if (located || /^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//')) return located
    let name = src.split(/[?#]/)[0]!.split('/').pop() ?? ''
    try {
      name = decodeURIComponent(name)
    } catch {
      /* As written. */
    }
    return name
      ? parts.find((part) => part.filename.toLowerCase() === name.toLowerCase() || part.contentLocation?.split('/').pop()?.toLowerCase() === name.toLowerCase())
      : undefined
  }

  it('resolves sources as a search of every part did, for 2,000 random messages', () => {
    const next = random(13)
    const names = ['a.png', 'A.PNG', 'b.gif', 'x', '', 'img/a.png', 'http://h/a.png', 'http://h/b.gif', '//h/a.png', 'cid:a', 'CID:A', 'cid:%3Ca%3E', 'cid:%E0', 'a', 'A', 'b', 'a.png?x=1', 'a.png#f', 'dir/']
    const pick = () => names[Math.floor(next() * names.length)]!
    for (let run = 0; run < 2000; run++) {
      const parts: Part[] = Array.from({ length: Math.floor(next() * 6) }, (_, at) => ({
        id: String(at),
        contentId: next() < 0.5 ? pick().replace(/^cid:/i, '') : null,
        ...(next() < 0.5 ? { contentLocation: next() < 0.2 ? null : pick() } : {}),
        filename: pick()
      }))
      const resolve = inlineResolver(parts)
      for (let source = 0; source < 6; source++) {
        const src = pick()
        expect(resolve(src)?.id).toBe(oldInlinePart(src, parts)?.id)
        expect(inlinePart(src, parts)?.id).toBe(oldInlinePart(src, parts)?.id)
      }
    }
  })

  it('resolves 50,000 sources among 50,000 parts in time linear in both', () => {
    const parts: Part[] = Array.from({ length: 50000 }, (_, at) => ({
      id: String(at),
      contentId: `c${at}@x`,
      contentLocation: `http://h/l${at}.png`,
      filename: `f${at}.png`
    }))
    const sources = Array.from({ length: 50000 }, (_, at) => [`cid:C${at}@X`, `http://h/l${at}.png`, `f${at}.PNG`, `missing${at}.png`][at % 4]!)
    const found = timed(() => {
      const resolve = inlineResolver(parts)
      return sources.map((src) => resolve(src)?.id)
    })
    expect(found.slice(0, 4)).toEqual(['0', '1', '2', undefined])
  })
})

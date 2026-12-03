// Supplemental: synthetic message bodies in the forms the owner's cache showed broken (Outlook's
// commented styles, dark newsletters, plain text with URLs, video, inline image references).
import { afterEach, describe, expect, it, vi } from 'vitest'
import DOMPurify from 'dompurify'
import {
  boundedHtml,
  fittedDocument,
  foldQuote,
  imageSources,
  inlinePart,
  mailDocument,
  mailLinks,
  readerDocuments,
  readerTemplate,
  showsBody
} from '../src/renderer/mail-document'
import { prepareEverything } from '../src/renderer/verdicts'
import { setWindows } from '../src/shared/platform'
import { linkifyText } from '../src/shared/text'
// The preparation itself, as the probe window runs it (src/renderer/probe.ts); the window's own
// gate on main's verdicts is checked in verdicts.test.ts.
prepareEverything()

afterEach(() => {
  setWindows(false)
  vi.restoreAllMocks()
})
// The document without the reader's marks (data-vp*), which both of its copies carry.
const unmarked = (document: string) => document.replace(/ data-vp(?:-quote|-image)?="[^"]*"/g, '')
const body = (document: string) => unmarked(document).slice(unmarked(document).indexOf('<body'))

// CSS as the engine serialises it, compared without its spaces, quotes and closing semicolons.
const css = (text: string) => text.replace(/&quot;/g, '"').replace(/;\s*(?=[}"]|$)/g, '').replace(/["'\s]/g, '')

describe('message documents', () => {
  it('keeps Outlook’s commented style sheets, still hardened', () => {
    const outlook = mailDocument(
      '<html><head><style><!-- p.MsoNormal{margin:0cm;font-size:11pt} .x{background:url(https://t.test/p.gif)} @import url(https://t.test/a.css); --></style></head><body><p class="MsoNormal">One</p><p class="MsoNormal">Two</p></body></html>',
      '',
      false
    )
    expect(css(outlook)).toContain(css('p.MsoNormal{margin:0cm;font-size:11pt}'))
    expect(outlook).not.toContain('t.test')
    expect(outlook).not.toContain('<!--')
    // Other markup in a sheet's text no longer drops it, and can't end it either.
    const markup = mailDocument('<style>p{color:red} /* <b> </style> */</style><p>y</p>', '', false)
    expect(css(markup)).toContain(css('p{color:red}'))
    expect(markup).not.toContain('<b>')
    expect(markup.match(/<style>/g)?.length).toBe(2)
  })

  it('turns video and audio into a link to the source with the poster, keeping their fallback', () => {
    const result = body(
      mailDocument(
        '<video src="https://cdn.example.invalid/clip.mp4" poster="cid:poster"><source src="x.webm">Your mail app can’t play video.</video><audio controls><source src="https://cdn.example.invalid/a.mp3">Listen</audio><video src="javascript:alert(1)">Fallback only</video>',
        '',
        false,
        { 'cid:poster': { src: 'data:image/png;base64,iVBORw0KGgo=' } }
      )
    )
    expect(result).toContain('<a href="https://cdn.example.invalid/clip.mp4" target="_blank" rel="noopener noreferrer" title="https://cdn.example.invalid/clip.mp4"><img src="data:image/png;base64,iVBORw0KGgo=" alt="Video"></a>Your mail app can’t play video.')
    expect(result).toContain('<a href="https://cdn.example.invalid/a.mp3" target="_blank" rel="noopener noreferrer" title="https://cdn.example.invalid/a.mp3">Open audio</a>Listen')
    expect(result).toContain('Fallback only')
    expect(result).not.toMatch(/javascript:|<video|<audio|<source/)
  })

  it('carries a body’s own background and text colours into the frame', () => {
    const attributes = unmarked(mailDocument('<body bgcolor="#111111" text="#f0f0f0" link="#8ab4f8"><p>Dark</p></body>', '', false))
    expect(attributes).toContain('body{background-color:#111111;color:#f0f0f0}a{color:#8ab4f8}')
    const style = unmarked(mailDocument('<body style="background:#000000 url(https://t.test/bg.png) no-repeat; color: rgb(250, 250, 250)"><p>Dark</p></body>', '', false))
    // Its picture goes along as a numbered image (fetched by main, measured like any background),
    // never by its own URL.
    expect(style).toContain('<body style="background-color:#000000;color:rgb(250, 250, 250);background-image:url(https://image.volplane.invalid/0)">')
    expect(style).not.toContain('t.test')
    // A reply whose quoted history is folded away keeps its body's colours too.
    const folded = foldQuote('<body bgcolor="#111111" text="#eeeeee"><p>Reply</p><div class="gmail_quote"><div class="gmail_attr">On Mon, Oct 19, 2026 at 10:00 Ada &lt;ada@example.test&gt; wrote:</div><blockquote>Old</blockquote></div></body>', '')
    expect(folded.folded).toBe(true)
    expect(mailDocument(folded.html, '', false)).toContain('body{background-color:#111111;color:#eeeeee}')
    // Nothing that isn't a colour gets through.
    const hostile = mailDocument('<body bgcolor="red;}*{display:none" style="color:expression(alert(1))"><p>x</p></body>', '', false)
    expect(hostile).not.toMatch(/display:none|expression/)
  })

  it('carries a body’s background picture, from its attribute or its style, into the reader’s body (round 2 P3)', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo='
    for (const html of [
      '<body background="https://cdn.test/paper.png"><p>Letter</p></body>',
      '<body style="background-image:url(\'https://cdn.test/paper.png\');background-repeat:repeat-y"><p>Letter</p></body>'
    ]) {
      // Named first, as the body comes first in the document, so main fetches it.
      expect(readerTemplate(html, '', false).images).toEqual(['https://cdn.test/paper.png'])
      const remote = { 'https://cdn.test/paper.png': { status: 'loaded' as const, src: png, svg: false, width: 32, height: 32 } }
      const { shown, measured } = readerDocuments(html, '', false, {}, 1, remote, null, [{ id: 0, layers: [0] }])
      // The measuring window sees the body paint image 0; the shown body gets the loaded picture.
      expect(body(measured)).toMatch(/^<body[^>]* style="background-image:url\(https:\/\/image\.volplane\.invalid\/0\)/)
      expect(shown).toContain(`[data-vp="0"]:not(#vp-x):not(#vp-x):not(#vp-x){background-image:url(${png})!important}`)
      expect(shown).not.toContain('cdn.test')
    }
    // A background attribute that isn't a plain URL carries nothing.
    expect(readerTemplate('<body background="javascript:alert(1)"><p>x</p></body>', '', false).images).toEqual([])
  })

  it('keeps the class, dir and lang the body’s own rules select it by, on the body that has its colours', () => {
    // A dark newsletter whose text colour comes from a rule on the body's class: without the class
    // the text is the reader's dark ink on the body's black.
    const dark = mailDocument('<body bgcolor="#000000" class="light" dir="rtl" lang="ar"><style>.light{color:white}</style><p>Message text</p></body>', '', false)
    expect(dark).toContain('body{background-color:#000000;}')
    expect(body(dark)).toMatch(/^<body class="light" dir="rtl" lang="ar">/)
    // The frame's document computes the text white on black.
    document.open()
    document.write(dark)
    document.close()
    expect(getComputedStyle(document.querySelector('p')!).color).toBe('rgb(255, 255, 255)')
    // A style on the body stays on the same element, after its attributes.
    expect(body(mailDocument('<body class="a b" style="color:#eeeeee"><p>x</p></body>', '', false))).toMatch(
      /^<body class="a b" style="color:#eeeeee">/
    )
    // Nothing that could leave its quotes, and no direction or language that isn't one.
    const hostile = body(mailDocument('<body class="ok x&quot;onload=&quot;y" dir="sideways" lang="en&quot;x"><p>x</p></body>', '', false))
    expect(hostile).toMatch(/^<body class="ok">/)
    // Plain text has no body attributes to carry.
    expect(body(mailDocument('', 'Plain', false))).toMatch(/^<body>/)
  })

  it('links the URLs of plain-text mail through the validated link path', () => {
    const result = body(mailDocument('', 'See https://example.com/a?b=1&c=2. Or mail mailto:ada@example.test, not javascript:alert(1).', false))
    expect(result).toContain('<a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer" title="https://example.com/a?b=1&amp;c=2">https://example.com/a?b=1&amp;c=2</a>.')
    expect(result).toContain('<a href="mailto:ada@example.test" target="_blank" rel="noopener noreferrer" title="mailto:ada@example.test">mailto:ada@example.test</a>,')
    expect(result).not.toContain('href="javascript')
    expect(linkifyText('(see https://en.wikipedia.org/wiki/Foo_(bar)) <b>')).toBe(
      '(see <a href="https://en.wikipedia.org/wiki/Foo_(bar)">https://en.wikipedia.org/wiki/Foo_(bar)</a>) &lt;b&gt;'
    )
    expect(mailLinks('', 'Docs at https://docs.example.com/start')).toEqual([
      { label: 'https://docs.example.com/start', url: 'https://docs.example.com/start' }
    ])
  })

  it('links plain text in time linear in its length, however many brackets trail a URL', () => {
    // Adversarial input: a quadratic trim takes seconds for 40,000 trailing brackets (about
    // 1.7 s at 20,000); a linear one takes milliseconds, well inside the generous bound.
    const brackets = ')'.repeat(40000)
    const input = `see https://a.example/x${brackets} and https://b.example/${'(]'.repeat(20000)}} then (https://c.example/(y)).`
    const started = performance.now()
    const html = linkifyText(input)
    expect(performance.now() - started).toBeLessThan(500)
    expect(html).toContain(`<a href="https://a.example/x">https://a.example/x</a>${brackets}`)
    expect(html).toContain('<a href="https://c.example/(y)">https://c.example/(y)</a>).')
    // A URL over the 4,096-character limit is no link, whatever trails it.
    expect(linkifyText(`https://d.example/${'a'.repeat(5000)}${brackets}`)).not.toContain('<a ')
    // Trimmed brackets are counted down as they go: one of two closing brackets stays.
    expect(linkifyText('https://e.example/(a))')).toBe('<a href="https://e.example/(a)">https://e.example/(a)</a>)')
  })

  it('uses the platform’s own text font', () => {
    expect(mailDocument('', 'x', false)).toContain('font:15px/1.6 -apple-system,BlinkMacSystemFont')
    setWindows(true)
    expect(mailDocument('', 'x', false)).toContain("font:15px/1.6 'Segoe UI Variable Text','Segoe UI',sans-serif")
  })

  it('measures with blank stand-ins of each inline image’s size, and shows the image itself', () => {
    const image = { src: `data:image/png;base64,${'A'.repeat(4000)}`, width: 600, height: 300 }
    const unsized = { src: 'data:image/svg+xml;base64,PHN2Zy8+' }
    const { shown, measured } = readerDocuments('<img src="cid:a"><img src="logo.svg">', '', false, {
      'cid:a': image,
      'logo.svg': unsized
    })
    expect(shown).toContain(image.src)
    expect(measured).not.toContain(image.src)
    expect(measured).toContain(`data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="300"/>')}`)
    // SVG shows only as an image the message itself carries; one written into the HTML stays out.
    expect(measured).toContain(unsized.src)
    expect(mailDocument('<img src="data:image/svg+xml;base64,PHN2Zy8+">', '', false)).not.toContain('svg+xml')
  })

  it('applies what measuring found to the shown document only', () => {
    const shown = mailDocument('<p>x</p>', '', false)
    expect(fittedDocument(shown, 1, null)).toBe(shown)
    // As rules of the reader's own layer, never attributes of the document's root.
    expect(fittedDocument(shown, 0.625, 'wide')).toMatch(/@layer vp[0-9a-f]+\{html\{zoom:0\.625!important\}html\{overflow-x:auto!important;overflow-y:hidden!important\}html body\{overflow:visible!important\}\}\/\*fit\*\//)
    expect(fittedDocument(shown, 1, 'scroll')).toMatch(/@layer vp[0-9a-f]+\{html\{zoom:1!important\}html\{overflow-x:auto!important;overflow-y:scroll!important\}html body\{overflow:visible!important\}\}\/\*fit\*\//)
    for (const mode of ['wide', 'scroll', null] as const) expect(fittedDocument(shown, 0.5, mode)).toContain('<html lang="en" data-vp="100000">')
  })
})

describe('hostile style text', () => {
  const deep = (depth: number) => `${'@media all{'.repeat(depth)}p{color:red}${'}'.repeat(depth)}`
  it('never hands a CSS parser a sheet nested past its bound, and walks the rest without recursion', () => {
    // 10,000 groups deep: Chromium's parser crashes the renderer some thousands deep, and a
    // recursive walk of the rules overflows the stack.
    for (const html of [
      `<style>${deep(10000)}</style><p>Hello</p>`,
      `<svg><style>${'@media all&#123;'.repeat(10000)}</style></svg><p>Hello</p>`,
      `<template><style>${deep(10000)}</style></template><p>Hello</p>`
    ]) {
      const { shown, measured } = readerDocuments(html, 'Hello as text', false)
      expect(shown).toContain('Hello')
      expect(shown).not.toContain('@media all{@media all')
      expect(measured).not.toContain('@media all{@media all')
      expect(boundedHtml(html)).not.toContain('@media all{@media all')
      expect(() => readerTemplate(html, '', true)).not.toThrow()
      expect(showsBody(html, '')).toBe(true)
      expect(foldQuote(html, '').folded).toBe(false)
      expect(mailLinks(`${html}<a href="https://example.com/x">x</a>`)).toEqual([{ url: 'https://example.com/x', label: 'x' }])
      expect(imageSources(`${html}<img src="https://cdn.test/a.png">`)).toEqual(['https://cdn.test/a.png'])
    }
    // Within the bound a sheet is kept as written; one with more declarations to read than an edit
    // may read is left out.
    expect(mailDocument(`<style>${deep(40)}</style><p>x</p>`, '', false)).toContain(deep(40))
    expect(mailDocument(`<style>${'.a{position:fixed}'.repeat(20_001)}</style><p>x</p>`, '', false)).not.toContain('.a{')
    // Mail that only has many open brackets in its text reads as written.
    const text = '<p>' + ':( '.repeat(300) + '</p>'
    expect(boundedHtml(text)).toBe(text)
  })

  it('reads how deep style text nests as CSS reads it: comments, strings, escapes and url()s', () => {
    // Past the fast path (a thousand characters that could open a block), each style is read.
    const kept = (css: string) => !boundedHtml(`<style>${css}</style><p>${'('.repeat(1000)}</p>`).includes('<style></style>')
    const r = (text: string, times = 200) => text.repeat(times)
    // Deep as CSS reads it, however a count of brackets would read it.
    for (const deep of [
      r('@media all{/*}*/'),
      r('a{--x:"}";'),
      r('a{--x:\\};'),
      r(':is(/*)*/') + 'p' + r(')') + '{}',
      r('a{b:1url('),
      r('a{b:#url('),
      r('a{b:1u\\72l('),
      r('a{x:"\n{'),
      r('a{b:url("x"'),
      `@supports ${r('(/*)*/')}display:block${r(')')}{p{}}`
    ])
      expect(kept(deep), deep.slice(0, 30)).toBe(false)
    // Shallow as CSS reads it, however many brackets it holds.
    for (const shallow of [
      `a{b:${r('url({{{)')}}`,
      `a{b:${r('u\\72l({{{)')}}`,
      `a{b:${r('url(x y {{)')}}`,
      `a{b:"${r('{')}"}`,
      `a{b:/*${r('{')}*/}`,
      `a{b:${r('\\{')}}`,
      `a{x:"${r('\\\n{')}"}`,
      `<!--${r('a{b:c}')}-->`,
      r('a{}')
    ])
      expect(kept(shallow), shallow.slice(0, 30)).toBe(true)
    // Style attributes too, and var() references past the bound across the body.
    expect(boundedHtml(`<p style="--v:${r('var(--a,/*)*/', 1100)}1px">x</p>`)).not.toContain('--v')
    // Below a thousand characters that could open a block nothing nests or refers that deep.
    const few = `<p style="--v:${r('var(--a,/*)*/')}1px">x</p>`
    expect(boundedHtml(few)).toBe(few)
    const chain = Array.from({ length: 4100 }, (_, at) => `--v${at + 1}:var(--v${at})`).join(';')
    expect(boundedHtml(`<style>div{${chain}}</style><p>x</p>`)).toContain('<style></style>')
    expect(boundedHtml(`<style>div{--a:var(--b)}</style><p>${r('(', 1000)}</p>`)).toContain('var(--b)')
  })

  it('shows a message whose document can’t be made as its plain text, escaped', () => {
    vi.spyOn(DOMPurify, 'sanitize').mockImplementationOnce(() => {
      throw new RangeError('Maximum call stack size exceeded')
    })
    const { shown } = readerDocuments('<p>Designed</p>', 'Plain <b>text</b>', false)
    expect(shown).toContain('Plain &lt;b&gt;text&lt;/b&gt;')
    expect(shown).not.toContain('Designed')
  })
})

describe('at-rule descriptors', () => {
  it('keeps them as written, numbering the images they name in place', () => {
    const html =
      '<style>@property --hero{syntax:"<image>";inherits:false;initial-value:url(https://cdn.test/registered.png)} @font-face{font-family:X;src:url("https://cdn.test/x.woff") format("woff"),local(Arial)} .r{background-image:var(--hero)}</style><p class="r">x</p>'
    const { measured, shown, images } = readerDocuments(html, '', true)
    expect(images).toEqual(['https://cdn.test/registered.png', 'https://cdn.test/x.woff'])
    for (const document of [measured, shown]) {
      expect(document).toContain('initial-value:url(https://image.volplane.invalid/0)')
      expect(document).toContain('syntax:"\\3c image>";inherits:false')
      expect(document).toContain('src:url(https://image.volplane.invalid/1) format("woff"),local(Arial)')
      expect(document).not.toContain('cdn.test')
    }
  })
})

describe('inline image references', () => {
  const parts = [
    { id: '1', contentId: 'ii_abc', contentLocation: null, filename: 'poster.jpg' },
    { id: '2', contentId: null, contentLocation: 'http://example.invalid/logo.png', filename: 'logo.png' },
    { id: '3', contentId: 'Image001.PNG@01D', filename: 'image001.png' }
  ]
  it('resolves cid:, Content-Location and bare file names, never other remote URLs', () => {
    expect(inlinePart('cid:ii_abc', parts)?.id).toBe('1')
    expect(inlinePart('cid:%3Cii_abc%3E', parts)?.id).toBe('1')
    expect(inlinePart('cid:image001.png@01d', parts)?.id).toBe('3')
    expect(inlinePart('http://example.invalid/logo.png', parts)?.id).toBe('2')
    expect(inlinePart('poster.jpg', parts)?.id).toBe('1')
    expect(inlinePart('images/IMAGE001.png', parts)?.id).toBe('3')
    expect(inlinePart('https://tracker.invalid/poster.jpg', parts)).toBeUndefined()
    expect(inlinePart('cid:missing', parts)).toBeUndefined()
    expect(imageSources('<p><img src=" cid:ii_abc "><img src="poster.jpg"><img src="cid:ii_abc"></p>')).toEqual([
      'cid:ii_abc',
      'poster.jpg'
    ])
  })
})

it('a link shows where it goes on hover, never the tooltip its sender wrote', () => {
  const page = mailDocument(
    '<a href="https://accounts.google.com.evil.example/login" title="https://accounts.google.com">https://accounts.google.com/security</a>' +
      '<a href="https://google.com@evil.example/x">two</a><a href="https://аррӏе.example/">three</a><a href="javascript:alert(1)" title="safe">four</a>',
    '',
    false
  )
  expect(page).toContain('title="https://accounts.google.com.evil.example/login"')
  expect(page).not.toContain('title="https://accounts.google.com"')
  expect(page).toContain('title="https://evil.example/x"')
  expect(page).toMatch(/title="https:\/\/xn--[a-z0-9-]+\.example\/"/)
  expect(page).not.toContain('title="safe"')
})

it('shows the text of mail whose HTML would cost a parser far more than its length', () => {
  expect(boundedHtml('<div>'.repeat(50_000))).toBe('')
  expect(boundedHtml(`<div>${Array.from({ length: 3000 }, (_value, at) => `<b a=${at}>`).join('')}</div>${'<div>x</div>'.repeat(3000)}`)).toBe('')
  expect(mailLinks('<div>'.repeat(50_000) + '<a href="https://example.invalid/">x</a>', 'See https://example.invalid/text')).toEqual([
    { label: 'https://example.invalid/text', url: 'https://example.invalid/text' }
  ])
})

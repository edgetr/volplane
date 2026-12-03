// Supplemental: synthetic message bodies, and the computed styles the measuring window would read
// for them, for the dark reader. Chromium itself is checked in the desktop checks. No real mail.
import { afterEach, describe, expect, it } from 'vitest'
import {
  chosenImageSets,
  mailDocument,
  readerDocuments,
  readerTemplate,
  remoteViews,
  type MeasuredColors,
  type RemoteImages
} from '../src/renderer/mail-document'
import { prepareEverything } from '../src/renderer/verdicts'
import { DARK, contrast, luminance, over, parseColor, type Rgba } from '../src/shared/mail-colors'
import { FLAGS, IMAGE, readerColors, type MeasuredElement } from '../src/shared/reader-colors'
// The preparation itself, as the probe window runs it (src/renderer/probe.ts); the window's own
// gate on main's verdicts is checked in verdicts.test.ts.
prepareEverything()

const body = (document: string) => document.slice(document.indexOf('<body'))
afterEach(() => document.body.replaceChildren())

// ---- The colour rules, on what the measuring window computes ----

const rgb = (value: string) => parseColor(value)!
const NONE: Rgba = { r: 0, g: 0, b: 0, a: 0 }
// A measured element: its parent's index, computed colour and background, and flags.
const element = (
  id: number,
  parent: number,
  color: string,
  background: string | null = null,
  flags: number = FLAGS.shown | FLAGS.text,
  extra: Partial<MeasuredElement> = {}
): MeasuredElement => ({
  id,
  parent,
  color: rgb(color),
  background: background ? rgb(background) : NONE,
  image: 0,
  borders: [null, null, null, null],
  flags,
  width: 0,
  ...extra
})
const declaredNothing = { scheme: false, media: false, mediaBackground: false }
const INK = '#eceef4'
const ACCENT = '#a39bff'
// Each element's colour and background once the overrides apply (inheriting through parents).
function drawn(elements: MeasuredElement[], colors: ReturnType<typeof readerColors>) {
  const byId = new Map(colors.overrides.map((override) => [override.id, override]))
  const text: Rgba[] = [],
    ground: Rgba[] = []
  elements.forEach((value, index) => {
    const override = byId.get(value.id)
    const below = value.parent < 0 ? DARK.surface : ground[value.parent]!
    const background = override?.background ?? value.background
    ground[index] = background.a > 0 ? over(background, below) : below
    text[index] = override?.color ?? value.color
  })
  return elements.map((_value, index) => ({ text: text[index]!, ground: ground[index]!, contrast: contrast(over(text[index]!, ground[index]!), ground[index]!) }))
}

// CSS as the engine serialises it, compared without its spaces, quotes and closing semicolons.
const css = (text: string) => text.replace(/&quot;/g, '"').replace(/;\s*(?=[}"]|$)/g, '').replace(/["'\s]/g, '')

describe('the dark reader’s colours', () => {
  it('keeps plain replies in the app’s colours: nothing to change but links drawn in the sender’s colour', () => {
    const elements = [
      element(0, -1, INK, null, FLAGS.shown),
      element(1, 0, INK),
      element(2, 1, '#0563c1', null, FLAGS.shown | FLAGS.text | FLAGS.link | FLAGS.inline),
      element(3, 1, '#222222', null, FLAGS.shown | FLAGS.text | FLAGS.inline)
    ]
    const colors = readerColors(elements, declaredNothing)
    expect(colors.mode).toBe('plain')
    // The link takes the accent; near-black text the app's ink.
    expect(colors.overrides).toEqual([
      { id: 2, color: rgb(ACCENT) },
      { id: 3, color: rgb(INK) }
    ])
  })

  it('adapts a design: white to the surface, dark text light, brand colours kept, every text readable', () => {
    const elements = [
      element(0, -1, INK, null, FLAGS.shown),
      element(1, 0, '#333333', '#ffffff', FLAGS.shown),
      element(2, 1, '#333333'),
      element(3, 1, '#ffffff', '#003366'),
      element(4, 1, '#333333', '#ffd700'),
      element(5, 1, '#ffffff', '#262626', FLAGS.shown | FLAGS.text | FLAGS.link | FLAGS.button | FLAGS.inline)
    ]
    const colors = readerColors(elements, declaredNothing)
    expect(colors.mode).toBe('designed')
    const result = drawn(elements, colors)
    expect(result[1]!.ground).toEqual(DARK.surface)
    expect(result[3]!.ground).toEqual(rgb('#003366'))
    expect(result[4]!.ground).toEqual(rgb('#ffd700'))
    for (const value of result.slice(2)) expect(value.contrast).toBeGreaterThanOrEqual(4.5)
    // A dark button on the page that went dark is lifted off it.
    expect(contrast(result[5]!.ground, DARK.surface)).toBeGreaterThan(1.5)
  })

  it('sets a colour on every element whose inherited colour changes, so a declared one can’t stay', () => {
    const elements = [element(0, -1, INK, null, FLAGS.shown), element(1, 0, '#333333', '#ffffff', FLAGS.shown), element(2, 1, '#333333')]
    const colors = readerColors(elements, declaredNothing)
    expect(colors.overrides.find((override) => override.id === 2)?.color).toBeDefined()
  })

  it('leaves the colours a sender drew on purpose where they were readable and still are', () => {
    // White on mid-tone gold is the sender's own choice: it stays.
    const elements = [element(0, -1, INK, null, FLAGS.shown), element(1, 0, '#ffffff', '#ffd700', FLAGS.shown | FLAGS.text)]
    const colors = readerColors(elements, { scheme: false, media: false, mediaBackground: false })
    expect(drawn(elements, colors)[1]!.text).toEqual(rgb('#ffffff'))
  })

  it('shows mail made for dark mode natively: its white page goes, light panels keep their dark text', () => {
    const elements = [
      element(0, -1, INK, null, FLAGS.shown),
      element(1, 0, '#222222', '#ffffff'),
      element(2, 1, '#111111', '#dddddd'),
      element(3, 1, '#eeeeee', '#111111')
    ]
    const colors = readerColors(elements, { scheme: true, media: true, mediaBackground: true })
    expect(colors.mode).toBe('native')
    const result = drawn(elements, colors)
    expect(result[1]!.ground).toEqual(DARK.surface)
    expect(result[1]!.contrast).toBeGreaterThanOrEqual(4.5)
    expect(result[2]!.ground).toEqual(rgb('#dddddd'))
    expect(result[2]!.text).toEqual(rgb('#111111'))
    expect(result[3]!.text).toEqual(rgb('#eeeeee'))
  })

  it('decides a quoted newsletter under a plain reply on its own', () => {
    const elements = [
      element(0, -1, INK, null, FLAGS.shown),
      element(1, 0, '#222222'),
      element(2, 0, INK, null, FLAGS.shown | FLAGS.quote),
      element(3, 2, '#663300', '#ffeecc'),
      element(4, 3, '#cc0000', null, FLAGS.shown | FLAGS.text | FLAGS.link | FLAGS.inline)
    ]
    const colors = readerColors(elements, declaredNothing)
    expect(colors.mode).toBe('plain')
    const result = drawn(elements, colors)
    // The quote is adapted: its light panel inverted under readable text, its link kept red-hued.
    expect(contrast(result[3]!.ground, DARK.surface)).toBeLessThan(1.5)
    expect(result[3]!.contrast).toBeGreaterThanOrEqual(4.5)
    expect(result[4]!.text.r).toBeGreaterThan(result[4]!.text.b)
  })

  it('keeps the words over a loaded picture as drawn, adapts every background and gradient, and marks images on ground it darkened', () => {
    const elements = [
      element(0, -1, INK, null, FLAGS.shown),
      element(1, 0, '#111111', '#ffffff', FLAGS.shown | FLAGS.text | FLAGS.overPicture, { image: IMAGE.picture }),
      element(2, 0, INK, '#ffffff', FLAGS.shown),
      element(3, 2, INK, null, FLAGS.shown | FLAGS.image, { width: 120 })
    ]
    const colors = readerColors(elements, declaredNothing)
    const one = colors.overrides.find((override) => override.id === 1)!
    expect(one.color).toBeUndefined()
    expect(luminance(one.background!)).toBeLessThan(0.1)
    expect(colors.darkened).toEqual([3])
  })

  it('adapts gradients whatever pictures share the background; only words over a loaded picture keep their colours (round 5 review, 4; round 6, 3)', () => {
    const white = 'linear-gradient(rgb(255, 255, 255), rgb(255, 255, 255))'
    const elements: MeasuredElement[] = [
      element(0, -1, INK, null, FLAGS.shown),
      // A picture covered by the gradient, or too small to lie under the words: all adapted.
      { ...element(1, 0, '#111111', null, FLAGS.shown | FLAGS.text), image: IMAGE.gradient, gradient: `${white}, none` },
      { ...element(2, 0, '#111111', null, FLAGS.shown | FLAGS.text), image: IMAGE.picture | IMAGE.gradient, gradient: `none, ${white}` },
      // Words lying over the loaded picture keep theirs; its gradient is adapted all the same.
      { ...element(3, 0, '#111111', null, FLAGS.shown | FLAGS.text | FLAGS.overPicture), image: IMAGE.picture | IMAGE.gradient, gradient: `none, ${white}` }
    ]
    const colors = readerColors(elements, declaredNothing)
    const of = (id: number) => colors.overrides.find((override) => override.id === id)!
    for (const id of [1, 2]) {
      expect(of(id).gradient).toMatch(/^(none, )?linear-gradient\(#[0-9a-f]{6}, #[0-9a-f]{6}\)(, none)?$/)
      expect(contrast(of(id).color!, DARK.surface)).toBeGreaterThanOrEqual(4.5)
    }
    expect(luminance(parseColor(of(1).gradient!.slice(16, 23))!)).toBeLessThan(0.1)
    expect(of(3).gradient).toBe(of(2).gradient)
    expect(of(3).color).toBeUndefined()
  })

  it('adapts words partly over a picture to a colour readable on the page and on the picture (round 10, 3)', () => {
    const elements: MeasuredElement[] = [
      element(0, -1, INK, null, FLAGS.shown),
      { ...element(1, 0, '#111111', null, FLAGS.shown | FLAGS.text | FLAGS.partPicture), image: IMAGE.picture }
    ]
    const colors = readerColors(elements, declaredNothing)
    const words = colors.overrides.find((override) => override.id === 1)!.color!
    expect(contrast(words, DARK.surface)).toBeGreaterThanOrEqual(3)
    expect(contrast(words, rgb('#ffffff'))).toBeGreaterThanOrEqual(3)
  })

  it('adapts a background drawn through its text (background-clip: text) as the text it is', () => {
    const elements: MeasuredElement[] = [
      element(0, -1, INK, null, FLAGS.shown),
      element(1, 0, '#333333', '#ffffff', FLAGS.shown),
      { ...element(2, 1, '#00000000', null, FLAGS.shown | FLAGS.text | FLAGS.textClip), fill: rgb('#00000000'), image: IMAGE.gradient, gradient: 'linear-gradient(rgb(0, 0, 0), rgb(51, 51, 51))' }
    ]
    const colors = readerColors(elements, declaredNothing)
    const title = colors.overrides.find((override) => override.id === 2)!
    for (const stop of title.gradient!.match(/#[0-9a-f]{6}/g)!) expect(contrast(parseColor(stop)!, DARK.surface)).toBeGreaterThanOrEqual(4.5)
    // The ground under it stays the panel's, darkened.
    expect(luminance(colors.overrides.find((override) => override.id === 1)!.background!)).toBeLessThan(0.1)
  })

  it('adapts text fill, strokes, light gradients and ::before panels (round 4, 4 to 6)', () => {
    const elements: MeasuredElement[] = [
      element(0, -1, INK, null, FLAGS.shown),
      element(1, 0, '#333333', '#ffffff', FLAGS.shown),
      { ...element(2, 1, '#ffffff'), fill: rgb('#111111') },
      { ...element(3, 1, '#222222'), image: 2, gradient: 'linear-gradient(rgb(255, 255, 255), rgb(240, 240, 240))' },
      { ...element(4, 1, '#222222'), image: 2, gradient: 'linear-gradient(lab(95 0 0), lab(90 0 0))' },
      { ...element(5, 1, '#222222', '#ffffff'), pseudo: 1 },
      { ...element(6, 1, '#111111'), stroke: rgb('#000000') }
    ]
    const colors = readerColors(elements, declaredNothing)
    expect(colors.mode).toBe('designed')
    const of = (id: number, pseudo = 0) => colors.overrides.find((override) => override.id === id && (override.pseudo ?? 0) === pseudo)
    // Filled text is adapted by its fill, and both are set.
    expect(contrast(of(2)!.color!, DARK.surface)).toBeGreaterThanOrEqual(4.5)
    // A light gradient goes dark with its text light; one it can't read keeps its text as drawn.
    expect(of(3)!.gradient).toMatch(/^linear-gradient\(#[0-9a-f]{6}, #[0-9a-f]{6}\)$/)
    expect(of(3)!.gradient).not.toContain('rgb(255, 255, 255)')
    expect(contrast(of(3)!.color!, DARK.surface)).toBeGreaterThanOrEqual(4.5)
    expect(of(4)?.color ?? rgb('#222222')).toEqual(rgb('#222222'))
    // A white ::before panel goes to the surface, with its text light.
    expect(of(5, 1)!.background).toEqual(DARK.surface)
    expect(contrast(of(5, 1)!.color!, DARK.surface)).toBeGreaterThanOrEqual(4.5)
    // A stroke is adapted as text is.
    expect(luminance(of(6)!.stroke!)).toBeGreaterThan(0.5)
  })

  it('takes a design from three deliberate text colours alone', () => {
    const elements = [
      element(0, -1, INK, null, FLAGS.shown),
      element(1, 0, '#c00000'),
      element(2, 0, '#1f497d'),
      element(3, 0, '#00a050')
    ]
    expect(readerColors(elements, declaredNothing).mode).toBe('designed')
    expect(readerColors(elements.slice(0, 3), declaredNothing).mode).toBe('plain')
  })

  it('adapts large measurements in linear time', () => {
    const elements = Array.from({ length: 20000 }, (_, at) => element(at, at === 0 ? -1 : Math.floor((at - 1) / 2), '#333333', at % 3 ? '#ffffff' : null))
    const started = performance.now()
    readerColors(elements, declaredNothing)
    expect(performance.now() - started).toBeLessThan(1500)
  })
})

// ---- The documents ----

const NEWSLETTER =
  '<body bgcolor="#f4f4f4"><center><table width="600" align="center" bgcolor="#ffffff" style="border:1px solid #e5e5e5"><tr><td title="header" style="background:#003366;color:#ffffff;padding:20px"><h1>Brand</h1></td></tr><tr><td title="copy" style="color:#333333">Body text <a title="link" href="https://x.test" style="color:#1a73e8">link</a></td></tr></table></center></body>'

describe('the documents the reader makes', () => {
  it('marks each element and numbers each remote image, in the frame’s copy and the measured one alike', () => {
    const html =
      '<style>.hero{background:url("https://cdn.test/bg.png")}</style><p class="hero" id="hero" style="display:none">x</p><img src="https://cdn.test/a.png" width="300" height="100"><blockquote>q</blockquote><p style="background:url(https://image.volplane.invalid/0)">spoof</p>'
    const { measured, shown, images } = readerDocuments(html, '', false)
    expect(images).toEqual(['https://cdn.test/bg.png', 'https://cdn.test/a.png', 'https://image.volplane.invalid/0'])
    expect(measured).toContain('data-vp="1"')
    expect(measured).toContain('<blockquote data-vp="3" data-vp-quote="">')
    expect(measured).toContain('data-vp-image="1"')
    expect(css(measured)).toContain(css('.hero{background:url(https://image.volplane.invalid/0)}'))
    // A mail's own URL that looks like a token is numbered as its own image.
    expect(css(measured)).toContain(css('background:url(https://image.volplane.invalid/2)'))
    // What sanitizing removes (an id) is gone before measuring, so no rule selects by it (round 3, 3).
    expect(measured).not.toContain('id="hero"')
    // The frame's body is the measured one, mark for mark (round 4, 1); nothing remote is named.
    const bodyOf = (document: string) => document.slice(document.indexOf('<body'))
    expect(bodyOf(shown)).toBe(bodyOf(measured))
    expect(shown).not.toMatch(/cdn\.test/)
  })

  it('gives every selector over attributes and structure the same elements in both copies', () => {
    const html =
      '<style>.a{color:#123456}</style><div class="a" title="t"><p>one</p><p></p><blockquote><img src="https://cdn.test/a.png" width="40" height="40"></blockquote></div><img src="cid:part" width="20" height="20"><img src="https://cdn.test/b.png">'
    const inline = { 'cid:part': { src: 'data:image/png;base64,iVBORw0KGgo=', width: 20, height: 20 } }
    const remote: RemoteImages = { 'https://cdn.test/a.png': { status: 'loaded', src: 'data:image/png;base64,iVBORw0KGgo=', svg: false, width: 40, height: 40 } }
    for (const dark of [false, true]) {
      const colors: MeasuredColors = { mode: 'designed', groups: [{ ids: [2], color: '#eeeeee' }], darkened: [] }
      const { shown, measured } = readerDocuments(html, '', dark, inline, 1, remote, colors)
      const parse = (document: string) => new DOMParser().parseFromString(document, 'text/html')
      const [frame, copy] = [parse(shown), parse(measured)]
      for (const selector of [
        'img:not([data-vp-image])',
        '[data-vp]',
        '[data-vp-quote] img',
        'img[src^="data:image/svg"]',
        'img[src*="base64"]',
        '[style]',
        '[style*="important"]',
        'p:empty',
        'div > p:nth-child(2)',
        'div:has(img)',
        '[class][title]',
        'img[width]'
      ]) {
        const ids = (document: Document) => [...document.querySelectorAll(selector)].map((element) => element.getAttribute('data-vp'))
        expect(ids(frame), selector).toEqual(ids(copy))
      }
    }
  })

  it('applies its colours from the head, whatever a style leaves open (round 4, 7)', () => {
    // A style ending in an open comment or string is read as CSS reads it, and the overrides still apply.
    const colors: MeasuredColors = { mode: 'designed', groups: [{ ids: [1, 2], color: '#e2e4ea', background: '#20242b' }], darkened: [] }
    const shown = mailDocument('<div style="background:#fff;color:#111;/*">a</div><div style="background:#fff;color:#111;--x:\'open">b</div>', '', true, {}, 1, {}, colors)
    const page = new DOMParser().parseFromString(shown, 'text/html')
    // (The styles stay as written.)
    for (const element of page.querySelectorAll('div')) expect(element.getAttribute('style')).toMatch(/^background:#fff;color:#111;/)
    // (Applied in Chromium by the desktop suite: jsdom knows no cascade layers.)
    expect(shown).toContain('[data-vp="1"]:not(#vp-x):not(#vp-x):not(#vp-x){color:#e2e4ea!important;-webkit-text-fill-color:#e2e4ea!important;background-color:#20242b!important}')
  })

  it('shows plain mail’s colours statically until measuring returns, with no white page', () => {
    const fallback = mailDocument(NEWSLETTER, '', true)
    expect(fallback).not.toMatch(/bgcolor="#ffffff"|bgcolor="#f4f4f4"|background-color:#f4f4f4/)
    expect(css(fallback)).toMatch(/background(?:-color)?:#003366/)
    expect(readerDocuments(NEWSLETTER, '', true).mode).toBe('plain')
    // Colours are measured from the document as written, which the frame shows only with them.
    expect(readerDocuments(NEWSLETTER, '', true).measured).toContain('bgcolor="#ffffff"')
    expect(readerDocuments(NEWSLETTER, '', true).shown).not.toContain('bgcolor="#ffffff"')
    // Colours it can't read without the cascade go too: no white slab from a var() (round 4, 8).
    const variables = mailDocument(
      '<style>.card{background:var(--paper,#ffffff);color:var(--ink,#111)}</style><div class="card" style="background-color:color-mix(in srgb,#fff 90%,#000);color:light-dark(#111,#eee)">x</div><p style="background:currentcolor">y</p>',
      '',
      true
    )
    expect(variables).not.toMatch(/var\(--paper|color-mix|light-dark|currentcolor/i)
    expect(css(variables)).not.toMatch(/#fff|rgb\(255,255,255\)/)
  })

  it('applies measured colours as !important rules on each mark: elements, their text fill, ::before and ::after, the body and the root', () => {
    const marked = new DOMParser().parseFromString(readerDocuments(NEWSLETTER, '', true).measured, 'text/html')
    const id = (title: string) => Number(marked.querySelector(`[title=${title}]`)!.getAttribute('data-vp'))
    const colors: MeasuredColors = {
      mode: 'designed',
      groups: [
        { ids: [0], background: '#20242b' },
        { ids: [id('copy')], color: '#e2e4ea' },
        { ids: [id('header')], color: '#ffffff', borders: ['#5b6170', null, '#5b6170', null], gradient: 'linear-gradient(#20242b, #2a2e36)' },
        { ids: [id('copy')], pseudo: 1, background: '#20242b', color: '#eceef4' }
      ],
      darkened: []
    }
    const { shown, mode } = readerDocuments(NEWSLETTER, '', true, {}, 1, {}, colors)
    expect(mode).toBe('designed')
    const page = new DOMParser().parseFromString(shown, 'text/html')
    const rule = (id: number) => `[data-vp="${id}"]:not(#vp-x):not(#vp-x):not(#vp-x){`
    expect(shown).toContain(`${rule(0)}background-color:#20242b!important}`)
    // The body stays as written, mark for mark: the overrides are rules of the head.
    expect(page.querySelector('[title=copy]')!.getAttribute('style')).toBe('color:#333333')
    expect(page.body.innerHTML).not.toContain('!important')
    expect(shown).toContain(`${rule(id('copy'))}color:#e2e4ea!important;-webkit-text-fill-color:#e2e4ea!important}`)
    expect(shown).toContain(
      `${rule(id('header'))}color:#ffffff!important;-webkit-text-fill-color:#ffffff!important;background-image:linear-gradient(#20242b, #2a2e36)!important;border-top-color:#5b6170!important;border-bottom-color:#5b6170!important}`
    )
    expect(shown).toContain(`[data-vp="${id('copy')}"]:not(#vp-x):not(#vp-x):not(#vp-x)::before{color:#eceef4!important;-webkit-text-fill-color:#eceef4!important;background-color:#20242b!important}`)
    // A sheet that paints the root is measured and overridden there too.
    expect(readerDocuments(NEWSLETTER, '', true).measured).toContain('<html lang="en" data-vp="100000">')
    const rooted = readerDocuments('<style>html{background:#fff}</style><p>x</p>', '', true, {}, 1, {}, { mode: 'plain', groups: [{ ids: [100000], background: '#00000000' }], darkened: [] }).shown
    expect(rooted).toContain(`${rule(100000)}background-color:#00000000!important}`)
    // The light theme never takes the dark reader's colours.
    expect(mailDocument(NEWSLETTER, '', false, {}, 1, {}, colors)).not.toMatch(/#e2e4ea|#20242b/)
  })

  it('declares to measuring what the markup says about dark mode', () => {
    expect(readerTemplate('<meta name="color-scheme" content="light dark"><p>x</p>', '', true).declared).toEqual({ scheme: true, media: false, mediaBackground: false })
    expect(readerTemplate('<style>@media (prefers-color-scheme: dark){.a{background:#000}}</style><p>x</p>', '', true).declared).toEqual({ scheme: false, media: true, mediaBackground: true })
    // Its dark rules apply in the dark theme, its light-only ones in neither then.
    const source = readerDocuments('<style>@media (prefers-color-scheme: dark){.a{color:#eee}} @media (prefers-color-scheme: light){.b{color:#111}}</style><p class="a">x</p>', '', true).measured
    expect(css(source)).toContain(css('@media (min-width:0){.a{color:#eee}}'))
    expect(css(source)).toContain(css('@media (max-width:0px){.b{color:#111}}'))
  })

  it('keeps every hardening in the dark theme', () => {
    const page = mailDocument(
      '<script>x()</script><form action="https://evil.test"><input></form><p style="background:url(https://evil.test/p.gif);position:fixed;color-scheme:light">x</p><a href="javascript:alert(1)">bad</a>',
      '',
      true
    )
    expect(page).not.toMatch(/<script|<form|evil\.test|javascript:|position\s*:\s*fixed|color-scheme:light/)
    expect(page).toContain("default-src 'none'")
    expect(page).toContain(':root{color-scheme:dark!important}')
  })
})

describe('remote images in the document', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo='
  const html =
    '<style>.hero{background:url("https://cdn.test/bg.png")} .icon{background:url(https://cdn.test/icon.svg)}</style><p class="hero">x</p><img src="https://cdn.test/a.png" alt="A" width="300" height="100"><img src="https://cdn.test/b.png" alt="B"><img src="https://cdn.test/t.gif" alt="T" width="1" height="1"><img src="https://cdn.test/s.gif" width="20" height="10"><img src="https://cdn.test/v.svg" alt="V"><table><tr><td style="background-image:url(https://cdn.test/cell.png)">c</td></tr></table>'
  const unmarked = (document: string) => document.replace(/ data-vp(?:-quote|-image)?="[^"]*"/g, '')
  const standIn = (width: number, height: number) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"/>`)}`

  it('keeps the space they declare while they load, then paints what loaded from the frame’s head', () => {
    const pending = unmarked(body(mailDocument(html, '', true)))
    // Each image's shape, blank, while nothing is known: 24px where it declares no size.
    expect(pending).toContain(`<img src="${standIn(300, 100)}" alt="A" width="300" height="100">`)
    expect(pending.match(/<img /g)).toHaveLength(5)
    expect(pending).not.toMatch(/cdn\.test/)
    const remote: RemoteImages = {
      'https://cdn.test/bg.png': { status: 'loaded', src: png, svg: false, width: 640, height: 200 },
      'https://cdn.test/icon.svg': { status: 'loaded', src: 'data:image/svg+xml;base64,PHN2Zy8+', svg: true },
      'https://cdn.test/a.png': { status: 'loaded', src: png, svg: false, width: 600, height: 200 },
      'https://cdn.test/b.png': { status: 'failed', retry: true },
      'https://cdn.test/t.gif': { status: 'blocked' },
      'https://cdn.test/s.gif': { status: 'blocked' },
      'https://cdn.test/v.svg': { status: 'loaded', src: 'data:image/svg+xml;base64,PHN2Zy8+', svg: true },
      'https://cdn.test/cell.png': { status: 'loaded', src: png, svg: false }
    }
    // The style images as the measuring window found them painted.
    const paints = [
      { id: 1, layers: [0] },
      { id: 9, layers: ['linear-gradient(rgb(255, 255, 255), rgb(0, 0, 0))', 7] }
    ]
    const { shown, measured } = readerDocuments(html, '', true, {}, 1, remote, null, paints)
    const page = unmarked(body(shown))
    // A loaded <img> keeps its size's stand-in, and the head gives it its picture.
    expect(page).toContain(`<img src="${standIn(600, 200)}" alt="A" width="300" height="100">`)
    expect(shown).toMatch(/\[data-vp="\d+"\]:not\(#vp-x\):not\(#vp-x\):not\(#vp-x\)\{content:url\(data:image\/png;base64,iVBORw0KGgo=\)!important;\}/)
    expect(page).toContain('B')
    expect(page).not.toContain('alt="B"')
    expect(page).not.toContain('alt="T"')
    expect(page).toContain('<img src="data:image/gif;base64,R0lGODlh')
    expect(page).toContain('<img src="data:image/svg+xml;base64,PHN2Zy8+" alt="V">')
    expect(shown).toContain(`[data-vp="1"]:not(#vp-x):not(#vp-x):not(#vp-x){background-image:url(${png})!important}`)
    expect(shown).toContain(`[data-vp="9"]:not(#vp-x):not(#vp-x):not(#vp-x){background-image:linear-gradient(rgb(255, 255, 255), rgb(0, 0, 0)), url(${png})!important}`)
    // An SVG is shown only as an image, never as a style's background.
    expect(shown).not.toContain('PHN2Zy8+)')
    expect(shown).not.toMatch(/cdn\.test/)
    // The measurer gets a stand-in of each image's size and each style image by its number.
    expect(measured).not.toContain(png)
    expect(measured).toContain(encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="200"/>'))
    expect(css(measured)).toMatch(/background:url\(https:\/\/image\.volplane\.invalid\/\d+\)/)
  })

  it('writes each image-set() as the candidate Chromium draws at the screen’s density, of a type the reader shows (round 6, 5)', () => {
    const set = 'image-set(url(a.png) 1x, url("b.png") 2x, url(c.png) 3x type("image/avif"))'
    expect(chosenImageSets(`background:${set}`, 1)).toBe('background:url(a.png)')
    // A candidate of another density keeps it, in a set of itself (round 7, 3).
    expect(chosenImageSets(`background:${set}`, 2)).toBe('background:image-set(url("b.png") 2x)')
    // The densest left when none reaches the screen's density; an unsupported type is never chosen.
    expect(chosenImageSets(`background:${set}`, 3)).toBe('background:image-set(url("b.png") 2x)')
    expect(chosenImageSets('background:-webkit-image-set(url(a.png) 192dpi, url(b.png) 1x)', 1.5)).toBe('background:image-set(url(a.png) 2x)')
    expect(chosenImageSets('background:image-set(linear-gradient(red, blue) 1x, "s.png" 2x)', 2)).toBe('background:linear-gradient(red, blue)')
    expect(chosenImageSets('background:image-set("s.png" 1x, url(x.png) type("image/avif"))', 1)).toBe('background:none')
    expect(chosenImageSets('background:my-image-set(url(a.png))', 1)).toBe('background:my-image-set(url(a.png))')
    // (Its documents, built where the engine reads image-set(), are checked by the desktop suite.)
  })

  it('shows an <img>’s srcset candidate at its density, in both copies', () => {
    const remote: RemoteImages = { 'https://cdn.test/two.png': { status: 'loaded', src: png, svg: false, width: 64, height: 64 } }
    const { measured, shown } = readerDocuments('<img srcset="https://cdn.test/one.png 1x, https://cdn.test/two.png 2x" alt="">', '', false, {}, 1, remote)
    expect(measured).toContain(standIn(32, 32))
    expect(shown).toContain(standIn(32, 32))
    expect(shown).toContain(`{content:image-set(url(${png}) 2x)!important;}`)
  })

  it('never loads an image a list marker, a ::before or ::after or a border image names (round 5 review, 1)', () => {
    const remote: RemoteImages = Object.fromEntries(
      ['marker', 'before', 'border'].map((name) => [`https://cdn.test/${name}.png`, { status: 'loaded' as const, src: png, svg: false, width: 100, height: 400 }])
    )
    const html =
      '<style>.p::before{content:url(https://cdn.test/before.png)}</style><ul><li style="list-style-image:url(https://cdn.test/marker.png)">x</li></ul>' +
      '<p class="p">y</p><div style="border:10px solid;border-image:url(https://cdn.test/border.png) 30">z</div>'
    const { measured, shown } = readerDocuments(html, '', false, {}, 1, remote)
    // Named by their numbers' tokens, which nothing loads, and painted by no rule of the head.
    for (const document of [measured, shown]) {
      expect(document).not.toContain(png)
      expect(document).not.toContain(standIn(100, 400))
      expect(css(document)).toContain(css('list-style-image:url(https://image.volplane.invalid/'))
    }
  })

  it('paints a fetched background among its gradients as the dark reader adapted them (round 5 review, 4)', () => {
    const remote: RemoteImages = { 'https://cdn.test/hero.png': { status: 'loaded', src: png, svg: false, width: 8, height: 8 } }
    const html = '<div style="background-image:linear-gradient(rgba(255,255,255,0.5),rgba(255,255,255,0.5)),url(https://cdn.test/hero.png);color:#111">x</div>'
    const paints = [{ id: 1, layers: ['linear-gradient(rgba(255, 255, 255, 0.5), rgba(255, 255, 255, 0.5))', 0] }]
    const colors: MeasuredColors = { mode: 'designed', groups: [{ ids: [1], gradient: 'linear-gradient(rgba(32, 36, 43, 0.5), rgba(32, 36, 43, 0.5)), none' }], darkened: [] }
    const { shown } = readerDocuments(html, '', true, {}, 1, remote, colors, paints)
    // Before the picture loads the adapted gradient shows; once loaded it is painted under it.
    expect(shown).toContain('[data-vp="1"]:not(#vp-x):not(#vp-x):not(#vp-x){background-image:linear-gradient(rgba(32, 36, 43, 0.5), rgba(32, 36, 43, 0.5)), none!important}')
    expect(shown).toContain(`[data-vp="1"]:not(#vp-x):not(#vp-x):not(#vp-x){background-image:linear-gradient(rgba(32, 36, 43, 0.5), rgba(32, 36, 43, 0.5)), url(${png})!important}`)
  })

  it('moves an inline !important colour or image to a rule on its mark, which the reader’s own rules follow (round 5, 2; round 11)', () => {
    // Read as CSS reads them (comments, escapes and odd spellings, checked where the engine is
    // Chromium's, by the desktop suite).
    const html =
      '<div style="padding:4px;background-image:url(https://cdn.test/hero.png)!important;color:#111 !important">x</div>' +
      '<p style="background:#fff url(https://cdn.test/p.png) no-repeat !important;margin:0">y</p>' +
      '<span style="color:red!important;background:url(\'https://cdn.test/a;b.png\')!important">z</span>'
    const remote: RemoteImages = { 'https://cdn.test/hero.png': { status: 'loaded', src: png, svg: false, width: 8, height: 8 } }
    const paints = [{ id: 1, layers: [0] }]
    const colors: MeasuredColors = { mode: 'designed', groups: [{ ids: [1], color: '#e2e4ea' }], darkened: [] }
    const { shown, measured } = readerDocuments(html, '', true, {}, 1, remote, colors, paints)
    const rule = (id: number) => `[data-vp="${id}"]:not(#vp-x):not(#vp-x):not(#vp-x){`
    const moved = (document: string, id: number) => css(document.slice(document.indexOf(rule(id)), document.indexOf('}', document.indexOf(rule(id))) + 1))
    for (const document of [shown, measured]) {
      const page = new DOMParser().parseFromString(document, 'text/html')
      // The managed declarations leave the style, nothing important of them left inline; the rest stays.
      expect(css(page.querySelector('div')!.getAttribute('style')!)).toBe(css('padding:4px'))
      // (No managed property is left !important inline.)
      const inlineManaged = /(?:^|;)\s*(?:background-image|background-color|color)\s*:[^;]*!\s*important/
      expect(page.querySelector('p')!.getAttribute('style')).not.toMatch(inlineManaged)
      expect(page.querySelector('p')!.getAttribute('style')).toMatch(/margin/)
      expect(page.querySelector('span')!.getAttribute('style') ?? '').not.toMatch(inlineManaged)
      expect(moved(document, 1)).toContain(css('background-image:url(https://image.volplane.invalid/0)!important'))
      expect(moved(document, 1)).toContain(css('color:rgb(17, 17, 17)!important'))
      expect(moved(document, 2)).toContain(css('background-image:url(https://image.volplane.invalid/1)!important'))
      expect(moved(document, 2)).toContain(css('background-color:rgb(255, 255, 255)!important'))
      expect(moved(document, 3)).toContain(css('color:red!important'))
      expect(moved(document, 3)).toContain(css('background-image:url(https://image.volplane.invalid/2)!important'))
    }
    // The reader's colour and image rules come after it, so they win.
    const at = shown.indexOf(`${rule(1)}background-image`)
    expect(at).toBeGreaterThan(0)
    expect(shown.indexOf(`${rule(1)}color:#e2e4ea!important`)).toBeGreaterThan(at)
    expect(shown.indexOf(`${rule(1)}background-image:url(${png})!important}`)).toBeGreaterThan(at)
  })

  it('gives a dark logo on a clear ground a light backdrop where measuring found the ground darkened', () => {
    const logo = 'https://cdn.test/logo.png'
    const html = `<table width="600" bgcolor="#ffffff"><tr><td><img title="page" src="${logo}"></td></tr><tr><td><img title="inline" src="cid:mark"></td></tr></table>`
    const loaded = (darkOnClear: boolean): RemoteImages => ({
      [logo]: { status: 'loaded', src: png, svg: false, width: 120, height: 40, ...(darkOnClear ? { darkOnClear } : {}) }
    })
    const inline = { 'cid:mark': { src: png, width: 120, height: 40, darkOnClear: true } }
    // table 1, tbody 2, tr 3, td 4, img 5, tr 6, td 7, img 8
    const colors: MeasuredColors = { mode: 'designed', groups: [], darkened: [5, 8] }
    const rule = (id: number) => `[data-vp="${id}"]:not(#vp-x):not(#vp-x):not(#vp-x){content:url(${png})!important;background-color:#e4e6ec`
    const read = (dark: boolean, darkOnClear = true, measured: MeasuredColors | null = colors) => readerDocuments(html, '', dark, inline, 1, loaded(darkOnClear), measured)
    expect(read(true).shown).toContain(rule(5))
    expect(read(true).shown).toContain(rule(8))
    // The measured copy holds the backdrop's padding too.
    expect(read(true).measured).toContain('[data-vp="5"]:not(#vp-x):not(#vp-x):not(#vp-x){background-color:#e4e6ec')
    expect(read(true, false).shown).not.toContain(rule(5))
    expect(read(true, true, null).shown).not.toContain('#e4e6ec')
    expect(read(false).shown).not.toContain('#e4e6ec')
  })

  it('decodes at most three of main’s images at a time', async () => {
    let now = 0,
      most = 0
    const decode = HTMLImageElement.prototype.decode
    HTMLImageElement.prototype.decode = async () => {
      most = Math.max(most, ++now)
      await new Promise((resolve) => setTimeout(resolve, 5))
      now--
    }
    try {
      await remoteViews(
        Array.from({ length: 12 }, (_, at) => ({ url: `https://cdn.test/${at}.png`, status: 'loaded' as const, mimeType: 'image/png' as const, content: 'iVBORw0KGgo=', width: 10, height: 10 }))
      )
    } finally {
      HTMLImageElement.prototype.decode = decode
    }
    expect(most).toBe(3)
  })

  it('reads main’s answer as the frame will draw it', async () => {
    const views = await remoteViews([
      { url: 'https://cdn.test/a.png', status: 'loaded', mimeType: 'image/png', content: 'iVBORw0KGgo=', width: 600, height: 200 },
      { url: 'https://cdn.test/p.gif', status: 'loaded', mimeType: 'image/gif', content: 'R0lGODlh', width: 1, height: 1 },
      { url: 'https://cdn.test/t.gif', status: 'blocked' },
      { url: 'https://cdn.test/x.png', status: 'failed', retry: true }
    ])
    expect(views['https://cdn.test/a.png']).toMatchObject({ status: 'loaded', width: 600, height: 200, svg: false })
    expect(views['https://cdn.test/p.gif']).toEqual({ status: 'blocked' })
    expect(views['https://cdn.test/t.gif']).toEqual({ status: 'blocked' })
    expect(views['https://cdn.test/x.png']).toEqual({ status: 'failed', retry: true })
  })
})

describe('bounds', () => {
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

  it('builds large and hostile mail’s documents in time proportional to its size', () => {
    // jsdom is far slower than the reader's engine, and the first runs are cold (about four times
    // slower than the rest here). Noise only ever adds time, so each size is timed three times,
    // interleaved so a busy stretch of the machine touches both, and the fastest run counts. Twice
    // the input then costs about twice the time (2.1 to 2.5 here); a reader that went quadratic
    // would cost four times.
    const time = (task: () => unknown) => {
      const started = performance.now()
      task()
      return performance.now() - started
    }
    const rows = (count: number) =>
      `<table width="600">${Array.from({ length: count }, (_, at) => `<tr><td style="background:#${((at * 2654435761) >>> 8).toString(16).padStart(6, '0').slice(0, 6)};color:#333;border:1px solid #ccc">Row ${at} <a href="https://x.test/${at}">link</a></td></tr>`).join('')}</table>`
    const bestOf3 = (count: number) => {
      let half = Infinity
      let whole = Infinity
      for (let round = 0; round < 3; round++) {
        half = Math.min(half, time(() => readerDocuments(rows(count), '', true)))
        whole = Math.min(whole, time(() => readerDocuments(rows(count * 2), '', true)))
      }
      return { half, whole }
    }
    // A ratio of two tiny times is noise: the input grows until the smaller one takes 20 ms.
    let count = 150
    let { half, whole } = bestOf3(count)
    while (half < 20 && count < 19200) {
      count *= 2
      ;({ half, whole } = bestOf3(count))
    }
    expect(half).toBeGreaterThanOrEqual(20)
    expect(whole / half).toBeLessThan(3.5)
    const rules = Array.from({ length: 5000 }, (_, at) => `.c${at}{color:#${(at * 97).toString(16).padStart(6, '0').slice(0, 6)};background:#fff}`).join('')
    const started = performance.now()
    readerDocuments(`<style>${rules}</style>${Array.from({ length: 500 }, (_, at) => `<p class="c${at}">x</p>`).join('')}`, '', true)
    readerDocuments(`<style>${'a{b:'.repeat(50000)}</style><p>x</p>`, '', true)
    expect(performance.now() - started).toBeLessThan(5000)
  }, 60000)

  it('never lets a remote load through, whatever style text a mail writes', () => {
    const next = random(23)
    const pieces = [
      'color:',
      'background:',
      'background-image:',
      'border:',
      ' #fff',
      ' #000',
      ' red',
      ' rgb(1,2,3)',
      ' url(',
      'https://t.test/x.png',
      'https://image.volplane.invalid/0',
      ')',
      '"',
      "'",
      ';',
      '{',
      '}',
      '@media (prefers-color-scheme: dark)',
      '@import ',
      '!important',
      ' linear-gradient(',
      'data:image/png;base64,AAAA',
      '\\',
      '/*',
      '*/',
      'color-scheme: dark',
      ' expression(',
      'position:fixed'
    ]
    for (let run = 0; run < 400; run++) {
      const style = Array.from({ length: Math.floor(next() * 30) }, () => pieces[Math.floor(next() * pieces.length)]).join('')
      for (const dark of [true, false]) {
        const documents = readerDocuments(
          `<style>${style}</style><table width="600" style="${style.replace(/"/g, '&quot;')}" bgcolor="#ffffff"><tr><td>x</td></tr></table>`,
          '',
          dark
        )
        expect(documents.shown).toContain("img-src data:; script-src 'none'")
        // What the engine reads of either document (its declarations, inline and in its sheets) names
        // numbered images by token only, and nothing else that could load or run. (The text is
        // checked where the engine is Chromium's, by the desktop suite: this one keeps rules with
        // selectors Chromium drops.)
        for (const document of [documents.shown, documents.measured]) {
          const page = new DOMParser().parseFromString(document, 'text/html')
          const values: string[] = []
          for (const element of page.querySelectorAll('[style]')) values.push((element as HTMLElement).style.cssText)
          const walk = (rules: CSSRuleList) => {
            for (const rule of Array.from(rules)) {
              const any = rule as CSSRule & { style?: CSSStyleDeclaration; cssRules?: CSSRuleList }
              if (any.style) values.push(any.style.cssText)
              if (any.cssRules) walk(any.cssRules)
            }
          }
          for (const sheet of page.querySelectorAll('style')) {
            const parsed = new CSSStyleSheet()
            parsed.replaceSync(sheet.textContent ?? '')
            walk(parsed.cssRules)
          }
          const unsafe = /url\(\s*(?!["']?(?:data:image\/|https:\/\/image\.volplane\.invalid\/\d+["']?\)))|expression\s*\(|position\s*:\s*fixed/i.exec(values.join('\n'))
          expect(unsafe ? values.join('\n').slice(Math.max(0, unsafe.index - 40), unsafe.index + 60) : null).toBeNull()
        }
      }
    }
  }, 60000)
})

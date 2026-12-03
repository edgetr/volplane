// Synthetic (supplemental): mail built to cost far more than its size, which no real sender
// writes and which can't be produced safely with real mail.
import { expect, it } from 'vitest'
import { imageType, previewBytes, safeDownloadName } from '../src/main/mail/attachments'
import { messageImages } from '../src/main/mail/remote-images'
import { svgWithinBudget } from '../src/main/mail/svg'

const svg = (inner: string, root = '') => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10"${root}>${inner}</svg>`)
const timed = <T>(run: () => T) => {
  const start = performance.now()
  const value = run()
  expect(performance.now() - start).toBeLessThan(1500)
  return value
}
// Each level draws the one below twice: 2^levels shapes from a few bytes a level.
const doubling = (levels: number, use = (id: string) => `<use href="#${id}"/>`) => {
  let inner = '<g id="a0"><rect width="1" height="1"/></g>'
  for (let level = 1; level <= levels; level++) inner += `<g id="a${level}">${use(`a${level - 1}`)}${use(`a${level - 1}`)}</g>`
  return inner
}

it('an SVG is an image only when what it draws is bounded', () => {
  const logo = svg('<defs><linearGradient id="g"><stop offset="0"/></linearGradient><circle id="dot" r="1"/></defs><rect fill="url(#g)" width="10" height="10"/><use href="#dot" x="2"/><use xlink:href="#dot" x="4"/>')
  expect(svgWithinBudget(logo)).toBe(true)
  expect(svgWithinBudget(logo, true)).toBe(true)
  expect(imageType(logo)).toBe('image/svg+xml')
  expect(previewBytes(logo, 'image/svg+xml').kind).toBe('image')

  const bomb = svg(doubling(26))
  expect(bomb.length).toBeLessThan(2000)
  expect(timed(() => svgWithinBudget(bomb))).toBe(false)
  expect(imageType(bomb, 'image/svg+xml')).toBeNull()
  expect(previewBytes(bomb, 'image/svg+xml').kind).toBe('unavailable')
  // The same through each way of naming a target.
  expect(svgWithinBudget(svg(doubling(26, (id) => `<use xlink:href="#${id}"/>`)))).toBe(false)
  expect(svgWithinBudget(svg(doubling(26, (id) => `<svg:use xmlns:svg="http://www.w3.org/2000/svg" href="&#35;${id}"/>`)))).toBe(false)
  expect(svgWithinBudget(svg(doubling(26, (id) => `<rect width="1" height="1" style="mask:u\\72l( '#${id}' )"/>`)))).toBe(false)
  expect(svgWithinBudget(svg(doubling(26, (id) => `<rect width="1" height="1" fill="url(#${id}"/>`)))).toBe(false)
  expect(svgWithinBudget(svg(doubling(12) + `<style>rect{fill:url(#a12)}</style>${'<rect/>'.repeat(40)}`))).toBe(false)
  // Ten levels are a thousand shapes: drawn.
  expect(svgWithinBudget(svg(doubling(10)))).toBe(true)
})

it('an SVG that hides what it draws from a reading of it is no image', () => {
  expect(svgWithinBudget(svg('<g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g>'))).toBe(false)
  expect(svgWithinBudget(Buffer.from('<!DOCTYPE svg [<!ENTITY u "<use href=\'#a\'/>">]><svg xmlns="http://www.w3.org/2000/svg">&u;</svg>'))).toBe(false)
  // UTF-16 with its byte order mark, which Chromium reads and a UTF-8 reading sees nothing in
  // (the attribute's three characters are the bytes of "<svg >", for the check of the type).
  const wide = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" class="\u733c\u6776\u3e20">${doubling(26)}</svg>`, 'utf16le')])
  expect(svgWithinBudget(wide)).toBe(false)
  expect(imageType(wide, 'image/svg+xml')).toBeNull()
  // An XHTML doctype gives Chromium HTML's entities: "&num;" is the "#" of a reference.
  expect(svgWithinBudget(Buffer.from(`<!DOCTYPE svg PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "x">${svg(doubling(26, (id) => `<use href="&num;${id}"/>`))}`))).toBe(false)
  expect(svgWithinBudget(svg(doubling(26, (id) => `<use href="&num;${id}"/>`)))).toBe(false)
  expect(svgWithinBudget(Buffer.from('<?xml-stylesheet href="data:text/css,x"?><svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe(false)
  // Each of these read as cheap to a first version of the check and cost Chromium the whole bomb:
  // a %-escaped fragment, a decoy id under a prefix, a line break written as a reference, and a
  // processing instruction or doctype that the two parsers end in different places.
  expect(svgWithinBudget(svg(doubling(26, (id) => `<use href="#%61${id.slice(1)}"/>`)))).toBe(false)
  expect(svgWithinBudget(svg(doubling(26).replace(/<g id="(a\d+)">/g, '<rect x:id="$1" xmlns:x="u"/><rect xml:id="$1"/><g id="$1">')))).toBe(false)
  expect(svgWithinBudget(svg(doubling(26, (id) => `<use href="#a&#10;${id.slice(1)}"/>`).replace(/id="a(\d+)"/g, 'id="a&#10;$1"')))).toBe(false)
  expect(svgWithinBudget(svg(`<?x > <!-- ?>${doubling(26)}<!-- -->`))).toBe(false)
  expect(svgWithinBudget(Buffer.from(`<!DOCTYPE svg SYSTEM "a><!--">${svg(`${doubling(26)}<!-- -->`)}`))).toBe(false)
  expect(svgWithinBudget(svg(`<style><g></g>rect{mask:url(#a14)}</style>${doubling(14)}${'<rect/>'.repeat(40)}`))).toBe(false)
  // What isn't paid for per shape is refused outright.
  for (const inner of [
    '<image href="data:image/svg+xml;base64,AAAA"/>',
    '<image href="data:image/png;base64,AAAA"/>',
    '<foreignObject/>',
    '<filter id="f"><feGaussianBlur stdDeviation="9"/></filter>',
    '<rect style="filter:blur(9px)"/>',
    '<pattern id="p"/>',
    '<marker id="m"><path d="M0 0L2 1L0 2z"/></marker>',
    '<set attributeName="href" to="#big"/>',
    '<path fill="none" stroke="#0f0" stroke-dasharray=".00005" d="M0 50h90"/>',
    '<path style="stroke-dash\\61rray:.00005" d="M0 50h90"/>',
    '<style>path{stroke-dasharray:.00005}</style>',
    // A nested document a mask draws unread, a path every element takes from one rule, blurs
    // that aren't called filters, and layers blended for every pixel.
    `<rect mask='image-set("data:image/svg+xml,%3Csvg/%3E" 1x)'/>`,
    `<rect mask='-webkit-image-set("data:image/svg+xml,%3Csvg/%3E" 1x)'/>`,
    '<rect mask="linear-gradient(#000, #fff)"/>',
    '<style>path{d:path("M0 0L1 1")}</style><path/>',
    '<text style="text-shadow:0 0 9px #000">x</text>',
    '<rect style="mix-blend-mode:multiply"/>',
    '<style>@import "data:text/css,x";</style>'
  ])
    expect(svgWithinBudget(svg(inner)), inner).toBe(false)
  expect(svgWithinBudget(svg('', ' style="background:url(d\\61 ta:image/svg+xml,x)"'))).toBe(false)
  // A mask or clip costs every element that can inherit it, through a custom property too.
  const masked = `<mask id="m">${doubling(8)}<use href="#a8"/></mask>`
  expect(svgWithinBudget(svg(`${masked}<g mask="url(#m)"><rect/></g>`))).toBe(true)
  expect(svgWithinBudget(svg(`${masked}<g style="--m:url( '#m' )">${'<rect style="mask:var(--m)"/>'.repeat(200)}</g>`))).toBe(false)
  expect(timed(() => svgWithinBudget(svg('<g>'.repeat(30_000))))).toBe(false)
  expect(timed(() => svgWithinBudget(svg('<rect/>'.repeat(19_000))))).toBe(true)
  // A chain of references as long as the file is followed without recursion.
  let chain = '<rect id="c0"/>'
  for (let at = 1; at < 15_000; at++) chain += `<use id="c${at}" href="#c${at - 1}"/>`
  expect(timed(() => svgWithinBudget(svg(chain)))).toBe(false)
  // A shape costs what it takes to write: a long path or text drawn thousands of times is no
  // cheaper than as many shapes.
  const long = `<path id="long" d="${'l1 1'.repeat(50_000)}"/>`
  expect(svgWithinBudget(svg(long))).toBe(true)
  expect(svgWithinBudget(svg(`<path id="z" d="M0 0${'L9 9L0 0'.repeat(7000)}"/>${'<use href="#z"/>'.repeat(53)}`), true)).toBe(false)
  expect(svgWithinBudget(svg(`<text id="m">${'aあمא'.repeat(1650)}</text>${'<use href="#m"/>'.repeat(150)}`), true)).toBe(false)
  expect(svgWithinBudget(svg('<g opacity=".5"><rect/></g>'.repeat(6600)))).toBe(false)
  expect(svgWithinBudget(svg(`<style>g{opacity:.5}</style>${'<g><rect/></g>'.repeat(3000)}`))).toBe(false)
  expect(svgWithinBudget(svg(`${long}${'<use href="#long"/>'.repeat(19_000)}`))).toBe(false)
  expect(svgWithinBudget(svg(`<text id="t">${'x'.repeat(30_000)}</text>${'<use href="#t"/>'.repeat(1500)}`), true)).toBe(false)
  // And the check itself reads in time linear in the file.
  expect(timed(() => svgWithinBudget(svg(`<rect style="fill:url(${' '.repeat(400_000)}x"/>`)))).toBe(false)
  expect(timed(() => svgWithinBudget(svg(`<rect style="fill:url(${' '.repeat(200_000)}x"/>`)))).toBe(true)
  expect(timed(() => svgWithinBudget(svg(`<!--${'<!DOCTYPE '.repeat(100_000)}-->`)))).toBe(false)
  expect(timed(() => svgWithinBudget(Buffer.from(`<?xml ${'a="1" '.repeat(1_500_000)}?>${svg('')}`)))).toBe(false)
  expect(previewBytes(Buffer.from(`<?xml ${'a="1" '.repeat(1_500_000)}?>${svg('')}`), 'image/svg+xml').kind).toBe('unavailable')
})

it('the SVG that design tools write is an image', () => {
  const exported = Buffer.from(
    '\ufeff<?xml version="1.0" encoding="utf-8"?>\n<!-- Generator: Adobe Illustrator 24.0.1, SVG Export Plug-In . SVG Version: 6.00 Build 0)  -->\n' +
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n' +
      '<svg version="1.1" id="Layer_1" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" x="0px" y="0px" viewBox="0 0 64 64" xml:space="preserve" aria-label="Metadata: logo">\n' +
      '<style type="text/css"><![CDATA[\n\t.st0{fill:#1D2129;}\n\t.st1{clip-path:url(#SVGID_2_);fill:url(#SVGID_3_);}\n]]></style><style/>\n' +
      '<defs><rect id="SVGID_1_" width="64" height="64"/><linearGradient id="SVGID_3_"><stop offset="0" style="stop-color:#fff"/></linearGradient></defs>\n' +
      '<clipPath id="SVGID_2_"><use xlink:href="#SVGID_1_" style="overflow:visible;"/></clipPath>\n' +
      '<g class="st1" opacity="0.9"><path class="st0" style="stroke-dasharray:none;mix-blend-mode:normal;fill-opacity:1" stroke-dasharray="none" d="M1,1h62v62H1V1z"/><text x="4" y="20">Volplane</text></g>\n</svg>\n'
  )
  expect(svgWithinBudget(exported)).toBe(true)
  expect(svgWithinBudget(exported, true)).toBe(true)
})

it('reads the sizes and styles of a hostile <img> in time linear in the mail', () => {
  const spaced = `<img src="https://example.com/a.png" width="1${' '.repeat(400_000)}x">`
  expect(timed(() => messageImages([spaced])).allowed.size).toBe(1)
  const comments = `<img src="https://example.com/a.png" style="${'/*a'.repeat(200_000)}">`
  expect(timed(() => messageImages([comments])).allowed.size).toBe(1)
  // What they decided before still holds: a declared pixel and a hidden image are never fetched.
  const html = [
    '<img src="https://example.com/pixel.png" width=" 1 ">',
    '<img src="https://example.com/styled.png" style="/* note */ width: 1px /* more */; height: 40px">',
    '<img src="https://example.com/hidden.png" style="display:/**/none">',
    '<img src="https://example.com/shown.png" width="600" style="/* unclosed display:none">'
  ].join('')
  expect([...messageImages([html]).allowed]).toEqual(['https://example.com/shown.png'])
})

it('a saved file keeps nothing unseen between its name and its extension', () => {
  expect(safeDownloadName(`invoice.pdf${' '.repeat(170)}.command`)).toBe('invoice.pdf .command')
  expect(safeDownloadName('invoice​.pdf‏.exe')).toBe('invoice.pdf.exe')
  expect(safeDownloadName('Yıllık rapor  2026.pdf')).toBe('Yıllık rapor 2026.pdf')
})

it('text a model wrote reaches a card with nothing unseen or pushed out of sight', async () => {
  const { shownBody } = await import('../src/shared/text')
  const tags = [...'secret'].map((char) => String.fromCodePoint(0xe0000 + char.codePointAt(0)!)).join('')
  expect(shownBody(`Sounds good!${'\n'.repeat(40)}the rest`)).toBe('Sounds good!\n\nthe rest')
  expect(shownBody(`Sounds good!\n  \n⠀\n​\nthe rest`)).toBe('Sounds good!\n\nthe rest')
  expect(shownBody(`Sounds good!${tags}‮​⁦`)).toBe('Sounds good!')
  expect(shownBody(`one${' '.repeat(4000)}two`)).toBe(`one${' '.repeat(16)}two`)
  expect(shownBody(`a${'‌‍'.repeat(50)}b`)).toBe('a‌b')
  // What people write stays: paragraphs, indented lines, emoji and joined scripts.
  const written = 'Merhaba Ayşe,\n\nToplantı 14:00’te.\n    - girintili satır\n\n👨‍👩‍👧 ❤️ می‌خواهم\n\nİyi çalışmalar'
  expect(shownBody(written)).toBe(written)
})

it('an attachment never lands in a task folder under a name an agent reads as instructions', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { basename, join } = await import('node:path')
  const { Workspaces } = await import('../src/main/agents/workspace')
  const root = await mkdtemp(join(tmpdir(), 'volplane-test-workspace-'))
  try {
    const workspaces = new Workspaces(root)
    const id = '00000000-0000-4000-8000-000000000000'
    const names = []
    for (const name of ['CLAUDE.md', 'claude.local.md', 'AGENTS.md', 'Agents.override.md', 'GEMINI.md', 'report.md'])
      names.push(basename(await workspaces.addFile(id, name, Buffer.from('x'))))
    expect(names).toEqual(['attachment-CLAUDE.md', 'attachment-claude.local.md', 'attachment-AGENTS.md', 'attachment-Agents.override.md', 'attachment-GEMINI.md', 'report.md'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

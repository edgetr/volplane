// Differential check of src/shared/html-cost.ts against Chromium: random documents, with the
// elements `parseable` renames renamed, are parsed the three ways the reader parses mail, and the
// counted parse must never make fewer elements than Chromium's document parse does (a
// <template>'s contents and a parse without the prefix may differ by a few, never by a ratio).
// Run it after changing a parse site, READ_IN_BODY or the renamed set:
//   node scripts/fuzz-html-cost.mjs [seed] [documents]
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright'

const out = mkdtempSync(join(tmpdir(), 'volplane-fuzz-'))
await build({ entryPoints: ['src/shared/html-cost.ts'], bundle: true, format: 'esm', platform: 'node', outfile: join(out, 'html-cost.mjs'), logLevel: 'warning' })
const { parsedElements, READ_IN_BODY } = await import(pathToFileURL(join(out, 'html-cost.mjs')).href)

const NAMES = (
  'div div p b i a font span table tr td th tbody caption li ul svg svg math mi foreignObject desc title template select option optgroup ' +
  'datalist frameset frame marquee object button form h1 nobr style script textarea xmp iframe noscript noembed plaintext body html head br ' +
  'img input hr col colgroup dd dt pre listing applet annotation-xml g path x-y center em u code details summary dialog menu ruby rt rp image ' +
  'source area wbr embed param track base link meta bgsound noframes label fieldset legend search main section big small strike strong tt s ' +
  'mo mn ms mtext mglyph malignmark selectedcontent clipPath linearGradient use'
).split(' ')
let seed = Number(process.argv[2] ?? 1)
const total = Number(process.argv[3] ?? 20000)
const rand = (n) => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >>> 9) % n
const pick = () => NAMES[rand(NAMES.length)]
const piece = () => {
  const r = rand(100)
  if (r < 48) return `<${pick()}${rand(4) ? '' : ` a=${rand(9)}`}${rand(12) ? '' : '/'}>`
  if (r < 78) return `</${pick()}>`
  if (r < 86) return 'x'
  return ['<!--', '<!--', '-->', '-->', '<!-->', '<![CDATA[', ']]>', `<${pick()} t="`, '">', '<!doctype html>', '<?x>', "'", ' ', ' '][r - 86]
}
const UNSHARED = /<(\/?)(svg|math|select|selectedcontent|template|frameset|datalist)(?=[\s/>])/gi
const documents = Array.from({ length: total }, () => {
  let html = ''
  for (let pieces = 5 + rand(60); pieces > 0; pieces--) html += piece()
  return html.replace(UNSHARED, '<$1vp-$2')
})

const browser = await chromium.launch({ headless: true })
const page = await (await browser.newContext({ offline: true })).newPage()
await page.setContent('<!doctype html><title>x</title>')
const theirs = await page.evaluate(
  ({ documents, prefix }) => {
    // Elements and comments: the counted parse counts both.
    const count = (root) => {
      let nodes = 0
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_COMMENT)
      while (walker.nextNode()) {
        nodes++
        if (walker.currentNode.localName === 'template') nodes += count(walker.currentNode.content)
      }
      return nodes
    }
    return documents.map((html) => {
      const template = document.createElement('template')
      template.innerHTML = prefix + html
      return [count(new DOMParser().parseFromString(prefix + html, 'text/html')), count(template.content) + 3, count(new DOMParser().parseFromString(html, 'text/html')) + 1]
    })
  },
  { documents, prefix: READ_IN_BODY }
)
await browser.close()
rmSync(out, { recursive: true, force: true })

const modes = ['document', 'template', 'unprefixed']
const result = { seed: Number(process.argv[2] ?? 1), documents: total }
let failed = false
modes.forEach((mode, at) => {
  let under = 0,
    worst = 0,
    sample = ''
  documents.forEach((html, index) => {
    const mine = parsedElements(READ_IN_BODY + html)
    if (mine === null || mine >= theirs[index][at]) return
    under++
    if (theirs[index][at] - mine > worst) [worst, sample] = [theirs[index][at] - mine, html]
  })
  result[mode] = { under, worst }
  if (under && (at === 0 || worst > 12)) {
    failed = true
    console.error(`${mode}: Chromium made ${worst} more than the count for ${JSON.stringify(sample)}`)
  }
})
console.log(JSON.stringify(result))
process.exit(failed ? 1 : 0)

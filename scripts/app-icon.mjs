// Writes Volplane's app icon, the envelope, as two Icon Composer documents: build/Volplane.icon, the app icon, and
// build/Volplane-small.icon, the same envelope drawn heavier for 48 px and under (the Windows icon's small sizes and
// the site's favicons). Ink on warm paper, in the layered glass of macOS 27: the envelope's body is a pane of paper
// glass, its flap is engraved in lines that deepen toward its point and printed on that glass, and the one dot
// Volplane shows, unread, is a violet glass bead set in a ring of paper. The paper carries a fine grain. Each layer has
// its own drawing for the dark appearance.
//   node scripts/app-icon.mjs && node scripts/windows-icon.mjs
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'

const r = (v) => Math.round(v * 10) / 10
const svg = (body) => `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">${body}</svg>\n`
const LIGHT = { paper: '#F1F0EC', ink: '#17181C', violet: '#6A5AE0', glass: '#FBFAF7' }
const DARK = { paper: '#141518', ink: '#ECEBE6', violet: '#8B7CF6', glass: '#1D1E23' }

function layers(small, { paper, ink, violet, glass }) {
  const k = small ? 0.84 : 1
  const T = (x, y) => [512 + (x - 512) * k, 512 + (y - 512) * k]
  const x = small ? 130 : 192, y = small ? 250 : 300, w = small ? 764 : 640, h = small ? 524 : 440
  const sw = (small ? 46 : 16) * k, rx = (small ? 50 : 34) * k
  const tip = [512, y + h * 0.58]
  const [x0, y0] = T(x, y), [x1, y1] = T(x + w, y + h), [tx, ty] = T(...tip)
  // The flap: solid where small; where large, hatched in lines that deepen toward its point.
  let flap = `<path d="M${r(x0 + 6 * k)} ${r(y0 + 6 * k)}L${r(tx)} ${r(ty)}L${r(x1 - 6 * k)} ${r(y0 + 6 * k)}" fill="none" stroke="${ink}" stroke-width="${r(sw)}" stroke-linejoin="round" stroke-linecap="round"/>`
  if (small) flap += `<path d="M${r(x0)} ${r(y0)}L${r(x1)} ${r(y0)}L${r(tx)} ${r(ty)}Z" fill="${ink}"/>`
  else {
    const top = y + 10, bottom = tip[1] - 12, gap = 21
    for (let d = top + gap / 2; d < bottom; d += gap) {
      const f = (d - top) / (bottom - top) // 0 at the top edge, 1 at the point
      const half = ((w - 28) / 2) * (1 - f) - 5.4
      if (half < 6) continue
      flap += `<path d="M${r(512 - half)} ${r(d)}H${r(512 + half)}" stroke="${ink}" stroke-width="9" stroke-linecap="round" opacity="${(0.3 + 0.7 * f).toFixed(2)}"/>`
    }
  }
  const body = `<rect x="${r(x0)}" y="${r(y0)}" width="${r(x1 - x0)}" height="${r(y1 - y0)}" rx="${r(rx)}" fill="${glass}" stroke="${ink}" stroke-width="${r(sw)}"/>`
  const [cx, cy] = T(x + w - (small ? 10 : 6), y + (small ? 10 : 6))
  const dot = (small ? 100 : 64) * k, ring = (small ? 140 : 92) * k
  return {
    '01-body.svg': svg(body),
    '02-flap.svg': svg(flap),
    '03-unread-ring.svg': svg(`<circle cx="${r(cx)}" cy="${r(cy)}" r="${r(ring)}" fill="${paper}"/>`),
    '04-unread.svg': svg(`<circle cx="${r(cx)}" cy="${r(cy)}" r="${r(dot)}" fill="${violet}"/>`),
  }
}

// The paper's grain: a 512 px tile of grey (light) or white (dark) specks of random strength, drawn at twice its size
// over the whole icon. Seeded, so every run writes the same bytes; the strengths come in steps of 8 to keep it small.
function grain(dark) {
  let seed = dark ? 7 : 5
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const size = 512, grey = dark ? 255 : 20, strength = dark ? 22 : 16
  const raw = Buffer.alloc(size * (size * 2 + 1))
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const normal = Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random())
      const at = y * (size * 2 + 1) + 1 + x * 2
      raw[at] = grey
      raw[at + 1] = Math.floor(Math.min(Math.abs(normal) * strength, 48) / 8) * 8
    }
  const chunk = (type, data) => {
    const length = Buffer.alloc(4), body = Buffer.concat([Buffer.from(type, 'ascii'), data]), crc = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    crc.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, crc])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header.set([8, 4, 0, 0, 0], 8) // 8-bit grey with alpha
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))])
}
function crc32(data) {
  let crc = ~0
  for (const byte of data) {
    crc ^= byte
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
  }
  return ~crc >>> 0
}

const srgb = (hex) => 'srgb:' + [1, 3, 5].map((i) => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(5)).join(',') + ',1.00000'
const layer = (name, glass, extra = {}) => ({
  name,
  'image-name-specializations': [{ value: `${name}.svg` }, { appearance: 'dark', value: `${name}-dark.svg` }],
  glass,
  ...extra,
})
const off = { enabled: false, value: 0 }
// Glass groups catch the light on their own, with the crisp inner rim of macOS 27 and a soft neutral shadow; the bead
// bends what is behind it a little. Printed groups take no light, rim or shadow.
const glassGroup = (name, layers, shadow, refraction = 0) => ({
  name,
  layers,
  lighting: 'individual',
  specular: 'inside',
  shadow: { kind: 'neutral', opacity: shadow },
  translucency: off,
  blur: off,
  refractivity: { enabled: refraction > 0, depth: refraction, strength: refraction },
})
const printedGroup = (name, layers, extra = {}) => ({
  name,
  layers,
  lighting: 'combined',
  specular: false,
  shadow: { kind: 'none', opacity: 0 },
  ...extra,
})

function doc(small) {
  const groups = [
    glassGroup('Unread', [layer('04-unread', true), layer('03-unread-ring', false)], 0.45, 0.35),
    printedGroup('Flap', [layer('02-flap', false)]),
    glassGroup('Envelope', [layer('01-body', true)], 0.3),
  ]
  // The grain is too fine to see at 48 px and under, so the small drawing goes without it.
  if (!small)
    groups.push(
      printedGroup(
        'Paper',
        [{ name: 'grain', 'image-name-specializations': [{ value: 'grain.png' }, { appearance: 'dark', value: 'grain-dark.png' }], glass: false, opacity: 0.5 }],
        { position: { scale: 2, 'translation-in-points': [0, 0] } },
      ),
    )
  return {
    features: ['refractivity'],
    'fill-specializations': [{ value: { solid: srgb(LIGHT.paper) } }, { appearance: 'dark', value: { solid: srgb(DARK.paper) } }],
    groups,
    'supported-platforms': { squares: 'shared' },
  }
}

for (const [name, small] of [['Volplane.icon', false], ['Volplane-small.icon', true]]) {
  const dir = join('build', name)
  rmSync(join(dir, 'Assets'), { recursive: true, force: true })
  mkdirSync(join(dir, 'Assets'), { recursive: true })
  for (const [file, body] of Object.entries(layers(small, LIGHT))) writeFileSync(join(dir, 'Assets', file), body)
  for (const [file, body] of Object.entries(layers(small, DARK))) writeFileSync(join(dir, 'Assets', file.replace('.svg', '-dark.svg')), body)
  if (!small) {
    writeFileSync(join(dir, 'Assets', 'grain.png'), grain(false))
    writeFileSync(join(dir, 'Assets', 'grain-dark.png'), grain(true))
  }
  writeFileSync(join(dir, 'icon.json'), JSON.stringify(doc(small), null, 2) + '\n')
}
console.log('wrote build/Volplane.icon and build/Volplane-small.icon')

// Colour adaptation for the dark reader (the message frame runs no script): applied to the colours
// the measuring window computes for each element (reader-colors.ts), and statically to each value
// the engine reads from a mail's styles for the document shown before (or without) that measurement.
// The arithmetic follows Chromium's auto dark mode (third_party/blink/renderer/platform/graphics/
// dark_mode_color_classifier.cc and dark_mode_color_filter.cc, BSD-licensed): brightness
// (299R + 587G + 114B) / 1000 classifies a colour, a background is inverted only above 205 and text
// only below 150, so mid-tone brand colours stay, and inversion happens in CIELAB on lightness
// alone, so hue and chroma survive. Volplane anchors the inversion to its own surface and ink: white
// becomes the message card's surface and black its text colour, so a light design lands on the
// app's colours rather than on a different dark grey. Text the adaptation left below 4.5:1 (and
// below what its sender drew) against a background the markup gives is then brought to 4.5:1.

export type Rgba = { r: number; g: number; b: number; a: number }
export type Role = 'text' | 'background' | 'border'
// Plain mail takes the app's colours; designed mail is colour-adapted; native mail (made for dark
// backgrounds too) keeps its own, losing only the white backgrounds and near-black text its light
// version paints, which would otherwise read as a white slab or vanish on the dark surface.
export type Mode = 'plain' | 'designed' | 'native'
type Lab = { L: number; a: number; b: number }
export type Palette = {
  surface: Rgba
  ink: Rgba
  accent: Rgba
  muted: Rgba
  line: Rgba
  surfaceLab: Lab
  inkLab: Lab
  mutedLab: Lab
  lineLab: Lab
}

const NAMED =
  'aliceblue:f0f8ff,antiquewhite:faebd7,aqua:00ffff,aquamarine:7fffd4,azure:f0ffff,beige:f5f5dc,bisque:ffe4c4,black:000000,blanchedalmond:ffebcd,blue:0000ff,blueviolet:8a2be2,brown:a52a2a,burlywood:deb887,cadetblue:5f9ea0,chartreuse:7fff00,chocolate:d2691e,coral:ff7f50,cornflowerblue:6495ed,cornsilk:fff8dc,crimson:dc143c,cyan:00ffff,darkblue:00008b,darkcyan:008b8b,darkgoldenrod:b8860b,darkgray:a9a9a9,darkgreen:006400,darkgrey:a9a9a9,darkkhaki:bdb76b,darkmagenta:8b008b,darkolivegreen:556b2f,darkorange:ff8c00,darkorchid:9932cc,darkred:8b0000,darksalmon:e9967a,darkseagreen:8fbc8f,darkslateblue:483d8b,darkslategray:2f4f4f,darkslategrey:2f4f4f,darkturquoise:00ced1,darkviolet:9400d3,deeppink:ff1493,deepskyblue:00bfff,dimgray:696969,dimgrey:696969,dodgerblue:1e90ff,firebrick:b22222,floralwhite:fffaf0,forestgreen:228b22,fuchsia:ff00ff,gainsboro:dcdcdc,ghostwhite:f8f8ff,gold:ffd700,goldenrod:daa520,gray:808080,green:008000,greenyellow:adff2f,grey:808080,honeydew:f0fff0,hotpink:ff69b4,indianred:cd5c5c,indigo:4b0082,ivory:fffff0,khaki:f0e68c,lavender:e6e6fa,lavenderblush:fff0f5,lawngreen:7cfc00,lemonchiffon:fffacd,lightblue:add8e6,lightcoral:f08080,lightcyan:e0ffff,lightgoldenrodyellow:fafad2,lightgray:d3d3d3,lightgreen:90ee90,lightgrey:d3d3d3,lightpink:ffb6c1,lightsalmon:ffa07a,lightseagreen:20b2aa,lightskyblue:87cefa,lightslategray:778899,lightslategrey:778899,lightsteelblue:b0c4de,lightyellow:ffffe0,lime:00ff00,limegreen:32cd32,linen:faf0e6,magenta:ff00ff,maroon:800000,mediumaquamarine:66cdaa,mediumblue:0000cd,mediumorchid:ba55d3,mediumpurple:9370db,mediumseagreen:3cb371,mediumslateblue:7b68ee,mediumspringgreen:00fa9a,mediumturquoise:48d1cc,mediumvioletred:c71585,midnightblue:191970,mintcream:f5fffa,mistyrose:ffe4e1,moccasin:ffe4b5,navajowhite:ffdead,navy:000080,oldlace:fdf5e6,olive:808000,olivedrab:6b8e23,orange:ffa500,orangered:ff4500,orchid:da70d6,palegoldenrod:eee8aa,palegreen:98fb98,paleturquoise:afeeee,palevioletred:db7093,papayawhip:ffefd5,peachpuff:ffdab9,peru:cd853f,pink:ffc0cb,plum:dda0dd,powderblue:b0e0e6,purple:800080,rebeccapurple:663399,red:ff0000,rosybrown:bc8f8f,royalblue:4169e1,saddlebrown:8b4513,salmon:fa8072,sandybrown:f4a460,seagreen:2e8b57,seashell:fff5ee,sienna:a0522d,silver:c0c0c0,skyblue:87ceeb,slateblue:6a5acd,slategray:708090,slategrey:708090,snow:fffafa,springgreen:00ff7f,steelblue:4682b4,tan:d2b48c,teal:008080,thistle:d8bfd8,tomato:ff6347,turquoise:40e0d0,violet:ee82ee,wheat:f5deb3,white:ffffff,whitesmoke:f5f5f5,yellow:ffff00,yellowgreen:9acd32'
const NAMES = new Map(NAMED.split(',').map((pair) => pair.split(':') as [string, string]))
// System colours as Outlook and Word write them, read as on a light page, the way their senders saw them.
const SYSTEM: Record<string, string> = {
  windowtext: '000000',
  canvastext: '000000',
  buttontext: '000000',
  captiontext: '000000',
  infotext: '000000',
  menutext: '000000',
  fieldtext: '000000',
  window: 'ffffff',
  canvas: 'ffffff',
  field: 'ffffff',
  menu: 'ffffff',
  infobackground: 'ffffe1',
  buttonface: 'f0f0f0',
  threedface: 'f0f0f0',
  graytext: '6d6d6d',
  linktext: '0000ee'
}

const hex = (value: string, alpha = 1): Rgba | null => {
  const h = value.length <= 4 ? [...value].map((digit) => digit + digit).join('') : value
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(h)) return null
  return {
    r: Number.parseInt(h.slice(0, 2), 16),
    g: Number.parseInt(h.slice(2, 4), 16),
    b: Number.parseInt(h.slice(4, 6), 16),
    a: h.length === 8 ? Number.parseInt(h.slice(6, 8), 16) / 255 : alpha
  }
}
const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high)
function channel(text: string, scale: number) {
  const value = Number.parseFloat(text)
  if (!Number.isFinite(value)) return NaN
  return text.trim().endsWith('%') ? (value * scale) / 100 : value
}
function hsl(h: number, s: number, l: number) {
  const k = (n: number) => (n + h / 30) % 12
  const a = s * Math.min(l, 1 - l)
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))
  return { r: f(0) * 255, g: f(8) * 255, b: f(4) * 255 }
}
// A colour CSS or an HTML attribute writes: hex (also without its #, as attributes do), a name, a
// system colour, rgb()/rgba()/hsl()/hsla() in either syntax. Anything else (transparent,
// currentcolor, var(), color-mix(), lab()) is not read and stays as written.
export function parseColor(input: string): Rgba | null {
  const value = input.trim().toLowerCase()
  if (!value || value.length > 80) return null
  if (value[0] === '#') return [3, 4, 6, 8].includes(value.length - 1) ? hex(value.slice(1)) : null
  if (/^[0-9a-f]{6}$/.test(value)) return hex(value)
  const named = NAMES.get(value) ?? SYSTEM[value]
  if (named) return hex(named)
  const call = /^(rgba?|hsla?)\(([^()]*)\)$/.exec(value)
  if (!call) return null
  const parts = call[2]!.split(/[\s,/]+/).filter(Boolean)
  if (parts.length < 3 || parts.length > 4) return null
  const alpha = parts[3] === undefined ? 1 : clamp(channel(parts[3], 1), 0, 1)
  let color: { r: number; g: number; b: number }
  if (call[1]!.startsWith('rgb'))
    color = { r: channel(parts[0]!, 255), g: channel(parts[1]!, 255), b: channel(parts[2]!, 255) }
  else {
    const h = Number.parseFloat(parts[0]!.replace(/deg$/, ''))
    color = hsl(
      ((h % 360) + 360) % 360,
      clamp(channel(parts[1]!, 1), 0, 1),
      clamp(channel(parts[2]!, 1), 0, 1)
    )
  }
  if (![color.r, color.g, color.b, alpha].every(Number.isFinite)) return null
  return {
    r: clamp(Math.round(color.r), 0, 255),
    g: clamp(Math.round(color.g), 0, 255),
    b: clamp(Math.round(color.b), 0, 255),
    a: alpha
  }
}
const two = (value: number) => Math.round(value).toString(16).padStart(2, '0')
export function formatColor(color: Rgba) {
  return color.a >= 1
    ? `#${two(color.r)}${two(color.g)}${two(color.b)}`
    : `rgba(${Math.round(color.r)},${Math.round(color.g)},${Math.round(color.b)},${+color.a.toFixed(3)})`
}

export const brightness = (color: Rgba) => (299 * color.r + 587 * color.g + 114 * color.b) / 1000
const linear = (value: number) => {
  const v = value / 255
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
}
export const luminance = (color: Rgba) =>
  0.2126 * linear(color.r) + 0.7152 * linear(color.g) + 0.0722 * linear(color.b)
export function contrast(one: Rgba, two: Rgba) {
  const a = luminance(one),
    b = luminance(two)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}
// sRGB (D65) to CIELAB and back; out-of-gamut results are clamped to sRGB.
const WHITE = [0.95047, 1, 1.08883] as const
export function toLab(color: Rgba): Lab {
  const r = linear(color.r),
    g = linear(color.g),
    b = linear(color.b)
  const xyz = [
    (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / WHITE[0],
    0.2126729 * r + 0.7151522 * g + 0.072175 * b,
    (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / WHITE[2]
  ].map((value) => (value > 216 / 24389 ? Math.cbrt(value) : ((24389 / 27) * value + 16) / 116))
  return { L: 116 * xyz[1]! - 16, a: 500 * (xyz[0]! - xyz[1]!), b: 200 * (xyz[1]! - xyz[2]!) }
}
function linearRgb(lab: Lab) {
  const fy = (lab.L + 16) / 116,
    fx = fy + lab.a / 500,
    fz = fy - lab.b / 200
  const back = (f: number) => (f ** 3 > 216 / 24389 ? f ** 3 : (116 * f - 16) / (24389 / 27))
  const x = back(fx) * WHITE[0],
    y = lab.L > 8 ? fy ** 3 : lab.L / (24389 / 27),
    z = back(fz) * WHITE[2]
  return [
    3.2404542 * x - 1.5371385 * y - 0.4985314 * z,
    -0.969266 * x + 1.8760108 * y + 0.041556 * z,
    0.0556434 * x - 0.2040259 * y + 1.0572252 * z
  ] as const
}
const inGamut = (values: readonly number[]) =>
  values.every((value) => value >= -0.0005 && value <= 1.0005)
// Back to sRGB. A colour outside sRGB keeps its lightness and hue and gives up chroma until it
// fits (as CSS Color 4 maps gamut), so an inverted saturated colour keeps the lightness it was
// given, which its contrast depends on.
export function fromLab(lab: Lab, alpha = 1): Rgba {
  let values = linearRgb(lab)
  if (!inGamut(values) && lab.L > 0 && lab.L < 100) {
    let low = 0,
      high = 1
    for (let step = 0; step < 14; step++) {
      const middle = (low + high) / 2
      if (inGamut(linearRgb({ L: lab.L, a: lab.a * middle, b: lab.b * middle }))) low = middle
      else high = middle
    }
    values = linearRgb({ L: lab.L, a: lab.a * low, b: lab.b * low })
  }
  const gamma = (v: number) =>
    clamp(Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055)), 0, 255)
  return { r: gamma(values[0]), g: gamma(values[1]), b: gamma(values[2]), a: alpha }
}
const chroma = (lab: Lab) => Math.hypot(lab.a, lab.b)
// White or nearly, without a tint of its own: what plain mail writes when it means "no colour".
export const nearWhite = (color: Rgba) => {
  const lab = toLab(color)
  return lab.L >= 90 && chroma(lab) < 6
}

export function palette(colors: {
  surface: string
  ink: string
  accent: string
  muted: string
  line: string
}): Palette {
  const read = (value: string) => parseColor(value)!
  const surface = read(colors.surface),
    ink = read(colors.ink)
  return {
    surface,
    ink,
    accent: read(colors.accent),
    muted: read(colors.muted),
    line: read(colors.line),
    mutedLab: toLab(read(colors.muted)),
    lineLab: toLab(read(colors.line)),
    surfaceLab: toLab(surface),
    inkLab: toLab(ink)
  }
}

// The message card's colours (styles.css): the dark reader paints mail onto these. The light
// reader's ink, accent and rules, which mail is drawn for (a sender's default text and links).
export const DARK = palette({ surface: '#20242b', ink: '#eceef4', accent: '#a39bff', muted: '#9aa1b2', line: '#3a404c' })
export const LIGHT = { ink: '#1d2129', accent: '#5a4bd6', muted: '#5b6170', line: '#d6d9e0' }
// A colour as a short hex (#rrggbb, or #rrggbbaa when not opaque).
export function hexColor(color: Rgba) {
  const alpha = Math.round(color.a * 255)
  return `#${two(color.r)}${two(color.g)}${two(color.b)}${alpha >= 255 ? '' : two(alpha)}`
}
export const sameColor = (one: Rgba, two: Rgba) =>
  Math.round(one.r) === Math.round(two.r) &&
  Math.round(one.g) === Math.round(two.g) &&
  Math.round(one.b) === Math.round(two.b) &&
  Math.abs(one.a - two.a) < 0.01

// The colour a role takes in the dark reader, or null where plain mail's own colour is dropped
// (its white backgrounds and near-black text, so the app's surface and ink show).
// `ground`, where known, is the background the text sits on once adapted: near-black text is
// dropped only on a ground that went (or is) dark, and stays dark on one that stays light.
export function adapt(color: Rgba, role: Role, mode: Mode, colors: Palette, ground?: Rgba): Rgba | null {
  if (color.a <= 0) return color
  const lab = toLab(color)
  const grey = chroma(lab) < 6
  const light = brightness(color)
  const darkGround = !ground || luminance(ground) < 0.4
  // Mail written for dark mode keeps its text colours: where its ground went dark the contrast pass,
  // which knows the whole cascade, makes the text readable; where the ground isn't known it stays as
  // the sender wrote it.
  if (mode === 'native') return role === 'background' && grey && lab.L >= 90 ? null : color
  if (role === 'background') {
    if (mode === 'plain' && grey && lab.L >= 90) return null
    if (light <= 205) return color
    const L = Math.min(colors.surfaceLab.L + (100 - lab.L), 100)
    return grey
      ? fromLab({ L, a: colors.surfaceLab.a, b: colors.surfaceLab.b }, color.a)
      : fromLab({ L, a: lab.a, b: lab.b }, color.a)
  }
  if (role === 'text') {
    if (mode === 'plain') {
      if (grey && lab.L < 50 && darkGround) return null
      return ensureContrast(color, ground ?? colors.surface)
    }
    if (light >= 150) return color
    return grey
      ? fromLab(
          { L: Math.min(110 - lab.L, colors.inkLab.L), a: colors.inkLab.a, b: colors.inkLab.b },
          color.a
        )
      : fromLab({ L: Math.min(110 - lab.L, 100), a: lab.a, b: lab.b }, color.a)
  }
  // A border keeps its contrast with what it was drawn on: a faint line on a light page stays
  // faint on the dark one, and a dark rule becomes a calm mid grey, at most halfway from the app's
  // strong line to its muted text, never a bright frame. Plain mail's grey rules take the app's line.
  if (mode === 'plain' && grey) return { ...colors.line, a: color.a }
  if (light > 205)
    return fromLab(
      { L: Math.min(colors.surfaceLab.L + (100 - lab.L), 100), a: lab.a, b: lab.b },
      color.a
    )
  if (light < 150) {
    const L = Math.max(colors.lineLab.L, Math.min(110 - lab.L, (colors.lineLab.L + colors.mutedLab.L) / 2))
    return grey
      ? fromLab({ L, a: colors.mutedLab.a, b: colors.mutedLab.b }, color.a)
      : fromLab({ L, a: lab.a, b: lab.b }, color.a)
  }
  return color
}

// A dark button drawn on a light page, lifted just enough off the page's dark surface to stay a
// button there, with its hue: the adaptation leaves dark backgrounds alone, so without this it
// would sink into the page that went dark around it.
export function lift(color: Rgba, colors: Palette): Rgba {
  const lab = toLab(color)
  const L = colors.surfaceLab.L + 22
  return lab.L >= L ? color : fromLab({ L, a: lab.a, b: lab.b }, color.a)
}

// `color` over `background`, alpha composited.
export function over(color: Rgba, background: Rgba): Rgba {
  if (color.a >= 1) return color
  const a = color.a
  return {
    r: color.r * a + background.r * (1 - a),
    g: color.g * a + background.g * (1 - a),
    b: color.b * a + background.b * (1 - a),
    a: 1
  }
}

// Text brought to `ratio` against its background by moving its CIELAB lightness only (its hue and
// chroma stay): lighter on a dark background, darker on a light one, the least that reaches it;
// where that direction can't, the other; where neither can, whichever end contrasts most.
export function ensureContrast(color: Rgba, background: Rgba, ratio = 4.5): Rgba {
  const base = over(background, { r: 0, g: 0, b: 0, a: 1 })
  const solid = over(color, base)
  if (contrast(solid, base) >= ratio) return color
  const lab = toLab(solid)
  const at = (L: number) => fromLab({ L, a: lab.a, b: lab.b })
  const search = (toward: number) => {
    if (contrast(at(toward), base) < ratio) return null
    let near = lab.L,
      far = toward
    for (let step = 0; step < 16; step++) {
      const middle = (near + far) / 2
      if (contrast(at(middle), base) >= ratio) far = middle
      else near = middle
    }
    return at(far)
  }
  const darkBackground = luminance(base) < 0.18
  // On a light background (a mid-tone the adaptation left alone) text was drawn dark for it, so
  // it goes well dark again: 7:1 where reachable.
  if (!darkBackground && ratio < 7) {
    const deeper = ensureContrast(color, background, 7)
    if (contrast(over(deeper, base), base) >= 7) return deeper
  }
  const found = search(darkBackground ? 100 : 0) ?? search(darkBackground ? 0 : 100)
  if (found) return found
  return contrast(at(100), base) >= contrast(at(0), base) ? at(100) : at(0)
}

// ---- Style text ----

const TEXT_PROPERTIES = new Set([
  'color',
  '-webkit-text-fill-color',
  'text-decoration-color',
  'caret-color',
  'text-emphasis-color',
  '-webkit-text-stroke-color'
])
const BACKGROUND_PROPERTIES = new Set(['background', 'background-color', 'background-image'])
const BORDER_PROPERTY = /^(border|outline|column-rule)/
export function roleOf(property: string): Role | null {
  if (TEXT_PROPERTIES.has(property)) return 'text'
  if (BACKGROUND_PROPERTIES.has(property)) return 'background'
  return BORDER_PROPERTY.test(property) ? 'border' : null
}

// The colour tokens of a value with their positions: hex, names and system colours, rgb()/hsl()
// calls. url(), var(), calc() and strings are skipped whole. Linear in the value's length.
export type Token = { start: number; end: number; color: Rgba }
export function colorTokens(value: string, limit = 64): Token[] {
  const found: Token[] = []
  const length = value.length
  for (let at = 0; at < length && found.length < limit;) {
    const char = value[at]!
    if (char === '"' || char === "'") {
      const close = value.indexOf(char, at + 1)
      at = close < 0 ? length : close + 1
      continue
    }
    if (char === '#') {
      let end = at + 1
      while (end < length && end - at <= 9 && /[0-9a-f]/i.test(value[end]!)) end++
      if (!/[\w-]/.test(value[end] ?? '')) {
        const color = parseColor(value.slice(at, end))
        if (color) found.push({ start: at, end, color })
      }
      at = Math.max(end, at + 1)
      continue
    }
    if (/[a-z_-]/i.test(char) && !/[\w-]/.test(value[at - 1] ?? '')) {
      let end = at + 1
      while (end < length && /[\w-]/.test(value[end]!)) end++
      const word = value.slice(at, end).toLowerCase()
      if (value[end] === '(') {
        const close = value.indexOf(')', end)
        if (/^(rgba?|hsla?)$/.test(word)) {
          if (close < 0) break
          const color = parseColor(value.slice(at, close + 1))
          if (color) found.push({ start: at, end: close + 1, color })
          at = close + 1
        } else if (
          /^(url|var|calc|env|attr|image-set|-webkit-image-set|color-mix|lab|lch|oklab|oklch|color|light-dark)$/.test(
            word
          )
        ) {
          // Skipped whole: up to its matching ")" at the same depth, nested calls included.
          let depth = 0,
            index = end
          for (; index < length; index++) {
            const c = value[index]
            if (c === '(') depth++
            else if (c === ')' && --depth === 0) break
            else if (c === '"' || c === "'") {
              const quote = value.indexOf(c, index + 1)
              if (quote < 0) {
                index = length
                break
              }
              index = quote
            }
          }
          at = index + 1
        } else at = end + 1
        continue
      }
      const color = NAMES.has(word) || word in SYSTEM ? parseColor(word) : null
      if (color) found.push({ start: at, end, color })
      at = end
      continue
    }
    at++
  }
  return found
}

const IMPORTANT = /!\s*important\s*$/i

// A declaration's value with its colours adapted for `role`, or null when plain mail's colour is
// dropped and nothing else is left of it.
export function adaptValue(value: string, role: Role, mode: Mode, colors: Palette, ground?: Rgba): string | null {
  const important = IMPORTANT.exec(value)
  const body = important ? value.slice(0, important.index) : value
  const tokens = colorTokens(body)
  if (!tokens.length) return value
  let out = '',
    from = 0,
    dropped = 0
  for (const token of tokens) {
    const adapted = adapt(token.color, role, mode, colors, ground)
    out += body.slice(from, token.start)
    if (adapted) out += formatColor(adapted)
    else {
      out += 'transparent'
      dropped++
    }
    from = token.end
  }
  out += body.slice(from)
  // A declaration that was only the dropped colour goes; a shorthand keeps the rest of itself.
  if (
    dropped &&
    dropped === tokens.length &&
    !body.slice(0, tokens[0]!.start).trim() &&
    !body.slice(tokens.at(-1)!.end).trim()
  )
    return null
  return out + (important ? important[0] : '')
}

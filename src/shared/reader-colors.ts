// The dark reader's colours, from what Chromium computed for each element of the mail as the reader
// lays it out (the measuring window, src/main/measure.ts): the colour, background and borders each
// element is drawn with, which already account for the whole cascade, custom properties, @supports,
// media queries at the frame's width, invalid and commented-out values. The rules are the ones in
// mail-colors.ts (Chromium's auto dark mode thresholds, inversion in CIELAB anchored to the card's
// colours); what comes back is each element's colours where they change.
//
// How a mail shows (each quoted block under plain mail on its own):
// - native: mail made for dark backgrounds too, laid out with its dark rules on; only its white
//   backgrounds go, and text left unreadable on what is under it is made readable.
// - plain: mail with no design of its own, in the app's colours.
// - designed: mail with a design of its own, colour-adapted.

import {
  DARK,
  LIGHT,
  adapt,
  brightness,
  contrast,
  ensureContrast,
  formatColor,
  fromLab,
  lift,
  luminance,
  nearWhite,
  over,
  parseColor,
  sameColor,
  toLab,
  type Mode,
  type Rgba
} from './mail-colors'

// What the measuring window reads for an element (by its marker) or one of its ::before and
// ::after (`pseudo` 1 and 2, the element's id, right after it), in document order.
export type MeasuredElement = {
  id: number
  // The nearest measured ancestor's index in the list, or -1 (the body).
  parent: number
  color: Rgba
  // The colour text is filled with (-webkit-text-fill-color; the colour unless set apart).
  fill?: Rgba
  // A text stroke's colour, where text is stroked.
  stroke?: Rgba | null
  background: Rgba
  // Its background's layers (IMAGE): a fetched picture on top, nothing above it covering it, and
  // gradients. A picture that isn't fetched, or that a layer above covers, isn't one.
  image: number
  // Its gradients as Chromium computed them, every picture layer written as none (the reader paints
  // the fetched ones over them); null where a layer is an image of another kind.
  gradient?: string | null
  // Each drawn border's colour (top, right, bottom, left), null where none is drawn.
  borders: (Rgba | null)[]
  flags: number
  // The width it lays out at, in CSS pixels (images).
  width: number
  pseudo?: 0 | 1 | 2
}
export const IMAGE = { picture: 1, gradient: 2 } as const
export const FLAGS = {
  // Holds text of its own (not only in its children).
  text: 1,
  link: 2,
  image: 4,
  inline: 8,
  // A quoted block (blockquote, Gmail's quote), decided on its own under plain mail.
  quote: 16,
  // A link drawn as a button: a link, or a small box around one link and a few words.
  button: 32,
  // Drawn at all: rendered, with a box.
  shown: 128,
  // Every line of its own words lies (nine tenths of it or more) over a loaded picture (a
  // background's, or an <img> under them): they keep the colours their sender drew for it.
  overPicture: 256,
  // Some of its words lie over a loaded picture, some on the page: adapted to the page, and to a
  // colour readable on both where one is.
  partPicture: 1024,
  // Its background is drawn only through its text (background-clip: text): its colours are text.
  textClip: 512
} as const

// Whether a mail says it is made for dark backgrounds too (read from its markup before sanitizing):
// a dark color-scheme, prefers-color-scheme: dark rules, and whether those repaint a background.
export type Declared = { scheme: boolean; media: boolean; mediaBackground: boolean }

export type Override = {
  id: number
  pseudo?: 0 | 1 | 2
  // Text: its colour and fill, both set to `color`; a stroke's colour.
  color?: Rgba
  stroke?: Rgba
  background?: Rgba
  // Its gradients with each colour adapted.
  gradient?: string
  borders?: (Rgba | null)[]
}
export type ReaderColors = { mode: Mode; overrides: Override[]; darkened: number[] }

const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 }
const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 }
// The colour of the hue given nearest its lightness that reads at 3:1 on both grounds, or null.
function readableOnBoth(color: Rgba, first: Rgba, second: Rgba) {
  const lab = toLab(color)
  let best: Rgba | null = null,
    distance = Infinity
  for (let L = 0; L <= 100; L += 2) {
    const candidate = fromLab({ L, a: lab.a, b: lab.b }, 1)
    if (contrast(candidate, first) < 3 || contrast(candidate, second) < 3) continue
    if (Math.abs(L - lab.L) < distance) {
      best = candidate
      distance = Math.abs(L - lab.L)
    }
  }
  return best
}
// The colours of a computed gradient (rgb() and rgba(), as Chromium writes sRGB colours), with
// where each is; null when it holds any other colour (lab(), color()), which can't be adapted.
const GRADIENT_COLOR = /rgba?\(\s*[\d.]+,\s*[\d.]+,\s*[\d.]+(?:,\s*[\d.]+)?\s*\)/g
function gradientColors(gradient: string) {
  if (/\b(?:lab|lch|oklab|oklch|color|hwb|hsla?|color-mix)\(/i.test(gradient)) return null
  const found: { start: number; end: number; color: Rgba }[] = []
  for (const match of gradient.matchAll(GRADIENT_COLOR)) {
    const color = parseColor(match[0])
    if (!color) return null
    found.push({ start: match.index!, end: match.index! + match[0].length, color })
    if (found.length > 64) return null
  }
  return found.length ? found : null
}
// The colours' average, as a ground text sits on.
const mean = (colors: Rgba[]): Rgba => {
  const sum = colors.reduce((total, color) => ({ r: total.r + color.r * color.a, g: total.g + color.g * color.a, b: total.b + color.b * color.a, a: total.a + color.a }), { r: 0, g: 0, b: 0, a: 0 })
  return sum.a ? { r: sum.r / sum.a, g: sum.g / sum.a, b: sum.b / sum.a, a: Math.min(1, sum.a / colors.length) } : TRANSPARENT
}
const TRANSPARENT: Rgba = { r: 0, g: 0, b: 0, a: 0 }
const INK = DARK.ink
const SENDER_INK = parseColor(LIGHT.ink)!
const SENDER_LINK = parseColor(LIGHT.accent)!

// Whether a part (the mail without its quotes, or one quote) has a design of its own: a picture or
// gradient behind something shown, a background that isn't white on a block, a hero image, or
// three deliberate text colours other than its links'.
function designedParts(elements: MeasuredElement[], part: Int32Array, inLink: Uint8Array) {
  const found = new Map<number, boolean>()
  const colors = new Map<number, Set<string>>()
  elements.forEach((element, index) => {
    if (!(element.flags & FLAGS.shown)) return
    const key = part[index]!
    if (found.get(key)) return
    const background = element.background
    if (
      element.image ||
      (!(element.flags & FLAGS.inline) && background.a > 0.1 && !nearWhite(background)) ||
      (element.flags & FLAGS.image && element.width >= 300)
    ) {
      found.set(key, true)
      return
    }
    if (element.flags & FLAGS.text && !inLink[index] && element.color.a >= 0.5) {
      const lab = toLab(element.color)
      if (Math.hypot(lab.a, lab.b) >= 12) {
        const set = colors.get(key) ?? new Set<string>()
        set.add(formatColor(element.color))
        colors.set(key, set)
      }
    }
  })
  return (key: number) => !!found.get(key) || (colors.get(key)?.size ?? 0) >= 3
}

export function readerColors(elements: MeasuredElement[], declared: Declared): ReaderColors {
  const count = elements.length
  // Each element's part: -1 for the mail itself, or the index of the outermost quote around it.
  const part = new Int32Array(count)
  const inLink = new Uint8Array(count)
  // The nearest link around (or at) each element, -1 for none.
  const link = new Int32Array(count)
  for (let index = 0; index < count; index++) {
    const element = elements[index]!
    const parent = element.parent
    const outer = parent < 0 ? -1 : part[parent]!
    part[index] = element.flags & FLAGS.quote && outer === -1 ? index : outer
    link[index] = element.flags & FLAGS.link ? index : parent < 0 ? -1 : link[parent]!
    inLink[index] = link[index]! >= 0 ? 1 : 0
  }
  // Whether anything in each element's subtree paints a background (a link drawn as a button).
  const painted = new Uint8Array(count)
  for (let index = count - 1; index >= 0; index--) {
    const element = elements[index]!
    if (element.background.a > 0 || element.image) painted[index] = 1
    if (painted[index] && element.parent >= 0) painted[element.parent] = 1
  }
  const designed = designedParts(elements, part, inLink)
  const rest = designed(-1)
  const mode: Mode =
    (declared.media && (declared.mediaBackground || !rest)) || (declared.scheme && !rest)
      ? 'native'
      : rest
        ? 'designed'
        : 'plain'
  const modes = new Array<Mode>(count)
  const now = new Array<Rgba>(count)
  const was = new Array<Rgba>(count)
  const text = new Array<Rgba>(count)
  // On a gradient that couldn't be adapted (until a background of their own covers it): text keeps
  // its sender's colours, which were chosen for that gradient.
  const asDrawn = new Uint8Array(count)
  const overrides: Override[] = []
  const darkened: number[] = []
  for (let index = 0; index < count; index++) {
    const element = elements[index]!
    const parent = element.parent
    const own =
      part[index] === index && mode === 'plain' ? (designed(index) ? 'designed' : 'plain') : parent < 0 ? mode : modes[parent]!
    modes[index] = own
    const groundNow = parent < 0 ? DARK.surface : now[parent]!
    const groundWas = parent < 0 ? (own === 'native' ? DARK.surface : WHITE) : was[parent]!
    const override: Override = { id: element.id, ...(element.pseudo ? { pseudo: element.pseudo } : {}) }
    // Its background.
    let shownNow = groundNow,
      shownWas = groundWas
    const background = element.background
    // A background drawn through the text is the text's colour, adapted as text on what is under it.
    const throughText = !!(element.flags & FLAGS.textClip)
    if (throughText && background.a > 0) {
      const drawn = adapt(background, 'text', own, DARK, groundNow) ?? INK
      if (!sameColor(drawn, background)) override.background = drawn
    } else if (background.a > 0) {
      shownWas = over(background, groundWas)
      const button =
        own === 'designed' && background.a > 0.5 && brightness(background) < 60 && brightness(groundWas) > 205 && !!(element.flags & FLAGS.button)
      const drawn = button ? lift(background, DARK) : (adapt(background, 'background', own, DARK) ?? TRANSPARENT)
      if (!sameColor(drawn, background)) override.background = drawn
      shownNow = drawn.a > 0 ? over(drawn, groundNow) : groundNow
    }
    // Its gradients: each colour adapted as a background is. One that can't be is left as drawn, and
    // the text on it is kept readable against it rather than turned light.
    asDrawn[index] = parent >= 0 && asDrawn[parent] && !(background.a > 0.5) ? 1 : 0
    if (element.image & IMAGE.gradient) {
      const stops = element.gradient ? gradientColors(element.gradient) : null
      if (!stops) asDrawn[index] = 1
      else {
        if (!throughText) shownWas = over(mean(stops.map((stop) => stop.color)), shownWas)
        const adapted = stops.map((stop) => (throughText ? (adapt(stop.color, 'text', own, DARK, groundNow) ?? INK) : (adapt(stop.color, 'background', own, DARK) ?? TRANSPARENT)))
        let gradient = '',
          from = 0
        stops.forEach((stop, at) => {
          gradient += element.gradient!.slice(from, stop.start) + formatColor(adapted[at]!)
          from = stop.end
        })
        gradient += element.gradient!.slice(from)
        if (adapted.some((color, at) => !sameColor(color, stops[at]!.color))) override.gradient = gradient
        if (!throughText) shownNow = over(mean(adapted), shownNow)
      }
    }
    now[index] = shownNow
    was[index] = shownWas
    // Its text, as filled. A sender's default text and links are the light reader's; native mail's
    // are its own.
    const computed = element.fill ?? element.color
    const sender =
      own === 'native'
        ? computed
        : sameColor(computed, INK)
          ? SENDER_INK
          : inLink[index] && sameColor(computed, DARK.accent)
            ? SENDER_LINK
            : computed
    // Words over a loaded picture, or on a gradient that couldn't be adapted, keep their sender's
    // colours; the rest are adapted to what is under them.
    const kept = asDrawn[index] || element.flags & FLAGS.overPicture
    const plainLink = own === 'plain' && inLink[index] && !painted[link[index]!]
    let color = kept ? sender : plainLink ? DARK.accent : (adapt(sender, 'text', own, DARK, shownNow) ?? INK)
    // Text the adaptation left short of 4.5:1 on what is under it, and short of what its sender
    // drew, brought to 4.5:1 by lightness alone.
    if (element.flags & FLAGS.text && !kept) {
      const shown = contrast(over(color, shownNow), shownNow)
      const drawn = contrast(over(sender, shownWas), shownWas)
      if (shown < 4.5 && shown < drawn - 0.05) color = ensureContrast(over(color, shownNow), shownNow)
    }
    // Words partly over a picture: on the picture (taken as the opposite of what its sender drew
    // there) too, where a colour reads at 3:1 on both.
    if (element.flags & FLAGS.partPicture && !kept) {
      const picture = luminance(sender) < 0.4 ? WHITE : BLACK
      if (contrast(over(color, picture), picture) < 3) color = readableOnBoth(color, shownNow, picture) ?? color
    }
    text[index] = color
    // Set where it changes, and where its parent's changed and it doesn't follow (it may inherit).
    const parentChanged = parent >= 0 && !sameColor(text[parent]!, elements[parent]!.fill ?? elements[parent]!.color)
    if (
      !(element.flags & FLAGS.image) &&
      (!sameColor(color, computed) || !sameColor(element.color, computed) || (parentChanged && !sameColor(color, text[parent]!)))
    )
      override.color = color
    // A text stroke, as text is.
    if (element.stroke) {
      const stroke = adapt(element.stroke, 'text', own, DARK, shownNow) ?? INK
      if (!sameColor(stroke, element.stroke)) override.stroke = stroke
    }
    // Its borders.
    if (element.borders.some(Boolean)) {
      const borders = element.borders.map((border) => (border ? (adapt(border, 'border', own, DARK) ?? border) : null))
      if (borders.some((border, side) => border && !sameColor(border, element.borders[side]!))) override.borders = borders
    }
    // An image on ground the reader darkened (it was light as drawn): one that is dark marks on a
    // clear ground gets a light backdrop once placed.
    if (element.flags & FLAGS.image && luminance(shownNow) < 0.2 && luminance(shownWas) > 0.5) darkened.push(element.id)
    if (override.color || override.stroke || override.background || override.gradient || override.borders) overrides.push(override)
  }
  return { mode, overrides, darkened }
}

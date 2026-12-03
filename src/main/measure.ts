import { BrowserWindow, session } from 'electron'
import { hexColor, type Rgba } from '../shared/mail-colors'
import { readerColors, type Declared, type MeasuredElement, type Override } from '../shared/reader-colors'

// Message bodies render in an opaque, script-free iframe that cannot report its height.
// A hidden, network-blocked, preload-free window lays out the same document in a script-free
// frame and reads its height. It stays on one page (no navigations, no extra processes).
// The frame is 1px tall: a document's scroll height never drops below its viewport, so a taller
// frame would report its own height for a short body instead of the body's. A box sized from the
// viewport (100vh, percentage heights) that clips its overflow would then clip its text, so boxes
// that clip more at 1px than at 100px are watched (unless a collapsed box hides them anyway). Each
// is held to the least it clips across frames doubling from 100px to about 100,000px, and the
// height returned was laid out and checked to hold them there, including the scroll height it
// reports. Layouts sized from the viewport only through vh and percentages get every line.
// Styles that switch on the viewport's height (height media queries, aspect-ratio) are best
// effort: they can make a body taller than it needs and, in contrived cases, clip it. Boxes that
// clip the same either way (preheaders in a collapsed box, a box with a fixed maximum) add
// nothing, nor do html and body.
// A body wider than the frame (a fixed-width newsletter) is fitted first: the root is zoomed out
// until its natural width fits, never below MIN_FIT and never up, and the height is measured at
// that zoom. Its width is what it lays out in the frame's own pixels, whatever the zoom: content
// the body clips (a wide table) and a body itself wider than the frame (a min-width or width on
// it) alike. One still wider at MIN_FIT is marked `wide` and scrolls sideways in the reader (the
// `wide` class on its root, set here as the reader sets it).
// A body taller than MAX_HEIGHT is reported as `scroll`: the reader then lets it scroll in its
// frame, as it does one it couldn't measure, rather than cut off what lies below the cap.
// Laid out at the height found, Chromium then says what the reader shows (`inspect`), so nothing is
// decided by a cascade of our own:
// - Which remote images it draws. The reader numbers them in the document: an <img> stand-in
//   carries `data-vp-image`, and a style's url() names https://image.volplane.invalid/N, which the
//   window never loads (its session and the frame's policy allow data: only). Only <img> elements
//   and elements' own background layers are fetched (never a ::before or ::after, a list marker or
//   a border image). One counts when its element and every ancestor render (display, visibility,
//   opacity, content-visibility), what it paints (an <img>'s picture as object-fit places it, a
//   background layer's painted area; by the picture's natural size once it has loaded, so one that
//   then paints nothing is reported as a tracker for this message) is more than 2px each way (no
//   tracking pixel), sits on the page, and no clipping ancestor cuts it away.
// - In the dark theme, each marked element's (`data-vp`) computed colour, background and drawn
//   borders, with what the colour rules need (text of its own, a link, an image, a quote, a button,
//   a picture behind few words), for reader-colors.ts.
// The pass stops looking after INSPECT_MS: what it found is returned as `partial`, its colours not
// at all. At most MAX_ELEMENTS elements are looked at.
const MIN_FIT = 0.3
const MAX_HEIGHT = 200000
const INSPECT_MS = 2500
// The room a frame's scrollbar takes: the reader's own sheet sizes them, on every platform
// (READER_SCROLLBAR in src/renderer/mail-document.ts).
const SCROLLBAR = 10
// The height the reader gives a frame whose body scrolls in it (SCROLL_HEIGHT in Reader.tsx).
const SCROLL_HEIGHT = 640
const MAX_ELEMENTS = 20000
let window: BrowserWindow | null = null
let ready: Promise<BrowserWindow> | null = null
let queue: Promise<unknown> = Promise.resolve()
let idle: ReturnType<typeof setTimeout> | undefined
let onIdle = () => {}
// The pixel density the measuring window emulates (0: its own).
let emulated = 0
// Set once Quit has saved and stopped everything: a window made while Electron shuts down crashes
// it, so a measurement asked for then fails as any other does.
let stopped = false
export function whenMeasureIdle(callback: () => void) {
  onIdle = callback
}

// The host never scrolls, so a frame grown taller than the window never loses width to a host
// scrollbar (classic scrollbars take layout space: Windows, macOS set to always show them).
const HOST = `<!doctype html><html style="overflow:hidden"><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-src about:"></head><body style="margin:0;overflow:hidden"><iframe id="frame" sandbox="allow-same-origin" style="border:0;width:100%;height:1px;display:block"></iframe></body></html>`

function withTimeout<T>(task: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    task,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Measurement timed out')), ms)
    })
  ]).finally(() => clearTimeout(timer))
}

// Resolves to a loaded window; a failed or hung load discards it so the next job starts clean.
function measurer(): Promise<BrowserWindow> {
  if (stopped) return Promise.reject(new Error('Volplane is quitting'))
  if (window && !window.isDestroyed() && ready) return ready
  const isolated = session.fromPartition('volplane-measure')
  isolated.webRequest.onBeforeRequest((details, callback) =>
    callback({ cancel: !/^(data:|about:)/.test(details.url) })
  )
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  isolated.setPermissionCheckHandler(() => false)
  const created = new BrowserWindow({
    show: false,
    width: 800,
    height: 200,
    webPreferences: { sandbox: true, contextIsolation: true, session: isolated, images: true }
  })
  created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  created.webContents.on('will-navigate', (event) => event.preventDefault())
  created.webContents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame) event.preventDefault()
  })
  window = created
  ready = withTimeout(created.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(HOST)}`), 5000)
    .then(() => created)
    .catch((error: unknown) => {
      if (window === created) closeMeasurer()
      throw error
    })
  return ready
}

// Reads what Chromium draws of the laid-out document (see above).
const INSPECT = `(doc, view, options, maxElements, budget) => {
  const started = performance.now()
  let partial = false
  const late = () => {
    if (performance.now() - started > budget) partial = true
    return partial
  }
  const root = doc.documentElement, body = doc.body
  const styles = new Map()
  const style = (element) => {
    let found = styles.get(element)
    if (!found) styles.set(element, (found = view.getComputedStyle(element)))
    return found
  }
  // Colours as sRGB numbers ((r·256 + g)·256 + b)·256 + alpha·255: rgb() as written, anything else
  // (lab(), color(), color-mix()) drawn on a pixel and read back.
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const context = canvas.getContext('2d', { willReadFrequently: true })
  const packed = new Map()
  const pack = (value) => {
    let found = packed.get(value)
    if (found !== undefined) return found
    const match = /^rgba?\\(([\\d.]+), ([\\d.]+), ([\\d.]+)(?:, ([\\d.]+))?\\)$/.exec(value)
    let channels
    if (match) channels = [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? 1 : Number(match[4])]
    else {
      context.clearRect(0, 0, 1, 1)
      context.fillStyle = 'rgba(0,0,0,0)'
      context.fillStyle = value
      context.fillRect(0, 0, 1, 1)
      const data = context.getImageData(0, 0, 1, 1).data
      channels = [data[0], data[1], data[2], data[3] / 255]
    }
    found = ((Math.round(channels[0]) * 256 + Math.round(channels[1])) * 256 + Math.round(channels[2])) * 256 + Math.round(Math.min(Math.max(channels[3], 0), 1) * 255)
    packed.set(value, found)
    return found
  }
  // A colour's alpha, from 0 to 1.
  const alpha = (color) => (pack(color) % 256) / 255
  const page = root.getBoundingClientRect()
  const right = Math.max(page.right, root.scrollWidth), bottom = Math.max(page.bottom, root.scrollHeight)
  // Two CSS pixels in the viewport's (zoomed) pixels.
  const scale = body && body.offsetWidth > 0 ? body.getBoundingClientRect().width / body.offsetWidth || 1 : 1
  const least = 2 * scale
  // What may hide a box's painting whatever its size: a clip path, clip, mask, filter or blend
  // mode. Treated as hiding it: an image under one isn't fetched.
  const obscured = (value) =>
    (value.clipPath && value.clipPath !== 'none') ||
    (value.clip && value.clip !== 'auto') ||
    (value.maskImage && value.maskImage !== 'none') ||
    (value.webkitMaskImage && value.webkitMaskImage !== 'none') ||
    (value.webkitMaskBoxImageSource && value.webkitMaskBoxImageSource !== 'none') ||
    (value.filter && value.filter !== 'none') ||
    (value.mixBlendMode && value.mixBlendMode !== 'normal')
  const clips = (value) => /paint|strict|content/.test(value.contain || '')
  // Whether a box paints: HIDDEN (not rendered; something around it obscured or under a tenth
  // opaque), CLIPPED (what is left of the area once every clipping ancestor has cut it, on the page,
  // is 2px or less either way) or DRAWN.
  const HIDDEN = 0, CLIPPED = 1, DRAWN = 2
  const drawn = (element, rect) => {
    if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return HIDDEN
    let left = rect.left, top = rect.top, end = rect.right, foot = rect.bottom, opacity = 1, cut = false
    for (let node = element, depth = 0; node && depth < 1000; node = node.parentElement, depth++) {
      const value = style(node)
      if (obscured(value)) return HIDDEN
      opacity *= Number(value.opacity)
      if (!(opacity >= 0.1)) return HIDDEN
      if (node === element || node === root || cut) continue
      const x = value.overflowX !== 'visible' || clips(value), y = value.overflowY !== 'visible' || clips(value)
      if (!x && !y) continue
      const box = node.getBoundingClientRect()
      if (x) { left = Math.max(left, box.left); end = Math.min(end, box.right) }
      if (y) { top = Math.max(top, box.top); foot = Math.min(foot, box.bottom) }
      if (end - left <= least || foot - top <= least) cut = true
    }
    if (cut) return CLIPPED
    left = Math.max(left, 0); top = Math.max(top, 0); end = Math.min(end, right); foot = Math.min(foot, bottom)
    seen = { left, top, right: end, bottom: foot }
    // A pixel more than two, for what painting snaps and smooths at fractional sizes.
    return end - left > least + 1 && foot - top > least + 1 ? DRAWN : CLIPPED
  }
  // The part of a box drawn() last found on the page.
  let seen = null
  const images = new Set()
  // A layer, or an <img> source, that is exactly a numbered image (url() of its token): only those
  // are fetched; an image function around one (cross-fade(), paint(), element(), an image-set the
  // reader didn't resolve) never is.
  const picture = (value) => {
    let match = /^url\\("https:\\/\\/image\\.volplane\\.invalid\\/(\\d{1,3})"\\)$/.exec(value)
    if (match) return { id: Number(match[1]), density: 1 }
    // The one candidate of an image-set() the reader wrote, drawn at its density.
    match = /^image-set\\(url\\("https:\\/\\/image\\.volplane\\.invalid\\/(\\d{1,3})"\\) ([\\d.]+)dppx\\)$/.exec(value)
    return match && parseFloat(match[2]) > 0 ? { id: Number(match[1]), density: parseFloat(match[2]) } : null
  }
  const token = (value) => picture(value)?.id ?? null
  const named = (value, found) => {
    for (const match of String(value).matchAll(/image\\.volplane\\.invalid\\/(\\d+)/g)) found.push(Number(match[1]))
    return found
  }
  // A gradient layer as the reader can rebuild it (the same test main applies), and none.
  const gradient = (value) => value.length <= 2000 && /^(?:-webkit-)?(?:repeating-)?(?:linear|radial|conic)-gradient\\([\\w\\s.,%()#+\\-/]*\\)$|^-webkit-gradient\\([\\w\\s.,%()#+\\-/]*\\)$/.test(value)
  const all = body ? body.getElementsByTagName('*') : []
  // A document larger than a pass looks at is only partly seen.
  if (all.length > maxElements - 2) partial = true
  const elements = body ? [...(root.hasAttribute('data-vp') ? [root] : []), body, ...[...all].slice(0, maxElements - 2)] : []
  // A length as computed (px), or null for anything else (a percentage, a keyword, calc()).
  const pixels = (value) => /^-?[\\d.]+px$/.test(value) ? parseFloat(value) : null
  // An offset as computed along an axis of room px (a px length, a percentage of it, or
  // calc(p% ± npx)), or null for anything else.
  const offset = (value, room) => {
    const length = pixels(value)
    if (length !== null) return length
    let match = /^(-?[\\d.]+)%$/.exec(value)
    if (match) return (parseFloat(match[1]) / 100) * room
    match = /^calc\\((-?[\\d.]+)% ([+-]) ([\\d.]+)px\\)$/.exec(value)
    if (match) return (parseFloat(match[1]) / 100) * room + (match[2] === '-' ? -1 : 1) * parseFloat(match[3])
    return null
  }
  // Images already answered: natural sizes of loaded ones, and backgrounds that won't load.
  const natural = options.sizes || {}
  const refused = new Set(options.refused || [])
  // Loaded images that, placed at their own size, paint 2×2 or less: trackers (for this message).
  const trackers = new Set()
  // Whether a transform anywhere from the element up may turn, skew or project it, so a part of its
  // box can't be placed from its bounding box: decided on the computed matrices. Translation and
  // scaling up or down along the axes keep it axis-aligned (its bounding box then places it);
  // rotation (other than none), skew, flips, perspective and motion paths don't.
  const skewed = (element) => {
    for (let node = element; node; node = node.parentElement) {
      const value = style(node)
      if ((value.perspective || 'none') !== 'none' || (value.offsetPath || 'none') !== 'none') return true
      const rotate = value.rotate || 'none'
      if (rotate !== 'none' && !/^-?0(?:\\.0+)?(?:deg|rad|grad|turn)?$/.test(rotate)) return true
      const scale = value.scale || 'none'
      if (scale !== 'none' && !scale.split(/\\s+/).every((part) => parseFloat(part) > 0)) return true
      const transform = value.transform || 'none'
      if (transform === 'none') continue
      const matrix = /^matrix(3d)?\\(([^)]*)\\)$/.exec(transform)
      if (!matrix) return true
      const m = matrix[2].split(',').map(Number)
      if (m.some((number) => !Number.isFinite(number))) return true
      if (matrix[1] ? !(m.length === 16 && m[1] === 0 && m[2] === 0 && m[3] === 0 && m[4] === 0 && m[6] === 0 && m[7] === 0 && m[8] === 0 && m[9] === 0 && m[10] === 1 && m[11] === 0 && m[15] === 1 && m[0] > 0 && m[5] > 0)
        : !(m.length === 6 && m[1] === 0 && m[2] === 0 && m[0] > 0 && m[3] > 0)) return true
    }
    return false
  }
  // A part of an element's border box ([left, top, right, bottom] in its own pixels) on the page.
  const placed = (element, part) => {
    const rect = element.getBoundingClientRect()
    const sx = rect.width / (element.offsetWidth || 1), sy = rect.height / (element.offsetHeight || 1)
    return { left: rect.left + part[0] * sx, top: rect.top + part[1] * sy, right: rect.left + part[2] * sx, bottom: rect.top + part[3] * sy }
  }
  // A computed list's top-level parts (layers of a background).
  const layers = (value) => {
    const parts = []
    let depth = 0, from = 0, quote = ''
    for (let at = 0; at < value.length; at++) {
      const char = value[at]
      if (quote) { if (char === '\\\\') at++; else if (char === quote) quote = ''; continue }
      if (char === '"' || char === "'") quote = char
      else if (char === '(') depth++
      else if (char === ')') depth--
      else if (char === ',' && depth === 0) { parts.push(value.slice(from, at).trim()); from = at + 1 }
    }
    parts.push(value.slice(from).trim())
    return parts
  }
  const pseudo = [...doc.querySelectorAll('style')].some((sheet) => /:(before|after)/i.test(sheet.textContent || ''))
  // Whether something painted above a picture leaves some of it in view: a bounded grid of points
  // over the part on the page, each hit-tested (the reader's own layer keeps every box hittable, so
  // nothing in the document is touched here) and counted as covered where a box above its owner
  // paints opaque there (an opaque background colour, full gradient or picture within its clip, an
  // opaque border, an <img>, the band of an opaque inset shadow), or an opaque outline or a later
  // box's opaque shadow reaches it, none of it faded, filtered, masked or blended away. A ::before or
  // ::after, which the reader keeps in the flow, hides a picture only when painted, opaque and at
  // least as large as the part in view (or transformed, its size unknown). A picture with no point
  // left in view, or one coverage can't be told for in time, isn't fetched.
  // Opaque enough to hide what is under it: nine tenths or more.
  const opaque = (color) => alpha(color) >= 0.9
  const opaqueGradient = (layer) => gradient(layer) && !/transparent/.test(layer) && (layer.match(/rgba?\\([^)]*\\)|(?:lab|lch|oklab|oklch|color|hwb|hsla?)\\([^)]*\\)/g) || []).every((color) => alpha(color) >= 0.9)
  const shadows = (value, inset) =>
    layers(value || 'none').filter((part) => part !== 'none' && /\\binset\\b/.test(part) === inset && opaque((/rgba?\\([^)]*\\)|#[0-9a-f]+|[a-z]+(?=\\s|$)/i.exec(part) || ['transparent'])[0]))
  // A shadow's offsets, blur and spread, in px.
  const lengths = (part) => {
    const [x = 0, y = 0, blur = 0, spread = 0] = (part.replace(/rgba?\\([^)]*\\)/g, '').match(/-?[\\d.]+px/g) || []).map(parseFloat)
    return { x, y, blur: Math.max(0, blur), spread }
  }
  // How far past its box what a box paints may reach: opaque outer shadows and outline.
  const reachOf = (value) => {
    let reach = 0
    for (const part of shadows(value.boxShadow, false)) {
      const shadow = lengths(part)
      reach = Math.max(reach, Math.abs(shadow.x) + Math.abs(shadow.y) + shadow.blur + Math.max(0, shadow.spread))
    }
    if (value.outlineStyle && value.outlineStyle !== 'none' && parseFloat(value.outlineWidth) > 0 && opaque(value.outlineColor))
      reach = Math.max(reach, Math.max(0, parseFloat(value.outlineOffset) || 0) + parseFloat(value.outlineWidth))
    return reach
  }
  const generated = (value) => !!value.content && value.content !== 'none' && value.content !== 'normal'
  const shownPseudo = (value) => generated(value) && value.display !== 'none' && value.visibility === 'visible' && Number(value.opacity) >= 0.9
  // Boxes that paint opaque outside themselves (outer shadows, outlines; their own, or a ::before or
  // ::after's): where each paints, on the page, cut by what clips it. An outline paints the ring
  // from its offset to its width outside the box; an outer shadow its rectangle (moved by its
  // offsets, grown by its spread and blur) less the box, which it never paints under. A ::before or
  // ::after's, whose place isn't known, counts only where it can reach over all of a picture.
  let decorating = null
  const decorations = () => {
    if (decorating) return decorating
    decorating = []
    for (const element of [root, body, ...all].slice(0, maxElements)) {
      if (!element) continue
      const value = style(element)
      const outline = value.outlineStyle && value.outlineStyle !== 'none' && parseFloat(value.outlineWidth) > 0 && opaque(value.outlineColor)
        ? { offset: parseFloat(value.outlineOffset) || 0, width: parseFloat(value.outlineWidth) }
        : null
      const outer = shadows(value.boxShadow, false).map(lengths)
      const pseudos = []
      if (pseudo)
        for (const which of ['::before', '::after']) {
          const own = view.getComputedStyle(element, which)
          const reach = shownPseudo(own) ? reachOf(own) : 0
          if (reach) pseudos.push({ reach, width: parseFloat(own.width) || 0, height: parseFloat(own.height) || 0 })
        }
      if (!outline && !outer.length && !pseudos.length) continue
      const box = element.getBoundingClientRect()
      const scale = box.width / (element.offsetWidth || box.width || 1) || 1
      // What clips it: its ancestors that clip (its own overflow doesn't clip its own decorations).
      let clip = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity }
      for (let node = element.parentElement; node && node !== root; node = node.parentElement) {
        const around = style(node)
        const x = around.overflowX !== 'visible' || clips(around), y = around.overflowY !== 'visible' || clips(around)
        if (!x && !y) continue
        const edge = node.getBoundingClientRect()
        if (x) clip = { ...clip, left: Math.max(clip.left, edge.left), right: Math.min(clip.right, edge.right) }
        if (y) clip = { ...clip, top: Math.max(clip.top, edge.top), bottom: Math.min(clip.bottom, edge.bottom) }
      }
      decorating.push({ element, box, scale, clip, outline, outer, pseudos, positioned: value.position !== 'static' })
    }
    return decorating
  }
  const within = (box, x, y) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom
  const grown = (box, by) => ({ left: box.left - by, top: box.top - by, right: box.right + by, bottom: box.bottom + by })
  // Whether a decoration paints at a point over a picture's part in view.
  const decorates = (entry, owner, part, x, y) => {
    if (!within(entry.clip, x, y)) return false
    const { box, scale } = entry
    // An outline paints over everything in its stacking context; a shadow under what follows it.
    if (entry.outline && within(grown(box, (entry.outline.offset + entry.outline.width) * scale), x, y) && !within(grown(box, entry.outline.offset * scale), x, y)) return true
    if (!(entry.positioned || owner.compareDocumentPosition(entry.element) & Node.DOCUMENT_POSITION_FOLLOWING)) return false
    for (const shadow of entry.outer) {
      const reach = (shadow.spread + shadow.blur) * scale
      const area = { left: box.left + shadow.x * scale - reach, top: box.top + shadow.y * scale - reach, right: box.right + shadow.x * scale + reach, bottom: box.bottom + shadow.y * scale + reach }
      if (within(area, x, y) && !within(box, x, y)) return true
    }
    const width = part.right - part.left, height = part.bottom - part.top
    return entry.pseudos.some((own) =>
      (own.width + 2 * own.reach) * scale >= width && (own.height + 2 * own.reach) * scale >= height && within(grown(box, own.reach * scale), x, y))
  }
  // Whether a box's ::before or ::after can hide all of a part in view: painted, opaque, and as
  // large as it (an inline one as tall as its line), or transformed.
  const pseudoHides = (element, part) => {
    if (!pseudo) return false
    return ['::before', '::after'].some((which) => {
      const value = view.getComputedStyle(element, which)
      if (!shownPseudo(value)) return false
      if (!(opaque(value.backgroundColor) || layers(value.backgroundImage).some(opaqueGradient) || /url\\(/.test(value.backgroundImage) || /url\\(|image-set/.test(value.content))) return false
      if (value.transform !== 'none' || (value.translate || 'none') !== 'none' || (value.rotate || 'none') !== 'none' || (value.scale || 'none') !== 'none') return true
      const box = element.getBoundingClientRect()
      const scale = (box.width / (element.offsetWidth || box.width || 1) || 1) * (parseFloat(value.zoom) || 1)
      const width = parseFloat(value.width), height = parseFloat(value.height)
      const tall = Number.isFinite(height) ? height : Math.max(parseFloat(value.lineHeight) || 0, (parseFloat(value.fontSize) || 0) * 1.3)
      const wide = Number.isFinite(width) ? width : Infinity
      return wide * scale >= part.right - part.left - 0.5 && tall * scale >= part.bottom - part.top - 0.5
    })
  }
  // Whether a point lies in the band an opaque inset shadow paints inside a box's padding box.
  const insetBand = (element, x, y) => {
    const value = style(element)
    const parts = shadows(value.boxShadow, true)
    if (!parts.length) return false
    const box = element.getBoundingClientRect()
    const sx = box.width / (element.offsetWidth || box.width || 1) || 1, sy = box.height / (element.offsetHeight || box.height || 1) || 1
    const edge = (name) => parseFloat(value[name]) || 0
    const inner = { left: box.left + edge('borderLeftWidth') * sx, top: box.top + edge('borderTopWidth') * sy, right: box.right - edge('borderRightWidth') * sx, bottom: box.bottom - edge('borderBottomWidth') * sy }
    if (x < inner.left || x > inner.right || y < inner.top || y > inner.bottom) return false
    return parts.some((part) => {
      const shadow = lengths(part)
      const band = (offset) => Math.max(0, offset + shadow.spread + shadow.blur)
      return x < inner.left + band(shadow.x) * sx || x > inner.right - band(-shadow.x) * sx || y < inner.top + band(shadow.y) * sy || y > inner.bottom - band(-shadow.y) * sy
    })
  }
  // Faded, filtered, masked or blended between it and what it covers.
  const faded = (element, owner) => {
    let opacity = 1
    for (let node = element; node && !node.contains(owner); node = node.parentElement) {
      const value = style(node)
      opacity *= Number(value.opacity)
      if (opacity < 0.9 || (value.mixBlendMode && value.mixBlendMode !== 'normal') || (value.maskImage && value.maskImage !== 'none') ||
        (value.webkitMaskImage && value.webkitMaskImage !== 'none') || /opacity\\(|blur\\(|url\\(|drop-shadow\\(/.test(value.filter || '')) return true
    }
    return false
  }
  const solid = (element, owner, x, y, part) => {
    if ((element === body && owner === root) || faded(element, owner)) return false
    if (element.localName === 'img' || insetBand(element, x, y) || pseudoHides(element, part)) return true
    const value = style(element)
    const box = element.getBoundingClientRect()
    const sx = box.width / (element.offsetWidth || box.width || 1) || 1, sy = box.height / (element.offsetHeight || box.height || 1) || 1
    const edge = (name) => parseFloat(value[name]) || 0
    const inner = { left: box.left + edge('borderLeftWidth') * sx, top: box.top + edge('borderTopWidth') * sy, right: box.right - edge('borderRightWidth') * sx, bottom: box.bottom - edge('borderBottomWidth') * sy }
    const sides = [['Left', x < inner.left], ['Top', y < inner.top], ['Right', x > inner.right], ['Bottom', y > inner.bottom]]
    if (sides.some(([side, on]) => on && /solid|double|groove|ridge|inset|outset/.test(value['border' + side + 'Style']) && opaque(value['border' + side + 'Color']))) return true
    const clip = layers(value.backgroundClip || 'border-box').pop()
    const area = clip === 'border-box' ? box : clip === 'padding-box' ? inner : clip === 'content-box'
      ? { left: inner.left + edge('paddingLeft') * sx, top: inner.top + edge('paddingTop') * sy, right: inner.right - edge('paddingRight') * sx, bottom: inner.bottom - edge('paddingBottom') * sy }
      : null
    if (!area || x < area.left || x > area.right || y < area.top || y > area.bottom) return false
    // A picture of its own may well be opaque there.
    if (opaque(value.backgroundColor) || /url\\(/.test(value.backgroundImage)) return true
    const sizes = layers(value.backgroundSize || 'auto')
    return layers(value.backgroundImage).some((layer, at) => opaqueGradient(layer) && /^auto( auto)?$/.test(sizes[at % sizes.length]))
  }
  const uncovered = (owner, part) => {
    // A box's own inset shadow and ::before and ::after paint over its background (not over an
    // <img>'s picture).
    const background = owner.localName !== 'img'
    if (background && pseudoHides(owner, part)) return false
    const around = decorations().filter((entry) => entry.element !== owner && !entry.element.contains(owner))
    const width = part.right - part.left, height = part.bottom - part.top
    const columns = Math.min(6, Math.max(1, Math.floor(width / (least * 2)))), rows = Math.min(6, Math.max(1, Math.floor(height / (least * 2))))
    for (let column = 0; column < columns; column++)
      for (let row = 0; row < rows; row++) {
        if (late()) return false
        const x = part.left + ((column + 0.5) * width) / columns, y = part.top + ((row + 0.5) * height) / rows
        if (around.some((entry) => decorates(entry, owner, part, x, y))) continue
        if (background && insetBand(owner, x, y)) continue
        const stack = doc.elementsFromPoint(x, y)
        const at = stack.indexOf(owner)
        if (at < 0) continue
        let hidden = false
        for (let index = 0; index < at && !hidden; index++) hidden = solid(stack[index], owner, x, y, part)
        if (!hidden) return true
      }
    return false
  }
  // Loaded <img>s drawn, with the part of each in view (the dark reader keeps the words over one).
  const loadedImages = new Map()
  // An <img> paints its picture in its content box as object-fit and object-position place it: sized
  // as the box (fill), or by the picture's own size (contain, cover, none, scale-down), known once
  // it loads (until then the box counts, as for any picture of unknown size). Once loaded, one that
  // paints 2×2 or less there, or is cut to that by what clips it, is a tracker.
  for (const img of doc.querySelectorAll('img[data-vp-image]')) {
    if (late()) break
    const id = Number(img.getAttribute('data-vp-image'))
    if (images.has(id)) continue
    const value = style(img)
    // Its picture's size as drawn (its stand-in's, which the reader sizes by a srcset candidate's
    // density), once loaded.
    const own = natural[id] ? (img.naturalWidth && img.naturalHeight ? [img.naturalWidth, img.naturalHeight] : natural[id]) : null
    const edge = (name) => parseFloat(value[name]) || 0
    const left = edge('borderLeftWidth') + edge('paddingLeft'), top = edge('borderTopWidth') + edge('paddingTop')
    const width = img.width, height = img.height
    let part = [left, top, left + width, top + height]
    const fit = value.objectFit || 'fill'
    const scale = !own ? 0 : fit === 'none' ? 1 : fit === 'cover' ? Math.max(width / own[0], height / own[1]) : fit === 'contain' ? Math.min(width / own[0], height / own[1]) : Math.min(1, width / own[0], height / own[1])
    // The picture's size there: the box's (fill), or from its own once known; then placed.
    const size = fit === 'fill' ? [width, height] : own ? [own[0] * scale, own[1] * scale] : null
    if (size) {
      const position = (value.objectPosition || '50% 50%').split(/\\s+(?![^(]*\\))/)
      const x = offset(position[0] || '50%', width - size[0]), y = offset(position[1] || '50%', height - size[1])
      if (x === null || y === null) continue
      part = [Math.max(left, left + x), Math.max(top, top + y), Math.min(left + width, left + x + size[0]), Math.min(top + height, top + y + size[1])]
    }
    const small = part[2] - part[0] <= 2 || part[3] - part[1] <= 2
    let state = small ? CLIPPED : drawn(img, skewed(img) ? img.getBoundingClientRect() : placed(img, part))
    if (state === DRAWN && !uncovered(img, seen)) state = CLIPPED
    if (state === DRAWN) images.add(id)
    else if (state === CLIPPED && own) trackers.add(id)
    if (state === DRAWN && own) loadedImages.set(img, seen)
  }
  // Where each element's fetched, loaded background pictures paint, on the page (the dark reader
  // keeps the words a picture covers as drawn).
  const pictures = new Map()
  // The numbered images an element's background clearly paints: each layer's painted area worked
  // out from its size, position, repeat, origin and clip, in the box's own pixels, then cut by the
  // element's ancestors and the page, and more than 2px each way. A size from the image's own
  // (auto, and cover or contain) is taken from its natural size once loaded; until then such a layer
  // counts by its whole painting area, as an unsized <img> counts by its box, and once loaded one
  // that paints 2×2 or less is a tracker. A layer whose size or place can't be told otherwise
  // (calc() of anything else, a fixed or text-clipped background, a scrolled local one, a blend
  // mode, an inline box broken across lines it doesn't tile, a turned or skewed box it isn't known
  // to fill) isn't fetched, nor is a size given 2px or less either way, one under an image fetched
  // or an opaque gradient, one that won't load, or any layer of a background that also holds an
  // image the reader can't paint (an image function, a data: picture of the mail's).
  const backgrounds = (element, value) => {
    const found = []
    if (!/image\\.volplane\\.invalid/.test(value.backgroundImage)) return found
    const box = element === body && style(root).backgroundImage === 'none' ? root : element
    const width = box.offsetWidth, height = box.offsetHeight
    if (!(width > 0 && height > 0)) return found
    const all = layers(value.backgroundImage)
    if (all.length > 20 || !all.every((layer) => token(layer) !== null || gradient(layer) || layer === 'none')) return found
    const list = (name, fallback) => layers(value[name] || fallback)
    const sizes = list('backgroundSize', 'auto'), xs = list('backgroundPositionX', '0%'), ys = list('backgroundPositionY', '0%'), repeats = list('backgroundRepeat', 'repeat')
    const origins = list('backgroundOrigin', 'padding-box'), clipped = list('backgroundClip', 'border-box'), attached = list('backgroundAttachment', 'scroll'), blends = list('backgroundBlendMode', 'normal')
    const edge = (name) => parseFloat(value[name]) || 0
    const border = [edge('borderLeftWidth'), edge('borderTopWidth'), edge('borderRightWidth'), edge('borderBottomWidth')]
    const padding = [edge('paddingLeft'), edge('paddingTop'), edge('paddingRight'), edge('paddingBottom')]
    // A box as [left, top, right, bottom] in the border box's own pixels.
    const area = (name) =>
      name === 'border-box' ? [0, 0, width, height]
        : name === 'padding-box' ? [border[0], border[1], width - border[2], height - border[3]]
          : name === 'content-box' ? [border[0] + padding[0], border[1] + padding[1], width - border[2] - padding[2], height - border[3] - padding[3]]
            : null
    const broken = value.display === 'inline' && box.getClientRects().length > 1
    const scrolled = box.scrollWidth > box.clientWidth + 1 || box.scrollHeight > box.clientHeight + 1
    let covered = false
    all.forEach((layer, at) => {
      if (covered) return
      const image = picture(layer)
      const id = image ? image.id : null
      if (id === null) {
        if (opaqueGradient(layer)) covered = true
        return
      }
      if (refused.has(id)) return
      const pick = (values) => values[at % values.length]
      const origin = area(pick(origins)), paint = area(pick(clipped))
      if (!origin || !paint || pick(attached) === 'fixed' || (pick(attached) === 'local' && scrolled) || pick(blends) !== 'normal') return
      const room = [origin[2] - origin[0], origin[3] - origin[1]]
      // Its size: given (one given 2px or less either way is a pixel, whatever the other), or from
      // the image's own (known once it loads, null until then).
      const own = natural[id] ? [natural[id][0] / image.density, natural[id][1] / image.density] : null
      const written = pick(sizes).split(/\\s+(?![^(]*\\))/)
      let size, intrinsic = false
      if (written[0] === 'cover' || written[0] === 'contain') {
        intrinsic = true
        const scale = own ? (written[0] === 'cover' ? Math.max : Math.min)(room[0] / own[0], room[1] / own[1]) : 0
        size = own ? [own[0] * scale, own[1] * scale] : [null, null]
      } else {
        const given = [written[0], written[1] || 'auto'].map((part, axis) => (part === 'auto' ? null : (offset(part, room[axis]) ?? NaN)))
        if (given.some(Number.isNaN) || given.some((side) => side !== null && side <= 2)) return
        intrinsic = given.includes(null)
        size = !intrinsic || !own ? given
          : given[0] === null && given[1] === null ? [own[0], own[1]]
            : given[0] === null ? [(given[1] * own[0]) / own[1], given[1]]
              : [given[0], (given[0] * own[1]) / own[0]]
      }
      // What it paints once loaded, at its own size, 2×2 or less: a tracker.
      const small = () => {
        if (intrinsic && own) trackers.add(id)
      }
      if (intrinsic && own && size.every((side) => side <= 2)) return small()
      // Each axis's repeat: repeat and round tile the whole area; space does only where two tiles fit
      // (one is placed by its position otherwise). Along an axis whose size isn't known yet, the
      // whole painting area.
      const repeat = pick(repeats).split(/\\s+/)
      const axes = repeat[0] === 'repeat-x' ? ['repeat', 'no-repeat'] : repeat[0] === 'repeat-y' ? ['no-repeat', 'repeat'] : [repeat[0], repeat[1] || repeat[0]]
      const painted = []
      let unplaced = false
      for (const axis of [0, 1]) {
        const low = paint[axis], high = paint[axis + 2]
        const tiled = axes[axis] === 'repeat' || axes[axis] === 'round' || (axes[axis] === 'space' && size[axis] !== null && Math.floor(room[axis] / size[axis]) >= 2)
        if (tiled || size[axis] === null) {
          if (!tiled) unplaced = true
          if (unplaced && broken) return
          painted.push(low, high)
          continue
        }
        if (broken) return
        const place = offset(pick(axis ? ys : xs), room[axis] - size[axis])
        if (place === null) return
        const start = origin[axis] + place
        painted.push(Math.max(low, start), Math.min(high, start + size[axis]))
      }
      const part = [painted[0], painted[2], painted[1], painted[3]]
      if (!(part[2] - part[0] > 2 && part[3] - part[1] > 2)) return small()
      let shown
      if (skewed(box)) {
        // Turned or skewed, only a layer known to paint the whole box is placed (by its bounds).
        if (unplaced) return
        if (part[0] > 0 || part[1] > 0 || part[2] < width || part[3] < height) return small()
        shown = box.getBoundingClientRect()
      } else shown = placed(box, part)
      let state = drawn(box, shown)
      if (state === DRAWN && !uncovered(box, seen)) state = CLIPPED
      if (state !== DRAWN) return state === CLIPPED ? small() : undefined
      found.push(id)
      covered = true
      // A translucent gradient above it (a veil the dark reader darkens) leaves the words on it to
      // be adapted.
      const veiled = all.slice(0, at).some((above) => gradient(above) && (above.match(/rgba?\\([^)]*\\)/g) || []).some((color) => alpha(color) >= 0.2))
      if (own && !veiled) pictures.set(element, [...(pictures.get(element) || []), seen])
    })
    return found
  }
  // Each element's background naming a numbered image, so the reader can paint it once loaded.
  const paints = []
  const paint = (element, value) => {
    if (paints.length < 2000 && named(value, []).length && element.hasAttribute('data-vp'))
      paints.push([Number(element.getAttribute('data-vp')), String(value).slice(0, 4000)])
  }
  // Elements whose background shows a fetched image on top, for the colour records.
  const pictured = new Set()
  for (let index = 0; index < elements.length && performance.now() - started <= budget; index++) {
    const element = elements[index]
    const value = style(element)
    const found = backgrounds(element, value)
    paint(element, value.backgroundImage)
    if (found.length) pictured.add(element)
    for (const id of found) images.add(id)
  }
  if (performance.now() - started > budget) partial = true
  if (!options.colors || partial) return { images: [...images], trackers: [...trackers], partial, elements: null, paints }
  // A gradient's colours other than rgb() (lab(), oklch(), color(), color-mix() and the rest) as
  // the sRGB colours Chromium paints them in, so the dark reader can adapt each.
  const srgb = (text) => {
    let out = '', at = 0
    const find = /\\b(?:lab|lch|oklab|oklch|color|hwb|hsla?|color-mix)\\(/gi
    for (let match = find.exec(text); match; match = find.exec(text)) {
      let depth = 1, end = find.lastIndex
      for (; end < text.length && depth; end++) {
        if (text[end] === '(') depth++
        else if (text[end] === ')') depth--
      }
      if (depth) return null
      const color = pack(text.slice(match.index, end))
      const a = color % 256, b = Math.floor(color / 256) % 256, g = Math.floor(color / 65536) % 256, r = Math.floor(color / 16777216)
      out += text.slice(at, match.index) + (a === 255 ? 'rgb(' + r + ', ' + g + ', ' + b + ')' : 'rgba(' + r + ', ' + g + ', ' + b + ', ' + Math.round((a / 255) * 1000) / 1000 + ')')
      at = find.lastIndex = end
    }
    return out + text.slice(at)
  }
  // Whether an element's own words lie over a loaded picture (a background's, or an <img> laid under
  // them): only words wholly over one keep the colours their sender drew for it (words partly on the
  // darkened page would be lost there). Each line of words counts by the part of it over pictures,
  // where hit-testing finds a picture the first thing painted under it (not a box with a
  // background, a gradient or a veil between).
  const range = doc.createRange()
  const intersection = (box, rect) => Math.max(0, Math.min(box.right, rect.right) - Math.max(box.left, rect.left)) * Math.max(0, Math.min(box.bottom, rect.bottom) - Math.max(box.top, rect.top))
  const underneath = (element, x, y) => {
    const stack = doc.elementsFromPoint(x, y)
    const at = stack.indexOf(element)
    if (at < 0) return false
    for (let index = at; index < stack.length; index++) {
      const node = stack[index]
      if (node.localName === 'img') return index > at && loadedImages.has(node)
      if ((pictures.get(node) || []).some((rect) => within(rect, x, y))) return true
      const value = style(node)
      if (alpha(value.backgroundColor) >= 0.2 || /gradient\\(/.test(value.backgroundImage)) return false
    }
    return false
  }
  // Whether an element's words lie over a loaded picture: every line of them, nine tenths of each
  // or more (over: the words keep their sender's colours), or some of them (partly).
  const overPicture = (element) => {
    const rects = [...[...pictures.values()].flat(), ...loadedImages.values()]
    if (!rects.length) return { over: false, partly: false }
    const outer = element.getBoundingClientRect()
    if (!rects.some((rect) => intersection(outer, rect) > 0)) return { over: false, partly: false }
    let lines = 0, every = true, partly = false
    for (let node = element.firstChild; node; node = node.nextSibling) {
      if (node.nodeType !== 3 || !/\\S/.test(node.data)) continue
      range.selectNodeContents(node)
      for (const box of range.getClientRects()) {
        const size = box.width * box.height
        if (!(size > 0)) continue
        lines++
        const inside = Math.min(size, rects.reduce((sum, rect) => sum + intersection(box, rect), 0))
        const pictured = inside > 0 && underneath(element, (box.left + box.right) / 2, (box.top + box.bottom) / 2)
        if (pictured) partly = true
        if (!(pictured && inside / size >= 0.9)) every = false
      }
    }
    return { over: lines > 0 && every, partly }
  }
  const dark = (color) => {
    const alpha = color % 256, b = Math.floor(color / 256) % 256, g = Math.floor(color / 65536) % 256, r = Math.floor(color / 16777216)
    return alpha > 127 && (299 * r + 587 * g + 114 * b) / 1000 < 60
  }
  const sides = ['Top', 'Right', 'Bottom', 'Left']
  const marked = new Map()
  const records = []
  // Drawn at all, from its own computed style and its parent's (document order: parents first).
  const showing = new Map()
  const record = (element, value, pseudoAt, parent, flags) => {
    const background = pack(value.backgroundColor)
    const picture = value.backgroundImage
    // A fetched image on top (1) and gradients (2), its gradients written with every image layer as
    // none (the reader paints the fetched ones over them) and every colour as sRGB; a background
    // with an image of any other kind gives none, and is kept as drawn.
    const parts = picture === 'none' ? [] : layers(picture)
    const gradients = parts.some((part) => /gradient\\(/.test(part)) && parts.every((part) => token(part) !== null || gradient(part) || part === 'none')
      ? srgb(parts.map((part) => (token(part) !== null ? 'none' : part)).join(', '))
      : null
    const image = (!pseudoAt && pictured.has(element) ? 1 : 0) | (parts.some((part) => /gradient\\(/.test(part)) ? 2 : 0)
    const borders = sides.map((side) => {
      const line = value['border' + side + 'Style']
      return line !== 'none' && line !== 'hidden' && parseFloat(value['border' + side + 'Width']) > 0 ? pack(value['border' + side + 'Color']) : -1
    })
    const stroke = parseFloat(value.webkitTextStrokeWidth) > 0 ? pack(value.webkitTextStrokeColor) : -1
    records.push([Number(element.getAttribute('data-vp')), parent, flags, pack(value.color), background, image, ...borders, element.localName === 'img' && !pseudoAt ? element.width : 0, pack(value.webkitTextFillColor || value.color), stroke, gradients && gradients.length <= 2000 ? gradients : null, pseudoAt])
    return background
  }
  for (const element of elements) {
    if (late()) break
    if (!element.hasAttribute('data-vp')) continue
    const value = style(element)
    let parent = -1
    for (let node = element.parentElement; node; node = node.parentElement) {
      const at = marked.get(node)
      if (at !== undefined) { parent = at; break }
    }
    const index = records.length
    marked.set(element, index)
    const tag = element.localName
    let flags = 0
    for (let node = element.firstChild; node; node = node.nextSibling)
      if (node.nodeType === 3 && /\\S/.test(node.data)) { flags |= 1; break }
    if (tag === 'a') flags |= 2
    if (tag === 'img') flags |= 4
    if (value.display === 'inline') flags |= 8
    if (element.hasAttribute('data-vp-quote')) flags |= 16
    if (flags & 1 && (pictures.size || loadedImages.size)) {
      const lying = overPicture(element)
      if (lying.over) flags |= 256
      else if (lying.partly) flags |= 1024
    }
    // A background drawn only through its text (background-clip: text): its colours are the text's.
    if (/\\btext\\b/.test(value.backgroundClip || '')) flags |= 512
    const own = value.display !== 'none' && value.visibility === 'visible' && value.opacity !== '0' && value.contentVisibility !== 'hidden'
    const shown = own && showing.get(element.parentElement) !== false
    showing.set(element, shown)
    if (shown) flags |= 128
    const background = record(element, value, 0, parent, flags)
    if (tag === 'a' || (dark(background) && ['td', 'th', 'div', 'span', 'table', 'p', 'center'].includes(tag) && element.getElementsByTagName('*').length <= 8 && !element.querySelector('img') && element.querySelectorAll('a').length === 1 && (element.textContent || '').trim().length <= 60))
      records[index][2] |= 32
    // Its ::before and ::after where generated: their own colours, under the element's.
    if (!pseudo) continue
    for (const [which, at] of [['::before', 1], ['::after', 2]]) {
      const box = view.getComputedStyle(element, which)
      if (!generated(box) || box.display === 'none') continue
      record(element, box, at, index, (/"/.test(box.content) ? 1 : 0) | (box.display === 'inline' ? 8 : 0) | (shown && box.visibility === 'visible' ? 128 : 0))
    }
  }
  return { images: [...images], trackers: [...trackers], partial, elements: partial ? null : records, paints }
}`

const MEASURE = `(html, width, minFit, scrollbar, maxHeight, scrollHeight, options, maxElements, budget) => new Promise((resolve) => {
  const frame = document.getElementById('frame')
  frame.style.colorScheme = options.dark ? 'dark' : 'light'
  frame.style.width = width + 'px'
  const inspect = ${INSPECT}
  frame.onload = () => {
    const doc = frame.contentDocument
    const view = frame.contentWindow
    const root = doc.documentElement, body = doc.body
    // The frame lays the body out at exactly the width asked for, whatever the host does.
    const steady = () => Math.abs(view.innerWidth - width) < 0.5
    const zoom = (element) => parseFloat(view.getComputedStyle(element).zoom) || 1
    const base = zoom(root)
    // The reader's fit, rewritten in its own layer at the start of its sheet as the frame will show
    // it, never on the document's elements (a rule could select by them).
    const sheet = doc.head && doc.head.querySelector('style')
    // As fitted() in src/renderer/mail-document.ts writes them.
    const fitAs = (value, mode) => {
      const scrolling = mode === 'wide' ? 'html{overflow-x:auto!important;overflow-y:hidden!important}html body{overflow:visible!important}'
        : mode === 'scroll' ? 'html{overflow-x:auto!important;overflow-y:scroll!important}html body{overflow:visible!important}' : ''
      if (sheet) sheet.textContent = sheet.textContent.replace(/@layer (vp[0-9a-f]+)\\{html\\{zoom:[^}]*\\}(?:html(?: body)?\\{[^}]*\\})*\\}\\/\\*fit\\*\\//, (_match, layer) =>
        '@layer ' + layer + '{html{zoom:' + value + '!important}' + scrolling + '}/*fit*/')
    }
    // A body that scrolls in its frame is laid out with the frame's scrollbar in place, as it shows.
    const mode = () => (options.scroll ? 'scroll' : sideways ? 'wide' : null)
    let fit = 1, sideways = false
    if (options.scroll) fitAs(base, 'scroll')
    if (body) {
      // In the frame's pixels: the root's scroll width already is (a body wider than the frame);
      // the body's own scroll width (content it clips) is in its zoomed pixels.
      const needed = () =>
        Math.max(root.scrollWidth, body.getBoundingClientRect().left + body.scrollWidth * zoom(root) * zoom(body))
      const over = () => needed() > root.clientWidth + 1
      for (let round = 0; round < 2 && over() && fit > minFit; round++) {
        fit = Math.max(minFit, (fit * root.clientWidth) / needed())
        fitAs(base * fit, mode())
      }
      if (over()) {
        sideways = true
        fitAs(base * fit, mode())
      }
    }
    // The root's scroll height is in the frame's pixels; the body's is in its own zoomed ones.
    const read = () => Math.ceil(Math.max(root.scrollHeight, body ? body.scrollHeight * zoom(root) * zoom(body) : 0))
    const all = doc.body ? doc.body.querySelectorAll('*') : []
    const boxes = []
    for (let i = 0; i < all.length && i < 20000; i++)
      if (view.getComputedStyle(all[i]).overflowY !== 'visible') boxes.push(all[i])
    const clip = (box) => box.scrollHeight - box.clientHeight
    const at = (height, list) => {
      frame.style.height = height + 'px'
      return list.map(clip)
    }
    const narrow = at(1, boxes)
    const short = read()
    const wide = at(100, boxes)
    // A box inside a collapsed box that clips is hidden whatever its size; a display:contents
    // element makes no box, so it hides nothing.
    const hidden = (box) => {
      for (let node = box.parentElement; node && node !== doc.body; node = node.parentElement)
        if (boxes.includes(node) && node.clientHeight === 0 && view.getComputedStyle(node).display !== 'contents')
          return true
      return false
    }
    const watched = boxes.filter((box, index) => narrow[index] > wide[index] + 1 && !hidden(box))
    let height = short
    if (watched.length) {
      const steps = []
      for (let value = 100; value <= 102400; value *= 2) steps.push(value)
      const seen = steps.map((value) => at(value, watched))
      const least = watched.map((_box, index) => Math.min(narrow[boxes.indexOf(watched[index])], ...seen.map((row) => row[index])))
      const excess = (row) => row.reduce((sum, more, index) => sum + Math.max(0, more - least[index]), 0)
      const fits = (value) => excess(at(value, watched)) === 0
      const first = seen.findIndex((row) => excess(row) === 0)
      if (fits(short)) height = short
      else if (first === -1) {
        // Nothing fits everywhere at once: the height that clips least.
        const totals = seen.map(excess)
        height = steps[totals.indexOf(Math.min(...totals))]
      } else {
        let low = first ? steps[first - 1] : short,
          high = steps[first]
        while (high - low > 1) {
          const middle = Math.floor((low + high) / 2)
          if (fits(middle)) high = middle
          else low = middle
        }
        height = high
      }
      // The height reported is the scroll height at the frame found, which can be taller; it is
      // checked too, moving up to the next doubling height that fits when it clips.
      const found = first !== -1 || fits(short)
      for (let round = 0; found && round < 6; round++) {
        frame.style.height = height + 'px'
        const total = Math.max(height, read())
        if (total === height) break
        if (fits(total)) {
          height = total
          break
        }
        // Nothing taller fits: the frame found stands.
        const step = steps.find((value, index) => value >= total && excess(seen[index]) === 0)
        if (step === undefined) break
        height = step
      }
      if (!found) {
        frame.style.height = height + 'px'
        height = Math.max(height, read())
      }
    }
    // What it draws, laid out at the height the frame will have: the height found, with room for
    // the scrollbar of a body that scrolls sideways; a body taller than a frame may be, in a frame
    // of the height the reader gives one that scrolls.
    frame.style.height = (height > maxHeight ? scrollHeight : sideways ? height + scrollbar : height) + 'px'
    let seen = { images: [], partial: true, elements: null }
    // A width that moved (it never should) fails the pass rather than report another layout.
    const held = steady()
    try {
      if (held) seen = inspect(doc, view, options, maxElements, budget)
    } catch {}
    const kept = held && steady()
    frame.style.height = '1px'
    // The document goes once read: the window holds no mail between passes.
    frame.onload = null
    frame.srcdoc = '<!doctype html><title></title>'
    resolve(kept ? { height: sideways ? height + scrollbar : height, fit, wide: sideways, ...seen } : { height: NaN })
  }
  frame.srcdoc = html
})`

export type MeasureOptions = {
  dark?: boolean
  colors?: boolean
  declared?: Declared
  sizes?: [number, number, number][]
  refused?: number[]
  // The body scrolls in its frame (laid out with the frame's scrollbar in place).
  scroll?: boolean
  // The screen the reader's window is on and its pixel density there (the display's scale times
  // the window's zoom): the measuring window takes both, so media rules on resolution, colour
  // gamut, dynamic range or the screen answer as in the reader's frame.
  screen?: { x: number; y: number; density: number }
}

// A colour as the window packed it (see INSPECT), or null for a value that isn't one.
const unpack = (value: unknown): Rgba | null => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) return null
  return {
    r: Math.floor(value / 16777216) % 256,
    g: Math.floor(value / 65536) % 256,
    b: Math.floor(value / 256) % 256,
    a: (value % 256) / 255
  }
}
// The window's records as elements, or null when any is malformed.
// Text that may stand in a stylesheet as a gradient: gradient functions of numbers, keywords and
// colours, nothing that loads or closes a rule.
const GRADIENT = /^(?:-webkit-)?(?:repeating-)?(?:linear|radial|conic)-gradient\([\w\s.,%()#+\-/]*\)$|^-webkit-gradient\([\w\s.,%()#+\-/]*\)$/
const gradientList = (value: string) =>
  value.length <= 4000 && /^[\w\s.,%()#+\-/]*$/.test(value) && /gradient\(/.test(value) && !/url\(|image-set|element\(|expression/i.test(value)
// The window's records as elements, or null when any is malformed.
function elements(records: unknown): MeasuredElement[] | null {
  if (!Array.isArray(records) || records.length > MAX_ELEMENTS * 3) return null
  const found: MeasuredElement[] = []
  for (const record of records) {
    if (!Array.isArray(record) || record.length !== 15) return null
    const [id, parent, flags, color, background, image, top, right, bottom, left, width, fill, stroke, gradient, pseudo] = record as unknown[]
    const colors = [unpack(color), unpack(background), unpack(fill)]
    const borders = [top, right, bottom, left].map((border) => (border === -1 ? null : unpack(border)))
    if (
      !Number.isInteger(id) ||
      !Number.isInteger(parent) ||
      (parent as number) < -1 ||
      (parent as number) >= found.length ||
      !Number.isInteger(flags) ||
      ![0, 1, 2, 3].includes(image as number) ||
      ![0, 1, 2].includes(pseudo as number) ||
      typeof width !== 'number' ||
      !Number.isFinite(width) ||
      colors.some((value) => !value) ||
      (stroke !== -1 && !unpack(stroke)) ||
      (gradient !== null && typeof gradient !== 'string') ||
      [top, right, bottom, left].some((border, side) => border !== -1 && !borders[side])
    )
      return null
    found.push({
      id: id as number,
      parent: parent as number,
      flags: flags as number,
      color: colors[0]!,
      background: colors[1]!,
      fill: colors[2]!,
      stroke: stroke === -1 ? null : unpack(stroke),
      image: image as number,
      gradient: typeof gradient === 'string' && gradientList(gradient) ? gradient : null,
      borders,
      width,
      pseudo: pseudo as 0 | 1 | 2
    })
  }
  return found
}
// Overrides grouped by what they set, for the reader to apply.
type Group = { ids: number[]; pseudo?: 1 | 2; color?: string; stroke?: string; background?: string; gradient?: string; borders?: (string | null)[] }
function groups(overrides: Override[]) {
  const byValue = new Map<string, Group>()
  for (const override of overrides) {
    const gradient = override.gradient && gradientList(override.gradient) ? override.gradient : undefined
    const group = {
      ...(override.pseudo ? { pseudo: override.pseudo as 1 | 2 } : {}),
      ...(override.color ? { color: hexColor(override.color) } : {}),
      ...(override.stroke ? { stroke: hexColor(override.stroke) } : {}),
      ...(override.background ? { background: hexColor(override.background) } : {}),
      ...(gradient ? { gradient } : {}),
      ...(override.borders ? { borders: override.borders.map((border) => (border ? hexColor(border) : null)) } : {})
    }
    if (Object.keys(group).filter((key) => key !== 'pseudo').length === 0) continue
    const key = JSON.stringify(group)
    const found = byValue.get(key)
    if (found) found.ids.push(override.id)
    else byValue.set(key, { ids: [override.id], ...group })
  }
  return [...byValue.values()]
}
// Each element background naming numbered images, as layers the reader can rebuild from its own
// parts: an image's number, a gradient, or none. A value with anything else (a data: image of the
// mail's) is left to the document as written.
function layers(value: string) {
  const parts: string[] = []
  let depth = 0,
    from = 0
  for (let at = 0; at < value.length; at++) {
    const char = value[at]
    if (char === '(') depth++
    else if (char === ')') depth--
    else if (char === ',' && depth === 0) {
      parts.push(value.slice(from, at))
      from = at + 1
    }
  }
  parts.push(value.slice(from))
  const found: (number | [number, number] | string)[] = []
  for (const part of parts.map((item) => item.trim())) {
    const token = /^url\("https:\/\/image\.volplane\.invalid\/(\d{1,3})"\)$/.exec(part)
    // The one candidate the reader wrote of an image-set(), with its density.
    const set = /^image-set\(url\("https:\/\/image\.volplane\.invalid\/(\d{1,3})"\) (\d{1,2}(?:\.\d{1,4})?)dppx\)$/.exec(part)
    if (token) found.push(Number(token[1]))
    else if (set && Number(set[2]) > 0) found.push([Number(set[1]), Number(set[2])])
    else if (part === 'none') found.push('none')
    else if (GRADIENT.test(part) && part.length <= 2000 && !/url\(/i.test(part)) found.push(part)
    else return null
  }
  return found.length && found.length <= 20 ? found : null
}
function paints(records: unknown) {
  if (!Array.isArray(records)) return []
  const found: { id: number; layers: (number | [number, number] | string)[] }[] = []
  for (const record of records.slice(0, 2000)) {
    if (!Array.isArray(record) || record.length !== 2) continue
    const [id, value] = record as unknown[]
    if (!Number.isInteger(id) || (id as number) < 0 || (id as number) > 100000 || typeof value !== 'string') continue
    const parts = layers(value)
    if (parts) found.push({ id: id as number, layers: parts })
  }
  return found
}

export function measureDocument(html: string, width: number, options: MeasureOptions = {}) {
  clearTimeout(idle)
  const task = queue.then(async () => {
    const target = await measurer()
    target.setContentSize(width, 200)
    if (options.screen) {
      const [x, y] = target.getPosition()
      if (x !== options.screen.x || y !== options.screen.y) target.setPosition(options.screen.x, options.screen.y)
      if (emulated !== options.screen.density) {
        target.webContents.enableDeviceEmulation({
          screenPosition: 'desktop',
          screenSize: { width: 0, height: 0 },
          viewPosition: { x: 0, y: 0 },
          deviceScaleFactor: options.screen.density,
          viewSize: { width: 0, height: 0 },
          scale: 1
        })
        emulated = options.screen.density
      }
    }
    type Pass = { height?: unknown; fit?: unknown; wide?: unknown; images?: unknown; trackers?: unknown; partial?: unknown; elements?: unknown; paints?: unknown } | null
    const pass = async (scroll: boolean) => {
      const script = {
        scroll,
        dark: !!options.dark,
        colors: !!options.dark && !!options.colors,
        sizes: Object.fromEntries((options.sizes ?? []).map(([number, width, height]) => [number, [width, height]])),
        refused: options.refused ?? []
      }
      const value = (await withTimeout(
        target.webContents.executeJavaScript(
          `(${MEASURE})(${JSON.stringify(html)}, ${Math.round(width)}, ${MIN_FIT}, ${SCROLLBAR}, ${MAX_HEIGHT}, ${SCROLL_HEIGHT}, ${JSON.stringify(script)}, ${MAX_ELEMENTS}, ${INSPECT_MS})`
        ),
        5000
      ).catch((error: unknown) => {
        if (window === target) closeMeasurer()
        throw error
      })) as Pass
      const height = Number(value?.height),
        fit = Number(value?.fit)
      // A height the page couldn't read fails the measurement: the reader then lets the body
      // scroll rather than guess a height that could cut it off.
      if (!Number.isFinite(height) || !(fit >= MIN_FIT && fit <= 1)) throw new Error('Measurement failed')
      return { value, height, fit, rounded: Math.max(Math.ceil(height), 1) }
    }
    // Only a pass laid out as the frame will show the body counts: one that finds the body must
    // scroll in its frame (or no longer must) is run again in that layout, its scrollbar in place
    // (or gone), and nothing the first found (images, colours) is reported.
    let scrolling = !!options.scroll
    let found = await pass(scrolling)
    if (found.rounded > MAX_HEIGHT !== scrolling) {
      // Laid out as it will be shown, whatever the second height (a body at the bound stays so).
      scrolling = found.rounded > MAX_HEIGHT
      found = await pass(scrolling)
    }
    const { value, fit, rounded } = found
    const numbers = (list: unknown) =>
      Array.isArray(list) ? [...new Set(list.filter((id): id is number => Number.isInteger(id) && id >= 0 && id <= 999))].slice(0, 1000) : []
    const images = numbers(value?.images)
    const trackers = numbers(value?.trackers).filter((id) => !images.includes(id))
    const measured = !!options.dark && !!options.colors && value?.partial !== true ? elements(value?.elements) : null
    const colors = measured
      ? (() => {
          const found = readerColors(measured, options.declared ?? { scheme: false, media: false, mediaBackground: false })
          return { mode: found.mode, groups: groups(found.overrides), darkened: found.darkened }
        })()
      : null
    return {
      height: Math.min(rounded, MAX_HEIGHT),
      fit,
      wide: value?.wide === true,
      scroll: scrolling,
      images,
      trackers,
      partial: value?.partial === true || !Array.isArray(value?.images),
      paints: paints(value?.paints),
      colors
    }
  })
  queue = task.catch(() => {})
  void queue.then(() => {
    clearTimeout(idle)
    idle = setTimeout(() => {
      closeMeasurer()
      onIdle()
    }, 20000)
  })
  return task
}

// Quit: closes the measuring window for good.
export function stopMeasurer() {
  stopped = true
  closeMeasurer()
}

export function closeMeasurer() {
  clearTimeout(idle)
  emulated = 0
  if (window && !window.isDestroyed()) window.destroy()
  window = null
  ready = null
}

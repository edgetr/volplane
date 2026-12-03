// Toasts float over the bottom of the window, where a conversation's reply bar docks too. The bar
// is sticky: in a long conversation it rests on the bottom edge, in a short one it sits wherever
// the conversation ends. A reply opened from it docks in its place, and the whole reply box is the
// bar then. The toasts read where it actually is and keep clear of it, through a CSS
// variable on the root (styles.css: Toasts). Ask AI is a column beside the reader, or a sheet over
// it, so it never meets the bar.

export type Span = { left: number; right: number }
export type Box = Span & { top: number; bottom: number }

const GAP = 8
// The toasts' resting distance from the bottom edge.
const TOAST_EDGE = 22
// One toast's height, so an empty stack already knows whether the next toast would collide.
const TOAST = 40
// The reader's reply bar, or the reply box docked in its place.
const BAR = '.reader .quick-reply, .reader > .composer'

// The toasts' bottom offset (px from the window's bottom edge) that keeps them off the bar, or
// nothing while they are clear of it where they rest.
export function dockOffsets(
  viewport: { height: number },
  bar: Box | null,
  toasts: (Span & { height: number }) | null
) {
  const offsets: { toastBottom?: number } = {}
  if (!bar || !toasts) return offsets
  if (toasts.left >= bar.right + GAP || toasts.right <= bar.left - GAP) return offsets
  const bottom = viewport.height - TOAST_EDGE
  const top = bottom - Math.max(toasts.height, TOAST)
  offsets.toastBottom =
    top < bar.bottom + GAP && bottom > bar.top - GAP ? viewport.height - bar.top + GAP : TOAST_EDGE
  return offsets
}

// The reader's least readable width (CSS px). App.tsx lays the list and the reader side by side
// only when the reader keeps it, and docks Ask AI beside the mail only while it still does.
export const READER_MIN = 480
// Ask AI's column (CSS px): this wide where the mail can spare it, narrowing to ASK_MIN first.
export const ASK_WIDTH = 420
export const ASK_MIN = 340

export type AskDock = { dock: 'column'; width: number } | { dock: 'sheet' }

// Where Ask AI goes, from the width the mail can spare: the window's width less the navigation
// and what the mail's layout needs (the list and READER_MIN side by side, else READER_MIN). Ask AI
// never changes that layout: it is a column of what is spare, up to ASK_WIDTH, and short of
// ASK_MIN a sheet over the reader. A pure function of the window, so it is decided once per
// change of it, never from anything it moves.
export function askDock(spare: number): AskDock {
  return spare >= ASK_MIN ? { dock: 'column', width: Math.min(ASK_WIDTH, Math.floor(spare)) } : { dock: 'sheet' }
}

export function startDocking() {
  const root = document.documentElement
  let bar: HTMLElement | null = null,
    toasts: HTMLElement | null = null
  const set = (name: string, value: number | undefined) => {
    const next = value === undefined ? '' : `${Math.round(value)}px`
    if (root.style.getPropertyValue(name) === next) return
    if (next) root.style.setProperty(name, next)
    else root.style.removeProperty(name)
  }
  const place = () => {
    const box = bar?.isConnected ? bar.getBoundingClientRect() : null
    const stack = box && toasts?.isConnected ? toasts.getBoundingClientRect() : null
    const offsets = dockOffsets(
      { height: innerHeight },
      box,
      stack && { left: stack.left, right: stack.right, height: toasts!.offsetHeight }
    )
    set('--toast-bottom', offsets.toastBottom)
  }
  // What moves the bar without scrolling: anything above it in the conversation changing size,
  // the reader resizing (window, Ask AI easing open, text size) and the toast stack growing.
  const sizes = new ResizeObserver(place)
  const watched = new Set<Element>()
  const watch = () => {
    bar = document.querySelector<HTMLElement>(BAR)
    toasts = document.querySelector<HTMLElement>('.toasts')
    const next = new Set<Element>()
    const reader = bar?.closest('.reader')
    if (reader) {
      next.add(reader)
      if (reader.parentElement) next.add(reader.parentElement)
      for (const child of reader.children) next.add(child)
    }
    if (toasts) next.add(toasts)
    for (const element of watched)
      if (!next.has(element)) {
        sizes.unobserve(element)
        watched.delete(element)
      }
    for (const element of next)
      if (!watched.has(element)) {
        sizes.observe(element)
        watched.add(element)
      }
  }
  // Ask AI opening or closing (its data-state) moves the toasts beside it.
  new MutationObserver(() => {
    watch()
    place()
  }).observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-state']
  })
  document.addEventListener('scroll', place, { capture: true, passive: true })
  // Entrances (the reader easing in, the bar rising) end where the bar really rests.
  document.addEventListener('animationend', place, true)
  addEventListener('resize', place)
  watch()
  place()
}

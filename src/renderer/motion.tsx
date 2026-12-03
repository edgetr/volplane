import { useLayoutEffect, useRef, type RefObject } from 'react'
import { isTyping } from '../shared/commands'
import type { ListItem } from './date-groups'
import { macKeys } from '../shared/keys'

// Motion that CSS cannot express on its own (docs/design/DESIGN.md, Motion): rows leaving and
// arriving, overlays leaving, sliding indicators, keycaps answering their shortcut and keyboard
// scrolling. Apart from scrolling, every effect here only animates transform and opacity after
// the final DOM is in place, so actions, focus and keyboard input never wait for it. Reduced
// motion and environments without the Web Animations API (tests) skip it entirely.

const reducedMotion = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
const animates = (element: Element) => typeof element.animate === 'function' && !reducedMotion()

const EASE_OUT = 'cubic-bezier(0.2, 0.8, 0.2, 1)'

// Last scroll position of every scrolled element, so a leaving copy shows what was on screen.
const scrolled = new WeakMap<Element, number>()

// Keyboard scrolling of a pane, eased like the native scroller (150 ms, in and out). A step taken
// while one is under way aims on from that one's target at full speed, so a held key scrolls
// steadily rather than in bursts.
const scrolls = new WeakMap<Element, { target: number; frame: number }>()
// Where the element is scrolling to: the end of a step still running, else where it is.
export const scrollAim = (element: HTMLElement) =>
  scrolls.get(element)?.target ?? element.scrollTop
export function scrollStep(element: HTMLElement, aim: (from: number) => number) {
  const running = scrolls.get(element)
  if (running) cancelAnimationFrame(running.frame)
  scrolls.delete(element)
  const start = element.scrollTop
  const max = Math.max(0, element.scrollHeight - element.clientHeight)
  const target = Math.round(Math.min(max, Math.max(0, aim(running?.target ?? start))))
  if (!animates(element) || target === start) {
    element.scrollTop = target
    return
  }
  const ease = running
    ? (t: number) => 1 - (1 - t) ** 2
    : (t: number) => (t < 0.5 ? 2 * t * t : 1 - (2 - 2 * t) ** 2 / 2)
  const began = performance.now()
  const step = { target, frame: 0 }
  const frame = (now: number) => {
    const progress = Math.min(1, (now - began) / 150)
    element.scrollTop = start + (target - start) * ease(progress)
    if (progress < 1) step.frame = requestAnimationFrame(frame)
    else scrolls.delete(element)
  }
  step.frame = requestAnimationFrame(frame)
  scrolls.set(element, step)
}

// A copy keeps the look of a field, never what was typed in it: a key typed into Settings and
// then closed must not outlive the form, even for the length of a fade. Password fields are
// not copied at all; an empty box of the same kind stands in for them.
function scrub(copy: Element) {
  if (copy instanceof HTMLInputElement) {
    if (copy.type === 'password') {
      const blank = document.createElement('input')
      blank.className = copy.className
      copy.replaceWith(blank)
      return
    }
    copy.removeAttribute('value')
    copy.value = ''
  } else if (copy instanceof HTMLTextAreaElement) {
    copy.textContent = ''
    copy.value = ''
  } else if (copy instanceof HTMLSelectElement) {
    for (const option of copy.options) option.removeAttribute('selected')
    copy.selectedIndex = -1
  } else if (copy.matches('[contenteditable]:not([contenteditable="false"])')) {
    copy.replaceChildren()
  }
}

// An inert copy of an element that React has removed. Identifying attributes are stripped so
// focus restoration, queries for an open dialog and row lookups never find it; inner roles
// stay, since menu items are styled by them.
export function ghostOf(source: HTMLElement) {
  const ghost = source.cloneNode(true) as HTMLElement
  const sources = [source, ...source.querySelectorAll('*')]
  const copies = [ghost, ...ghost.querySelectorAll('*')]
  copies.forEach((copy) => {
    for (const name of ['id', 'tabindex', 'data-thread', 'data-message', 'data-tip'])
      copy.removeAttribute(name)
    scrub(copy)
  })
  ghost.removeAttribute('role')
  ghost.classList.add('exit-ghost')
  ghost.setAttribute('aria-hidden', 'true')
  ghost.inert = true
  const restoreScroll = () =>
    sources.forEach((element, index) => {
      const top = scrolled.get(element)
      if (top) copies[index]!.scrollTop = top
    })
  return { ghost, restoreScroll }
}

const leave = (ghost: HTMLElement, keyframes: Keyframe[], duration: number) => {
  const done = () => ghost.remove()
  ghost
    .animate(keyframes, { duration, easing: 'ease-in', fill: 'forwards' })
    .finished.then(done, done)
}

// Dialogs, menus and toasts unmount at once, exactly as before; a copy of what left fades out
// in its place. Radix therefore restores focus and pointer events immediately, and a key
// pressed during the exit reaches the app instead of a closing dialog.
const EXITS: [string, Keyframe[]][] = [
  ['.dialog-overlay', [{ opacity: 1 }, { opacity: 0 }]],
  ['.dialog', [{ opacity: 1 }, { opacity: 0, translate: '0 4px', scale: '0.98' }]],
  ['.menu', [{ opacity: 1 }, { opacity: 0, scale: '0.97' }]],
  ['.toast', [{ opacity: 1 }, { opacity: 0, translate: '0 6px' }]]
]

export function startMotion() {
  document.addEventListener(
    'scroll',
    (event) => {
      if (event.target instanceof Element) scrolled.set(event.target, event.target.scrollTop)
    },
    { capture: true, passive: true }
  )
  new MutationObserver((records) => {
    if (!animates(document.body)) return
    // A dialog replacing another keeps one scrim; a menu that opened a dialog just goes.
    const overlayOpened = records.some((record) =>
      [...record.addedNodes].some(
        (node) => node instanceof HTMLElement && node.matches('.dialog-overlay')
      )
    )
    for (const record of records) {
      const parent = record.target
      if (!(parent instanceof HTMLElement) || !parent.isConnected) continue
      for (const node of record.removedNodes) {
        if (!(node instanceof HTMLElement) || node.isConnected) continue
        if (node.classList.contains('exit-ghost')) continue
        const exit = EXITS.find(([selector]) => node.matches(selector))
        if (!exit || (overlayOpened && !node.matches('.dialog'))) continue
        const { ghost, restoreScroll } = ghostOf(node)
        const next = record.nextSibling?.parentNode === parent ? record.nextSibling : null
        if (node.matches('.toast')) {
          // Toasts stack in flow; the copy leaves out of flow so the others never jump.
          const gap = 8
          ghost.style.position = 'absolute'
          ghost.style.width = 'max-content'
          ghost.style.bottom = `${next instanceof HTMLElement ? parent.offsetHeight - next.offsetTop + gap : 0}px`
          parent.insertBefore(ghost, next)
          ghost.style.left = `calc(50% - ${ghost.offsetWidth / 2}px)`
        } else parent.insertBefore(ghost, next)
        restoreScroll()
        leave(ghost, exit[1], node.matches('.dialog-overlay, .dialog') ? 120 : 110)
      }
    }
  }).observe(document.body, { childList: true, subtree: true })

  // Keycaps (kbd chips) depress while their shortcut is held. Plain keys typed into a field are
  // text, not shortcuts, so they leave the chips alone.
  const names: Record<string, string> = {
    ' ': 'Space',
    Enter: '↵',
    Escape: 'Esc',
    ArrowUp: '↑',
    ArrowDown: '↓',
    ArrowLeft: '←',
    ArrowRight: '→'
  }
  const release = () =>
    document.querySelectorAll<HTMLElement>('kbd[data-down]').forEach((cap) => {
      delete cap.dataset.down
    })
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.repeat || event.isComposing) return
      const keys = macKeys(event)
      if (isTyping(event.target) && !keys.metaKey && !keys.ctrlKey) return
      const named = names[event.key] ?? (event.key.length > 1 ? event.key : null)
      const key = named ?? event.key.toUpperCase()
      // Symbols are written as the character they produce, without the Shift that made it.
      const shift = event.shiftKey && (named !== null || /^[A-Z]$/.test(key)) ? '⇧' : ''
      const label = `${keys.ctrlKey ? '⌃' : ''}${keys.altKey ? '⌥' : ''}${shift}${keys.metaKey ? '⌘' : ''}${key}`
      document.querySelectorAll<HTMLElement>('kbd').forEach((cap) => {
        if ((cap.dataset.key ?? cap.textContent) === label) cap.dataset.down = ''
      })
    },
    true
  )
  window.addEventListener('keyup', release, true)
  window.addEventListener('blur', release)
}

// Rows leave and arrive. The list renders its final layout at once; items that stay glide from
// where they were (FLIP on transform), items that left fade out as copies in a layer under the
// list, and items that arrived from sync fade in. A view switch crossfades the list instead, a
// list mounting again (back from a conversation) fades in, and the first list of a launch
// staggers its first rows in once.
type Shown = { key: string; delta?: number; top?: number }
export const listItemKey = (item: ListItem<{ id: string }>) =>
  item.kind === 'header' ? `group:${item.key}` : item.row.id

// What changed between two layouts (item key → top offset), for the items rendered before
// (`was`) and now (`now`). Items that moved further than `reach` arrive instead of flying across.
export function listChanges(
  before: ReadonlyMap<string, number>,
  after: ReadonlyMap<string, number>,
  was: Iterable<string>,
  now: Iterable<string>,
  reach: number
) {
  const left: Shown[] = [],
    moved: Shown[] = [],
    arrived: Shown[] = []
  for (const key of was) if (!after.has(key)) left.push({ key, top: before.get(key) })
  for (const key of now) {
    const from = before.get(key),
      to = after.get(key)
    if (to === undefined) continue
    if (from === undefined || Math.abs(from - to) > reach) arrived.push({ key })
    else if (from !== to) moved.push({ key, delta: from - to })
  }
  return { left, moved, arrived }
}

// Bulk changes (a refresh, a long selection) just appear.
const MOST_CHANGES = 24
let entered = false

export function useListMotion(
  list: RefObject<HTMLElement | null>,
  layer: RefObject<HTMLElement | null>,
  items: readonly ListItem<{ id: string }>[],
  offsets: readonly number[],
  view: string,
  rowHeight: number
) {
  const last = useRef<{
    list: HTMLElement | null
    view: string
    rowHeight: number
    items: readonly unknown[]
    layout: Map<string, number>
    elements: Map<string, HTMLElement>
  } | null>(null)
  useLayoutEffect(() => {
    const element = list.current
    const before = last.current
    const layout =
      before && before.items === items && before.rowHeight === rowHeight
        ? before.layout
        : new Map(items.map((item, index) => [listItemKey(item), offsets[index]!]))
    const elements = new Map<string, HTMLElement>()
    element
      ?.querySelectorAll<HTMLElement>(':scope > [data-item]')
      .forEach((node) => elements.set(node.dataset.item!, node))
    last.current = { list: element, view, rowHeight, items, layout, elements }
    if (!element || !elements.size || !animates(element)) return
    if (!entered) {
      entered = true
      // About twelve rows step in, the rest of the first screen with the last of them.
      const fold = element.parentElement?.clientHeight || innerHeight
      let index = 0
      for (const [key, node] of elements) {
        if (layout.get(key)! > fold) break
        node.animate(
          [
            { opacity: 0, transform: 'translateY(6px)' },
            { opacity: 1, transform: 'none' }
          ],
          { duration: 150, delay: Math.min(index++, 11) * 12, easing: EASE_OUT, fill: 'backwards' }
        )
      }
      return
    }
    if (!before || before.list !== element || before.view !== view) {
      element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 140, easing: 'ease-out' })
      return
    }
    if (before.items === items || before.rowHeight !== rowHeight || !before.layout.size) return
    const { left, moved, arrived } = listChanges(
      before.layout,
      layout,
      before.elements.keys(),
      elements.keys(),
      element.parentElement?.clientHeight || innerHeight
    )
    if (left.length + arrived.length > MOST_CHANGES) return
    for (const { key, top } of left) {
      const source = before.elements.get(key)
      if (!source || !layer.current) continue
      const { ghost } = ghostOf(source)
      ghost.style.cssText += `position:absolute;left:0;right:0;top:${top}px;`
      layer.current.append(ghost)
      leave(
        ghost,
        [
          { opacity: 1, transform: 'none' },
          { opacity: 0, transform: 'translateX(-12px)' }
        ],
        140
      )
    }
    // Rows that stay wait a moment, so the leaving row reads before the gap closes.
    for (const { key, delta } of moved) {
      const node = elements.get(key)!
      // A row still gliding from the previous change continues from where it is.
      const running = node.getAnimations()
      const current = running.length
        ? new DOMMatrixReadOnly(getComputedStyle(node).transform).m42
        : 0
      running.forEach((animation) => animation.cancel())
      node.animate([{ transform: `translateY(${delta! + current}px)` }, { transform: 'none' }], {
        duration: 180,
        delay: left.length ? 40 : 0,
        easing: EASE_OUT,
        fill: 'backwards'
      })
    }
    for (const { key } of arrived)
      elements.get(key)!.animate(
        [
          { opacity: 0, transform: 'translateY(-4px)' },
          { opacity: 1, transform: 'none' }
        ],
        { duration: 160, delay: moved.length ? 60 : 0, easing: EASE_OUT, fill: 'backwards' }
      )
  })
}

// A tint or line under the active entry ([aria-current="page"]) of its parent, moved with
// transform. `axis` x scales a 1px line to the entry's text; y moves a pill sized to the entry.
export function Indicator({
  className,
  axis,
  watch
}: {
  className: string
  axis: 'x' | 'y'
  watch: string
}) {
  const ref = useRef<HTMLSpanElement>(null)
  const placed = useRef(false)
  // Where the indicator was last put, so a remeasure that finds nothing moved leaves a slide in
  // progress alone.
  const target = useRef('')
  const axisRef = useRef(axis)
  axisRef.current = axis
  // `slide` is for a change of active entry; geometry that moved under the same entry (text
  // size, window, zoom, fonts, entries relabelled) lands at once.
  const place = (slide: boolean) => {
    const indicator = ref.current
    const active = indicator?.parentElement?.querySelector<HTMLElement>('[aria-current="page"]')
    if (!indicator) return
    if (!active) {
      indicator.style.opacity = '0'
      placed.current = false
      target.current = ''
      return
    }
    let transform: string,
      width = '',
      height = ''
    if (axisRef.current === 'x') {
      const style = getComputedStyle(active)
      const inset = parseFloat(style.paddingLeft) || 0
      const line = active.offsetWidth - inset - (parseFloat(style.paddingRight) || 0)
      transform = `translate(${active.offsetLeft + inset}px, ${active.offsetTop + active.offsetHeight}px) scaleX(${line})`
    } else {
      width = `${active.offsetWidth}px`
      height = `${active.offsetHeight}px`
      transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`
    }
    const next = `${transform}|${width}|${height}`
    if (placed.current && next === target.current) return
    // The first placement, a reappearance and a moved layout land without sliding.
    const land = !placed.current || !slide
    if (land) indicator.style.transition = 'none'
    indicator.style.opacity = ''
    indicator.style.transform = transform
    indicator.style.width = width
    indicator.style.height = height
    target.current = next
    if (land) {
      void indicator.offsetWidth
      indicator.style.transition = ''
    }
    placed.current = true
  }
  const placeRef = useRef(place)
  placeRef.current = place
  useLayoutEffect(() => place(true), [watch, axis])
  useLayoutEffect(() => {
    const indicator = ref.current
    const parent = indicator?.parentElement
    if (!indicator || !parent) return
    const remeasure = () => placeRef.current(false)
    // The entries and their row resize with text size, zoom and the window; entries added,
    // removed or relabelled shift the others.
    const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(remeasure) : null
    const observeEntries = () => {
      if (!sizes) return
      sizes.disconnect()
      sizes.observe(parent)
      for (const child of parent.children) if (child !== indicator) sizes.observe(child)
    }
    observeEntries()
    const entries = new MutationObserver(() => {
      observeEntries()
      remeasure()
    })
    entries.observe(parent, { childList: true, subtree: true, characterData: true })
    addEventListener('resize', remeasure)
    document.fonts?.addEventListener?.('loadingdone', remeasure)
    return () => {
      sizes?.disconnect()
      entries.disconnect()
      removeEventListener('resize', remeasure)
      document.fonts?.removeEventListener?.('loadingdone', remeasure)
    }
  }, [])
  return <span ref={ref} className={className} aria-hidden="true" />
}

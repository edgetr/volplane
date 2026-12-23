import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Kbd } from './ui'

// Names icon-only controls on hover. Elements opt in with data-tip (label) and data-tip-kbd
// (binding, same format as Kbd), so the native title delay never decides whether an icon has a name.
// data-tip-detail adds a quieter line under the label (what a control is doing on its own).
// data-tip-press (Hint) also shows it on a click and on keyboard focus.
// data-tip-side="right" on a control or its container places the bubble beside stacked controls.
const SHOW_DELAY = 400
const WARM_WINDOW = 600
const EXIT = 120
const EDGE = 8
const GAP = 6

type Side = 'below' | 'above' | 'right'
type Shown = { label: string; binding: string; detail: string; rect: DOMRect; beside: boolean }

const anchorOf = (target: EventTarget | null) =>
  target instanceof Element ? target.closest<HTMLElement>('[data-tip]') : null

export function TooltipLayer() {
  const [shown, setShown] = useState<Shown | null>(null)
  const [open, setOpen] = useState(false)
  const [side, setSide] = useState<Side>('below')
  const bubble = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let anchor: HTMLElement | null = null
    // A click, key or scroll dismisses the control under the pointer until the pointer leaves it.
    let dismissed: HTMLElement | null = null
    // After a dismissal nothing shows until the pointer really moves. Chromium re-sends pointerover
    // at the last position when layout changes under a still pointer (a list scrolling, an overlay
    // closing), and that is not a hover.
    let pointer = { x: NaN, y: NaN }
    let still: typeof pointer | null = null
    let timer: number | undefined
    let exit: number | undefined
    let visible = false
    let lastVisible = -Infinity
    let observer: MutationObserver | undefined

    const read = (element: HTMLElement): Shown => ({
      label: element.dataset.tip ?? '',
      binding: element.dataset.tipKbd ?? '',
      detail: element.dataset.tipDetail ?? '',
      rect: element.getBoundingClientRect(),
      beside: element.closest<HTMLElement>('[data-tip-side]')?.dataset.tipSide === 'right'
    })
    // An open menu sits where the bubble would go, so its trigger needs no name meanwhile.
    const expanded = (element: HTMLElement) => element.getAttribute('aria-expanded') === 'true'
    const hide = () => {
      window.clearTimeout(timer)
      observer?.disconnect()
      anchor = null
      if (!visible) return
      visible = false
      lastVisible = Date.now()
      setOpen(false)
      window.clearTimeout(exit)
      exit = window.setTimeout(() => setShown(null), EXIT)
    }
    const show = () => {
      if (!anchor?.isConnected || expanded(anchor)) return hide()
      const next = read(anchor)
      if (!next.label) return hide()
      window.clearTimeout(exit)
      visible = true
      setShown(next)
      setOpen(true)
      // The bubble follows its control: gone when the control is removed, disabled or opens its menu.
      observer = new MutationObserver((records) => {
        if (!anchor) return
        if (!anchor.isConnected) return hide()
        for (const record of records) {
          if (record.type !== 'attributes' || record.target !== anchor) continue
          if (record.attributeName === 'disabled' || expanded(anchor)) return hide()
          const refreshed = read(anchor)
          return refreshed.label ? setShown(refreshed) : hide()
        }
      })
      observer.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['disabled', 'aria-expanded', 'data-tip', 'data-tip-kbd', 'data-tip-detail']
      })
    }
    // A key pressed while no bubble shows keeps the earlier dismissal.
    const dismiss = () => {
      dismissed = anchor ?? dismissed
      still = pointer
      hide()
    }
    const over = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return
      if (still) {
        if (event.clientX === still.x && event.clientY === still.y) return
        still = null
      }
      const next = anchorOf(event.target)
      if (next && next === dismissed) return
      dismissed = null
      if (next === anchor) return
      const warm = visible || Date.now() - lastVisible < WARM_WINDOW
      window.clearTimeout(timer)
      observer?.disconnect()
      if (!next) return hide()
      anchor = next
      if (warm) show()
      else timer = window.setTimeout(show, SHOW_DELAY)
    }
    // Moving within an element sends no pointerover, so the first real move after a dismissal
    // is handled as one.
    const move = (event: PointerEvent) => {
      if (still) over(event)
      pointer = { x: event.clientX, y: event.clientY }
    }
    const reveal = (element: HTMLElement) => {
      hide()
      dismissed = null
      still = null
      anchor = element
      show()
    }
    const press = (event: PointerEvent) => {
      pointer = { x: event.clientX, y: event.clientY }
      const next = anchorOf(event.target)
      if (next?.dataset.tipPress) reveal(next)
      else dismiss()
    }
    const focus = (event: FocusEvent) => {
      const next = anchorOf(event.target)
      if (next?.dataset.tipPress && next.matches(':focus-visible')) reveal(next)
    }
    const blurred = (event: FocusEvent) => {
      if (anchor && event.target === anchor && anchor.dataset.tipPress) hide()
    }
    const out = (event: PointerEvent) => {
      if (event.relatedTarget) return
      dismissed = null
      still = null
      hide()
    }
    window.addEventListener('pointerover', over)
    window.addEventListener('pointermove', move, true)
    window.addEventListener('pointerout', out)
    window.addEventListener('pointerdown', press, true)
    window.addEventListener('keydown', dismiss, true)
    window.addEventListener('wheel', dismiss, { capture: true, passive: true })
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('blur', dismiss)
    window.addEventListener('focusin', focus)
    window.addEventListener('focusout', blurred)
    return () => {
      window.clearTimeout(timer)
      window.clearTimeout(exit)
      observer?.disconnect()
      window.removeEventListener('pointerover', over)
      window.removeEventListener('pointermove', move, true)
      window.removeEventListener('pointerout', out)
      window.removeEventListener('pointerdown', press, true)
      window.removeEventListener('keydown', dismiss, true)
      window.removeEventListener('wheel', dismiss, true)
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('blur', dismiss)
      window.removeEventListener('focusin', focus)
      window.removeEventListener('focusout', blurred)
    }
  }, [])

  // Below the control and centred; above when the bottom edge has no room; kept inside the window.
  // A control asking for the right side gets it while the window has room there.
  useLayoutEffect(() => {
    const element = bubble.current
    if (!shown || !element) return
    const { offsetWidth: width, offsetHeight: height } = element
    const { rect } = shown
    if (shown.beside && rect.right + GAP + width <= window.innerWidth - EDGE) {
      const top = Math.max(
        EDGE,
        Math.min(rect.top + rect.height / 2 - height / 2, window.innerHeight - EDGE - height)
      )
      element.style.left = `${Math.round(rect.right + GAP)}px`
      element.style.top = `${Math.round(top)}px`
      setSide('right')
      return
    }
    const above =
      rect.bottom + GAP + height > window.innerHeight - EDGE && rect.top - GAP - height >= EDGE
    const left = Math.max(
      EDGE,
      Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - EDGE - width)
    )
    element.style.left = `${Math.round(left)}px`
    element.style.top = `${Math.round(above ? rect.top - GAP - height : rect.bottom + GAP)}px`
    setSide(above ? 'above' : 'below')
  }, [shown])

  if (!shown) return null
  return (
    <div
      ref={bubble}
      className={`tooltip${open ? ' open' : ''}`}
      data-side={side}
      aria-hidden="true"
    >
      {shown.detail ? (
        <span className="tooltip-text">
          <span>{shown.label}</span>
          <span className="tooltip-detail">{shown.detail}</span>
        </span>
      ) : (
        shown.label
      )}
      <Kbd binding={shown.binding} />
    </div>
  )
}

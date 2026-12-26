import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { TourStep } from './tour'
import { Kbd } from './ui'
import { escapeFor, layerOpen } from './layers'

// The one-time welcome: coach marks on the real Inbox (the step it shows is useTour's, tour.ts).
// Where each step points, read from the window as it is now.
function anchorOf(step: TourStep): Element | null {
  const selected = document.querySelector('.mail-row.selected')
  switch (step) {
    case 'move':
    case 'archive':
      return selected
    case 'undo':
      return [...document.querySelectorAll('.toasts .toast')].find((toast) => /Undo/.test(toast.textContent ?? '')) ?? null
    case 'reply':
      return document.querySelector('.quick-reply') ?? selected
    case 'palette':
      return document.querySelector('.sidebar-footer [data-command="palette"]') ?? document.querySelector('.topbar-right')
    case 'clean':
      return null
  }
}

// The card's place, where its arrow points along its edge (none without an anchor; down the left
// edge when the card is beside its anchor), and the anchor's box, which the spotlight rings.
type Place = { top: number; left: number; below: boolean; beside: boolean; arrow: number | null; spot: Box | null }
type Box = { top: number; left: number; width: number; height: number }
const GAP = 14
// The spotlight's room around what it rings.
const PAD = 4

// Where the card goes: under the anchor (or over it when there's no room below), its left edge
// with the anchor's, kept inside the window, its arrow at the anchor's middle; with no anchor,
// low in the middle. A step about a list row (`row`) keeps the rows around it readable: the card
// goes beside the row where there is room (over the reader), else under the row's far end, over
// the previews rather than the senders and subjects.
function place(anchor: Element | null, height: number, width: number, row = false): Place {
  const box = anchor?.getBoundingClientRect()
  let at: Place
  // With no anchor, or one laid out nowhere (hidden): low in the middle.
  if (!box || (!box.width && !box.height))
    at = { top: window.innerHeight - height - 96, left: (window.innerWidth - width) / 2, below: false, beside: false, arrow: null, spot: null }
  else {
    const spot = { top: box.top - PAD, left: box.left - PAD, width: box.width + PAD * 2, height: box.height + PAD * 2 }
    if (row && box.right + PAD + GAP + width <= window.innerWidth - 16) {
      const top = Math.min(Math.max(16, box.top - PAD), window.innerHeight - height - 16)
      at = {
        top,
        left: box.right + PAD + GAP,
        below: false,
        beside: true,
        arrow: Math.min(Math.max(18, box.top + box.height / 2 - top), height - 18),
        spot
      }
    } else {
      const below = box.bottom + PAD + GAP + height <= window.innerHeight - 16 || box.top - PAD - GAP - height < 16
      const left = row
        ? Math.max(16, Math.min(box.right, window.innerWidth - 16) - width - 24)
        : Math.min(Math.max(16, box.left + Math.min(48, box.width / 4)), window.innerWidth - width - 16)
      const middle = row ? left + width / 2 : box.left + Math.min(box.width / 2, 64)
      at = {
        top: below ? box.bottom + PAD + GAP : box.top - PAD - GAP - height,
        left,
        below,
        beside: false,
        arrow: Math.min(Math.max(18, middle - left), width - 18),
        spot
      }
    }
  }
  // Never over a toast (the Undo it may point at included): above them instead.
  const toasts = document.querySelector('.toasts')
  const band = toasts?.childElementCount ? toasts.getBoundingClientRect() : null
  if (band && band.height && at.top + height > band.top && at.top < band.bottom && at.left < band.right && at.left + width > band.left)
    at = { ...at, top: Math.max(16, band.top - GAP - height) }
  return at
}

export function Tour({
  step,
  steps,
  empty,
  readerShown,
  onSkip,
  onClean
}: {
  step: TourStep
  steps: TourStep[]
  empty: boolean
  // A conversation shows, so R replies to it.
  readerShown: boolean
  onSkip: () => void
  onClean: () => void
}) {
  const card = useRef<HTMLDivElement>(null)
  const [at, setAt] = useState<Place | null>(null)
  const [hidden, setHidden] = useState(false)
  // Follows its anchor as the window changes; out of the way while a menu, a dialog or the
  // composer is open (a reply R began is finished or closed first).
  useLayoutEffect(() => {
    const update = () => {
      const covered = layerOpen() || !!document.querySelector('[data-layer="composer"]')
      setHidden(covered)
      if (covered) return
      const next = place(
        anchorOf(step),
        card.current?.offsetHeight || 64,
        card.current?.offsetWidth || Math.min(320, window.innerWidth - 32),
        step === 'move' || step === 'archive'
      )
      setAt((previous) => (previous && JSON.stringify(previous) === JSON.stringify(next) ? previous : next))
    }
    update()
    const timer = setInterval(update, 150)
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      clearInterval(timer)
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [step])
  // Escape ends the tour, unless a menu, dialog, Ask AI or the composer takes it first (layers.ts).
  const skip = useRef(onSkip)
  skip.current = onSkip
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (card.current?.hidden || !escapeFor(event, 'tour')) return
      event.preventDefault()
      skip.current()
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [])
  const text: ReactNode =
    step === 'move' ? (
      <>Move through your mail with <Keys binding="J K" /> or the arrow keys.</>
    ) : step === 'archive' ? (
      <>Press <Keys binding="E" /> when you're done with a conversation. It leaves the Inbox.</>
    ) : step === 'undo' ? (
      <>Press <Keys binding="Z" /> to bring it back.</>
    ) : step === 'reply' ? (
      readerShown ? (
        <>Press <Keys binding="R" /> to reply. You write in the bar below the conversation.</>
      ) : (
        <>Open a conversation with <Keys binding="↵" />, then press <Keys binding="R" /> to reply.</>
      )
    ) : step === 'palette' ? (
      empty ? (
        <>Press <Keys binding="C" /> to write a message or <Keys binding="⌘K" /> to find any command.</>
      ) : (
        <>Press <Keys binding="⌘K" /> to find any command.</>
      )
    ) : (
      <>Archive everything before a date to start with a clean Inbox. You can undo it.</>
    )
  const shown = !hidden && !!at
  return (
    <>
    {/* What the step teaches, ringed, with the rest of the window dimmed around it. */}
    <div
      className="coach-spot"
      aria-hidden="true"
      hidden={!shown}
      data-empty={!at?.spot || undefined}
      style={at?.spot ? { top: at.spot.top, left: at.spot.left, width: at.spot.width, height: at.spot.height } : undefined}
    />
    <div
      ref={card}
      className="coach"
      data-layer="tour"
      data-step={step}
      data-below={at?.below || undefined}
      data-beside={at?.beside || undefined}
      role="status"
      aria-live="polite"
      hidden={!shown}
      style={at ? { top: at.top, left: at.left, ...(at.arrow === null ? {} : { '--arrow': `${at.arrow}px` }) } : undefined}
    >
      {at && at.arrow !== null && <span className="coach-arrow" aria-hidden="true" />}
      <p key={step}>{text}</p>
      <div className="coach-actions">
        <span className="coach-steps" aria-hidden="true">
          {steps.map((value) => (
            <i key={value} data-on={value === step || undefined} />
          ))}
        </span>
        {step === 'clean' ? (
          <>
            <button type="button" className="text-button" onClick={onSkip}>
              Not now
            </button>
            <button type="button" className="text-button accent" onClick={onClean}>
              Choose a date
            </button>
          </>
        ) : (
          <button type="button" className="text-button" onClick={onSkip}>
            Skip
            <Kbd binding="Esc" />
          </button>
        )}
      </div>
    </div>
    </>
  )
}

// The keys a step teaches, as keycaps (they sink while held, motion.tsx).
function Keys({ binding }: { binding: string }) {
  return (
    <span className="coach-keys">
      {binding.split(' ').map((key) => (
        <Kbd key={key} binding={key} cap />
      ))}
    </span>
  )
}

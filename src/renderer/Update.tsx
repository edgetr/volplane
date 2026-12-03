import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { UpdateState, UpdateStatus } from '../shared/updates'
import { DownloadIcon, UpdateReadyIcon } from './icons'
import { escapeFor } from './layers'

const HOVER_DELAY = 300
// How long the card waits for the pointer to cross from the button onto it, or back.
const LEAVE_DELAY = 200

export type UpdateActions = {
  check: () => Promise<UpdateStatus>
  download: () => Promise<UpdateStatus>
  install: () => Promise<UpdateStatus>
}
const bridgeActions: UpdateActions = {
  check: () => window.volplane.updateCheck({}),
  download: () => window.volplane.updateDownload({}),
  install: () => window.volplane.updateInstall({})
}
type Subscription = { events: number; reads: number }

// Volplane's own update as main last reported it (src/main/updates.ts). Only the main window
// follows it; a composer window gets null.
export function useUpdates(enabled: boolean) {
  const [status, setStatus] = useState<UpdateStatus | null>(null)
  const active = useRef<Subscription | null>(null)
  const refresh = useCallback(async () => {
    const subscription = active.current
    if (!subscription) return
    const events = subscription.events
    const read = ++subscription.reads
    const value = await window.volplane.updateStatus({})
    // A push received after the read began is newer than that read's snapshot.
    if (active.current === subscription && events === subscription.events && read === subscription.reads)
      setStatus(value)
  }, [])
  useEffect(() => {
    if (!enabled) return
    const subscription: Subscription = { events: 0, reads: 0 }
    active.current = subscription
    const stop = window.volplane.onUpdate((value) => {
      subscription.events++
      if (active.current === subscription) setStatus(value)
    })
    const sync = () => void refresh().catch(() => {})
    sync()
    window.addEventListener('focus', sync)
    return () => {
      active.current = null
      window.removeEventListener('focus', sync)
      stop()
    }
  }, [enabled, refresh])
  const run = useCallback(async (action: keyof UpdateActions) => {
    const subscription = active.current
    if (!subscription) throw new Error('Updates are unavailable in this window.')
    const events = subscription.events
    const reads = subscription.reads
    try {
      const value = await bridgeActions[action]()
      if (active.current === subscription && events === subscription.events && reads === subscription.reads)
        setStatus(value)
      return value
    } finally {
      // Reconcile after the action too: its last push may be missed while views change, and
      // its reply may predate a completed download. Main remains the sole update owner.
      if (active.current === subscription) await refresh().catch(() => {})
    }
  }, [refresh])
  const actions = useMemo<UpdateActions>(() => ({
    check: () => run('check'), download: () => run('download'), install: () => run('install')
  }), [run])
  return { status, ...actions, refresh }
}

// A version the user can act on: found, downloading, downloaded, or a download that failed.
const known = (status: UpdateStatus | null) => {
  const update = status?.update
  if (!update || update.state === 'idle') return null
  if (update.state === 'error')
    return update.version ? { ...update, version: update.version } : null
  return update
}
// The navigation toggle's dot while its labels are hidden: an update to download or restart into.
export const updateNoticed = (status: UpdateStatus | null) =>
  !!known(status)

// Where a restart into a downloaded update stands, as the navigation's card and Settings say it.
const restartState = (update: Extract<UpdateState, { state: 'ready' }>) =>
  update.waiting === 'sending' ? 'Sending…' : update.waiting === 'closing' ? 'Restarting…' : null

// The result Settings shows beside its update button.
export function updateResult(status: UpdateStatus) {
  const update = status.update
  if (status.checking) return 'Checking…'
  switch (update.state) {
    case 'available':
      return `${update.version} is available`
    case 'downloading':
      return `Downloading ${update.version}… ${update.percent}%`
    case 'ready':
      return restartState(update) ?? `${update.version} is ready to install`
    case 'error':
      return update.message
    case 'idle':
      return status.checkedAt ? 'Volplane is up to date' : null
  }
}

// What a click on an update control does now, in the navigation and in Settings alike: download the
// update found, or try a failed step again (main checks again when the check was what failed),
// and restart into a downloaded update. Nothing while it downloads or while the restart waits.
export function updateRun(update: UpdateState, actions: UpdateActions = bridgeActions): (() => Promise<UpdateStatus>) | null {
  if (update.state === 'ready')
    return update.waiting ? null : actions.install
  if (update.state === 'available' || update.state === 'error')
    return update.state === 'error' && update.retry === 'check' ? actions.check : actions.download
  return null
}

// The button beside the version in Settings: Check for Updates until a check finds an update,
// then the navigation control's own action. `run` is null while the button is disabled.
export function updateButton(status: UpdateStatus, actions: UpdateActions = bridgeActions) {
  const update = status.update
  switch (update.state) {
    case 'idle':
      return {
        label: 'Check for Updates',
        run: status.checking ? null : actions.check
      }
    case 'available':
    case 'downloading':
      return { label: 'Update', run: updateRun(update, actions) }
    case 'ready':
      return { label: 'Restart to Update', run: updateRun(update, actions) }
    case 'error':
      return { label: 'Try Again', run: status.checking ? null : updateRun(update, actions) }
  }
}

// The navigation's update control, at its foot, hidden while there is nothing to update. A click downloads
// the update, or restarts into it once downloaded; hovering or focusing it shows what is new. The
// pointer can move from the button onto that card and rest there to read it: leaving either
// waits a moment for the other, and leaving both closes it. Escape closes it before the navigation over the mail.
// The card is drawn over the whole window above the button, as the account menu is: the navigation
// clips what is wider than itself, and the mail list would cover the rest.
export function UpdateControl({ status, actions }: { status: UpdateStatus | null; actions?: UpdateActions }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState<{ left: number; bottom: number } | null>(null)
  const hover = useRef<ReturnType<typeof setTimeout>>(undefined)
  // Focus that a pointer press gave the button is not a keyboard visit.
  const pressed = useRef(false)
  const focused = useRef(false)
  const onCard = useRef(false)
  const id = useId()
  useEffect(() => () => clearTimeout(hover.current), [])
  useEffect(() => {
    onCard.current = false
    if (!open) return
    // Window capture, ahead of the navigation's own Escape, so one Escape closes only the card.
    const escape = (event: KeyboardEvent) => {
      if (!escapeFor(event, 'drawer')) return
      event.preventDefault()
      event.stopPropagation()
      clearTimeout(hover.current)
      setOpen(false)
    }
    window.addEventListener('keydown', escape, true)
    return () => window.removeEventListener('keydown', escape, true)
  }, [open])
  // At the button's left edge with its bottom just above it, kept inside the window, before the
  // first paint and then on every frame while open: the button moves without the window resizing
  // (the navigation collapsing, the version leaving the button). Held by its bottom, the card
  // grows upward when its state line changes; its CSS height cap keeps it on screen.
  const available = !!known(status)
  const shown = open && available
  useLayoutEffect(() => {
    if (!shown) {
      setPlace(null)
      return
    }
    let frame = 0
    const measure = () => {
      const trigger = button.current?.getBoundingClientRect()
      if (trigger) {
        const margin = 8
        const width = panel.current?.offsetWidth ?? 0
        const left = Math.max(margin, Math.min(trigger.left, innerWidth - width - margin))
        const bottom = Math.max(margin, innerHeight - trigger.top + 6)
        setPlace((value) => (value?.left === left && value.bottom === bottom ? value : { left, bottom }))
      }
      frame = requestAnimationFrame(measure)
    }
    measure()
    return () => cancelAnimationFrame(frame)
  }, [shown])
  // An update that went (a later check found none) closes its card, so a new one never opens unasked.
  useEffect(() => {
    if (!available) setOpen(false)
  }, [available])
  const update = known(status)
  if (!update) return null
  const label =
    update.state === 'ready'
      ? 'Restart to update'
      : update.state === 'downloading'
        ? `Downloading Volplane ${update.version}`
        : `Download Volplane ${update.version}`
  const state =
    update.state === 'downloading'
      ? `Downloading… ${update.percent}%`
      : update.state === 'ready'
        ? (restartState(update) ?? 'Restart to update')
        : update.state === 'error'
          ? update.message
          : null
  const run = updateRun(update, actions)
  const later = (value: boolean, delay: number) => {
    clearTimeout(hover.current)
    hover.current = setTimeout(() => setOpen(value), delay)
  }
  // The pointer left the button or the card: a card still to show never does, and a shown one
  // waits for the pointer to reach the other, unless keyboard focus holds it open.
  const leave = () => {
    if (!open) clearTimeout(hover.current)
    else if (!focused.current) later(false, LEAVE_DELAY)
  }
  return (
    <span className="update-control">
      <button
        ref={button}
        type="button"
        className="icon-button update-button"
        data-state={update.state}
        aria-label={label}
        aria-describedby={open ? id : undefined}
        onPointerEnter={(event) => {
          if (event.pointerType !== 'mouse') return
          if (open) clearTimeout(hover.current)
          else later(true, HOVER_DELAY)
        }}
        onPointerLeave={leave}
        onPointerDown={() => {
          pressed.current = true
        }}
        onFocus={() => {
          focused.current = !pressed.current
          pressed.current = false
          if (focused.current) setOpen(true)
        }}
        onBlur={() => {
          focused.current = false
          pressed.current = false
          // A press on the card moves focus to the navigation; the card stays while it is read.
          if (onCard.current) return
          clearTimeout(hover.current)
          setOpen(false)
        }}
        onClick={() => void run?.().catch(() => {})}
      >
        {update.state === 'downloading' ? (
          <ProgressRing percent={update.percent} />
        ) : update.state === 'ready' ? (
          <UpdateReadyIcon />
        ) : (
          <>
            <DownloadIcon />
            <span className="update-version">{update.version}</span>
          </>
        )}
      </button>
      {open && createPortal(
        <div
          ref={panel}
          className="update-card"
          role="tooltip"
          id={id}
          style={{ left: place?.left ?? 0, bottom: place?.bottom ?? 0, visibility: place ? undefined : 'hidden' }}
          onPointerEnter={() => {
            onCard.current = true
            clearTimeout(hover.current)
          }}
          onPointerLeave={() => {
            onCard.current = false
            leave()
          }}
        >
          <strong>Volplane {update.version}</strong>
          {update.notes.length > 0 && (
            <ul>
              {update.notes.map((note, index) => (
                <li key={index}>{note}</li>
              ))}
            </ul>
          )}
          {state && (
            <span className={update.state === 'error' ? 'update-card-error' : 'update-card-state'}>
              {state}
            </span>
          )}
        </div>,
        document.body
      )}
    </span>
  )
}
function ProgressRing({ percent }: { percent: number }) {
  const radius = 7
  const length = 2 * Math.PI * radius
  return (
    <svg className="update-ring" width={16} height={16} viewBox="0 0 18 18" aria-hidden="true">
      <circle cx={9} cy={9} r={radius} />
      <circle
        cx={9}
        cy={9}
        r={radius}
        strokeDasharray={length}
        strokeDashoffset={length * (1 - percent / 100)}
      />
    </svg>
  )
}

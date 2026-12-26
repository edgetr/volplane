import { chordLabel } from '../shared/keys'
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type KeyboardEvent,
  type ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import { ChevronDownIcon, QuestionIcon } from './icons'
import { thisDevice } from '../shared/platform'

// A shortcut's keys: flat chips in menus, buttons and the palette; with `cap`, the signature keycap
// (the welcome's coach marks, the Keyboard shortcuts sheet; toasts draw theirs as keycaps too).
export function Kbd({ binding, cap = false }: { binding: string; cap?: boolean }) {
  if (!binding) return null
  return (
    <span className={cap ? 'kbd keycap' : 'kbd'} aria-hidden="true">
      {binding
        .split(' / ')
        .flatMap((alternative) => alternative.split(' '))
        .map((key, index) => (
          // data-key keeps the chord as bindings write it, which the pressed-key motion matches.
          <kbd key={index} data-key={key}>
            {chordLabel(key)}
          </kbd>
        ))}
    </span>
  )
}

// Spread onto a control to name it on hover (see TooltipLayer).
export const tip = (label: string, binding = '', detail = '') => ({
  'data-tip': label,
  'data-tip-kbd': binding || undefined,
  'data-tip-detail': detail || undefined
})

export function IconButton({
  label,
  binding = '',
  children,
  className = '',
  ...props
}: {
  label: string
  binding?: string
  children: ReactNode
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={`icon-button ${className}`}
      aria-label={label}
      {...tip(label, binding)}
      {...props}
    >
      {children}
    </button>
  )
}

// A secondary explanation, kept off the page: a small question mark beside what it explains, whose
// tooltip shows on hover, on a click and on keyboard focus.
export function Hint({ text }: { text: string }) {
  return (
    <button type="button" className="hint" aria-label={text} data-tip-press="true" {...tip(text)}>
      <QuestionIcon size={14} />
    </button>
  )
}

const MenuContext = createContext<() => void>(() => {})
const ITEMS =
  '[role="menuitem"]:not([disabled]), [role="menuitemradio"]:not([disabled]), [role="menuitemcheckbox"]:not([disabled])'
// Closes the menu a custom item sits in (MenuItem closes it on select by itself).
export const useMenuClose = () => useContext(MenuContext)

// Shared by Menu and ContextMenu: focus the first (or checked) item, Escape and Tab close,
// arrows and Home/End move focus, and a pointer outside the panel dismisses it.
function useMenuPanel(open: boolean, close: () => void, dismiss: (target: Node) => void) {
  const panel = useRef<HTMLDivElement>(null)
  const latest = useRef({ close, dismiss })
  latest.current = { close, dismiss }
  useEffect(() => {
    if (!open) return
    const items = panel.current?.querySelectorAll<HTMLButtonElement>(ITEMS)
    ;(
      [...(items ?? [])].find((item) => item.getAttribute('aria-checked') === 'true') ??
      items?.[0] ??
      panel.current
    )?.focus()
    // Window capture runs before dialog-level Escape handlers, so only the menu closes.
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      latest.current.close()
    }
    window.addEventListener('keydown', escape, true)
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !panel.current?.contains(event.target))
        latest.current.dismiss(event.target)
    }
    document.addEventListener('pointerdown', outside)
    return () => {
      document.removeEventListener('pointerdown', outside)
      window.removeEventListener('keydown', escape, true)
    }
  }, [open])
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return
    const items = [...(panel.current?.querySelectorAll<HTMLButtonElement>(ITEMS) ?? [])]
    const index = items.indexOf(document.activeElement as HTMLButtonElement)
    if (event.key === 'Tab') {
      event.preventDefault()
      event.stopPropagation()
      latest.current.close()
    } else if (event.key === 'Home' || event.key === 'End') {
      // Native scrolling alone can leave Enter targeting an item outside the viewport.
      event.preventDefault()
      event.stopPropagation()
      items.at(event.key === 'Home' ? 0 : -1)?.focus()
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      const step = event.key === 'ArrowDown' ? 1 : -1
      items[(index + step + items.length) % items.length]?.focus()
    }
  }
  return { panel, keyDown }
}

export function Menu({
  label,
  trigger,
  children,
  align = 'end',
  placement = 'below',
  triggerClassName = 'icon-button',
  triggerLabel = label,
  disabled,
  panelClassName = '',
  triggerTip,
  portal = false
}: {
  label: string
  trigger: ReactNode
  children: ReactNode
  align?: 'start' | 'end'
  placement?: 'below' | 'above'
  triggerClassName?: string
  triggerLabel?: string
  disabled?: boolean
  panelClassName?: string
  // A hover name for a trigger that is not an icon button (an icon button always has one).
  triggerTip?: string
  // Drawn over the whole window at its trigger, for a trigger inside a box that clips what is
  // wider than itself (the navigation). Never inside a dialog, whose focus trap it would leave.
  portal?: boolean
}) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null)
  const close = () => {
    setOpen(false)
    button.current?.focus()
  }
  const { panel, keyDown } = useMenuPanel(open, close, (target) => {
    if (!button.current?.contains(target)) setOpen(false)
  })
  // Position before paint. Keep the panel focusable during measurement, since React can flush
  // useMenuPanel's focus effect before committing the measured position.
  useLayoutEffect(() => {
    if (!open || !portal) return
    const measure = () => {
      const trigger = button.current?.getBoundingClientRect()
      const width = panel.current?.offsetWidth ?? 0
      const height = panel.current?.offsetHeight ?? 0
      if (!trigger) return
      const margin = 8
      const left = align === 'start' ? trigger.left : trigger.right - width
      const top = placement === 'below' ? trigger.bottom + 6 : trigger.top - 6 - height
      setPlace({
        left: Math.max(margin, Math.min(left, innerWidth - width - margin)),
        top: Math.max(margin, Math.min(top, innerHeight - height - margin))
      })
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [open, portal, align, placement])
  const menu = open && (
    <div
      ref={panel}
      role="menu"
      aria-label={label}
      className={`menu menu-${align} menu-${placement} ${portal ? 'menu-portal' : ''} ${panelClassName}`}
      style={portal ? { left: place?.left ?? 0, top: place?.top ?? 0 } : undefined}
      onKeyDown={keyDown}
    >
      <MenuContext.Provider value={close}>{children}</MenuContext.Provider>
    </div>
  )
  return (
    <div className="menu-anchor">
      <button
        ref={button}
        type="button"
        className={triggerClassName}
        aria-label={triggerLabel}
        {...(triggerClassName === 'icon-button' || triggerTip ? tip(triggerTip ?? label) : {})}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
      >
        {trigger}
      </button>
      {portal && menu ? createPortal(menu, document.body) : menu}
    </div>
  )
}

// A Menu opened at the pointer (right-click) or under an element (⇧F10, the Menu key).
// It flips to stay on screen; scrolling, resizing or leaving the window dismisses it.
// Inside a modal dialog it renders in that dialog (`container`), because the dialog traps
// focus and pointer events; the dialog's transform makes its position relative to the dialog.
export function ContextMenu({
  label,
  anchor,
  onClose,
  container,
  children
}: {
  label: string
  anchor: { x: number; y: number; above?: number }
  onClose: (restoreFocus: boolean) => void
  container?: HTMLElement | null
  children: ReactNode
}) {
  const close = () => onClose(true)
  const { panel, keyDown } = useMenuPanel(true, close, () => onClose(false))
  const [position, setPosition] = useState<{
    left: number
    top: number
    transformOrigin: string
  } | null>(null)
  // Measured and moved before the first paint.
  useLayoutEffect(() => {
    const box = panel.current?.getBoundingClientRect()
    if (!box) return
    const margin = 8
    const bounds = container?.getBoundingClientRect()
    const edge = {
      left: bounds?.left ?? 0,
      top: bounds?.top ?? 0,
      right: bounds?.right ?? innerWidth,
      bottom: bounds?.bottom ?? innerHeight
    }
    const left = Math.max(
      edge.left + margin,
      anchor.x + box.width > edge.right - margin ? anchor.x - box.width : anchor.x
    )
    const top =
      anchor.y + box.height > edge.bottom - margin
        ? Math.max(edge.top + margin, (anchor.above ?? anchor.y) - box.height)
        : anchor.y
    // The panel pops from the corner at the pointer, whichever way it flipped.
    const transformOrigin = `${left < anchor.x ? 'right' : 'left'} ${top < anchor.y ? 'bottom' : 'top'}`
    setPosition(
      container
        ? {
            left: left - edge.left + container.scrollLeft,
            top: top - edge.top + container.scrollTop,
            transformOrigin
          }
        : { left, top, transformOrigin }
    )
  }, [anchor.x, anchor.y, anchor.above, container])
  const dismiss = useRef(onClose)
  dismiss.current = onClose
  useEffect(() => {
    const leave = () => dismiss.current(false)
    const wheel = (event: WheelEvent) => {
      if (!(event.target instanceof Node && panel.current?.contains(event.target))) leave()
    }
    window.addEventListener('resize', leave)
    window.addEventListener('blur', leave)
    window.addEventListener('wheel', wheel, { passive: true })
    return () => {
      window.removeEventListener('resize', leave)
      window.removeEventListener('blur', leave)
      window.removeEventListener('wheel', wheel)
    }
  }, [])
  return createPortal(
    <div
      ref={panel}
      role="menu"
      aria-label={label}
      tabIndex={-1}
      className="menu context-menu"
      style={position ?? (container ? { left: 0, top: 0 } : { left: anchor.x, top: anchor.y })}
      onKeyDown={keyDown}
      onContextMenu={(event) => event.preventDefault()}
    >
      <MenuContext.Provider value={close}>{children}</MenuContext.Provider>
    </div>,
    container ?? document.body
  )
}

export const MenuSeparator = () => <div role="separator" />

export function MenuItem({
  onSelect,
  disabled,
  binding = '',
  checked,
  danger,
  children
}: {
  onSelect: () => void
  disabled?: boolean
  binding?: string
  checked?: boolean
  // Drawn in the danger colour (Remove).
  danger?: boolean
  children: ReactNode
}) {
  const close = useContext(MenuContext)
  return (
    <button
      type="button"
      role={checked === undefined ? 'menuitem' : 'menuitemradio'}
      aria-checked={checked}
      className={danger ? 'danger' : undefined}
      disabled={disabled}
      onClick={() => {
        close()
        onSelect()
      }}
    >
      <span>{children}</span>
      <Kbd binding={binding} />
    </button>
  )
}

export function SelectMenu<T extends string | number>({
  label,
  value,
  options,
  onChange,
  disabled
}: {
  label: string
  value: T
  options: readonly (readonly [T, string])[]
  onChange: (value: T) => void
  disabled?: boolean
}) {
  const current = options.find(([option]) => option === value)?.[1] ?? ''
  return (
    <Menu
      label={label}
      triggerLabel={`${label}: ${current}`}
      triggerClassName="select-button"
      disabled={disabled}
      trigger={
        <>
          <span>{current}</span>
          <ChevronDownIcon size={14} />
        </>
      }
    >
      {options.map(([option, text]) => (
        <MenuItem key={String(option)} checked={option === value} onSelect={() => onChange(option)}>
          {text}
        </MenuItem>
      ))}
    </Menu>
  )
}

export function Segmented<T extends string | number>({
  label,
  value,
  options,
  onChange
}: {
  label: string
  value: T
  options: readonly (readonly [T, string])[]
  onChange: (value: T) => void
}) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map(([option, text]) => (
        <button
          key={String(option)}
          type="button"
          aria-pressed={option === value}
          onClick={() => onChange(option)}
        >
          {text}
        </button>
      ))}
    </div>
  )
}

export function previewText(snippet: string) {
  // Gmail occasionally starts a generated snippet with stylesheet content; the body stays readable.
  return /^\s*(?:@import\b|<style\b|\/\*)/i.test(snippet) ? '' : snippet
}

// The one mail date format: today is the time, this year the month and day, other years add
// the year. withTime keeps the time on other days too (message headers and a conversation's
// messages, so two from one day stay apart).
export function mailDate(date: number, withTime = false, now = Date.now()) {
  const value = new Date(date),
    current = new Date(now)
  const time = { hour: 'numeric', minute: '2-digit' } as const
  if (value.toDateString() === current.toDateString())
    return new Intl.DateTimeFormat(undefined, time).format(value)
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    ...(value.getFullYear() === current.getFullYear() ? {} : { year: 'numeric' }),
    ...(withTime ? time : {})
  }).format(value)
}
export const shortDate = (date: number) => mailDate(date)
// A list row's date under the list's date sections (Today, Yesterday, Last 7 days…): the section
// names the day, so today's and yesterday's rows show the time and the last week's the weekday;
// older rows, and every row of a list without sections, show the date as mailDate does.
export function rowDate(date: number, sections: boolean, now = Date.now()) {
  if (!sections) return mailDate(date, false, now)
  const value = new Date(date),
    current = new Date(now)
  const day = (at: Date) => Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()) / 86_400_000
  const days = day(current) - day(value)
  if (days <= 1) return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(value)
  if (days < 7) return new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(value)
  return mailDate(date, false, now)
}
// A count as the navigation and the tabs show it: exact to 999, then 1.2k, 14k, 1.2M (rounded
// down, so it never overstates). exactCount is the whole number with its digits grouped, for a
// tooltip or a place with room.
export function compactCount(value: number) {
  if (value < 1000) return String(value)
  const [unit, size] = value < 1_000_000 ? (['k', 1000] as const) : (['M', 1_000_000] as const)
  const scaled = value / size
  return `${scaled < 10 ? String(Math.floor(scaled * 10) / 10) : String(Math.floor(scaled))}${unit}`
}
export const exactCount = (value: number) => value.toLocaleString()
// When a reminder is due, as the Reminders view's rows show it: the time today, Tomorrow, the
// weekday within a week, else the date; Someday without a time, Overdue once missed.
export function dueDate(at: number | null, overdue: boolean, now = Date.now()) {
  if (overdue) return 'Overdue'
  if (at === null) return 'Someday'
  const day = (value: number) => new Date(value).setHours(0, 0, 0, 0)
  const days = Math.round((day(at) - day(now)) / 86_400_000)
  if (days <= 0) return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(at)
  if (days === 1) return 'Tomorrow'
  if (days < 7) return new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(at)
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(at)
}

// Work under way.
export function Spinner() {
  return (
    <svg className="ai-spinner" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
      <circle cx="6" cy="6" r="4.5" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="1.6" />
      <path d="M6 1.5a4.5 4.5 0 0 1 4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

export function displaySender(from: string) {
  return (
    from
      .replace(/<[^>]*>/g, '')
      .trim()
      .replace(/^"|"$/g, '')
      .trim() || from
  )
}

export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : 'Volplane could not complete this action.'

// Google's Sign in with Google branding (light theme): standard-colour G on white, fixed text.
// https://developers.google.com/identity/branding-guidelines
export function GoogleSignIn({ disabled, onClick, ref }: { disabled?: boolean; onClick: () => void; ref?: React.Ref<HTMLButtonElement> }) {
  return (
    <button ref={ref} type="button" className="google-sign-in" disabled={disabled} onClick={onClick}>
      <svg viewBox="0 0 48 48" width="20" height="20" aria-hidden="true">
        <path
          fill="#EA4335"
          d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
        />
        <path
          fill="#4285F4"
          d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
        />
        <path
          fill="#FBBC05"
          d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
        />
        <path
          fill="#34A853"
          d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
        />
      </svg>
      <span>Sign in with Google</span>
    </button>
  )
}
// Said before the browser opens, per Google's in-product disclosure rule.
export const googleAccess = () =>
  `Volplane reads, sends and organizes your Gmail directly from ${thisDevice()}.`

export const googleSignInHint =
  'If Google says Volplane is unverified, continue only if you trust it. Choose Advanced, then Go to Volplane (unsafe).'

// Whether FileVault, which protects the mail Volplane keeps with the login password, is on. Read again
// when the window regains focus, as it does on coming back from System Settings.
export function useFileVault(enabled: boolean) {
  const [state, setState] = useState<'on' | 'off' | 'unknown'>('unknown')
  useEffect(() => {
    if (!enabled) return
    let active = true
    const read = () =>
      void Promise.resolve()
        .then(() => window.volplane.diskEncryption({}))
        .then((value) => {
          if (active) setState(value.state)
        })
        .catch(() => {})
    read()
    window.addEventListener('focus', read)
    return () => {
      active = false
      window.removeEventListener('focus', read)
    }
  }, [enabled])
  return state
}
export const FILEVAULT_OFF =
  'FileVault is off. Turn it on to protect the mail Volplane keeps with your login password.'
export function OpenFileVault({ className }: { className?: string }) {
  return (
    <button
      type="button"
      className={className}
      onClick={() => void window.volplane.openFileVault({}).catch(() => {})}
    >
      Open FileVault Settings
    </button>
  )
}

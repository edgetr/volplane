import type { ReactNode } from 'react'
import { SidebarIcon } from './icons'
import { listKeys } from './list-keys'
import { Kbd, compactCount, exactCount, tip } from './ui'

export type NavEntry = {
  id: string
  label: string
  icon?: ReactNode
  binding?: string
  count?: number
  active?: boolean
  disabled?: boolean
  // The registry command it runs, for the foot's controls (data-command).
  command?: string
  onSelect: (origin: 'keyboard' | 'pointer') => void
}

// The navigation down the window's left edge. Collapsed it is a column of icons, each named on
// hover; its toggle (or ⇧⌘M) shows the labels and their counts. Expanded, an entry's right edge
// holds its count at rest and its key while it is hovered or focused; the foot's controls
// (Keyboard shortcuts, the palette, Settings) become labelled rows like the places. It opens and
// closes only on a click or the key, never on hover. In a narrow window it opens over the mail
// (`overlay`), as a layer Escape closes. Its top is a drag strip, clear of macOS's traffic lights.
export function Sidebar({
  expanded,
  overlay,
  toggle,
  account,
  groups,
  footer,
  footerExtra,
  update,
  onDismiss
}: {
  expanded: boolean
  overlay: boolean
  toggle: { label: string; binding: string; run: (origin: 'keyboard' | 'pointer') => void }
  account: ReactNode
  groups: NavEntry[][]
  footer: NavEntry[]
  // What follows the foot's controls: an update waiting to download or restart into.
  footerExtra?: ReactNode
  // An update waits to download or restart into: a dot on the toggle while collapsed.
  update?: boolean
  onDismiss: () => void
}) {
  const entry = (item: NavEntry, listed = true) => {
    // Counts show compact (14k); the exact number is in the entry's tooltip.
    const count = item.count ? item.count : undefined
    const exact = count === undefined ? '' : exactCount(count)
    const compact = count === undefined ? '' : compactCount(count)
    const tipProps = expanded
      ? compact !== exact
        ? { ...tip(exact), 'data-tip-side': 'right' }
        : {}
      : tip(item.label, item.binding, exact)
    return (
      <button
        key={item.id}
        type="button"
        className={`nav-item ${item.active ? 'active' : ''}`}
        data-list-item={listed ? '' : undefined}
        data-command={item.command}
        aria-current={item.active ? 'page' : undefined}
        aria-label={expanded ? undefined : item.label}
        disabled={item.disabled}
        {...tipProps}
        onClick={(event) => item.onSelect(event.detail === 0 ? 'keyboard' : 'pointer')}
      >
        {item.icon && <span className="nav-icon">{item.icon}</span>}
        {expanded && <span className="nav-label">{item.label}</span>}
        {expanded && (compact || item.binding) && (
          <span className="nav-trail">
            {compact && <span className="count">{compact}</span>}
            <Kbd binding={item.binding ?? ''} />
          </span>
        )}
      </button>
    )
  }
  return (
    <>
      {overlay && <div className="sidebar-scrim" aria-hidden="true" onPointerDown={onDismiss} />}
      <aside
        className={`sidebar ${expanded ? 'expanded' : ''} ${overlay ? 'overlay' : ''}`}
        aria-label="Navigation"
        data-tip-side={expanded ? undefined : 'right'}
        data-layer={overlay ? 'drawer' : undefined}
        data-state={overlay ? 'open' : undefined}
      >
        <div className="sidebar-drag" aria-hidden="true" />
        <div className="sidebar-head">
          <button
            type="button"
            className="icon-button sidebar-toggle"
            aria-label={toggle.label}
            aria-expanded={expanded}
            data-update={update && !expanded ? '' : undefined}
            {...tip(toggle.label, toggle.binding)}
            onClick={(event) => toggle.run(event.detail === 0 ? 'keyboard' : 'pointer')}
          >
            <SidebarIcon />
          </button>
        </div>
        {account && <div className="sidebar-account">{account}</div>}
        <nav className="sidebar-list" aria-label="Mailbox" onKeyDown={(event) => listKeys(event)}>
          {groups.map((group, index) => [
            index > 0 && <div key={`divider-${index}`} className="nav-divider" />,
            ...group.map((item) => entry(item))
          ])}
        </nav>
        <footer className="sidebar-footer">
          {footer.map((item) => entry(item, false))}
          {footerExtra}
        </footer>
      </aside>
    </>
  )
}

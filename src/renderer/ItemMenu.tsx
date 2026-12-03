import { useEffect, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { ContextMenu, MenuItem, MenuSeparator } from './ui'

export type ItemMenuEntry = {
  id: string
  label: string
  binding?: string
  disabled?: boolean
  run: () => void
}

// Right-click, Shift+F10 and the Menu key on an item of any list that is not the inbox, with the
// same menu as an inbox row. `groups` is evaluated on every render, so an entry's availability is
// current when it is chosen. A list that refreshes passes the item's id and looks the item up
// in `groups`, so the menu follows its current data. Escape and Tab return focus to the item.
export function useItemMenu<T>(label: string, groups: (item: T) => ItemMenuEntry[][]) {
  const [menu, setMenu] = useState<{
    item: T
    x: number
    y: number
    above?: number
    // Positions the menu and picks its dialog; `focus` gets focus back when it closes.
    origin: HTMLElement
    focus: HTMLElement
  } | null>(null)
  const bind = (item: T) => ({
    onContextMenu: (event: MouseEvent<HTMLElement>) => {
      event.preventDefault()
      setMenu({
        item,
        x: event.clientX,
        y: event.clientY,
        origin: event.currentTarget,
        focus: event.currentTarget
      })
    },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.nativeEvent.isComposing) return
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return
      event.preventDefault()
      const box = event.currentTarget.getBoundingClientRect()
      setMenu({
        item,
        x: box.left + 24,
        y: box.bottom,
        above: box.top,
        origin: event.currentTarget,
        focus: event.target instanceof HTMLElement ? event.target : event.currentTarget
      })
    }
  })
  const shown = menu && groups(menu.item).filter((group) => group.length)
  // An item that left its list takes its menu with it, rather than leaving one to come back.
  const gone = !!menu && !shown?.length
  useEffect(() => {
    if (gone) setMenu(null)
  }, [gone])
  const element: ReactNode =
    menu && shown?.length ? (
      <ContextMenu
        label={label}
        anchor={menu}
        // A modal dialog traps focus and pointer events, so its menus render inside it.
        container={menu.origin.closest<HTMLElement>('[role="dialog"]')}
        onClose={(restoreFocus) => {
          setMenu(null)
          if (restoreFocus && menu.focus.isConnected) menu.focus.focus()
        }}
      >
        {shown.map((group, index) => [
          index > 0 && <MenuSeparator key={`separator-${index}`} />,
          ...group.map((entry) => (
            <MenuItem
              key={entry.id}
              disabled={entry.disabled}
              binding={entry.binding}
              onSelect={() => {
                if (!entry.disabled) entry.run()
              }}
            >
              {entry.label}
            </MenuItem>
          ))
        ])}
      </ContextMenu>
    ) : null
  return { bind, element }
}

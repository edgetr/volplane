import type { KeyboardEvent } from 'react'
import { isTyping } from '../shared/commands'
import { layerOpen } from './layers'

// The items of a list in a dialog or the navigation. Each is focusable; one that is not a
// button names the control Enter presses with `data-primary`.
export const LIST_ITEM = '[data-list-item]'

const usable = (element: HTMLElement) => !element.matches(':disabled, [aria-disabled="true"]')

// Down and Up (and J and K, which type nothing here) step through the list and stop at its
// ends, Home and End go to them, and Enter on an item that is not itself a button presses its
// primary control. Keys typed into a field, or with modifiers, stay where they are.
export function listKeys(event: KeyboardEvent<HTMLElement>, selector = LIST_ITEM) {
  if (event.nativeEvent.isComposing || event.defaultPrevented) return
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
  const target = event.target as HTMLElement
  if (target.matches('input, textarea, select, [contenteditable="true"]')) return
  const item = target.closest<HTMLElement>(selector)
  if (!item || !event.currentTarget.contains(item)) return
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>(selector)].filter(
    (element) => element === item || usable(element)
  )
  const index = items.indexOf(item)
  const key = event.key
  const next =
    key === 'ArrowDown' || key === 'j'
      ? Math.min(items.length - 1, index + 1)
      : key === 'ArrowUp' || key === 'k'
        ? Math.max(0, index - 1)
        : key === 'Home'
          ? 0
          : key === 'End'
            ? items.length - 1
            : null
  if (next !== null) {
    event.preventDefault()
    event.stopPropagation()
    items[next]?.focus()
    items[next]?.scrollIntoView?.({ block: 'nearest' })
    return
  }
  if (key === 'Enter' && target === item && !item.matches('button')) {
    const primary = item.querySelector<HTMLElement>('[data-primary]')
    if (primary && usable(primary)) {
      event.preventDefault()
      primary.click()
    }
  }
}

// The controls of a bar: the list's top bar, or an open conversation's controls around the
// reader. Each is focusable; one that is not a button (the active mailbox's tab, the search
// field) is marked `data-bar-item`.
export const BAR_ITEM = 'button:not(:disabled), [data-bar-item]'

// Left and Right step through a bar's controls in visual (document) order and stop at its ends;
// Down leaves the bar through `leave`, and Up, when the bar has nothing above it, stays put.
// Enter and Space press a focused button as a click does, and do nothing on a control that is
// not one. Keys typed into a field, with modifiers, or while a menu or dialog is open stay where
// they are.
export function barKeys(
  event: KeyboardEvent<HTMLElement>,
  items: HTMLElement[],
  { leave, top = false }: { leave: () => void; top?: boolean }
) {
  if (event.nativeEvent.isComposing || event.keyCode === 229 || event.defaultPrevented) return
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
  const target = event.target as HTMLElement
  if (isTyping(target) || layerOpen()) return
  const index = items.indexOf(target)
  if (index < 0) return
  const key = event.key
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    event.preventDefault()
    const next = Math.max(0, Math.min(items.length - 1, index + (key === 'ArrowRight' ? 1 : -1)))
    items[next]?.focus()
  } else if (key === 'ArrowDown') {
    event.preventDefault()
    leave()
  } else if (
    (key === 'ArrowUp' && top) ||
    ((key === 'Enter' || key === ' ') && !target.matches('button'))
  )
    event.preventDefault()
}

// The list's first usable item, for a dialog opening on its list.
export function firstItem(root: ParentNode | null | undefined, selector = LIST_ITEM) {
  return [...(root?.querySelectorAll<HTMLElement>(selector) ?? [])].find(usable) ?? null
}

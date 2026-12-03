// Escape closes only the topmost layer. From the top:
//
//   menu > dialog > drawer > Ask AI > composer > tour > view (search, selection, reader)
//
// The tour is the one-time welcome's coach mark (Welcome.tsx): while one shows, Escape ends it.
//
// Menus, dialogs and the drawer (the navigation shown over the mail in a narrow window) take
// Escape while they are open, wherever focus is. Ask AI takes it only for focus inside the panel,
// the composer while it is open. The navigation beside the mail in a wide window is no layer:
// Escape there returns focus to where it came from. The owner is decided once per key press, when the
// key reaches the window and before any layer reacts, so neither the listener phase nor a layer
// that closes during the same press can hand one Escape to two layers.
export type Layer = 'menu' | 'dialog' | 'drawer' | 'ask' | 'composer' | 'tour' | 'view'

const ORDER: Layer[] = ['view', 'tour', 'composer', 'ask', 'drawer', 'dialog', 'menu']

function claim(target: EventTarget | null): Layer {
  if (document.querySelector('[role="menu"]')) return 'menu'
  if (
    document.querySelector(
      '[role="dialog"]:not([data-layer]):not([data-state="closed"]), [role="alertdialog"]:not([data-state="closed"])'
    )
  )
    return 'dialog'
  if (document.querySelector('[data-layer="drawer"][data-state="open"]')) return 'drawer'
  if (target instanceof Element && target.closest('[data-layer="ask"][data-state="open"]'))
    return 'ask'
  if (document.querySelector('[data-layer="composer"]')) return 'composer'
  if (document.querySelector('[data-layer="tour"]:not([hidden])')) return 'tour'
  return 'view'
}

const owners = new WeakMap<Event, Layer>()
// Registered when the module loads, ahead of every layer's own listener.
if (typeof window !== 'undefined')
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape') owners.set(event, claim(event.target))
    },
    true
  )

// True when this key press is an Escape that `layer` should handle: not composing, not already
// handled, and no higher layer is open to take it.
export function escapeFor(event: KeyboardEvent, layer: Layer): boolean {
  if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return false
  const owner = owners.get(event) ?? claim(event.target)
  return ORDER.indexOf(owner) <= ORDER.indexOf(layer)
}

// A menu or a dialog is open.
const OPEN =
  '[role="menu"], [role="dialog"]:not([data-state="closed"]), [role="alertdialog"]:not([data-state="closed"])'
export const layerOpen = () => !!document.querySelector(OPEN)

// Automatic focus moves (after an action settles, a conversation loads or a reply is created)
// wait while a menu or dialog is open or focus is in Ask AI, so they never pull focus out from
// under the user.
export function focusHeld(): boolean {
  if (layerOpen()) return true
  return !!document.activeElement?.closest('[data-layer="ask"]')
}

// Text entry: a reply, a recipient, a question, the search field.
const typing = (element: Element | null) =>
  !!element?.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"])')

// For a focus move asked for now that runs later, once a conversation has loaded or an action
// has finished. Besides focusHeld(), it waits once focus has moved on meanwhile (a reply begun,
// a source opened), unless focus was only dropped. A source opened from Ask AI asked for focus
// itself, so it leaves Ask AI's buttons (or the menu that opened it) and waits only for typing.
export function heldSince(cited = false): () => boolean {
  const origin = document.activeElement
  return () => {
    if (layerOpen()) return true
    const active = document.activeElement
    if (!cited && active?.closest('[data-layer="ask"]')) return true
    if (!active || active === origin || active === document.body) return false
    return !cited || typing(active)
  }
}

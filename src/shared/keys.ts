// Shortcuts are written and matched in macOS's terms (⌘K, ⇧⌘M, ⌘↵) on every platform. On Windows,
// where the Windows key belongs to the system, Ctrl is what every app uses for its own commands,
// so there Ctrl reads as ⌘ and a binding is shown as Windows writes it (Ctrl+K, Ctrl+Shift+M).
// Ctrl+Alt together is AltGr on many Windows layouts (@, # and € on Turkish and German keyboards),
// so it reads as ⌥ alone, as Option does on a Mac: the character it types never triggers ⌘.
//
// The platform comes from platform.ts; in tests keys read as on macOS.
import { onWindows } from './platform'

export type KeyInput = { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }

// The event as a Mac keyboard would have produced it: metaKey is ⌘, ctrlKey is ⌃.
export function macKeys(event: KeyInput): KeyInput {
  if (!onWindows()) return event
  const altGr = event.ctrlKey && event.altKey
  return {
    key: event.key,
    metaKey: event.ctrlKey && !altGr,
    ctrlKey: event.metaKey,
    altKey: event.altKey,
    shiftKey: event.shiftKey
  }
}
// ⌘ held: Command on a Mac, Ctrl on Windows. For pointer events too (⌘-click, Ctrl+click).
export const commandKey = (event: { metaKey: boolean; ctrlKey: boolean; altKey: boolean }) =>
  onWindows() ? event.ctrlKey && !event.altKey : event.metaKey

const NAMES: Record<string, string> = { '⌘': 'Ctrl', '⌃': 'Win', '⌥': 'Alt', '⇧': 'Shift' }
const KEYS: Record<string, string> = { '↵': 'Enter', '⌫': 'Backspace', '⌦': 'Delete', '⎋': 'Esc' }
// One chord (⇧⌘M, ⌘↵, G) as this platform writes it: unchanged on macOS, Ctrl+Shift+M on Windows.
export function chordLabel(chord: string) {
  if (!onWindows()) return chord
  const modifiers: string[] = []
  let rest = chord
  while (rest.length > 1 && NAMES[rest[0]!]) {
    modifiers.push(rest[0]!)
    rest = rest.slice(1)
  }
  if (!modifiers.length) return KEYS[rest] ?? rest
  // Windows orders them Ctrl, Win, Alt, Shift.
  const order = ['⌘', '⌃', '⌥', '⇧']
  const names = modifiers.sort((a, b) => order.indexOf(a) - order.indexOf(b)).map((m) => NAMES[m]!)
  return [...names, KEYS[rest] ?? rest].join('+')
}
// A whole binding: alternatives (" / ") and sequences ("G I") keep their separators.
export const bindingLabel = (binding: string) =>
  binding
    .split(' / ')
    .map((alternative) => alternative.split(' ').map(chordLabel).join(' '))
    .join(' / ')

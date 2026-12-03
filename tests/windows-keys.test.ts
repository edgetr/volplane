// @vitest-environment node
import { afterEach, expect, it } from 'vitest'
import { bindingLabel, chordLabel, commandKey, macKeys } from '../src/shared/keys'
import { setWindows } from '../src/shared/platform'
import { readerShortcut } from '../src/shared/commands'

const key = (key: string, modifiers: Partial<Record<'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey', boolean>> = {}) => ({
  key,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...modifiers
})
afterEach(() => setWindows(false))

it('on macOS, keys and labels stay as they are', () => {
  expect(macKeys(key('k', { ctrlKey: true }))).toMatchObject({ metaKey: false, ctrlKey: true })
  expect(bindingLabel('⇧⌘M')).toBe('⇧⌘M')
  expect(readerShortcut(key('o', { metaKey: true }))).toBe('quickOpen')
  expect(readerShortcut(key('o', { ctrlKey: true }))).toBeUndefined()
})

it('on Windows, Ctrl is ⌘ and the Windows key is ⌃', () => {
  setWindows(true)
  expect(macKeys(key('k', { ctrlKey: true }))).toMatchObject({ metaKey: true, ctrlKey: false })
  expect(macKeys(key('k', { metaKey: true }))).toMatchObject({ metaKey: false, ctrlKey: true })
  expect(commandKey(key('a', { ctrlKey: true }))).toBe(true)
  expect(readerShortcut(key('o', { ctrlKey: true }))).toBe('quickOpen')
  // The Windows key with O is not Ctrl+O.
  expect(readerShortcut(key('o', { metaKey: true }))).toBeUndefined()
})

it('on Windows, a character typed with AltGr (Ctrl+Alt) is never a ⌘ shortcut', () => {
  setWindows(true)
  // AltGr+3 types # on a Turkish keyboard: it is the # shortcut, as Option+3 is on a Mac.
  expect(macKeys(key('#', { ctrlKey: true, altKey: true }))).toMatchObject({ metaKey: false, altKey: true })
  expect(commandKey(key('o', { ctrlKey: true, altKey: true }))).toBe(false)
  expect(readerShortcut(key('o', { ctrlKey: true, altKey: true }))).toBeUndefined()
})

it('on Windows, bindings read as Windows writes them', () => {
  setWindows(true)
  expect(chordLabel('⌘K')).toBe('Ctrl+K')
  expect(chordLabel('⇧⌘M')).toBe('Ctrl+Shift+M')
  expect(chordLabel('⌘↵')).toBe('Ctrl+Enter')
  expect(chordLabel('⌘↑')).toBe('Ctrl+↑')
  expect(chordLabel('⇧O')).toBe('Shift+O')
  expect(chordLabel('E')).toBe('E')
  expect(chordLabel('#')).toBe('#')
  expect(bindingLabel('G I')).toBe('G I')
  expect(bindingLabel('J / ↓')).toBe('J / ↓')
  expect(bindingLabel('⌘, / ⇧⌘M')).toBe('Ctrl+, / Ctrl+Shift+M')
})

it('Volplane AI is told it runs on Windows, with Windows keys', async () => {
  const { instructions } = await import('../src/main/ai/tasks')
  setWindows(true)
  const windows = instructions('ask', [], undefined, { provider: 'OpenAI', model: 'gpt' }, true)
  expect(windows).toContain('mail client for Windows')
  expect(windows).toContain("the user's PC")
  expect(windows).toContain('Ask AI (Ctrl+J)')
  expect(windows).toContain('command palette (Ctrl+K)')
  expect(windows).not.toMatch(/⌘|⇧|⌥|\bMac\b|macOS/)
  setWindows(false)
  const mac = instructions('ask', [], undefined, { provider: 'OpenAI', model: 'gpt' }, true)
  expect(mac).toContain('mail client for macOS')
  expect(mac).toContain('Ask AI (⌘J)')
})

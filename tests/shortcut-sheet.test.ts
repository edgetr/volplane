import { expect, it } from 'vitest'
import {
  COMPOSER_COMMAND_IDS,
  createCommands,
  type CommandId
} from '../src/shared/commands'
import { shortcutSections } from '../src/renderer/shortcut-sheet'

// The Keyboard shortcuts sheet orders the registry by use; it must never drop or repeat a key.
const handlers = new Proxy({}, { get: () => () => undefined }) as Record<CommandId, () => void>
const mailCommands = () =>
  createCommands(
    { accountTitles: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] } as Parameters<
      typeof createCommands
    >[0],
    handlers
  )

it('lists every keyed command exactly once', () => {
  const commands = mailCommands()
  const listed = shortcutSections(commands).flatMap((section) => section.entries.map((c) => c.id))
  const keyed = commands.filter((command) => command.binding).map((command) => command.id)
  expect(keyed.length).toBeGreaterThan(40)
  expect([...listed].sort()).toEqual([...keyed].sort())
  expect(new Set(listed).size).toBe(listed.length)
})

it('opens on moving through the list, with pairs side by side', () => {
  const sections = shortcutSections(mailCommands())
  expect(sections[0]!.group).toBe('Move')
  expect(sections[0]!.entries.slice(0, 2).map((c) => c.id)).toEqual(['next', 'previous'])
  const ids: string[] = sections.flatMap((section) => section.entries.map((c) => c.id))
  for (const [a, b] of [
    ['nextMessage', 'previousMessage'],
    ['expandMessage', 'expandAll'],
    ['scrollDown', 'scrollUp'],
    ['pageDown', 'pageUp'],
    ['scrollTop', 'scrollBottom'],
    ['nextSplit', 'previousSplit']
  ])
    expect(ids.indexOf(b!)).toBe(ids.indexOf(a!) + 1)
})

it('puts a command in no list at the end of its group', () => {
  const extra = [
    { id: 'somethingNew', binding: '⌘Y' },
    { id: 'help', binding: '?' },
    { id: 'palette', binding: '⌘K' }
  ]
  const app = shortcutSections(extra).find((section) => section.group === 'App')!
  expect(app.entries.map((c) => c.id)).toEqual(['palette', 'help', 'somethingNew'])
  // An unlisted composer command goes with the other writing keys.
  const composerOnly = COMPOSER_COMMAND_IDS.find((id) => id === 'snippets')!
  const write = shortcutSections([
    { id: composerOnly, binding: '⌘;' },
    { id: 'send', binding: '⌘↵' }
  ])
  expect(write.map((s) => s.group)).toEqual(['Write'])
  expect(write[0]!.entries.map((c) => c.id)).toEqual(['send', 'snippets'])
})

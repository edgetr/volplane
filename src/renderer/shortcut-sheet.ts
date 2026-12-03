import { COMPOSER_COMMAND_IDS, SCROLL_COMMAND_IDS } from '../shared/commands'

// The Keyboard shortcuts sheet (?), in the order the keys are used rather than the registry's:
// working the list, then reading, going places and the app (two columns, top to bottom).
// Each group lists its commands in order; pairs stay next to each other. A keyed command in no
// list still shows, at the end of its group: a composer command under Write, anything else under
// App, so a command added later never drops off the sheet.
export const SHORTCUT_ORDER = {
  Move: [
    'next',
    'previous',
    'open',
    'back',
    'nextSplit',
    'previousSplit',
    'select',
    'selectNext',
    'selectPrevious',
    'selectAll',
    'clearSelection'
  ],
  Act: [
    'archive',
    'moveToInbox',
    'undo',
    'toggleRead',
    'toggleStar',
    'remind',
    'labels',
    'move',
    'trash',
    'spam'
  ],
  Write: ['compose', 'reply', 'replyAll', 'forward', 'send', 'save', 'close', 'bold', 'italic', 'link'],
  Read: [
    'nextMessage',
    'previousMessage',
    'expandMessage',
    'expandAll',
    ...SCROLL_COMMAND_IDS,
    'senderInfo',
    'quickOpen',
    'print'
  ],
  'Go to': [
    'search',
    'inbox',
    'waitingView',
    'filterUnread',
    'starredView',
    'remindersView',
    'doneView',
    'sentView',
    'drafts',
    'trashView',
    'allInboxes',
    'account1',
    'account2',
    'account3',
    'account4',
    'account5',
    'account6',
    'account7',
    'account8',
    'account9',
    'navigation'
  ],
  App: ['palette', 'askAi', 'help', 'settings', 'refresh']
} satisfies Record<string, readonly string[]>

export type ShortcutGroup = keyof typeof SHORTCUT_ORDER
export const SHORTCUT_GROUPS = Object.keys(SHORTCUT_ORDER) as ShortcutGroup[]

export const shortcutGroup = (id: string): ShortcutGroup =>
  SHORTCUT_GROUPS.find((group) => (SHORTCUT_ORDER[group] as readonly string[]).includes(id)) ??
  ((COMPOSER_COMMAND_IDS as readonly string[]).includes(id) ? 'Write' : 'App')

// The sheet's groups with their keyed commands in order; empty groups are left out.
export function shortcutSections<T extends { id: string; binding: string }>(commands: T[]) {
  const rank = (group: ShortcutGroup, id: string) => {
    const index = (SHORTCUT_ORDER[group] as readonly string[]).indexOf(id)
    return index < 0 ? Number.MAX_SAFE_INTEGER : index
  }
  return SHORTCUT_GROUPS.map((group) => ({
    group,
    entries: commands
      .filter((command) => command.binding && shortcutGroup(command.id) === group)
      // A stable sort keeps unlisted commands in the registry's order after the listed ones.
      .sort((a, b) => rank(group, a.id) - rank(group, b.id))
  })).filter((section) => section.entries.length > 0)
}

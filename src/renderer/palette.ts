import { defaultFilter } from 'cmdk'

// What the command palette (⌘K) lists, and in what order. The registry (src/shared/commands.ts)
// owns every command; this only arranges the ones the window passes in.
export type PaletteCommand = { id: string; label: string; enabled: boolean }
export type PaletteGroup<T> = { heading: 'Recent' | 'This conversation' | 'Commands'; items: T[] }

// The most recently run commands, kept for the window's life.
export const PALETTE_RECENTS = 3
// The general order with an empty query: making, finding and asking first, then the places.
const PALETTE_ORDER = [
  'compose',
  'search',
  'askAi',
  'inbox',
  'waitingView',
  'onTheWay',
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
  'starredView',
  'remindersView',
  'doneView',
  'sentView',
  'drafts',
  'scheduled',
  'outbox',
  'trashView',
  'spamView',
  'archive',
  'moveToInbox',
  'toggleRead',
  'toggleStar',
  'remind',
  'labels',
  'move',
  'trash',
  'spam',
  'reply',
  'replyAll',
  'forward',
  'senderInfo',
  'summarize',
  'suggestReplies',
  'send',
  'sendLater',
  'save'
]
// The conversation selected or open: what acts on it, listed together while any of it can run.
const CONVERSATION_ORDER = [
  'archive',
  'moveToInbox',
  'reply',
  'replyAll',
  'forward',
  'remind',
  'labels',
  'move',
  'applyLabel',
  'removeLabel',
  'moveToSplit',
  'toggleStar',
  'star',
  'unstar',
  'toggleRead',
  'read',
  'unread',
  'trash',
  'restore',
  'spam',
  'notSpam',
  'senderInfo',
  'summarize',
  'suggestReplies',
  'correctImportant',
  'correctOther',
  'correctNoise',
  'correctNotNoise',
  'correctDefault',
  'print',
  'savePdf'
]
const rank = (order: string[], id: string) => {
  const index = order.indexOf(id)
  return index < 0 ? order.length : index
}
const byOrder =
  (order: string[]) =>
  (a: PaletteCommand, b: PaletteCommand) =>
    rank(order, a.id) - rank(order, b.id)

// A command just run moves to the front; the list keeps at most PALETTE_RECENTS, none twice.
export function rememberRecent(recents: readonly string[], id: string) {
  return [id, ...recents.filter((entry) => entry !== id)].slice(0, PALETTE_RECENTS * 4)
}

// With an empty query: the recent commands that can run now, the conversation's actions, then
// the rest in the palette's own order. Only what can run now is listed, each once.
export function paletteGroups<T extends PaletteCommand>(
  commands: readonly T[],
  recents: readonly string[]
): PaletteGroup<T>[] {
  const enabled = commands.filter((command) => command.enabled)
  const recent = recents
    .map((id) => enabled.find((command) => command.id === id))
    .filter((command): command is T => !!command)
    .slice(0, PALETTE_RECENTS)
  const taken = new Set(recent.map((command) => command.id))
  const conversation = enabled
    .filter((command) => !taken.has(command.id) && CONVERSATION_ORDER.includes(command.id))
    .sort(byOrder(CONVERSATION_ORDER))
  for (const command of conversation) taken.add(command.id)
  const rest = enabled.filter((command) => !taken.has(command.id)).sort(byOrder(PALETTE_ORDER))
  return (
    [
      { heading: 'Recent', items: recent },
      { heading: 'This conversation', items: conversation },
      { heading: 'Commands', items: rest }
    ] as PaletteGroup<T>[]
  ).filter((group) => group.items.length)
}

// With a query: the matches that can run now, best first, then those that can't.
export function paletteMatches<T extends PaletteCommand>(
  commands: readonly T[],
  query: string,
  keywords: (command: T) => string[] | undefined = () => undefined
) {
  const scored = commands
    .map((command) => ({
      command,
      score: defaultFilter(command.label, query.trim(), keywords(command))
    }))
    .filter((entry) => entry.score > 0)
    .sort(
      (a, b) =>
        Number(b.command.enabled) - Number(a.command.enabled) ||
        b.score - a.score ||
        rank(PALETTE_ORDER, a.command.id) - rank(PALETTE_ORDER, b.command.id)
    )
    .map((entry) => entry.command)
  return {
    enabled: scored.filter((command) => command.enabled),
    disabled: scored.filter((command) => !command.enabled)
  }
}

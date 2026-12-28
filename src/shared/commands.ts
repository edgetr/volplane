import { bindingLabel, macKeys } from './keys'

export const MAIL_COMMAND_IDS = [
  'aiSettings',
  'askAi',
  'summarize',
  'suggestReplies',
  'print',
  'savePdf',
  'correctImportant',
  'correctOther',
  'correctNoise',
  'correctNotNoise',
  'correctDefault',
  'moveToSplit',
  'help',
  'nextMessage',
  'previousMessage',
  'expandMessage',
  'expandAll',
  'quickOpen',
  'scrollDown',
  'scrollUp',
  'pageDown',
  'pageUp',
  'scrollTop',
  'scrollBottom',
  'filterUnread',
  'filterAll',
  'compose',
  'drafts',
  'outbox',
  'scheduled',
  'remind',
  'reply',
  'replyAll',
  'forward',
  'palette',
  'settings',
  'refresh',
  'next',
  'previous',
  'open',
  'back',
  'search',
  'inbox',
  'select',
  'selectAll',
  'selectNext',
  'selectPrevious',
  'archive',
  'read',
  'unread',
  'star',
  'unstar',
  'trash',
  'restore',
  'spam',
  'notSpam',
  'labels',
  'applyLabel',
  'removeLabel',
  'move',
  'undo',
  'reconcile',
  'retry',
  'retryLabel',
  'trashView',
  'spamView',
  'starredView',
  'remindersView',
  'doneView',
  'moveToInbox',
  'sentView',
  'clearSelection',
  'createLabel',
  'cancelAction',
  'toggleStar',
  'toggleRead',
  'nextSplit',
  'previousSplit',
  'navigation',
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
  'checkUpdates',
  'restartUpdate',
  'senderInfo',
  'waitingView',
  'onTheWay',
  'welcome',
  'cleanStart'
] as const
export type CommandId = (typeof MAIL_COMMAND_IDS)[number]
// Commands of the app rather than the mail: the native menu lists them under Volplane, not Mail.
export const APP_MENU_COMMAND_IDS: readonly CommandId[] = ['checkUpdates', 'restartUpdate']
// Help commands: on macOS the native menu lists them under Help, not Mail.
export const HELP_MENU_COMMAND_IDS: readonly CommandId[] = ['help', 'welcome']
export const READER_FRAME_NAME = 'volplane-message-body'
// Offered by main in a message body's right-click menu, for the text selected there. It is not a
// command of the registry: the window can't see a selection inside the message frame.
const QUICK_QUOTE_COMMAND = { id: 'quickQuote', label: 'Quick Quote reply' } as const
export function quickQuoteCommand(enabled: boolean, execute: () => void) {
  return { ...QUICK_QUOTE_COMMAND, binding: '', enabled, execute, matches: () => false }
}
export function isReaderFrameName(value: string) {
  return value === READER_FRAME_NAME || /^volplane-message-body:[a-f0-9-]{36}$/.test(value)
}
export const READER_SHORTCUT_IDS = [
  'palette',
  'settings',
  'refresh',
  'back',
  'help',
  'nextMessage',
  'previousMessage',
  'expandMessage',
  'expandAll',
  'quickOpen',
  'scrollDown',
  'scrollUp',
  'pageDown',
  'pageUp',
  'scrollTop',
  'scrollBottom',
  'reply',
  'replyAll',
  'forward',
  'askAi',
  'print',
  'senderInfo',
  // The views a G sequence opens (G I, G S…), which a message body passes on too (`readerSequence`).
  'inbox',
  'allInboxes',
  'waitingView',
  'starredView',
  'remindersView',
  'doneView',
  'sentView',
  'drafts',
  'trashView'
] as const
export type ReaderShortcutId = (typeof READER_SHORTCUT_IDS)[number]
// Scrolling the open conversation: keys only, listed in shortcut help but not in the palette or
// the Mail menu, and they repeat while the key is held.
export const SCROLL_COMMAND_IDS: readonly CommandId[] = [
  'scrollDown',
  'scrollUp',
  'pageDown',
  'pageUp',
  'scrollTop',
  'scrollBottom'
]
export type ShortcutInput = Pick<
  KeyboardEvent,
  'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'
>
export type CommandContext = {
  canCancelAction?: boolean
  hasMessage?: boolean
  // Whether the account has a custom split to move a conversation to.
  customSplits?: boolean
  hasResources?: boolean
  connected: boolean
  busy: boolean
  hasRows: boolean
  // The selected (or open) conversation has another after or before it in the list.
  hasNext?: boolean
  hasPrevious?: boolean
  reading: boolean
  searching?: boolean
  cachedSearch?: boolean
  hasAccount?: boolean
  // An account is set up, whether or not a composer is open (Ask AI opens over the composer).
  signedIn?: boolean
  // The unread filter is on.
  filtered?: boolean
  canModify?: boolean
  hasTarget?: boolean
  anyUnread?: boolean
  canUndo?: boolean
  // A discarded draft is still within its Undo; local, so it needs no connection.
  canUndoDraft?: boolean
  canUndoSplit?: boolean
  // An action shown optimistically is still on its way; Undo queues behind it.
  actionPending?: boolean
  hasOperation?: boolean
  hasFailed?: boolean
  failedLabel?: boolean
  hasSelection?: boolean
  mailbox?: boolean
  canCreateLabel?: boolean
  singleTarget?: boolean
  // The top bar has tabs to step through: the Inbox's splits.
  hasTabs?: boolean
  // The connected accounts' names, in the order the account menu lists them (⌘1 to ⌘9).
  accountTitles?: string[]
  // The list and the reader show side by side (a wide window): Enter and Right move focus into
  // the reader, Escape and Left back to the list, and reply keys act on the conversation shown.
  split?: boolean
  // A conversation shows in the reader beside the list, whichever side has focus.
  shown?: boolean
  // This build updates itself (a packaged app with an update feed).
  canUpdate?: boolean
  // A downloaded update waits for Restart to update.
  updateReady?: boolean
  // The last mail action's own account (All inboxes may show another): whether it can change mail
  // and is connected, for its Undo, Retry and Review.
  actionCanModify?: boolean
  actionConnected?: boolean
  // The Inbox (or All inboxes) has conversations waiting on the user's reply.
  hasWaiting?: boolean
  hasDeliveries?: boolean
  // Done is on screen: E moves a conversation back to the Inbox there.
  doneView?: boolean
}
export type Command = {
  id: CommandId
  label: string
  binding: string
  enabled: boolean
  execute: (origin?: 'keyboard' | 'pointer') => void
  matches: (e: ShortcutInput) => boolean
  sequence?: string
}
export type AiCommandId =
  | 'aiSaveKey'
  | 'aiRemoveKey'
  | 'aiModels'
  | 'aiUsage'
  | 'aiGenerate'
  | 'aiCancel'
const AI_DEFINITIONS: [AiCommandId, string][] = [
  ['aiSaveKey', 'Verify and save key'],
  ['aiRemoveKey', 'Remove key'],
  ['aiModels', 'Reload models'],
  ['aiUsage', 'Open usage page'],
  ['aiGenerate', 'Ask AI'],
  ['aiCancel', 'Cancel request']
]
export function aiCommands(
  context: {
    busy: boolean
    connected?: boolean
    hasKey?: boolean
    keyEntered?: boolean
    storageReady?: boolean
    modelsLoading?: boolean
    canGenerate?: boolean
    running?: boolean
  },
  handlers: Partial<Record<AiCommandId, () => void>>
): (Omit<Command, 'id'> & { id: AiCommandId })[] {
  return AI_DEFINITIONS.filter(([id]) => handlers[id]).map(([id, label]) => {
    const enabled =
      id === 'aiUsage'
        ? !!context.hasKey
        : id === 'aiCancel'
          ? !!context.running
          : !context.busy &&
            (id === 'aiSaveKey'
              ? !!context.storageReady && !!context.keyEntered && !context.modelsLoading
              : id === 'aiRemoveKey'
                ? !!context.hasKey && !context.modelsLoading
                : id === 'aiModels'
                  ? !!context.connected && !context.modelsLoading
                  : id === 'aiGenerate'
                    ? !!context.canGenerate && !context.running
                    : true)
    return {
      id,
      label: id === 'aiModels' && context.modelsLoading ? 'Loading models…' : label,
      binding: '',
      enabled,
      matches: () => false,
      execute: () => {
        if (enabled) handlers[id]?.()
      }
    }
  })
}
// Every matcher reads the keys as a Mac keyboard names them (Ctrl is ⌘ on Windows; see keys.ts).
const plain = (raw: ShortcutInput) => {
  const e = macKeys(raw)
  return !e.metaKey && !e.ctrlKey && !e.altKey
}
const letter = (e: ShortcutInput, key: string) =>
  plain(e) && !e.shiftKey && e.key.toLowerCase() === key
const shifted = (e: ShortcutInput, key: string) =>
  plain(e) && e.shiftKey && e.key.toLowerCase() === key
// Symbols are matched by the produced character, so layouts using Shift or Option (AltGr on
// Windows) still work.
const symbol = (raw: ShortcutInput, key: string) => {
  const e = macKeys(raw)
  return !e.metaKey && !e.ctrlKey && e.key === key
}
const macCommand = (raw: ShortcutInput, key: string) => {
  const e = macKeys(raw)
  return e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === key
}
const shiftCommand = (raw: ShortcutInput, key: string) => {
  const e = macKeys(raw)
  return e.metaKey && !e.ctrlKey && !e.altKey && e.shiftKey && e.key.toLowerCase() === key
}
type Definition = Omit<Command, 'execute' | 'enabled'> & {
  enabled: (context: CommandContext) => boolean
}
const never = () => false
const actionDefinitions: Definition[] = (
  [
    ['archive', 'Mark done', 'E', (e) => letter(e, 'e')],
    // E in Done, where everything is done already.
    ['moveToInbox', 'Move to Inbox', 'E', (e) => letter(e, 'e')],
    ['toggleRead', 'Mark read or unread', 'U', (e) => letter(e, 'u')],
    ['toggleStar', 'Star or unstar', 'S', (e) => letter(e, 's')],
    ['read', 'Mark read', ''],
    ['unread', 'Mark unread', ''],
    ['star', 'Star', ''],
    ['unstar', 'Remove star', ''],
    ['trash', 'Move to Trash', '#', (e) => symbol(e, '#')],
    ['restore', 'Remove from Trash', ''],
    ['spam', 'Mark as spam', '!', (e) => symbol(e, '!')],
    ['notSpam', 'Remove from Spam', ''],
    ['labels', 'Labels', 'L', (e) => letter(e, 'l')],
    ['applyLabel', 'Apply label', ''],
    ['removeLabel', 'Remove label', ''],
    ['move', 'Move to label', 'V', (e) => letter(e, 'v')]
  ] as [CommandId, string, string, Definition['matches']?][]
).map(([id, label, binding, matches]) => ({
  id,
  label,
  binding,
  // Not gated on busy: main queues mailbox actions behind sync and earlier actions.
  enabled: (context) =>
    (id === 'labels' ? context.connected : !!context.canModify) &&
    !!context.hasTarget &&
    (id === 'archive' ? !context.doneView : id === 'moveToInbox' ? !!context.doneView : true),
  matches: matches ?? never
}))
const readingDefinitions: Definition[] = (
  [
    ['help', 'Keyboard shortcuts', '?', (e) => symbol(e, '?') && !e.altKey],
    ['nextMessage', 'Next message', 'N', (e) => letter(e, 'n')],
    ['previousMessage', 'Previous message', 'P', (e) => letter(e, 'p')],
    ['expandMessage', 'Expand or collapse message', 'O', (e) => letter(e, 'o')],
    ['expandAll', 'Expand or collapse all messages', '⇧O', (e) => shifted(e, 'o')],
    ['quickOpen', 'Open links, dates and attachments', '⌘O', (e) => macCommand(e, 'o')],
    ['scrollDown', 'Scroll down', '↓', (e) => letter(e, 'arrowdown')],
    ['scrollUp', 'Scroll up', '↑', (e) => letter(e, 'arrowup')],
    ['pageDown', 'Page down', 'Space', (e) => letter(e, ' ') || letter(e, 'pagedown')],
    ['pageUp', 'Page up', '⇧Space', (e) => shifted(e, ' ') || letter(e, 'pageup')],
    ['scrollTop', 'Scroll to top', '⌘↑', (e) => macCommand(e, 'arrowup') || letter(e, 'home')],
    [
      'scrollBottom',
      'Scroll to bottom',
      '⌘↓',
      (e) => macCommand(e, 'arrowdown') || letter(e, 'end')
    ],
    ['filterUnread', 'Filter unread', '⇧U', (e) => shifted(e, 'u')],
    ['filterAll', 'All conversations', '', never]
  ] as [CommandId, string, string, Definition['matches']][]
).map(([id, label, binding, matches]) => ({
  id,
  label,
  binding,
  enabled: (context) =>
    id === 'help' ||
    (id.startsWith('filter')
      ? !!context.hasAccount && (id !== 'filterAll' || !!context.filtered)
      : context.reading && (id === 'quickOpen' ? !!context.hasResources : !!context.hasMessage)),
  matches
}))
const draftingDefinitions: Definition[] = (
  [
    ['compose', 'New message', 'C', (e) => letter(e, 'c')],
    ['drafts', 'Drafts', 'G D', never, 'd'],
    ['outbox', 'Outbox', '', never],
    ['scheduled', 'Scheduled', '', never],
    ['remind', 'Remind me', 'H', (e) => letter(e, 'h')],
    ['reply', 'Reply', 'R', (e) => letter(e, 'r')],
    ['replyAll', 'Reply all', '↵ / ⇧R', (e) => letter(e, 'enter') || shifted(e, 'r')],
    ['forward', 'Forward', 'F', (e) => letter(e, 'f')]
  ] as [CommandId, string, string, Definition['matches'], string?][]
).map(([id, label, binding, matches, sequence]) => ({
  id,
  label,
  binding,
  ...(sequence ? { sequence } : {}),
  enabled: (context) =>
    !!context.hasAccount &&
    (id === 'remind'
      ? // A reminder keeps a Gmail baseline of the conversation, so it needs the connection.
        context.connected && (context.reading || !!context.singleTarget)
      : ['reply', 'replyAll', 'forward'].includes(id)
        ? context.reading || !!context.shown
        : true),
  matches
}))
const definitions: Definition[] = [
  // The sender of the focused message: a popover with their address, recent conversations and how
  // the user writes to them.
  {
    id: 'senderInfo',
    label: 'Show sender',
    binding: 'I',
    enabled: (context) => (context.reading || !!context.shown) && !!context.hasMessage,
    matches: (e) => letter(e, 'i')
  },
  {
    id: 'waitingView',
    label: 'Waiting on you',
    binding: 'G W',
    sequence: 'w',
    enabled: (context) => !!context.hasAccount && !!context.hasWaiting,
    matches: never
  },
  {
    id: 'onTheWay',
    label: 'On the way',
    binding: '',
    enabled: (context) => !!context.hasAccount && !!context.hasDeliveries,
    matches: never
  },
  // The one-time welcome, again from its first step.
  {
    id: 'welcome',
    label: 'Show the basics again',
    binding: '',
    enabled: (context) => !!context.signedIn,
    matches: never
  },
  // Clean start: archive every Inbox conversation older than a day, with Undo.
  {
    id: 'cleanStart',
    label: 'Archive everything before a date…',
    binding: '',
    enabled: (context) => !!context.hasAccount && !!context.canModify,
    matches: never
  },
  {
    id: 'aiSettings',
    label: 'AI settings',
    binding: '',
    enabled: () => true,
    matches: never
  },
  {
    id: 'askAi',
    label: 'Ask AI',
    binding: '⌘J',
    enabled: (context) => !!context.signedIn,
    matches: (e) => macCommand(e, 'j')
  },
  ...(
    [
      ['summarize', 'Summarize', ''],
      ['suggestReplies', 'Suggest replies', ''],
      ['print', 'Print…', '⌘P'],
      ['savePdf', 'Save as PDF…', '']
    ] as const
  ).map(([id, label, binding]) => ({
    id,
    label,
    binding,
    enabled: (context: CommandContext) =>
      context.reading && !!context.hasAccount && !!context.hasMessage,
    matches: id === 'print' ? (e: ShortcutInput) => macCommand(e, 'p') : never
  })),
  ...(
    [
      ['correctImportant', 'Move to Important'],
      ['correctOther', 'Move to Other'],
      ['correctNoise', 'Move to Noise'],
      ['correctNotNoise', 'Not Noise'],
      ['correctDefault', 'Use automatic sorting']
    ] as const
  ).map(([id, label]) => ({
    id,
    label,
    binding: '',
    enabled: (context: CommandContext) => context.reading && !!context.hasMessage && !context.busy,
    matches: never
  })),
  {
    id: 'moveToSplit',
    label: 'Move to split',
    binding: '',
    enabled: (context) =>
      context.reading && !!context.hasMessage && !context.busy && !!context.customSplits,
    matches: never
  },
  ...actionDefinitions,
  ...readingDefinitions,
  ...draftingDefinitions,
  {
    id: 'cancelAction',
    label: 'Cancel',
    binding: '',
    enabled: (context) => !!context.canCancelAction,
    matches: never
  },
  {
    id: 'createLabel',
    label: 'Create label',
    binding: '',
    enabled: (context) => !!context.canCreateLabel && !context.busy,
    matches: never
  },
  {
    id: 'clearSelection',
    label: 'Clear selection',
    binding: 'Esc',
    enabled: (context) => !!context.hasSelection && !context.reading,
    matches: (e) => letter(e, 'escape')
  },
  ...(
    [
      ['starredView', 'Starred', 'G S', 's'],
      ['remindersView', 'Reminders', 'G H', 'h'],
      ['doneView', 'Done', 'G O', 'o'],
      ['sentView', 'Sent', 'G E', 'e'],
      ['trashView', 'Trash', 'G T', 't'],
      ['spamView', 'Spam', '', '']
    ] as const
  ).map(([id, label, binding, sequence]) => ({
    id,
    label,
    binding,
    ...(sequence ? { sequence } : {}),
    enabled: (context: CommandContext) => !!context.hasAccount,
    matches: never
  })),
  {
    id: 'retry',
    label: 'Retry failed',
    binding: '',
    enabled: (context) =>
      !!(context.actionCanModify ?? context.canModify) && !!context.hasFailed && !context.busy,
    matches: never
  },
  {
    id: 'retryLabel',
    label: 'Choose another label',
    binding: '',
    enabled: (context) =>
      !!(context.actionCanModify ?? context.canModify) && !!context.failedLabel && !context.busy,
    matches: never
  },
  {
    id: 'select',
    label: 'Select conversation',
    binding: 'X',
    enabled: (context) => context.hasRows && !context.reading,
    matches: (e) => letter(e, 'x')
  },
  {
    id: 'selectAll',
    label: 'Select all',
    binding: '⌘A',
    enabled: (context) => context.hasRows && !context.reading,
    matches: (e) => macCommand(e, 'a')
  },
  {
    id: 'selectNext',
    label: 'Extend selection down',
    binding: '⇧J / ⇧↓',
    enabled: (context) => context.hasRows && !context.reading,
    matches: (e) => shifted(e, 'j') || shifted(e, 'arrowdown')
  },
  {
    id: 'selectPrevious',
    label: 'Extend selection up',
    binding: '⇧K / ⇧↑',
    enabled: (context) => context.hasRows && !context.reading,
    matches: (e) => shifted(e, 'k') || shifted(e, 'arrowup')
  },
  {
    id: 'undo',
    label: 'Undo',
    binding: 'Z',
    enabled: (context) =>
      !!context.canUndoDraft ||
      !!context.canUndoSplit ||
      (!!(context.actionCanModify ?? context.canModify) &&
        !!context.canUndo &&
        (!context.busy || !!context.actionPending)),
    matches: (e) => letter(e, 'z')
  },
  {
    id: 'reconcile',
    label: 'Check again',
    binding: '',
    enabled: (context) =>
      (context.actionConnected ?? context.connected) && !!context.hasOperation && !context.busy,
    matches: never
  },
  {
    id: 'search',
    label: 'Search mail',
    binding: '/',
    enabled: (context) => !!context.hasAccount,
    matches: (e) => letter(e, '/')
  },
  {
    id: 'inbox',
    label: 'Inbox',
    binding: 'G I',
    sequence: 'i',
    enabled: () => true,
    matches: never
  },
  {
    id: 'nextSplit',
    label: 'Next tab',
    binding: 'Tab',
    enabled: (context) => !!context.hasTabs && !context.reading,
    matches: (e) => letter(e, 'tab')
  },
  {
    id: 'previousSplit',
    label: 'Previous tab',
    binding: '⇧Tab',
    enabled: (context) => !!context.hasTabs && !context.reading,
    matches: (e) => shifted(e, 'tab')
  },
  {
    id: 'navigation',
    label: 'Navigation',
    // As macOS Mail shows its mailbox list.
    binding: '⇧⌘M',
    enabled: () => true,
    matches: (e) => shiftCommand(e, 'm')
  },
  {
    id: 'allInboxes',
    label: 'All inboxes',
    binding: 'G A',
    sequence: 'a',
    enabled: (context) => (context.accountTitles?.length ?? 0) > 1,
    matches: never
  },
  // ⌘1 to ⌘9: the account menu's accounts in order (Ctrl+1 to Ctrl+9 on Windows). ⌘0 stays View →
  // Actual Size.
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map(
    (n): Definition => ({
      id: `account${n}` as CommandId,
      label: `Account ${n}`,
      binding: `⌘${n}`,
      enabled: (context) => (context.accountTitles?.length ?? 0) > 1 && n <= context.accountTitles!.length,
      matches: (e) => macCommand(e, String(n))
    })
  ),
  {
    id: 'palette',
    label: 'Find a command',
    binding: '⌘K',
    enabled: () => true,
    matches: (e) => macCommand(e, 'k')
  },
  {
    id: 'settings',
    label: 'Settings',
    binding: '⌘,',
    enabled: () => true,
    matches: (e) => macCommand(e, ',')
  },
  {
    id: 'checkUpdates',
    label: 'Check for updates',
    binding: '',
    enabled: (context) => !!context.canUpdate,
    matches: never
  },
  {
    id: 'restartUpdate',
    label: 'Restart to update',
    binding: '',
    enabled: (context) => !!context.updateReady,
    matches: never
  },
  {
    id: 'refresh',
    label: 'Refresh inbox',
    binding: '⌘R',
    enabled: (context) => context.connected && !context.busy,
    matches: (e) => macCommand(e, 'r')
  },
  {
    id: 'next',
    label: 'Next conversation',
    binding: 'J / ↓',
    enabled: (context) => context.hasRows && context.hasNext !== false,
    matches: (e) => letter(e, 'j') || letter(e, 'arrowdown')
  },
  {
    id: 'previous',
    label: 'Previous conversation',
    binding: 'K / ↑',
    enabled: (context) => context.hasRows && context.hasPrevious !== false,
    matches: (e) => letter(e, 'k') || letter(e, 'arrowup')
  },
  {
    id: 'open',
    label: 'Open conversation',
    binding: '↵ / →',
    enabled: (context) => context.hasRows && !context.reading,
    matches: (e) => letter(e, 'enter') || letter(e, 'arrowright')
  },
  {
    id: 'back',
    label: 'Back to list',
    binding: 'Esc / ←',
    enabled: (context) => context.reading,
    matches: (e) => letter(e, 'escape') || letter(e, 'arrowleft')
  }
]
// The mail commands as Volplane AI describes the app: each command with a key as "Label: key",
// and the labels of those reached only through the command palette.
export function commandGuide() {
  const keyed = definitions.filter((entry) => entry.binding)
  return {
    keys: keyed.map((entry) => `${entry.label}: ${bindingLabel(entry.binding)}`),
    palette: [
      ...new Set(definitions.filter((entry) => !entry.binding).map((entry) => entry.label))
    ].filter((label) => !keyed.some((entry) => entry.label === label))
  }
}
// A command's label, for the native menu while no window offers the command.
export const commandLabel = (id: CommandId) =>
  definitions.find((entry) => entry.id === id)!.label
export function readerShortcut(input: ShortcutInput): ReaderShortcutId | undefined {
  return READER_SHORTCUT_IDS.find((id) =>
    definitions.find((command) => command.id === id)!.matches(input)
  )
}
export function createCommands(
  context: CommandContext,
  handlers: Record<CommandId, Command['execute']>
): Command[] {
  return definitions.map((entry) => {
    // While reading, J/K move between conversations; arrows keep scrolling the message.
    const conversationStep = context.reading && (entry.id === 'next' || entry.id === 'previous')
    // From the list beside the reader, Enter moves into the reader; Reply all keeps ⇧R.
    const listReply = entry.id === 'replyAll' && !context.reading
    const account = /^account([1-9])$/.exec(entry.id)
    const title = account ? context.accountTitles?.[Number(account[1]) - 1] : undefined
    return {
      ...entry,
      label:
        entry.id === 'back' && context.searching && !context.split
          ? 'Back to results'
          : entry.id === 'toggleRead'
            ? context.anyUnread ? 'Mark read' : 'Mark unread'
          : entry.id === 'refresh' && context.mailbox
            ? 'Refresh'
            : title
              ? `Switch to ${title}`
              : entry.label,
      binding: conversationStep
        ? entry.id === 'next'
          ? 'J'
          : 'K'
        : listReply
          ? '⇧R'
          : entry.binding,
      matches: conversationStep
        ? (e: ShortcutInput) => letter(e, entry.id === 'next' ? 'j' : 'k')
        : listReply
          ? (e: ShortcutInput) => shifted(e, 'r')
          : entry.matches,
      enabled: entry.enabled(context),
      execute: handlers[entry.id]
    }
  })
}
export function isTyping(target: EventTarget | null) {
  return (
    target instanceof HTMLElement &&
    !!target.closest('input,textarea,select,[contenteditable="true"],[role="textbox"]')
  )
}
export const SEQUENCE_TIMEOUT = 1000
export const startsSequence = (e: ShortcutInput) => letter(e, 'g')
// From inside a message body (main's reader key route): the view the key after G opens, so G I is
// the Inbox there too and never I's sender card.
export function readerSequence(input: ShortcutInput): ReaderShortcutId | undefined {
  return READER_SHORTCUT_IDS.find((id) => {
    const sequence = definitions.find((command) => command.id === id)!.sequence
    return !!sequence && letter(input, sequence)
  })
}
export function sequenceCommand(commands: UiCommand[], e: ShortcutInput) {
  return commands.find(
    (command) => command.enabled && !!command.sequence && letter(e, command.sequence)
  )
}

const COMPOSER_ENTRIES = [
  ['snippets', 'Insert snippet', ''],
  ['saveSnippet', 'Save as snippet', ''],
  ['saveSignature', 'Save as signature', ''],
  ['sendLater', 'Send later', ''],
  ['send', 'Send', '⌘↵'],
  ['sendArchive', 'Send & archive', ''],
  ['include', 'Include original attachments', ''],
  ['save', 'Save draft', '⌘S'],
  ['upload', 'Save draft to Gmail', ''],
  ['check', 'Check for changes in Gmail', ''],
  ['attach', 'Attach files', ''],
  ['discard', 'Discard draft', ''],
  ['popout', 'Open in new window', ''],
  ['popin', 'Return to main window', ''],
  ['close', 'Close draft', 'Esc'],
  ['bold', 'Bold', '⌘B'],
  ['italic', 'Italic', '⌘I'],
  ['quote', 'Quote', ''],
  ['link', 'Link', '⌘K'],
  ['plain', 'Switch between rich and plain text', ''],
  ['cc', 'Cc', ''],
  ['bcc', 'Bcc', ''],
  ['subject', 'Edit subject', '']
] as const
export type ComposerCommandId = (typeof COMPOSER_ENTRIES)[number][0]
export const COMPOSER_COMMAND_IDS: ComposerCommandId[] = COMPOSER_ENTRIES.map(([id]) => id)
const composerKeys: Partial<Record<ComposerCommandId, (e: ShortcutInput) => boolean>> = {
  send: (e) => macCommand(e, 'enter'),
  save: (e) => macCommand(e, 's'),
  close: (e) => letter(e, 'escape'),
  bold: (e) => macCommand(e, 'b'),
  italic: (e) => macCommand(e, 'i'),
  link: (e) => macCommand(e, 'k')
}
export function composerCommands(
  context: {
    busy: boolean
    rich: boolean
    connected: boolean
    conflict: boolean
    uncertain: boolean
    locked?: boolean
    modal?: boolean
    // Focus is in the message body, where ⌘K is Link; in the other fields it finds a command.
    inBody?: boolean
    // A reply keeps its subject folded away until asked for.
    subjectHidden?: boolean
  },
  handlers: Record<ComposerCommandId, () => void>
) {
  return COMPOSER_ENTRIES.map(([id, label, binding]) => ({
    id,
    label,
    binding: id === 'link' && !context.inBody ? '' : binding,
    execute: handlers[id],
    matches: composerKeys[id] ?? never,
    enabled:
      !context.busy &&
      !context.modal &&
      (id !== 'subject' || !!context.subjectHidden) &&
      (!context.locked || ['save', 'close', 'popin', 'popout'].includes(id)) &&
      (!['bold', 'italic', 'quote', 'link'].includes(id) || context.rich) &&
      (!['send', 'sendLater', 'sendArchive', 'include', 'upload', 'check'].includes(id) ||
        context.connected) &&
      (!['send', 'sendLater', 'sendArchive', 'upload'].includes(id) ||
        (!context.conflict && !context.uncertain))
  }))
}

export function deliveryCommands(
  context: { state: string; busy: boolean },
  handlers: Record<'undo' | 'check' | 'retry' | 'returnDraft', () => void>
) {
  return (
    [
      ['undo', 'Undo', 'delayed'],
      ['check', 'Check again', 'uncertain'],
      ['retry', 'Send again…', 'uncertain'],
      ['returnDraft', 'Return to draft', 'failed']
    ] as const
  ).map(([id, label, state]) => ({
    id,
    label,
    enabled: !context.busy && context.state === state,
    execute: handlers[id]
  }))
}

export type UiCommand = Omit<Command, 'id'> & { id: CommandId | ComposerCommandId }
export const UI_COMMAND_IDS = [...MAIL_COMMAND_IDS, ...COMPOSER_COMMAND_IDS]
export type CommandProjection = Pick<UiCommand, 'id' | 'label' | 'binding' | 'enabled'>
// Layout-generated characters are intentional: a Turkish key's produced letter,
// rather than its US physical position, selects a command. Never run through IME.
export function commandForKey(commands: UiCommand[], event: KeyboardEvent, blocked = false) {
  if (blocked || event.defaultPrevented || event.isComposing || event.keyCode === 229)
    return undefined
  const typing = isTyping(event.target)
  return commands.find(
    (command) =>
      command.enabled &&
      (!event.repeat || SCROLL_COMMAND_IDS.includes(command.id as CommandId)) &&
      (!typing || ['palette', 'settings', 'askAi'].includes(command.id)) &&
      command.matches(event)
  )
}

export function scheduleCommands(
  context: { state: string; busy: boolean; handoff: boolean; draft: boolean },
  handlers: Record<'edit' | 'cancel' | 'resume' | 'open' | 'editDraft', () => void>
) {
  return (
    [
      ['open', 'Open'],
      ['edit', 'Change time'],
      ['resume', 'Resume now'],
      ['editDraft', 'Edit draft'],
      ['cancel', context.state === 'returned' ? 'Remove' : 'Cancel']
    ] as const
  ).map(([id, label]) => ({
    id,
    label,
    execute: handlers[id],
    enabled:
      !context.busy &&
      (id === 'open' ||
        (!context.handoff &&
          !['sent', 'uncertain', 'cancelled'].includes(context.state) &&
          (id !== 'resume' || context.state === 'overdue') &&
          (id !== 'editDraft' || context.draft)))
  }))
}

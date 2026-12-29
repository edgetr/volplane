import {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEventHandler,
  type ReactNode
} from 'react'
import { flushSync } from 'react-dom'
import type { AskView } from '../shared/ai'
import * as Dialog from '@radix-ui/react-dialog'
import { Command as Palette } from 'cmdk'
import type { RowKey } from '../shared/lists'
import {
  type AccountRow,
  type AllInboxes,
  type Snapshot,
  type Thread,
  type SearchResult,
  type MailAction,
  type MailBulk,
  type MailOperation,
  type Label,
  type LabelDelta,
  type Request,
  type Result,
  type Row
} from '../shared/contracts'
import type { Split, WorkflowState } from '../shared/workflow'
import { noiseSource } from '../shared/noise'
import {
  createCommands,
  commandForKey,
  isReaderFrameName,
  isTyping,
  sequenceCommand,
  startsSequence,
  SCROLL_COMMAND_IDS,
  SEQUENCE_TIMEOUT,
  type Command,
  type CommandId,
  type UiCommand,
  type CommandProjection
} from '../shared/commands'
import { withLeadingText } from './draft-text'
import {
  AskAi,
  Composer,
  ReminderPicker,
  Schedules,
  SettingsContent,
  StyleStudio,
  Tour,
  useLoaded
} from './lazy'
import { DiscardToast, useDraftDiscard } from './DraftDiscard'
import { Outbox } from './Delivery'
import { parseDraftAddresses, type DraftFields, type DraftView } from '../shared/drafts'
import { AiProviderSettings, useAi } from './AiProvider'
import { useTour } from './tour'
import type { Delivery } from '../shared/deliveries'
import { DeliveryLine, DeliveryOffer, useDeliveries } from './Deliveries'
import { CleanStartDialog, CleanToast } from './CleanStart'
import { AiSetupCard } from './AiSetupCard'
import {
  SuggestedReplies,
  DraftedReply,
  ThreadSummary,
  generate,
  liveRequest,
  type Ai,
  type SourceInfo
} from './Ai'
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings'
import { SEARCH_SYNTAX, searchWords } from '../shared/search'
import { mailLinks, READER_SANDBOX } from './mail-document'
import { useVerdicts } from './use-verdicts'
import { groupHeaderHeight, groupRows, itemOffsets, listWindow, resizedListTop } from './date-groups'
import {
  actionDelta,
  conversationOutcomes,
  itemDone,
  partlyUndone,
  revertible,
  undoOutcomes,
  undoPending
} from '../shared/actions'
import { useItemMenu } from './ItemMenu'
import { escapeFor, focusHeld, heldSince, layerOpen } from './layers'
import { READER_MIN, askDock } from './docking'
import { BAR_ITEM, barKeys, firstItem, listKeys } from './list-keys'
import { FrameAnchor, MessageBoundary, MessageCard, ThreadHistory, threadLabels } from './Reader'
import { MailRow, checksRow, type RowHandlers, type RowTips } from './MailRow'
import { timingEnd, timingStart } from './perf-marks'
import { QuickReply, draftPreview, replyName, useReplyDraft, type ReplyField } from './QuickReply'
import { Sidebar, type NavEntry } from './Sidebar'
import { messageLogo as messageLogoItem, retrySenderLogos, rowLogo as rowLogoItem, useSenderLogos, type SenderActions } from './SenderPopover'
import { Indicator, listItemKey, scrollAim, scrollStep, useListMotion } from './motion'
import { ACCOUNT_HUES, AccountQuickSettings } from './AccountQuickSettings'
import { AddAccount } from './AddAccount'
import { FirstRun } from './FirstRun'
import { InboxZeroArt } from './Envelope'
import { accountTitle, type AccountsView, type ConnectAccount } from '../shared/accounts'
import { UpdateControl, updateNoticed, useUpdates } from './Update'
import {
  ContextMenu,
  FILEVAULT_OFF,
  OpenFileVault,
  useFileVault,
  IconButton,
  Kbd,
  Menu,
  MenuItem,
  MenuSeparator,
  Spinner,
  compactCount,
  displaySender,
  errorMessage,
  exactCount,
  shortDate,
  tip
} from './ui'
import {
  AllInboxesIcon,
  ArchiveIcon,
  ArrowLeftIcon,
  AskIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  ScheduledIcon,
  BellIcon,
  CloseIcon,
  CommandIcon,
  ComposeIcon,
  EnvelopeOpenIcon,
  ForwardIcon,
  DraftsIcon,
  GearIcon,
  InboxIcon,
  MailIcon,
  MoreIcon,
  OutboxIcon,
  QuestionIcon,
  RefreshIcon,
  ReplyAllIcon,
  SearchIcon,
  SentIcon,
  SpamIcon,
  SuggestIcon,
  StarIcon,
  TagIcon,
  TrashIcon
} from './icons'
import { bindingLabel } from '../shared/keys'
import { shortcutSections } from './shortcut-sheet'
import { paletteGroups, paletteMatches, rememberRecent } from './palette'

const initial: Snapshot = {
  status: {
    connection: 'setup',
    configured: false,
    account: null,
    sync: 'idle',
    notice: null,
    lastSync: null,
    hasMore: false,
    cachedCount: 0,
    canModify: false
  },
  rows: []
}
const mailboxLabels = {
  TRASH: 'Trash',
  SPAM: 'Spam',
  STARRED: 'Starred',
  DONE: 'Done',
  REMINDERS: 'Reminders'
} as const
const askViews = { TRASH: 'trash', SPAM: 'spam', STARRED: 'starred', DONE: 'done', REMINDERS: 'reminders' } as const
// The navigation's views below the Inbox and Starred, each with the view it opens.
const DRAWER_VIEWS = [
  ['sentView', null],
  ['drafts', null],
  ['scheduled', null],
  ['outbox', null],
  ['trashView', 'TRASH'],
  ['spamView', 'SPAM']
] as const
const NAV_ICONS: Record<(typeof DRAWER_VIEWS)[number][0], ReactNode> = {
  sentView: <SentIcon />,
  drafts: <DraftsIcon />,
  scheduled: <ScheduledIcon />,
  outbox: <OutboxIcon />,
  trashView: <TrashIcon />,
  spamView: <SpamIcon />
}
// The navigation footer's commands.
const DRAWER_FOOTER = [
  ['help', <QuestionIcon />],
  ['palette', <CommandIcon />],
  ['settings', <GearIcon />]
] as const
// An open conversation's controls: Back, previous and next at its left, the tools at its right.
const READER_BAR = '.thread-view > .thread-nav, .thread-view > .floating-tools'
const READER_ACTIONS = '.thread-view .thread-actions'
// What the navigation lists, whose keys therefore work while focus is in it.
const DRAWER_COMMANDS: readonly CommandId[] = [
  'navigation',
  'allInboxes',
  'inbox',
  'starredView',
  'remindersView',
  'doneView',
  ...DRAWER_VIEWS.map(([id]) => id),
  ...DRAWER_FOOTER.map(([id]) => id),
  ...([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `account${n}`) as CommandId[])
]
// Unread leaves read conversations out of the view on screen; Waiting on you shows only the
// Inbox's (or All inboxes') conversations waiting on the user's reply.
const filterLabels = { UNREAD: 'Unread', WAITING: 'Waiting on you' } as const
// The Unread filter's rows, with the conversation just read kept where it was until the cursor
// moves on: in its place among them while the view still lists it, else at its date.
function unreadWithKept(list: Row[], kept: Row | null) {
  if (!kept) return list.filter((row) => row.unread)
  if (list.some((row) => row.id === kept.id))
    return list.filter((row) => row.unread || row.id === kept.id)
  const unread = list.filter((row) => row.unread)
  const at = unread.findIndex((row) => row.date < kept.date || (row.date === kept.date && row.id > kept.id))
  return at < 0 ? [...unread, kept] : [...unread.slice(0, at), kept, ...unread.slice(at)]
}
// The list and the reader side by side from this content width (CSS pixels, so after zoom).
const SIDE_BY_SIDE = '(min-width: 1100px)'
// Widths (CSS pixels) that decide whether the list and the reader fit side by side, and what is
// left for Ask AI (docking.ts): styles.css --rail, --rail-expanded and --list-width, and the
// reader's least readable width.
const NAV_RAIL = 64
const NAV_EXPANDED = 232
const LIST_WIDTH = 380
// All inboxes pages on its own, whichever account is on screen.
const ALL_PAGING = 'all'
// A read the window makes itself, by opening a conversation or by its staying beside the list:
// 'silent', which no toast or Undo is about.
type Automatic = false | 'silent'
// Where focus is when the user turned from the list to something else: the conversation beside
// it then never counts as read by staying there.
const FOCUS_AWAY =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [data-layer="ask"], [data-layer="composer"], .search-field'
// Surfaces opened over or beside the reader (dialogs, menus, palette, Ask AI, composer) that
// temporarily take focus without returning the user to the list.
const READER_OVERLAY =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [data-layer="ask"], [data-layer="composer"]'
// How long a conversation the cursor shows beside the list stays on screen before it counts as
// read, so stepping through the list with J and K marks nothing read on the way.
const READ_DWELL = 1000
// The longest the list's first paint waits for what decides the room over its rows.
const LAYOUT_WAIT_MS = 600
// How many rows past those drawn have their sender logos asked for ahead.
const LOGO_AHEAD = 40
// A row's place in its list, and a page added after the rows a view has (none twice).
const rowKey = (row: Snapshot['rows'][number]): RowKey => ({ date: row.date, id: row.id })
const appended = (rows: Snapshot['rows'], page: Snapshot['rows']) => {
  const ids = new Set(rows.map((row) => row.id))
  return [...rows, ...page.filter((row) => !ids.has(row.id))]
}
// What in a status decides the lists on screen: mail changed (`revision`), a timer did (`schedules`:
// a snooze set, returned or missed hides or shows a conversation with no mail changed), or the
// account, its connection, write access or reminders did.
const listChange = (status: Snapshot['status']) =>
  [status.account?.id ?? '', status.revision ?? '', status.schedules ?? '', status.connection, status.canModify, status.reminders ?? 0].join('\u0000')
// What a dialog whose part couldn't load says (lazy.tsx); asking again tries again.
const PART_FAILED = { settings: 'Settings couldn’t open. Try again.', scheduled: 'Scheduled couldn’t open. Try again.' }
const SENT_SEARCH = 'in:sent'
type Prediction = { action: MailAction; labelId?: string; threadIds: string[] }
// A list an action's prediction applies to: the Inbox, a mailbox view, a split or search results.
type Projection = 'inbox' | keyof typeof mailboxLabels | 'search' | Split
type AccountView = {
  selected: string | null
  query: string
  searchOpen: boolean
  searchActive: boolean
  searchStopped: boolean
  searchResult: SearchResult | null
  mailboxView: keyof typeof mailboxLabels | null
  mailboxRows: Row[]
  activeSplit: string | null
  filter: 'all' | keyof typeof filterLabels
  scroll: number
  askOpen: boolean
}
// Whether a conversation leaves a list once an action makes this label change to it, decided for
// each list on its own: the Inbox and every split lose what leaves the Inbox, a custom split also
// what loses one of its labels, Starred what loses its star, Trash and Spam what leaves them, and
// Done what goes back to the Inbox.
// Moving to Trash or Spam takes it out of every list but those, whatever its row's labels say (a
// sibling message already in Trash puts TRASH on the row, so the change adds nothing there).
// Search results keep their conversations until the search runs again.
function leavesList(projection: Projection, action: MailAction, delta: LabelDelta) {
  if (projection === 'search') return false
  // A reminder stays whatever happens to its conversation, Trash and Spam included, as main lists it.
  if (projection === 'REMINDERS') return false
  if (projection === 'TRASH' || projection === 'SPAM') return delta.remove.includes(projection)
  if (action === 'trash' || action === 'spam') return true
  if (projection === 'STARRED') return delta.remove.includes('STARRED')
  if (projection === 'DONE') return delta.add.includes('INBOX')
  return (
    delta.remove.includes('INBOX') ||
    (projection !== 'inbox' &&
      projection.kind === 'custom' &&
      projection.labels.some((label) => delta.remove.includes(label)))
  )
}
// The optimistic view of one action in one list: its rows leave the list or take the label change.
function predicted<T extends Row>(list: T[], p: Prediction, projection: Projection): T[] {
  return list.flatMap((row) => {
    if (!p.threadIds.includes(row.id)) return [row]
    const delta = actionDelta(row.labels, p.action, p.labelId)
    if (leavesList(projection, p.action, delta)) return []
    const labels = [...row.labels.filter((label) => !delta.remove.includes(label)), ...delta.add]
    return [
      {
        ...row,
        labels,
        unread: p.action === 'read' ? false : p.action === 'unread' ? true : row.unread
      }
    ]
  })
}
// The most conversations one selection holds; main runs an action on it as a bulk action.
const SELECTION_CAP = 100
const pastTense: Record<MailAction, string> = {
  archive: 'Marked done',
  inbox: 'Moved to Inbox',
  read: 'Marked read',
  unread: 'Marked unread',
  star: 'Starred',
  unstar: 'Star removed',
  trash: 'Moved to Trash',
  restore: 'Moved to Inbox',
  spam: 'Marked as spam',
  notSpam: 'Moved to Inbox',
  applyLabel: 'Label applied',
  removeLabel: 'Label removed',
  move: 'Moved'
}
// What an action did to more than one conversation ("12", or "40 of 45"), as a sentence.
const manyDone: Record<MailAction, (count: number | string) => string> = {
  archive: (n) => `Marked ${n} conversations done`,
  inbox: (n) => `Moved ${n} conversations to Inbox`,
  read: (n) => `Marked ${n} conversations read`,
  unread: (n) => `Marked ${n} conversations unread`,
  star: (n) => `Starred ${n} conversations`,
  unstar: (n) => `Removed the star from ${n} conversations`,
  trash: (n) => `Moved ${n} conversations to Trash`,
  restore: (n) => `Moved ${n} conversations to Inbox`,
  spam: (n) => `Marked ${n} conversations as spam`,
  notSpam: (n) => `Moved ${n} conversations to Inbox`,
  applyLabel: (n) => `Labeled ${n} conversations`,
  removeLabel: (n) => `Removed the label from ${n} conversations`,
  move: (n) => `Moved ${n} conversations`
}
// When the last sync finished, as the activity button's hover says it.
const syncedAgo = (at: number, now = Date.now()) => {
  const minutes = Math.floor((now - at) / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  return `at ${new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
}
// Actions that take a conversation out of the list on screen: their toast names it, since it is no
// longer there to see.
const LEAVING: MailAction[] = ['archive', 'inbox', 'trash', 'restore', 'spam', 'notSpam', 'move']
// What an action did, as its toast says it: where the conversation went (a draft taken out of
// Trash goes back to Drafts, not the Inbox), and for one that left the list, which one.
const doneLabel = (action: MailAction, count: number, subject?: string, drafts = false) => {
  if (count > 1) return manyDone[action](count)
  const done = drafts && (action === 'restore' || action === 'notSpam') ? 'Moved to Drafts' : pastTense[action]
  return subject !== undefined && LEAVING.includes(action) ? `${done}: ${subject || '(No subject)'}` : done
}
// Messages an action did not change: failed, uncertain, or never sent after another failed; for
// an Undo, also those it reverted except labels changed since.
const unsettled = (value: MailOperation) =>
  ['confirmed', 'reconciled', 'uncertain'].includes(value.state)
    ? value.items.filter((item) => !itemDone(item) || partlyUndone(item))
    : []
const needsReview = (value: MailOperation) =>
  value.state === 'uncertain' || value.state === 'queued' || unsettled(value).length > 0
// Every batch of the bulk action an operation belongs to (main undoes them together), else it.
const batchesOf = (value: MailOperation, list: MailOperation[]) =>
  value.group
    ? [value, ...list.filter((item) => item.group?.id === value.group!.id && item.id !== value.id)]
    : [value]
const undoable = (value: MailOperation) => !value.undoneBy && value.items.some(revertible)
const newestFirst = (a: MailOperation, b: MailOperation) => b.createdAt - a.createdAt
// What Z steps back through, from the journal: the user's own actions that no Undo has reverted,
// newest first, a bulk action's batches as one (shown by its newest). An Undo is never one of them,
// so it can't be undone; a silent read and a change Volplane made on its own (automatic cleanup)
// aren't the user's actions; an action Gmail confirmed nothing of has nothing to undo and is
// passed over.
const undoEntries = (list: MailOperation[]) => {
  const seen = new Set<string>()
  const entries: MailOperation[] = []
  for (const value of [...list].sort(newestFirst)) {
    const key = value.group?.id ?? value.id
    if (value.undoOf || value.silent || value.automatic || value.state === 'cancelled' || seen.has(key)) continue
    seen.add(key)
    if (batchesOf(value, list).some(undoable)) entries.push(value)
  }
  return entries
}
// A success toast stays this long; one that needs the user stays until it is dealt with.
const TOAST_MS = 3000
// How far Undo got with the action a compensation undid, from the operations the window holds:
// its conversations, how many were undone, and whether Undo again has anything left to revert.
const undoProgress = (value: MailOperation, list: MailOperation[]) => {
  const original = list.find((item) => item.id === value.undoOf)
  if (!original) return null
  const batches = batchesOf(original, list)
  const compensations = list.filter((item) => batches.some((batch) => batch.id === item.undoOf))
  const outcomes = [...undoOutcomes(batches, compensations).values()]
  return {
    total: outcomes.length,
    undone: outcomes.filter((outcome) => outcome === 'undone').length,
    again: batches.some((batch) => undoPending(batch, compensations).length > 0)
  }
}
const undoLabel = (value: MailOperation, list: MailOperation[]) => {
  if (value.state === 'uncertain') return 'Undo uncertain'
  const progress = undoProgress(value, list)
  if (!progress?.total)
    return unsettled(value).length
      ? `Undo: ${unsettled(value).length} messages need review`
      : 'Undone'
  return progress.undone === progress.total
    ? 'Undone'
    : `Undid ${progress.undone} of ${progress.total} conversation${progress.total === 1 ? '' : 's'}`
}
const recipientNames = (list: string) => {
  try {
    return parseDraftAddresses(list)
      .map((person) => person.name.trim() || person.address)
      .join(', ')
  } catch {
    return list
  }
}
// `split` lists the custom splits for Move to Split; the others act on labels.
type PickerMode = 'applyLabel' | 'removeLabel' | 'move' | 'split'
// The row a context menu was opened on, the threads it acts on, and where it opens.
type RowMenu = { id: string; x: number; y: number; above?: number }
type ReplyMode = 'reply' | 'replyAll' | 'forward'
type ReplyRequest = {
  accountId: string
  threadId: string
  sourceMessageId?: string
  key: string
  mode: ReplyMode
  // Escape on the empty field, or Discard at a native close, gave the reply up.
  given: boolean
  // The draft main was last asked to make for it.
  creating?: Promise<DraftView>
}
// A draft made for a reply, until its composer takes the conversation's text. `created` is the
// draft as made, before any save into it; `closing` is a native close saving that text into it
// meanwhile.
// `kept` marks a reply draft that already existed and was opened again, never one made for the
// text, so it is never discarded with it.
type ReplyHandoff = {
  draft: DraftView
  created: DraftView
  key: string
  closing?: Promise<void>
  kept?: boolean
}
// How long a native close waits for reply drafts still being created before it asks.
const CLOSE_CREATE_WAIT = 5000

export function App() {
  const [workflow, setWorkflow] = useState<Result<'workflow'> | null>(null)
  const [activeSplit, setActiveSplit] = useState<string | null>(null)
  const splitRef = useRef<string | null>(null)
  splitRef.current = activeSplit
  // A wide window (its content width at the window's zoom) can show the list and the reader side
  // by side, the reader showing the conversation at the list's cursor (`sideBySide` below), and
  // keeps the navigation's labels beside the mail.
  const [wide, setWide] = useState(() => matchMedia(SIDE_BY_SIDE).matches)
  const [viewWidth, setViewWidth] = useState(() => innerWidth)
  useEffect(() => {
    const query = matchMedia(SIDE_BY_SIDE)
    const changed = () => setWide(query.matches)
    const resized = () => setViewWidth(innerWidth)
    query.addEventListener?.('change', changed)
    addEventListener('resize', resized)
    return () => {
      query.removeEventListener?.('change', changed)
      removeEventListener('resize', resized)
    }
  }, [])
  // Keyboard focus is in the reader beside the list (side by side): the reader's keys apply there.
  // Dialogs, menus, composers and Ask AI opened from the reader keep it active until focus
  // returns to the list or navigation.
  const [inReader, setInReader] = useState(false)
  useEffect(() => {
    const track = (event: FocusEvent) => {
      const active =
        event.type === 'focusout'
          ? event.relatedTarget instanceof Element
            ? event.relatedTarget
            : null
          : document.activeElement
      if (!active) return
      if (active.closest('.thread-view')) {
        setInReader(true)
      } else if (!active.closest(READER_OVERLAY)) {
        if (active.closest('.list-pane')) explicitOpen.current = null
        setInReader(false)
      }
    }
    document.addEventListener('focusin', track)
    document.addEventListener('focusout', track)
    return () => {
      document.removeEventListener('focusin', track)
      document.removeEventListener('focusout', track)
    }
  }, [])
  // All inboxes: every account's Inbox in one list. The account on screen follows the conversation
  // at the cursor, so reading, actions, replies and AI each belong to that conversation's account.
  const [allInboxes, setAllInboxes] = useState(false)
  const allInboxesRef = useRef(allInboxes)
  allInboxesRef.current = allInboxes
  const [allRows, setAllRows] = useState<AccountRow[]>([])
  const [allTotal, setAllTotal] = useState(0)
  const popupId = new URLSearchParams(location.search).get('draft')
  const [activeDraft, setActiveDraft] = useState<DraftView | null>(null)
  const activeDraftId = useRef<string | null>(null)
  activeDraftId.current = activeDraft?.id ?? null
  const accountRef = useRef<string | null>(null)
  const accountGeneration = useRef(0)
  const accountTransition = useRef(false)
  const labelReadVersion = useRef(0)
  const accountIsCurrent = (id: string, generation: number) =>
    accountRef.current === id && accountGeneration.current === generation && !accountTransition.current
  const accountViews = useRef(new Map<string, AccountView>())
  // Moves when an account is chosen (not when All inboxes follows the cursor to another account).
  const sessionGeneration = useRef(0)
  const [accounts, setAccounts] = useState<AccountsView | null>(null)
  const accountsRef = useRef(accounts)
  accountsRef.current = accounts
  const [accountSetup, setAccountSetup] = useState<{ personal?: boolean; replaceAccountId?: string } | null>(null)
  const [accountNavigation, setAccountNavigation] = useState<{
    messageId?: string
    accountId: string
    id: string
    draft: boolean
  } | null>(null)
  // Text typed into a conversation's reply field, per account and conversation. The field shows
  // it; the next draft opened from that conversation takes it into its body.
  const [replyTexts, setReplyTexts] = useState<Record<string, string>>({})
  const replyTextsRef = useRef(replyTexts)
  // Reply opens under way, by conversation.
  const replyRequests = useRef(new Map<string, ReplyRequest>())
  // The open conversation's reply field.
  const replyField = useRef<ReplyField>(null)
  // Main knows whether this window holds reply text no composer has taken, or a reply draft being
  // made for it, so a native close or quit saves that first (src/main/close.ts).
  const heldInput = useRef<boolean | null>(false)
  const publishInput = () => {
    const held =
      replyRequests.current.size > 0 || Object.values(replyTextsRef.current).some(Boolean)
    if (held === heldInput.current) return
    heldInput.current = held
    window.volplane.holdInput({ held }).catch(() => {
      // Main may not know; the next change says it again.
      if (heldInput.current === held) heldInput.current = null
    })
  }
  const setReplyText = (key: string, text: string) => {
    const { [key]: _previous, ...rest } = replyTextsRef.current
    replyTextsRef.current = text ? { ...rest, [key]: text } : rest
    setReplyTexts(replyTextsRef.current)
    publishInput()
  }
  // Reply drafts whose composer has not taken the conversation's text yet, by draft ID.
  const replyHandoffs = useRef(new Map<string, ReplyHandoff>())
  // The draft just made here for the composer opening with it, which discards it if it closes
  // as it was made. Only that composer: replacing, closing or popping it out ends the claim, and a
  // draft opened again (from Drafts, Undo or a pop-in) arrives as another copy, never fresh.
  const freshDraft = useRef<DraftView | null>(null)
  // Reply drafts the reply box made in this window, as made (the newest few), by draft ID. One
  // opened again from its conversation's reply box is compared against that (`reopenedReply`), so
  // emptied of its writing again it is discarded on close like a fresh one. The claim ends as
  // `freshDraft`'s does.
  const madeReplies = useRef(new Map<string, DraftView>())
  const reopenedReply = useRef<{ draft: DraftView; made: DraftView } | null>(null)
  // Where the open composer sits, decided as it first shows and kept while it is open: a reply
  // opened with its conversation on screen docks at the bottom of that conversation, anything else
  // floats. A docked reply never moves to float over other mail (a composer mounted again would
  // start from the draft as it opened); it closes once its conversation leaves the screen.
  const composerPlace = useRef<{ draft: DraftView; docked: boolean } | null>(null)
  // A native close or quit under way: reply fields take no new text, and a reply draft made
  // meanwhile opens only if that close is cancelled. A read-only field also ignores the IME, whose
  // marked text is already in the field's value, so what the save reads is final.
  const [replyFrozen, setReplyFrozen] = useState(false)
  const closingInput = useRef<{ done: Promise<void>; thaw: () => void } | null>(null)
  const freezeReplies = () => {
    if (closingInput.current) return
    let thaw!: () => void
    const done = new Promise<void>((resolve) => (thaw = resolve))
    closingInput.current = { done, thaw }
    // At once, not at the next render, so no keystroke lands in between.
    if (replyField.current?.field) replyField.current.field.readOnly = true
    setReplyFrozen(true)
  }
  const thawReplies = () => {
    const closing = closingInput.current
    if (!closing) return
    closingInput.current = null
    if (replyField.current?.field) replyField.current.field.readOnly = false
    setReplyFrozen(false)
    closing.thaw()
  }
  // Saves a conversation's typed text into its reply draft, and again whenever the field changed
  // under the save, until the draft holds what the field holds; only then does the text leave the
  // field. Saves into one draft run in turn.
  const saveHandoff = (handoff: ReplyHandoff) => {
    const run = async () => {
      const text = () => replyTextsRef.current[handoff.key] ?? ''
      if (!text()) return handoff.draft
      const { accountId, id } = handoff.draft
      let stored = await window.volplane.draft({ accountId, id })
      const base = stored.fields
      let saved = ''
      while (text() !== saved) {
        const next = text()
        stored = await window.volplane.saveDraft({
          accountId,
          id,
          revision: stored.revision,
          fields: next ? withLeadingText(base, next) : base
        })
        saved = next
      }
      handoff.draft = stored
      if (saved) setReplyText(handoff.key, '')
      return stored
    }
    const result = (handoff.closing ?? Promise.resolve()).then(run)
    handoff.closing = result.then(
      () => {},
      () => {}
    )
    return result
  }
  // A close request for a draft this window has no composer for (it never opened, or the
  // renderer reloaded) holds no unsaved edits beyond a reply's typed text, which is saved into
  // the draft first; then it is acknowledged at the stored revision.
  useEffect(
    () =>
      window.volplane.onCloseDraft(({ id, token }) => {
        freezeReplies()
        const accountId = accountRef.current
        const handoff = replyHandoffs.current.get(id)
        if ((!handoff && activeDraftId.current === id) || !accountId) return
        void (async () => {
          try {
            const stored = handoff
              ? await saveHandoff(handoff)
              : await window.volplane.draft({ accountId, id })
            if (handoff && replyTextsRef.current[handoff.key])
              throw new Error('The reply text was not saved.')
            await window.volplane.ackComposerClose({
              accountId,
              id,
              token,
              revision: stored.revision
            })
          } catch {
            await window.volplane.cancelComposerClose({ accountId, id, token }).catch(() => {})
          }
        })()
      }),
    []
  )
  // A native close asks for every conversation's typed reply text before anything else. Reply
  // drafts still being made finish first (for a while), then each takes its conversation's text.
  // Text left with no draft is reported, and main asks whether to keep editing or discard it.
  const inputFlushes = useRef(Promise.resolve())
  // The text this window last reported unsaved, and the close token it reported it under.
  const reported = useRef<{ token: string; texts: [string, string][] } | null>(null)
  const report = (token: string) => {
    const texts = Object.entries(replyTextsRef.current).filter(([, text]) => text)
    reported.current = texts.length ? { token, texts } : null
    return texts.length > 0
  }
  const creations = (requests: ReplyRequest[]) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    return Promise.race([
      Promise.allSettled(requests.map((value) => value.creating)),
      new Promise((resolve) => (timer = setTimeout(resolve, CLOSE_CREATE_WAIT)))
    ]).finally(() => clearTimeout(timer))
  }
  useEffect(
    () =>
      window.volplane.onFlushInput((token) => {
        freezeReplies()
        inputFlushes.current = inputFlushes.current.then(async () => {
          let unsaved = true
          try {
            await creations([...replyRequests.current.values()])
            const latest = new Map<string, ReplyHandoff>()
            for (const handoff of replyHandoffs.current.values()) latest.set(handoff.key, handoff)
            await Promise.allSettled([...latest.values()].map(saveHandoff))
            unsaved = report(token)
          } catch {
            report(token)
          }
          await window.volplane.flushedInput({ token, unsaved }).catch(() => {})
        })
      }),
    []
  )
  // The user chose Discard: exactly the text reported under that token goes, so no reply draft,
  // and no composer stage after this, can take it. Replies still opening for it are given up; the
  // drafts made only for it, untouched, go back to main to be discarded.
  useEffect(
    () =>
      window.volplane.onDiscardInput((token) => {
        inputFlushes.current = inputFlushes.current.then(async () => {
          const dropped = new Set<string>()
          if (reported.current?.token === token)
            for (const [key, text] of reported.current.texts)
              if (replyTextsRef.current[key] === text) {
                dropped.add(key)
                setReplyText(key, '')
              }
          const opening = [...replyRequests.current.values()].filter(({ key }) => dropped.has(key))
          for (const request of opening) request.given = true
          await creations(opening)
          const drafts = [...replyHandoffs.current.values()]
            .filter(
              (handoff) =>
                dropped.has(handoff.key) && handoff.draft === handoff.created && !handoff.kept
            )
            .slice(0, 16)
            .map(({ draft }) => ({
              accountId: draft.accountId,
              id: draft.id,
              revision: draft.revision
            }))
          // Text that changed after the report is still the user's; main asks about it again.
          const unsaved = report(token)
          await window.volplane.droppedInput({ token, unsaved, drafts }).catch(() => {})
        })
      }),
    []
  )
  useEffect(() => window.volplane.onInputResumed(thawReplies), [])
  const [help, setHelp] = useState(false)
  const [resources, setResources] = useState(false)
  const [filter, setFilter] = useState<'all' | keyof typeof filterLabels>('all')
  const filterRef = useRef(filter)
  filterRef.current = filter
  // In the Unread filter, the conversation just read stays listed (and at the cursor) until the
  // cursor moves on, so reading it never moves the cursor to the next unread on its own.
  const [keptRead, setKeptRead] = useState<Row | null>(null)
  const [activeMessage, setActiveMessage] = useState<string | null>(null)
  const [expandedMessages, setExpandedMessages] = useState<string[]>([])
  const [composerProjection, setComposerProjection] = useState<CommandProjection[]>([])
  const composerCommandsRef = useRef<UiCommand[]>([])
  // The press of the current click landed beside the floating composer, not in it.
  const pressedOutside = useRef(false)
  const rowHadFocus = useRef(false)
  const resourceDestination = useRef<{ target: string; fallback: string } | null>(null)
  const dialogOrigin = useRef<HTMLElement | null>(null)
  const receiveComposerCommands = useCallback((commands: UiCommand[]) => {
    composerCommandsRef.current = commands
    const next = commands.map(({ id, label, binding, enabled }) => ({
      id,
      label,
      binding,
      enabled
    }))
    setComposerProjection((previous) =>
      JSON.stringify(previous) === JSON.stringify(next) ? previous : next
    )
  }, [])
  const [showOutbox, setShowOutbox] = useState(false)
  const [showScheduled, setShowScheduled] = useState(false)
  const [remindTarget, setRemindTarget] = useState<string | null>(null)
  const [draftList, setDraftList] = useState<DraftView[] | null>(null)
  const [snapshot, setSnapshot] = useState<Snapshot>(initial)
  const [loaded, setReady] = useState(false)
  // Whether the list has had its first paint, which waits for what decides the room over its rows
  // (`listLayoutKnown`); once drawn, it never goes back to waiting. The window is ready once both
  // are in, so what waits for it (the launch focus, the welcome) finds the list there.
  const [listLaidOut, setListLaidOut] = useState(false)
  const ready = loaded && listLaidOut
  const [selected, setSelected] = useState<string | null>(null)
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const [thread, setThread] = useState<Thread | null>(null)
  const [threadOwner, setThreadOwner] = useState<{ id: string; accountId: string } | null>(null)
  const threadOwnerRef = useRef(threadOwner)
  threadOwnerRef.current = threadOwner
  const openThreadOwner =
    thread && threadOwner?.id === thread.id ? threadOwner.accountId : null
  const threadRef = useRef<Thread | null>(null)
  threadRef.current = thread
  const [checked, setChecked] = useState<string[]>([])
  const [rowMenu, setRowMenu] = useState<RowMenu | null>(null)
  const [latestAction, setLatestAction] = useState<MailOperation | null>(null)
  const latestActionRef = useRef<MailOperation | null>(null)
  latestActionRef.current = latestAction
  const actionChain = useRef<Promise<unknown>>(Promise.resolve())
  const queuedActions = useRef(0)
  // Queued, unconfirmed actions; re-applied over every fresh cached view until each settles.
  const predictions = useRef<Prediction[]>([])
  // A row read again unchanged stays the same object, so the list's rows (MailRow.tsx) that show
  // it don't render again when a reload brings it back as it was.
  const sharedRows = useRef(new Map<string, { json: string; row: Row }>())
  const stable = <T extends Row>(list: T[]) => {
    const shared = sharedRows.current
    if (shared.size > 5000) shared.clear()
    return list.map((row) => {
      const key = `${(row as Partial<AccountRow>).accountId ?? ''}\u0000${row.id}`,
        json = JSON.stringify(row),
        known = shared.get(key)
      if (known?.json === json) return known.row as T
      shared.set(key, { json, row })
      return row
    })
  }
  const withPending = <T extends Row>(list: T[], projection: Projection) =>
    predictions.current.reduce((rows, p) => predicted(rows, p, projection), stable(list))
  // A split's own definition, for its rows' predictions; one no longer defined counts as the Inbox.
  const splitProjection = (state: WorkflowState | undefined, id: string): Projection =>
    state?.splits.find((split) => split.id === id) ?? 'inbox'
  const [operationList, setOperationList] = useState<MailOperation[]>([])
  const operationListRef = useRef(operationList)
  // The journal as the window holds it. The ref changes with the call, not with the next render,
  // so an Undo queued behind another already sees what that one reverted.
  const changeOperations = useCallback((update: (values: MailOperation[]) => MailOperation[]) => {
    operationListRef.current = update(operationListRef.current)
    setOperationList(operationListRef.current)
  }, [])
  const [freshAction, setFreshAction] = useState<string | null>(null)
  // A refresh the user asked for is running: only then does Refresh's icon turn.
  const [refreshing, setRefreshing] = useState(false)
  // The background download just finished while connected: its bar becomes a check for a
  // moment, then leaves the top bar.
  const [downloadDone, setDownloadDone] = useState(false)
  const downloading = useRef(false)
  // The conversation whose suggested replies are being asked for, until the request is made.
  const [startingReplies, setStartingReplies] = useState<string | null>(null)
  const [pendingAction, setPendingAction] = useState<string | null>(null)
  const [dismissedAction, setDismissedAction] = useState<string | null>(null)
  // The pointer is over the action toast, whose timer waits meanwhile.
  const [toastHeld, setToastHeld] = useState(false)
  const [labelPicker, setLabelPicker] = useState(false)
  const [pickerMode, setPickerMode] = useState<PickerMode>('applyLabel')
  // Set when a row menu opens the picker, so the label goes to that menu's rows rather than the checked set.
  const [pickerIds, setPickerIds] = useState<string[] | null>(null)
  // Set when those rows come from outside the list (a contact's conversations), so they stay targets.
  const [pickerUnlisted, setPickerUnlisted] = useState(false)
  // The action Choose another label retries, with its own account (in All inboxes it may not be
  // the account on screen).
  const [retryTarget, setRetryTarget] = useState<{ accountId: string; id: string } | null>(null)
  const [labels, setLabels] = useState<Label[]>([])
  const labelSearchRef = useRef<HTMLInputElement>(null)
  const [labelQuery, setLabelQuery] = useState('')
  const [labelActive, setLabelActive] = useState(0)
  useEffect(() => setLabelActive(0), [labelPicker])
  const [newLabel, setNewLabel] = useState('')
  const [opening, setOpening] = useState(false)
  const openingRef = useRef(opening)
  openingRef.current = opening
  // The open conversation is being read whole again (a message in it only listed).
  const [fetching, setFetching] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  // Settings and Scheduled open once their content is here (lazy.tsx), so their first focus lands in
  // it. One that can't load isn't left asked for (the window would wait on it, its commands held):
  // the request is dropped with a line saying so, and asking again loads again.
  const settingsHere = useLoaded(SettingsContent, settingsOpen, () => {
    setSettingsOpen(false)
    setError(PART_FAILED.settings)
  })
  const schedulesHere = useLoaded(Schedules, showScheduled, () => {
    setShowScheduled(false)
    setError(PART_FAILED.scheduled)
  })
  const [settingsInitialSection, setSettingsInitialSection] = useState<'Account' | 'AI'>('Account')
  const [aiSettings, setAiSettings] = useState(false)
  const [askOpen, setAskOpen] = useState(false)
  // The writing style studio, for the account on screen.
  const [styleStudio, setStyleStudio] = useState<string | null>(null)
  // Ask AI opens only when the user asks for it (⌘J, its buttons, a prompt).
  const showAsk = () => setAskOpen(true)
  // A chat Ask AI is asked to show, with a question to ask in it.
  const [askRequest, setAskRequest] = useState<{ key: number; accountId: string; chat: string; question?: string } | null>(null)
  const [askFocus, setAskFocus] = useState(0)
  const [notice, setNotice] = useState<string | null>(null)
  const [receiving, setReceiving] = useState<string | null>(null)
  const localUndoButton = useRef<HTMLButtonElement>(null)
  const [localUndo, setLocalUndo] = useState<{
    accountId: string
    id: string
    name: string
    undo: string
    keyboard: boolean
  } | {
    accountId: string
    threadId: string
    classification: Request<'correctSplit'>['classification']
    expectedCorrectionRevision: number
  } | null>(null)
  useLayoutEffect(() => {
    if (localUndo && 'undo' in localUndo && localUndo.keyboard) localUndoButton.current?.focus()
  }, [localUndo])
  useEffect(() => {
    if (!localUndo) return
    const timer = setTimeout(() => setLocalUndo(null), 10000)
    return () => clearTimeout(timer)
  }, [localUndo])
  const [insert, setInsert] = useState<{ id: number; text: string } | null>(null)
  const chat = useAi()
  // Conversations with a reply Volplane AI drafted, waiting on its card.
  const draftedIds = chat.status?.autoDrafts
  const drafted = useMemo(() => new Set(draftedIds ?? []), [draftedIds])
  const updateOwner = useUpdates(!popupId)
  const updates = updateOwner.status
  const [palette, setPalette] = useState(false)
  const [paletteQuery, setPaletteQuery] = useState('')
  useEffect(() => {
    if (palette) setPaletteQuery('')
  }, [palette])
  // The navigation opened over the mail in a narrow window, until a view is chosen or it closes.
  const [nav, setNav] = useState(false)
  // Where focus was before it entered the navigation, to return to when it leaves.
  const navOrigin = useRef<HTMLElement | null>(null)
  // Until main's settings are read, the navigation is as main said it keeps it (`nav` in the
  // window's address), so the first frame already has its width.
  const [settings, setSettings] = useState<Settings>(() =>
    new URLSearchParams(location.search).get('nav') === 'open' ? { ...DEFAULT_SETTINGS, sidebar: true } : DEFAULT_SETTINGS
  )
  // Read from main: the welcome and the AI card wait for the settings this computer saved.
  const [settingsLoaded, setSettingsLoaded] = useState(false)
  // The navigation starts as the kept setting leaves it, without sliding open at launch (which also
  // narrowed the reader under its first measurement): it slides only once the window has drawn it so.
  const [navSettled, setNavSettled] = useState(false)
  useEffect(() => {
    if (!settingsLoaded || navSettled) return
    let frame = requestAnimationFrame(() => (frame = requestAnimationFrame(() => setNavSettled(true))))
    return () => cancelAnimationFrame(frame)
  }, [settingsLoaded, navSettled])
  // Clean start's dialog (CleanStart.tsx).
  const [cleanOpen, setCleanOpen] = useState(false)
  // The Inbox's AI setup card, once it showed, stays until it is answered or put away.
  const [aiCard, setAiCard] = useState(false)
  const [systemDark, setSystemDark] = useState(matchMedia('(prefers-color-scheme: dark)').matches)
  const [error, setError] = useState<string | null>(null)
  // A dialog that opened after all clears the line saying it couldn't.
  useEffect(() => {
    if ((settingsOpen && settingsHere && error === PART_FAILED.settings) || (showScheduled && schedulesHere && error === PART_FAILED.scheduled))
      setError(null)
  }, [settingsOpen, settingsHere, showScheduled, schedulesHere, error])
  const [pending, setPending] = useState(false)
  const [query, setQuery] = useState('')
  const [searchSource, setSearchSource] = useState<'gmail' | 'cache'>('gmail')
  const [mailboxView, setMailboxView] = useState<keyof typeof mailboxLabels | null>(null)
  const [mailboxRows, setMailboxRows] = useState<Snapshot['rows']>([])
  const mailboxViewRef = useRef(mailboxView)
  mailboxViewRef.current = mailboxView
  // Lists load a page at a time (keyset paging), by view ('inbox', 'mailbox:TRASH', 'split:<id>'):
  // a view asks for its first LIST_PAGE rows, then for the page after its last row whenever
  // scrolling or J nears the end, and reads what it has again through its last row (`ends`).
  // `raw` keeps the rows main returned (before predictions), `rests` whether the cache holds rows
  // after them; once it doesn't, older ones come from Gmail when it has them (`more`).
  const raw = useRef(new Map<string, Snapshot['rows']>())
  const ends = useRef(new Map<string, RowKey>())
  const rests = useRef(new Map<string, boolean>())
  const windowOf = (key: string) => {
    const end = ends.current.get(key)
    return end ? { through: end } : {}
  }
  // The first page's last row is the view's end from then on, so reading it again (new mail at the
  // top) keeps every row it showed, the selected one too.
  // A read that brought no rows has no end of its own: every row it had left the view at once
  // (archived elsewhere while the window waited), and its next read is a first page again.
  const received = (key: string, rows: Snapshot['rows'], rest: boolean | undefined) => {
    raw.current.set(key, rows)
    rests.current.set(key, !!rest)
    const last = rows.at(-1)
    if (!last) ends.current.delete(key)
    else if (!ends.current.has(key)) ends.current.set(key, rowKey(last))
  }
  const [mailboxTotal, setMailboxTotal] = useState<number | null>(null)
  const [mailboxMore, setMailboxMore] = useState(false)
  // The Reminders view: when each listed conversation's reminder is due, by conversation.
  const [reminderDue, setReminderDue] = useState<NonNullable<Snapshot['due']>>({})
  // Older conversations are on their way from Gmail for these account views (`listKey`): the list's
  // end shows a quiet loading row when its own is among them.
  const [olderLoading, setOlderLoading] = useState<ReadonlySet<string>>(new Set())
  // How often a listed view's Gmail listing was started over: the list asks again after each.
  const [relisted, setRelisted] = useState(0)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchActive, setSearchActive] = useState(false)
  const [searchBusy, setSearchBusy] = useState(false)
  const [searchStopped, setSearchStopped] = useState(false)
  const [searchResult, setSearchResult] = useState<SearchResult | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const searchVersion = useRef(0)
  const paletteKeyed = useRef(false)
  // The commands last run from the palette, newest first, for the window's life.
  const paletteRecents = useRef<string[]>([])
  const searchRequest = useRef<{ accountId: string; requestId: string } | null>(null)
  const searchActiveRef = useRef(false)
  searchActiveRef.current = searchActive
  const sequenceAt = useRef(0)
  const listRef = useRef<HTMLDivElement>(null)
  const readerRef = useRef<HTMLHeadingElement>(null)
  const emptyHeading = useRef<HTMLHeadingElement>(null)
  // The open conversation's scroller, which the scroll keys move wherever focus is in the reader.
  const readerScroll = useRef<HTMLDivElement>(null)
  // Where Up into the conversation's controls came from in the reader.
  const readerOrigin = useRef<HTMLElement | null>(null)
  const openVersion = useRef(0)
  const readIntentVersion = useRef(0)
  const dark = settings.theme === 'dark' || (settings.theme === 'system' && systemDark)
  const status = snapshot.status
  useEffect(() => {
    setLocalUndo((value) => value && 'undo' in value && allInboxesRef.current ? value : null)
  }, [status.account?.id])
  accountRef.current = status.account?.id ?? null
  const connected = status.connection === 'connected'
  // Asked while the sign-in screen shows, before any mail is stored.
  const fileVault = useFileVault(!connected)
  // No account on this computer at all: the window is the first-run screen (FirstRun.tsx), not the
  // mail. An account that is expired or signed out keeps the mail, with Reconnect.
  const firstRun = ready && !popupId && !status.account && !accounts?.accounts.length
  const busy =
    pending || searchBusy || status.sync === 'syncing' || status.connection === 'connecting'
  const splits = workflow?.state.splits.filter((split) => split.active && !split.hidden) ?? []
  const splitView = (id: string) => workflow?.splits.find((split) => split.id === id)
  const sourceRows = searchActive
    ? (searchResult?.rows ?? [])
    : mailboxView
      ? mailboxRows
      : activeSplit
        ? (splitView(activeSplit)?.rows ?? [])
        : allInboxes
          ? allRows
          : snapshot.rows
  // Main applies both filters to the view; the Unread filter keeps the conversation just read.
  const rows =
    filter === 'UNREAD' ? unreadWithKept(sourceRows, keptRead) : sourceRows
  // All inboxes' rows by conversation: the account each belongs to.
  const allAccounts = useMemo(
    () => new Map(allRows.map((row) => [row.id, row.accountId])),
    [allRows]
  )
  const listAll = allInboxes && !searchActive && !mailboxView && !activeSplit
  // The top bar's split strip: in the Inbox (not All inboxes, a view, a search or the search field)
  // with splits to show.
  const splitStrip = !listAll && !searchActive && !searchOpen && !mailboxView && splits.length > 0
  // The account a listed conversation belongs to: in All inboxes its own, otherwise the account on
  // screen.
  const rowAccount = (id: string | null) =>
    id && listAll ? (allAccounts.get(id) ?? null) : (status.account?.id ?? null)
  // The conversations waiting on the user's reply, for the line over the Inbox (or All inboxes),
  // read again shortly after the lists change.
  // Only debounce refreshes within the same Inbox. An account switch needs
  // both answers before drawing the rows, even when the previous Inbox had a line.
  const lineScope = status.account && !popupId ? (listAll ? 'all' : 'account:' + status.account.id) : null
  const [waitingResult, setWaitingResult] = useState<{ scope: string; value: Result<'waiting'> | null }>()
  const waitingAnswered = !lineScope || waitingResult?.scope === lineScope
  const waiting = waitingResult?.scope === lineScope ? waitingResult.value : null
  const accountsRevision = accounts?.accounts.map((item) => item.revision ?? 0).join(',')
  const deliveries = useDeliveries(
    chat.status?.delivery?.version,
    lineScope,
    listAll,
    JSON.stringify([listAll ? accountsRevision : status.revision, chat.status?.accountProviders])
  )
  useEffect(() => {
    if (!lineScope) return
    let active = true
    const timer = setTimeout(() => {
      void Promise.resolve()
        .then(() => window.volplane.waiting(listAll ? { all: true } : {}))
        .then(
          (value) => active && setWaitingResult({ scope: lineScope, value }),
          () => active && setWaitingResult({ scope: lineScope, value: null })
        )
    }, waitingAnswered ? 250 : 0)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [lineScope, status.revision, listAll, snapshot.rows, allRows, accountsRevision])
  // The message whose sender popover is open, and the senders the user unsubscribed from in the
  // account on screen (lowercased).
  const [senderFor, setSenderFor] = useState<string | null>(null)
  const [unsubscribedSenders, setUnsubscribedSenders] = useState<ReadonlySet<string>>(new Set())
  // Logos come back when the computer does: undecided ones are asked again.
  const offline = status.sync === 'offline'
  useEffect(() => {
    if (!offline) retrySenderLogos()
  }, [offline])
  // Side by side, the reader shows the conversation at the cursor; the reader's keys apply while
  // focus is in it (`reading`), and the list's otherwise.
  // The reader keeps a readable width: the list and the reader show together only when they fit
  // beside the navigation. Ask AI never counts: opening or closing it changes no pane.
  const navWidth = settings.sidebar ? NAV_EXPANDED : NAV_RAIL
  const roomFor = (nav: number) => viewWidth >= nav + LIST_WIDTH + READER_MIN
  const sideBySide = wide && roomFor(navWidth)
  // The navigation's labels always open in place, pushing the mail aside (its setting keeps
  // them), in a narrow window too: short of room the list and the reader take turns instead.
  const pushNav = true
  const listShown = !thread || sideBySide
  const reading = !!thread && (!sideBySide || inReader)
  // The navigation shows its labels as its setting keeps them; nothing opens them over the mail.
  const navPushed = pushNav && settings.sidebar
  const navExpanded = navPushed || nav
  const navOverlay = nav && !navPushed
  // Ask AI takes what the mail's layout leaves: a column beside it (the reader, or the pane on its
  // own, keeping READER_MIN), narrowed down to 340px, else a sheet over the reader.
  const askRoom = askDock(viewWidth - navWidth - (sideBySide ? LIST_WIDTH : 0) - READER_MIN)
  // The view the search was opened from, so leaving the search goes back to it and its row.
  const searchOrigin = useRef<{
    split: string | null
    mailbox: keyof typeof mailboxLabels | null
    all?: boolean
    selected: string | null
  } | null>(null)
  const messages = thread?.messages ?? []
  const focusedMessage = messages.find((message) => message.id === activeMessage) ?? messages.at(-1)
  // The open conversation's sender logos, and whether the user unsubscribed from its list senders.
  const threadAccount = status.account?.id ?? null
  const messageLogo = useSenderLogos(
    threadAccount && thread ? messages.map((message) => messageLogoItem(threadAccount, message)) : []
  )
  const listSenders = [
    ...new Set(
      messages.flatMap((message) => {
        if (!message.unsubscribe) return []
        try {
          const address = parseDraftAddresses(message.from)[0]?.address.toLowerCase()
          return address ? [address] : []
        } catch {
          return []
        }
      })
    )
  ].slice(0, 100)
  useEffect(() => {
    setSenderFor(null)
  }, [thread?.id])
  useEffect(() => {
    if (!threadAccount || !listSenders.length) return
    let active = true
    void Promise.resolve()
      .then(() => window.volplane.unsubscribed({ accountId: threadAccount, addresses: listSenders }))
      .then(
        (value) => active && setUnsubscribedSenders(new Set(value.addresses)),
        () => {}
      )
    return () => {
      active = false
    }
  }, [threadAccount, listSenders.join(',')])
  // Read again once main says the window may prepare the body (verdicts.ts); none until then.
  const linksVerdict = useVerdicts(focusedMessage?.html ?? '')
  const resourceLinks = useMemo(() => (focusedMessage ? mailLinks(focusedMessage.html, focusedMessage.text) : []), [focusedMessage?.html, focusedMessage?.text, linksVerdict])
  const overlay =
    !!accountSetup ||
    aiSettings ||
    settingsOpen ||
    palette ||
    navOverlay ||
    help ||
    resources ||
    labelPicker ||
    showOutbox ||
    showScheduled ||
    !!remindTarget ||
    !!draftList
  // A list dialog opens on its first item. One with no item yet starts on its first control
  // (Close); Outbox and Scheduled move on to their list once it has loaded.
  const openOnList = (event: Event) => {
    const item = firstItem(event.target instanceof HTMLElement ? event.target : null)
    if (!item) return
    event.preventDefault()
    item.focus({ preventScroll: true })
  }
  const rememberFocus = () => {
    dialogOrigin.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
  }
  const scrollRef = useRef<HTMLDivElement>(null)
  const rowsRef = useRef<Snapshot['rows']>([])
  const rowHeight = useRef(40)
  const measuredListHeight = useRef(0)
  const [viewport, setViewport] = useState<{ top: number; height: number; resized?: boolean }>({ top: 0, height: 0 })
  // Rows interleaved with date headers; the day key regroups once the date changes.
  const today = new Date().toDateString()
  const items = useMemo(() => groupRows(rows, Date.now()), [rows, today])
  // Where the open conversation's actions keep Summarize while no summary is on screen.
  const [summarySlot, setSummarySlot] = useState<HTMLElement | null>(null)
  // Date sections name the day, so their rows show the time or the weekday (rowDate).
  const sectioned = useMemo(() => items.some((item) => item.kind === 'header'), [items])
  // The words the search on screen asked for, marked in its results.
  const searchedQuery = searchActive ? (searchResult?.query ?? null) : null
  const searchMarks = useMemo(() => (searchedQuery ? searchWords(searchedQuery) : null), [searchedQuery])
  const offsets = itemOffsets(items, rowHeight.current, groupHeaderHeight(settings.density))
  const layoutRef = useRef({ items, offsets })
  layoutRef.current = { items, offsets }
  const ghostsRef = useRef<HTMLDivElement>(null)
  useListMotion(
    listRef,
    ghostsRef,
    items,
    offsets,
    searchActive
      ? `search:${searchSource}:${query}`
      : `${mailboxView ?? ''}:${activeSplit ?? ''}:${filter}`,
    rowHeight.current
  )
  const focusRow = (id: string | null) => {
    // With no row, keep keyboard navigation in the list. An empty search still belongs
    // to the field so the query can be corrected in place.
    if (emptyHeading.current) {
      if (document.activeElement !== searchRef.current && !focusHeld()) emptyHeading.current.focus()
      return
    }
    if (!id) return
    const found = () => listRef.current?.querySelector<HTMLButtonElement>(`[data-thread="${id}"]`)
    if (!found()) {
      const scroller = scrollRef.current,
        layout = layoutRef.current,
        index = layout.items.findIndex((item) => item.kind === 'row' && item.row.id === id)
      if (scroller && index >= 0) {
        scroller.scrollTop = Math.max(0, layout.offsets[index]! - scroller.clientHeight / 2)
        flushSync(() => setViewport({ top: scroller.scrollTop, height: scroller.clientHeight }))
      }
    }
    const element = found()
    element?.focus()
    // The first row of a group brings its header into view with it.
    const header = element?.closest('.row')?.previousElementSibling
    if (
      header?.classList.contains('date-group') &&
      scrollRef.current &&
      header.getBoundingClientRect().top < scrollRef.current.getBoundingClientRect().top
    )
      header.scrollIntoView?.({ block: 'nearest' })
  }
  // After a view changes, its selected row (or its first) takes focus on the next frame. A move
  // the pointer made leaves focus on the control the user put it on (a tab); one the keyboard
  // made always lands on the row. Never out of a menu, a dialog or Ask AI.
  // `held` says whether focus moved on since the view was asked for, for a view that loads first.
  const focusView = (keyboard = false, held?: () => boolean) => {
    const generation = accountGeneration.current
    return requestAnimationFrame(() => {
      if (
        generation !== accountGeneration.current ||
        focusHeld() ||
        held?.() ||
        (explicitOpen.current !== null && explicitOpen.current === openVersion.current)
      )
        return
      const active = document.activeElement
      if (!keyboard && active && active !== document.body && !active.closest('[data-thread]'))
        return
      focusRow(selectedRef.current ?? rowsRef.current[0]?.id ?? null)
    })
  }
  rowsRef.current = rows
  // Render the visible window plus overscan from the offset table. Without layout (tests) render all.
  const overscan = 12
  const { start: windowStart, end: windowEnd } = viewport.height
    ? listWindow(offsets, viewport.top, viewport.height, overscan)
    : { start: 0, end: items.length }
  // The logos of the senders the list shows, each in its conversation's own account, and of the
  // rows a scroll or a key brings next, so they are in before those rows are drawn.
  const rowLogo = useSenderLogos(
    // Before the list is measured every row counts as drawn: only the first screens are asked.
    (viewport.height ? items.slice(Math.max(0, windowStart - LOGO_AHEAD), windowEnd + LOGO_AHEAD) : items.slice(0, 60)).flatMap((item) => {
      const accountId = item.kind === 'row' ? rowAccount(item.row.id) : null
      return item.kind === 'row' && accountId ? [rowLogoItem(accountId, item.row)] : []
    })
  )
  // Apply the new scroll position after the virtual spacers have their new
  // heights. Writing it earlier would clamp it to the old end of the list.
  useLayoutEffect(() => {
    if (viewport.resized && scrollRef.current) scrollRef.current.scrollTop = viewport.top
  }, [viewport])
  useEffect(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    const measure = () => {
      const height = listRef.current?.querySelector<HTMLElement>('.row')?.offsetHeight
      const { scrollTop: top, clientHeight } = scroller
      const previousHeight = measuredListHeight.current || clientHeight
      measuredListHeight.current = clientHeight
      if (!height || height === rowHeight.current) {
        setViewport({ top, height: clientHeight })
        return
      }
      const layout = layoutRef.current
      const cursor = layout.items.findIndex((item) => item.kind === 'row' && item.row.id === selectedRef.current)
      const next = itemOffsets(layout.items, height, groupHeaderHeight(settings.density))
      rowHeight.current = height
      setViewport({
        top: resizedListTop(layout.offsets, next, top, previousHeight, clientHeight, cursor),
        height: clientHeight,
        resized: true
      })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(scroller)
    return () => observer.disconnect()
  }, [listShown, sideBySide, rows.length > 0, listLaidOut, loaded, opening && !thread, settings.density, settings.textScale])
  // Beside the reader the view tabs sit over the list they filter, at the bar's left within the
  // list's width (styles.css), so nothing moves them: not Ask AI opening, not the status at the
  // bar's right. With the list on its own they keep to the window's middle, clear of the controls
  // at the top bar's right, whose width changes with the sync status and filters: centred only
  // while the whole strip fits between the navigation and those controls; otherwise the tabs sit
  // in the bar's flow at its left, as many as fit, and scroll sideways.
  const topBarRef = useRef<HTMLElement>(null)
  // Tab changes the split while focus stays on the mail. Reveal its name even when the
  // strip was scrolled away or has just returned after search or a selection.
  useLayoutEffect(() => {
    if (!splitStrip || !activeSplit) return
    topBarRef.current
      ?.querySelector<HTMLElement>('.tab[aria-current="page"]')
      ?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
  }, [activeSplit, splitStrip, listShown, checked.length > 0, sideBySide, viewWidth])
  useEffect(() => {
    const bar = topBarRef.current
    const right = bar?.querySelector<HTMLElement>('.topbar-right')
    if (!bar || !right) return
    const tabs = bar.querySelector<HTMLElement>('.topbar-left > .tabs')
    const measure = () => {
      const edge = right.getBoundingClientRect().left
      bar.style.setProperty('--bar-right', `${Math.max(0, window.innerWidth - edge)}px`)
      if (!tabs) return
      const start = bar.getBoundingClientRect().left + parseFloat(getComputedStyle(bar).paddingLeft || '0')
      const middle = window.innerWidth / 2, half = tabs.scrollWidth / 2
      bar.dataset.tabs = !sideBySide && middle - half >= start && middle + half <= edge - 12 ? 'center' : 'flow'
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(bar)
    observer.observe(right)
    if (tabs) observer.observe(tabs)
    return () => observer.disconnect()
  }, [firstRun, listShown, sideBySide, searchOpen, checked.length > 0])
  // Where focus returns once the element it came from has gone: the open reply (which replaces
  // the reply field), then the reader, then the selected row.
  const restoreFallback = () => {
    const reply = document.querySelector<HTMLElement>(
      '[data-layer="composer"] .compose-editor, [data-layer="composer"] [data-plain]'
    )
    if (reply) reply.focus()
    else if (readerRef.current) readerRef.current.focus()
    else focusRow(selectedRef.current)
  }
  // The list's top bar and an open conversation's controls are reached with Up and left with Down
  // (barKeys): from the list's first row to the view's tab, and from the top of the conversation
  // to its Back button, then back to the row, or to where focus was in the conversation.
  const topBar = () => [
    ...(document.querySelector('.topbar')?.querySelectorAll<HTMLElement>(BAR_ITEM) ?? [])
  ]
  const listTop = (target: Element | null) => {
    const first = rows[0]?.id ?? null
    const row = target?.closest('[data-thread]')
    if (row && listRef.current?.contains(row)) return row.getAttribute('data-thread') === first
    if (target && target === emptyHeading.current) return true
    return (!target || target === document.body) && (!first || selectedRef.current === first)
  }
  const enterTopBar = () => {
    const items = topBar()
    ;(
      items.find((item) => item.matches('.tab[aria-current="page"]')) ??
      items.find((item) => item === searchRef.current) ??
      items[0]
    )?.focus()
  }
  const leaveTopBar = () =>
    focusRow(
      rows.some((row) => row.id === selectedRef.current)
        ? selectedRef.current
        : (rows[0]?.id ?? null)
    )
  // Left from the list enters the navigation at the view on screen (or its first entry), and
  // Right or Escape there returns to where it came from.
  const enterNav = (origin: Element | null = document.activeElement) => {
    navOrigin.current = origin instanceof HTMLElement && origin !== document.body ? origin : null
    const list = document.querySelector<HTMLElement>('.sidebar-list')
    ;(
      list?.querySelector<HTMLElement>('.nav-item[aria-current="page"]') ?? firstItem(list)
    )?.focus()
  }
  const leaveNav = () => {
    const origin = navOrigin.current
    navOrigin.current = null
    if (origin?.isConnected && !origin.closest('.sidebar')) origin.focus()
    else if (listShown && rows.length) focusRow(selectedRef.current ?? rows[0]!.id)
    else restoreFallback()
  }
  // Side by side, the conversation's controls are its header's actions; on its own, the controls
  // around the reader (Back, previous and next, and the tools at the right).
  const readerBar = () =>
    [...document.querySelectorAll(sideBySide ? READER_ACTIONS : READER_BAR)].flatMap((bar) => [
      ...bar.querySelectorAll<HTMLElement>(BAR_ITEM)
    ])
  const readerAtTop = () => !!readerScroll.current && scrollAim(readerScroll.current) <= 0
  const enterReaderBar = () => {
    const active = document.activeElement
    readerOrigin.current = active instanceof HTMLElement && active !== document.body ? active : null
    readerBar()[0]?.focus()
  }
  const leaveReaderBar = () => {
    const origin = readerOrigin.current
    readerOrigin.current = null
    ;(origin?.isConnected && origin.closest('.reader') ? origin : readerRef.current)?.focus({
      preventScroll: true
    })
  }
  const restoreDialogFocus = () =>
    requestAnimationFrame(() => {
      if (document.querySelector('[role="dialog"]')) return
      // Something took focus since the dialog closed (a reply its command opened): it keeps it.
      if (document.activeElement && document.activeElement !== document.body) return
      if (dialogOrigin.current?.isConnected) dialogOrigin.current.focus()
      else restoreFallback()
    })
  // The list on screen, as the key its page size is kept under; a search pages on its own.
  const activeList = () =>
    mailboxViewRef.current
      ? `mailbox:${mailboxViewRef.current}`
      : splitRef.current
        ? `split:${splitRef.current}`
        : allInboxesRef.current
          ? 'all'
          : 'inbox'
  const unreadFor = (key: string) =>
    filterRef.current === 'UNREAD' && !searchActiveRef.current && activeList() === key
  // Waiting on you applies to the Inbox and All inboxes only.
  const waitingFor = (key: string) =>
    filterRef.current === 'WAITING' && !searchActiveRef.current && activeList() === key && (key === 'inbox' || key === 'all')
  const filterFor = (key: string) =>
    unreadFor(key) ? { unread: true } : waitingFor(key) ? { waiting: true } : {}
  // A paging request's key, by account and view: the stall marker's and the in-flight mark's.
  const listKey = (accountId: string, view: string) => `${accountId}\u0000${view}`
  // The paging request this window would make now: the active search's, or the list on screen's.
  const pagingKeyNow = () =>
    !searchActive && activeList() === 'all'
      ? ALL_PAGING
      : status.account
        ? listKey(status.account.id, searchActive ? 'search' : activeList())
        : ''
  const pagingKey = pagingKeyNow()
  const olderHere = olderLoading.has(pagingKey)
  const inboxRequest = () => ({
    ...windowOf('inbox'),
    ...filterFor('inbox')
  })
  const mailboxRequest = (accountId: string, view: keyof typeof mailboxLabels) => ({
    accountId,
    view,
    ...windowOf(`mailbox:${view}`),
    ...(unreadFor(`mailbox:${view}`) ? { unread: true } : {})
  })
  const receiveMailbox = (view: keyof typeof mailboxLabels, value: Snapshot) => {
    received(`mailbox:${view}`, value.rows, value.rest)
    if (value.due) setReminderDue((previous) => ({ ...previous, ...value.due }))
    setMailboxTotal(value.total ?? null)
    setMailboxMore(!!value.more)
  }
  // A window is ready once it has a list: its first load, or any read after that one was
  // superseded (a notification's conversation choosing the account before the first load came).
  const apply = useCallback((fresh: Snapshot) => {
    setReady(true)
    received('inbox', fresh.rows, fresh.rest)
    const value = { ...fresh, rows: withPending(fresh.rows, 'inbox') }
    setSnapshot(value)
    setSelected((previous) =>
      searchActiveRef.current ||
      mailboxViewRef.current ||
      splitRef.current ||
      allInboxesRef.current ||
      value.rows.some((r) => r.id === previous)
        ? previous
        : (value.rows[0]?.id ?? null)
    )
  }, [])
  // All inboxes, read again through the last row it shows (or its first page): every account's
  // Inbox merged, with the actions still on their way.
  const receiveAll = (value: AllInboxes, list = value.rows) => {
    received('all', list, value.rest)
    setAllTotal(value.total)
    setAllRows(withPending(list, 'inbox'))
  }
  const allRequest = () => ({
    ...windowOf('all'),
    ...filterFor('all')
  })
  const reloadAll = async () => {
    if (!allInboxesRef.current || popupId) return
    const value = await window.volplane.allInboxes(allRequest())
    if (!allInboxesRef.current) return
    receiveAll(value)
    return withPending(value.rows, 'inbox')
  }
  const reloadAllRef = useRef(reloadAll)
  reloadAllRef.current = reloadAll
  const reload = useCallback(async () => {
    const generation = accountGeneration.current
    const snapshot = await window.volplane.snapshot(inboxRequest())
    if (generation !== accountGeneration.current || accountTransition.current) return snapshot
    apply(snapshot)
    if (allInboxesRef.current) await reloadAllRef.current()
    const view = mailboxViewRef.current
    if (view && snapshot.status.account) {
      const mailbox = await window.volplane.mailbox(mailboxRequest(snapshot.status.account.id, view))
      if (generation !== accountGeneration.current || accountTransition.current) return snapshot
      if (mailboxViewRef.current !== view) return snapshot
      receiveMailbox(view, mailbox)
      setMailboxRows(withPending(mailbox.rows, view))
    }
    return snapshot
  }, [apply])
  const receiveOperations = useCallback((values: MailOperation[]) => {
    // A read made by a conversation staying on screen, or a change Volplane made on its own
    // (automatic cleanup), is never the action Undo is about, also from a journal read again
    // after the window reopens.
    const available = values.filter((value) => value.state !== 'cancelled' && !value.silent && !value.automatic)
    // In All inboxes Z steps back through the accounts' actions together: the account on screen
    // is read again, the others' stay as they are.
    changeOperations((previous) => {
      const others = allInboxesRef.current
        ? previous.filter((value) => value.accountId !== accountRef.current)
        : []
      return others.length ? [...available, ...others].sort(newestFirst) : available
    })
    setLatestAction(
      (previous) =>
        available.find((value) => value.id === previous?.id) ??
        // In All inboxes the last action may be another account's: it stays, with its Undo.
        (previous && allInboxesRef.current && previous.accountId !== accountRef.current
          ? previous
          : null) ??
        available.find(needsReview) ??
        available[0] ??
        null
    )
  }, [changeOperations])
  // Every split's first page, and the split on screen as far as it is scrolled; with `after`, the
  // page after that split's last row, added to what it has.
  const reloadWorkflow = async (after?: RowKey) => {
    if (!status.account) {
      setWorkflow(null)
      return
    }
    const accountId = status.account.id, generation = accountGeneration.current
    const split = splitRef.current
    let fresh: Result<'workflow'>
    try {
      fresh = await window.volplane.workflow({
        accountId,
        ...(split
          ? {
              split,
              ...(after ? { after } : windowOf(`split:${split}`)),
              ...(unreadFor(`split:${split}`) ? { unread: true } : {})
            }
          : {})
      })
    } catch (error) {
      if (accountIsCurrent(accountId, generation)) setError(errorMessage(error))
      return
    }
    if (!accountIsCurrent(accountId, generation)) return
    const splitRows = fresh.splits.map((value) => {
      const key = `split:${value.id}`
      const rows = after && value.id === split ? appended(raw.current.get(key) ?? [], value.rows) : value.rows
      if (after && value.id === split) ends.current.set(key, rowKey(rows.at(-1)!))
      received(key, rows, value.rest)
      return { ...value, rows }
    })
    const value = {
      ...fresh,
      splits: splitRows.map((split) => ({
        ...split,
        rows: withPending(split.rows, splitProjection(fresh.state, split.id))
      }))
    }
    setWorkflow(value)
    if (
      activeSplit &&
      !value.state.splits.some((split) => split.id === activeSplit && split.active && !split.hidden)
    )
      setActiveSplit(null)
  }
  // Splits follow the mail cache: a sync, the background download or an action changes them. The
  // download commits often, so its changes are taken at most every two seconds.
  const workflowRevision = useRef({ at: 0, timer: undefined as ReturnType<typeof setTimeout> | undefined })
  useEffect(() => {
    void reloadWorkflow().catch((error) => setError(errorMessage(error)))
  }, [status.account?.id, status.lastSync, settingsOpen, activeSplit, filter, chat.status?.connection])
  useEffect(() => {
    const pace = workflowRevision.current
    if (status.revision === undefined || pace.timer) return
    pace.timer = setTimeout(() => {
      pace.timer = undefined
      pace.at = Date.now()
      void reloadWorkflow().catch(() => {})
    }, Math.max(0, pace.at + 2000 - Date.now()))
  }, [status.revision])
  useEffect(() => () => clearTimeout(workflowRevision.current.timer), [])
  // A sort by topic finishing in the background changes the splits and their conversations.
  const topicRun = chat.status?.topics
  useEffect(() => {
    if (topicRun?.state === 'completed' && topicRun.accountId === status.account?.id)
      void reloadWorkflow().catch(() => {})
  }, [topicRun?.id, topicRun?.state])
  const correctSplit = async (classification: Request<'correctSplit'>['classification']) => {
    if (!status.account || !thread) return
    const accountId = status.account.id, generation = accountGeneration.current
    const source = classification === 'noise' || classification === 'notNoise' ? noiseSource(thread) : null
    try {
      const fresh = await window.volplane.workflow({ accountId })
      if (!accountIsCurrent(accountId, generation)) return
      const previous = fresh.state.corrections[thread.id] ?? 'default'
      const saved = await window.volplane.correctSplit({
        accountId: status.account.id,
        threadId: thread.id,
        classification,
        expectedCorrectionRevision: fresh.state.correctionRevisions[thread.id] ?? 0,
        ...(source ? { source } : {})
      })
      if (accountIsCurrent(accountId, generation)) {
        setLocalUndo({ accountId, threadId: thread.id, classification: previous,
          expectedCorrectionRevision: saved.correctionRevisions[thread.id]! })
        await reloadWorkflow()
      }
    } catch (error) {
      if (accountIsCurrent(accountId, generation)) setError(errorMessage(error))
    }
  }
  const receiveDelivery = async ({ id, name, accountId }: Delivery, keyboard: boolean) => {
    setReceiving(id)
    try {
      const undo = await window.volplane.aiReceived({ id, accountId })
      if (!undo || (accountRef.current !== accountId && !allInboxesRef.current)) return
      setLocalUndo({ id, accountId, name, undo, keyboard })
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setReceiving(null)
    }
  }
  const undoLocal = async () => {
    const input = localUndo, generation = accountGeneration.current
    if (!input) return
    setLocalUndo(null)
    try {
      if ('undo' in input) {
        const { id, accountId, undo } = input
        await window.volplane.aiReceived({ id, accountId, undo })
        return
      }
      await window.volplane.correctSplit({ ...input, undo: true })
      if (accountIsCurrent(input.accountId, generation)) await reloadWorkflow()
    } catch (error) {
      if ('undo' in input || accountIsCurrent(input.accountId, generation)) setError(errorMessage(error))
    }
  }
  // Move to Split: the conversation's place among the custom splits, chosen by the user.
  const assignSplit = async (splitId: string | null) => {
    if (!status.account || !thread) return
    const accountId = status.account.id, generation = accountGeneration.current
    try {
      await window.volplane.assignSplit({ accountId, threadId: thread.id, splitId })
      if (!accountIsCurrent(accountId, generation)) return
      setLabelPicker(false)
      await reloadWorkflow()
    } catch (error) {
      if (accountIsCurrent(accountId, generation)) setError(errorMessage(error))
    }
  }
  // One cursor: moving the mouse over a row selects it, and the keyboard carries on from there.
  // Only real movement counts: rows scrolled under a resting pointer, which still report a
  // pointer move at the same spot, change nothing. Focus moves with the selection only when it
  // was on a row; focus in a field, Ask AI, a menu or a dialog stays where it is.
  const pointer = useRef<{ x: number; y: number } | null>(null)
  const pointList: PointerEventHandler = (event) => {
    if (event.pointerType !== 'mouse') return
    const last = pointer.current
    pointer.current = { x: event.clientX, y: event.clientY }
    if (!last || (last.x === event.clientX && last.y === event.clientY)) return
    if (shownRowMenu) return
    // Side by side the reader follows the cursor, so the pointer leaves it alone: a click or a key
    // moves it. Hovering a row only tints it.
    if (sideBySide) return
    const row = event.target instanceof Element ? event.target.closest('.row') : null
    const id = row?.getAttribute('data-item')
    if (!id || id === selected) return
    selectionAnchor.current = null
    const onRow = !!document.activeElement?.closest('.list-scroll [data-thread]')
    moveCursor(id)
    setSelected(id)
    if (onRow)
      listRef.current
        ?.querySelector<HTMLElement>(`[data-thread="${CSS.escape(id)}"]`)
        ?.focus({ preventScroll: true })
  }
  // What the last status events that read the list and the journal saw (see onStatus below).
  const statusSeen = useRef({ list: '', journal: '' })
  useEffect(() => {
    const generation = accountGeneration.current
    let active = true
    const current = () => active && generation === accountGeneration.current && !accountTransition.current
    void reload()
      .then(async (snapshot) => {
        if (!current()) return
        setReady(true)
        const accountId = snapshot.status.account?.id
        if (accountId) {
          const values = await window.volplane.operations({ accountId })
          if (current() && (!accountRef.current || accountId === accountRef.current)) receiveOperations(values)
        }
      })
      .catch((e) => {
        if (!current()) return
        setError(errorMessage(e))
        setReady(true)
      })
    const stop = window.volplane.onStatus((next) => {
      if (
        accountTransition.current ||
        (accountRef.current && next.account?.id !== accountRef.current)
      )
        return
      setSnapshot((previous) => ({ ...previous, status: next }))
      const statusGeneration = accountGeneration.current
      if (next.sync === 'syncing') return
      // The list is read again only when mail changed (`revision`), or with what decides what it
      // shows: a timer (`schedules`), the account, its connection and write access, its reminders. Progress of the
      // background download, a sync that changed nothing and other status alone read nothing.
      // The Reminders view reads on every one, as a reminder coming due makes its row Overdue.
      const seen = statusSeen.current
      const list = listChange(next), journal = `${list}\u0000${next.sync}\u0000${next.notice ?? ''}`
      const listChanged = seen.list !== list || next.revision === undefined || mailboxViewRef.current === 'REMINDERS'
      const journalChanged = listChanged || seen.journal !== journal
      statusSeen.current = { list, journal }
      if (listChanged) void reload().catch((e) => {
        if (active && statusGeneration === accountGeneration.current && !accountTransition.current) setError(errorMessage(e))
      })
      if (journalChanged && next.account)
        void window.volplane
          .operations({ accountId: next.account.id })
          .then((values) => {
            if (active && statusGeneration === accountGeneration.current && next.account?.id === accountRef.current && !accountTransition.current)
              receiveOperations(values)
          })
          .catch(() => {})
    })
    return () => { active = false; stop() }
  }, [reload, receiveOperations])
  useEffect(() => {
    const query = matchMedia('(prefers-color-scheme: dark)')
    const changed = () => setSystemDark(query.matches)
    query.addEventListener('change', changed)
    return () => query.removeEventListener('change', changed)
  }, [])
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    document.documentElement.dataset.density = settings.density
  }, [dark, settings.density])
  useEffect(() => {
    let active = true
    // Zoom (textScale) is applied by main as the window's zoom factor, also from View → Zoom.
    const stop = window.volplane.onSettings((value) => {
      if (active) setSettings(value)
    })
    void window.volplane
      .settings({})
      .then((value) => {
        if (!active) return
        setSettings(value)
        setSettingsLoaded(true)
      })
      .catch(() => {})
    return () => {
      active = false
      stop()
    }
  }, [])
  const updateSettings = (next: Settings) => {
    const previous = settings
    setSettings(next)
    void window.volplane
      .saveSettings({ ...next, changeOpenAtLogin: next.openAtLogin !== previous.openAtLogin })
      .then(setSettings)
      .catch((error) => {
        setSettings(previous)
        setError(errorMessage(error))
      })
  }
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(null), 4000)
    return () => clearTimeout(timer)
  }, [notice])
  useEffect(() => {
    if (!connected || !status.account) return
    let active = true
    const accountId = status.account.id, generation = accountGeneration.current, version = ++labelReadVersion.current
    void window.volplane
      .labels({ accountId: status.account.id })
      .then((value) => {
        if (active && version === labelReadVersion.current && accountIsCurrent(accountId, generation)) setLabels(value)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [connected, status.account?.id])
  // Drafts open one at a time, in the order asked for, so the composer on screen is always the
  // window's latest composer claim in main and no open overtakes one still creating its draft.
  // An open with none ahead of it starts at once.
  const draftLane = useRef<Promise<void> | null>(null)
  // Where focus was when a composer opened, to return to once it closes: the element focused
  // then, or what a dialog it opened from (Drafts) was opened from.
  const composerOrigin = useRef<HTMLElement | null>(null)
  // Closes the open composer the way its Close does: it saves durably first, and one that cannot
  // save stays open with its error.
  const composerClose = useRef<(() => Promise<boolean>) | null>(null)
  // A draft replaces an open composer (a mailto link, a contact's Compose, a pop-in) only once
  // that composer has closed, so its typed text is never dropped. `keep` is a draft that may stay
  // open; `abandon` runs instead of `open` when the open composer could not close.
  const openInLane = (
    open: () => Promise<DraftView | null>,
    { keep, abandon }: { keep?: string; abandon?: () => void } = {}
  ) => {
    const task = async () => {
      try {
        const current = activeDraftId.current
        if (current && current !== keep) {
          const close = composerClose.current
          if (!close || !(await close())) {
            abandon?.()
            return
          }
        }
        const draft = await open()
        if (!draft) return
        if (draft !== freshDraft.current) freshDraft.current = null
        if (draft !== reopenedReply.current?.draft) reopenedReply.current = null
        if (!activeDraftId.current) {
          const focused = document.activeElement
          composerOrigin.current =
            focused instanceof HTMLElement &&
            focused !== document.body &&
            !focused.closest('[role="dialog"]')
              ? focused
              : dialogOrigin.current
        }
        setActiveDraft(draft)
        setDraftList(null)
      } catch (e) {
        setError(errorMessage(e))
      }
    }
    const run = draftLane.current ? draftLane.current.then(task) : task()
    draftLane.current = run
    void run.then(() => {
      if (draftLane.current === run) draftLane.current = null
    })
    return run
  }
  const openDraft = (id: string) => {
    if (!status.account) return Promise.resolve()
    const accountId = status.account.id
    return openInLane(() => window.volplane.showDraft({ accountId, id }), { keep: id })
  }
  const discarding = useDraftDiscard(
    (id) => void openDraft(id),
    setError,
    (draft) => {
      setAccountNavigation({ accountId: draft.accountId, id: draft.id, draft: true })
      void switchAccount(draft.accountId).catch((cause) => {
        setAccountNavigation(null)
        setError(errorMessage(cause))
      })
    }
  )
  // Read again whenever a composer opens or closes, so a reply saved there shows in the bar.
  const keptReply = useReplyDraft(
    status.account?.id ?? null,
    thread?.id ?? null,
    activeDraft?.id ?? null,
    discarding.hiddenFor(status.account?.id ?? null)
  )
  const fresh = (draft: DraftView) => {
    freshDraft.current = draft
    return draft
  }
  // A New message asked for again before the first one's composer is on screen (a double-click,
  // C pressed twice) is the same request. A second lane task would run before that render, find
  // no composer to close, and leave the first new draft behind, empty.
  // Held until that composer has rendered, so its close is what the next request finds, or until
  // the lane gave up without opening one.
  const composing = useRef(false)
  useEffect(() => {
    composing.current = false
  }, [activeDraft?.id])
  const compose = () => {
    if (!status.account || composing.current) return Promise.resolve()
    const accountId = status.account.id
    composing.current = true
    let made = false
    return openInLane(() =>
      window.volplane.createDraft({ accountId, mode: 'new' }).then((draft) => {
        made = true
        return fresh(draft)
      })
    ).then(() => {
      if (!made) composing.current = false
    })
  }
  // A new message filled in with a contact's address, or with what main parsed from a mailto link.
  const composeWith = (
    prefill: Partial<Pick<DraftFields, 'to' | 'cc' | 'bcc' | 'subject' | 'text'>>
  ) => {
    if (!status.account) return
    const accountId = status.account.id
    void openInLane(async () => {
      const draft = await window.volplane.createDraft({ accountId, mode: 'new' })
      const { text, ...headers } = prefill
      const fields = { ...draft.fields, ...headers }
      return fresh(
        await window.volplane.saveDraft({
          accountId: draft.accountId,
          id: draft.id,
          revision: draft.revision,
          fields: text ? withLeadingText(fields, text) : fields
        })
      )
    })
  }
  // The sender popover's actions, in the conversation's account (the one on screen).
  const senderActions: SenderActions = {
    compose: (address) => composeWith({ to: address }),
    search: (address) => {
      rememberSearchOrigin()
      const text = `from:${address}`
      setQuery(text)
      void runSearch(text)
    },
    open: (id) => void open(id),
    editStyle: () => {
      command('settings').execute()
      setSettingsInitialSection('AI')
    },
    error: setError
  }
  // Closing that message returns focus to where the link was followed; a composer it replaces
  // had already taken focus from there, so focus goes where that one would have returned it.
  useEffect(() =>
    window.volplane.onCompose((fields) => {
      if (!activeDraftId.current) rememberFocus()
      composeWith(fields)
    })
  )
  const giveUpDraft = (draft: DraftView) => {
    const key = { accountId: draft.accountId, id: draft.id }
    void window.volplane
      .discardDraft({ ...key, revision: draft.revision })
      .then(() => window.volplane.releaseComposer(key))
      .catch(() => {})
  }
  const replyKey = (accountId: string, threadId: string) => JSON.stringify([accountId, threadId])
  // Every reply, reply all and forward from a conversation opens here. A request while one for
  // the same conversation is still opening joins it; an explicit command also switches its mode,
  // and the draft already made for the old mode is discarded before it held any text. A reply
  // draft already kept for the conversation opens again instead of a second one (forward still
  // makes its own); given up, it is only let go, never discarded. Choosing between the two waits
  // for the conversation's draft lookup if it is still under way.
  const openReply = (mode: ReplyMode, explicit: boolean) => {
    if (!status.account || !thread || closingInput.current) return
    const key = replyKey(status.account.id, thread.id)
    const pending = replyRequests.current.get(key)
    if (pending) {
      if (explicit) pending.mode = mode
      pending.given = false
      return
    }
    const request: ReplyRequest = {
      accountId: status.account.id,
      threadId: thread.id,
      ...(focusedMessage ? { sourceMessageId: focusedMessage.id } : {}),
      key,
      mode,
      given: false
    }
    replyRequests.current.set(key, request)
    publishInput()
    void openInLane(
      async () => {
        try {
          const found = keptReply.lookup(request.threadId)
          for (;;) {
            const asked = request.mode
            const open = (kept: DraftView | null) =>
              kept && asked !== 'forward'
                ? window.volplane.showDraft({ accountId: request.accountId, id: kept.id })
                : window.volplane.createDraft({
                    accountId: request.accountId,
                    mode: asked,
                    threadId: request.threadId,
                    ...(request.sourceMessageId ? { sourceMessageId: request.sourceMessageId } : {})
                  })
            // A close waiting for this draft to be made waits for the lookup too.
            request.creating = found instanceof Promise ? found.then(open) : open(found)
            const created = await request.creating
            const reopen = !!(await found) && asked !== 'forward'
            const handoff: ReplyHandoff = {
              draft: created,
              created,
              key,
              ...(reopen ? { kept: true } : {})
            }
            replyHandoffs.current.set(created.id, handoff)
            // The composer replaces the field only once an IME composition in it has finished, and
            // once a native close under way has been cancelled, its saves into this draft done.
            if (threadRef.current?.id === request.threadId) await replyField.current?.composed()
            for (let closing = closingInput.current; closing; closing = closingInput.current)
              await closing.done
            let saved: Promise<void> | undefined
            while (saved !== handoff.closing) await (saved = handoff.closing)
            const here = threadRef.current?.id === request.threadId
            const text = replyTextsRef.current[key] ?? ''
            // A draft a native close saved the text into opens whatever the mode.
            if (handoff.draft === created) {
              // Reply and reply all both open a kept draft; only forward goes elsewhere.
              const superseded = request.mode !== asked && (!reopen || request.mode === 'forward')
              if (superseded || (!text && (request.given || !here))) {
                replyHandoffs.current.delete(created.id)
                if (reopen)
                  void window.volplane
                    .releaseComposer({ accountId: created.accountId, id: created.id })
                    .catch(() => {})
                else giveUpDraft(created)
                if (superseded) continue
                return null
              }
            }
            if (!reopen && asked !== 'forward') {
              madeReplies.current.set(created.id, created)
              for (const id of madeReplies.current.keys()) {
                if (madeReplies.current.size <= 20) break
                madeReplies.current.delete(id)
              }
            }
            // Its conversation left the screen meanwhile: the reply stays that conversation's
            // draft, holding the text typed for it, and its reply bar opens it from there. Only
            // a forward opens anyway, as a new message does.
            if (!here && asked !== 'forward') {
              await saveHandoff(handoff).catch(() => {})
              replyHandoffs.current.delete(created.id)
              void window.volplane
                .releaseComposer({ accountId: created.accountId, id: created.id })
                .catch(() => {})
              return null
            }
            const opened = handoff.draft === created && !reopen ? fresh(created) : handoff.draft
            // As this window made it, or, after a restart, as main kept it with the draft.
            const made =
              madeReplies.current.get(created.id) ??
              (reopen && created.made ? { ...created, fields: created.made } : undefined)
            if (made && opened !== made) reopenedReply.current = { draft: opened, made }
            return opened
          }
        } finally {
          replyRequests.current.delete(key)
          publishInput()
        }
      },
      {
        abandon: () => {
          replyRequests.current.delete(key)
          publishInput()
        }
      }
    )
  }
  // The composer for a reply's draft takes the conversation's text when it mounts.
  const takeReplyText = (id: string) => {
    const handoff = replyHandoffs.current.get(id)
    if (!handoff) return ''
    replyHandoffs.current.delete(id)
    const text = replyTextsRef.current[handoff.key] ?? ''
    if (text) setReplyText(handoff.key, '')
    return text
  }
  // Reply commands move typing into the reply field at once, so keys pressed before the composer
  // opens are text rather than mail commands; a dialog the command ran from returns focus there.
  const startReply = (mode: ReplyMode) => {
    openReply(mode, true)
    const field = replyField.current?.field
    if (!field || field.disabled) return
    dialogOrigin.current = field
    field.focus()
  }
  // A draft discarded from the Drafts list leaves it at once and waits out the same Undo as one
  // discarded from the composer; Undo puts it back in the list.
  const discardListed = (draft: DraftView) => {
    const visible = (draftList ?? []).filter(
      (value) => !discarding.hiddenFor(status.account?.id ?? null).includes(value.id)
    )
    const index = visible.findIndex((value) => value.id === draft.id)
    const shown = visible.filter((value) => value.id !== draft.id)
    const next = shown[Math.min(index, shown.length - 1)]
    discarding.start(draft, () =>
      requestAnimationFrame(() => {
        if (accountRef.current !== draft.accountId || focusHeld()) return
        document.querySelector<HTMLElement>(`[data-draft="${draft.id}"]`)?.focus()
      })
    )
    // Focus moves to the draft that took its place, or to Undo when the list is empty.
    requestAnimationFrame(() => {
      if (accountRef.current !== draft.accountId) return
      ;(next
        ? document.querySelector<HTMLElement>(`[data-draft="${next.id}"]`)
        : document.querySelector<HTMLElement>('.draft-undo button')
      )?.focus()
    })
  }
  const showDrafts = async () => {
    if (!status.account) return
    const accountId = status.account.id, generation = accountGeneration.current
    // Drafts discarded a moment ago stay in the list, out of view while their Undo lasts, so
    // Undo shows them again; one discarded for good leaves through the draft event.
    try {
      // What this computer holds shows at once; Gmail's own drafts join it as they are read.
      const values = await window.volplane.drafts({ accountId })
      if (accountIsCurrent(accountId, generation)) setDraftList(values)
      const adopted = await window.volplane.adoptDrafts({ accountId })
      if (accountIsCurrent(accountId, generation))
        setDraftList((list) => (list === null ? list : adopted))
    } catch (error) {
      if (accountIsCurrent(accountId, generation)) setError(errorMessage(error))
    }
  }
  useEffect(() => {
    if (popupId && status.account) void openDraft(popupId)
  }, [popupId, status.account?.id])
  useEffect(() => {
    if (!status.account) return
    return window.volplane.onOpenDraft((id) => void openDraft(id))
  }, [status.account?.id])
  useEffect(
    () =>
      window.volplane.onDraft((value) => {
        if (value.accountId !== accountRef.current || accountTransition.current) return
        setDraftList((list) =>
          list
            ? ['discarded', 'sent'].includes(value.state)
              ? list.filter((d) => d.id !== value.id)
              : list.map((d) => (d.id === value.id && value.version >= d.version ? value : d))
            : null
        )
      }),
    []
  )
  const openThreadId = thread?.id
  useEffect(() => {
    // A conversation just shown by `open` is read there already.
    if (!openThreadId || openingRef.current) return
    const version = openVersion.current
    let active = true
    const current = () => active && version === openVersion.current
    const accountId = status.account?.id
    void window.volplane
      .thread({ id: openThreadId })
      .then(async (value) => {
        if (!current()) return
        setThread(value)
        // A message still only listed (its download failed while opening, or sync listed new mail
        // in it): read the conversation whole, unless opening is doing that now.
        if (!connected || !accountId || openingRef.current || !value.messages.some((message) => message.partial))
          return
        setFetching(true)
        try {
          const whole = await window.volplane.refreshThread({ accountId, id: openThreadId })
          if (current()) setThread(whole)
        } finally {
          if (current()) setFetching(false)
        }
      })
      .catch((e) => {
        if (current()) setError(errorMessage(e))
      })
    return () => {
      active = false
      setFetching(false)
    }
  }, [openThreadId, status.lastSync])
  // The list scrolled to within twenty rows of its end loads more; it asks again when the cache
  // changes while it stays there (the background download adding rows).
  const nearEnd = listShown && viewport.height > 0 && windowEnd >= items.length - 20
  // A view that came back with no rows mounts no list, so no viewport ever nears its end: its
  // first page is asked for here, through the same `loadNext` (its in-flight mark and stall guard
  // included, so a view Gmail confirms empty stops asking). Not under the Unread filter, whose
  // empty list says nothing of the view itself. A search whose page brought no rows but names a
  // next one pages on the same way.
  const emptyView =
    listShown &&
    filter === 'all' &&
    rows.length === 0 &&
    (searchActive
      ? !searchBusy && !searchStopped && !!searchResult?.nextPageToken
      : raw.current.get(activeList())?.length === 0)
  useEffect(() => {
    if (nearEnd || emptyView) void loadNext()
  }, [nearEnd, emptyView, rows.length, searchResult?.nextPageToken, snapshot.more, mailboxMore, status.revision, pagingKey, relisted])
  // The Unread filter is applied by main to the list on screen, so changing it reads it again
  // from its first page. Every other view's boundary and remembered rows were read under the old
  // filter too: they go, so a view opened next reads its own first page under the new one.
  const filterShown = useRef(filter)
  useEffect(() => {
    if (filterShown.current === filter) return
    filterShown.current = filter
    ends.current.clear()
    for (const key of [...raw.current.keys()]) if (key.startsWith('mailbox:')) raw.current.delete(key)
    // The Inbox is read again under a split too (a split chosen clears the filter), so going back to
    // it never shows the filtered rows without the filter.
    if (loaded) void reload().catch(() => {})
  }, [filter])
  // A J past the last row waited for the next rows: it moves once they are here, unless another
  // account or view is on screen by then.
  useEffect(() => {
    const pending = pendingMove.current
    if (!pending) return
    if (pending.key !== pagingKey) {
      pendingMove.current = null
      return
    }
    if (rows.length <= pending.from) return
    pendingMove.current = null
    move(pending.step)
  }, [rows.length, pagingKey])
  // The bodies of the conversations around the selected one download ahead of opening.
  const aroundIndex = rows.findIndex((row) => row.id === (thread?.id ?? selected))
  const around =
    aroundIndex < 0
      ? ''
      : [aroundIndex, aroundIndex + 1, aroundIndex + 2, aroundIndex + 3, aroundIndex - 1, aroundIndex - 2]
          .map((at) => rows[at]?.id)
          // In All inboxes only the account on screen's: each account downloads its own.
          .filter((id): id is string => !!id && rowAccount(id) === status.account?.id)
          .join('|')
  useEffect(() => {
    if (!connected || !status.account || !around) return
    const accountId = status.account.id,
      ids = around.split('|')
    const timer = setTimeout(
      () => void window.volplane.prefetch?.({ accountId, threadIds: ids }).catch(() => {}),
      300
    )
    return () => clearTimeout(timer)
  }, [around, connected])
  const perform = async (action: () => Promise<unknown>) => {
    const generation = accountGeneration.current
    setPending(true)
    setError(null)
    try {
      await action()
      if (generation === accountGeneration.current) await reload()
    } catch (e) {
      if (generation === accountGeneration.current) setError(errorMessage(e))
    } finally {
      if (generation === accountGeneration.current) setPending(false)
    }
  }
  // These effects set state only when something is actually stale. A selection move is a
  // keyboard (sync) render whose effects flush at once; an update queued from them on every
  // j/k, even one that keeps the same value, counts as a nested update until the next idle
  // render, so a fast enough run of keys tripped React's update-depth limit.
  const rowIds = rows.map((row) => row.id).join('|')
  useEffect(() => {
    const valid = new Set(rows.map((row) => row.id))
    if (checked.some((id) => !valid.has(id)))
      setChecked((previous) => previous.filter((id) => valid.has(id)))
  }, [rowIds, checked])
  useEffect(() => {
    if (selected && rows.some((row) => row.id === selected)) return
    const next = rows[0]?.id ?? null
    // The list moved the cursor, not the user.
    cursorMoved.current = null
    // Focus the row lost by leaving with it, not focus the user put on a control since (a tab
    // clicked while the new view's rows load).
    const active = document.activeElement
    const hadListFocus =
      rowHadFocus.current &&
      !overlay &&
      !activeDraft &&
      (!active || active === document.body || !!active.closest('[data-thread]'))
    setSelected(next)
    // Never out of an open menu or dialog, or Ask AI: a sync can drop the row while focus is there.
    if (hadListFocus)
      requestAnimationFrame(() => {
        if (!focusHeld()) focusRow(next)
      })
  }, [rowIds, selected])
  // At launch the selected row takes focus once the list is there, so its focus ring shows.
  const launched = useRef(false)
  useEffect(() => {
    if (!ready || launched.current || !rows.length || popupId) return
    launched.current = true
    focusView()
  }, [ready, rows.length > 0])
  // A citation opened from another conversation is expanded and focused once that thread loads.
  const pendingCitation = useRef<{ id: string; held: () => boolean; turn: number | null } | null>(null)
  // A layout effect, so the new conversation's focus and expansion settle in the same task as
  // the conversation itself rather than waiting on the next key.
  useLayoutEffect(() => {
    if (!thread) {
      if (activeMessage !== null) setActiveMessage(null)
      if (expandedMessages.length) setExpandedMessages([])
      return
    }
    const citation = pendingCitation.current
    pendingCitation.current = null
    if (citation && thread.messages.some((message) => message.id === citation.id)) {
      setExpandedMessages((previous) => [
        ...new Set([
          ...previous.filter((id) => thread.messages.some((message) => message.id === id)),
          thread.messages.at(-1)!.id,
          citation.id
        ])
      ])
      focusMessage(citation.id, citation.held, citation.turn ?? undefined)
      return
    }
    setActiveMessage((previous) =>
      thread.messages.some((message) => message.id === previous)
        ? previous
        : thread.messages.at(-1)!.id
    )
    setExpandedMessages((previous) => {
      const kept = previous.filter((id) => thread.messages.some((message) => message.id === id))
      return kept.length
        ? kept
        : thread.messages
            .filter(
              (message, index) =>
                index === thread.messages.length - 1 || message.labels.includes('UNREAD')
            )
            .map((message) => message.id)
    })
  }, [thread?.id])
  const readerFocusVersion = useRef(0)
  const focusMessage = (id: string, held = focusHeld, keepTurn?: number) => {
    setActiveMessage(id)
    const turn = keepTurn ?? ++readerFocusVersion.current
    requestAnimationFrame(() => {
      if (turn !== readerFocusVersion.current || held()) return
      const target =
        document.querySelector<HTMLButtonElement>(`[data-message="${id}"] .message-header`) ??
        readerRef.current
      target?.focus()
    })
  }
  const moveMessage = (step: number) => {
    const index = messages.findIndex((message) => message.id === focusedMessage?.id)
    const message = messages[Math.max(0, Math.min(messages.length - 1, index + step))]
    if (message) focusMessage(message.id)
  }
  // A line as the native scroller steps, a page less a line of overlap, or to either end.
  const scrollReader = (step: 'line' | 'page' | 'end', direction: 1 | -1) => {
    const scroller = readerScroll.current
    if (!scroller) return
    const page = Math.max(scroller.clientHeight * 0.875, scroller.clientHeight - 40)
    scrollStep(scroller, (from) =>
      step === 'end' ? direction * Infinity : from + direction * (step === 'line' ? 40 : page)
    )
  }
  // O can come from a sender button or the isolated body about to be removed.
  const beforeCollapse = (id?: string) => {
    const card = document.activeElement?.closest<HTMLElement>('[data-message]')
    if (card && (!id || card.dataset.message === id))
      card.querySelector<HTMLButtonElement>('.message-header')?.focus()
  }
  const toggleMessage = (id: string) => {
    if (expandedMessages.includes(id)) beforeCollapse(id)
    setExpandedMessages((previous) =>
      previous.includes(id) ? previous.filter((value) => value !== id) : [...previous, id]
    )
  }
  const changeFilter = (value: typeof filter, origin?: 'keyboard' | 'pointer') => {
    cursorMoved.current = null
    setKeptRead(null)
    setFilter(value)
    setChecked([])
    if (thread) back('pointer')
    focusView(origin === 'keyboard')
  }
  const filtered = (list: Snapshot['rows']) =>
    filter === 'UNREAD' ? list.filter((row) => row.unread) : list
  // Scrolling or J near the end of a list loads its next rows: the next page of the cache, or once
  // the cache has no more, older conversations from Gmail (a quiet loading row shows at the end
  // meanwhile). A search continues with its next page. A Gmail request that brought nothing is
  // not repeated until the mail cache changes, for that account's view alone: one view reaching
  // its end never holds back another's older mail. What is in flight is kept the same way, by
  // account and view (a search is a view of its own), each request with its own token: another
  // account's or view's request never holds this one back, and a late answer ends only its own.
  const loadingNext = useRef(new Map<string, number>())
  const pagingToken = useRef(0)
  const olderStalled = useRef(new Map<string, number>())
  const pendingMove = useRef<{ step: number; from: number; key: string } | null>(null)
  const pagingStart = (key: string) => {
    const token = ++pagingToken.current
    loadingNext.current.set(key, token)
    return token
  }
  // Whether the request still owned its mark: an account change drops them all.
  const pagingEnd = (key: string, token: number) => {
    if (loadingNext.current.get(key) !== token) return false
    loadingNext.current.delete(key)
    return true
  }
  const olderMark = (key: string, loading: boolean) =>
    setOlderLoading((previous) => {
      if (previous.has(key) === loading) return previous
      const next = new Set(previous)
      if (loading) next.add(key)
      else next.delete(key)
      return next
    })
  const revisionRef = useRef(status.revision)
  revisionRef.current = status.revision
  // A Trash, Spam or Starred view opened or refreshed (or restored with its account): main starts its
  // Gmail listing over from the newest page (mail that arrived after Gmail confirmed the end is never
  // seen by sync there), the stall that held its requests back is lifted, and the newest page is
  // asked for at once, wherever the list is scrolled, since that is where new mail is. The request
  // keeps the view's in-flight mark, so nothing else asks for it meanwhile; one already on its way
  // keeps it, and the re-arm alone reaches main. Afterwards the usual triggers (an empty or short
  // view, the list's end) take over. The returned promise ends once main has re-armed, not after the
  // request. Best effort: a failed re-arm leaves the view as it was.
  const relist = (accountId: string, view: keyof typeof mailboxLabels, request: boolean) => {
    const stall = listKey(accountId, `mailbox:${view}`)
    const generation = accountGeneration.current
    olderStalled.current.delete(stall)
    // Quiet: the newest page comes in at the top of what the view already shows, so no loading line
    // stands at its end meanwhile. An empty view says Loading… on its own (`loadingEmpty`).
    const token = request && !loadingNext.current.has(stall) ? pagingStart(stall) : null
    const armed = (async () => {
      try {
        await window.volplane.rearmOlder({ accountId, view })
        return true
      } catch {
        return false
      }
    })()
    if (token !== null)
      void (async () => {
        try {
          if (!(await armed)) return
          const result = await window.volplane.loadOlder({ accountId, view })
          if (!accountIsCurrent(accountId, generation)) return
          if (result.added) {
            olderStalled.current.delete(stall)
            if (mailboxViewRef.current === view) await reload()
          } else if (!result.more) olderStalled.current.set(stall, revisionRef.current ?? 0)
        } catch (error) {
          if (accountIsCurrent(accountId, generation)) {
            olderStalled.current.set(stall, revisionRef.current ?? 0)
            setError(errorMessage(error))
          }
        } finally {
          if (pagingEnd(stall, token)) {
            olderMark(stall, false)
            setRelisted((count) => count + 1)
          }
        }
      })()
    else setRelisted((count) => count + 1)
    return armed
  }
  // The page after a view's last row, added to what it has; the view then reads through it.
  const nextPage = async (key: string, after: RowKey, accountId: string, generation: number) => {
    const unread = filterFor(key)
    if (key.startsWith('split:')) return reloadWorkflow(after)
    if (key === 'all') {
      const fresh = await window.volplane.allInboxes({ after, ...unread })
      if (!allInboxesRef.current || activeList() !== key) return
      const rows = appended(raw.current.get(key) ?? [], fresh.rows) as AccountRow[]
      if (rows.length) ends.current.set(key, rowKey(rows.at(-1)!))
      receiveAll(fresh, rows)
      return
    }
    if (key === 'inbox') {
      const fresh = await window.volplane.snapshot({ after, ...unread })
      if (!accountIsCurrent(accountId, generation) || activeList() !== key) return
      const rows = appended(raw.current.get(key) ?? [], fresh.rows)
      if (rows.length) ends.current.set(key, rowKey(rows.at(-1)!))
      apply({ ...fresh, rows })
      return
    }
    const view = key.slice('mailbox:'.length) as keyof typeof mailboxLabels
    const fresh = await window.volplane.mailbox({ accountId, view, after, ...unread })
    if (!accountIsCurrent(accountId, generation) || mailboxViewRef.current !== view) return
    const rows = appended(raw.current.get(key) ?? [], fresh.rows)
    if (rows.length) ends.current.set(key, rowKey(rows.at(-1)!))
    receiveMailbox(view, { ...fresh, rows })
    setMailboxRows(withPending(rows, view))
  }
  // Whether Gmail may have older conversations for this account view, and hasn't just been asked
  // in vain (since the mail cache last changed).
  const olderWanted = (stall: string) =>
    connected &&
    (mailboxView ? mailboxMore : !!snapshot.more) &&
    olderStalled.current.get(stall) !== (revisionRef.current ?? 0)
  // An empty view whose first page is due or on its way shows the loading row, not "is empty".
  const loadingEmpty =
    !searchActive && !!status.account && (olderHere || (emptyView && olderWanted(pagingKey)))
  const loadNext = async () => {
    if (!status.account) return
    const accountId = status.account.id
    if (searchActive) {
      const flight = listKey(accountId, 'search')
      if (searchResult?.nextPageToken && !searchStopped && !searchBusy && !loadingNext.current.has(flight)) {
        const token = pagingStart(flight)
        try {
          await search(true)
        } finally {
          pagingEnd(flight, token)
        }
      }
      return
    }
    const key = activeList()
    const generation = accountGeneration.current
    const stall = key === 'all' ? ALL_PAGING : listKey(accountId, key)
    if (loadingNext.current.has(stall)) {
      // A view's quiet refresh (`relist`) is on its way, and the user went to the end of what is
      // cached (scrolled there, or a J waits past the last row): they wait on it now, so it shows
      // as loading until it ends. A list short enough to show whole is not waiting on anything.
      const scroller = scrollRef.current
      const went = (!!scroller && scroller.scrollHeight > scroller.clientHeight + 1) || !!pendingMove.current
      if (went && !(rests.current.get(key) && raw.current.get(key)?.length)) olderMark(stall, true)
      return
    }
    const last = raw.current.get(key)?.at(-1)
    // The cache holds rows after the ones shown: the next page, or for a view left with none, its
    // first page.
    const cached = !!rests.current.get(key)
    // All inboxes pages through what every account has downloaded; older mail reaches it through
    // each account's own Inbox download.
    const older = !cached && key !== 'all' && olderWanted(stall)
    if (!cached && !older) return
    const token = pagingStart(stall)
    try {
      if (older) {
        olderMark(stall, true)
        // Main scans a bounded stretch of Gmail's listing a request: one that found only
        // conversations already cached while Gmail has more is progress, so the next stretch is
        // asked for at once. Only a failure (thrown) or the listing's end stops it; a stretch that
        // brought nothing new then waits for the mail cache to change.
        for (;;) {
          const result = await window.volplane.loadOlder({ accountId, view: mailboxView ?? 'INBOX' })
          if (!accountIsCurrent(accountId, generation) || activeList() !== key) return
          if (result.added || !result.more) {
            if (result.added) olderStalled.current.delete(stall)
            else olderStalled.current.set(stall, revisionRef.current ?? 0)
            break
          }
        }
      }
      if (last) await nextPage(key, rowKey(last), accountId, generation)
      else if (key.startsWith('split:')) await reloadWorkflow()
      else await reload()
    } catch (error) {
      if (accountIsCurrent(accountId, generation)) {
        // Not asked again until the mail cache changes, for the view that asked.
        olderStalled.current.set(stall, revisionRef.current ?? 0)
        setError(errorMessage(error))
      }
    } finally {
      if (pagingEnd(stall, token)) olderMark(stall, false)
    }
  }
  // The conversation the cursor shows beside the list counts as read once it has stayed there for
  // READ_DWELL (`openFor`): unless the user marked it read or unread meanwhile, or moved on.
  const dwell = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(dwell.current), [])
  // Every open asked for takes a number; one superseded while its account came on screen (All
  // inboxes) does nothing once it has.
  const navigation = useRef(0)
  // The row the user last moved the cursor to on purpose (J/K, the arrows, the pointer, ⇧J/⇧K, an
  // action moving on): only there does the reader's conversation count as read after READ_DWELL.
  // A cursor the list moved (a row that left, a refresh, a sync, a view opening) only shows.
  const cursorMoved = useRef<string | null>(null)
  const keepRead = (id: string) => {
    if (filterRef.current !== 'UNREAD') return
    const row = rowsRef.current.find((value) => value.id === id)
    if (row)
      setKeptRead({ ...row, unread: false, labels: row.labels.filter((label) => label !== 'UNREAD') })
  }
  // A deliberate open (`passing = false`) in flight or viewing an explicitly opened conversation:
  // passive side-by-side preview must not supersede it until the user returns to the list.
  const explicitOpen = useRef<number | null>(null)
  // A move the user made: the conversation it lands on may count as read after it stays, and a
  // read conversation kept in the Unread filter goes.
  const moveCursor = (id: string) => {
    explicitOpen.current = null
    cursorMoved.current = id
    setKeptRead(null)
  }
  // Focus leaving the list for something else (search, a composer, the palette, Ask AI): the
  // conversation beside it is not being read, so no timer marks it read.
  const stopReading = () => {
    clearTimeout(dwell.current)
    cursorMoved.current = null
  }
  // `cited` is a message to focus once the conversation (and its refresh) has loaded. `passing`:
  // side by side, the cursor shows it beside the list. Focus stays where it is, the checked rows
  // stay checked, and, when the user moved the cursor there (`dwell`), it is marked read and read
  // whole from Gmail only once it has stayed.
  const open = async (
    id: string | null,
    cited?: string,
    passing = false,
    dwells = passing
  ): Promise<void> => {
    if (!id) return
    clearTimeout(dwell.current)
    const asked = ++navigation.current
    // All inboxes: the conversation's account comes on screen first.
    const owner = rowAccount(id)
    if (owner && owner !== accountRef.current) {
      ++openVersion.current
      if (!passing) explicitOpen.current = openVersion.current
      if (passing || rowsRef.current.some((row) => row.id === id)) setSelected(id)
      try {
        await follow(owner)
      } catch (e) {
        if (asked === navigation.current) setError(errorMessage(e))
        return
      }
      if (asked !== navigation.current) return
      return openRef.current(id, cited, passing, dwells)
    }
    const version = ++openVersion.current
    const focusTurn = passing ? null : ++readerFocusVersion.current
    const openedAccount = accountRef.current
    if (!passing) explicitOpen.current = version
    timingStart('open', id)
    const readIntent = readIntentVersion.current
    // A source opened from Ask AI asked for focus; anything else leaves it in Ask AI. Neither
    // takes it from text the user went on to type while the conversation loaded.
    const held = passing ? () => true : heldSince(!!cited)
    if (cited) pendingCitation.current = { id: cited, held, turn: focusTurn }
    if (passing || rowsRef.current.some((row) => row.id === id)) setSelected(id)
    if (!passing) setChecked([])
    setOpening(true)
    setError(null)
    // Drawn at once, so the reader is there when focus moves on the next frame: after a menu or
    // a search result opened the conversation, that frame could come before React's own render
    // and leave focus nowhere. The cached copy takes focus too, rather than after the refresh.
    const show = (value: Thread, focus = true) => {
      flushSync(() => {
        setThread(value)
        if (openedAccount) setThreadOwner({ id: value.id, accountId: openedAccount })
        if (cited && value.messages.some((message) => message.id === cited)) {
          setExpandedMessages((previous) =>
            previous.includes(cited) ? previous : [...previous, cited]
          )
        }
      })
      timingEnd('open')
      if (!focus || focusTurn === null) return
      requestAnimationFrame(() => {
        if (version !== openVersion.current || focusTurn !== readerFocusVersion.current || held()) return
        if (cited && value.messages.some((message) => message.id === cited))
          focusMessage(cited, held, focusTurn)
        else readerRef.current?.focus()
      })
    }
    // Opening is a read intent. Use the same durable action queue as U, before refreshing,
    // so a stale refresh cannot bring UNREAD back over the acknowledged change. A read by opening
    // is silent, however the conversation was opened: no toast, and Undo stays with the user's
    // last action.
    const markRead = async (value: Thread) => {
      if (
        readIntent === readIntentVersion.current &&
        status.canModify &&
        value.messages.some((message) => message.labels.includes('UNREAD'))
      )
      {
        keepRead(id)
        await runAction('read', undefined, [id], 'silent')
      }
    }
    const refresh = (cached: Thread) =>
      status.account && connected
        ? window.volplane.refreshThread({ accountId: status.account.id, id })
        : Promise.resolve(cached)
    try {
      const cached = await window.volplane.thread({ id })
      if (version !== openVersion.current) return
      show(cached)
      if (passing) {
        // A body not downloaded yet is read at once; the rest waits until it has stayed.
        let shown = cached
        if (cached.messages.some((message) => message.partial)) {
          shown = await refresh(cached)
          if (version !== openVersion.current) return
          if (shown !== cached) show(shown)
        }
        // The user's move there starts one timer, once.
        if (!dwells || cursorMoved.current !== id) return
        cursorMoved.current = null
        dwell.current = setTimeout(() => {
          void (async () => {
            const current = threadRef.current
            if (version !== openVersion.current || current?.id !== id) return
            // Focus went elsewhere meanwhile (a dialog, search, a composer, Ask AI).
            if (document.activeElement?.closest(FOCUS_AWAY)) return
            try {
              await markRead(current)
              if (version !== openVersion.current) return
              const value = await refresh(current)
              if (version !== openVersion.current || value === current) return
              setThread(value)
              await markRead(value)
            } catch (e) {
              if (version === openVersion.current) setError(errorMessage(e))
            }
          })()
        }, READ_DWELL)
        return
      }
      await markRead(cached)
      if (version !== openVersion.current) return
      const value = await refresh(cached)
      if (version === openVersion.current && value !== cached) {
        // Update refreshed content without reclaiming focus after the user moved on (e.g. Escape).
        show(value, !!(cited && !cached.messages.some((message) => message.id === cited)))
        await markRead(value)
      }
    } catch (e) {
      if (cited) pendingCitation.current = null
      if (explicitOpen.current === version) explicitOpen.current = null
      if (version === openVersion.current) setError(errorMessage(e))
    } finally {
      if (version === openVersion.current) setOpening(false)
    }
  }
  const openRef = useRef(open)
  openRef.current = open
  // Side by side: Enter or Right moves focus into the reader on the conversation it shows, which
  // counts as opening it (read at once, Ask AI beside it when that is on).
  const enterReader = () => {
    const id = selectedRef.current
    if (!id) return
    if (!thread || thread.id !== id || openingRef.current) return void open(id)
    clearTimeout(dwell.current)
    setChecked([])
    readerRef.current?.focus()
    if (
      status.canModify &&
      thread.messages.some((message) => message.labels.includes('UNREAD'))
    ) {
      keepRead(id)
      void runAction('read', undefined, [id], 'silent')
    }
  }
  // Side by side: Escape or Left in the reader returns focus to the list, at the conversation the
  // reader still shows (or the preserved cursor when an unlisted conversation was opened).
  const toList = () => {
    explicitOpen.current = null
    readerFocusVersion.current++
    setInReader(false)
    const target =
      selectedRef.current && rowsRef.current.some((row) => row.id === selectedRef.current)
        ? selectedRef.current
        : (rowsRef.current[0]?.id ?? null)
    focusRow(target)
  }
  // Search, a composer, the palette or Ask AI taking over ends any read on its way.
  useEffect(() => {
    if (palette || searchOpen || activeDraft || askOpen) stopReading()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [palette, searchOpen, !!activeDraft, askOpen])
  // A window narrowed past side by side keeps the list on screen unless focus was in the reader.
  const wasWide = useRef(wide)
  useEffect(() => {
    if (wasWide.current && !wide && thread && !inReader) back('pointer')
    wasWide.current = wide
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wide])
  // The navigation over the mail closes once its labels fit beside it again.
  useEffect(() => {
    if (navPushed && nav) setNav(false)
  }, [navPushed])
  // Side by side, the reader shows the conversation at the list's cursor, which only a key or a
  // click moves. With nothing at the cursor the reader empties. Focus in the reader keeps what it
  // shows (J and K there open the next on purpose).
  useEffect(() => {
    if (!sideBySide || !ready || popupId || activeDraft || reading) return
    if (explicitOpen.current !== null && explicitOpen.current === openVersion.current) return
    if (!selected) {
      if (thread) back('pointer')
      return
    }
    if (thread?.id === selected && (openThreadOwner ?? rowAccount(selected)) === accountRef.current) return
    void openRef.current(selected, undefined, true, cursorMoved.current === selected)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sideBySide, ready, selected, thread?.id, !!activeDraft, reading, status.account?.id])
  // All inboxes: the account on screen follows the conversation at the cursor, beside the reader
  // or not, so its commands are that account's. A change refused meanwhile is tried again once an
  // action settles.
  const cursorAccount = listAll ? rowAccount(selected) : null
  useEffect(() => {
    if (!ready || popupId || activeDraft || !cursorAccount || cursorAccount === status.account?.id)
      return
    void follow(cursorAccount).catch((cause) => setError(errorMessage(cause)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, cursorAccount, status.account?.id, !!activeDraft, latestAction?.id, latestAction?.state])
  const move = (step: number) => {
    selectionAnchor.current = null
    const index = rows.findIndex((r) => r.id === selected)
    // Near the end the next rows load; past it, the move waits for them.
    if (index + step >= rows.length - 10) void loadNext()
    if (step > 0 && index >= 0 && index + step > rows.length - 1 && loadingNext.current.has(pagingKeyNow())) {
      pendingMove.current = { step, from: rows.length, key: pagingKeyNow() }
      return
    }
    const row = rows[Math.max(0, Math.min(rows.length - 1, index + step))]
    if (!row) return
    moveCursor(row.id)
    if (reading) {
      if (row.id !== thread!.id) void open(row.id)
      return
    }
    setSelected(row.id)
    focusRow(row.id)
  }
  const back = (origin: 'keyboard' | 'pointer' = 'keyboard') => {
    explicitOpen.current = null
    ++openVersion.current
    setOpening(false)
    setInReader(false)
    setThread(null)
    setThreadOwner(null)
    if (origin === 'keyboard') requestAnimationFrame(() => focusRow(selectedRef.current))
  }
  // Main discards the session on Cancel. A late page must neither hold a
  // replacement search up nor carry an old keyboard move into its results.
  const endSearchPage = (accountId: string) => {
    const key = listKey(accountId, 'search')
    loadingNext.current.delete(key)
    if (pendingMove.current?.key === key) pendingMove.current = null
  }
  const cancelSearch = () => {
    ++searchVersion.current
    const request = searchRequest.current
    searchRequest.current = null
    setSearchBusy(false)
    if (request) {
      endSearchPage(request.accountId)
      void window.volplane.cancelSearch(request).catch(() => {})
    }
  }
  const resetView = () => {
    // Every view chosen starts here, and is drawn once its rows are (focusFirst).
    timingStart('view')
    searchOrigin.current = null
    cursorMoved.current = null
    setKeptRead(null)
    // Waiting on you belongs to the Inbox it was opened over: any view chosen ends it.
    if (filterRef.current === 'WAITING') {
      filterRef.current = 'all'
      setFilter('all')
    }
    allInboxesRef.current = false
    setAllInboxes(false)
    cancelSearch()
    setMailboxView(null)
    setSearchActive(false)
    setSearchOpen(false)
    setSearchResult(null)
    setQuery('')
    setChecked([])
  }
  // A view opens on `prefer` when it is in the view, else on its first row.
  // Each view keeps its place while the window is open: the row selected and how far the list was
  // scrolled when it was left, by account and view (`viewMemory`). A view opened again without a
  // row of its own to show (`prefer`) comes back there, if that row is still in it.
  const viewMemory = useRef(new Map<string, { selected: string | null; scroll: number }>())
  const memoryKey = (view: string) => `${accountRef.current ?? ''}\u0000${view}`
  // Kept only while the selected row is one of the list's own: during a change of view the list
  // can hold the next view's rows with the last view's selection, which must not be kept for it.
  // While a view is being opened (`opening`), nothing is kept: the list may still hold the rows
  // and selection of the view being left, or the new view's before it settles on its row.
  // The view open in progress, by a number of its own: only that open clears it, and a change of
  // account ends whatever was opening.
  const viewOpening = useRef(0)
  const openingCount = useRef(0)
  const beginOpening = () => (viewOpening.current = ++openingCount.current)
  const endOpening = (token?: number) => {
    if (token === undefined || viewOpening.current === token) viewOpening.current = 0
  }
  const rememberView = () => {
    const chosen = selectedRef.current
    if (viewOpening.current !== 0 || searchActiveRef.current || !chosen || !rowsRef.current.some((row) => row.id === chosen)) return
    viewMemory.current.set(memoryKey(activeList()), { selected: chosen, scroll: scrollRef.current?.scrollTop ?? 0 })
  }
  useEffect(rememberView, [selected])
  // A change of view or account eases the list in (a short fade), so the change reads as one motion
  // rather than a jump; nothing is held back or remounted for it.
  const shownView = `${status.account?.id ?? ''}\u0000${searchActive ? 'search' : (mailboxView ?? activeSplit ?? (listAll ? 'all' : 'inbox'))}`
  const lastView = useRef(shownView)
  useEffect(() => {
    if (lastView.current === shownView) return
    lastView.current = shownView
    listRef.current?.animate?.([{ opacity: 0.35 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' })
  }, [shownView])
  const focusFirst = (
    origin: 'keyboard' | 'pointer',
    list: Snapshot['rows'],
    prefer?: string | null,
    held?: () => boolean,
    // What the view kept when it was left, read before it began to open.
    kept?: { selected: string | null; scroll: number }
  ) => {
    timingEnd('view')
    endOpening()
    if (prefer !== undefined) kept = undefined
    const wanted = prefer ?? kept?.selected
    const found = !!wanted && list.some((row) => row.id === wanted)
    setSelected(found ? wanted : (list[0]?.id ?? null))
    if (found && kept)
      requestAnimationFrame(() => {
        if (scrollRef.current) scrollRef.current.scrollTop = kept.scroll
      })
    focusView(origin === 'keyboard', held)
  }
  const inbox = (origin: 'keyboard' | 'pointer' = 'pointer', prefer?: string | null) => {
    setActiveSplit(null)
    resetView()
    back('pointer')
    focusFirst(origin, filtered(snapshot.rows), prefer, undefined, viewMemory.current.get(memoryKey('inbox')))
  }
  // All inboxes: every account's Inbox together, newest first, read from the first page.
  const showAllInboxes = async (
    origin: 'keyboard' | 'pointer' = 'pointer',
    prefer?: string | null
  ) => {
    const held = heldSince(true)
    const kept = viewMemory.current.get(memoryKey('all'))
    const opening = beginOpening()
    setActiveSplit(null)
    resetView()
    back('pointer')
    ends.current.delete('all')
    allInboxesRef.current = true
    setAllInboxes(true)
    try {
      const value = await window.volplane.allInboxes(
        filterRef.current === 'UNREAD' ? { unread: true } : {}
      )
      if (!allInboxesRef.current) return endOpening(opening)
      // Rendered at once, so the focus move on the next frame finds the rows.
      flushSync(() => {
        receiveAll(value)
        focusFirst(origin, filtered(value.rows), prefer, held, kept)
      })
    } catch (error) {
      endOpening(opening)
      setError(errorMessage(error))
    }
  }
  const showSplit = (
    id: string,
    origin: 'keyboard' | 'pointer' = 'pointer',
    prefer?: string | null
  ) => {
    resetView()
    setFilter('all')
    setActiveSplit(id)
    back('pointer')
    focusFirst(origin, splitView(id)?.rows ?? [], prefer, undefined, viewMemory.current.get(memoryKey(`split:${id}`)))
  }
  // Tab and ⇧Tab step through what the split strip shows: the whole Inbox (no tab), then each split.
  // Only while the strip is on screen (`splitStrip`).
  const stepSplit = (step: number) => {
    if (!splitStrip) return
    const tabs = splits.length + 1
    const index = splits.findIndex((split) => split.id === activeSplit) + 1
    const next = (index + step + tabs) % tabs
    if (next) showSplit(splits[next - 1]!.id, 'keyboard')
    else inbox('keyboard')
  }
  const rememberSearchOrigin = () => {
    if (!searchOpen && !searchActive)
      searchOrigin.current = {
        split: mailboxView ? null : activeSplit,
        mailbox: mailboxView,
        all: listAll,
        selected: selectedRef.current
      }
  }
  // From the reader too: the search field is in the list's top bar, so the list comes back.
  const openSearch = () => {
    stopReading()
    rememberSearchOrigin()
    if (thread && !sideBySide) back('pointer')
    setSearchOpen(true)
    requestAnimationFrame(() => searchRef.current?.focus())
  }
  // The palette's Search mail for “…”: the search opens on the text typed there and runs it.
  const searchFor = (text: string) => {
    openSearch()
    setQuery(text)
    void runSearch(text)
  }
  // Escape out of the search returns to the view it was opened from, on the row selected there
  // if it is still in that view.
  const closeSearch = () => {
    const origin = searchOrigin.current
    searchOrigin.current = null
    if (origin?.mailbox) void showMailbox(origin.mailbox, 'keyboard', origin.selected)
    else if (origin?.split && splits.some((split) => split.id === origin.split))
      showSplit(origin.split, 'keyboard', origin.selected)
    else if (origin?.all) void showAllInboxes('keyboard', origin.selected)
    else inbox('keyboard', origin?.selected)
  }
  // A new search goes to Gmail while connected and to the local copy otherwise; more results
  // come from where the search started. A search a view's command started (`origin`) gives its
  // first result focus as that view would, unless focus has moved on to typing or a layer since.
  const runSearch = async (text: string, more = false, origin?: 'keyboard' | 'pointer') => {
    if (!status.account || !text.trim()) return
    const held = heldSince(true)
    const source = more ? searchSource : connected ? 'gmail' : 'cache'
    if (!more) setSearchSource(source)
    const version = ++searchVersion.current
    const previous = searchRequest.current
    if (!more && previous) {
      endSearchPage(previous.accountId)
      void window.volplane.cancelSearch(previous).catch(() => {})
    }
    const request =
      more && searchResult
        ? { accountId: status.account.id, requestId: searchResult.requestId }
        : { accountId: status.account.id, requestId: crypto.randomUUID() }
    searchRequest.current = request
    // The next page comes as the list scrolls: what is checked and open stays.
    if (!more) {
      explicitOpen.current = null
      cursorMoved.current = null
      setMailboxView(null)
      setChecked([])
      setInReader(false)
      setThread(null)
      setThreadOwner(null)
      ++openVersion.current
      setSearchResult(null)
    }
    setSearchOpen(true)
    setSearchActive(true)
    setSearchStopped(false)
    setSearchBusy(true)
    setError(null)
    try {
      const value = await window.volplane.search({
        ...request,
        query: more && searchResult ? searchResult.query : text,
        source,
        ...(more && searchResult?.nextPageToken ? { pageToken: searchResult.nextPageToken } : {})
      })
      if (version === searchVersion.current) {
        setSearchResult(value)
        const first = value.rows.some((r) => r.id === selectedRef.current)
          ? selectedRef.current
          : (value.rows[0]?.id ?? null)
        setSelected(first)
        // From the search field, the first result takes focus while focus is still there.
        const fromField = document.activeElement === searchRef.current
        if (!more && (fromField || origin))
          requestAnimationFrame(() => {
            const active = document.activeElement
            // A short first page can trigger another page before this frame. It is
            // still the same search. Editing, cancelling or replacing it changes the ID.
            if (searchRequest.current?.requestId !== request.requestId || focusHeld()) return
            if (fromField ? active !== searchRef.current : held()) return
            if (
              !fromField &&
              origin === 'pointer' &&
              active &&
              active !== document.body &&
              !active.closest('[data-thread]')
            )
              return
            focusRow(first)
          })
      }
    } catch (e) {
      if (version === searchVersion.current) {
        endSearchPage(request.accountId)
        setSearchStopped(true)
        setError(errorMessage(e))
      }
    } finally {
      if (version === searchVersion.current) setSearchBusy(false)
    }
  }
  const search = (more = false) => runSearch(query, more)
  // Sent is Gmail's own in:sent search, so it reaches past the mail downloaded to this Mac.
  const showSent = (origin: 'keyboard' | 'pointer' = 'pointer') => {
    rememberSearchOrigin()
    setQuery(SENT_SEARCH)
    void runSearch(SENT_SEARCH, false, origin)
  }
  const showMailbox = async (
    view: keyof typeof mailboxLabels,
    origin?: 'keyboard' | 'pointer',
    prefer?: string | null
  ) => {
    if (!status.account) return
    const accountId = status.account.id, generation = accountGeneration.current
    // Typing begun elsewhere while the view loads (a search, a reply) keeps its focus.
    const held = heldSince(true)
    const kept = viewMemory.current.get(memoryKey(`mailbox:${view}`))
    const opening = beginOpening()
    setActiveSplit(null)
    resetView()
    back('pointer')
    // Sent before the view asks for anything, so its first read and first older page see it: main
    // takes requests in the order they come, so the read needn't wait for it.
    void relist(accountId, view, connected)
    setMailboxView(view)
    // At once, never another view's rows or a loading line: what this view showed last, until the
    // cache answers (in milliseconds).
    setMailboxTotal(null)
    setMailboxRows(withPending(raw.current.get(`mailbox:${view}`) ?? [], view))
    try {
      // Built for this view now: the refs the usual request reads follow the view only once it renders.
      const value = await window.volplane.mailbox({
        accountId,
        view,
        ...windowOf(`mailbox:${view}`),
        ...(filterRef.current === 'UNREAD' ? { unread: true } : {})
      })
      if (
        mailboxViewRef.current !== view ||
        !accountIsCurrent(accountId, generation)
      )
        return endOpening(opening)
      receiveMailbox(view, value)
      // With the actions still on their way, so starring or unstarring just now shows here at once.
      const fresh = withPending(value.rows, view)
      // Rendered at once, so the focus move on the next frame finds the new rows.
      flushSync(() => {
        setMailboxRows(fresh)
        focusFirst(origin ?? 'pointer', filtered(fresh), prefer, held, kept)
      })
    } catch (error) {
      endOpening(opening)
      if (accountIsCurrent(accountId, generation)) setError(errorMessage(error))
    }
  }
  const visibleIds = new Set(rows.map((row) => row.id))
  const shownRowMenu = rowMenu && listShown && visibleIds.has(rowMenu.id) ? rowMenu : null
  // While a row menu is open it is the target, so commands enable and execute against the live list:
  // a checked row's menu acts on the checked set, any other row's menu on that row alone.
  const targets = reading
    ? [thread!.id]
    : shownRowMenu
      ? checked.includes(shownRowMenu.id)
        ? checked.filter((id) => visibleIds.has(id))
        : [shownRowMenu.id]
      : checked.length
        ? checked.filter((id) => visibleIds.has(id))
        : selected && visibleIds.has(selected)
          ? [selected]
          : []
  const targetRows = rows.filter((row) => targets.includes(row.id))
  // In All inboxes the targets belong to the account on screen (it follows the cursor); an open
  // conversation keeps its verified owning account even when it is not listed in All inboxes.
  const targetsHere = targets.every((id) =>
    (reading && thread?.id === id && openThreadOwner ? openThreadOwner : rowAccount(id)) ===
    status.account?.id
  )
  const starred = reading
    ? thread!.messages.some((message) => message.labels.includes('STARRED'))
    : targetRows.length > 0 && targetRows.every((row) => row.labels?.includes('STARRED'))
  const anyUnread = reading
    ? thread!.messages.some((message) => message.labels.includes('UNREAD'))
    : targetRows.some((row) => row.unread)
  // Where Shift extends the selection from, and the checked rows it started with; a plain move,
  // X or a cleared selection starts the next extension afresh from the selected row.
  const selectionAnchor = useRef<{ id: string; base: string[] } | null>(null)
  const capped = () => setNotice(`Select up to ${SELECTION_CAP} conversations at a time`)
  // A row's own account's state, for its hover actions: in All inboxes it may not be the account
  // on screen (it comes on screen when one is used).
  const accountState = (owner: string | null | undefined) => {
    if (!owner || owner === status.account?.id) return { canModify: status.canModify, connected }
    const summary = accounts?.accounts.find((item) => item.account.id === owner)
    return { canModify: !!summary?.canModify, connected: summary?.connection === 'connected' }
  }
  const rowState = (id: string) => accountState(rowAccount(id))
  // The last action's own account (All inboxes may show another): its Cancel, Retry, Review and
  // Undo act there.
  const actionAccount = accountState(latestAction?.accountId)
  // The label picker's account: a retried action's own, else the account on screen.
  const pickerCanModify = accountState(retryTarget?.accountId).canModify
  // In All inboxes the checked conversations are the account on screen's: an action runs in one
  // account, and moving the cursor to another account's conversation starts over.
  const here = (id: string) => rowAccount(id) === status.account?.id
  const toggleSelection = (id: string | null) => {
    if (!id || !here(id)) return
    selectionAnchor.current = null
    if (checked.includes(id)) setChecked(checked.filter((value) => value !== id))
    else if (checked.length >= SELECTION_CAP) capped()
    else setChecked([...checked, id])
  }
  // The rows from the anchor to `target` join the checked rows the extension started with.
  const selectRange = (target: string) => {
    const kept = selectionAnchor.current
    const anchor =
      kept && rows.some((row) => row.id === kept.id)
        ? kept
        : { id: selected ?? target, base: checked }
    selectionAnchor.current = anchor
    const from = rows.findIndex((row) => row.id === anchor.id)
    const to = rows.findIndex((row) => row.id === target)
    if (from < 0 || to < 0) return
    const range = rows
      .slice(Math.min(from, to), Math.max(from, to) + 1)
      .map((row) => row.id)
      .filter(here)
    const next = [...new Set([...anchor.base.filter((id) => !range.includes(id)), ...range])]
    if (next.length > SELECTION_CAP) capped()
    setChecked(next.slice(0, SELECTION_CAP))
  }
  const extendSelection = (step: number) => {
    const index = rows.findIndex((row) => row.id === selected)
    const row = rows[Math.max(0, Math.min(rows.length - 1, index + step))]
    if (!row) return
    selectRange(row.id)
    moveCursor(row.id)
    setSelected(row.id)
    focusRow(row.id)
  }
  const selectAll = () => {
    selectionAnchor.current = null
    const listed = rows.filter((row) => here(row.id))
    if (listed.length > SELECTION_CAP) capped()
    setChecked(listed.slice(0, SELECTION_CAP).map((row) => row.id))
  }
  const switchToAccount = (n: number) => {
    const target = accounts?.accounts[n - 1]?.account.id
    if (target) void switchAccount(target).catch((cause) => setError(errorMessage(cause)))
  }
  const openRowMenu = (id: string, at: Omit<RowMenu, 'id'>) => {
    explicitOpen.current = null
    setInReader(false)
    setSelected(id)
    setRowMenu({ id, ...at })
  }
  useEffect(() => {
    if (rowMenu && !shownRowMenu) setRowMenu(null)
  })
  // A Volplane AI card that changed mail in one operation shows the usual Undo toast; a larger batch
  // keeps its single Undo on the card.
  const aiActed = (ids: string[]) => {
    const account = status.account
    const generation = accountGeneration.current
    if (ids.length !== 1 || !account || !accountIsCurrent(account.id, generation)) return
    void window.volplane
      .operations({ accountId: account.id })
      .then((values) => {
        if (!accountIsCurrent(account.id, generation)) return
        const value = values.find((item) => item.id === ids[0])
        if (!value) return
        latestActionRef.current = value
        setLatestAction(value)
        setFreshAction(value.id)
        changeOperations((current) => [value, ...current.filter((item) => item.id !== value.id)])
      })
      .catch(() => {})
  }
  // The conversation on screen after an action: only its messages' labels cross again (an action
  // changes nothing else), and messages whose labels stayed keep their objects. Its whole copy is
  // read when its messages differ or one is still only listed, or with no label read to ask.
  const relabeled = async (shown: Thread): Promise<Thread> => {
    if (!shown.messages.some((message) => message.partial))
      try {
        const fresh = await window.volplane.threadLabels({ id: shown.id })
        if (fresh.messages.length === shown.messages.length && fresh.messages.every((message, index) => message.id === shown.messages[index]!.id)) {
          let changed = false
          const messages = shown.messages.map((message, index) => {
            const labels = fresh.messages[index]!.labels
            if (labels.length === message.labels.length && labels.every((label, at) => label === message.labels[at])) return message
            changed = true
            return { ...message, labels }
          })
          return changed ? { ...shown, messages } : shown
        }
      } catch {
        // Read whole below.
      }
    return window.volplane.thread({ id: shown.id })
  }
  // `held` was taken when the action began, so focus the user moved on to since then stays.
  // An action's account went off screen while it ran only because All inboxes followed the cursor
  // to another account's conversation (no account was chosen since `session`): its outcome, the
  // toast with its Undo, still belongs on screen.
  const followedAway = (session: number) =>
    allInboxesRef.current && session === sessionGeneration.current
  // `automatic`: 'silent' for a read the window made itself.
  const actionCompleted = async (value: MailOperation, held: () => boolean, automatic: Automatic = false, generation = accountGeneration.current, session = sessionGeneration.current) => {
    const away = !accountIsCurrent(value.accountId, generation)
    if (away && !followedAway(session)) return
    // A read by staying never becomes the action Undo and the toast are about.
    if (!(automatic === 'silent' || value.silent)) {
      latestActionRef.current = value
      setLatestAction(value)
      setFreshAction(value.id)
      changeOperations((values) => [value, ...values.filter((item) => item.id !== value.id)])
    }
    if (away) return void reloadAllRef.current().catch(() => {})
    if (!automatic) setChecked([])
    const previousIndex = rowsRef.current.findIndex((row) => row.id === selectedRef.current)
    const fresh =
      mailboxView && status.account
        ? await window.volplane.mailbox(mailboxRequest(status.account.id, mailboxView))
        : await window.volplane.snapshot(inboxRequest())
    if (!accountIsCurrent(value.accountId, generation) || fresh.status.account?.id !== value.accountId) return
    let next: Row[] = withPending(fresh.rows, mailboxView ?? 'inbox')
    if (mailboxView) {
      receiveMailbox(mailboxView, fresh)
      setMailboxRows(next)
    } else apply(fresh)
    if (listAll) next = (await reloadAllRef.current()) ?? next
    void reloadWorkflow().catch(() => {})
    const shownThread = threadRef.current
    if (shownThread) {
      const fresh = await relabeled(shownThread)
      if (accountIsCurrent(value.accountId, generation) && threadRef.current?.id === shownThread.id) setThread(fresh)
    }
    if (!accountIsCurrent(value.accountId, generation)) return
    // A later queued action already moved the selection; leave it alone.
    if (searchActive && !automatic) await search()
    else if (!automatic && queuedActions.current <= 1) {
      const current = selectedRef.current
      const focusId = next.some((row) => row.id === current)
        ? current
        : (next[Math.min(Math.max(previousIndex, 0), next.length - 1)]?.id ?? null)
      if (focusId !== current) cursorMoved.current = null
      setSelected(focusId)
      requestAnimationFrame(() => {
        // Never out of an open menu or dialog, Ask AI or a reply begun since: E would then act
        // on the reader.
        if (!accountIsCurrent(value.accountId, generation) || held()) return
        if (reading) readerRef.current?.focus()
        else focusRow(focusId)
      })
    }
  }
  // Back to the cached truth after an action failed or changed nothing: the lists and every
  // split, each with the predictions of actions still on their way.
  const revert = () => Promise.allSettled([reload(), reloadWorkflow()])
  const settle = async (
    operation: () => Promise<MailOperation>,
    held = heldSince(),
    automatic: Automatic = false
  ) => {
    if (!status.account) return
    const accountId = status.account.id, generation = accountGeneration.current
    const session = sessionGeneration.current
    setPending(true)
    setError(null)
    try {
      await actionCompleted(await operation(), held, automatic, generation, session)
    } catch (error) {
      const away = !accountIsCurrent(accountId, generation)
      if (away && !followedAway(session)) return
      setError(errorMessage(error))
      if (away) return void reloadAllRef.current().catch(() => {})
      // Revert the optimistic change to the cached truth.
      await revert()
      if (thread && accountIsCurrent(accountId, generation)) {
        const restored = await relabeled(thread).catch(() => thread)
        if (accountIsCurrent(accountId, generation)) setThread(restored)
      }
    } finally {
      if (accountIsCurrent(accountId, generation) || followedAway(session)) {
        setPending(false)
        if (queuedActions.current <= 1) setPendingAction(null)
      }
    }
  }
  // Apply the action's label change locally right away; the confirmed result replaces it.
  const undoView = useRef<null | {
    rows: Snapshot['rows']
    mailbox: Snapshot['rows']
    all: AccountRow[]
    search: SearchResult | null
    workflow: typeof workflow
    thread: Thread | null
    reading: boolean
    selected: string | null
  }>(null)
  // `silent`: a conversation read by opening it (or by its staying beside the list) changes the
  // list as any read does, but is no action of the user's: the view Undo restores and the action
  // toast stay the last deliberate action's.
  // The subject of each conversation an action took, as it read when acted on, for the toast once
  // the conversation has left the list.
  const actionSubjects = useRef(new Map<string, string>())
  const subjectOf = (id: string) =>
    (threadRef.current?.id === id ? threadRef.current.messages.at(-1)?.subject : undefined) ??
    rows.find((row) => row.id === id)?.subject ??
    ''
  const predict = (
    action: MailAction,
    labelId: string | undefined,
    threadIds: string[],
    silent = false
  ) => {
    if (!silent)
      undoView.current = {
      rows: snapshot.rows,
      mailbox: mailboxRows,
      all: allRows,
      search: searchResult,
      workflow,
      thread,
      reading,
      selected
      }
    const change = (labels: string[]) => {
      const delta = actionDelta(labels, action, labelId)
      return [...labels.filter((label) => !delta.remove.includes(label)), ...delta.add]
    }
    const prediction: Prediction = { action, labelId, threadIds }
    const update =
      (projection: Projection) =>
      <T extends Row>(list: T[]) =>
        predicted(list, prediction, projection)
    // Acting on a conversation that is neither the open one nor in the list (a contact's
    // recent conversations) leaves the selection and the reader alone.
    const index = rows.findIndex((row) => threadIds.includes(row.id))
    // Whether the open conversation, or the first one acted on in the list, leaves the list shown.
    const shown: Projection = searchActive
      ? 'search'
      : (mailboxView ?? (activeSplit ? splitProjection(workflow?.state, activeSplit) : 'inbox'))
    const subject = thread && threadIds.includes(thread.id) ? thread.id : rows[index]?.id
    const subjectLabels =
      rows.find((row) => row.id === subject)?.labels ??
      (thread && thread.id === subject
        ? [...new Set(thread.messages.flatMap((message) => message.labels))]
        : [])
    const leaves =
      !!subject && leavesList(shown, action, actionDelta(subjectLabels, action, labelId))
    // Reading, the open conversation leaving moves on to the next; from the list (beside the
    // reader too) the cursor moves on, and the reader beside it follows.
    if (leaves && (reading ? threadIds.includes(thread!.id) : index >= 0)) {
      const next =
        rows.slice(index + 1).find((row) => !threadIds.includes(row.id)) ??
        rows
          .slice(0, index)
          .reverse()
          .find((row) => !threadIds.includes(row.id))
      // Moving on past the conversation acted on is the user's move.
      if (next) moveCursor(next.id)
      setSelected(next?.id ?? null)
      if (reading) {
        if (next) void open(next.id)
        else back()
      } else requestAnimationFrame(() => focusRow(next?.id ?? null))
    }
    if (action !== 'read' && keptRead && threadIds.includes(keptRead.id)) setKeptRead(null)
    // Each list by its own rule: unstarring in Starred keeps the conversation in the Inbox, and
    // archiving there takes it out of the Inbox while it stays starred.
    setSnapshot((previous) => ({ ...previous, rows: update('inbox')(previous.rows) }))
    setAllRows(update('inbox'))
    if (mailboxView) setMailboxRows(update(mailboxView))
    setSearchResult((previous) =>
      previous ? { ...previous, rows: update('search')(previous.rows) } : previous
    )
    setWorkflow((previous) =>
      previous
        ? {
            ...previous,
            splits: previous.splits.map((split) => ({
              ...split,
              rows: update(splitProjection(previous.state, split.id))(split.rows)
            }))
          }
        : previous
    )
    if (!leaves)
      setThread((previous) =>
        previous && threadIds.includes(previous.id)
          ? {
              ...previous,
              messages: previous.messages.map((message) => ({
                ...message,
                labels: change(message.labels)
              }))
            }
          : previous
      )
    if (!silent) {
      const ids = [...new Set(threadIds)]
      for (const id of ids) actionSubjects.current.set(id, subjectOf(id))
      setPendingAction(doneLabel(action, ids.length, ids.length === 1 ? subjectOf(ids[0]!) : undefined))
    }
    return prediction
  }
  const runAction = (
    action: MailAction,
    labelId?: string,
    threadIds = targets,
    automatic: Automatic = false
  ) => {
    if (!automatic) setLocalUndo(null)
    const account = status.account
    // A retry is the failed action's own, in its own account.
    const retry = automatic ? null : retryTarget
    if (!account || (!threadIds.length && !retry)) return
    // In All inboxes an action runs in the account of the conversations it names (never two at
    // once), which comes on screen first.
    const owners = new Set(
      threadIds.map((id) =>
        threadRef.current?.id === id && threadOwnerRef.current?.id === id
          ? threadOwnerRef.current.accountId
          : (rowAccount(id) ?? account.id)
      )
    )
    if (!retry && owners.size > 1) return
    const [owner] = owners
    if (!retry && owner && owner !== account.id) {
      if (automatic) return
      // The cursor goes to what the action is on, so the account on screen follows it there.
      if (!threadIds.includes(selectedRef.current ?? '')) setSelected(threadIds[0]!)
      void follow(owner).then(
        () => {
          if (accountRef.current === owner) void runActionRef.current(action, labelId, threadIds)
        },
        (cause) => setError(errorMessage(cause))
      )
      return
    }
    if (!automatic && (action === 'read' || action === 'unread')) {
      readIntentVersion.current++
      // Marked by hand: no timer marks the conversation on screen read after this.
      if (threadIds.includes(threadRef.current?.id ?? '')) {
        clearTimeout(dwell.current)
        if (cursorMoved.current && threadIds.includes(cursorMoved.current)) cursorMoved.current = null
      }
    }
    const held = automatic ? () => true : heldSince()
    if (!automatic) {
      setLabelPicker(false)
      setRetryTarget(null)
    }
    const prediction =
      !retry && status.connection === 'connected' && status.sync !== 'offline'
        ? predict(action, labelId, threadIds, automatic === 'silent')
        : null
    if (prediction) predictions.current.push(prediction)
    const done = () => {
      predictions.current = predictions.current.filter((value) => value !== prediction)
    }
    const accountId = retry?.accountId ?? account.id
    if (!retry && new Set(threadIds).size > 1)
      return queueAction(() => settleBulk(accountId, threadIds, action, labelId, held, done))
    const execute = async () => {
      const prepared = retry
        ? await window.volplane.retryAction({
            accountId,
            id: retry.id,
            ...(labelId ? { labelId } : {})
          })
        : await window.volplane.prepareAction({
            accountId,
            threadIds,
            action,
            ...(labelId ? { labelId } : {}),
            // Journaled as the window's own read, so a reopened window keeps it out of Undo too.
            ...(automatic === 'silent' ? { silent: true } : {})
          })
      return window.volplane.executeAction({ accountId, id: prepared.id })
    }
    // One action at a time: the next one prepares against the confirmed result of this one.
    return queueAction(() =>
      settle(
        async () => {
          try {
            return await execute()
          } finally {
            done()
          }
        },
        held,
        automatic
      )
    )
  }
  const runActionRef = useRef(runAction)
  runActionRef.current = runAction
  // An action on several conversations: main runs it as a bulk action (journaled batches of 20
  // conversations and 200 messages, stopping at the first that fails or leaves anything uncertain
  // or unsubmitted, one group that Undo reverts whole). Conversations it did not change go back to
  // their cached labels, and the error says exactly how far it got.
  const settleBulk = async (
    accountId: string,
    threadIds: string[],
    action: MailAction,
    labelId: string | undefined,
    held: () => boolean,
    done: () => void
  ) => {
    const generation = accountGeneration.current
    const session = sessionGeneration.current
    setPending(true)
    setError(null)
    let bulk: MailBulk
    try {
      bulk = await window.volplane.bulkAction({
        accountId,
        threadIds: [...new Set(threadIds)],
        action,
        ...(labelId ? { labelId } : {})
      })
    } catch (error) {
      done()
      if (!accountIsCurrent(accountId, generation) && !followedAway(session)) return
      setError(errorMessage(error))
      await revert()
      setPending(false)
      if (queuedActions.current <= 1) setPendingAction(null)
      return
    }
    done()
    // Still on screen: its account, or All inboxes that followed the cursor to another account.
    const shown = () => accountIsCurrent(accountId, generation) || followedAway(session)
    if (!shown()) return
    try {
      if (bulk.operations.length) {
        const ids = new Set(bulk.operations.map((value) => value.id))
        changeOperations((values) => [
          ...bulk.operations.slice(0, -1).reverse(),
          ...values.filter((value) => !ids.has(value.id))
        ])
        await actionCompleted(bulk.operations.at(-1)!, held, false, generation, session)
      } else await revert()
      if (!shown()) return
      // Failed conversations need review; the rest of those not changed were never sent.
      const unchanged = bulk.unsubmitted + bulk.missing
      const told = [
        manyDone[action](`${bulk.applied} of ${bulk.conversations}`),
        ...(bulk.failed ? [`${bulk.failed} need review`] : []),
        ...(unchanged ? [`${unchanged} ${unchanged === 1 ? 'was' : 'were'} not changed`] : [])
      ]
      if (bulk.failed || unchanged)
        setError(
          bulk.applied || bulk.failed
            ? `${told.join('; ')}.${bulk.error ? ` ${bulk.error}` : ''}`
            : (bulk.error ?? 'Nothing was changed.')
        )
    } catch (error) {
      if (shown()) setError(errorMessage(error))
    } finally {
      if (shown()) {
        setPending(false)
        if (queuedActions.current <= 1) setPendingAction(null)
      }
    }
  }
  const queueAction = (task: () => Promise<unknown>) => {
    queuedActions.current++
    const run = actionChain.current.then(task).finally(() => queuedActions.current--)
    actionChain.current = run.catch(() => {})
    return run
  }
  // Undo of an action (every batch of a bulk action), or Undo again for what an earlier Undo left.
  // Main answers for the whole action, and the error says exactly what was not undone.
  // Undo runs in the action's own account, whichever account All inboxes shows meanwhile.
  const settleUndo = async (target: { accountId: string; id: string }, held: () => boolean) => {
    if (!status.account) return
    const generation = accountGeneration.current
    const session = sessionGeneration.current
    const shown = () => accountIsCurrent(target.accountId, generation) || followedAway(session)
    setPending(true)
    setError(null)
    try {
      const undone = await window.volplane.undoAction({
        accountId: target.accountId,
        id: target.id
      })
      if (!shown()) return
      if (undone.operations.length) {
        const made = new Map(undone.operations.map((item) => [item.undoOf, item.id]))
        const ids = new Set(made.values())
        changeOperations((values) => [
          ...undone.operations.slice(0, -1).reverse(),
          ...values
            .filter((item) => !ids.has(item.id))
            .map((item) => (made.has(item.id) ? { ...item, undoneBy: made.get(item.id)! } : item))
        ])
        await actionCompleted(undone.operations.at(-1)!, held, false, generation, session)
      } else await revert()
      if (!shown()) return
      if (undone.applied < undone.conversations) {
        const { failed, unsubmitted: left } = undone
        const told = [
          `Undid ${undone.applied} of ${undone.conversations} conversation${undone.conversations === 1 ? '' : 's'}`,
          ...(failed ? [`${failed} need${failed === 1 ? 's' : ''} review`] : []),
          ...(left ? [`${left} ${left === 1 ? 'was' : 'were'} not undone yet`] : [])
        ]
        setError(`${told.join('; ')}.${undone.error ? ` ${undone.error}` : ''}`)
      }
    } catch (error) {
      if (!shown()) return
      setError(errorMessage(error))
      // Main refused (already undone, nothing it can revert): the journal says so, and Z goes on
      // to the step before instead of meeting the same refusal again.
      if (accountRef.current === target.accountId)
        void window.volplane
          .operations({ accountId: target.accountId })
          .then((values) => {
            if (accountIsCurrent(target.accountId, generation) && accountRef.current === target.accountId)
              receiveOperations(values)
          })
          .catch(() => {})
      // Revert the optimistic change to the cached truth.
      await revert()
      if (thread && accountIsCurrent(target.accountId, generation)) {
        const restored = await relabeled(thread).catch(() => thread)
        if (accountIsCurrent(target.accountId, generation)) setThread(restored)
      }
    } finally {
      if (shown()) {
        setPending(false)
        if (queuedActions.current <= 1) setPendingAction(null)
      }
    }
  }
  // Z's steps in the accounts the list shows (every account's in All inboxes), newest first.
  const stepsOf = (list: MailOperation[]) =>
    undoEntries(list).filter(
      (value) => allInboxesRef.current || value.accountId === accountRef.current
    )
  const undoSteps = stepsOf(operationList)
  const executeOperation = (
    value: MailOperation,
    mode: 'apply' | 'undo' | 'reconcile',
    held = heldSince()
  ) =>
    mode === 'undo'
      ? settleUndo(value, held)
      : settle(() => {
          const input = { accountId: value.accountId, id: value.id }
          return mode === 'reconcile'
            ? window.volplane.reconcileAction(input)
            : window.volplane.executeAction(input)
        }, held)
  const cancelQueued = async () => {
    const target = latestAction?.state === 'queued' ? latestAction : null
    if (!target || pending) return
    const generation = accountGeneration.current
    const session = sessionGeneration.current
    // In its own account, which All inboxes may have moved off screen since.
    const shown = () => accountIsCurrent(target.accountId, generation) || followedAway(session)
    if (!shown()) return
    setPending(true)
    setError(null)
    try {
      await window.volplane.cancelAction({ accountId: target.accountId, id: target.id })
      if (!shown()) return
      setLatestAction((value) => (value?.id === target.id ? null : value))
      changeOperations((values) => values.filter((value) => value.id !== target.id))
    } catch (error) {
      if (shown()) setError(errorMessage(error))
    } finally {
      if (shown()) setPending(false)
    }
  }
  // `accountId`: the labels of the account a retried action belongs to, which may not be on screen.
  const showLabels = async (
    mode: PickerMode = 'applyLabel',
    ids: string[] | null = null,
    unlisted = false,
    accountId = (reading && openThreadOwner) || status.account?.id
  ) => {
    if (!status.account || !accountId) return
    const generation = accountGeneration.current, version = ++labelReadVersion.current
    const session = sessionGeneration.current
    const current = () =>
      version === labelReadVersion.current &&
      (accountIsCurrent(accountId, generation) || followedAway(session))
    const pinned = ids ?? (reading && thread ? [thread.id] : null)
    const pinnedUnlisted = unlisted || (ids === null && reading && !!thread && !visibleIds.has(thread.id))
    rememberFocus()
    setPickerMode(mode)
    setPickerIds(pinned)
    setPickerUnlisted(pinnedUnlisted)
    setLabelQuery('')
    setLabels([])
    setLabelPicker(true)
    try {
      const values = await window.volplane.labels({ accountId })
      if (current()) setLabels(values)
    } catch (error) {
      if (current()) setError(errorMessage(error))
    }
  }
  const showSplits = () => {
    rememberFocus()
    setPickerMode('split')
    setPickerIds(null)
    setPickerUnlisted(false)
    setLabelQuery('')
    setLabelPicker(true)
  }
  // Retry (and Choose another label) act in the failed action's own account, whichever account
  // All inboxes shows meanwhile.
  const retryFailed = (chooseLabel = false) => {
    if (!latestAction || !status.account) return
    const accountId = latestAction.accountId
    if (chooseLabel) {
      setRetryTarget({ accountId, id: latestAction.id })
      void showLabels(latestAction.action as PickerMode, null, false, accountId)
      return
    }
    // Retrying an Undo undoes again what it left: main reverts only what is still changed.
    if (latestAction.undoOf) {
      const target = { accountId, id: latestAction.undoOf }
      const held = heldSince()
      void queueAction(() => settleUndo(target, held))
      return
    }
    const id = latestAction.id
    void queueAction(() => settle(async () => {
      const prepared = await window.volplane.retryAction({ accountId, id })
      return window.volplane.executeAction({ accountId, id: prepared.id })
    }))
  }
  const createLabel = async () => {
    if (!status.account || !newLabel.trim()) return
    // The picker's account: a retried action's own, else the account on screen.
    const accountId = retryTarget?.accountId ?? status.account.id
    const generation = accountGeneration.current, session = sessionGeneration.current
    const current = () => accountIsCurrent(accountId, generation) || followedAway(session)
    ++labelReadVersion.current
    setPending(true)
    setError(null)
    try {
      const created = await window.volplane.createLabel({
        accountId,
        name: newLabel.trim()
      })
      if (!current()) return
      setLabels((previous) => [...previous, created])
      setNewLabel('')
      setLabelQuery(created.name)
    } catch (error) {
      if (current()) setError(errorMessage(error))
    } finally {
      if (current()) setPending(false)
    }
  }
  // The navigation's toggle (or ⇧⌘M) shows its labels or hides them again: kept as a setting in a
  // wide window, over the mail until a view is chosen in a narrow one. Never on hover. From the
  // keyboard, expanding moves focus into it at the view on screen, and collapsing it from inside
  // returns focus to where it came from.
  const toggleNav = (origin?: 'keyboard' | 'pointer') => {
    const expand = !navExpanded
    if (expand) void updateOwner.refresh().catch(() => {})
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const inside = !!active?.closest('.sidebar')
    // Kept as the setting: the labels open and close in place.
    if (nav) setNav(false)
    updateSettings({ ...settings, sidebar: expand })
    if (origin === 'pointer') return
    if (expand) {
      // From a dialog that is closing (the palette), focus later returns to where that dialog was
      // opened from.
      const from = active?.closest('[role="dialog"]') ? dialogOrigin.current : active
      requestAnimationFrame(() => enterNav(from))
    } else if (inside) requestAnimationFrame(leaveNav)
  }
  // A view chosen in the navigation: one opened over the mail closes first.
  const navGo = (run: () => void) => {
    if (navOverlay) {
      setNav(false)
      if (navOrigin.current?.isConnected && !navOrigin.current.closest('.sidebar'))
        navOrigin.current.focus()
    }
    navOrigin.current = null
    run()
  }
  const opened = (show: () => void) => () => {
    rememberFocus()
    show()
  }
  const ai: Ai = { ...chat, setup: () => setAiSettings(true) }
  // The one-time welcome (Welcome.tsx): on the real Inbox of the main window, once settings are
  // read, until it is finished or skipped. Help → Show the basics again plays it again.
  const touring = settingsLoaded && settings.welcome === 'pending' && !popupId && !!status.account && ready
  const endTour = () => {
    updateSettings({
      ...settings,
      welcome: 'done',
      // The first send afterwards says Undo works while it counts down.
      sendHint: settings.sendHint === 'off' ? 'pending' : settings.sendHint
    })
  }
  const tour = useTour(settingsLoaded && settings.welcome === 'pending', touring, rows.length, status.canModify, endTour)
  // The AI setup card shows in the Inbox while no AI key is set up, after the welcome, until it is
  // answered or put away with Not now.
  const aiMissing =
    !!ai.status && ai.status.error?.code !== 'protected_storage_unavailable' && !ai.status.providers.some((value) => value.configured)
  // Before paint, so the card is drawn in the same frame as the list it sits over.
  useLayoutEffect(() => {
    if (settingsLoaded && settings.aiCard === 'show' && settings.welcome === 'done' && aiMissing && !popupId) setAiCard(true)
  }, [settingsLoaded, settings.aiCard, settings.welcome, aiMissing])
  // The list waits at most LAYOUT_WAIT_MS for the lines, logos and setup card.
  const [layoutTimeout, setLayoutTimeout] = useState<string | null>()
  const linesKnown = waitingAnswered && deliveries !== undefined
  useEffect(() => {
    if (!loaded || (listLaidOut && linesKnown)) return
    setLayoutTimeout(undefined)
    const timer = setTimeout(() => {
      setLayoutTimeout(lineScope)
      setListLaidOut(true)
    }, LAYOUT_WAIT_MS)
    return () => clearTimeout(timer)
  }, [loaded, listLaidOut, lineScope, linesKnown])
  // Beside the reader a sender with no logo takes no slot, so its row waits for the answer too.
  const firstLogosKnown =
    !sideBySide ||
    items.slice(0, 30).every((item) => {
      const accountId = item.kind === 'row' ? rowAccount(item.row.id) : null
      return !accountId || item.kind !== 'row' || rowLogo.answered(rowLogoItem(accountId, item.row))
    })
  const listLayoutKnown =
    listLaidOut || (linesKnown && settingsLoaded && !!ai.status && firstLogosKnown)
  useLayoutEffect(() => {
    if (loaded && listLayoutKnown && !listLaidOut) setListLaidOut(true)
  }, [loaded, listLayoutKnown, listLaidOut])
  // Ask AI opens only when the user asks for it (⌘J, its button): opening a conversation never
  // opens it on its own, which took the room the list and the reader share.
  const reloadAccounts = useCallback(async () => {
    if (!window.volplane.accounts) return
    setAccounts(await window.volplane.accounts({}))
  }, [])
  // Whether the first read of the accounts came back, either way (the navigation waits for it).
  const [accountsRead, setAccountsRead] = useState(false)
  useEffect(() => {
    void reloadAccounts()
      .catch(() => {})
      .finally(() => setAccountsRead(true))
    return window.volplane.onAccounts?.(setAccounts)
  }, [reloadAccounts])
  // All inboxes reads the list again when mail changed in any account: a commit to the mail cache
  // (a sync, the background download, an action), the unread count moving, an account connecting
  // or going away. Choosing another account changes nothing. A long download commits often, so
  // its changes are taken at most every two seconds.
  const allMail =
    accounts?.accounts
      .map(
        (item) =>
          `${item.account.id}:${item.sync}:${item.unread}:${item.connection}:${item.revision ?? ''}`
      )
      .join('|') ?? ''
  const allPace = useRef({ at: 0, timer: undefined as ReturnType<typeof setTimeout> | undefined })
  const refreshAll = () => {
    if (allInboxesRef.current) void reloadAllRef.current().catch(() => {})
    // Elsewhere only its count, for the navigation.
    else if (!popupId && (accountsRef.current?.accounts.length ?? 0) > 1)
      void Promise.resolve()
        .then(() => window.volplane.allInboxes({ limit: 1 }))
        .then((value) => {
          if (!allInboxesRef.current) setAllTotal(value.total)
        })
        .catch(() => {})
  }
  const refreshAllRef = useRef(refreshAll)
  refreshAllRef.current = refreshAll
  useEffect(() => {
    const pace = allPace.current
    if (!allMail || pace.timer) return
    pace.timer = setTimeout(() => {
      pace.timer = undefined
      pace.at = Date.now()
      refreshAllRef.current()
    }, Math.max(0, pace.at + 2000 - Date.now()))
  }, [allMail])
  useEffect(() => () => clearTimeout(allPace.current.timer), [])
  // `follow`: All inboxes brings the conversation's account on screen. The list, its cursor and
  // the last action with its Undo stay; actions still on their way finish in their own account.
  const prepareAccountChange = async (follow = false) => {
    if (popupId) throw new Error('Switch accounts in the main window.')
    if (accountTransition.current) throw new Error('An account change is already in progress.')
    accountTransition.current = true
    ++accountGeneration.current
    if (!follow) ++sessionGeneration.current
    ++openVersion.current
    ++searchVersion.current
    ++readIntentVersion.current
    const searching = searchRequest.current
    searchRequest.current = null
    if (searching) void window.volplane.cancelSearch(searching).catch(() => {})
    setPending(true)
    freezeReplies()
    try {
      const requests = [...replyRequests.current.values()]
      await creations(requests)
      const latest = new Map<string, ReplyHandoff>()
      for (const handoff of replyHandoffs.current.values()) latest.set(handoff.key, handoff)
      if (
        requests.some(
          (request) => replyRequests.current.has(request.key) && !latest.has(request.key)
        )
      )
        throw new Error(
          'A reply is still opening. Keep this account open and try again once it finishes.'
        )
      await Promise.all([...latest.values()].map(saveHandoff))
      if (Object.values(replyTextsRef.current).some(Boolean))
        throw new Error(
          'The reply could not be saved. Keep this account open and finish saving it.'
        )
      // Let the saved reply's composer finish opening in its original account,
      // then use its own durable Close path before changing main's selection.
      thawReplies()
      if (draftLane.current) await draftLane.current
      if (activeDraftId.current) {
        const close = composerClose.current
        if (!close || !(await close()))
          throw new Error(
            'The draft could not be saved. Keep editing it before switching accounts.'
          )
      }
      if (!follow) await actionChain.current.catch(() => {})
      await window.volplane.holdInput({ held: false })
      heldInput.current = false
      if (accountRef.current && !follow)
        accountViews.current.set(accountRef.current, {
          selected: selectedRef.current,
          query,
          searchOpen,
          searchActive,
          // Keep the need to restart across later switches, even after the
          // original account's search session and cursor have been discarded.
          searchStopped: searchActive && (searchStopped || !searchResult || !!searchResult.nextPageToken),
          searchResult: searchResult ? { ...searchResult, nextPageToken: null } : null,
          mailboxView,
          mailboxRows,
          activeSplit,
          filter,
          scroll: scrollRef.current?.scrollTop ?? 0,
          askOpen
        })
    } catch (cause) {
      accountTransition.current = false
      setPending(false)
      throw cause
    } finally {
      thawReplies()
    }
  }
  // `keepSettings`: the choice was made in Settings → Account, which stays open.
  const adoptAccount = (fresh: Snapshot, follow = false, keepSettings = false) => {
    const id = fresh.status.account?.id ?? null
    const view = id && !follow ? accountViews.current.get(id) : undefined
    if (!follow) {
      predictions.current = []
      undoView.current = null
      latestActionRef.current = null
      operationListRef.current = []
    }
    selectionAnchor.current = null
    pendingCitation.current = null
    searchOrigin.current = null
    // Whatever view was opening in the last account has ended with it.
    endOpening()
    accountRef.current = id
    // Each account's lists start from their first page; All inboxes keeps its own when it stays.
    const kept = (key: string) => follow && key === 'all'
    for (const map of [raw.current, ends.current, rests.current])
      for (const key of [...map.keys()]) if (!kept(key)) map.delete(key)
    // Whatever the previous accounts were paging has ended for this window: their answers are
    // ignored (the generation), and so are their marks.
    for (const key of [...loadingNext.current.keys()])
      if (!follow || key !== ALL_PAGING) loadingNext.current.delete(key)
    if (!follow || pendingMove.current?.key !== ALL_PAGING) pendingMove.current = null
    if (!follow) setAllInboxes(false)
    received('inbox', fresh.rows, fresh.rest)
    // Main has already selected this account. Effects flushed by the atomic renderer reset
    // must be able to consume its queued notification/draft navigation immediately.
    accountTransition.current = false
    flushSync(() => {
      explicitOpen.current = null
      setInReader(false)
      setThread(null)
      setThreadOwner(null)
      threadRef.current = null
      setChecked([])
      setRowMenu(null)
      setLabels([])
      setLabelQuery('')
      setNewLabel('')
      setLabelActive(0)
      setPickerUnlisted(false)
      setPickerMode('applyLabel')
      setWorkflow(null)
      if (!follow) {
        changeOperations(() => [])
        setLatestAction(null)
        setPendingAction(null)
        setFreshAction(null)
        setDismissedAction(null)
      }
      setRetryTarget(null)
      setLabelPicker(false)
      setPickerIds(null)
      setDraftList(null)
      setShowOutbox(false)
      setShowScheduled(false)
      setRemindTarget(null)
      if (!follow) setNav(false)
      if (!keepSettings) setSettingsOpen(false)
      setAiSettings(false)
      if (!follow) setAskOpen(view?.askOpen ?? false)
      setOlderLoading(new Set())
      setActiveSplit(view?.activeSplit ?? null)
      setMailboxView(view?.mailboxView ?? null)
      setMailboxRows(view?.mailboxRows ?? [])
      setQuery(view?.query ?? '')
      setSearchOpen(view?.searchOpen ?? false)
      setSearchActive(view?.searchActive ?? false)
      setSearchResult(view?.searchResult ?? null)
      setSearchSource('cache')
      setSearchStopped(view?.searchStopped ?? false)
      setSearchBusy(false)
      setOpening(false)
      if (!follow) {
        setFilter(view?.filter ?? 'all')
        setKeptRead(null)
        cursorMoved.current = null
      }
      setError(null)
      setNotice(null)
      setSnapshot(fresh)
      setSelected(follow ? selectedRef.current : (view?.selected ?? fresh.rows[0]?.id ?? null))
      setPending(false)
      setReady(true)
    })
    const generation = accountGeneration.current
    if (!follow)
      requestAnimationFrame(() => {
        if (generation !== accountGeneration.current) return
        if (scrollRef.current) scrollRef.current.scrollTop = view?.scroll ?? 0
      })
    // A restored Trash, Spam or Starred view is opened again: its listing starts over, and the view
    // is read once main has re-armed it.
    if (id && view?.mailboxView)
      void relist(id, view.mailboxView, fresh.status.connection === 'connected')
        .then(() => (generation === accountGeneration.current ? reload() : undefined))
        .catch(() => {})
    if (id)
      void window.volplane
        .operations({ accountId: id })
        .then((values) => {
          if (generation === accountGeneration.current && !accountTransition.current && id === accountRef.current) receiveOperations(values)
        })
        .catch(() => {})
    void reloadAccounts().catch(() => {})
    void window.volplane
      .aiStatus({})
      .then((value) => {
        if (generation === accountGeneration.current) chat.setStatus(value)
      })
      .catch(() => {})
  }
  const switchAccount = async (accountId: string, follow = false, keepSettings = false) => {
    if (accountRef.current === accountId) {
      if (!follow && allInboxesRef.current) inbox('keyboard')
      return
    }
    await prepareAccountChange(follow)
    try {
      adoptAccount(await window.volplane.selectAccount({ accountId }), follow, keepSettings)
    } catch (cause) {
      accountTransition.current = false
      setPending(false)
      throw cause
    }
    if (!follow && !keepSettings) focusView(true)
  }
  // All inboxes: the account on screen follows the conversation at the cursor. One change runs at
  // a time, and the account wanted last is where it ends.
  const following = useRef<{ target: string; run: Promise<void> } | null>(null)
  const follow = (accountId: string): Promise<void> => {
    const current = following.current
    if (current) {
      current.target = accountId
      return current.run
    }
    if (accountRef.current === accountId) return Promise.resolve()
    const state = { target: accountId, run: Promise.resolve() }
    following.current = state
    state.run = (async () => {
      try {
        while (allInboxesRef.current && accountRef.current !== state.target)
          await switchAccountRef.current(state.target, true)
      } finally {
        following.current = null
      }
    })()
    return state.run
  }
  const switchAccountRef = useRef(switchAccount)
  switchAccountRef.current = switchAccount
  const connectAccount = async (input: ConnectAccount, cancelled: () => boolean) => {
    await prepareAccountChange()
    try {
      // Escape may have arrived while a draft or mail action was finishing,
      // before main had a browser sign-in to cancel.
      if (cancelled()) throw new Error('Sign-in cancelled.')
      const fresh = await window.volplane.connectAccount(input)
      if (fresh.status.account)
        adoptAccount(await window.volplane.selectAccount({ accountId: fresh.status.account.id }))
      else adoptAccount(fresh)
    } catch (cause) {
      accountTransition.current = false
      setPending(false)
      await reloadAccounts().catch(() => {})
      throw cause
    }
  }
  // Settings → Account removed an account. One that is not on screen just goes from the lists; the
  // one on screen is replaced by the next account, or by the sign-in screen when it was the last.
  const removeAccount = async (accountId: string) => {
    if (accountRef.current !== accountId) {
      await window.volplane.removeAccount({ accountId })
      accountViews.current.delete(accountId)
      await reloadAccounts().catch(() => {})
      return
    }
    await prepareAccountChange()
    try {
      const fresh = await window.volplane.removeAccount({ accountId })
      accountViews.current.delete(accountId)
      adoptAccount(fresh, false, !!fresh.status.account)
      // The list of accounts decides between the mail and the first-run screen: read it now
      // rather than when main's own notice of the change arrives.
      await reloadAccounts().catch(() => {})
    } catch (cause) {
      accountTransition.current = false
      setPending(false)
      await reloadAccounts().catch(() => {})
      throw cause
    }
  }
  const routeAccount = (value: { accountId: string; id: string; messageId?: string }, draft: boolean) => {
    setAccountNavigation({ ...value, draft })
    void switchAccount(value.accountId).catch((cause) => {
      setAccountNavigation(null)
      setError(errorMessage(cause))
    })
  }
  useEffect(() => {
    if (popupId) return
    const stopThread = window.volplane.onOpenAccountThread?.((value) => routeAccount(value, false))
    const stopDraft = window.volplane.onOpenAccountDraft?.((value) => routeAccount(value, true))
    const stopChat = window.volplane.onOpenAiChat?.((value) => {
      const open = () => {
        setAskRequest({ key: Date.now(), accountId: value.accountId, chat: value.id })
        showAsk()
      }
      // Another account's chat opens once that account is on screen, after it restored its own
      // panel state.
      if (value.accountId !== status.account?.id)
        void switchAccount(value.accountId).then(open, (cause) => setError(errorMessage(cause)))
      else open()
    })
    return () => {
      stopThread?.()
      stopDraft?.()
      stopChat?.()
    }
  })
  useEffect(() => {
    if (
      !accountNavigation ||
      accountNavigation.accountId !== status.account?.id ||
      accountTransition.current
    )
      return
    setAccountNavigation(null)
    if (accountNavigation.draft) void openDraft(accountNavigation.id)
    else void open(accountNavigation.id, accountNavigation.messageId)
  }, [accountNavigation, status.account?.id])
  const threadAi = async (task: 'summary' | 'replies') => {
    if (!status.account || !thread) return
    const accountId = status.account.id, generation = accountGeneration.current
    // Suggest replies says it is working from the click on, before the request streams.
    if (task === 'replies') setStartingReplies(thread.id)
    try {
      const source = await window.volplane.aiSource({
        accountId,
        threadId: thread.id
      })
      if (!accountIsCurrent(accountId, generation)) return
      await generate(ai, { source, task, prompt: '' })
    } catch (error) {
      if (accountIsCurrent(accountId, generation)) setError(errorMessage(error))
    } finally {
      if (task === 'replies') setStartingReplies(null)
    }
  }
  const citeMessage = (id: string) => {
    if (!messages.some((message) => message.id === id)) return
    setExpandedMessages((previous) => (previous.includes(id) ? previous : [...previous, id]))
    focusMessage(id, heldSince(true))
  }
  const printThread = (pdf: boolean) => {
    if (!status.account || !thread) return
    const accountId = status.account.id, generation = accountGeneration.current
    const expanded = thread.messages
      .filter((message) => expandedMessages.includes(message.id))
      .map((message) => message.id)
    const messageIds = expanded.length ? expanded : focusedMessage ? [focusedMessage.id] : []
    if (!messageIds.length) return
    void window.volplane
      .printMessages({ accountId: status.account.id, threadId: thread.id, messageIds, pdf })
      .then(({ saved }) => {
        if (saved && pdf && accountIsCurrent(accountId, generation)) setNotice('PDF saved')
      })
      .catch((error) => { if (accountIsCurrent(accountId, generation)) setError(errorMessage(error)) })
  }
  // A suggested reply joins whatever is typed for the conversation and opens the reply with it.
  const insertReply = (body: string) => {
    if (!status.account || !thread) return
    if (activeDraft && activeDraft.threadId === thread.id) {
      setInsert({ id: Date.now(), text: body })
      return
    }
    const key = replyKey(status.account.id, thread.id)
    const typed = replyTextsRef.current[key]?.trimEnd()
    setReplyText(key, typed ? `${typed}\n${body}` : body)
    openReply('reply', false)
  }
  // The mail list Volplane AI is told the user sees.
  const askView: AskView = mailboxView ? askViews[mailboxView] : 'inbox'
  // The Ask AI panel stays open beside the source it opens.
  const openSource = (info: SourceInfo, messageId: string) => {
    if (thread?.id === info.threadId) return citeMessage(messageId)
    void open(info.threadId, messageId)
  }
  useEffect(() =>
    window.volplane.onOpenThread((id) => {
      setPalette(false)
      setHelp(false)
      setResources(false)
      setLabelPicker(false)
      setShowOutbox(false)
      setShowScheduled(false)
      setRemindTarget(null)
      setDraftList(null)
      setNav(false)
      setSettingsOpen(false)
      setAiSettings(false)
      void open(id)
    })
  )
  const primaryAction: CommandId =
    mailboxView === 'TRASH'
      ? 'restore'
      : mailboxView === 'SPAM'
        ? 'notSpam'
        : mailboxView === 'DONE'
          ? 'moveToInbox'
          : 'archive'
  // Where the selected (or open) conversation sits in the list, for J and K at either end.
  const position = rows.findIndex((row) => row.id === (reading ? thread!.id : selected))
  // The accounts in the account menu's order, for ⌘1 to ⌘9.
  const accountTitles = (accounts?.accounts ?? []).map((item) => accountTitle(item.account))
  // What a list row does (MailRow.tsx): one ref for every row, read when it happens, so rows render
  // again only when what they show changed.
  const rowHandlers = useRef<RowHandlers>(null!)
  rowHandlers.current = {
    focus: (id) => {
      setSelected(id)
      rowHadFocus.current = true
    },
    blur: () => {
      if (document.activeElement !== document.body) rowHadFocus.current = false
    },
    menu: (id, at, pointer) => {
      if (!pointer || shownRowMenu?.id !== id) openRowMenu(id, at)
    },
    click: (id, event) => {
      if (event.shiftKey) {
        selectRange(id)
        setSelected(id)
        focusRow(id)
      } else if (checksRow(event)) toggleSelection(id)
      else void open(id)
    },
    action: (action, id) => void runAction(action, undefined, [id]),
    remind: (id, button) => {
      dialogOrigin.current = button.closest('.row')?.querySelector<HTMLElement>('[data-thread]') ?? null
      // A reminder belongs to the conversation's own account.
      const owner = rowAccount(id)
      if (owner && owner !== status.account?.id) {
        setSelected(id)
        void follow(owner).then(
          () => {
            if (accountRef.current === owner) setRemindTarget(id)
          },
          (cause) => setError(errorMessage(cause))
        )
      } else setRemindTarget(id)
    }
  }
  // One registry supplies shortcut matching, palette, menus, button labels and enabled state.
  // Every command the window runs also tells the welcome, which moves on when the user did what
  // its step teaches.
  const tourWatched = (handlers: Record<CommandId, Command['execute']>) =>
    Object.fromEntries(
      Object.entries(handlers).map(([id, execute]) => [
        id,
        (origin?: 'keyboard' | 'pointer') => {
          execute(origin)
          tour.did(id as CommandId)
        }
      ])
    ) as Record<CommandId, Command['execute']>
  const commands = createCommands(
    {
      connected,
      busy,
      hasRows: rows.length > 0,
      hasNext: position < rows.length - 1,
      hasPrevious: position !== 0,
      reading: reading && !activeDraft,
      split: sideBySide,
      shown: sideBySide && !!thread && !activeDraft,
      accountTitles: popupId || activeDraft ? [] : accountTitles,
      hasMessage: !!focusedMessage,
      customSplits: splits.some((split) => split.kind === 'custom'),
      hasResources: !!focusedMessage,
      searching: searchActive,
      cachedSearch: searchActive && searchSource === 'cache',
      hasAccount: !!status.account && !activeDraft,
      signedIn: !!status.account,
      filtered: filter !== 'all',
      canModify: status.canModify && !activeDraft,
      // In All inboxes an action waits for the conversation's account to come on screen.
      hasTarget: targets.length > 0 && !activeDraft && targetsHere,
      anyUnread,
      singleTarget: targets.length === 1 && !activeDraft,
      canUpdate: !!updates?.enabled,
      updateReady: updates?.update.state === 'ready' && !updates.update.waiting,
      hasTabs: !!status.account && !activeDraft && splitStrip,
      canCancelAction: latestAction?.state === 'queued' && !pending,
      canUndoDraft: !!discarding.pending && !activeDraft,
      canUndoLocal: !!localUndo && !activeDraft,
      // An action or an Undo on its way: Z queues behind it rather than waiting for it to end.
      actionPending: !!pendingAction,
      // A step back in the journal, or an action still on its way (its Undo queues behind it).
      canUndo: (!!pendingAction && pendingAction !== 'Undone') || undoSteps.length > 0,
      hasOperation: !!latestAction && latestAction.state !== 'queued',
      hasSelection: checked.length > 0,
      mailbox: !!mailboxView,
      doneView: mailboxView === 'DONE',
      canCreateLabel: labelPicker && !!newLabel.trim() && pickerCanModify,
      actionCanModify: actionAccount.canModify && !activeDraft,
      actionConnected: actionAccount.connected,
      hasWaiting: (waiting?.total ?? 0) > 0 || filter === 'WAITING',
      hasFailed:
        !!latestAction &&
        latestAction.state !== 'queued' &&
        (latestAction.undoOf
          ? !!undoProgress(latestAction, operationList)?.again
          : latestAction.items.some((item) => item.state === 'failed' || item.state === 'queued')),
      failedLabel:
        !!latestAction &&
        latestAction.state !== 'queued' &&
        !latestAction.undoOf &&
        latestAction.items.some((item) => item.state === 'failed' || item.state === 'queued') &&
        ['applyLabel', 'removeLabel', 'move'].includes(latestAction.action)
    },
    tourWatched({
      // From its first step again, whatever was decided before.
      welcome: () => {
        tour.replay()
        if (settings.welcome !== 'pending') updateSettings({ ...settings, welcome: 'pending' })
      },
      cleanStart: opened(() => setCleanOpen(true)),
      aiSettings: opened(() => setAiSettings(true)),
      // Opens the panel, brings focus back to it, or closes it when focus is already inside.
      askAi: () => {
        if (askOpen && document.activeElement?.closest('.ask-panel')) setAskOpen(false)
        else {
          showAsk()
          setAskFocus((value) => value + 1)
        }
      },
      summarize: () => void threadAi('summary'),
      suggestReplies: () => void threadAi('replies'),
      print: () => printThread(false),
      savePdf: () => printThread(true),
      correctImportant: () => void correctSplit('important'),
      correctOther: () => void correctSplit('other'),
      correctNoise: () => void correctSplit('noise'),
      correctNotNoise: () => void correctSplit('notNoise'),
      correctDefault: () => void correctSplit('default'),
      moveToSplit: showSplits,
      help: opened(() => setHelp(true)),
      nextMessage: () => moveMessage(1),
      previousMessage: () => moveMessage(-1),
      expandMessage: () => focusedMessage && toggleMessage(focusedMessage.id),
      expandAll: () => {
        const collapse = messages.every((message) => expandedMessages.includes(message.id))
        if (collapse) beforeCollapse()
        setExpandedMessages(collapse ? [] : messages.map((message) => message.id))
      },
      quickOpen: opened(() => setResources(true)),
      scrollDown: () => scrollReader('line', 1),
      scrollUp: () => scrollReader('line', -1),
      pageDown: () => scrollReader('page', 1),
      pageUp: () => scrollReader('page', -1),
      scrollTop: () => scrollReader('end', -1),
      scrollBottom: () => scrollReader('end', 1),
      filterAll: (origin) => changeFilter('all', origin),
      filterUnread: (origin) => changeFilter(filter === 'UNREAD' ? 'all' : 'UNREAD', origin),
      // Over the Inbox or All inboxes (from any other view, the Inbox), and again back to it.
      waitingView: (origin) => {
        if (filter === 'WAITING') return changeFilter('all', origin)
        if (!inboxActive && !listAll) inbox(origin)
        changeFilter('WAITING', origin)
      },
      // The focused message's sender, its header expanded first.
      senderInfo: () => {
        const message = focusedMessage
        if (!message) return
        if (!expandedMessages.includes(message.id)) setExpandedMessages((previous) => [...previous, message.id])
        setActiveMessage(message.id)
        setSenderFor(message.id)
      },
      compose: opened(() => void compose()),
      drafts: opened(() => void showDrafts()),
      outbox: opened(() => setShowOutbox((value) => !value)),
      scheduled: opened(() => setShowScheduled(true)),
      remind: opened(() => setRemindTarget(reading ? thread!.id : (targets[0] ?? null))),
      reply: () => startReply('reply'),
      replyAll: () => startReply('replyAll'),
      forward: () => startReply('forward'),
      palette: opened(() => setPalette(true)),
      settings: opened(() => {
        setSettingsInitialSection('Account')
        setSettingsOpen(true)
      }),
      // Settings → Account shows what the check finds.
      checkUpdates: opened(() => {
        setSettingsInitialSection('Account')
        setSettingsOpen(true)
        void updateOwner.check().catch(() => {})
      }),
      restartUpdate: () => void updateOwner.install().catch(() => {}),
      navigation: (origin) => toggleNav(origin),
      allInboxes: (origin) => void showAllInboxes(origin),
      account1: () => switchToAccount(1),
      account2: () => switchToAccount(2),
      account3: () => switchToAccount(3),
      account4: () => switchToAccount(4),
      account5: () => switchToAccount(5),
      account6: () => switchToAccount(6),
      account7: () => switchToAccount(7),
      account8: () => switchToAccount(8),
      account9: () => switchToAccount(9),
      refresh: () => {
        setRefreshing(true)
        void perform(async () => {
          await window.volplane.refresh({})
          // A listed view shown is listed again from its newest page; perform then reads it.
          const view = mailboxViewRef.current
          if (view && status.account) await relist(status.account.id, view, true)
        }).finally(() => setRefreshing(false))
      },
      next: () => move(1),
      previous: () => move(-1),
      nextSplit: () => stepSplit(1),
      previousSplit: () => stepSplit(-1),
      open: () => (sideBySide ? enterReader() : void open(selected)),
      back: (origin) => (sideBySide ? toList() : back(origin)),
      inbox: (origin) => inbox(origin),
      sentView: (origin) => showSent(origin),
      trashView: (origin) => void showMailbox('TRASH', origin),
      spamView: (origin) => void showMailbox('SPAM', origin),
      starredView: (origin) => void showMailbox('STARRED', origin),
      remindersView: (origin) => void showMailbox('REMINDERS', origin),
      doneView: (origin) => void showMailbox('DONE', origin),
      search: openSearch,
      select: () => toggleSelection(selected),
      selectAll,
      selectNext: () => extendSelection(1),
      selectPrevious: () => extendSelection(-1),
      clearSelection: () => {
        selectionAnchor.current = null
        setChecked([])
      },
      createLabel: () => void createLabel(),
      cancelAction: () => void cancelQueued(),
      retry: () => retryFailed(),
      retryLabel: () => retryFailed(true),
      archive: () => void runAction('archive'),
      moveToInbox: () => void runAction('inbox'),
      toggleRead: () => void runAction(anyUnread ? 'read' : 'unread'),
      toggleStar: () => void runAction(starred ? 'unstar' : 'star'),
      read: () => void runAction('read'),
      unread: () => void runAction('unread'),
      star: () => void runAction('star'),
      unstar: () => void runAction('unstar'),
      trash: () => void runAction('trash'),
      restore: () => void runAction('restore'),
      spam: () => void runAction('spam'),
      notSpam: () => void runAction('notSpam'),
      labels: () => void showLabels(),
      applyLabel: () => void showLabels('applyLabel'),
      removeLabel: () => void showLabels('removeLabel'),
      move: () => void showLabels('move'),
      // Z undoes the newest action not undone yet, once it is confirmed; the next Z the one before
      // it, and so on back. An Undo is never undone.
      undo: () => {
        // A draft discarded just now comes back before any mail action is undone.
        if (discarding.pending) return discarding.undo()
        if (localUndo) return void undoLocal()
        readIntentVersion.current++
        // In All inboxes the action is undone in its own account; its conversation comes back at
        // the cursor, which brings that account on screen.
        const owner = (stepsOf(operationListRef.current)[0] ?? latestActionRef.current)?.accountId
        const elsewhere = allInboxes && !!owner && owner !== accountRef.current
        // Show the pre-action view at once (only the newest action has one); Gmail is reverted
        // in order behind the actions still on their way.
        const view = undoView.current
        undoView.current = null
        if (view) {
          setSnapshot((previous) => ({ ...previous, rows: view.rows }))
          setMailboxRows(view.mailbox)
          setAllRows(view.all)
          setSearchResult(view.search)
          setWorkflow(view.workflow)
          if (view.thread && !thread && !elsewhere) {
            setThread(view.thread)
            if (status.account) setThreadOwner({ id: view.thread.id, accountId: status.account.id })
          }
          setSelected(view.selected)
          requestAnimationFrame(() =>
            view.reading ? readerRef.current?.focus() : focusRow(view.selected)
          )
        }
        setPendingAction('Undone')
        const held = heldSince()
        void queueAction(async () => {
          // The queue runs in order: every action and Undo before this one has been recorded, so
          // the newest step left is the one this Z is for. Main undoes every batch of a bulk
          // action from any one of them, newest first.
          const target = stepsOf(operationListRef.current)[0]
          if (target) await executeOperation(target, 'undo', held)
          else {
            if (queuedActions.current <= 1) setPendingAction(null)
            if (view) await revert()
          }
        })
      },
      reconcile: () => latestAction && void queueAction(() => executeOperation(latestAction, 'reconcile'))
    })
  )
  const command = (id: CommandId) => commands.find((c) => c.id === id)!
  // The rows' hover action labels and keys (MailRow.tsx), the same object while they stay the same.
  const rowTipValues = Object.fromEntries(
    (['archive', 'restore', 'notSpam', 'moveToInbox', 'read', 'unread', 'star', 'unstar', 'remind', 'toggleRead', 'toggleStar'] as const).map((id) => [
      id,
      { label: command(id).label, binding: command(id).binding }
    ])
  )
  rowTipValues.primary = { label: command(primaryAction).label, binding: command(primaryAction).binding }
  const rowTipsKey = JSON.stringify(rowTipValues)
  const rowTips = useMemo(() => rowTipValues as unknown as RowTips, [rowTipsKey])
  useEffect(() =>
    window.volplane.onReaderShortcut((id, repeat) => {
      const focused = document.activeElement
      if (
        !thread ||
        overlay ||
        activeDraft ||
        !(focused instanceof HTMLIFrameElement) ||
        !isReaderFrameName(focused.name) ||
        !focused.classList.contains('mail-body') ||
        focused.getAttribute('sandbox') !== READER_SANDBOX ||
        !focused.closest('.reader')
      )
        return
      const found = command(id)
      if (!found.enabled) return
      // Up from a message body, as from anywhere in the conversation (the keydown below).
      if (id === 'scrollUp' && readerAtTop()) {
        if (!repeat) enterReaderBar()
      } else found.execute()
    })
  )
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      const target = event.target instanceof Element ? event.target : null
      const inNav = !!target?.closest('.sidebar')
      const layered = () =>
        !!document.querySelector('[role="menu"], [role="dialog"], [role="alertdialog"]')
      const plainKey =
        !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.isComposing
      // The navigation over the mail (a narrow window) closes on Escape or ⇧⌘M wherever focus is,
      // and focus in it goes back to where it came from.
      if (
        navOverlay &&
        !event.isComposing &&
        !layered() &&
        (event.key === 'Escape' || command('navigation').matches(event))
      ) {
        event.preventDefault()
        setNav(false)
        if (inNav) leaveNav()
        return
      }
      // In the navigation, and while it is over the mail, the keys it lists work as clicking
      // their entry does: a view's sequence (G T), Keyboard shortcuts, the palette, Settings and
      // the accounts; ⇧⌘M collapses it. Its list keeps its own keys (Up, Down, Enter); Escape and
      // Right return to where focus came from, and Escape, Left and Right close it when it is over
      // the mail. No other key reaches the mail from there.
      if (inNav || navOverlay) {
        if (event.isComposing || event.keyCode === 229 || layered()) return
        const typing = isTyping(event.target)
        if (inNav && !typing && plainKey && !event.repeat) {
          if (event.key === 'Escape' || event.key === 'ArrowRight') {
            event.preventDefault()
            if (navOverlay) setNav(false)
            leaveNav()
            return
          }
          if (event.key === 'ArrowLeft') {
            event.preventDefault()
            if (navOverlay) {
              setNav(false)
              leaveNav()
            }
            return
          }
        }
        const listed = commands.filter((candidate) => DRAWER_COMMANDS.includes(candidate.id))
        const sequence =
          !typing && sequenceAt.current && Date.now() - sequenceAt.current < SEQUENCE_TIMEOUT
            ? sequenceCommand(listed, event)
            : undefined
        sequenceAt.current = 0
        if (!typing && !sequence && !event.repeat && startsSequence(event)) {
          sequenceAt.current = Date.now()
          event.preventDefault()
          return
        }
        const found = sequence ?? commandForKey(listed, event)
        if (found) {
          event.preventDefault()
          if (found.id === 'navigation') found.execute('keyboard')
          else navGo(() => found.execute('keyboard'))
        }
        return
      }
      const inDialog = !!target?.closest('[role="dialog"], [role="alertdialog"]')
      if (
        !popupId &&
        !shownRowMenu &&
        !event.isComposing &&
        event.keyCode !== 229 &&
        !event.repeat &&
        !overlay &&
        !inDialog
      ) {
        const globalCommand = commandForKey(
          commands.filter((candidate) => ['settings', 'palette', 'askAi'].includes(candidate.id)),
          event
        )
        if (globalCommand) {
          event.preventDefault()
          globalCommand.execute()
          return
        }
      }
      if (
        event.key === 'Escape' &&
        !event.isComposing &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !overlay &&
        !inDialog
      ) {
        const disclosure = target?.closest('details[open]')
        if (disclosure instanceof HTMLDetailsElement) {
          event.preventDefault()
          event.stopPropagation()
          disclosure.open = false
          disclosure.querySelector('summary')?.focus()
          return
        }
      }
      // The view is the lowest layer: an Escape that a menu, dialog, the drawer, Ask AI or the
      // composer takes never reaches search or selection.
      if (event.key === 'Escape' && !escapeFor(event, 'view')) return
      if (
        event.isComposing ||
        event.keyCode === 229 ||
        overlay ||
        activeDraft ||
        isTyping(event.target) ||
        inDialog ||
        shownRowMenu ||
        target?.closest('[role="menu"], .ask-panel')
      )
        return
      const onControl = target instanceof HTMLElement && !!target.closest('button,a,summary')
      const onRow = !!target?.closest('[data-thread]')
      const onEmpty = !!target && target === emptyHeading.current
      // Native scrolling can unmount the focused row. Move the list cursor
      // to the first or last loaded conversation, just as J and K move it.
      if (onRow && plainKey && !reading && (event.key === 'Home' || event.key === 'End')) {
        event.preventDefault()
        if (!event.repeat) {
          // A J waiting for the next page no longer owns the cursor.
          pendingMove.current = null
          move(event.key === 'Home' ? -position : rows.length - 1 - position)
        }
        return
      }
      // Left from the list enters the navigation at the view on screen.
      if (
        event.key === 'ArrowLeft' &&
        plainKey &&
        !event.repeat &&
        !reading &&
        listShown &&
        (onRow || onEmpty || !target || target === document.body)
      ) {
        event.preventDefault()
        enterNav(target)
        return
      }
      if (event.key === 'Enter' && onControl && !onRow) return
      // Space presses a focused control too, except a message header, where it pages the
      // conversation like everywhere else in the reader (Enter and O expand the message).
      if (event.key === ' ' && onControl && !target?.closest('.message-header')) return
      if (event.key === 'Tab' && target !== document.body && !onRow && !onEmpty) return
      if (sequenceAt.current && Date.now() - sequenceAt.current < SEQUENCE_TIMEOUT) {
        sequenceAt.current = 0
        const found = sequenceCommand(commands, event)
        if (found) {
          event.preventDefault()
          found.execute('keyboard')
          return
        }
      }
      if (!event.repeat && startsSequence(event)) {
        sequenceAt.current = Date.now()
        event.preventDefault()
        return
      }
      const plainUp =
        event.key === 'ArrowUp' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey
      // Up from the list's first row (or an empty view) goes on into the top bar, at the view's
      // tab. A held key stops at the first row.
      if (plainUp && !reading && listTop(target)) {
        event.preventDefault()
        if (!event.repeat) enterTopBar()
        return
      }
      const found = commandForKey(commands, event)
      // Up with the conversation at its top goes on into its controls; a held key only scrolls
      // to the top.
      if (found?.id === 'scrollUp' && plainUp && readerAtTop()) {
        event.preventDefault()
        if (!event.repeat && !target?.closest(sideBySide ? READER_ACTIONS : READER_BAR))
          enterReaderBar()
        return
      }
      if (found) {
        event.preventDefault()
        found.execute('keyboard')
      } else if (event.key === 'Escape' && searchOpen && !reading && !event.repeat) {
        event.preventDefault()
        closeSearch()
      } else if (event.key === 'Escape' && filter === 'WAITING' && !reading && !event.repeat) {
        // Out of Waiting on you, back to the Inbox it was opened over.
        event.preventDefault()
        changeFilter('all', 'keyboard')
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })
  const currentCommands: UiCommand[] = activeDraft
    ? composerProjection.map((projection) => ({
        ...projection,
        matches: () => false,
        execute: () =>
          composerCommandsRef.current
            .find((command) => command.id === projection.id && command.enabled)
            ?.execute()
      }))
    : // The palette, shortcut help and Mail menu list an account's command only for an account
      // there is, and All inboxes only with more than one.
      commands.filter((entry) => {
        const account = /^account([1-9])$/.exec(entry.id)
        if (account) return accountTitles.length > 1 && Number(account[1]) <= accountTitles.length
        return entry.id !== 'allInboxes' || accountTitles.length > 1
      })
  const menuProjection = currentCommands
    .filter((command) => !SCROLL_COMMAND_IDS.includes(command.id as CommandId))
    .map(({ id, label, binding, enabled }) => ({
      id,
      label,
      binding,
      enabled: enabled && !overlay
    }))
  const projectionKey = JSON.stringify(menuProjection)
  useEffect(() => {
    void window.volplane.publishCommands({ commands: menuProjection }).catch(() => {})
  }, [projectionKey])
  useEffect(() =>
    window.volplane.onMenuCommand((id) => {
      // Edit → Select All selects a field's text while typing, and the list's conversations only
      // from the mail behind any panel, dialog or menu.
      if (id === 'selectAll') {
        const focused = document.activeElement
        if (isTyping(focused)) {
          document.execCommand('selectAll')
          return
        }
        if (focused?.closest('.ask-panel, [role="dialog"], [role="menu"]')) return
      }
      if (overlay || layerOpen()) return
      const found = currentCommands.find((command) => command.id === id && command.enabled)
      found?.execute('keyboard')
    })
  )
  const reviewCount = operationList.filter(needsReview).length
  const toastVisible =
    !!latestAction &&
    latestAction.id !== dismissedAction &&
    (latestAction.id === freshAction || needsReview(latestAction) || reviewCount > 0)
  // A toast that goes away takes the pointer's hold with it (no leave event comes).
  const toastShown = toastVisible && !!latestAction && !pendingAction
  useEffect(() => {
    if (!toastShown) setToastHeld(false)
  }, [toastShown])
  useEffect(() => {
    if (
      !latestAction ||
      latestAction.id !== freshAction ||
      needsReview(latestAction) ||
      pendingAction ||
      toastHeld
    )
      return
    const id = latestAction.id
    const timer = setTimeout(() => setDismissedAction(id), TOAST_MS)
    return () => clearTimeout(timer)
  }, [latestAction, freshAction, pendingAction, toastHeld])
  useEffect(() => {
    if (pendingAction !== 'Undone') return
    const timer = setTimeout(
      () => setPendingAction((current) => (current === 'Undone' ? null : current)),
      4000
    )
    return () => clearTimeout(timer)
  }, [pendingAction])
  // Syncing is shown by the activity button; the line names only what needs attention.
  const syncLabel =
    status.sync === 'offline'
        ? 'Offline'
        : status.sync === 'error'
          ? 'Could not sync'
          : status.connection === 'expired'
            ? 'Session expired'
            : status.connection === 'connecting'
              ? 'Connecting…'
              : connected || !status.account
                ? ''
                : 'Not connected'
  const composerClosed = useRef(false)
  const closeDraft = () => {
    freshDraft.current = null
    reopenedReply.current = null
    setActiveDraft(null)
    composerClosed.current = true
  }
  // Focus returns in the commit that removes the composer. A frame later is not deterministic:
  // the frame can run first, find focus still in the composer and leave it to fall to the page.
  // It returns where it was, except into a reply field, whose focus starts another reply; with
  // that gone, to the reader or the selected row. Focus the user moved meanwhile stays.
  useLayoutEffect(() => {
    if (activeDraft || !composerClosed.current) return
    composerClosed.current = false
    const origin = composerOrigin.current
    composerOrigin.current = null
    if (dialogOrigin.current === replyField.current?.field) dialogOrigin.current = null
    if (document.querySelector('[role="dialog"]')) return
    const active = document.activeElement
    if (active && active !== document.body && active.isConnected) return
    if (origin?.isConnected && !origin.classList.contains('quick-reply-input')) origin.focus()
    else restoreFallback()
  }, [activeDraft])
  if (popupId)
    return (
      <div className="popup-shell">
        {activeDraft && (
          <Suspense fallback={null}><Composer
            key={activeDraft.id}
            initial={activeDraft}
            status={status}
            popup
            onCommands={receiveComposerCommands}
            onClose={closeDraft}
            ai={ai}
            insert={insert}
            sendHint={settings.sendHint === 'pending'}
            onSendHint={() => updateSettings({ ...settings, sendHint: 'shown' })}
          /></Suspense>
        )}
      </div>
    )
  const viewTitle = searchActive
    ? query === SENT_SEARCH
      ? 'Sent'
      : 'Search'
    : mailboxView
      ? mailboxLabels[mailboxView]
      : activeSplit
        ? splits.find((split) => split.id === activeSplit)?.name || 'Split'
        : listAll
          ? 'All inboxes'
          : 'Inbox'
  const inboxActive = !activeSplit && !mailboxView && !searchActive
  // The empty Inbox (or All inboxes) once it has synced: the list's one drawing (Envelope.tsx).
  const inboxZero =
    inboxActive &&
    filter === 'all' &&
    (listAll ||
      (connected && status.sync !== 'syncing' && status.sync !== 'error' && status.sync !== 'offline' && !!status.lastSync))
  // The line over the Inbox (or All inboxes) naming who waits on a reply: the newest two people and
  // how many more.
  const receivedId = localUndo && 'undo' in localUndo ? localUndo.id : null
  const waitingShown = listLayoutKnown && inboxActive && filter === 'all' && (waiting?.total ?? 0) > 0
  const waitingPeople = [...new Set((waiting?.rows ?? []).map((row) => displaySender(row.from)))]
  const waitingNames = `${waitingPeople.slice(0, 2).join(', ')}${waitingPeople.length > 2 ? ` +${waitingPeople.length - 2}` : ''}`
  const starredActive = mailboxView === 'STARRED' && !searchActive
  const remindersActive = mailboxView === 'REMINDERS' && !searchActive
  const doneActive = mailboxView === 'DONE' && !searchActive
  const sentActive = searchActive && query === SENT_SEARCH
  const shownHere = (draft: DraftView) =>
    !!thread &&
    draft.mode !== 'new' &&
    draft.threadId === thread.id &&
    draft.accountId === status.account?.id
  if (activeDraft && composerPlace.current?.draft !== activeDraft)
    composerPlace.current = { draft: activeDraft, docked: shownHere(activeDraft) }
  const dockedDraft = !!activeDraft && !!composerPlace.current?.docked
  const inlineDraft = dockedDraft && shownHere(activeDraft!)
  // Suggested replies ride just above what is docked at the reader's bottom (the reply bar or a
  // reply), which grows as a reply does (`--dock-height`, styles.css), so they show where they
  // were asked for wherever the conversation is scrolled.
  useEffect(() => {
    const reader = readerScroll.current?.querySelector<HTMLElement>('.reader')
    const dock = reader?.querySelector<HTMLElement>(':scope > .quick-reply, :scope > .composer')
    if (!reader || !dock) return
    const measure = () => reader.style.setProperty('--dock-height', `${dock.offsetHeight}px`)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(dock)
    return () => observer.disconnect()
  }, [thread?.id, inlineDraft])
  const composer = activeDraft && (
    <Suspense fallback={null}><Composer
      key={activeDraft.id}
      initial={activeDraft}
      status={status}
      popup={false}
      onCommands={receiveComposerCommands}
      onClose={closeDraft}
      ai={ai}
      insert={insert}
      takeText={() => takeReplyText(activeDraft.id)}
      fresh={freshDraft.current === activeDraft}
      made={reopenedReply.current?.draft === activeDraft ? reopenedReply.current.made : undefined}
      docked={dockedDraft}
      onDiscard={discarding.start}
      onError={setError}
      closeRef={composerClose}
      sendHint={settings.sendHint === 'pending'}
      onSendHint={() => updateSettings({ ...settings, sendHint: 'shown' })}
    /></Suspense>
  )
  const commandButton = (id: CommandId, children?: ReactNode) => (
    <button
      key={id}
      type="button"
      className="text-button"
      disabled={!command(id).enabled}
      onClick={() => command(id).execute()}
    >
      {children}
      {command(id).label}
      <Kbd binding={command(id).binding} />
    </button>
  )
  const accountPicker = (compact = false) =>
    accounts ? (
    <AccountQuickSettings
      accounts={accounts}
      activeAccountId={status.account?.id ?? null}
      allInboxes={allInboxes}
      onSwitch={async (id) => {
        await switchAccount(id)
        // The account menu teaches its keys: the first few switches made with it say which key
        // does the same.
        const index = accounts.accounts.findIndex((item) => item.account.id === id)
        if (settings.accountKeyHint < 3 && index >= 0 && index < 9) {
          const binding = command(`account${index + 1}` as CommandId).binding
          if (binding) {
            setNotice(`${bindingLabel(binding)} switches to ${accountTitle(accounts.accounts[index]!.account)}`)
            updateSettings({ ...settings, accountKeyHint: settings.accountKeyHint + 1 })
          }
        }
      }}
      {...(command('cleanStart').enabled ? { onCleanStart: () => command('cleanStart').execute('pointer') } : {})}
      compact={compact}
      bindings={{
        account: (n) => command(`account${n}` as CommandId).binding
      }}
    />
  ) : (
    // Its room while the accounts are read, so the navigation under it doesn't move when they come:
    // the trigger's own structure, unseen, so it measures the same on every system font.
    <span className="account-menu-anchor" aria-hidden="true">
      <div className="menu-anchor">
        <button type="button" tabIndex={-1} disabled className={`account-picker${compact ? ' compact' : ''} account-picker-slot`}>
          <span className="account-mark medium" />
          {!compact && (
            <span className="account-identity">
              <strong>&nbsp;</strong>
              <span>&nbsp;</span>
            </span>
          )}
        </button>
      </div>
    </span>
  )
  // Refresh is only Refresh: its icon turns while a refresh the user asked for runs. What runs on
  // its own (the background download, AI working in the background) shows as a slim bar beside
  // it, the download's filling as it goes, and hovering the bar says what. Refresh stays hoverable
  // while a sync makes it unavailable, so it is never disabled, only marked so.
  // Whether the background download has moved lately (its count changed in the last 15 seconds).
  const [downloadMoving, setDownloadMoving] = useState(false)
  const downloadCount = status.backfill?.done ?? null
  useEffect(() => {
    if (downloadCount === null) {
      setDownloadMoving(false)
      return
    }
    setDownloadMoving(true)
    const timer = setTimeout(() => setDownloadMoving(false), 15_000)
    return () => clearTimeout(timer)
  }, [downloadCount])
  const background = [
    ai.status?.organization?.state === 'running' &&
      ai.status.organization.accountId === status.account?.id &&
      'Organizing your inbox',
    ai.status?.topics?.state === 'running' &&
      ai.status.topics.accountId === status.account?.id &&
      'Sorting new mail into splits',
    ai.status?.drafting && 'Drafting replies',
    ai.status?.delivery?.running && 'Checking deliveries',
    // Only while it moves: a download that reached its estimate, or that has gone quiet (waiting on
    // Gmail, paused for quota), keeps the bar out of sight.
    status.backfill &&
      downloadMoving &&
      status.backfill.done < status.backfill.total &&
      `Downloading mail: ${status.backfill.done.toLocaleString()} of ~${status.backfill.total.toLocaleString()}`,
    // The one-time compaction of a cache an earlier version stored (1.1), with its own count.
    status.compaction &&
      `Reducing the space your mail takes: ${status.compaction.done.toLocaleString()} of ${status.compaction.total.toLocaleString()}`
  ].filter((value): value is string => !!value)
  const syncing = status.sync === 'syncing'
  // The bar fills by the count it names first: the download's, else the compaction's.
  const download =
    background[0]?.startsWith('Downloading mail')
      ? status.backfill
      : background[0]?.startsWith('Reducing the space')
        ? status.compaction
        : null
  useEffect(() => {
    if (status.backfill) {
      downloading.current = true
      setDownloadDone(false)
      return
    }
    if (!downloading.current) return
    downloading.current = false
    if (status.connection !== 'connected') return
    setDownloadDone(true)
    const timer = setTimeout(() => setDownloadDone(false), 1800)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!status.backfill])
  const activityButton = (
    <>
      {/* The download done: a check in the bar's place for a moment, then nothing. */}
      {!background.length && downloadDone && (
        <span className="background-done" role="status" aria-label="Mail downloaded" {...tip('Mail downloaded')}>
          <ArchiveIcon size={15} />
        </span>
      )}
      {background.length > 0 && (
        <span
          className="background-progress"
          role="progressbar"
          aria-label={background.join('. ')}
          {...(download
            ? { 'aria-valuemin': 0, 'aria-valuemax': download.total, 'aria-valuenow': download.done }
            : {})}
          {...tip(background[0]!, '', background.slice(1).join('\n'))}
        >
          <span className="background-progress-track">
            <span
              data-indeterminate={download ? undefined : true}
              style={download ? { width: `${Math.min(100, (download.done / Math.max(1, download.total)) * 100)}%` } : undefined}
            />
          </span>
        </span>
      )}
      <button
        type="button"
        className={`icon-button activity-button ${refreshing ? 'busy' : ''}`}
        aria-label={command('refresh').label}
        aria-disabled={!command('refresh').enabled}
        {...tip(
          command('refresh').label,
          command('refresh').binding,
          syncing ? 'Syncing…' : connected && status.lastSync ? `Synced ${syncedAgo(status.lastSync)}` : ''
        )}
        onClick={(event) => {
          if (command('refresh').enabled)
            command('refresh').execute(event.detail === 0 ? 'keyboard' : 'pointer')
        }}
      >
        <RefreshIcon />
      </button>
    </>
  )
  const iconCommand = (id: CommandId, icon: ReactNode, pressed?: boolean, label = command(id).label) => (
    <IconButton
      key={id}
      label={label}
      binding={command(id).binding}
      disabled={!command(id).enabled}
      aria-pressed={pressed}
      onClick={(event) => command(id).execute(event.detail === 0 ? 'keyboard' : 'pointer')}
    >
      {icon}
    </IconButton>
  )
  // The open conversation's reply field, in the reader whether Ask AI is open or not; its text is
  // the reader's reply buffer. A reply opened from it docks in its place (`inlineDraft`).
  const replyBar = () =>
    thread && (
      <QuickReply
        key={thread.id}
        ref={replyField}
        name={
          focusedMessage ? replyName(focusedMessage, status.account?.email ?? '') : ''
        }
        binding={command('reply').binding}
        disabled={!command('reply').enabled}
        frozen={replyFrozen}
        value={
          status.account
            ? (replyTexts[replyKey(status.account.id, thread.id)] ?? '')
            : ''
        }
        onChange={(text) => {
          if (status.account) setReplyText(replyKey(status.account.id, thread.id), text)
        }}
        kept={keptReply.draft ? { preview: draftPreview(keptReply.draft) } : null}
        onOpen={() => openReply('reply', false)}
        onEscape={(empty) => {
          const pending =
            status.account &&
            replyRequests.current.get(replyKey(status.account.id, thread.id))
          if (empty && pending) pending.given = true
          readerRef.current?.focus()
        }}
      >
        {iconCommand('replyAll', <ReplyAllIcon />)}
        {iconCommand('forward', <ForwardIcon />)}
        {iconCommand(
          'suggestReplies',
          // Turns from the click until the suggestions are written.
          startingReplies === thread.id ||
            (status.account &&
              liveRequest(
                ai.status,
                (request) =>
                  request.task === 'replies' &&
                  request.source?.threadId === thread.id &&
                  request.source.accountId === status.account!.id
              )?.state === 'streaming') ? (
            <Spinner />
          ) : (
            <SuggestIcon />
          )
        )}
        {iconCommand('askAi', <AskIcon />)}
      </QuickReply>
    )
  // A view's count is every cached conversation in it, less those an action on its way removed
  // from the rows loaded.
  const inboxCount =
    snapshot.total === undefined
      ? snapshot.rows.length
      : Math.max(snapshot.rows.length, snapshot.total - ((raw.current.get('inbox')?.length ?? 0) - snapshot.rows.length))
  const mailboxCount =
    mailboxTotal === null || !mailboxView
      ? mailboxRows.length
      : Math.max(
          mailboxRows.length,
          mailboxTotal - ((raw.current.get(`mailbox:${mailboxView}`)?.length ?? 0) - mailboxRows.length)
        )
  const allCount = Math.max(
    allRows.length,
    allTotal - ((raw.current.get('all')?.length ?? 0) - allRows.length)
  )
  const tabLabel = (name: string, count?: number) => (
    <>
      <span>{name}</span>
      {!!count && (
        <span className="tab-count" title={count < 1000 ? undefined : exactCount(count)}>
          {compactCount(count)}
        </span>
      )}
    </>
  )
  // A cached account without Gmail (signed out, expired, or a sign-in that failed) offers the one
  // thing that fixes it. It is the only such control on screen, so a failed try keeps it.
  const reconnect =
    !!status.account &&
    status.configured &&
    ['expired', 'disconnected', 'setup', 'error'].includes(status.connection)
      ? { label: 'Reconnect', run: () => void perform(() => window.volplane.connect({})) }
      : null
  const statusLine = (syncLabel || reconnect) && (
    <span className="sync-status" role="status">
      {syncLabel}
      {reconnect && (
        <button className="text-button accent" disabled={busy} onClick={reconnect.run}>
          {reconnect.label}
        </button>
      )}
    </span>
  )
  const moreActions: CommandId[] = [
    'read',
    'unread',
    'star',
    'unstar',
    mailboxView === 'TRASH' ? 'restore' : 'trash',
    mailboxView === 'SPAM' ? 'notSpam' : 'spam',
    'move'
  ]
  // The row hover actions and selection-bar actions, grouped; each keeps its registry state.
  const rowMenuGroups = (menu: RowMenu) => {
    // `targets` is the menu's rows here, rechecked against the list on every render.
    const run = (id: CommandId, binding = command(id).binding, execute = command(id).execute) =>
      [id, binding, () => execute()] as const
    const secondary: MailAction[] = [
      mailboxView === 'TRASH' ? 'restore' : 'trash',
      mailboxView === 'SPAM' ? 'notSpam' : 'spam'
    ]
    return [
      [['open', command('open').binding, () => void open(menu.id)] as const],
      [
        run(primaryAction),
        run(anyUnread ? 'read' : 'unread', command('toggleRead').binding),
        run(starred ? 'unstar' : 'star', command('toggleStar').binding)
      ],
      [
        run('remind'),
        run('labels', undefined, () => void showLabels('applyLabel', targets)),
        run('move', undefined, () => void showLabels('move', targets))
      ],
      secondary.filter((action) => action !== primaryAction).map((action) => run(action)),
      [['select', command('select').binding, () => toggleSelection(menu.id)] as const]
    ]
  }
  const draftMenu = useItemMenu<DraftView>('Draft actions', (draft) => [
    [{ id: 'open', label: 'Open', run: () => void openDraft(draft.id) }],
    [
      {
        id: 'discard',
        label: 'Discard',
        disabled: !!draft.sendId || draft.state === 'sent',
        run: () => discardListed(draft)
      }
    ]
  ])
  // An action named in a status line: Done reads as the act of marking done, and the inbox action
  // by its own command (the Inbox command is the view).
  const actionName = (id: CommandId) => command(id === 'inbox' ? 'moveToInbox' : id).label
  const actionLabel = latestAction
    ? latestAction.undoOf
      ? undoLabel(latestAction, operationList)
      : latestAction.state === 'queued'
        ? latestAction.replayOnReconnect
          ? `${actionName(latestAction.action)} applies once Gmail reconnects`
          : `${actionName(latestAction.action)} not applied`
        : latestAction.state === 'uncertain'
          ? `${actionName(latestAction.action)} uncertain`
          : unsettled(latestAction).length
            ? `${actionName(latestAction.action)}: ${unsettled(latestAction).length} messages need review`
            : doneLabel(
                latestAction.action,
                // A bulk action counts the conversations every batch changed.
                [...conversationOutcomes(batchesOf(latestAction, operationList)).values()].filter(
                  (value) => value === 'applied'
                ).length,
                actionSubjects.current.get(latestAction.items[0]?.threadId ?? ''),
                latestAction.items.length > 0 && latestAction.items.every((item) => item.before.includes('DRAFT'))
              )
    : ''
  const pickerTargets = pickerIds
    ? pickerUnlisted
      ? pickerIds
      : pickerIds.filter((id) => visibleIds.has(id))
    : targets
  // Remove offers only the labels the targets carry.
  const targetLabels = new Set(
    pickerTargets.flatMap((id) =>
      thread?.id === id
        ? thread.messages.flatMap((message) => message.labels)
        : (rows.find((row) => row.id === id)?.labels ?? [])
    )
  )
  const shownLabels: { id: string; name: string }[] = (
    pickerMode === 'split'
      ? [...splits.filter((split) => split.kind === 'custom'), { id: '', name: 'No split' }]
      : labels.filter(
          (label) =>
            label.type === 'user' && (pickerMode !== 'removeLabel' || targetLabels.has(label.id))
        )
  ).filter((label) => label.name.toLocaleLowerCase().includes(labelQuery.toLocaleLowerCase()))
  const chooseLabel = (id: string) =>
    pickerMode === 'split' ? assignSplit(id || null) : runAction(pickerMode, id, pickerTargets)
  // The navigation, every place's one way in: All inboxes (with more than one account), the Inbox
  // (its splits are the top bar's tabs), Starred, Reminders (while there are any), Done (no count:
  // nothing there needs attention), then the other views; Keyboard shortcuts, the palette and
  // Settings at its foot.
  const several = accountTitles.length > 1
  const viewEntry = (id: CommandId, icon: ReactNode, active: boolean, count?: number): NavEntry => ({
    id,
    label: command(id).label,
    icon,
    binding: command(id).binding,
    count,
    active,
    disabled: !command(id).enabled,
    onSelect: (origin) => navGo(() => command(id).execute(origin))
  })
  const navGroups: NavEntry[][] = [
    [
      ...(several ? [viewEntry('allInboxes', <AllInboxesIcon />, listAll, allCount)] : []),
      {
        ...viewEntry('inbox', <InboxIcon />, inboxActive, inboxCount),
        // Inbox opens the account's own Inbox even while All inboxes is on screen. Its splits are
        // the top bar's tabs, so the Inbox stays the place on screen while one of them is chosen.
        active: (inboxActive || (!!activeSplit && !searchActive && !mailboxView)) && !listAll
      },
      viewEntry('starredView', <StarIcon />, starredActive),
      // Only while the account has reminders still to come or missed (or the view is open).
      ...(status.reminders || remindersActive
        ? [viewEntry('remindersView', <BellIcon />, remindersActive, status.reminders || undefined)]
        : []),
      viewEntry('doneView', <ArchiveIcon />, doneActive)
    ],
    DRAWER_VIEWS.map(([id, view]) =>
      viewEntry(
        id,
        NAV_ICONS[id],
        id === 'sentView' ? sentActive : !!view && mailboxView === view && !searchActive,
        view && mailboxView === view ? mailboxCount : undefined
      )
    )
  ]
  const sidebar = (
    <Sidebar
      expanded={navExpanded}
      overlay={navOverlay}
      toggle={{
        label: command('navigation').label,
        binding: command('navigation').binding,
        run: (origin) => command('navigation').execute(origin)
      }}
      account={accountPicker(!navExpanded)}
      // Its places come together once the accounts (All inboxes) and the first status (Reminders)
      // are read, so none is added over the others a moment after they were drawn.
      groups={accountsRead && loaded ? navGroups : []}
      update={updateNoticed(updates)}
      onDismiss={() => setNav(false)}
      footer={DRAWER_FOOTER.map(([id, icon]) => ({
        id,
        label: command(id).label,
        icon,
        binding: command(id).binding,
        command: id,
        onSelect: (origin) => navGo(() => command(id).execute(origin))
      }))}
      footerExtra={<UpdateControl status={updates} actions={updateOwner} />}
    />
  )
  return (
    <div
      className={`app-shell ${thread && !sideBySide ? 'reading' : ''} ${sideBySide ? 'side-by-side' : ''}`}
      data-settled={navSettled || undefined}
      // Ask AI's column width, for the panel and what keeps clear of it (toasts, the composer).
      style={askRoom.dock === 'column' ? ({ '--ask-width': `${askRoom.width}px` } as CSSProperties) : undefined}
      onPointerDownCapture={(event) => {
        const focused = document.activeElement
        if (
          focused instanceof HTMLButtonElement &&
          focused.classList.contains('mail-row') &&
          event.target instanceof Node &&
          !focused.contains(event.target)
        )
          focused.blur()
      }}
    >
      {firstRun ? (
        <FirstRun
          configured={status.configured}
          connecting={!!accounts?.connecting}
          fileVault={fileVault}
          onPersonal={() => {
            rememberFocus()
            setAccountSetup({ personal: true })
          }}
          onConnect={(cancelled) => connectAccount({ provider: 'gmail' }, cancelled)}
        />
      ) : (
        sidebar
      )}
      {!firstRun && (
      <main className={`workspace ${sideBySide ? 'split' : ''}`}>
        <h1 className="visually-hidden">{listShown ? viewTitle : 'Conversation'}</h1>
        {listShown && (
          <header
            ref={topBarRef}
            className="topbar"
            onKeyDown={(event) => barKeys(event, topBar(), { leave: leaveTopBar, top: true })}
          >
            <div className="topbar-left">
              {checked.length > 0 ? (
                <div className="selection-bar" aria-label="Selection">
                  <span className="selection-count">{checked.length} selected</span>
                  {commandButton(primaryAction)}
                  {commandButton('labels')}
                  <Menu label="More actions" trigger={<MoreIcon />} align="start">
                    {moreActions.map((id) => (
                      <MenuItem
                        key={id}
                        disabled={!command(id).enabled}
                        binding={command(id).binding}
                        onSelect={() => command(id).execute()}
                      >
                        {command(id).label}
                      </MenuItem>
                    ))}
                  </Menu>
                  {commandButton('clearSelection')}
                  {/* A read-only grant, not a disconnected account (the top bar reconnects that). */}
                  {connected && !status.canModify && (
                    <button
                      className="text-button accent"
                      disabled={busy}
                      onClick={() => void perform(() => window.volplane.connect({}))}
                    >
                      Enable mail actions
                    </button>
                  )}
                </div>
              ) : searchOpen && status.account ? (
                <form
                  className="search-field"
                  role="search"
                  onSubmit={(event) => {
                    event.preventDefault()
                    void search()
                  }}
                >
                  <SearchIcon />
                  <input
                    ref={searchRef}
                    data-bar-item
                    value={query}
                    aria-label="Search mail"
                    placeholder="Search mail"
                    title={SEARCH_SYNTAX}
                    onChange={(event) => {
                      cancelSearch()
                      setQuery(event.target.value)
                      setSearchResult(null)
                      setSearchActive(false)
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                        event.preventDefault()
                        closeSearch()
                      }
                    }}
                  />
                  {searchActive && searchStopped && (
                    <button type="submit" className="text-button" onClick={() => searchRef.current?.focus()}>
                      Search again
                    </button>
                  )}
                  {searchBusy && (
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => {
                        cancelSearch()
                        setSearchStopped(true)
                        setError('Search cancelled.')
                      }}
                    >
                      Cancel
                    </button>
                  )}
                </form>
              ) : (
                <nav className="tabs" aria-label="Views">
                  {splitStrip ? (
                    // In the Inbox the bar holds its splits, and only them: the whole Inbox is the
                    // navigation's Inbox, which every other place is in too. The split on screen
                    // chosen again goes back to the whole Inbox.
                    splits.map((split) => {
                      const active = activeSplit === split.id
                      return (
                        <button
                          key={split.id}
                          className={`tab ${active ? 'active' : ''}`}
                          aria-current={active ? 'page' : undefined}
                          onClick={(event) => {
                            const origin = event.detail === 0 ? 'keyboard' : 'pointer'
                            if (active) command('inbox').execute(origin)
                            else showSplit(split.id, origin)
                          }}
                        >
                          {tabLabel(split.name, splitView(split.id)?.count)}
                        </button>
                      )
                    })
                  ) : (
                    // Anywhere else the bar names the view on screen: a title, not a tab (no
                    // underline), and not a button, since the navigation is the way there. The top
                    // bar's arrows stop here.
                    <span className="tab active view-title" tabIndex={-1} data-bar-item>
                      {viewTitle}
                    </span>
                  )}
                  <Indicator
                    className="tab-indicator"
                    axis="x"
                    watch={[
                      listAll
                        ? 'all'
                        : inboxActive
                          ? 'inbox'
                          : searchActive
                            ? ''
                            : (mailboxView ?? activeSplit),
                      inboxCount,
                      mailboxCount,
                      ...splits.map((split) => `${split.name}${splitView(split.id)?.count ?? ''}`)
                    ].join('|')}
                  />
                </nav>
              )}
            </div>
            <div className="topbar-right">
              {status.account && activityButton}
              {filter !== 'all' && (
                <button
                  className="chip filter-chip"
                  aria-label={`Clear ${filterLabels[filter]} filter`}
                  onClick={() => command('filterAll').execute()}
                >
                  {filterLabels[filter]}
                  <CloseIcon size={12} />
                </button>
              )}
              {statusLine}
              {/* Search becomes its own Close while it is open, in the same place, so nothing beside
                  it moves and leaving search is one visible click. */}
              {status.account &&
                (searchOpen ? (
                  <IconButton label="Close search" binding="Esc" onClick={() => closeSearch()}>
                    <CloseIcon />
                  </IconButton>
                ) : (
                  iconCommand('search', <SearchIcon />)
                ))}
              {iconCommand('compose', <ComposeIcon />)}
            </div>
          </header>
        )}
        {status.notice && (
          <div className="banner" role="alert">
            {status.notice}
          </div>
        )}
        <div className="panes">
          {/* Keep the rows mounted for measurement and keyboard focus on a view change.
              Reveal the Inbox once both lines above it have their own answers. */}
          {listShown && (
            <div
              className="list-pane"
              aria-busy={inboxActive && filter === 'all' && !linesKnown && layoutTimeout !== lineScope}
            >
              {aiCard && aiMissing && !deliveries?.offer && listLayoutKnown && inboxActive && !listAll && status.account && (
                <AiSetupCard
                  key={status.account.id}
                  ai={ai}
                  accountId={status.account.id}
                  onClose={() => setAiCard(false)}
                  onDismiss={() => {
                    setAiCard(false)
                    updateSettings({ ...settings, aiCard: 'dismissed' })
                  }}
                />
              )}
              {listLayoutKnown && inboxActive && filter === 'all' && settings.welcome === 'done' &&
                deliveries?.offer && (
                  <DeliveryOffer key={deliveries.offer.accountId} offer={deliveries.offer} onReturn={toList} />
                )}
              {waitingShown && (
                <button
                  type="button"
                  className="waiting-line"
                  aria-label={`Waiting on you: ${waitingNames}`}
                  {...tip(command('waitingView').label, command('waitingView').binding)}
                  onClick={(event) => command('waitingView').execute(event.detail === 0 ? 'keyboard' : 'pointer')}
                >
                  <span className="waiting-label">Waiting on you</span>
                  <span className="waiting-names">{waitingNames}</span>
                </button>
              )}
              {listLayoutKnown && inboxActive && filter === 'all' && deliveries?.rows.map((parcel) => (
                parcel.id !== receiving && parcel.id !== receivedId && (
                  <DeliveryLine
                    key={parcel.id}
                    parcel={parcel}
                    onReceive={(keyboard) => void receiveDelivery(parcel, keyboard)}
                    onOpen={() => {
                      const { accountId, source } = parcel
                      if (accountId === status.account?.id) void open(source.threadId, source.id)
                      else routeAccount({ accountId, id: source.threadId, messageId: source.id }, false)
                    }}
                  />
                )
              ))}
              {/* Results announced to a screen reader; on screen the list itself says it. */}
              {searchActive && !!searchResult?.rows.length && (
                <p className="visually-hidden" role="status">
                  {searchResult.rows.length} conversations found
                </p>
              )}
              {/* Keyed apart, so the list is never the loading note's element moved into place. */}
              {!loaded || !listLayoutKnown || (opening && !thread && !sideBySide) ? (
                <div key="pending" className="empty-state">
                  <h2 className="pending-note">{opening ? 'Opening conversation…' : 'Loading…'}</h2>
                </div>
              ) : rows.length > 0 ? (
                <div
                  key="list"
                  className="list-scroll"
                  ref={scrollRef}
                  onPointerMove={pointList}
                  onScroll={(event) => {
                    const top = event.currentTarget.scrollTop,
                      height = event.currentTarget.clientHeight
                    // The window renders again only when the scroll changes which rows are drawn,
                    // not for every scroll event within the same rows.
                    setViewport((current) => {
                      if (current.height !== height) return { top, height }
                      const { offsets } = layoutRef.current,
                        drawn = listWindow(offsets, current.top, height, overscan),
                        next = listWindow(offsets, top, height, overscan)
                      return drawn.start === next.start && drawn.end === next.end ? current : { top, height }
                    })
                    rememberView()
                  }}
                >
                  <div className="row-ghosts" ref={ghostsRef} aria-hidden="true" inert />
                  <div
                    className="inbox-list"
                    role="list"
                    aria-label={searchActive && query !== SENT_SEARCH ? 'Search results' : `${viewTitle} conversations`}
                    ref={listRef}
                    style={{
                      paddingTop: offsets[windowStart],
                      paddingBottom: offsets[items.length]! - offsets[windowEnd]!
                    }}
                  >
                    {items.slice(windowStart, windowEnd).map((item) => {
                      if (item.kind === 'header')
                        return (
                          <div
                            key={`group:${item.key}`}
                            data-item={listItemKey(item)}
                            className="date-group"
                            aria-hidden="true"
                            style={{ height: groupHeaderHeight(settings.density) }}
                          >
                            {item.label}
                          </div>
                        )
                      const row = item.row
                      const owner = listAll ? allAccounts.get(row.id) : undefined
                      const markIndex = owner ? (accounts?.accounts.findIndex((value) => value.account.id === owner) ?? -1) : -1
                      const logoAccount = rowAccount(row.id)
                      const due = mailboxView === 'REMINDERS' && !searchActive ? reminderDue[row.id] : undefined
                      const state = rowState(row.id)
                      return (
                        <MailRow
                          key={row.id}
                          itemKey={listItemKey(item)}
                          row={row}
                          selected={selected === row.id}
                          checked={checked.includes(row.id)}
                          drafted={drafted.has(row.id)}
                          logo={logoAccount ? rowLogo(rowLogoItem(logoAccount, row)) : null}
                          slot={!sideBySide}
                          initial={!!logoAccount && rowLogo.settled(rowLogoItem(logoAccount, row))}
                          sections={sectioned}
                          day={today}
                          marks={searchMarks}
                          accountTitle={markIndex >= 0 ? accountTitles[markIndex]! : null}
                          accountHue={markIndex >= 0 ? markIndex % ACCOUNT_HUES : 0}
                          accountPhoto={markIndex >= 0 ? (accounts!.accounts[markIndex]!.photo ?? null) : null}
                          accountEmail={markIndex >= 0 ? accounts!.accounts[markIndex]!.account.email : ''}
                          dueAt={due ? due.at : undefined}
                          overdue={!!due?.overdue}
                          view={mailboxView}
                          canModify={state.canModify}
                          connected={state.connected}
                          tips={rowTips}
                          handlers={rowHandlers}
                        />
                      )
                    })}
                  </div>
                  {shownRowMenu && (
                    <ContextMenu
                      label="Conversation actions"
                      anchor={shownRowMenu}
                      onClose={(restoreFocus) => {
                        setRowMenu(null)
                        if (restoreFocus) focusRow(shownRowMenu.id)
                      }}
                    >
                      {rowMenuGroups(shownRowMenu).map((group, index) => [
                        index > 0 && <MenuSeparator key={`separator-${index}`} />,
                        ...group.map(([id, binding, run]) => (
                          <MenuItem
                            key={id}
                            disabled={!command(id).enabled}
                            binding={binding}
                            onSelect={run}
                          >
                            {id === 'select' && checked.includes(shownRowMenu.id)
                              ? 'Deselect conversation'
                              : command(id).label}
                          </MenuItem>
                        ))
                      ])}
                    </ContextMenu>
                  )}
                  {(olderHere || (searchActive && searchBusy && !!searchResult?.rows.length)) && (
                    <footer className="list-footer" role="status">
                      <span>Loading…</span>
                    </footer>
                  )}
                </div>
              ) : loadingEmpty ? (
                <div className="empty-state">
                  <footer className="list-footer" role="status">
                    <span>Loading…</span>
                  </footer>
                </div>
              ) : (
                <div className="empty-state">
                  {inboxZero && <InboxZeroArt />}
                  <h2 ref={emptyHeading} tabIndex={-1}>
                    {searchActive
                      ? searchBusy || emptyView
                        ? 'Searching…'
                        : searchStopped || !searchResult
                          ? 'Search unavailable'
                          : 'No matching messages'
                      : filter === 'WAITING'
                        ? 'Nothing is waiting on you'
                      : filter !== 'all'
                        ? `No ${filterLabels[filter].toLowerCase()} conversations`
                        : activeSplit
                          ? `${viewTitle} is empty`
                          : mailboxView === 'REMINDERS'
                            ? 'No reminders'
                          : mailboxView
                            ? `${mailboxLabels[mailboxView]} is empty`
                            : listAll
                              ? 'Inbox zero'
                            : status.connection === 'connecting'
                              ? 'Connecting to Gmail…'
                              : connected
                                ? status.sync === 'syncing'
                                  ? 'Loading inbox…'
                                  : status.sync === 'error'
                                    ? 'Inbox unavailable'
                                    : status.sync === 'offline'
                                      ? 'Offline'
                                      : status.lastSync
                                        ? 'Inbox zero'
                                        : 'Load inbox'
                                : status.connection === 'expired'
                                  ? 'Session expired'
                                  : 'No mail account connected'}
                  </h2>
                  {!searchActive && filter === 'all' &&
                    workflow?.state.splits.some((split) => split.id === activeSplit && split.kind === 'noise') &&
                    !workflow.state.noiseSorting && (
                      <button
                        onClick={() => {
                          command('settings').execute()
                          setSettingsInitialSection('AI')
                        }}
                      >
                        Set up AI sorting
                      </button>
                    )}
                  {searchActive || !inboxActive || filter !== 'all' ? null : status.connection ===
                    'connecting' ? (
                    <button
                      className="primary"
                      onClick={() => void perform(() => window.volplane.cancel({}))}
                    >
                      Cancel sign-in
                    </button>
                  ) : !connected ? (
                    // Reconnect is the top bar's (statusLine); the screen with no account at all is
                    // FirstRun's.
                    fileVault === 'off' && (
                      <>
                        <p className="empty-note">{FILEVAULT_OFF}</p>
                        <OpenFileVault className="text-button accent" />
                      </>
                    )
                  ) : !status.lastSync ? (
                    <button
                      className="primary"
                      onClick={() => command('refresh').execute()}
                      disabled={busy}
                    >
                      Refresh inbox
                    </button>
                  ) : null}
                </div>
              )}
            </div>
          )}
          {thread ? (
            <div className="thread-view">
              {/* On its own the reader keeps Back, previous and next at its top left and the tools
                  at its top right, one row of ordinary buttons; beside the list, the top bar and
                  the list do that. */}
              {!sideBySide && (
                <>
                  <div className="thread-drag" aria-hidden="true" />
                  <div
                    className="thread-nav"
                    onKeyDown={(event) => barKeys(event, readerBar(), { leave: leaveReaderBar })}
                  >
                    <IconButton
                      label={command('back').label}
                      binding={command('back').binding}
                      onClick={(event) =>
                        command('back').execute(event.detail === 0 ? 'keyboard' : 'pointer')
                      }
                    >
                      <ArrowLeftIcon />
                    </IconButton>
                    {iconCommand('previous', <ChevronUpIcon />)}
                    {iconCommand('next', <ChevronDownIcon />)}
                  </div>
                </>
              )}
              <div className="reader-scroll" ref={readerScroll}>
                <section className="reader" aria-label="Conversation">
                  <header className="thread-header">
                    <div className="thread-title">
                      <h2 tabIndex={-1} ref={readerRef} title={thread.messages[0]?.subject || undefined}>
                        {thread.messages[0]?.subject || '(No subject)'}
                      </h2>
                      <div className="label-chips">
                        {threadLabels(thread.messages, labels).map((label) => (
                          <span className="chip" key={label.id}>
                            {label.name}
                          </span>
                        ))}
                      </div>
                    </div>
                    <div
                      className="thread-actions"
                      onKeyDown={(event) => barKeys(event, readerBar(), { leave: leaveReaderBar })}
                    >
                      {/* In Done, the same button moves the conversation back to the Inbox. */}
                      {primaryAction === 'archive' || primaryAction === 'moveToInbox' ? (
                        <button
                          type="button"
                          className="done-button"
                          aria-keyshortcuts={command(primaryAction).binding}
                          disabled={!command(primaryAction).enabled}
                          onClick={(event) => command(primaryAction).execute(event.detail === 0 ? 'keyboard' : 'pointer')}
                        >
                          {primaryAction === 'archive' ? <ArchiveIcon /> : <InboxIcon />}
                          {/* "Mark done" everywhere else; the one button reads plainly. */}
                          {primaryAction === 'archive' ? 'Done' : command(primaryAction).label}
                          <Kbd binding={command(primaryAction).binding} />
                        </button>
                      ) : (
                        // Out of Trash or Spam, back to the Inbox: its icon, never Mark unread's envelope.
                        iconCommand(primaryAction, <InboxIcon />)
                      )}
                      {iconCommand('remind', <ClockIcon />)}
                      {iconCommand('toggleRead', anyUnread ? <EnvelopeOpenIcon /> : <MailIcon />, undefined, command(anyUnread ? 'read' : 'unread').label)}
                      {iconCommand('toggleStar', <StarIcon />, starred, command(starred ? 'unstar' : 'star').label)}
                      {iconCommand('labels', <TagIcon />)}
                      {/* Summarize, while no summary is on screen (ThreadSummary draws it here). */}
                      <span className="summary-slot" ref={setSummarySlot} />
                      {/* Only what has no button of its own on screen: Summarize, Ask AI and the
                          palette each have one. */}
                      <Menu label="More" trigger={<MoreIcon />}>
                        {(
                          [
                            'print',
                            'savePdf',
                            'correctImportant',
                            'correctOther',
                            'correctNoise',
                            'correctNotNoise',
                            'correctDefault'
                          ] as const
                        ).map((id) => (
                          <MenuItem
                            key={id}
                            disabled={!command(id).enabled}
                            binding={command(id).binding}
                            onSelect={() => command(id).execute()}
                          >
                            {command(id).label}
                          </MenuItem>
                        ))}
                      </Menu>
                    </div>
                  </header>
                  {status.account && (
                    <ThreadSummary
                      ai={ai}
                      accountId={status.account.id}
                      threadId={thread.id}
                      messageKey={thread.messages.map((message) => message.id).join(',')}
                      binding={command('summarize').binding}
                      slot={summarySlot}
                      onSlotKeyDown={(event) => barKeys(event, readerBar(), { leave: leaveReaderBar })}
                      view={askView}
                      onSummarize={() => command('summarize').execute()}
                      onCite={citeMessage}
                      onOpenSource={openSource}
                      onLeave={() => readerRef.current?.focus()}
                      onActed={aiActed}
                    />
                  )}
                  <MessageBoundary reset={thread.id} line="This conversation couldn’t be displayed.">
                    <ThreadHistory
                      key={JSON.stringify([openThreadOwner, thread.id])}
                      messages={thread.messages}
                      expanded={expandedMessages}
                      active={focusedMessage?.id}
                      searching={searchActive}
                      onReveal={(id) => focusMessage(id, heldSince())}
                    >
                      {(message) => (
                        <MessageBoundary key={message.id} text={message.text || (message.preview ?? '')}>
                          <MessageCard
                            message={message}
                            accountId={status.account!.id}
                            accountEmail={status.account!.email}
                            dark={dark}
                            expanded={expandedMessages.includes(message.id)}
                            active={focusedMessage?.id === message.id}
                            onFocus={() => setActiveMessage(message.id)}
                            onToggle={() => {
                              setActiveMessage(message.id)
                              toggleMessage(message.id)
                            }}
                            connected={connected}
                            loading={opening || fetching}
                            logo={messageLogo(messageLogoItem(status.account!.id, message))}
                            sender={{
                              open: senderFor === message.id,
                              onOpenChange: (value) =>
                                setSenderFor((previous) => (value ? message.id : previous === message.id ? null : previous)),
                              actions: senderActions
                            }}
                            unsubscribed={(() => {
                              try {
                                const address = parseDraftAddresses(message.from)[0]?.address.toLowerCase()
                                return !!address && unsubscribedSenders.has(address)
                              } catch {
                                return false
                              }
                            })()}
                            onUnsubscribed={(address) =>
                              setUnsubscribedSenders((previous) => new Set([...previous, address.toLowerCase()]))
                            }
                            onError={setError}
                          />
                        </MessageBoundary>
                      )}
                    </ThreadHistory>
                  </MessageBoundary>
                  {status.account && (
                    <DraftedReply
                      accountId={status.account.id}
                      threadId={thread.id}
                      latest={thread.messages.filter((message) => !message.labels.includes('DRAFT')).at(-1)?.id}
                      waiting={drafted.has(thread.id)}
                      onContinue={(chatId, question) => {
                        setAskRequest({ key: Date.now(), accountId: status.account!.id, chat: chatId, ...(question ? { question } : {}) })
                        showAsk()
                      }}
                      onActed={aiActed}
                    />
                  )}
                  {status.account && (
                    <SuggestedReplies
                      ai={ai}
                      accountId={status.account.id}
                      threadId={thread.id}
                      onUse={insertReply}
                      onSuggest={() => command('suggestReplies').execute()}
                    />
                  )}
                  {inlineDraft ? composer : replyBar()}
                </section>
              </div>
              {!sideBySide && (
                <div
                  className="floating-tools"
                  onKeyDown={(event) => barKeys(event, readerBar(), { leave: leaveReaderBar })}
                >
                  {statusLine}
                  {iconCommand('compose', <ComposeIcon />)}
                </div>
              )}
            </div>
          ) : sideBySide ? (
            <div className="reader-pane-empty" aria-hidden="true" />
          ) : null}
        </div>
      </main>
      )}
      {activeDraft && !dockedDraft && (
        <div
          className="compose-layer"
          onPointerDownCapture={() => {
            pressedOutside.current = false
          }}
        >
          <div
            className="compose-backdrop"
            aria-hidden="true"
            // A click around the composer closes it as its Close and Escape do. The press must
            // start there too, so a selection dragged out of the composer is no click outside,
            // and a press that closes a menu, a dialog or the recipient suggestions closes
            // only those.
            onPointerDown={(event) => {
              pressedOutside.current =
                event.button === 0 &&
                !document.querySelector(
                  '[role="menu"], [role="dialog"], [role="alertdialog"], [data-layer="composer"] [role="listbox"]'
                )
            }}
            onClick={() => {
              const outside = pressedOutside.current
              pressedOutside.current = false
              if (outside)
                composerCommandsRef.current
                  .find((command) => command.id === 'close' && command.enabled)
                  ?.execute()
            }}
          />
          {composer}
        </div>
      )}
      <div className="toasts">
        {localUndo && (
          <div className="toast" role="status">
            <span className="toast-text">
              {'undo' in localUndo ? <>Received <bdi>{localUndo.name}</bdi></> : 'Conversation sorted'}
            </span>
            {!discarding.pending && (
              <button ref={localUndoButton} className="text-button" onClick={() => void undoLocal()}>
                Undo <Kbd binding={command('undo').binding} />
              </button>
            )}
          </div>
        )}
        {toastVisible && latestAction && !pendingAction && (
          <div
            className="toast"
            role="status"
            onPointerEnter={() => setToastHeld(true)}
            onPointerLeave={() => setToastHeld(false)}
          >
            <span className="toast-text">{actionLabel}</span>
            {/* Undo is offered where Z would act: on the action it names, or after an Undo (then
                for the step before). A failed or older action keeps none, nor when a draft or
                local Undo takes Z first. */}
            {!discarding.pending &&
              !localUndo &&
              command('undo').enabled &&
              undoSteps.length > 0 &&
              (latestAction.undoOf ||
                batchesOf(latestAction, operationList).some((value) => value.id === undoSteps[0]!.id)) && (
              <button className="text-button" onClick={() => command('undo').execute()}>
                {command('undo').label}
                <Kbd binding={command('undo').binding} />
              </button>
            )}
            {latestAction.state === 'queued' && !latestAction.replayOnReconnect && (
              <button
                className="text-button"
                disabled={busy}
                onClick={() => void queueAction(() => executeOperation(latestAction, 'apply'))}
              >
                Apply
              </button>
            )}
            {latestAction.state === 'queued' && (
              <button
                className="text-button"
                disabled={!command('cancelAction').enabled}
                onClick={() => command('cancelAction').execute()}
              >
                {command('cancelAction').label}
              </button>
            )}
            {needsReview(latestAction) && latestAction.state !== 'queued' && (
              <button
                className="text-button"
                disabled={!command('reconcile').enabled}
                onClick={() => command('reconcile').execute()}
              >
                {command('reconcile').label}
              </button>
            )}
            {command('retry').enabled && (
              <button className="text-button" onClick={() => command('retry').execute()}>
                {command('retry').label}
              </button>
            )}
            {command('retryLabel').enabled && (
              <button className="text-button" onClick={() => command('retryLabel').execute()}>
                {command('retryLabel').label}
              </button>
            )}
            {(operationList.length > 1 || latestAction.items.some((item) => item.error)) && (
              <details className="toast-details">
                <summary>Details</summary>
                <div className="toast-details-panel">
                  {reviewCount > 0 && <p>{reviewCount} actions need review</p>}
                  {operationList.length > 1 && (
                    <select
                      aria-label="Mail action history"
                      value={latestAction.id}
                      onChange={(event) =>
                        setLatestAction(
                          operationList.find((value) => value.id === event.target.value) ?? null
                        )
                      }
                    >
                      {operationList.map((value) => (
                        <option key={value.id} value={value.id}>
                          {actionName(value.action)}, {new Date(value.createdAt).toLocaleString()}
                          {needsReview(value) ? ' (needs review)' : ''}
                        </option>
                      ))}
                    </select>
                  )}
                  {latestAction.items
                    .filter((item) => item.error)
                    .map((item) => (
                      <p key={item.messageId}>{item.error}</p>
                    ))}
                </div>
              </details>
            )}
            <IconButton label="Dismiss" onClick={() => setDismissedAction(latestAction.id)}>
              <CloseIcon size={14} />
            </IconButton>
          </div>
        )}
        {pendingAction && (
          <div className="toast" role="status">
            <span className="toast-text">{pendingAction}</span>
            {pendingAction !== 'Undone' && !discarding.pending && !localUndo && command('undo').enabled && (
              <button className="text-button" onClick={() => command('undo').execute()}>
                {command('undo').label}
                <Kbd binding={command('undo').binding} />
              </button>
            )}
          </div>
        )}
        {discarding.pending && (
          <DiscardToast binding={command('undo').binding} onUndo={discarding.undo} />
        )}
        {!cleanOpen && (
          <CleanToast accountId={status.account?.id ?? null} run={status.clean ?? null} onOpen={() => setCleanOpen(true)} />
        )}
        {notice && (
          <div className="toast" role="status">
            <span className="toast-text">{notice}</span>
          </div>
        )}
        {error && !labelPicker && (
          <div className="toast toast-error" role="alert">
            <span className="toast-text">{error}</span>
            <IconButton label="Dismiss error" onClick={() => setError(null)}>
              <CloseIcon size={14} />
            </IconButton>
          </div>
        )}
      </div>
      <Dialog.Root open={showOutbox} onOpenChange={setShowOutbox}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content
            className="dialog list-dialog"
            aria-describedby={undefined}
            onOpenAutoFocus={openOnList}
            onKeyDown={listKeys}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              restoreDialogFocus()
            }}
          >
            <DialogHeading title="Outbox" />
            {status.account && (
              <Outbox
                accountId={status.account.id}
                onEdit={(id) => {
                  setShowOutbox(false)
                  void openDraft(id)
                }}
                onOpen={(id) => {
                  setShowOutbox(false)
                  void open(id)
                }}
              />
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      {remindTarget && status.account && (
        <Suspense fallback={null}><ReminderPicker
          key={JSON.stringify([status.account.id, remindTarget])}
          accountId={status.account.id}
          threadId={remindTarget}
          close={() => {
            setRemindTarget(null)
            restoreDialogFocus()
          }}
          saved={() => void reload()}
        /></Suspense>
      )}
      <Dialog.Root open={showScheduled && schedulesHere} onOpenChange={setShowScheduled}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content
            className="dialog list-dialog"
            aria-describedby={undefined}
            onOpenAutoFocus={openOnList}
            onKeyDown={listKeys}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              restoreDialogFocus()
            }}
          >
            <DialogHeading title="Scheduled" />
            {status.account && (
              <Suspense fallback={null}><Schedules
                key={status.account.id}
                accountId={status.account.id}
                openThread={(id) => {
                  setShowScheduled(false)
                  void open(id)
                }}
                openDraft={(id) => {
                  setShowScheduled(false)
                  void openDraft(id)
                }}
              /></Suspense>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <Dialog.Root
        open={draftList !== null}
        onOpenChange={(open) => {
          if (!open) setDraftList(null)
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content
            className="dialog list-dialog"
            aria-describedby={undefined}
            onOpenAutoFocus={openOnList}
            onKeyDown={listKeys}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              if (!activeDraft) restoreDialogFocus()
            }}
          >
            <DialogHeading title="Drafts" />
            <div className="dialog-list">
              {draftList?.some(
                (draft) => !discarding.hiddenFor(status.account?.id ?? null).includes(draft.id)
              ) ? (
                draftList
                  .filter(
                    (draft) => !discarding.hiddenFor(status.account?.id ?? null).includes(draft.id)
                  )
                  .map((draft) => (
                    <button
                      key={draft.id}
                      data-list-item
                      data-draft={draft.id}
                      onClick={() => void openDraft(draft.id)}
                      {...draftMenu.bind(draft)}
                    >
                      <strong>{recipientNames(draft.fields.to) || 'No recipient'}</strong>
                      <small>{shortDate(draft.updatedAt)}</small>
                      <span className="draft-line">
                        <span>{draft.fields.subject || '(No subject)'}</span>
                        <span className="draft-text">{draft.fields.text.trim().slice(0, 140)}</span>
                      </span>
                    </button>
                  ))
              ) : (
                <p className="dialog-empty">No drafts</p>
              )}
            </div>
            {discarding.pending && (
              <p className="ask-undo draft-undo" role="status">
                Draft discarded
                <button className="text-button" onClick={discarding.undo}>
                  Undo
                </button>
              </p>
            )}
            {draftMenu.element}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <Dialog.Root
        open={labelPicker}
        onOpenChange={(open) => {
          setLabelPicker(open)
          setLabelActive(0)
          if (!open) setRetryTarget(null)
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content
            className="dialog label-dialog"
            aria-describedby={undefined}
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              labelSearchRef.current?.focus()
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              restoreDialogFocus()
            }}
          >
            <DialogHeading title={pickerMode === 'split' ? command('moveToSplit').label : 'Labels'} />
            {pickerMode !== 'split' && !pickerCanModify && (
              <p className="dialog-note">Read-only access</p>
            )}
            {error && (
              <div role="alert" className="dialog-error">
                {error}
              </div>
            )}
            {pickerMode !== 'split' && <div className="segmented" role="group" aria-label="Label action">
              {(['applyLabel', 'removeLabel', 'move'] as const).map((mode) => (
                <button
                  key={mode}
                  aria-pressed={pickerMode === mode}
                  onClick={() => setPickerMode(mode)}
                >
                  {command(mode).label}
                </button>
              ))}
            </div>}
            <input
              ref={labelSearchRef}
              className="dialog-input"
              aria-label={pickerMode === 'split' ? 'Find split' : 'Find label'}
              placeholder={pickerMode === 'split' ? 'Find split' : 'Find label'}
              value={labelQuery}
              onChange={(event) => {
                setLabelQuery(event.target.value)
                setLabelActive(0)
              }}
              onKeyDown={(event) => {
                // Type to filter, arrows choose, Enter applies the selected action to the chosen label.
                if (event.nativeEvent.isComposing) return
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault()
                  const step = event.key === 'ArrowDown' ? 1 : -1
                  setLabelActive((index) =>
                    shownLabels.length
                      ? (index + step + shownLabels.length) % shownLabels.length
                      : 0
                  )
                } else if (event.key === 'Enter') {
                  event.preventDefault()
                  const label = shownLabels[Math.min(labelActive, shownLabels.length - 1)]
                  if (label && !busy && (pickerMode === 'split' || pickerCanModify))
                    void chooseLabel(label.id)
                }
              }}
              aria-activedescendant={
                shownLabels[labelActive] ? `label-${shownLabels[labelActive]!.id}` : undefined
              }
            />
            <div className="dialog-list label-list">
              {!shownLabels.length && (
                <p className="dialog-empty">
                  {labelQuery.trim()
                    ? pickerMode === 'split'
                      ? 'No matching splits'
                      : 'No matching labels'
                    : pickerMode === 'removeLabel'
                      ? pickerTargets.length > 1
                        ? 'These conversations have no labels'
                        : 'This conversation has no labels'
                      : 'No labels yet'}
                </p>
              )}
              {shownLabels.map((label, index) => (
                <button
                  key={label.id}
                  id={`label-${label.id}`}
                  data-active={index === Math.min(labelActive, shownLabels.length - 1)}
                  ref={(element) => {
                    if (element && index === labelActive)
                      element.scrollIntoView?.({ block: 'nearest' })
                  }}
                  disabled={busy || (pickerMode !== 'split' && !pickerCanModify)}
                  onMouseMove={() => setLabelActive(index)}
                  onClick={() => void chooseLabel(label.id)}
                >
                  <TagIcon size={14} />
                  {label.name}
                </button>
              ))}
            </div>
            {pickerMode !== 'split' && <form
              onSubmit={(event) => {
                event.preventDefault()
                if (command('createLabel').enabled) command('createLabel').execute()
              }}
              className="new-label"
            >
              <input
                className="dialog-input"
                aria-label="New label name"
                placeholder="New label"
                value={newLabel}
                onChange={(event) => setNewLabel(event.target.value)}
              />
              <button className="text-button accent" disabled={!command('createLabel').enabled}>
                {command('createLabel').label}
              </button>
            </form>}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <Dialog.Root open={settingsOpen && settingsHere} onOpenChange={setSettingsOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content
            className="dialog settings-dialog"
            aria-describedby={undefined}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              restoreDialogFocus()
            }}
          >
            <Suspense fallback={null}><SettingsContent
              title={command('settings').label}
              initialSection={settingsInitialSection}
              status={status}
              busy={busy}
              perform={perform}
              settings={settings}
              update={updateSettings}
              ai={ai}
              workflow={workflow}
              reloadWorkflow={() => reloadWorkflow()}
              updates={updates}
              updateActions={updateOwner}
              accounts={accounts}
              onSwitchAccount={(id) => switchAccount(id, false, true)}
              onAccountsChanged={reloadAccounts}
              onRemoveAccount={removeAccount}
              onStyleStudio={(id) => {
                // The studio opens over the app once Settings have closed (another account coming
                // on screen closes them anyway), so the two dialogs never contend for focus.
                setSettingsOpen(false)
                const open = () => setTimeout(() => setStyleStudio(id), 0)
                if (id === status.account?.id) return open()
                void switchAccount(id)
                  .then(open)
                  .catch((cause) => setError(errorMessage(cause)))
              }}
              onAddAccount={replaceAccountId => {
                setSettingsOpen(false)
                setAccountSetup({ replaceAccountId, personal: !!replaceAccountId })
              }}
            /></Suspense>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      {accountSetup && <AddAccount
        open
        {...accountSetup}
        onClose={(connected) => {
          setAccountSetup(null)
          if (!connected && !firstRun) {
            setSettingsInitialSection('Account')
            setSettingsOpen(true)
          } else restoreDialogFocus()
        }}
        accounts={accounts}
        onConnect={connectAccount}
      />}
      <Dialog.Root open={aiSettings} onOpenChange={setAiSettings}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content
            className="dialog ai-dialog"
            aria-describedby={undefined}
            onOpenAutoFocus={(event) => {
              const content = event.target instanceof HTMLElement ? event.target : null
              const provider = ai.status?.provider ?? 'openai'
              const keyed = ai.status?.providers.find((value) => value.provider === provider)
              const target = keyed?.configured
                ? content?.querySelector<HTMLElement>('.ai-provider button[aria-pressed="true"]')
                : content?.querySelector<HTMLElement>('.key-entry input, .chatgpt-sign-in')
              if (!target) return
              event.preventDefault()
              target.focus()
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              restoreDialogFocus()
            }}
          >
            <DialogHeading title="AI" />
            <AiProviderSettings status={ai.status} onChange={ai.setStatus} />
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <CleanStartDialog
        open={cleanOpen}
        onOpenChange={setCleanOpen}
        accountId={status.account?.id ?? null}
        run={status.clean ?? null}
        canModify={status.canModify}
      />
      {touring && (
        <Suspense fallback={null}><Tour
          step={tour.step}
          steps={tour.steps}
          empty={!rows.length}
          readerShown={command('reply').enabled}
          onSkip={endTour}
          onClean={() => {
            endTour()
            setCleanOpen(true)
          }}
        /></Suspense>
      )}
      {styleStudio && styleStudio === status.account?.id && (
        <Suspense fallback={null}><StyleStudio
          ai={ai}
          accountId={styleStudio}
          account={status.account}
          onClose={() => setStyleStudio(null)}
          onRestoreFocus={restoreDialogFocus}
        /></Suspense>
      )}
      <Suspense fallback={null}><AskAi
        open={askOpen}
        onClose={() => setAskOpen(false)}
        ai={ai}
        accountId={status.account?.id ?? null}
        threadId={thread?.id ?? null}
        search={searchActive && searchResult ? searchResult.requestId : null}
        view={askView}
        onOpenSource={openSource}
        focusKey={askFocus}
        onRestoreFocus={() => requestAnimationFrame(restoreFallback)}
        onActed={aiActed}
        request={askRequest}
        sheet={askRoom.dock === 'sheet'}
      /></Suspense>
      <Dialog.Root open={help} onOpenChange={setHelp}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <ShortcutHelp commands={currentCommands} restoreFocus={restoreDialogFocus} />
        </Dialog.Portal>
      </Dialog.Root>
      <Dialog.Root open={resources} onOpenChange={setResources}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content
            className="dialog list-dialog"
            aria-describedby={undefined}
            onOpenAutoFocus={openOnList}
            onKeyDown={listKeys}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              const selector = resourceDestination.current
              resourceDestination.current = null
              // An attachment that can't load here has its message's header take focus instead.
              if (selector)
                requestAnimationFrame(() => {
                  const target = document.querySelector<HTMLElement>(selector.target)
                  ;(target && !target.matches(':disabled')
                    ? target
                    : document.querySelector<HTMLElement>(selector.fallback)
                  )?.focus()
                })
              else restoreDialogFocus()
            }}
          >
            <DialogHeading title="Links, dates and attachments" />
            {focusedMessage && (
              <div className="dialog-list">
                <button
                  data-list-item
                  onClick={() => {
                    const header = `[data-message="${focusedMessage.id}"] .message-header`
                    resourceDestination.current = { target: header, fallback: header }
                    setResources(false)
                    setActiveMessage(focusedMessage.id)
                  }}
                >
                  <strong>Message date</strong>
                  <span>
                    {new Intl.DateTimeFormat(undefined, {
                      dateStyle: 'full',
                      timeStyle: 'short'
                    }).format(focusedMessage.date)}
                  </span>
                </button>
                {resourceLinks.map((link) => (
                  <button
                    key={link.url}
                    data-list-item
                    title={link.url}
                    onClick={() => {
                      void window.volplane
                        .openLink({ url: link.url })
                        .catch((error) => setError(errorMessage(error)))
                    }}
                  >
                    <strong>{link.label}</strong>
                    <span>{new URL(link.url).hostname}</span>
                  </button>
                ))}
                {focusedMessage.attachments.map((attachment) => (
                  <button
                    key={attachment.id}
                    data-list-item
                    onClick={() => {
                      resourceDestination.current = {
                        target: `[data-message="${focusedMessage.id}"] [data-preview="${attachment.id}"]`,
                        fallback: `[data-message="${focusedMessage.id}"] .message-header`
                      }
                      setResources(false)
                      setExpandedMessages((previous) => [
                        ...new Set([...previous, focusedMessage.id])
                      ])
                    }}
                  >
                    <strong>{attachment.filename}</strong>
                    {!connected && !attachment.downloaded && <span>Reconnect to load</span>}
                  </button>
                ))}
              </div>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <Dialog.Root open={palette} onOpenChange={setPalette}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay palette-overlay" />
          <Dialog.Content
            className="dialog command-dialog"
            aria-describedby={undefined}
            // A command chosen with Enter runs as from the keyboard, one clicked as from the pointer.
            onKeyDownCapture={(event) => {
              paletteKeyed.current = event.key === 'Enter'
            }}
            onPointerDownCapture={() => {
              paletteKeyed.current = false
            }}
            onKeyDown={(event) => {
              // Command-K closes the palette it opened.
              if (!event.nativeEvent.isComposing && command('palette').matches(event)) {
                event.preventDefault()
                setPalette(false)
              }
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              restoreDialogFocus()
            }}
          >
            <Palette label="Volplane commands" shouldFilter={false}>
              <Dialog.Title className="visually-hidden">Volplane commands</Dialog.Title>
              <Palette.Input
                placeholder="Search commands"
                aria-label="Find a command"
                value={paletteQuery}
                onValueChange={setPaletteQuery}
              />
              <Palette.List>
                <Palette.Empty>No matching commands</Palette.Empty>
                {(() => {
                  const listed = currentCommands.filter(
                    (c) => c.id !== 'palette' && !SCROLL_COMMAND_IDS.includes(c.id as CommandId)
                  )
                  const run = (c: UiCommand) => {
                    paletteRecents.current = rememberRecent(paletteRecents.current, c.id)
                    setPalette(false)
                    c.execute(paletteKeyed.current ? 'keyboard' : 'pointer')
                  }
                  const item = (c: UiCommand) => (
                    <Palette.Item
                      key={c.id}
                      value={c.id}
                      disabled={!c.enabled}
                      onSelect={() => run(c)}
                    >
                      <span>{c.label}</span>
                      <Kbd binding={c.binding} />
                    </Palette.Item>
                  )
                  const text = paletteQuery.trim()
                  if (!text) {
                    // The commands that can run now: the recent ones, the conversation's, the rest.
                    const groups = paletteGroups(listed, paletteRecents.current)
                    return groups.map((group) => (
                      <Palette.Group
                        key={group.heading}
                        heading={groups.length > 1 ? group.heading : undefined}
                      >
                        {group.items.map(item)}
                      </Palette.Group>
                    ))
                  }
                  // A query lists what can run first, then, dimmed and passed over by the arrows,
                  // what can't, so a missing command isn't a mystery. Search mail searches for it.
                  const search = listed.find((c) => c.id === 'search')
                  const matches = paletteMatches(
                    listed.filter((c) => c !== search),
                    text,
                    (c) => (c.id === 'archive' ? ['archive'] : undefined)
                  )
                  const searchRow = search && (
                    <Palette.Item
                      key="search-for"
                      value="search-for"
                      className="palette-search-for"
                      disabled={!search.enabled}
                      onSelect={() => {
                        // The registry's own check, as when Search mail runs.
                        if (!currentCommands.find((c) => c.id === 'search')?.enabled) return
                        paletteRecents.current = rememberRecent(paletteRecents.current, 'search')
                        setPalette(false)
                        searchFor(text)
                      }}
                    >
                      <span>
                        Search mail for “<span className="palette-query">{text}</span>”
                      </span>
                      <Kbd binding={search.binding} />
                    </Palette.Item>
                  )
                  return (
                    <>
                      {matches.enabled.map(item)}
                      {search?.enabled && searchRow}
                      {matches.disabled.map(item)}
                      {!search?.enabled && searchRow}
                    </>
                  )
                })()}
              </Palette.List>
            </Palette>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <FrameAnchor />
    </div>
  )
}

function DialogHeading({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="dialog-heading">
      <Dialog.Title>{title}</Dialog.Title>
      {children}
      <Dialog.Close className="icon-button" aria-label="Close" {...tip('Close', 'Esc')}>
        <CloseIcon />
      </Dialog.Close>
    </div>
  )
}

// Keep the filter local to the mounted sheet. Opening it again starts with every shortcut.
function ShortcutHelp({ commands, restoreFocus }: { commands: UiCommand[]; restoreFocus: () => void }) {
  const [query, setQuery] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const term = query.trim().toLowerCase()
  const sections = shortcutSections(commands.filter(({ label, binding, id }) =>
    label.toLowerCase().includes(term) ||
    (id === 'archive' && 'archive'.includes(term)) ||
    bindingLabel(binding).toLowerCase().split(' / ').includes(term)
  ))
  return (
    <Dialog.Content
      className="dialog shortcut-dialog"
      aria-describedby={undefined}
      onOpenAutoFocus={(event) => {
        event.preventDefault()
        input.current?.focus({ preventScroll: true })
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault()
        restoreFocus()
      }}
    >
      <DialogHeading title="Keyboard shortcuts">
        <input
          ref={input}
          className="dialog-input"
          aria-label="Filter shortcuts"
          placeholder="Filter shortcuts"
          spellCheck={false}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            if (list.current) list.current.scrollTop = 0
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
                event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
            const group = list.current
            if (!group) return
            const distances: Record<string, number> = {
              ArrowDown: 30,
              ArrowUp: -30,
              PageDown: group.clientHeight,
              PageUp: -group.clientHeight
            }
            const step = distances[event.key]
            if (step) {
              event.preventDefault()
              group.scrollTop += step
            }
          }}
        />
      </DialogHeading>
      <div className="shortcut-groups" ref={list}>
        {!sections.length && <p className="dialog-empty" role="status">No matching shortcuts</p>}
        <div className="shortcut-columns">
          {sections.map(({ group, entries }) => (
            <section key={group} aria-label={group}>
              <h3>{group}</h3>
              <div className="shortcut-list">
                {entries.map(({ id, label, binding }) => (
                  <div key={id}>
                    <span>{label}</span>
                    <span className="visually-hidden">{bindingLabel(binding)}</span>
                    <Kbd binding={binding} cap />
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </Dialog.Content>
  )
}

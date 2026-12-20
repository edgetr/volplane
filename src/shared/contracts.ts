import { scheduleRequests, Schedule } from './schedules'
import { z } from 'zod'
import { Account, AccountRemoval, AccountsView, accountRequests } from './accounts'
export { Account } from './accounts'
import { Id } from './id'
import { Settings } from './settings'
export { Id }
import { draftRequests, DraftView, type MailtoFields } from './drafts'
import { sendRequests, SendView } from './sends'
import { workflowRequests, WorkflowState } from './workflow'
import { ListWindow } from './lists'
import { aiRequests, aiResults, AiStatus } from './ai'
import { agentRequests, agentResults, AgentsViewSchema } from './agents'
import { updateRequests, updateResults, UpdateStatus } from './updates'
import {
  UI_COMMAND_IDS,
  READER_SHORTCUT_IDS,
  type ReaderShortcutId,
  type UiCommand
} from './commands'

export const UiCommandId = z.enum(UI_COMMAND_IDS)
export const CommandProjection = z
  .object({
    id: UiCommandId,
    label: z.string().min(1).max(100),
    binding: z.string().max(32),
    enabled: z.boolean()
  })
  .strict()
export const ReaderShortcut = z.enum(READER_SHORTCUT_IDS)

// Grants made before 2026-10-17 also hold gmail.readonly; new connections request gmail.modify alone.
export const READ_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly'
export const MODIFY_SCOPE = 'https://www.googleapis.com/auth/gmail.modify'
export const SCOPES = ['openid', 'email', 'profile', MODIFY_SCOPE] as const
export const PAGE_SIZE = 20
export { LIST_PAGE, LIST_MAX } from './lists'
export const Attachment = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/),
    filename: z.string().max(1024),
    mimeType: z.string().max(200),
    size: z.number().int().nonnegative(),
    contentId: z.string().max(1024).nullable(),
    // The part's Content-Location, which an HTML body may name instead of a cid: URL.
    contentLocation: z.string().max(1024).nullable().optional(),
    contentDisposition: z.enum(['inline', 'attachment']).nullable().optional(),
    // The charset its Content-Type declares, for reading a text file in its own encoding.
    charset: z.string().regex(/^[\w.:-]{1,40}$/).optional(),
    available: z.boolean(),
    // Set on a cached conversation read for the window: its bytes are on this Mac, so it opens
    // without Gmail. Never stored.
    downloaded: z.boolean().optional()
  })
  .strict()
export type Attachment = z.infer<typeof Attachment>
export const DeliveryAction = z.enum(['failed', 'delayed', 'delivered', 'relayed', 'expanded'])
export const DeliveryStatus = z.string().regex(/^[245]\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/)
const ReportMessageId = z.string().regex(/^<[^\s<>]+@[^\s<>]+>$/)
export const DeliveryRecipient = z
  .object({
    finalRecipient: z
      .object({
        addressType: z.string().regex(/^[!#$%&'*+\-/0-9=?A-Z^_`a-z{|}~]+$/),
        address: z
          .string()
          .min(1)
          .refine((value) => !/[\x00-\x1f\x7f]/.test(value))
      })
      .strict(),
    action: DeliveryAction,
    status: DeliveryStatus
  })
  .strict()
export type DeliveryRecipient = z.infer<typeof DeliveryRecipient>
const CurrentDeliveryReport = z
  .object({
    originalMessageId: ReportMessageId.optional(),
    recipients: z.array(DeliveryRecipient),
    incomplete: z.boolean()
  })
  .strict()
  .refine((value) => value.incomplete || value.recipients.length > 0)
// Old SQLite JSON lost recipient blocks. Preserve offline reading without
// advertising its recipient-free pair as a complete delivery result.
const LegacyDeliveryReport = z
  .object({
    originalMessageId: z.string().optional(),
    action: DeliveryAction,
    status: z.string()
  })
  .strict()
  .transform((value) => ({
    ...(ReportMessageId.safeParse(value.originalMessageId).success
      ? { originalMessageId: value.originalMessageId }
      : {}),
    recipients: [],
    incomplete: true
  }))
export const DeliveryReport = z.union([CurrentDeliveryReport, LegacyDeliveryReport])
export type DeliveryReport = z.infer<typeof DeliveryReport>
// A calendar invite read from a message's text/calendar part or .ics file: its first event. A
// time is a moment (UTC milliseconds, one a Date can hold) or, for an all-day event, a calendar
// date. `ics` is the calendar text itself, which Open in Calendar hands to the system's calendar app.
export const InviteTime = z.union([
  z.object({ at: z.number().int().min(-8.64e15).max(8.64e15) }).strict(),
  z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).strict()
])
export type InviteTime = z.infer<typeof InviteTime>
export const Invite = z
  .object({
    summary: z.string().max(1000),
    start: InviteTime,
    end: InviteTime.optional(),
    location: z.string().max(2000).optional(),
    organizer: z.string().max(1000).optional(),
    cancelled: z.literal(true).optional(),
    ics: z.string().max(1000000)
  })
  .strict()
export type Invite = z.infer<typeof Invite>
// A message carried inside another (a message/rfc822 part): its headers, body and invite, shown
// under the message as a forwarded block. `attachments` names its own parts in the outer message's
// list, which resolve its inline images.
export const ForwardedMessage = z
  .object({
    from: z.string(),
    to: z.string(),
    cc: z.string().optional(),
    date: z.string(),
    subject: z.string(),
    text: z.string(),
    html: z.string(),
    attachments: z.array(Attachment.shape.id).max(1000),
    invite: Invite.optional()
  })
  .strict()
export type ForwardedMessage = z.infer<typeof ForwardedMessage>
export const Message = z
  .object({
    id: Id,
    threadId: Id,
    from: z.string(),
    to: z.string(),
    cc: z.string().optional(),
    replyTo: z.string().optional(),
    rfcMessageId: z.string().optional(),
    references: z.string().optional(),
    inReplyTo: z.string().optional(),
    deliveryReport: DeliveryReport.optional(),
    subject: z.string(),
    date: z.number().int().nonnegative(),
    labels: z.array(z.string()),
    text: z.string(),
    preview: z.string().optional(),
    html: z.string(),
    attachments: z.array(Attachment),
    invite: Invite.optional(),
    forwarded: z.array(ForwardedMessage).max(50).optional(),
    // Why the body can't be shown whole: it is encrypted, or a body part is over the size limit.
    notice: z.enum(['encrypted', 'tooLarge']).optional(),
    // The List-Unsubscribe header (RFC 2369) and List-Unsubscribe-Post (RFC 8058) as Gmail gives
    // them, read with the list details too.
    unsubscribe: z
      .object({ list: z.string().min(1).max(2000), post: z.string().min(1).max(200).optional() })
      .strict()
      .optional(),
    // Mail sent to a list or by a machine: it carries List-Id, Precedence bulk, list or junk, or an
    // Auto-Submitted other than "no" (RFC 2919, RFC 3834). Read with the list details too.
    bulk: z.literal(true).optional(),
    // Whether Gmail's own Authentication-Results says the From domain passed or failed DMARC; absent
    // when Gmail didn't say (or the message was cached before this was kept).
    dmarc: z.enum(['pass', 'fail']).optional(),
    // Only the list details are downloaded (headers, labels and the snippet as `preview`): the
    // body, its files, invite and forwarded messages come with the first full read. `attachments`
    // says whether the message probably carries files (a multipart/mixed message).
    partial: z.object({ attachments: z.boolean() }).strict().optional()
  })
  .strict()
export type Message = z.infer<typeof Message>
// Whether a message carries files, or (its body not downloaded yet) probably does.
export const hasFiles = (message: Pick<Message, 'attachments' | 'partial'>) =>
  message.partial ? message.partial.attachments : message.attachments.length > 0
export const Thread = z.object({ id: Id, messages: z.array(Message).min(1) }).strict()
export type Thread = z.infer<typeof Thread>
export const Row = z
  .object({
    id: Id,
    from: z.string(),
    subject: z.string(),
    snippet: z.string(),
    date: z.number(),
    unread: z.boolean(),
    count: z.number().int(),
    attachment: z.boolean(),
    labels: z.array(z.string()).default([])
  })
  .strict()
export type Row = z.infer<typeof Row>
export const Status = z
  .object({
    connection: z.enum(['setup', 'disconnected', 'connecting', 'connected', 'expired', 'error']),
    account: Account.nullable(),
    configured: z.boolean(),
    sync: z.enum(['idle', 'syncing', 'offline', 'error']),
    notice: z.string().nullable(),
    lastSync: z.number().nullable(),
    hasMore: z.boolean(),
    cachedCount: z.number().int().nonnegative(),
    canModify: z.boolean().default(false),
    // Conversations sync skipped and retries with backoff: Gmail returned them unreadable, or
    // did not answer them on two passes in a row. Zero unless connected, since only a connected
    // account retries.
    skipped: z.number().int().nonnegative().optional(),
    // The mail cache's revision: it moves with every commit that changed mail (a sync pass, the
    // background download, a search or thread read, a settled action) and not with a sync that
    // changed nothing. Opaque, and restarts with the app.
    revision: z.number().int().nonnegative().optional(),
    // The background download of list details (the Inbox and the last 12 months) while it runs:
    // conversations gone through and Gmail's estimate of all of them.
    backfill: z
      .object({ done: z.number().int().nonnegative(), total: z.number().int().nonnegative() })
      .strict()
      .nullable()
      .optional(),
    // The account's latest Clean start, while it runs and after, for its progress and Undo.
    clean: z.lazy(() => CleanStart).nullable().optional(),
    // Conversations with a reminder still to come or missed (Overdue): the navigation lists
    // Reminders while there are any.
    reminders: z.number().int().nonnegative().optional(),
    // The one-time compaction of a cache an earlier build stored (Volplane 1.1), while it runs:
    // messages moved over and all of them. Null once done; the same on every account's status.
    compaction: z
      .object({ done: z.number().int().nonnegative(), total: z.number().int().nonnegative() })
      .strict()
      .nullable()
      .optional(),
    // Moves with every timer saved or changed state (a snooze set, returned or missed while the
    // computer slept, a reminder due): what lists hide or mark can change with no mail changed.
    // Opaque, and restarts with the app.
    schedules: z.number().int().nonnegative().optional()
  })
  .strict()
export type Status = z.infer<typeof Status>
// The rows of a list view a window asked for (`ListWindow`), newest first: `total` is how many the
// cache holds for the view, `rest` that the cache holds rows after these, and `more` that Gmail
// may hold older ones not downloaded yet.
export const Snapshot = z
  .object({
    status: Status,
    rows: z.array(Row),
    total: z.number().int().nonnegative().optional(),
    rest: z.boolean().optional(),
    more: z.boolean().optional(),
    // The Reminders view: when each listed conversation's reminder is due (null: Someday), and
    // whether it was missed.
    due: z
      .record(Id, z.object({ at: z.number().nullable(), overdue: z.boolean() }).strict())
      .optional()
  })
  .strict()
export type Snapshot = z.infer<typeof Snapshot>
// The views listed from the cache beside the Inbox, each scrolling on with its own Gmail listing:
// Trash, Spam, Starred, and Done (conversations the user is done with: out of the Inbox, Trash and
// Spam, with mail the user received), and Reminders (conversations with a reminder still to come
// or missed, local timers, so listed from the cache alone).
export const MailboxView = z.enum(['TRASH', 'SPAM', 'STARRED', 'DONE', 'REMINDERS'])
export type MailboxView = z.infer<typeof MailboxView>
// All inboxes: the Inbox rows of every saved account, merged newest first (then by conversation
// ID), each with its account. `rest` and `total` are as for one Inbox, over all of them.
export const AccountRow = Row.extend({ accountId: Id }).strict()
export type AccountRow = z.infer<typeof AccountRow>
export const AllInboxes = z
  .object({
    rows: z.array(AccountRow),
    total: z.number().int().nonnegative(),
    rest: z.boolean()
  })
  .strict()
export type AllInboxes = z.infer<typeof AllInboxes>
export const SearchSource = z.enum(['gmail', 'cache'])
export const SearchResult = z
  .object({
    accountId: Id,
    requestId: Id,
    query: z.string(),
    source: SearchSource,
    rows: z.array(Row),
    messageIds: z.array(Id),
    nextPageToken: Id.nullable(),
    cachedMessages: z.number().int().nonnegative(),
    partialCache: z.literal(true)
  })
  .strict()
export type SearchResult = z.infer<typeof SearchResult>
const Resource = z
  .object({
    accountId: Id,
    threadId: Id,
    messageId: Id,
    attachmentId: Attachment.shape.id
  })
  .strict()
export const AttachmentPreview = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('image'),
      content: z.string().max(14000000),
      mimeType: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml']),
      // The size it is laid out at, in pixels, when its header says (orientation applied).
      width: z.number().int().positive().max(100000).optional(),
      height: z.number().int().positive().max(100000).optional(),
      // Dark marks on a transparent ground (a logo for a white page): the dark reader gives it a
      // light backdrop where the page went dark.
      darkOnClear: z.literal(true).optional()
    })
    .strict(),
  z.object({ kind: z.literal('pdf'), content: z.string().max(14000000) }).strict(),
  z.object({ kind: z.literal('pdf-document'), content: z.string().max(66666668) }).strict(),
  z.object({ kind: z.literal('text'), content: z.string().max(1000000) }).strict(),
  z.object({ kind: z.literal('unavailable'), content: z.string() }).strict()
])
export type AttachmentPreview = z.infer<typeof AttachmentPreview>
// A remote image a shown message names, as main fetched it (src/main/mail/remote-images.ts):
// its bytes and the size its header gives, a tracker that was never requested (or a pixel that
// decoded to 2×2 or less), or one that didn't load (`retry` while it may load later).
const RemoteUrl = z.string().min(1).max(4096)
const HexColor = z.string().regex(/^#[0-9a-f]{6}([0-9a-f]{2})?$/)
// Computed gradients (a background's layers) as the measuring window and the dark reader write them:
// gradient functions of numbers, keywords and colours, nothing that loads or closes a rule.
const Gradients = z
  .string()
  .max(4000)
  .regex(/^[\w\s.,%()#+\-/]*$/)
  .refine((value) => /gradient\(/.test(value) && !/url\(|image-set|element\(|expression/i.test(value))
export const RemoteImage = z.discriminatedUnion('status', [
  z
    .object({
      url: RemoteUrl,
      status: z.literal('loaded'),
      mimeType: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml']),
      content: z.string().max(14000000),
      width: z.number().int().positive().max(100000).optional(),
      height: z.number().int().positive().max(100000).optional(),
      darkOnClear: z.literal(true).optional()
    })
    .strict(),
  z.object({ url: RemoteUrl, status: z.literal('blocked') }).strict(),
  z.object({ url: RemoteUrl, status: z.literal('failed'), retry: z.boolean() }).strict()
])
export type RemoteImage = z.infer<typeof RemoteImage>
// A sender's brand logo (src/main/mail/logos.ts), by the domain of its From address: its BIMI
// logo (SVG), or a bulk sender's own icon. Shown only as an <img> data URL.
// How long a domain's logo (or that it has none) is kept before it is looked up again.
export const SENDER_LOGO_DAYS = 7
export const SenderDomain = z.string().min(3).max(253).regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/)
export const SenderLogo = z
  .object({
    domain: SenderDomain,
    mimeType: z.enum(['image/svg+xml', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/x-icon']),
    content: z.string().max(300000)
  })
  .strict()
export type SenderLogo = z.infer<typeof SenderLogo>
export const Label = z
  .object({ id: Id, name: z.string().min(1).max(225), type: z.enum(['system', 'user']) })
  .strict()
export type Label = z.infer<typeof Label>
export const MailAction = z.enum([
  'archive',
  'inbox',
  'read',
  'unread',
  'star',
  'unstar',
  'trash',
  'restore',
  'spam',
  'notSpam',
  'applyLabel',
  'removeLabel',
  'move'
])
export type MailAction = z.infer<typeof MailAction>
export const LabelDelta = z.object({ add: z.array(Id), remove: z.array(Id) }).strict()
export type LabelDelta = z.infer<typeof LabelDelta>
export const OperationItem = z
  .object({
    threadId: Id,
    messageId: Id,
    before: z.array(Id),
    delta: LabelDelta,
    state: z.enum([
      'queued',
      'submitting',
      'uncertain',
      'confirmed',
      'reconciled',
      'failed',
      'cancelled'
    ]),
    confirmedHistory: z.string().nullable(),
    preflightHistory: z.string().min(1).optional(),
    confirmedResponse: z.literal(true).optional(),
    error: z.string().nullable(),
    undoable: z.boolean(),
    // On an Undo's compensation: labels it left as they are because they changed since the action.
    preserved: z.array(Id).optional()
  })
  .strict()
export type OperationItem = z.infer<typeof OperationItem>
export const MailOperation = z
  .object({
    id: Id,
    accountId: Id,
    action: MailAction,
    labelId: Id.nullable(),
    createdAt: z.number(),
    state: z.enum(['queued', 'submitting', 'uncertain', 'confirmed', 'reconciled', 'cancelled']),
    inboxThreadIds: z.array(Id),
    items: z.array(OperationItem).min(1).max(200),
    undoneBy: Id.nullable(),
    undoOf: Id.nullable(),
    // A preview is never replayed. Only explicit offline confirmation sets this.
    replayOnReconnect: z.boolean().optional(),
    queuedHistory: z.string().nullable().optional(),
    // One batch of a bulk action, in the order it ran; Undo of any batch reverts the whole group.
    group: z.object({ id: Id, index: z.number().int().min(0).max(99) }).strict().optional(),
    // A read the window made because a conversation stayed on screen beside the list, not an
    // action of the user's: it is never the action Undo, the toast or the action history are
    // about, also after the window opens again. Journals from before it have no such reads.
    silent: z.boolean().optional(),
    // A change Volplane made on its own (automatic cleanup), not the user's: Z never steps back
    // through it, and no toast or action history is about it. Its own Undo is in Settings.
    automatic: z.boolean().optional()
  })
  .strict()
export type MailOperation = z.infer<typeof MailOperation>
// A batch of a Clean start run, or of its Undo: one `messages.batchModify` of up to 1,000
// messages, journaled like any operation (src/main/mail/operations.ts, `sweepNext`).
export const CleanBatch = MailOperation.extend({
  items: z.array(OperationItem).min(1).max(1000),
  group: z.object({ id: Id, index: z.number().int().min(0) }).strict().optional()
}).strict()
// Clean start: every Inbox conversation older than a day, archived in batches (src/main/mail/clean.ts).
// `state`: running, waiting for Gmail (offline, signed out; it goes on after the next sync),
// stopped by a batch that failed (Resume goes on), cancelled, or done. Counts are conversations:
// archived (all their messages), failed (need review), and of the archived, undone and kept (Undo
// left them as a later change made them). `undo` follows the same states.
const Count = z.number().int().nonnegative()
export const CleanStart = z
  .object({
    id: Id,
    accountId: Id,
    // The start of the chosen day, in this computer's zone: conversations whose Inbox mail is all
    // older than it.
    before: z.number().int(),
    createdAt: z.number().int(),
    conversations: Count,
    messages: Count,
    archived: Count,
    failed: Count,
    state: z.enum(['running', 'waiting', 'stopped', 'cancelled', 'done']),
    undo: z.enum(['none', 'running', 'waiting', 'stopped', 'done']),
    undone: Count,
    kept: Count,
    // Of the archived conversations, those Undo hasn't given back yet (Gmail failed it, or it
    // stopped before them), none kept: Undo again reaches them.
    left: Count.default(0),
    error: z.string().max(1000).nullable()
  })
  .strict()
export type CleanStart = z.infer<typeof CleanStart>
// What a bulk action did, by conversation: applied (every message changed), failed (anything
// failed, uncertain or left unsubmitted partway), unsubmitted (nothing sent: batches after a stop,
// and the batch that could not be prepared), queued (waiting for Gmail to reconnect) and missing
// (no longer downloaded). They add up to `conversations`. `error` says why it stopped.
// Undo answers in the same shape for the whole action it undid, with the compensations it ran:
// applied is undone, failed needs review, unsubmitted is not undone yet (Undo again reaches it).
export const MailBulk = z
  .object({
    group: Id,
    operations: z.array(MailOperation).max(100),
    conversations: z.number().int().nonnegative(),
    applied: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    unsubmitted: z.number().int().nonnegative(),
    queued: z.number().int().nonnegative(),
    missing: z.number().int().nonnegative(),
    error: z.string().nullable()
  })
  .strict()
export type MailBulk = z.infer<typeof MailBulk>
const Empty = z.object({}).strict()
export const requests = {
  ...accountRequests,
  ...aiRequests,
  ...agentRequests,
  // Only a stored send card authorizes these exact-send controls. No target account,
  // draft or send ID is accepted from the window.
  aiSend: z.object({
    accountId: Id,
    chat: z.string().uuid(),
    turn: z.string().uuid(),
    proposal: Id,
    action: z.enum(['status', 'undo', 'check', 'retry']),
    possibleDuplicate: z.literal(true).optional()
  }).strict().refine((input) => input.action !== 'retry' || input.possibleDuplicate === true),
  ...updateRequests,
  settings: z.object({}).strict(),
  saveSettings: Settings.extend({ changeOpenAtLogin: z.boolean().optional() }),
  testNotification: z.object({}).strict(),
  diskEncryption: z.object({}).strict(),
  openFileVault: z.object({}).strict(),
  printMessages: z
    .object({ accountId: Id, threadId: Id, messageIds: z.array(Id).min(1).max(200), pdf: z.boolean() })
    .strict(),
  identities: z.object({ accountId: Id }).strict(),
  // `dark`: the reader shows the document in the dark theme; `colors`: return the dark reader's
  // colours for it, given what its markup declares (`declared`).
  measureMessage: z
    .object({
      html: z.string().max(4000000),
      width: z.number().int().min(160).max(4000),
      dark: z.boolean().optional(),
      colors: z.boolean().optional(),
      declared: z.object({ scheme: z.boolean(), media: z.boolean(), mediaBackground: z.boolean() }).strict().optional(),
      // Images already answered: each loaded one's number and natural size, and the numbers of
      // backgrounds that won't paint (refused, discarded as trackers, SVG).
      sizes: z
        .array(z.tuple([z.number().int().min(0).max(999), z.number().int().min(1).max(100000), z.number().int().min(1).max(100000)]))
        .max(1000)
        .optional(),
      refused: z.array(z.number().int().min(0).max(999)).max(1000).optional(),
      // The body scrolls in its frame: laid out with the frame's scrollbar in place.
      scroll: z.boolean().optional(),
      // The message the body is of: main keeps what it measures for it (src/main/layouts.ts) and
      // answers the same measurement from there, also after a restart.
      // `layer`: the name the reader gave its own cascade layer, new for each body it builds, which
      // the key reads as one fixed name so the same body measured again matches.
      layout: z.object({ account: Id, message: Id, layer: z.string().regex(/^vp[0-9a-f]{16}$/).optional() }).strict().optional()
    })
    .strict(),
  // Whether the window may prepare this mail HTML (a body, a forwarded message's, a draft's):
  // main has it prepared first in a window it can stop (src/main/probe.ts). Longer than a body
  // part main downloads (PROBE_LIMIT in html-size.ts), it is never asked about and shows as text.
  probeBody: z.object({ html: z.string().min(1).max(5_000_000) }).strict(),
  // Opens a message's calendar invite in the system's calendar app, or its `forwarded`th forwarded
  // message's.
  openInvite: z
    .object({ accountId: Id, threadId: Id, messageId: Id, forwarded: z.number().int().min(0).max(49).optional() })
    .strict(),
  ...scheduleRequests,
  ...workflowRequests,
  publishCommands: z.object({ commands: z.array(CommandProjection).max(100) }).strict(),
  ...sendRequests,
  ...draftRequests,
  // The Inbox's rows a window asks for (`ListWindow`), and Trash's, Spam's, Starred's or Done's.
  snapshot: z.object(ListWindow).strict(),
  // All inboxes' rows a window asks for (`ListWindow`), from the main window only.
  allInboxes: z.object(ListWindow).strict(),
  mailbox: z.object({ accountId: Id, view: MailboxView, ...ListWindow }).strict(),
  connect: Empty,
  cancel: Empty,
  refresh: Empty,
  // A list scrolled past the conversations downloaded: the next older ones from Gmail.
  loadOlder: z.object({ accountId: Id, view: z.union([z.literal('INBOX'), MailboxView]) }).strict(),
  // A listed view opened or refreshed: its Gmail listing starts over from the newest page, so mail
  // that arrived since Gmail last confirmed its end is found.
  rearmOlder: z.object({ accountId: Id, view: MailboxView }).strict(),
  // Conversations the window may open next (around the selected row): their bodies are
  // downloaded in the background.
  prefetch: z.object({ accountId: Id, threadIds: z.array(Id).max(12) }).strict(),
  thread: z.object({ id: Id }).strict(),
  // The labels of a downloaded conversation's messages, for the reader after an action: its bodies
  // don't cross again for a change that is only labels.
  threadLabels: z.object({ id: Id }).strict(),
  refreshThread: z.object({ accountId: Id, id: Id }).strict(),
  search: z
    .object({
      accountId: Id,
      requestId: Id,
      query: z.string().trim().min(1).max(500),
      source: SearchSource,
      pageToken: Id.optional()
    })
    .strict(),
  cancelSearch: z.object({ accountId: Id, requestId: Id }).strict(),
  previewAttachment: Resource.extend({ document: z.boolean().optional() }).strict(),
  // The remote images of a cached message that the window shows, named as its body writes them;
  // main fetches only those the message's own bodies name.
  remoteImages: z
    // `cached`: only what main's cache holds, with no request.
    .object({ accountId: Id, threadId: Id, messageId: Id, urls: z.array(RemoteUrl).max(300), cached: z.boolean().optional() })
    .strict(),
  downloadAttachment: Resource,
  labels: z.object({ accountId: Id }).strict(),
  createLabel: z.object({ accountId: Id, name: z.string().trim().min(1).max(225) }).strict(),
  prepareAction: z
    .object({
      accountId: Id,
      threadIds: z.array(Id).min(1).max(20),
      action: MailAction,
      labelId: Id.optional(),
      // A read the window makes by itself (see MailOperation.silent); kept for reads only.
      silent: z.boolean().optional()
    })
    .strict(),
  executeAction: z.object({ accountId: Id, id: Id }).strict(),
  // An action on several conversations, run by main in journaled batches (see operations.ts).
  bulkAction: z
    .object({
      accountId: Id,
      threadIds: z.array(Id).min(1).max(100),
      action: MailAction,
      labelId: Id.optional()
    })
    .strict(),
  cancelAction: z.object({ accountId: Id, id: Id }).strict(),
  // Clean start: count what a day's cut-off would archive (`before`, the start of that day),
  // archive what that count listed (`token`), and cancel, resume or undo a run.
  cleanPreview: z.object({ accountId: Id, before: z.number().int().min(0) }).strict(),
  cleanStart: z.object({ accountId: Id, token: Id }).strict(),
  cleanControl: z.object({ accountId: Id, id: Id, action: z.enum(['cancel', 'resume', 'undo']) }).strict(),
  reconcileAction: z.object({ accountId: Id, id: Id }).strict(),
  undoAction: z.object({ accountId: Id, id: Id }).strict(),
  operations: z.object({ accountId: Id }).strict(),
  retryAction: z.object({ accountId: Id, id: Id, labelId: Id.optional() }).strict(),
  // The brand logos of senders a window shows: for each conversation's newest message, or for a
  // message of it. Main decides from the cached message whether a logo may be looked up at all.
  senderLogos: z
    .object({
      accountId: Id,
      items: z.array(z.object({ threadId: Id, messageId: Id.optional() }).strict()).min(1).max(100)
    })
    .strict(),
  // The Inbox's conversations waiting on the user's reply (the Inbox's "Waiting on you" line): the
  // account on screen's, or with `all` every account's.
  waiting: z.object({ all: z.boolean().optional() }).strict(),
  // Unsubscribes from the list a cached message came from (its List-Unsubscribe header): one-click
  // through main, a mailto: in a new message, or the link in the browser.
  unsubscribe: z.object({ accountId: Id, threadId: Id, messageId: Id }).strict(),
  // Which of these senders the user unsubscribed from in this account.
  unsubscribed: z.object({ accountId: Id, addresses: z.array(z.email().max(320)).max(100) }).strict(),
  openLink: z
    .object({
      url: z
        .string()
        .url()
        .max(4096)
        .refine((v) => ['https:', 'http:', 'mailto:'].includes(new URL(v).protocol))
    })
    .strict()
}
export const results = {
  accounts: AccountsView,
  importGoogleClient: z.object({ handle: z.uuid(), project: z.string().optional() }).strict().nullable(),
  forgetGoogleClient: z.null(),
  connectAccount: Snapshot,
  cancelAccountConnection: z.null(),
  selectAccount: Snapshot,
  renameAccount: Account,
  accountRemoval: AccountRemoval,
  // The snapshot of the account on screen once the account is gone: the next account's, or the
  // empty one (the sign-in screen) when it was the last.
  removeAccount: Snapshot,
  choosePhoto: AccountsView,
  resetPhoto: AccountsView,
  ...aiResults,
  ...agentResults,
  aiSend: SendView,
  ...updateResults,
  settings: Settings,
  saveSettings: Settings,
  testNotification: z.object({ shown: z.boolean(), error: z.string().max(300).nullable() }).strict(),
  diskEncryption: z.object({ state: z.enum(['on', 'off', 'unknown']) }).strict(),
  openFileVault: z.null(),
  printMessages: z.object({ saved: z.boolean() }).strict(),
  // `fit` is the zoom (at most 1) that fits the body's natural width into the frame, and the
  // height is measured at it; `wide` says the body is still wider at the smallest zoom, and
  // `scroll` that it is taller than a frame may be, so it scrolls in one instead.
  // `images`: the remote image references (the document's own numbering) Chromium draws, seen
  // and not pixel-sized; `partial` when the pass ran out of time before looking at all of them.
  // `colors`: each marked element's colours where the dark reader changes them, and the images on
  // ground it darkened.
  measureMessage: z
    .object({
      height: z.number().int().positive(),
      fit: z.number().positive().max(1).default(1),
      wide: z.boolean().default(false),
      scroll: z.boolean().default(false),
      images: z.array(z.number().int().min(0).max(999)).max(1000).default([]),
      // Loaded images that, placed at their own size, paint 2×2 or less: trackers, for this message.
      trackers: z.array(z.number().int().min(0).max(999)).max(1000).default([]),
      partial: z.boolean().default(false),
      // Each marked element's background naming numbered images, as layers: an image's number (with
      // the density of the image-set() candidate the reader chose, where not 1x), a gradient, or none.
      paints: z
        .array(
          z
            .object({
              id: z.number().int().min(0).max(100000),
              layers: z
                .array(
                  z.union([
                    z.number().int().min(0).max(999),
                    z.tuple([z.number().int().min(0).max(999), z.number().positive().max(100)]),
                    z.literal('none'),
                    Gradients
                  ])
                )
                .min(1)
                .max(20)
            })
            .strict()
        )
        .max(2000)
        .default([]),
      colors: z
        .object({
          mode: z.enum(['plain', 'designed', 'native']),
          groups: z
            .array(
              z
                .object({
                  ids: z.array(z.number().int().min(0).max(100000)).min(1).max(20001),
                  // On the elements' ::before (1) or ::after (2).
                  pseudo: z.union([z.literal(1), z.literal(2)]).optional(),
                  // Text colour, and the fill it is drawn with.
                  color: HexColor.optional(),
                  stroke: HexColor.optional(),
                  background: HexColor.optional(),
                  gradient: Gradients.optional(),
                  borders: z.array(HexColor.nullable()).length(4).optional()
                })
                .strict()
            )
            // One per marked element and pseudo-element at most.
            .max(60006),
          darkened: z.array(z.number().int().min(0).max(100000)).max(20002)
        })
        .strict()
        .nullable()
        .default(null)
    })
    .strict(),
  openInvite: z.null(),
  identities: z
    .array(z.object({ email: z.email(), name: z.string().max(200), primary: z.boolean() }).strict())
    .max(50),
  // `ok`: preparing it finished within the time limit; `heavy`: it didn't, or took the window down.
  probeBody: z.enum(['ok', 'heavy']),
  bindReader: z.object({ token: z.string().uuid(), name: z.string().max(100) }).strict(),
  releaseReader: z.null(),
  workflow: z
    .object({
      state: WorkflowState,
      // Each split's first page; the split asked for, the rows its window asked for (`rest`: the
      // cache holds rows after them).
      splits: z.array(
        z
          .object({ id: Id, rows: z.array(Row), count: z.number(), unread: z.number(), rest: z.boolean().optional() })
          .strict()
      ),
      cachedInboxThreads: z.number(),
      cachedMessages: z.number(),
      coverage: z.literal('downloaded_inbox'),
      overlap: z.literal(true)
    })
    .strict(),
  saveAutomation: WorkflowState,
  saveSplits: WorkflowState,
  correctSplit: WorkflowState,
  forgetNoiseFeedback: z.object({ state: WorkflowState, token: z.string().uuid() }).strict(),
  restoreNoiseFeedback: WorkflowState,
  assignSplit: WorkflowState,
  saveContent: WorkflowState,
  deleteContent: WorkflowState,
  contentFromDraft: WorkflowState,
  selectSignature: WorkflowState,
  insertContent: DraftView,
  contactContext: z
    .object({
      address: z.email(),
      names: z.array(z.string()),
      threads: z.array(Row),
      cachedMessages: z.number(),
      provenance: z.literal('downloaded_headers')
    })
    .strict(),
  copyContact: z.null(),
  publishCommands: z.null(),
  schedules: z.array(Schedule),
  saveSchedule: Schedule,
  cancelSchedule: Schedule,
  resumeSchedule: Schedule,
  sends: z.array(SendView),
  queueSend: SendView,
  cancelSend: SendView,
  reconcileSend: SendView,
  retrySend: SendView,
  includeDraftAttachments: DraftView,
  showDraft: DraftView,
  releaseComposer: z.null(),
  ackComposerClose: z.null(),
  cancelComposerClose: z.null(),
  holdInput: z.null(),
  flushedInput: z.null(),
  droppedInput: z.null(),
  drafts: z.array(DraftView),
  adoptDrafts: z.array(DraftView),
  draft: DraftView,
  createDraft: DraftView,
  saveDraft: DraftView,
  uploadDraft: DraftView,
  checkDraft: DraftView,
  cancelDraftDiscard: z.null(),
  prepareDraftDiscard: z.object({ permit: z.string().uuid(), dueAt: z.number() }).strict(),
  discardDraft: DraftView,
  resolveDraft: DraftView,
  exportDraftRecovery: z.object({ saved: z.boolean(), filename: z.string().nullable() }).strict(),
  recoverDraftEdit: DraftView,
  attachDraft: DraftView,
  inlineDraft: DraftView,
  dropDraft: DraftView,
  popoutDraft: z.null(),
  popinDraft: z.null(),
  contacts: z.array(z.string()),
  snapshot: Snapshot,
  allInboxes: AllInboxes,
  mailbox: Snapshot,
  connect: Status,
  cancel: Status,
  refresh: Snapshot,
  loadOlder: z.object({ added: z.number().int().nonnegative(), more: z.boolean() }).strict(),
  rearmOlder: z.null(),
  prefetch: z.null(),
  thread: Thread,
  threadLabels: z
    .object({ id: Id, messages: z.array(z.object({ id: Id, labels: z.array(z.string()) }).strict()) })
    .strict(),
  refreshThread: Thread,
  search: SearchResult,
  cancelSearch: z.null(),
  previewAttachment: AttachmentPreview,
  remoteImages: z.object({ images: z.array(RemoteImage).max(300) }).strict(),
  downloadAttachment: z.object({ saved: z.boolean(), filename: z.string().nullable() }).strict(),
  labels: z.array(Label),
  createLabel: Label,
  prepareAction: MailOperation,
  executeAction: MailOperation,
  bulkAction: MailBulk,
  cancelAction: MailOperation,
  cleanPreview: z
    .object({ token: Id, before: z.number().int(), conversations: Count, messages: Count })
    .strict(),
  cleanStart: CleanStart,
  cleanControl: CleanStart,
  reconcileAction: MailOperation,
  undoAction: MailBulk,
  operations: z.array(MailOperation),
  retryAction: MailOperation,
  senderLogos: z
    .object({
      // The sender domain whose logo each item shows; null when it shows none. `pending`: its domain
      // isn't decided yet (offline, or still being looked up), so the window asks again later.
      items: z
        .array(
          z
            .object({ threadId: Id, messageId: Id.optional(), domain: SenderDomain.nullable(), pending: z.literal(true).optional() })
            .strict()
        )
        .max(100),
      logos: z.array(SenderLogo).max(100)
    })
    .strict(),
  waiting: z
    .object({
      // The newest first; `total` counts them all.
      rows: z.array(AccountRow).max(200),
      total: z.number().int().nonnegative()
    })
    .strict(),
  unsubscribe: z.discriminatedUnion('result', [
    z.object({ result: z.literal('unsubscribed') }).strict(),
    z.object({ result: z.literal('failed'), message: z.string().max(200) }).strict(),
    z.object({ result: z.literal('mailto') }).strict(),
    z.object({ result: z.literal('browser') }).strict()
  ]),
  unsubscribed: z.object({ addresses: z.array(z.string().max(320)).max(100) }).strict(),
  openLink: z.null()
}
export type Method = keyof typeof requests
export type Request<M extends Method> = z.infer<(typeof requests)[M]>
export type Result<M extends Method> = z.infer<(typeof results)[M]>
export const Failure = z
  .object({
    code: z.enum([
      'invalid',
      'unauthorized',
      'expired',
      'offline',
      'provider',
      'cancelled',
      'setup',
      'busy',
      'uncertain'
    ]),
    message: z.string()
  })
  .strict()
export type Failure = z.infer<typeof Failure>
export function envelope<M extends Method>(method: M) {
  return z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), value: results[method] }).strict(),
    z.object({ ok: z.literal(false), error: Failure }).strict()
  ])
}
export type Bridge = { [M in Exclude<Method, 'importGoogleClient'>]: (input: Request<M>) => Promise<Result<M>> } & {
  importGoogleClient: (file?: File) => Promise<Result<'importGoogleClient'>>
  onAccounts: (callback: (accounts: import('./accounts').AccountsView) => void) => () => void
  onOpenAccountThread: (callback: (key: { accountId: string; id: string }) => void) => () => void
  onOpenAccountDraft: (callback: (key: { accountId: string; id: string }) => void) => () => void
  // A coding task's notification was clicked: its chat opens in Ask AI.
  onOpenAiChat: (callback: (key: { accountId: string; id: string }) => void) => () => void
  onAiStatus: (callback: (status: z.infer<typeof AiStatus>) => void) => () => void
  onAgents: (callback: (view: z.infer<typeof AgentsViewSchema>) => void) => () => void
  onMenuCommand: (callback: (id: UiCommand['id']) => void) => () => void
  onDraft: (callback: (draft: z.infer<typeof DraftView>) => void) => () => void
  onComposerCloseCancelled: (callback: (id: string) => void) => () => void
  onCloseDraft: (callback: (request: { id: string; token: string }) => void) => () => void
  // A native close or quit asks the window to save its typed reply text (answered by flushedInput),
  // to drop the text it reported unsaved once the user chose Discard (answered by droppedInput),
  // and tells it when that close was cancelled.
  onFlushInput: (callback: (token: string) => void) => () => void
  onDiscardInput: (callback: (token: string) => void) => () => void
  onInputResumed: (callback: () => void) => () => void
  onOpenDraft: (callback: (id: string) => void) => () => void
  // A mailto link followed in Volplane opens a new message with the fields main parsed from it.
  onCompose: (callback: (fields: MailtoFields) => void) => () => void
  onOpenThread: (callback: (id: string) => void) => () => void
  onStatus: (callback: (status: Status) => void) => () => void
  // Saved settings, whichever window or menu changed them (View → Zoom).
  onSettings: (callback: (settings: Settings) => void) => () => void
  // Volplane's own update: found, downloading, ready to install (src/main/updates.ts).
  onUpdate: (callback: (status: UpdateStatus) => void) => () => void
  // A key pressed in a message body; `repeat` while it is held.
  onReaderShortcut: (callback: (id: ReaderShortcutId, repeat: boolean) => void) => () => void
}

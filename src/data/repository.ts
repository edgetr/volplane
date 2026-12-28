import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { DeliverySettings, noDeliveries, Parcel, Receipt } from '../shared/deliveries'
import { Draft, type DraftFields, type DraftFile } from '../shared/drafts'
import { SendOperation } from '../shared/sends'
import { Schedule } from '../shared/schedules'
import { chmodSync, statfsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'
import { Account, Thread, Message, MailOperation, CleanBatch, CleanStart, hasFiles, type LabelDelta, type MailboxView, type Row } from '../shared/contracts'
import { LIST_MAX, LIST_PAGE, type ListWindow, type RowKey } from '../shared/lists'
import { headerAddresses, wholeAddress, type SearchQuery } from '../shared/search'
import { plainSnippet, visibleText } from '../shared/text'
import {
  WorkflowState,
  defaultWorkflow,
  untouchedStarredSplit,
  type WorkflowContent
} from '../shared/workflow'
import { AiChatItem, AiProposalEvent, AiTurnRecord } from '../shared/ai'
import { parseDraftAddresses } from '../shared/drafts'
import {
  DICTIONARY_SAMPLES,
  columnsMessage,
  compressBody,
  decompressBody,
  evicted,
  messageColumns,
  trainDictionary,
  type StoredColumns
} from './bodies'

const REMOTE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml'] as const
// A remote image as the cache holds it (src/main/mail/remote-images.ts).
export type CachedImage =
  | {
      status: 'loaded'
      mimeType: (typeof REMOTE_TYPES)[number]
      bytes: Buffer
      width?: number
      height?: number
      // Dark marks on a transparent ground; unknown for an image cached before it was asked.
      darkOnClear?: boolean
    }
  | { status: 'blocked' }
  | { status: 'failed' }
// Remote images kept over every account: at most this many bytes and rows, and none not shown for
// REMOTE_IMAGE_DAYS (the reader asks main again when a body shows one).
export const REMOTE_IMAGE_CACHE = 64_000_000
export const REMOTE_IMAGE_DAYS = 60
// The sender domains whose logo (or its absence) the cache keeps.
export const SENDER_LOGOS = 5000
// Bodies the probe window passed (src/main/probe.ts): at most this many, none unused for as long as
// remote images are kept.
export const PROBE_PASSES = 20_000
export const REMOTE_IMAGE_ROWS = 20_000
// Downloaded attachments kept for opening without Gmail: at most this many bytes, and none fetched
// more than ATTACHMENT_DAYS ago.
export const ATTACHMENT_CACHE = 100_000_000
export const ATTACHMENT_DAYS = 60
// Whole bodies kept (schema 20; `evictBodies`): a conversation's whose newest message is at most
// BODY_DAYS old, one opened in the last OPENED_DAYS, starred, with a timer, among the newest
// BODY_INBOX of the Inbox or BODY_UNREAD unread of it (what prefetching downloads), and the user's own
// sent mail and drafts. Older bodies go back to their list details and download again on open.
export const BODY_DAYS = 90
export const OPENED_DAYS = 30
export const BODY_INBOX = 200
export const BODY_UNREAD = 100
// How much of a message's text the search index reads (with its sender and subject): what a
// search finds is near the top.
export const INDEX_TEXT = 4000
// Discarded drafts that never reached Gmail are forgotten this long after their discard.
export const DISCARDED_DAYS = 30

type ChatRow = {
  id: string
  kind: string
  thread_id: string | null
  title: string
  created_at: number
  updated_at: number
}
const chatItem = (row: ChatRow): AiChatItem =>
  AiChatItem.parse({
    id: row.id,
    kind: row.kind,
    threadId: row.thread_id,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  })
// What Volplane AI keeps: the newest AI_CHATS chats of an account, and in each chat its summary and
// newest answers up to AI_CHAT_TURNS turns. The history list reads AI_CHAT_PAGE chats at a time.
export const AI_CHATS = 1000
export const AI_CHAT_TURNS = 400
export const AI_CHAT_PAGE = 100
// The history cursor and when sync last finished. `pageToken` and `windowSize` belonged to the
// bounded inbox window of 0.7 and earlier (Load more); they are no longer read.
type SyncState = {
  cursor: string | null
  lastSync: number | null
  pageToken?: string | null
  windowSize?: number
}
// The background download of list details (src/main/mail/backfill.ts), per account and scope:
// `inbox` lists every Inbox conversation, `recent` every conversation of the last 12 months
// outside Spam and Trash (`since` fixes where that started). It resumes from `pageToken` after
// a restart; `listed` counts the conversations gone through, `total` is Gmail's estimate.
// `generation` changes each time the download starts over (a full resync), so a page read before
// that never moves the new start on.
export type BackfillScope = 'inbox' | 'recent'
export type BackfillState = {
  scope: BackfillScope
  generation: number
  pageToken: string | null
  since: number | null
  oldest: number | null
  listed: number
  total: number
  done: boolean
}
// One conversation's list row and what Splits and views read of it, kept in columns of `threads`
// by every commit, so lists, counts and the badge never parse messages.
type MessageFacts = {
  id: string
  date: number
  from: string
  subject: string
  labels: string[]
  files: boolean
  // The From header's addresses, lowercased (null when it can't be read), so Splits match on
  // senders without parsing headers again.
  senders?: string[] | null
  // Whether the message came from a list or a machine (`bulk`: List-Id, Precedence, Auto-Submitted, a
  // bulk sender's headers, or a List-Unsubscribe header) and Gmail's DMARC result: what sender logos
  // read. Absent in facts written before them.
  bulk?: boolean
  dmarc?: 'pass' | 'fail'
}
export type ThreadFacts = {
  id: string
  messages: (Pick<Message, 'id' | 'date' | 'from' | 'subject' | 'labels' | 'attachments'> & {
    partial?: { attachments: boolean }
    senders?: string[] | null
  })[]
}
const senders = (from: string) => {
  try {
    return parseDraftAddresses(from).map((value) => value.address.toLowerCase())
  } catch {
    return null
  }
}
const JUNK = ['TRASH', 'SPAM']
// What sender logos read of a message, kept in its facts.
export const messageFacts = (m: Pick<Message, 'bulk' | 'unsubscribe' | 'dmarc'>) => ({
  bulk: !!m.bulk || !!m.unsubscribe,
  ...(m.dmarc ? { dmarc: m.dmarc } : {})
})
// Automated senders, by the address's local part, only where it can mean nothing else: no-reply
// and do-not-reply (also as a part, jobalerts-noreply), notify and notifications, mailer daemons,
// bounces and postmaster. Business words people write from (hello, team, info, support, news) are
// no evidence; a bulk sender's headers are (`bulkMail` in gmail.ts).
const NO_REPLY = /(?:^|[._+-])(?:no[-_.]?reply|do[-_.]?not[-_.]?reply)(?:$|[._+-])/i
const MACHINE = /^(?:notify|notifications?|mailer[-_.]?daemon|bounces?|postmaster)(?:$|[+._-])/i
export const automatedSender = (address: string) => {
  const local = address.slice(0, Math.max(0, address.lastIndexOf('@')))
  return NO_REPLY.test(local) || MACHINE.test(local)
}
// Gmail's categories for mail no person wrote to the user.
const BULK_CATEGORIES = ['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_UPDATES', 'CATEGORY_FORUMS']
// Waiting on you looks this far back, and takes only mail written to a few people: at most
// WAITING_TO addresses in To and WAITING_RECIPIENTS in To and Cc together. Mail to more is an
// announcement.
export const WAITING_DAYS = 14
const WAITING_TO = 4,
  WAITING_RECIPIENTS = 10
// Where a message's own words end and the message it answers or forwards begins, in its plain text
// or its snippet (which has no line breaks): an attribution ("On … wrote:" naming an address or a
// time of day, as mail clients write it; Turkish "… tarihinde … yazdı:"), an original or forwarded
// message's separator, or the From: … Sent: block Outlook puts above the original. Each is bounded,
// so a scan stays linear.
const QUOTE_STARTS = [
  /\btarihinde\s[^]{0,60}?yazdı:/i,
  /(?<!-)-{2,}\s*(?:Original Message|Forwarded message|Orijinal ileti|İletilen ileti)/i,
  /\b(?:From|Kimden):\s[^]{0,300}?\b(?:Sent|Date|Gönderildi|Tarih):/i
]
const WROTE = /\swrote:/g,
  ATTRIBUTION_START = /(?:^|\s)On\s/g,
  ATTRIBUTION_EVIDENCE = /<[^\s@<>]+@[^\s@<>]+>|\b\d{1,2}[:.]\d{2}\b/,
  ATTRIBUTION = 250
// Where "On … wrote:" begins: the last "On" in the 250 characters before "wrote:", when what lies
// between names an address or a time, so a reply that itself starts "On Monday…" keeps its words.
function attribution(text: string) {
  WROTE.lastIndex = 0
  for (let wrote = WROTE.exec(text); wrote; wrote = WROTE.exec(text)) {
    const from = Math.max(0, wrote.index - ATTRIBUTION),
      before = text.slice(from, wrote.index)
    let start = -1
    ATTRIBUTION_START.lastIndex = 0
    for (let on = ATTRIBUTION_START.exec(before); on; on = ATTRIBUTION_START.exec(before))
      start = on.index + on[0].indexOf('On')
    if (start >= 0 && ATTRIBUTION_EVIDENCE.test(before.slice(start))) return from + start
  }
  return -1
}
// A request in so many words, in English or Turkish (the owner's mail is both): can, could, would
// or will you, please, let me know, kindly; lütfen, rica ediyorum/ederiz/etsem (not "rica ederim",
// which is also "you're welcome"), and the second person question particle written apart
// (misiniz, mısınız, musunuz, müsünüz, misin…: "gönderebilir misiniz").
const REQUEST =
  /(?<![\p{L}\p{N}])(?:can you|could you|would you|will you|please|let me know|kindly|lütfen|rica (?:ediyorum|ederiz|etsem)|m[iıuü]s[iıuü]n(?:[iıuü]z)?)(?![\p{L}\p{N}])/iu
const LINKS = /\b(?:https?|ftp):\/\/\S+|\bwww\.\S+|\bmailto:\S+/gi
// A footer offering to unsubscribe: mail sent to many under a person's name (an onboarding drip).
const UNSUBSCRIBE = /unsubscribe|opt[- ]?out|abonelikten (?:çık|ayrıl)/i
// Own words past this are not read: what a message asks is near its top.
const OWN_WORDS = 20_000
// What a message says itself: its plain text (its snippet when it has none, or is only listed),
// up to where the message it quotes begins, without quoted lines.
export function ownWords(message: Pick<Message, 'text' | 'preview' | 'partial'>) {
  const text = ((!message.partial && message.text) || message.preview || '').slice(0, OWN_WORDS)
  const end = Math.min(
    ...[attribution(text), ...QUOTE_STARTS.map((pattern) => pattern.exec(text)?.index ?? -1)].map((index) =>
      index < 0 ? text.length : index
    )
  )
  return text
    .slice(0, end)
    .replace(/^[ \t]*>.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
}
// Whether a message asks something of its reader by its own words: a question mark outside links
// (a query string is none), or a request (REQUEST), and no footer offering to unsubscribe.
export function asksSomething(message: Pick<Message, 'text' | 'preview' | 'partial'>) {
  const words = ownWords(message).replace(LINKS, ' ')
  return (/[?？]/.test(words) || REQUEST.test(words)) && !UNSUBSCRIBE.test(words)
}
// A sender's logo as the cache keeps it per domain (src/main/mail/logos.ts), with when it was looked
// up: its BIMI logo (`bimi`) or its own icon (`icon`, shown for list and machine mail only), no BIMI
// logo and the icon not looked for yet (`nobimi`), or nothing at all (`none`).
export type CachedLogo =
  | { status: 'bimi' | 'icon'; mimeType: string; bytes: Buffer; checkedAt: number }
  | { status: 'nobimi' | 'none'; checkedAt: number }
export function summarize(thread: Thread) {
  const messages = [...thread.messages].sort((a, b) => a.date - b.date || a.id.localeCompare(b.id))
  const last = messages.at(-1)!
  const row: Row = {
    id: thread.id,
    from: last.from,
    subject: messages[0]?.subject || '(No subject)',
    snippet: visibleText(last.preview || last.text).slice(0, 200),
    date: last.date,
    unread: messages.some((m) => m.labels.includes('UNREAD')),
    count: messages.length,
    attachment: messages.some(hasFiles),
    labels: [...new Set(messages.flatMap((message) => message.labels))]
  }
  const facts: MessageFacts[] = messages.map((m) => ({
    id: m.id,
    date: m.date,
    from: m.from,
    subject: m.subject,
    labels: m.labels,
    files: hasFiles(m),
    senders: senders(m.from),
    ...messageFacts(m)
  }))
  // What Waiting on you asks of the newest message that isn't a draft: its sender when it could be
  // waiting on the user (not their own sent mail, no list or machine mail, not one of Gmail's bulk
  // categories, written to a few people; '' otherwise), its date, its To addresses, and whether it
  // asks something without its sender's history (`asks`: its own words ask, or it carries on a
  // conversation the user wrote in). Whether the sender and To are the user's own, and whether the
  // user has written to the sender before (`correspondents`), is asked in SQL (`waiting`).
  const shown = messages.filter((m) => !m.labels.includes('DRAFT')).at(-1)
  const sender = shown ? (senders(shown.from)?.[0] ?? '') : ''
  const to = shown ? headerAddresses(shown.to) : []
  const from =
    shown &&
    !shown.labels.includes('SENT') &&
    !messageFacts(shown).bulk &&
    !shown.labels.some((label) => BULK_CATEGORIES.includes(label)) &&
    !automatedSender(sender) &&
    to.length <= WAITING_TO &&
    to.length + headerAddresses(shown.cc ?? '').length <= WAITING_RECIPIENTS
      ? sender
      : ''
  const waiting = {
    from,
    at: shown?.date ?? 0,
    to: JSON.stringify(to),
    asks: Number(
      !!from &&
        (messages.some((m) => m.labels.includes('SENT') && !m.labels.includes('DRAFT')) || asksSomething(shown!))
    )
  }
  return {
    row,
    date: last.date,
    waiting,
    unread: Number(row.unread),
    starred: Number(
      messages.some((m) => m.labels.includes('STARRED') && !m.labels.some((label) => JUNK.includes(label)))
    ),
    trash: Number(messages.some((m) => m.labels.includes('TRASH'))),
    spam: Number(messages.some((m) => m.labels.includes('SPAM'))),
    partial: Number(messages.some((m) => !!m.partial)),
    done: Number(doneThread(messages)),
    facts
  }
}
// Whether Done lists a conversation: none of its mail is in the Inbox, Trash or Spam, and some of
// it was received (not the account's own sent mail or a draft), so a conversation of sent mail
// alone stays in Sent. `DONE_FILL` asks the same of a conversation's facts in SQL.
export const doneThread = (messages: Pick<Message, 'labels'>[]) =>
  !messages.some((m) => m.labels.some((label) => label === 'INBOX' || JUNK.includes(label))) &&
  messages.some((m) => !m.labels.includes('SENT') && !m.labels.includes('DRAFT'))
const DONE_FILL = `UPDATE threads SET done=(
  NOT EXISTS (SELECT 1 FROM json_each(facts) m, json_each(m.value,'$.labels') l WHERE l.value IN ('INBOX','TRASH','SPAM'))
  AND EXISTS (SELECT 1 FROM json_each(facts) m WHERE NOT EXISTS
    (SELECT 1 FROM json_each(m.value,'$.labels') l WHERE l.value IN ('SENT','DRAFT'))))
  WHERE done IS NULL AND facts IS NOT NULL`
const factsThread = (id: string, facts: string): ThreadFacts => ({
  id,
  messages: (JSON.parse(facts) as MessageFacts[]).map((m) => ({
    id: m.id,
    date: m.date,
    from: m.from,
    subject: m.subject,
    labels: m.labels,
    attachments: [],
    partial: { attachments: m.files },
    ...(m.senders === undefined ? {} : { senders: m.senders })
  }))
})
// Conversations cached by an earlier build in a form that shows wrong until their bodies are read
// again (schema 18): files made from bare names, a body part listed as a file, invites,
// forwarded, encrypted and signed mail.
// Only messages an earlier build stored (schema 20 keeps files compressed) can be in that form.
const REDECODE = `SELECT DISTINCT m.account_id,m.thread_id FROM messages m WHERE m.labels IS NULL AND EXISTS (
  SELECT 1 FROM json_each(CASE WHEN m.labels IS NULL THEN m.data ELSE '{}' END,'$.attachments') a WHERE
    json_extract(a.value,'$.id') LIKE 'legacy\\_%' ESCAPE '\\'
    OR lower(json_extract(a.value,'$.mimeType')) IN ('text/calendar','application/ics',
      'message/rfc822','application/pkcs7-mime','application/x-pkcs7-mime',
      'application/pkcs7-signature','application/x-pkcs7-signature',
      'application/pgp-signature','application/pgp-encrypted')
    OR lower(json_extract(a.value,'$.filename')) LIKE '%.ics'
    OR (lower(json_extract(a.value,'$.mimeType')) IN ('text/plain','text/html')
      AND (json_extract(a.value,'$.contentDisposition')='inline'
        OR (json_extract(a.value,'$.contentDisposition') IS NULL
          AND coalesce(json_extract(a.value,'$.filename'),'') IN ('','attachment')))))`
// The columns a row query reads, and the order every list keeps: newest first, then by ID.
const ROW_ORDER = 'ORDER BY date DESC,id'
// A list row as `threads.row` keeps it: without the ID, date and unread state its columns hold.
const storedRow = ({ id: _id, date: _date, unread: _unread, ...rest }: Row) => JSON.stringify(rest)
type RowColumns = { id: string; date: number; unread: number; row: string }
const ROW_COLUMNS = 'id,date,unread,row'
// A row from its columns (a row an earlier build stored still holds them in its JSON too).
const readRow = (value: RowColumns): Row => {
  const row = JSON.parse(value.row) as Omit<Row, 'id' | 'date' | 'unread'>
  return {
    id: value.id,
    from: row.from,
    subject: row.subject,
    snippet: row.snippet,
    date: value.date,
    unread: !!value.unread,
    count: row.count,
    attachment: row.attachment,
    labels: row.labels ?? []
  }
}
// The conversations whose bodies stay whatever their age (besides recent and recently opened ones,
// and those a timer or draft names): the newest BODY_INBOX of the Inbox, the newest BODY_UNREAD
// unread of it, and starred ones. Retention keeps them (`keptThreads`, `evictBodies`), and they are
// all background prefetching downloads (`partialThreads`, `partialNewest`): one definition, so
// prefetching never downloads a body retention drops again. Each subquery takes the account.
const RETAINED = {
  inbox: `SELECT id FROM threads WHERE account_id=? AND inbox=1 ${ROW_ORDER} LIMIT ${BODY_INBOX}`,
  unread: `SELECT id FROM threads WHERE account_id=? AND inbox=1 AND unread=1 ${ROW_ORDER} LIMIT ${BODY_UNREAD}`,
  starred: 'starred=1'
}
// What queries read of a message (schema 20): its columns, or, for a message an earlier build
// stored that the compaction hasn't moved over yet (`labels` NULL), its JSON.
const COLUMN_SQL = {
  labels: 'm.labels',
  from: 'm.sender',
  to: 'm.recipients',
  cc: 'm.cc',
  replyTo: 'm.reply_to',
  files: 'm.files',
  partial: 'm.partial>0'
}
const MESSAGE_SQL: typeof COLUMN_SQL = {
  labels: "coalesce(m.labels,json_extract(m.data,'$.labels'))",
  from: "coalesce(m.sender,json_extract(m.data,'$.from'))",
  to: "coalesce(m.recipients,json_extract(m.data,'$.to'))",
  cc: "CASE WHEN m.labels IS NULL THEN json_extract(m.data,'$.cc') ELSE m.cc END",
  replyTo: "CASE WHEN m.labels IS NULL THEN json_extract(m.data,'$.replyTo') ELSE m.reply_to END",
  files: "CASE WHEN m.labels IS NULL THEN coalesce(json_extract(m.data,'$.partial.attachments'),json_array_length(json_extract(m.data,'$.attachments'))>0) ELSE m.files END",
  partial: "CASE WHEN m.labels IS NULL THEN json_extract(m.data,'$.partial') IS NOT NULL ELSE m.partial>0 END"
}
// Whether a labels column (a JSON array of label IDs) holds one: the label as JSON, quotes and
// all, can only match a whole element.
const hasLabel = (labels: string, label: string) => `instr(${labels},'${JSON.stringify(label).replace(/'/g, "''")}')>0`
const junk = (labels: string) => `(${hasLabel(labels, 'TRASH')} OR ${hasLabel(labels, 'SPAM')})`
// What the search index reads of a message: the start of its text, or its snippet when it has no
// text or only its list details are downloaded.
const indexText = (m: Pick<Message, 'text' | 'preview' | 'partial'>) =>
  ((!m.partial && m.text) || m.preview || '').slice(0, INDEX_TEXT)
const MESSAGE_COLUMNS =
  'rowid,id,thread_id,date,data,labels,sender,recipients,cc,reply_to,subject,partial,files,head,body,dict,indexed'
type MessageRow = Omit<StoredColumns, 'labels'> & {
  rowid: number
  data: string
  labels: string | null
  body: Buffer | null
  dict: number | null
  indexed: number | null
}
// The compaction's place (`storage-compaction`): the rowid it reached, and how many of the
// messages an earlier build stored it has moved over, of all of them.
type Compaction = { cursor: number; done: number; total: number }
// An unreadable thread is read again after 15 minutes, then backs off doubling to a day. An
// unanswered one backs off from its second failure in a row, 5 minutes doubling to 30.
const RETRY_BASE = 15 * 60000,
  RETRY_MAX = 24 * 60 * 60000,
  UNANSWERED_BASE = 5 * 60000,
  UNANSWERED_MAX = 30 * 60000
// Opens the cache with its key, checked by a read. A cache written before it had one is encrypted
// in place once; rekeying needs a rollback journal, so WAL is switched off for it and back on by
// the caller.
function openEncrypted(path: string, key: Buffer): Database.Database {
  if (key.length !== 32) throw new Error('Invalid cache key.')
  const keyed = () => {
    const db = new Database(path)
    db.pragma(`cipher = 'chacha20'`)
    db.pragma(`hexkey = '${key.toString('hex')}'`)
    // Temporary tables and sort spills aren't encrypted: they stay in memory.
    db.pragma('temp_store = MEMORY')
    return db
  }
  let db = keyed()
  try {
    db.prepare('SELECT count(*) FROM sqlite_master').get()
    return db
  } catch (error) {
    db.close()
    if ((error as { code?: string }).code !== 'SQLITE_NOTADB') throw error
  }
  // Not readable with the key: a plain cache from before is encrypted; any other file stays as
  // it is and the open fails.
  const plain = new Database(path)
  try {
    plain.prepare('SELECT count(*) FROM sqlite_master').get()
    plain.pragma('journal_mode = DELETE')
    plain.pragma(`cipher = 'chacha20'`)
    plain.pragma(`hexrekey = '${key.toString('hex')}'`)
  } finally {
    plain.close()
  }
  db = keyed()
  try {
    db.prepare('SELECT count(*) FROM sqlite_master').get()
  } catch (error) {
    db.close()
    throw error
  }
  return db
}
type CleanItemState = 'archived' | 'unchanged' | 'failed' | 'restored' | 'kept'
// The most stored body layouts take, in all (UTF-16 bytes of their JSON).
export const BODY_LAYOUT_BYTES = 20 * 1024 * 1024
export class MailRepository {
  private db: Database.Database
  // Mail cache revision: a counter of commits, and the commit that last changed each thread
  // (content, removal or inbox projection) by account. A write computed from reads at an
  // earlier revision conflicts only with a later change to a thread it writes or removes.
  private generation = 0
  private changes = new Map<string, number>()
  revision() {
    return this.generation
  }
  changedSince(accountId: string, ids: string[], revision: number) {
    return ids.some((id) => (this.changes.get(`${accountId}\u0000${id}`) ?? 0) > revision)
  }
  // The account's conversations changed after a revision.
  changedAfter(accountId: string, revision: number): string[] {
    if (revision === this.generation) return []
    const prefix = `${accountId}\u0000`
    const ids: string[] = []
    for (const [key, at] of this.changes) if (at > revision && key.startsWith(prefix)) ids.push(key.slice(prefix.length))
    return ids
  }
  // Whether messages an earlier build stored are still waiting for the compaction: queries then
  // read them through their JSON too (MESSAGE_SQL) and search the earlier index as well.
  private legacy = false
  // A file with no encryption of its own (macOS), whose free and unused space keeps what was deleted.
  private readonly plain: boolean
  private get sql() {
    return this.legacy ? MESSAGE_SQL : COLUMN_SQL
  }
  // Body dictionaries by account and ID, and each account's newest (null: none made yet).
  private dictionaries = new Map<string, Buffer>()
  private newestDictionary = new Map<string, { id: number; bytes: Buffer } | null>()
  private untrained = new Map<string, number>()
  // `key`, given on Windows (main's cache-key.ts), encrypts the whole file and its WAL with
  // ChaCha20-Poly1305 (SQLite3 Multiple Ciphers). Without one the file is plain SQLite, as on
  // macOS, where FileVault protects it.
  constructor(
    private readonly path: string,
    key?: Buffer
  ) {
    this.plain = !key
    this.db = key ? openEncrypted(path, key) : new Database(path)
    // A cache that can't be set up (another key, a newer schema) is closed, so Windows doesn't
    // keep the file locked.
    try {
      this.setup(path)
    } catch (error) {
      this.db.close()
      throw error
    }
  }
  private setup(path: string) {
    chmodSync(path, 0o600)
    // A cache made by this build gives free pages back as it goes (`reclaim`); the mode can only be
    // chosen before its first table (an earlier build's cache takes it with the VACUUM after the
    // compaction).
    if (!this.db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get()) this.db.pragma('auto_vacuum = INCREMENTAL')
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('foreign_keys = ON')
    this.db.pragma('synchronous = FULL')
    // A read-heavy file of a few hundred MB: an 8 MB page cache (SQLite's default is 2 MB), no
    // memory map (its pages would count against the process), and a WAL cut back to 16 MB after a
    // checkpoint, so one large transaction (the compaction, a VACUUM) doesn't leave it that large.
    this.db.pragma('cache_size = -8192')
    this.db.pragma('mmap_size = 0')
    this.db.pragma('journal_size_limit = 16777216')
    // Whether a From, To or Cc header names this mailbox, for from: and to: with a whole address.
    this.db.function('header_has', { deterministic: true }, (header: unknown, address: unknown) =>
      typeof header === 'string' &&
      typeof address === 'string' &&
      headerAddresses(header).includes(address.toLowerCase())
        ? 1
        : 0
    )
    const version = this.db.pragma('user_version', { simple: true }) as number
    if (version > 21) throw new Error('The mailbox cache requires a newer Volplane version.')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS threads (account_id TEXT NOT NULL REFERENCES accounts(id), id TEXT NOT NULL,
        inbox INTEGER NOT NULL, PRIMARY KEY(account_id,id));
      CREATE TABLE IF NOT EXISTS messages (account_id TEXT NOT NULL, id TEXT NOT NULL, thread_id TEXT NOT NULL,
        date INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(account_id,id),
        FOREIGN KEY(account_id,thread_id) REFERENCES threads(account_id,id) ON DELETE CASCADE);
      CREATE INDEX IF NOT EXISTS message_thread ON messages(account_id,thread_id,date);
      CREATE TABLE IF NOT EXISTS sync (account_id TEXT PRIMARY KEY REFERENCES accounts(id), cursor TEXT,
        page_token TEXT, last_sync INTEGER, window_size INTEGER NOT NULL DEFAULT 20);
    `)
    // Schema 20's columns of a message (bodies.ts): added first, so every migration below can tell a
    // message an earlier build stored (its JSON in `data`, `labels` NULL) from one stored in columns
    // (`data` empty). The compaction (`compact`) moves the earlier ones over in the background.
    const messageColumns = new Set((this.db.pragma('table_info(messages)') as { name: string }[]).map((c) => c.name))
    for (const [name, type] of [
      ['labels', 'TEXT'],
      ['sender', 'TEXT'],
      ['recipients', 'TEXT'],
      ['cc', 'TEXT'],
      ['reply_to', 'TEXT'],
      ['subject', 'TEXT'],
      ['partial', 'INTEGER'],
      ['files', 'INTEGER'],
      ['head', 'TEXT'],
      ['body', 'BLOB'],
      ['dict', 'INTEGER'],
      ['indexed', 'INTEGER']
    ] as const)
      if (!messageColumns.has(name)) this.db.exec(`ALTER TABLE messages ADD COLUMN ${name} ${type}`)
    if (version < 2)
      this.db.transaction(() => {
        // Additive migration: never replace the database or touch local-owner tables.
        const legacy = this.db.prepare('SELECT rowid,data FROM messages WHERE labels IS NULL').all() as {
          rowid: number
          data: string
        }[]
        for (const row of legacy) {
          const message = JSON.parse(row.data) as { attachments: unknown[] }
          message.attachments = message.attachments.map((value, index) =>
            typeof value === 'string'
              ? {
                  id: `legacy_${index}`,
                  filename: value,
                  mimeType: 'application/octet-stream',
                  size: 0,
                  contentId: null,
                  available: false
                }
              : value
          )
          this.db
            .prepare('UPDATE messages SET data=? WHERE rowid=?')
            .run(JSON.stringify(message), row.rowid)
        }
        this.db.exec(`
        CREATE VIRTUAL TABLE message_search USING fts5(from_name,subject,body, tokenize='unicode61 remove_diacritics 2');
        CREATE TRIGGER message_search_insert AFTER INSERT ON messages BEGIN
          INSERT INTO message_search(rowid,from_name,subject,body) VALUES(new.rowid,json_extract(new.data,'$.from'),json_extract(new.data,'$.subject'),coalesce(nullif(json_extract(new.data,'$.text'),''),json_extract(new.data,'$.preview'),''));
        END;
        CREATE TRIGGER message_search_delete AFTER DELETE ON messages BEGIN DELETE FROM message_search WHERE rowid=old.rowid; END;
        CREATE TRIGGER message_search_update AFTER UPDATE ON messages BEGIN
          DELETE FROM message_search WHERE rowid=old.rowid;
          INSERT INTO message_search(rowid,from_name,subject,body) VALUES(new.rowid,json_extract(new.data,'$.from'),json_extract(new.data,'$.subject'),coalesce(nullif(json_extract(new.data,'$.text'),''),json_extract(new.data,'$.preview'),''));
        END;
        INSERT INTO message_search(rowid,from_name,subject,body) SELECT rowid,json_extract(data,'$.from'),json_extract(data,'$.subject'),coalesce(nullif(json_extract(data,'$.text'),''),json_extract(data,'$.preview'),'') FROM messages;
        PRAGMA user_version = 2;
      `)
      })()
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS mail_operations(account_id TEXT NOT NULL REFERENCES accounts(id),id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(account_id,id)); CREATE TABLE IF NOT EXISTS drafts(account_id TEXT NOT NULL REFERENCES accounts(id),id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(account_id,id));
      CREATE TABLE IF NOT EXISTS draft_files(account_id TEXT NOT NULL,draft_id TEXT NOT NULL,id TEXT NOT NULL,metadata TEXT NOT NULL,bytes BLOB NOT NULL,PRIMARY KEY(account_id,draft_id,id),FOREIGN KEY(account_id,draft_id) REFERENCES drafts(account_id,id));
      CREATE TABLE IF NOT EXISTS send_operations(account_id TEXT NOT NULL REFERENCES accounts(id),id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(account_id,id));
      CREATE TABLE IF NOT EXISTS personal_workflow(account_id TEXT PRIMARY KEY REFERENCES accounts(id),data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS content_files(account_id TEXT NOT NULL REFERENCES accounts(id),content_id TEXT NOT NULL,id TEXT NOT NULL,metadata TEXT NOT NULL,bytes BLOB NOT NULL,PRIMARY KEY(account_id,content_id,id));`
    )
    this.db.transaction(() => {
      // Independent of the replaceable message projection: a same-message sync
      // must not erase downloaded bytes. Access always checks current metadata.
      this.db.exec(`CREATE TABLE IF NOT EXISTS attachment_cache(
        account_id TEXT NOT NULL REFERENCES accounts(id),message_id TEXT NOT NULL,
        part_id TEXT NOT NULL,metadata TEXT NOT NULL,bytes BLOB NOT NULL,fetched_at INTEGER NOT NULL,
        PRIMARY KEY(account_id,message_id,part_id));
        CREATE TABLE IF NOT EXISTS schedules(account_id TEXT NOT NULL REFERENCES accounts(id),id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(account_id,id));
        CREATE TABLE IF NOT EXISTS app_settings(key TEXT PRIMARY KEY,data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS writing_preferences(account_id TEXT NOT NULL REFERENCES accounts(id),id TEXT NOT NULL,text TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(account_id,id));
        PRAGMA user_version = ${Math.max(version, 9)};`)
    })()
    if (version < 10)
      this.db.transaction(() => {
        // Earlier builds stored Gmail's HTML-escaped snippets; decode them once.
        const rows = this.db
          .prepare("SELECT rowid,data FROM messages WHERE labels IS NULL AND json_extract(data,'$.preview') LIKE '%&%'")
          .all() as { rowid: number; data: string }[]
        const update = this.db.prepare('UPDATE messages SET data=? WHERE rowid=?')
        for (const row of rows) {
          const message = JSON.parse(row.data) as { preview?: string }
          if (message.preview) message.preview = plainSnippet(message.preview)
          update.run(JSON.stringify(message), row.rowid)
        }
        this.db.pragma('user_version = 10')
      })()
    if (version < 11)
      this.db.transaction(() => {
        // Threads the sync cursor cannot vouch for: cached threads a full resync did not list
        // (attempts 0) and threads skipped as unreadable (attempts > 0, due again at retry_at).
        // inbox marks a listed or history-touched thread that may join the inbox projection.
        // Earlier builds left unlisted threads stale after a resync, so cached threads outside
        // the inbox projection are read back once.
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS sync_pending(account_id TEXT NOT NULL REFERENCES accounts(id),
            thread_id TEXT NOT NULL,inbox INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,
            retry_at INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(account_id,thread_id));
          INSERT OR IGNORE INTO sync_pending(account_id,thread_id)
            SELECT account_id,id FROM threads WHERE inbox=0;
        `)
        this.db.pragma('user_version = 11')
      })()
    if (version < 12)
      this.db.transaction(() => {
        // Consecutive unanswered reads of a pending thread (server error or no response while
        // Gmail answered other reads); kept apart from attempts, which count unreadable replies.
        const columns = this.db.pragma('table_info(sync_pending)') as { name: string }[]
        if (!columns.some((column) => column.name === 'unanswered'))
          this.db.exec('ALTER TABLE sync_pending ADD COLUMN unanswered INTEGER NOT NULL DEFAULT 0')
        this.db.pragma('user_version = 12')
      })()
    if (version < 13)
      this.db.transaction(() => {
        // Volplane AI's chats, their completed turns and each conversation's latest summary.
        // A chat row exists once its first answer is admitted; deleted_at hides it until the
        // deletion can no longer be undone. Turns go with their chat.
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS ai_chats(account_id TEXT NOT NULL REFERENCES accounts(id),id TEXT NOT NULL,
            kind TEXT NOT NULL,thread_id TEXT,title TEXT NOT NULL,created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,deleted_at INTEGER,PRIMARY KEY(account_id,id));
          CREATE INDEX IF NOT EXISTS ai_chat_updated ON ai_chats(account_id,updated_at);
          CREATE TABLE IF NOT EXISTS ai_turns(account_id TEXT NOT NULL,chat_id TEXT NOT NULL,id TEXT NOT NULL,
            completed_at INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(account_id,chat_id,id),
            FOREIGN KEY(account_id,chat_id) REFERENCES ai_chats(account_id,id) ON DELETE CASCADE);
          CREATE TABLE IF NOT EXISTS ai_summaries(account_id TEXT NOT NULL REFERENCES accounts(id),
            thread_id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(account_id,thread_id));
        `)
        this.db.pragma('user_version = 13')
      })()
    if (version < 14)
      this.db.transaction(() => {
        // When a chat was last opened; retention keeps the chats used last, by this or by an answer.
        const columns = this.db.pragma('table_info(ai_chats)') as { name: string }[]
        if (!columns.some((column) => column.name === 'used_at'))
          this.db.exec('ALTER TABLE ai_chats ADD COLUMN used_at INTEGER')
        this.db.pragma('user_version = 14')
      })()
    if (version < 15)
      this.db.transaction(() => {
        // The Starred tab replaced the default "Starred inbox" split: a stored copy goes while it
        // is still exactly as created. A split the user changed or made stays.
        const rows = this.db.prepare('SELECT account_id,data FROM personal_workflow').all() as {
          account_id: string
          data: string
        }[]
        const update = this.db.prepare('UPDATE personal_workflow SET data=? WHERE account_id=?')
        for (const row of rows) {
          let data: unknown
          try {
            data = JSON.parse(row.data)
          } catch {
            continue
          }
          const state = WorkflowState.safeParse(data)
          if (!state.success || !state.data.splits.some(untouchedStarredSplit)) continue
          if (!(data && typeof data === 'object' && 'noiseSorting' in data))
            state.data.noiseSorting = state.data.autoOrganize && state.data.topicOrganize
          state.data.splits = state.data.splits.filter((split) => !untouchedStarredSplit(split))
          state.data.revision++
          update.run(JSON.stringify(state.data), row.account_id)
        }
        this.db.pragma('user_version = 15')
      })()
    if (version < 16)
      this.db.transaction(() => {
        const rows = this.db.prepare('SELECT account_id,data FROM personal_workflow').all() as {
          account_id: string
          data: string
        }[]
        const update = this.db.prepare('UPDATE personal_workflow SET data=? WHERE account_id=?')
        for (const row of rows) {
          let data: unknown
          try {
            data = JSON.parse(row.data)
          } catch {
            continue
          }
          const parsed = WorkflowState.safeParse(data)
          if (!parsed.success || parsed.data.splits.some((split) => split.kind === 'noise')) continue
          const state = parsed.data
          if (!(data && typeof data === 'object' && 'noiseSorting' in data))
            state.noiseSorting = state.autoOrganize && state.topicOrganize
          // A custom split with this ID is the user's; keep it and use a free ID.
          let id = 'noise'
          for (let suffix = 2; state.splits.some((split) => split.id === id); suffix++)
            id = `noise-${suffix}`
          state.splits.push({ ...defaultWorkflow().splits.find((split) => split.kind === 'noise')!, id })
          state.revision++
          update.run(JSON.stringify(WorkflowState.parse(state)), row.account_id)
        }
        this.db.pragma('user_version = 16')
      })()
    if (version < 17)
      this.db.transaction(() => {
        const rows = this.db.prepare('SELECT account_id,data FROM personal_workflow').all() as { account_id: string; data: string }[]
        const update = this.db.prepare('UPDATE personal_workflow SET data=? WHERE account_id=?')
        for (const row of rows) {
          let data: unknown
          try { data = JSON.parse(row.data) } catch { continue }
          const parsed = WorkflowState.safeParse(data)
          if (!parsed.success) continue
          const state = parsed.data
          // Topic sorting included Noise before the separate switch. Preserve that effective
          // setting, but never infer lessons from older overrides or automatic assignments.
          if (!(data && typeof data === 'object' && 'noiseSorting' in data))
            state.noiseSorting = state.autoOrganize && state.topicOrganize
          update.run(JSON.stringify(state), row.account_id)
        }
        this.db.pragma('user_version = 17')
      })()
    if (version < 18)
      this.db.transaction(() => {
        // Mail read by earlier builds that shows wrong until Gmail is read again: files this cache
        // made from bare names (inline images among them, unloadable), a body part listed as a
        // file (a Content-ID on LinkedIn's and Notion's), and invites, forwarded, encrypted and
        // signed mail, which now show differently. A body part listed as a file is any text/plain
        // or text/html file the decoder now reads as the body, whether or not the other form
        // survived: one marked inline, or one with neither a disposition nor a name of its own
        // (listed as "attachment"). A text file the sender attached (an attachment disposition,
        // or its own name without a disposition) stays a file and is left alone. The read-back
        // queue reads them again in the background while connected; their projection and labels
        // stay as they are, and queuing a thread twice changes nothing.
        this.db.exec(`INSERT OR IGNORE INTO sync_pending(account_id,thread_id) ${REDECODE}`)
        this.db.pragma('user_version = 18')
      })()
    if (version < 19)
      this.db.transaction(() => {
        // Volplane 1.0: list details for the whole Inbox and the last 12 months, bodies on open.
        // Each conversation's list row and facts live in columns of `threads`, maintained by
        // every commit, so lists, counts, Splits and the badge read SQL rather than messages.
        const columns = new Set((this.db.pragma('table_info(threads)') as { name: string }[]).map((c) => c.name))
        for (const [name, type] of [
          ['date', 'INTEGER NOT NULL DEFAULT 0'],
          ['unread', 'INTEGER NOT NULL DEFAULT 0'],
          ['starred', 'INTEGER NOT NULL DEFAULT 0'],
          ['trash', 'INTEGER NOT NULL DEFAULT 0'],
          ['spam', 'INTEGER NOT NULL DEFAULT 0'],
          ['partial', 'INTEGER NOT NULL DEFAULT 0'],
          ['row', 'TEXT'],
          ['facts', 'TEXT']
        ] as const)
          if (!columns.has(name)) this.db.exec(`ALTER TABLE threads ADD COLUMN ${name} ${type}`)
        // `body` marks a read-back that needs the whole conversation again (bodies decoded by an
        // earlier build, version 18's queue), which background prefetching does; the others need
        // only labels and membership, which sync reads as list details.
        if (!(this.db.pragma('table_info(sync_pending)') as { name: string }[]).some((c) => c.name === 'body'))
          this.db.exec('ALTER TABLE sync_pending ADD COLUMN body INTEGER NOT NULL DEFAULT 0')
        this.db.exec(`UPDATE sync_pending SET body=1 WHERE attempts=0 AND unanswered=0
          AND (account_id,thread_id) IN (${REDECODE})`)
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS sync_backfill(account_id TEXT NOT NULL REFERENCES accounts(id),scope TEXT NOT NULL,
            page_token TEXT,since INTEGER,oldest INTEGER,listed INTEGER NOT NULL DEFAULT 0,total INTEGER NOT NULL DEFAULT 0,
            done INTEGER NOT NULL DEFAULT 0,generation INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(account_id,scope));
          CREATE TABLE IF NOT EXISTS notify_quiet(account_id TEXT NOT NULL REFERENCES accounts(id),message_id TEXT NOT NULL,
            PRIMARY KEY(account_id,message_id));
          CREATE INDEX IF NOT EXISTS thread_inbox_rows ON threads(account_id,inbox,date DESC,id);
          CREATE INDEX IF NOT EXISTS thread_rows ON threads(account_id,date DESC,id);
        `)
        const update = this.db.prepare(
          'UPDATE threads SET date=?,unread=?,starred=?,trash=?,spam=?,partial=?,row=?,facts=? WHERE account_id=? AND id=?'
        )
        for (const { account_id, id } of this.db.prepare('SELECT account_id,id FROM threads').all() as {
          account_id: string
          id: string
        }[]) {
          let thread: Thread | null
          try {
            thread = this.thread(account_id, id)
          } catch {
            // A conversation an earlier build stored in a shape this one can't read has no row,
            // as it had none before; reading it from Gmail again replaces it.
            thread = null
          }
          if (!thread) continue
          const summary = summarize(thread)
          update.run(summary.date, summary.unread, summary.starred, summary.trash, summary.spam, summary.partial,
            storedRow(summary.row), JSON.stringify(summary.facts), account_id, id)
        }
        this.db.pragma('user_version = 19')
      })()
    // Remote images a shown message named (src/main/mail/remote-images.ts), per account and URL:
    // the bytes of one that loaded, or that it is a tracking pixel or no image, so it is never
    // asked for again. A new table, not a new version, so an earlier build still opens the cache.
    this.db.exec(`CREATE TABLE IF NOT EXISTS remote_images(account_id TEXT NOT NULL REFERENCES accounts(id),
      url TEXT NOT NULL,status TEXT NOT NULL,mime_type TEXT,width INTEGER,height INTEGER,bytes BLOB,
      used_at INTEGER NOT NULL,dark_on_clear INTEGER,PRIMARY KEY(account_id,url));
      CREATE INDEX IF NOT EXISTS remote_images_used ON remote_images(used_at)`)
    if (!(this.db.pragma('table_info(remote_images)') as { name: string }[]).some((column) => column.name === 'dark_on_clear'))
      this.db.exec('ALTER TABLE remote_images ADD COLUMN dark_on_clear INTEGER')
    // Bodies the probe window passed (src/main/probe.ts), by a hash of Volplane's version and the
    // body alone: no account, no text. Removing any account empties it. A new table, not a new
    // version, so an earlier build still opens the cache.
    this.db.exec(`CREATE TABLE IF NOT EXISTS probe_passes(key TEXT PRIMARY KEY,used_at INTEGER NOT NULL) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS probe_passes_used ON probe_passes(used_at)`)
    // Sender logos by domain (src/main/mail/logos.ts), shared by every account: a domain's public
    // logo is no account's mail. And the senders the user unsubscribed from, by account. New tables,
    // not a new version, so an earlier build still opens the cache.
    this.db.exec(`CREATE TABLE IF NOT EXISTS sender_logos(domain TEXT PRIMARY KEY,status TEXT NOT NULL,mime_type TEXT,
      bytes BLOB,checked_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS unsubscribed(account_id TEXT NOT NULL REFERENCES accounts(id),address TEXT NOT NULL,
      at INTEGER NOT NULL,PRIMARY KEY(account_id,address))`)
    // What Waiting on you reads of each conversation (`summarize`), written by every commit: NULL
    // until then for conversations an earlier build stored, which `waiting` fills as it meets them
    // (`waiting_asks` NULL also for those an earlier rule read). New columns, not a new version, so
    // an earlier build still opens the cache.
    const threadColumns = new Set((this.db.pragma('table_info(threads)') as { name: string }[]).map((c) => c.name))
    for (const [name, type] of [
      ['waiting_from', 'TEXT'],
      ['waiting_at', 'INTEGER'],
      ['waiting_to', 'TEXT'],
      ['waiting_asks', 'INTEGER']
    ] as const)
      if (!threadColumns.has(name)) this.db.exec(`ALTER TABLE threads ADD COLUMN ${name} ${type}`)
    this.db.exec(`CREATE INDEX IF NOT EXISTS thread_waiting ON threads(account_id,waiting_at) WHERE inbox=1 AND waiting_from<>''`)
    // Everyone the user has written to, by account: the To and Cc of its sent mail, added by every
    // commit. A new table, not a new version; filled once from the cached sent mail when it is
    // made.
    const correspondents = !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='correspondents'").get()
    this.db.exec(`CREATE TABLE IF NOT EXISTS correspondents(account_id TEXT NOT NULL REFERENCES accounts(id),
      address TEXT NOT NULL,PRIMARY KEY(account_id,address)) WITHOUT ROWID`)
    if (correspondents)
      this.db.transaction(() => {
        const add = this.db.prepare('INSERT OR IGNORE INTO correspondents(account_id,address) VALUES(?,?)')
        // Sent messages found by their conversation's facts (small), then read by key for To and Cc
        // alone; CROSS JOIN keeps that order (the planner would otherwise scan messages first).
        const sent = this.db.prepare(`SELECT m.account_id,${MESSAGE_SQL.to} AS "to",${MESSAGE_SQL.cc} AS cc
          FROM threads t CROSS JOIN json_each(t.facts) f CROSS JOIN messages m ON m.account_id=t.account_id AND m.id=json_extract(f.value,'$.id')
          WHERE instr(t.facts,'"SENT"') AND EXISTS (SELECT 1 FROM json_each(f.value,'$.labels') WHERE value='SENT')
            AND NOT EXISTS (SELECT 1 FROM json_each(f.value,'$.labels') WHERE value='DRAFT')`)
        for (const row of sent.all() as { account_id: string; to: string | null; cc: string | null }[])
          for (const address of [...headerAddresses(row.to ?? ''), ...headerAddresses(row.cc ?? '')]) add.run(row.account_id, address)
      })()
    // Whether Done lists each conversation (`summarize`), written by every commit; conversations an
    // earlier build stored (the column NULL) are filled from their facts at each start, by SQL alone.
    // A new column, not a new version, so an earlier build still opens the cache.
    if (!threadColumns.has('done')) this.db.exec('ALTER TABLE threads ADD COLUMN done INTEGER')
    this.db.exec(DONE_FILL)
    // Every status counts each account's Inbox, and Splits and Waiting on you read it after every
    // change: the first index answers the counts and the Inbox's order without reading the rows, the
    // second the account's own From headers without reading its other mail. New indexes, not a new
    // version, so an earlier build still opens the cache.
    this.db.exec(`CREATE INDEX IF NOT EXISTS thread_inbox_keys ON threads(account_id,inbox,date DESC,id,unread) WHERE row IS NOT NULL;
      CREATE INDEX IF NOT EXISTS message_sent_from ON messages(account_id,sender) WHERE ${hasLabel('labels', 'SENT')}`)
    // A schema-19 cache from before the download's generations.
    if (!(this.db.pragma('table_info(sync_backfill)') as { name: string }[]).some((column) => column.name === 'generation'))
      this.db.exec('ALTER TABLE sync_backfill ADD COLUMN generation INTEGER NOT NULL DEFAULT 0')
    // Clean start (src/main/mail/clean.ts): each run, the messages it froze (in conversation order,
    // with the batch that took each and what became of it) and its journaled batches and their
    // Undo's compensations (MailOperation JSON of up to 1,000 messages, kept apart from
    // mail_operations so an earlier build's journal never meets one). New tables, not a new
    // version, so an earlier build still opens the cache.
    this.db.exec(`CREATE TABLE IF NOT EXISTS clean_runs(account_id TEXT NOT NULL REFERENCES accounts(id),id TEXT NOT NULL,
        created_at INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(account_id,id));
      CREATE TABLE IF NOT EXISTS clean_items(account_id TEXT NOT NULL,run_id TEXT NOT NULL,message_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,position INTEGER NOT NULL,batch INTEGER,state TEXT,PRIMARY KEY(account_id,run_id,message_id));
      CREATE INDEX IF NOT EXISTS clean_items_next ON clean_items(account_id,run_id,batch,position);
      CREATE INDEX IF NOT EXISTS clean_items_message ON clean_items(account_id,message_id);
      CREATE TABLE IF NOT EXISTS clean_batches(account_id TEXT NOT NULL,run_id TEXT NOT NULL,id TEXT NOT NULL,
        data TEXT NOT NULL,PRIMARY KEY(account_id,id));
      CREATE INDEX IF NOT EXISTS clean_batches_run ON clean_batches(account_id,run_id)`)
    // Additive like Clean start. No rewrite of existing mail or change to the cache version.
    this.db.exec(`CREATE TABLE IF NOT EXISTS delivery_seen(account_id TEXT NOT NULL,message_id TEXT NOT NULL,
      partial INTEGER NOT NULL,date INTEGER NOT NULL,PRIMARY KEY(account_id,message_id),
      FOREIGN KEY(account_id,message_id) REFERENCES messages(account_id,id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS delivery_receipts(account_id TEXT NOT NULL,message_id TEXT NOT NULL,
      parcel_id TEXT NOT NULL,receipt TEXT NOT NULL,PRIMARY KEY(account_id,message_id,parcel_id),
      FOREIGN KEY(account_id,message_id) REFERENCES messages(account_id,id) ON DELETE CASCADE)`)
    if (version < 20) this.storageMigration()
    // Schema 21 (1.1): the reader's stored layouts. After 20, whatever version the cache had.
    if ((this.db.pragma('user_version', { simple: true }) as number) < 21)
      this.db.transaction(() => {
        // What the measuring window found for a body (src/main/layouts.ts): its height and fit,
        // images and dark-theme colours, by account and message and a hash of everything the
        // measurement read (the document, width, theme, pixel density, image sizes, Volplane's
        // version). Bounded by `BODY_LAYOUT_BYTES`, least recently used out; a message's go with it.
        this.db.exec(`CREATE TABLE IF NOT EXISTS body_layouts(account_id TEXT NOT NULL REFERENCES accounts(id),
            message_id TEXT NOT NULL,key TEXT NOT NULL,value TEXT NOT NULL,bytes INTEGER NOT NULL,used_at INTEGER NOT NULL,
            PRIMARY KEY(account_id,message_id,key));
          CREATE INDEX IF NOT EXISTS body_layouts_used ON body_layouts(used_at);
          CREATE TRIGGER IF NOT EXISTS body_layouts_message AFTER DELETE ON messages BEGIN
            DELETE FROM body_layouts WHERE account_id=old.account_id AND message_id=old.id;
          END`)
        this.db.pragma('user_version = 21')
      })()
    this.legacy = !!this.compaction()
    // A cache the compaction finished: once, it is rewritten whole so it can give back its free pages
    // from then on (auto_vacuum=INCREMENTAL takes a VACUUM to switch on).
    // A removal that couldn't finish overwriting what it deleted (a full disk) is finished now.
    try {
      this.mergeRemovedWords()
    } catch (error) {
      if (/^SQLITE_(CORRUPT|NOTADB)/.test((error as { code?: string }).code ?? '')) throw error
    }
    if (this.setting('storage-vacuum', (value) => value === true, false)) this.vacuum(path)
  }
  // Schema 20 (Volplane 1.1): messages in columns with compressed bodies (bodies.ts), a search index
  // that keeps no copy of the text (`message_index`, contentless, reading the start of each body),
  // and when each conversation was last opened (`opened_at`, which keeps its bodies). Only the
  // structure changes here, at once whatever the cache's size: messages an earlier build stored
  // stay as they are, are read as they are, and stay searchable through the earlier index
  // (`message_search`) until the compaction (`compact`) moves them over in the background, a few
  // conversations at a time. One-way like the others.
  private storageMigration() {
    this.db.transaction(() => {
      const threadColumns = new Set((this.db.pragma('table_info(threads)') as { name: string }[]).map((c) => c.name))
      if (!threadColumns.has('opened_at')) this.db.exec('ALTER TABLE threads ADD COLUMN opened_at INTEGER')
      this.db.exec(`
        DROP TRIGGER IF EXISTS message_search_insert;
        DROP TRIGGER IF EXISTS message_search_update;
        CREATE VIRTUAL TABLE IF NOT EXISTS message_index USING fts5(from_name,subject,body,content='',contentless_delete=1,
          tokenize='unicode61 remove_diacritics 2');
        CREATE TRIGGER IF NOT EXISTS message_index_delete AFTER DELETE ON messages BEGIN
          DELETE FROM message_index WHERE rowid=old.rowid;
        END;
        CREATE TABLE IF NOT EXISTS body_dicts(account_id TEXT NOT NULL REFERENCES accounts(id),id INTEGER NOT NULL,
          bytes BLOB NOT NULL,PRIMARY KEY(account_id,id));
        CREATE INDEX IF NOT EXISTS thread_opened ON threads(opened_at) WHERE opened_at IS NOT NULL;
      `)
      // Every message is an earlier build's here, so all of them are counted (by the small index).
      if (this.db.prepare('SELECT 1 FROM messages WHERE labels IS NULL LIMIT 1').get()) {
        // Schema 2 made the earlier index; a cache without it finds those messages once moved over.
        this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS message_search USING fts5(from_name,subject,body, tokenize='unicode61 remove_diacritics 2');
          CREATE TRIGGER IF NOT EXISTS message_search_delete AFTER DELETE ON messages BEGIN DELETE FROM message_search WHERE rowid=old.rowid; END;`)
        const total = (this.db.prepare('SELECT count(*) AS count FROM messages').get() as { count: number }).count
        this.saveSetting('storage-compaction', { cursor: 0, done: 0, total } satisfies Compaction)
      }
      else this.dropLegacyIndex()
      this.db.pragma('user_version = 20')
    })()
  }
  private dropLegacyIndex() {
    this.db.exec('DROP TRIGGER IF EXISTS message_search_delete; DROP TABLE IF EXISTS message_search')
  }
  // Whether the probe window passed this body before (`probe_passes`), marked used at most once a day.
  probePassed(key: string) {
    const row = this.db.prepare('SELECT used_at FROM probe_passes WHERE key=?').get(key) as { used_at: number } | undefined
    if (!row) return false
    const now = Date.now()
    if (now - row.used_at > 86400000) this.db.prepare('UPDATE probe_passes SET used_at=? WHERE key=?').run(now, key)
    return true
  }
  saveProbePass(key: string) {
    this.db.prepare('INSERT OR REPLACE INTO probe_passes(key,used_at) VALUES(?,?)').run(key, Date.now())
  }
  // A body's stored layout (see `body_layouts`), marked used at most once an hour.
  bodyLayout(accountId: string, messageId: string, key: string): string | null {
    const row = this.db
      .prepare('SELECT value,used_at FROM body_layouts WHERE account_id=? AND message_id=? AND key=?')
      .get(accountId, messageId, key) as { value: string; used_at: number } | undefined
    if (!row) return null
    const now = Date.now()
    if (now - row.used_at > 3600000)
      this.db.prepare('UPDATE body_layouts SET used_at=? WHERE account_id=? AND message_id=? AND key=?').run(now, accountId, messageId, key)
    return row.value
  }
  // Stores a body's layout for a message the cache holds; the least recently used go past `limit`.
  saveBodyLayout(accountId: string, messageId: string, key: string, value: string, limit = BODY_LAYOUT_BYTES) {
    const bytes = value.length * 2
    if (bytes > limit / 4) return false
    return this.db.transaction(() => {
      if (!this.db.prepare('SELECT 1 FROM messages WHERE account_id=? AND id=?').get(accountId, messageId)) return false
      this.db
        .prepare('INSERT OR REPLACE INTO body_layouts(account_id,message_id,key,value,bytes,used_at) VALUES(?,?,?,?,?,?)')
        .run(accountId, messageId, key, value, bytes, Date.now())
      let total = (this.db.prepare('SELECT COALESCE(SUM(bytes),0) AS total FROM body_layouts').get() as { total: number }).total
      if (total <= limit) return true
      const oldest = this.db.prepare('SELECT rowid,bytes FROM body_layouts ORDER BY used_at,rowid').iterate() as Iterable<{ rowid: number; bytes: number }>
      const drop = this.db.prepare('DELETE FROM body_layouts WHERE rowid=?')
      const gone: number[] = []
      for (const row of oldest) {
        if (total <= limit * 0.9) break
        gone.push(row.rowid)
        total -= row.bytes
      }
      for (const rowid of gone) drop.run(rowid)
      return true
    })()
  }
  remoteImage(accountId: string, url: string): CachedImage | null {
    const row = this.db
      .prepare('SELECT rowid,status,mime_type,width,height,bytes,dark_on_clear,used_at FROM remote_images WHERE account_id=? AND url=?')
      .get(accountId, url) as
      | {
          rowid: number
          status: string
          mime_type: string | null
          width: number | null
          height: number | null
          bytes: Buffer | null
          dark_on_clear: number | null
          used_at: number
        }
      | undefined
    if (!row) return null
    // Noted at most hourly, as for body layouts: a body with a hundred cached images would otherwise
    // make a hundred commits to show itself. Expiry counts days and the size cap keeps the newest.
    const now = Date.now()
    if (now - row.used_at > 3600000) this.db.prepare('UPDATE remote_images SET used_at=? WHERE rowid=?').run(now, row.rowid)
    if (row.status === 'blocked') return { status: 'blocked' }
    const mimeType = REMOTE_TYPES.find((type) => type === row.mime_type)
    if (row.status !== 'loaded' || !row.bytes || !mimeType) return { status: 'failed' }
    return {
      status: 'loaded',
      mimeType,
      bytes: row.bytes,
      ...(row.width && row.height ? { width: row.width, height: row.height } : {}),
      ...(row.dark_on_clear === null ? {} : { darkOnClear: row.dark_on_clear === 1 })
    }
  }
  senderLogo(domain: string): CachedLogo | null {
    const row = this.db
      .prepare('SELECT status,mime_type,bytes,checked_at FROM sender_logos WHERE domain=?')
      .get(domain) as { status: string; mime_type: string | null; bytes: Buffer | null; checked_at: number } | undefined
    if (!row) return null
    if ((row.status === 'bimi' || row.status === 'icon') && row.bytes && row.mime_type)
      return { status: row.status, mimeType: row.mime_type, bytes: row.bytes, checkedAt: row.checked_at }
    return { status: row.status === 'nobimi' ? 'nobimi' : 'none', checkedAt: row.checked_at }
  }
  // Kept to SENDER_LOGOS domains, the longest unchecked going first.
  saveSenderLogo(domain: string, logo: CachedLogo) {
    this.db.transaction(() => {
      this.db
        .prepare(
          'INSERT INTO sender_logos(domain,status,mime_type,bytes,checked_at) VALUES(?,?,?,?,?) ON CONFLICT(domain) DO UPDATE SET status=excluded.status,mime_type=excluded.mime_type,bytes=excluded.bytes,checked_at=excluded.checked_at'
        )
        .run(domain, logo.status, 'bytes' in logo ? logo.mimeType : null, 'bytes' in logo ? logo.bytes : null, logo.checkedAt)
      this.db
        .prepare('DELETE FROM sender_logos WHERE domain IN (SELECT domain FROM sender_logos ORDER BY checked_at DESC LIMIT -1 OFFSET ?)')
        .run(SENDER_LOGOS)
    })()
  }
  // The sender facts of a conversation's newest message that isn't a draft, or of one of its
  // messages: its From, whether a list or a machine sent it, Gmail's DMARC result, and whether it is
  // in Trash or Spam. Read from the conversation's facts, completed from the message for facts
  // written before they kept the list headers.
  senderFacts(
    accountId: string,
    threadId: string,
    messageId?: string
  ): { from: string; sender: string | null; bulk: boolean; dmarc?: 'pass' | 'fail'; junk: boolean } | null {
    const row = this.db.prepare('SELECT facts FROM threads WHERE account_id=? AND id=?').get(accountId, threadId) as
      | { facts: string | null }
      | undefined
    if (!row?.facts) return null
    const facts = JSON.parse(row.facts) as MessageFacts[]
    const fact = messageId ? facts.find((m) => m.id === messageId) : facts.filter((m) => !m.labels.includes('DRAFT')).at(-1)
    if (!fact) return null
    let known: Pick<MessageFacts, 'bulk' | 'dmarc'> = fact
    if (fact.bulk === undefined) {
      let message: Message | undefined
      try {
        message = this.messagesById(accountId, [fact.id])[0]
      } catch {
        message = undefined
      }
      if (!message) return null
      known = messageFacts(message)
    }
    return {
      from: fact.from,
      sender: (fact.senders === undefined ? senders(fact.from) : fact.senders)?.[0] ?? null,
      bulk: !!known.bulk,
      ...(known.dmarc ? { dmarc: known.dmarc } : {}),
      junk: fact.labels.some((label) => JUNK.includes(label))
    }
  }
  // The senders, of these, the user unsubscribed from in this account.
  unsubscribed(accountId: string, addresses: string[]): string[] {
    if (!addresses.length) return []
    return (
      this.db
        .prepare('SELECT address FROM unsubscribed WHERE account_id=? AND address IN (SELECT value FROM json_each(?))')
        .all(accountId, JSON.stringify(addresses.map((address) => address.toLowerCase()))) as { address: string }[]
    ).map((row) => row.address)
  }
  markUnsubscribed(accountId: string, address: string, at = Date.now()) {
    this.db
      .prepare('INSERT INTO unsubscribed(account_id,address,at) VALUES(?,?,?) ON CONFLICT(account_id,address) DO UPDATE SET at=excluded.at')
      .run(accountId, address.toLowerCase(), at)
  }
  // The account's own addresses: its email and the From of its sent mail.
  ownAddresses(account: { id: string; email: string }) {
    return new Set([
      account.email.toLowerCase(),
      ...this.sentFrom(account.id).flatMap((header) => senders(header) ?? [])
    ])
  }
  // What an image cached before it was asked turned out to be.
  shadeRemoteImage(accountId: string, url: string, darkOnClear: boolean) {
    this.db
      .prepare("UPDATE remote_images SET dark_on_clear=? WHERE account_id=? AND url=? AND status='loaded'")
      .run(darkOnClear ? 1 : 0, accountId, url)
  }
  // Kept to REMOTE_IMAGE_CACHE bytes and REMOTE_IMAGE_ROWS entries over every account, the least
  // recently shown going first.
  saveRemoteImage(accountId: string, url: string, image: CachedImage) {
    this.db.transaction(() => {
      const loaded = image.status === 'loaded' ? image : null
      this.db
        .prepare(
          'INSERT INTO remote_images(account_id,url,status,mime_type,width,height,bytes,used_at,dark_on_clear) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(account_id,url) DO UPDATE SET status=excluded.status,mime_type=excluded.mime_type,width=excluded.width,height=excluded.height,bytes=excluded.bytes,used_at=excluded.used_at,dark_on_clear=excluded.dark_on_clear'
        )
        .run(
          accountId,
          url,
          image.status,
          loaded?.mimeType ?? null,
          loaded?.width ?? null,
          loaded?.height ?? null,
          loaded?.bytes ?? null,
          Date.now(),
          loaded?.darkOnClear === undefined ? null : loaded.darkOnClear ? 1 : 0
        )
      const { size, rows } = this.db
        .prepare('SELECT coalesce(sum(length(bytes)),0) AS size,count(*) AS rows FROM remote_images')
        .get() as { size: number; rows: number }
      if (size <= REMOTE_IMAGE_CACHE && rows <= REMOTE_IMAGE_ROWS) return
      let over = size - REMOTE_IMAGE_CACHE,
        extra = rows - REMOTE_IMAGE_ROWS
      const oldest = this.db
        .prepare('SELECT rowid,coalesce(length(bytes),0) AS size FROM remote_images ORDER BY used_at,rowid')
        .all() as { rowid: number; size: number }[]
      const remove = this.db.prepare('DELETE FROM remote_images WHERE rowid=?')
      for (const row of oldest) {
        if (over <= 0 && extra <= 0) break
        remove.run(row.rowid)
        over -= row.size
        extra--
      }
    })()
  }
  // Volplane AI's stored chats, newest first, a page at a time after `before` (the last chat of
  // the page before); deleted ones are hidden. `more` says whether another page follows.
  aiChats(
    accountId: string,
    before: { updatedAt: number; id: string } | null = null,
    limit = AI_CHAT_PAGE
  ): { chats: AiChatItem[]; more: boolean } {
    const rows = this.db
      .prepare(
        `SELECT id,kind,thread_id,title,created_at,updated_at FROM ai_chats WHERE account_id=? AND deleted_at IS NULL${
          before ? ' AND (updated_at<? OR (updated_at=? AND id<?))' : ''
        } ORDER BY updated_at DESC,id DESC LIMIT ?`
      )
      .all(accountId, ...(before ? [before.updatedAt, before.updatedAt, before.id] : []), limit + 1) as ChatRow[]
    return { chats: rows.slice(0, limit).map(chatItem), more: rows.length > limit }
  }
  // One chat, deleted or not, so a request into a deleted chat can be refused.
  aiChat(accountId: string, id: string): (AiChatItem & { deleted: boolean }) | null {
    const row = this.db
      .prepare(
        'SELECT id,kind,thread_id,title,created_at,updated_at,deleted_at FROM ai_chats WHERE account_id=? AND id=?'
      )
      .get(accountId, id) as (ChatRow & { deleted_at: number | null }) | undefined
    return row ? { ...chatItem(row), deleted: row.deleted_at !== null } : null
  }
  // A chat's newest turns (at most `limit`), oldest first.
  aiTurns(accountId: string, chatId: string, limit = AI_CHAT_TURNS): AiTurnRecord[] {
    return this.turnRows(
      this.db
        .prepare(
          'SELECT data FROM ai_turns WHERE account_id=? AND chat_id=? ORDER BY completed_at DESC,rowid DESC LIMIT ?'
        )
        .all(accountId, chatId, limit) as { data: string }[]
    ).reverse()
  }
  // The named turns of a chat, oldest first; only these are read and parsed.
  aiTurnsById(accountId: string, chatId: string, ids: string[]): AiTurnRecord[] {
    if (!ids.length) return []
    return this.turnRows(
      this.db
        .prepare(
          `SELECT data FROM ai_turns WHERE account_id=? AND chat_id=? AND id IN (${ids.map(() => '?').join(',')}) ORDER BY completed_at,rowid`
        )
        .all(accountId, chatId, ...ids) as { data: string }[]
    )
  }
  // Patch only the checkpoint so concurrent approval edits survive.
  saveAiMemory(accountId: string, chatId: string, id: string, checkpoint: NonNullable<AiTurnRecord['checkpoint']>) {
    if (this.aiChat(accountId, chatId)?.deleted !== false) return false
    return this.db.prepare(
      "UPDATE ai_turns SET data=json_set(data,'$.checkpoint',json(?)) WHERE account_id=? AND chat_id=? AND id=?"
    ).run(JSON.stringify(checkpoint), accountId, chatId, id).changes === 1
  }
  private turnRows(rows: { data: string }[]) {
    return rows.flatMap((row) => {
      const parsed = AiTurnRecord.safeParse(JSON.parse(row.data))
      return parsed.success ? [parsed.data] : []
    })
  }
  // Opening a chat is a use of it: retention keeps the chats used last.
  touchAiChat(accountId: string, id: string, at = Date.now()) {
    this.db
      .prepare('UPDATE ai_chats SET used_at=max(coalesce(used_at,0),?) WHERE account_id=? AND id=?')
      .run(at, accountId, id)
  }
  // Admits completed turns into a chat, creating it with the first one. A deleted chat takes no
  // more turns, and neither does one that `existing` says was stored when the request started but
  // is gone now (deleted for good), so a late answer never recreates it. Returns whether they
  // were stored. `keep` names chats open somewhere, which retention never removes.
  saveAiTurns(
    accountId: string,
    chat: Omit<AiChatItem, 'createdAt' | 'updatedAt'>,
    turns: AiTurnRecord[],
    existing = false,
    keep: string[] = []
  ) {
    const values = turns.map((turn) => AiTurnRecord.parse(turn))
    const item = AiChatItem.parse({ ...chat, createdAt: 0, updatedAt: 0 })
    const expected = existing
    return this.db.transaction(() => {
      const existing = this.aiChat(accountId, item.id)
      if (
        !values.length ||
        (expected && !existing) ||
        existing?.deleted ||
        (existing && existing.kind !== item.kind)
      )
        return false
      const at = Math.max(...values.map((turn) => turn.completedAt))
      if (!existing)
        this.db
          .prepare(
            'INSERT INTO ai_chats(account_id,id,kind,thread_id,title,created_at,updated_at) VALUES(?,?,?,?,?,?,?)'
          )
          .run(accountId, item.id, item.kind, item.threadId, item.title, at, at)
      else
        this.db
          .prepare('UPDATE ai_chats SET updated_at=max(updated_at,?) WHERE account_id=? AND id=?')
          .run(at, accountId, item.id)
      const insert = this.db.prepare(
        'INSERT OR IGNORE INTO ai_turns(account_id,chat_id,id,completed_at,data) VALUES(?,?,?,?,?)'
      )
      for (const turn of values)
        insert.run(accountId, item.id, turn.id, turn.completedAt, JSON.stringify(turn))
      // Retention: a chat keeps its summary and its newest answers up to AI_CHAT_TURNS in all, and
      // an account keeps the AI_CHATS chats answered or opened last, and every chat open
      // somewhere; older ones are removed for good.
      this.db
        .prepare(
          `DELETE FROM ai_turns WHERE account_id=? AND chat_id=? AND rowid IN (SELECT rowid FROM ai_turns WHERE account_id=? AND chat_id=? AND json_extract(data,'$.kind')<>'summary' ORDER BY completed_at DESC,rowid DESC LIMIT -1 OFFSET ?)`
        )
        .run(
          accountId,
          item.id,
          accountId,
          item.id,
          AI_CHAT_TURNS - (this.db.prepare(`SELECT count(*) AS count FROM ai_turns WHERE account_id=? AND chat_id=? AND json_extract(data,'$.kind')='summary'`).get(accountId, item.id) as { count: number }).count
        )
      if (!existing)
        this.db
          .prepare(
            'DELETE FROM ai_chats WHERE account_id=? AND rowid IN (SELECT rowid FROM (SELECT rowid,id FROM ai_chats WHERE account_id=? ORDER BY max(updated_at,coalesce(used_at,0)) DESC,id DESC LIMIT -1 OFFSET ?) WHERE id NOT IN (SELECT value FROM json_each(?)))'
          )
          .run(accountId, accountId, AI_CHATS, JSON.stringify([item.id, ...keep]))
      return true
    })()
  }
  // The questions the user asked in a chat, oldest first: their own words, which a proposed
  // recipient may come from.
  aiQuestions(accountId: string, chatId: string, limit = AI_CHAT_TURNS): string[] {
    return (
      this.db
        .prepare(
          "SELECT json_extract(data,'$.question') AS question FROM ai_turns WHERE account_id=? AND chat_id=? ORDER BY completed_at DESC,rowid DESC LIMIT ?"
        )
        .all(accountId, chatId, limit) as { question: string | null }[]
    )
      .map((row) => row.question ?? '')
      .reverse()
  }
  // Changes one proposal of a stored turn in a single transaction: `change` gets the stored event
  // and returns its next value, or null to leave it (and the turn) as it is. Returns the event as
  // stored afterwards, or null when the chat, turn or proposal is gone or the chat was deleted.
  // Main runs this synchronously, so two windows can never both see the same proposal pending.
  updateAiProposal(
    accountId: string,
    chatId: string,
    turnId: string,
    proposalId: string,
    change: (event: AiProposalEvent) => AiProposalEvent | null
  ): AiProposalEvent | null {
    return this.db.transaction(() => {
      if (this.aiChat(accountId, chatId)?.deleted !== false) return null
      const row = this.db
        .prepare('SELECT data FROM ai_turns WHERE account_id=? AND chat_id=? AND id=?')
        .get(accountId, chatId, turnId) as { data: string } | undefined
      const turn = row ? AiTurnRecord.safeParse(JSON.parse(row.data)) : null
      if (!turn?.success) return null
      const index = turn.data.events?.findIndex((event) => event.type === 'proposal' && event.id === proposalId) ?? -1
      const current = index >= 0 ? turn.data.events![index] : undefined
      if (current?.type !== 'proposal') return null
      const next = change(current)
      if (!next) return current
      const events = [...turn.data.events!]
      events[index] = AiProposalEvent.parse(next)
      this.db
        .prepare('UPDATE ai_turns SET data=? WHERE account_id=? AND chat_id=? AND id=?')
        .run(JSON.stringify(AiTurnRecord.parse({ ...turn.data, events })), accountId, chatId, turnId)
      return events[index] as AiProposalEvent
    })()
  }
  // An approval that was being carried out when the app stopped is never carried out again: it is
  // marked failed for the user to check, at every start.
  recoverAiProposals() {
    const rows = this.db
      .prepare(`SELECT rowid,data FROM ai_turns WHERE data LIKE '%"state":"approving"%'`)
      .all() as { rowid: number; data: string }[]
    const update = this.db.prepare('UPDATE ai_turns SET data=? WHERE rowid=?')
    for (const row of rows) {
      const turn = AiTurnRecord.safeParse(JSON.parse(row.data))
      if (!turn.success || !turn.data.events) continue
      const events = turn.data.events.map((event) =>
        event.type === 'proposal' && event.state === 'approving'
          ? {
              ...event,
              state: 'failed' as const,
              outcome: {
                ...(event.outcome ?? {}),
                at: Date.now(),
                message: 'Volplane closed while this was being done. Check your mail before trying again.'
              }
            }
          : event
      )
      update.run(JSON.stringify({ ...turn.data, events }), row.rowid)
    }
  }
  // The cost a provider reports after a request finished, on every stored copy of that turn.
  setAiCost(accountId: string, id: string, cost: number) {
    this.db.transaction(() => {
      for (const table of ['ai_turns', 'ai_summaries'])
        this.db
          .prepare(
            `UPDATE ${table} SET data=json_set(data,'$.cost',?) WHERE account_id=? AND json_extract(data,'$.id')=?`
          )
          .run(cost, accountId, id)
    })()
  }
  // Hides a chat until the deletion can no longer be undone; only the newest deletion can be,
  // so earlier ones are removed for good.
  deleteAiChat(accountId: string, id: string) {
    this.db.transaction(() => {
      this.purgeAiChats(accountId)
      this.db
        .prepare('UPDATE ai_chats SET deleted_at=? WHERE account_id=? AND id=? AND deleted_at IS NULL')
        .run(Date.now(), accountId, id)
    })()
  }
  // Undoes a deletion; the restored chat, or null when it is gone for good.
  restoreAiChat(accountId: string, id: string): AiChatItem | null {
    this.db
      .prepare('UPDATE ai_chats SET deleted_at=NULL WHERE account_id=? AND id=?')
      .run(accountId, id)
    const chat = this.aiChat(accountId, id)
    if (!chat) return null
    const { deleted: _deleted, ...item } = chat
    return item
  }
  // Removes deleted chats and their turns for good (for every account when none is named).
  purgeAiChats(accountId?: string) {
    if (accountId === undefined)
      this.db.prepare('DELETE FROM ai_chats WHERE deleted_at IS NOT NULL').run()
    else
      this.db
        .prepare('DELETE FROM ai_chats WHERE account_id=? AND deleted_at IS NOT NULL')
        .run(accountId)
  }
  // The newest chat that continues a conversation's summary, if it was not deleted.
  aiSummaryChat(accountId: string, threadId: string, summaryId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT c.id FROM ai_chats c WHERE c.account_id=? AND c.kind='summary' AND c.thread_id=? AND c.deleted_at IS NULL
         AND EXISTS (SELECT 1 FROM ai_turns t WHERE t.account_id=c.account_id AND t.chat_id=c.id AND t.id=?)
         ORDER BY c.updated_at DESC,c.rowid DESC LIMIT 1`
      )
      .get(accountId, threadId, summaryId) as { id: string } | undefined
    return row?.id ?? null
  }
  // A conversation's latest summary, kept until a newer one replaces it or the conversation is
  // removed from the cache.
  aiSummary(accountId: string, threadId: string): AiTurnRecord | null {
    const row = this.db
      .prepare('SELECT data FROM ai_summaries WHERE account_id=? AND thread_id=?')
      .get(accountId, threadId) as { data: string } | undefined
    if (!row) return null
    const parsed = AiTurnRecord.safeParse(JSON.parse(row.data))
    return parsed.success ? parsed.data : null
  }
  saveAiSummary(accountId: string, threadId: string, summary: AiTurnRecord) {
    const value = AiTurnRecord.parse(summary)
    this.db
      .prepare(
        'INSERT INTO ai_summaries(account_id,thread_id,data) VALUES(?,?,?) ON CONFLICT(account_id,thread_id) DO UPDATE SET data=excluded.data'
      )
      .run(accountId, threadId, JSON.stringify(value))
  }
  setting<T>(key: string, parse: (value: unknown) => T, fallback: T): T {
    const row = this.db.prepare('SELECT data FROM app_settings WHERE key=?').get(key) as
      | { data: string }
      | undefined
    if (!row) return fallback
    try {
      return parse(JSON.parse(row.data))
    } catch {
      return fallback
    }
  }
  saveSetting(key: string, value: unknown) {
    this.db
      .prepare('INSERT INTO app_settings(key,data) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data')
      .run(key, JSON.stringify(value))
  }
  // Unread inbox messages newer than a notification look-back point, newest first.
  unreadInboxSince(accountId: string, since: number) {
    const labels = this.sql.labels
    return this.parsed(
      accountId,
      this.db
        .prepare(
          `SELECT ${MESSAGE_COLUMNS.split(',').map((column) => `m.${column}`).join(',')} FROM messages m JOIN threads t ON t.account_id=m.account_id AND t.id=m.thread_id
           WHERE m.account_id=? AND t.inbox=1 AND m.date>?
           AND NOT EXISTS (SELECT 1 FROM notify_quiet q WHERE q.account_id=m.account_id AND q.message_id=m.id)
           AND ${hasLabel(labels, 'UNREAD')} AND ${hasLabel(labels, 'INBOX')}
           ORDER BY m.date DESC,m.id LIMIT 500`
        )
        .all(accountId, since) as MessageRow[]
    )
  }
  writingPreferences(accountId: string) {
    return this.db
      .prepare('SELECT id,text,created_at AS createdAt FROM writing_preferences WHERE account_id=? ORDER BY created_at,id')
      .all(accountId) as { id: string; text: string; createdAt: number }[]
  }
  saveWritingPreference(accountId: string, id: string, text: string) {
    this.db
      .prepare(
        'INSERT INTO writing_preferences(account_id,id,text,created_at) VALUES(?,?,?,?) ON CONFLICT(account_id,id) DO UPDATE SET text=excluded.text'
      )
      .run(accountId, id, text, Date.now())
  }
  deleteWritingPreference(accountId: string, id: string) {
    this.db.prepare('DELETE FROM writing_preferences WHERE account_id=? AND id=?').run(accountId, id)
  }
  schedules(accountId: string): Schedule[] {
    return (this.db.prepare('SELECT data FROM schedules WHERE account_id=? ORDER BY rowid DESC').all(accountId) as { data: string }[]).map((row) => Schedule.parse(JSON.parse(row.data)))
  }
  schedule(accountId: string, id: string): Schedule | null {
    const row = this.db.prepare('SELECT data FROM schedules WHERE account_id=? AND id=?').get(accountId, id) as { data: string } | undefined
    return row ? Schedule.parse(JSON.parse(row.data)) : null
  }
  saveSchedule(value: Schedule, expectedGeneration?: number) {
    return this.db.transaction(() => {
      const current = this.schedule(value.accountId, value.id)
      if (expectedGeneration !== undefined && current?.generation !== expectedGeneration) throw new Error('This scheduled time changed. Reopen it and try again.')
      const parsed = Schedule.parse(value)
      if (parsed.kind === 'send' && parsed.draftId && ['pending', 'someday', 'checking', 'queued', 'overdue', 'changed'].includes(parsed.state)) {
        if (this.schedules(parsed.accountId).some((other) => other.id !== parsed.id && other.draftId === parsed.draftId && ['pending', 'someday', 'checking', 'queued', 'overdue', 'changed'].includes(other.state))) throw new Error('This draft is already scheduled. Change its time instead.')
      }
      this.db.prepare('INSERT INTO schedules(account_id,id,data) VALUES(?,?,?) ON CONFLICT(account_id,id) DO UPDATE SET data=excluded.data').run(parsed.accountId, parsed.id, JSON.stringify(parsed))
      return parsed
    })()
  }
  // What identifies an attachment's cached bytes: its metadata, less the charset a later build began
  // to keep (so bytes cached before it still match).
  private static attachmentIdentity({ charset: _charset, ...metadata }: import('../shared/contracts').Attachment) {
    return JSON.stringify(metadata)
  }
  attachment(
    accountId: string,
    messageId: string,
    metadata: import('../shared/contracts').Attachment
  ) {
    const row = this.db
      .prepare(
        'SELECT metadata,bytes FROM attachment_cache WHERE account_id=? AND message_id=? AND part_id=?'
      )
      .get(accountId, messageId, metadata.id) as { metadata: string; bytes: Buffer } | undefined
    return row?.metadata === MailRepository.attachmentIdentity(metadata) ? row.bytes : null
  }
  // The parts of this conversation whose bytes the attachment cache holds for the metadata the
  // cached message carries now, as `messageId/partId`.
  downloadedAttachments(accountId: string, thread: Thread) {
    const wanted = new Map(
      thread.messages.flatMap((message) =>
        message.attachments.map((attachment) => [
          `${message.id}/${attachment.id}`,
          MailRepository.attachmentIdentity(attachment)
        ])
      )
    )
    if (!wanted.size) return new Set<string>()
    const rows = this.db
      .prepare(
        'SELECT message_id,part_id,metadata FROM attachment_cache WHERE account_id=? AND message_id IN (SELECT value FROM json_each(?))'
      )
      .all(accountId, JSON.stringify(thread.messages.map((message) => message.id))) as {
      message_id: string
      part_id: string
      metadata: string
    }[]
    return new Set(
      rows
        .map((row) => `${row.message_id}/${row.part_id}`)
        .filter((key, index) => wanted.get(key) === rows[index]!.metadata)
    )
  }
  saveAttachment(
    accountId: string,
    messageId: string,
    metadata: import('../shared/contracts').Attachment,
    bytes: Buffer
  ) {
    if (bytes.length > 50000000) throw new Error('Attachment exceeds the 50 MB cache limit.')
    this.db.transaction(() => {
      this.db
        .prepare(
          'INSERT INTO attachment_cache(account_id,message_id,part_id,metadata,bytes,fetched_at) VALUES(?,?,?,?,?,?) ON CONFLICT(account_id,message_id,part_id) DO UPDATE SET metadata=excluded.metadata,bytes=excluded.bytes,fetched_at=excluded.fetched_at'
        )
        .run(accountId, messageId, metadata.id, MailRepository.attachmentIdentity(metadata), bytes, Date.now())
      let size = this.db
        .prepare('SELECT coalesce(sum(length(bytes)),0) AS size FROM attachment_cache')
        .get() as { size: number }
      while (size.size > ATTACHMENT_CACHE) {
        this.db
          .prepare(
            'DELETE FROM attachment_cache WHERE rowid=(SELECT rowid FROM attachment_cache ORDER BY fetched_at,rowid LIMIT 1)'
          )
          .run()
        size = this.db
          .prepare('SELECT coalesce(sum(length(bytes)),0) AS size FROM attachment_cache')
          .get() as { size: number }
      }
    })()
  }
  workflow(accountId: string): WorkflowState {
    const row = this.db
      .prepare('SELECT data FROM personal_workflow WHERE account_id=?')
      .get(accountId) as { data: string } | undefined
    return row ? WorkflowState.parse(JSON.parse(row.data)) : defaultWorkflow()
  }
  editWorkflow(accountId: string, revision: number, edit: (state: WorkflowState) => void) {
    return this.db.transaction(() => {
      const state = this.workflow(accountId)
      if (state.revision !== revision)
        throw new Error('Personal settings changed. Reopen and try again.')
      edit(state)
      state.revision++
      const value = WorkflowState.parse(state)
      this.db
        .prepare(
          'INSERT INTO personal_workflow(account_id,data) VALUES(?,?) ON CONFLICT(account_id) DO UPDATE SET data=excluded.data'
        )
        .run(accountId, JSON.stringify(value))
      return value
    })()
  }
  saveContentFiles(
    accountId: string,
    content: WorkflowContent,
    files: { metadata: DraftFile; bytes: Buffer }[],
    revision: number
  ) {
    return this.db.transaction(() => {
      const state = this.editWorkflow(accountId, revision, (state) => {
        state.contents.push(content)
      })
      for (const file of files)
        this.db
          .prepare(
            'INSERT INTO content_files(account_id,content_id,id,metadata,bytes) VALUES(?,?,?,?,?)'
          )
          .run(accountId, content.id, file.metadata.id, JSON.stringify(file.metadata), file.bytes)
      return state
    })()
  }
  contentFiles(accountId: string, id: string) {
    return (
      this.db
        .prepare('SELECT metadata,bytes FROM content_files WHERE account_id=? AND content_id=?')
        .all(accountId, id) as { metadata: string; bytes: Buffer }[]
    ).map((file) => ({ metadata: JSON.parse(file.metadata) as DraftFile, bytes: file.bytes }))
  }
  deleteContent(accountId: string, id: string, revision: number) {
    return this.db.transaction(() => {
      const state = this.editWorkflow(accountId, revision, (state) => {
        state.contents = state.contents.filter((content) => content.id !== id)
        if (state.signatureId === id) state.signatureId = null
      })
      this.db
        .prepare('DELETE FROM content_files WHERE account_id=? AND content_id=?')
        .run(accountId, id)
      return state
    })()
  }
  // Every cached conversation, read whole. Only for small, bounded caches and tests: lists and
  // background work read `recentThreads` or the row columns instead.
  cachedThreads(accountId: string, inboxOnly = false): Thread[] {
    return (
      this.db
        .prepare(`SELECT id FROM threads WHERE account_id=? ${inboxOnly ? 'AND inbox=1' : ''}`)
        .all(accountId) as { id: string }[]
    ).flatMap(({ id }) => {
      const thread = this.thread(accountId, id)
      return thread ? [thread] : []
    })
  }
  // The newest cached conversations, read whole: at most `limit`, newest first, in the Inbox
  // only, with a message newer than `since`, or with a message carrying `label`, when asked.
  recentThreads(
    accountId: string,
    options: { limit: number; since?: number; inboxOnly?: boolean; label?: string }
  ): Thread[] {
    const args: (string | number)[] = [accountId]
    let where = 'account_id=?'
    if (options.inboxOnly) where += ' AND inbox=1'
    if (options.since !== undefined) {
      where += ' AND date>=?'
      args.push(options.since)
    }
    if (options.label) {
      where += ` AND EXISTS (SELECT 1 FROM json_each(json_extract(row,'$.labels')) WHERE value=?)`
      args.push(options.label)
    }
    return (
      this.db
        .prepare(`SELECT id FROM threads WHERE ${where} ${ROW_ORDER} LIMIT ?`)
        .all(...args, options.limit) as { id: string }[]
    ).flatMap(({ id }) => {
      const thread = this.thread(accountId, id)
      return thread ? [thread] : []
    })
  }
  // Inbox conversations automatic cleanup may consider (automation.ts decides): read, older than
  // `cutoff`, in Promotions or Social and without a protecting label, newest first.
  cleanupCandidates(accountId: string, cutoff: number, limit: number): Thread[] {
    return (
      this.db
        .prepare(
          `SELECT id FROM threads WHERE account_id=? AND inbox=1 AND unread=0 AND starred=0 AND trash=0 AND spam=0 AND date<?
           AND EXISTS (SELECT 1 FROM json_each(json_extract(row,'$.labels')) WHERE value IN ('CATEGORY_PROMOTIONS','CATEGORY_SOCIAL'))
           AND NOT EXISTS (SELECT 1 FROM json_each(json_extract(row,'$.labels')) WHERE value IN ('STARRED','IMPORTANT','SENT','DRAFT'))
           ${ROW_ORDER} LIMIT ?`
        )
        .all(accountId, cutoff, limit) as { id: string }[]
    ).flatMap(({ id }) => {
      const thread = this.thread(accountId, id)
      return thread ? [thread] : []
    })
  }
  // The IDs of every cached conversation.
  threadIds(accountId: string): Set<string> {
    return new Set(
      (this.db.prepare('SELECT id FROM threads WHERE account_id=?').all(accountId) as { id: string }[]).map(
        (row) => row.id
      )
    )
  }
  saveDraft(draft: Draft) {
    const value = Draft.parse(draft)
    const previous = this.db
      .prepare('SELECT data FROM drafts WHERE account_id=? AND id=?')
      .get(value.accountId, value.id) as { data: string } | undefined
    const prior = previous ? Draft.parse(JSON.parse(previous.data)) : null
    // A discard is final: no later write, however it raced, may bring the draft back.
    if (prior?.state === 'discarded' && value.state !== 'discarded')
      throw new Error('Draft was discarded.')
    value.version = prior ? prior.version + 1 : 0
    this.db
      .prepare(
        'INSERT INTO drafts(account_id,id,data) VALUES(?,?,?) ON CONFLICT(account_id,id) DO UPDATE SET data=excluded.data'
      )
      .run(value.accountId, value.id, JSON.stringify(value))
    return value
  }
  draft(accountId: string, id: string): Draft {
    const row = this.db
      .prepare('SELECT data FROM drafts WHERE account_id=? AND id=?')
      .get(accountId, id) as { data: string } | undefined
    if (!row) throw new Error('Draft unavailable.')
    return Draft.parse(JSON.parse(row.data))
  }
  // Every Gmail draft any draft of the account names, discarded and sent ones too (a discard's
  // Gmail copy goes only after its Undo).
  draftProviderIds(accountId: string) {
    return new Set(
      (
        this.db
          .prepare("SELECT json_extract(data,'$.providerDraftId') AS id FROM drafts WHERE account_id=? AND json_extract(data,'$.providerDraftId') IS NOT NULL")
          .all(accountId) as { id: string }[]
      ).map((row) => row.id)
    )
  }
  // A draft of Gmail's own, kept with its files in one step; null when a draft already names that
  // Gmail draft (another adoption, or an upload that recorded it meanwhile).
  adoptDraft(draft: Draft, files: { metadata: DraftFile; bytes: Buffer }[]) {
    return this.db.transaction(() => {
      if (draft.providerDraftId && this.draftProviderIds(draft.accountId).has(draft.providerDraftId)) return null
      this.saveDraft(draft)
      return files.length ? this.addDraftFiles(draft.accountId, draft.id, files, (current) => current) : this.draft(draft.accountId, draft.id)
    })()
  }
  drafts(accountId: string) {
    return (
      this.db
        .prepare(
          "SELECT data FROM drafts WHERE account_id=? AND json_extract(data,'$.state') NOT IN ('discarded','sent') ORDER BY rowid DESC"
        )
        .all(accountId) as { data: string }[]
    ).map((row) => Draft.parse(JSON.parse(row.data)))
  }
  editDraft(accountId: string, id: string, revision: number, fields: DraftFields) {
    return this.db.transaction(() => {
      const draft = this.draft(accountId, id)
      if (draft.sendId || draft.state === 'sent') {
        for (const file of fields.attachments) {
          const owned = this.draftFile(accountId, id, file.id)
          if (!owned || JSON.stringify(owned.metadata) !== JSON.stringify(file))
            throw new Error('Attachment unavailable.')
        }
        if (JSON.stringify(fields) !== JSON.stringify(draft.fields)) {
          draft.recoveries.push({
            id: randomUUID(),
            kind: 'window',
            raw: null,
            createdAt: Date.now(),
            fields,
            providerMessageId: null
          })
          draft.error = 'Your other-window edit was preserved. Open it as a new draft.'
          return this.saveDraft(draft)
        }
        return draft
      }
      if (draft.state === 'discarded' || draft.pending?.action === 'delete')
        throw new Error('Draft was discarded or is being discarded.')
      for (const file of fields.attachments) {
        const owned = this.draftFile(accountId, id, file.id)
        if (!owned || JSON.stringify(owned.metadata) !== JSON.stringify(file))
          throw new Error('Attachment unavailable.')
      }
      if (draft.revision !== revision) {
        draft.recoveries.push({
          id: randomUUID(),
          kind: 'window',
          raw: null,
          createdAt: Date.now(),
          fields,
          providerMessageId: null
        })
        draft.error = 'A newer edit exists. Your attempted edit is preserved.'
        draft.state = 'conflict'
      } else {
        draft.fields = fields
        draft.revision++
        draft.updatedAt = Date.now()
        if (
          draft.state !== 'conflict' &&
          draft.state !== 'uncertain' &&
          draft.state !== 'uploading'
        )
          draft.state = 'local'
        draft.error = null
      }
      return this.saveDraft(draft)
    })()
  }
  draftFile(accountId: string, id: string, fileId: string) {
    const row = this.db
      .prepare('SELECT metadata,bytes FROM draft_files WHERE account_id=? AND draft_id=? AND id=?')
      .get(accountId, id, fileId) as { metadata: string; bytes: Buffer } | undefined
    return row ? { metadata: JSON.parse(row.metadata) as DraftFile, bytes: row.bytes } : null
  }
  addDraftFiles(
    accountId: string,
    id: string,
    files: { metadata: DraftFile; bytes: Buffer }[],
    update: (draft: Draft) => Draft
  ) {
    return this.db.transaction(() => {
      const draft = this.draft(accountId, id)
      if (draft.sendId || ['sent', 'discarded'].includes(draft.state))
        throw new Error('This draft is in Outbox or already sent.')
      for (const file of files)
        this.db
          .prepare(
            'INSERT INTO draft_files(account_id,draft_id,id,metadata,bytes) VALUES(?,?,?,?,?)'
          )
          .run(accountId, id, file.metadata.id, JSON.stringify(file.metadata), file.bytes)
      return this.saveDraft(update(draft))
    })()
  }
  // Removes the given files of a draft, but for those its fields or a kept version still name.
  dropDraftFiles(accountId: string, id: string, fileIds: string[]) {
    this.db.transaction(() => {
      const draft = this.draft(accountId, id)
      const named = new Set(
        [...draft.fields.attachments, ...draft.recoveries.flatMap((recovery) => recovery.fields.attachments)].map((file) => file.id)
      )
      const remove = this.db.prepare('DELETE FROM draft_files WHERE account_id=? AND draft_id=? AND id=?')
      for (const fileId of fileIds) if (!named.has(fileId)) remove.run(accountId, id, fileId)
    })()
  }
  recoverDrafts(accountId: string) {
    for (const draft of this.drafts(accountId))
      if (draft.state === 'uploading') {
        draft.state = 'uncertain'
        draft.error =
          draft.pending?.action === 'delete'
            ? 'Discard interrupted. Check Gmail to finish discarding.'
            : 'Gmail save interrupted. Check Gmail before saving again.'
        this.saveDraft(draft)
      }
  }
  promoteDraftFile(
    accountId: string,
    id: string,
    revision: number,
    metadata: DraftFile,
    fields: DraftFields
  ) {
    return this.db.transaction(() => {
      const draft = this.draft(accountId, id),
        file = this.draftFile(accountId, id, metadata.id)
      if (
        draft.sendId ||
        ['sent', 'discarded'].includes(draft.state) ||
        draft.revision !== revision ||
        !file ||
        metadata.filename !== file.metadata.filename ||
        metadata.size !== file.metadata.size ||
        metadata.sha256 !== file.metadata.sha256
      )
        throw new Error('Draft changed. Select the attachment again.')
      this.db
        .prepare('UPDATE draft_files SET metadata=? WHERE account_id=? AND draft_id=? AND id=?')
        .run(JSON.stringify(metadata), accountId, id, metadata.id)
      draft.fields = fields
      draft.revision++
      draft.updatedAt = Date.now()
      if (!['conflict', 'uncertain', 'uploading'].includes(draft.state)) draft.state = 'local'
      return this.saveDraft(draft)
    })()
  }
  beginSend(operation: SendOperation, schedule?: Schedule) {
    return this.db.transaction(() => {
      const previous = this.send(operation.accountId, operation.id)
      if (!previous || previous.state !== 'delayed' || operation.state !== 'submitting' || operation.attempts !== previous.attempts + 1) throw new Error('Send ownership changed before submission.')
      // The timer is handed over with the first attempt; a deliberate retry of that send has none left to hand over.
      if (operation.scheduleId && previous.attempts === 0) {
        const current = this.schedule(operation.accountId, operation.scheduleId)
        if (!schedule || !current || current.generation !== operation.scheduleGeneration || current.state !== 'queued' || current.sendId !== operation.id || current.handoffAt !== null || JSON.stringify(current.finalCheck) !== JSON.stringify(schedule.finalCheck)) throw new Error('The scheduled time changed before sending.')
        this.saveSchedule(schedule)
      }
      this.saveSend(operation)
    })()
  }
  saveSend(operation: SendOperation) {
    const value = SendOperation.parse(operation)
    const previous = this.send(value.accountId, value.id)
    if (
      previous &&
      ['raw', 'sha256', 'messageId', 'draftId', 'revision', 'threadId', 'scheduleId', 'scheduleGeneration'].some(
        (key) => previous[key as keyof SendOperation] !== value[key as keyof SendOperation]
      )
    )
      throw new Error('A submitted send identity is immutable.')
    if (
      previous &&
      (value.history.length < previous.history.length ||
        previous.history.some((attempt, index) => {
          const next = value.history[index]
          return (
            !next ||
            next.startedAt !== attempt.startedAt ||
            (attempt.providerMessageId !== null &&
              next.providerMessageId !== attempt.providerMessageId) ||
            (attempt.providerThreadId !== null &&
              next.providerThreadId !== attempt.providerThreadId)
          )
        }))
    )
      throw new Error('Send attempt identities are append-only.')
    this.db
      .prepare(
        'INSERT INTO send_operations(account_id,id,data) VALUES(?,?,?) ON CONFLICT(account_id,id) DO UPDATE SET data=excluded.data'
      )
      .run(value.accountId, value.id, JSON.stringify(value))
    return value
  }
  send(accountId: string, id: string): SendOperation | null {
    const row = this.db
      .prepare('SELECT data FROM send_operations WHERE account_id=? AND id=?')
      .get(accountId, id) as { data: string } | undefined
    return row ? SendOperation.parse(JSON.parse(row.data)) : null
  }
  // A send's state alone, without parsing its whole MIME: timers ask for it every second.
  sendStatus(accountId: string, id: string) {
    return (
      (this.db
        .prepare("SELECT json_extract(data,'$.state') AS state, json_extract(data,'$.error') AS error FROM send_operations WHERE account_id=? AND id=?")
        .get(accountId, id) as { state: SendOperation['state']; error: string | null } | undefined) ?? null
    )
  }
  sends(accountId: string): SendOperation[] {
    return (
      this.db
        .prepare('SELECT data FROM send_operations WHERE account_id=? ORDER BY rowid DESC')
        .all(accountId) as { data: string }[]
    ).map((row) => SendOperation.parse(JSON.parse(row.data)))
  }
  freezeSend(operation: SendOperation, version: number) {
    return this.db.transaction(() => {
      const draft = this.draft(operation.accountId, operation.draftId)
      if (
        draft.sendId ||
        draft.revision !== operation.revision ||
        draft.version !== version ||
        !['local', 'synced', 'error'].includes(draft.state) ||
        draft.pending
      )
        throw new Error('Draft changed. Review it before sending.')
      if (operation.scheduleId) {
        const schedule = this.schedule(operation.accountId, operation.scheduleId)
        if (!schedule || schedule.generation !== operation.scheduleGeneration || schedule.state !== 'checking' || schedule.sendId || schedule.draftId !== draft.id || schedule.draftRevision !== draft.revision) throw new Error('The scheduled send changed. Review it in Scheduled.')
        schedule.sendId = operation.id
        schedule.state = 'queued'
        schedule.updatedAt = Date.now()
        this.saveSchedule(schedule)
      }
      this.saveSend(operation)
      draft.sendId = operation.id
      const saved = this.saveDraft(draft)
      if (operation.scheduleId) {
        const schedule = this.schedule(operation.accountId, operation.scheduleId)!
        schedule.draftVersion = saved.version
        this.saveSchedule(schedule)
      }
      return saved
    })()
  }
  finishSend(operation: SendOperation, accepted: boolean) {
    return this.db.transaction(() => {
      const draft = this.draft(operation.accountId, operation.draftId)
      this.saveSend(operation)
      if (draft.sendId !== operation.id) throw new Error('Send ownership changed.')
      if (accepted) draft.state = 'sent'
      else draft.sendId = null
      return this.saveDraft(draft)
    })()
  }
  contactHeaders(accountId: string) {
    return (
      this.db
        .prepare(
          `SELECT ${this.sql.from} AS sender,${this.sql.to} AS recipient FROM messages m WHERE account_id=? ORDER BY date DESC LIMIT 400`
        )
        .all(accountId) as { sender: string; recipient: string }[]
    ).flatMap((row) => [row.sender, row.recipient])
  }
  // One account-partitioned durable journal; app restart never resubmits writes.
  saveOperation(operation: MailOperation) {
    const value = MailOperation.parse(operation)
    this.db
      .prepare(
        'INSERT INTO mail_operations(account_id,id,data) VALUES(?,?,?) ON CONFLICT(account_id,id) DO UPDATE SET data=excluded.data'
      )
      .run(value.accountId, value.id, JSON.stringify(value))
  }
  operations(accountId: string): MailOperation[] {
    return (
      this.db
        .prepare(
          'SELECT data FROM mail_operations WHERE account_id=? ORDER BY rowid DESC LIMIT 100'
        )
        .all(accountId) as { data: string }[]
    ).map((row) => MailOperation.parse(JSON.parse(row.data)))
  }
  operation(accountId: string, id: string): MailOperation | null {
    const row = this.db
      .prepare('SELECT data FROM mail_operations WHERE account_id=? AND id=?')
      .get(accountId, id) as { data: string } | undefined
    return row ? MailOperation.parse(JSON.parse(row.data)) : null
  }
  // Every batch of one bulk action, however old.
  operationGroup(accountId: string, groupId: string): MailOperation[] {
    return (
      this.db
        .prepare(
          "SELECT data FROM mail_operations WHERE account_id=? AND json_extract(data,'$.group.id')=?"
        )
        .all(accountId, groupId) as { data: string }[]
    ).map((row) => MailOperation.parse(JSON.parse(row.data)))
  }
  // Every Undo made of these operations (their compensations, by `undoOf`), however old.
  compensations(accountId: string, ids: string[]): MailOperation[] {
    if (!ids.length) return []
    return (
      this.db
        .prepare(
          "SELECT data FROM mail_operations WHERE account_id=? AND json_extract(data,'$.undoOf') IN (SELECT value FROM json_each(?))"
        )
        .all(accountId, JSON.stringify(ids)) as { data: string }[]
    ).map((row) => MailOperation.parse(JSON.parse(row.data)))
  }
  unresolvedOperations(accountId: string): MailOperation[] {
    // Review-needed failures outlive the bounded recent-history projection, and so do the newest
    // 50 Undos that kept labels another client changed (`preserved`), though they reconciled.
    // Returning them does not queue them: recovery and replay inspect state.
    const rows = this.db
      .prepare(
        "SELECT data FROM mail_operations WHERE account_id=? AND (json_extract(data,'$.state') IN ('submitting','uncertain','queued','confirmed') OR EXISTS (SELECT 1 FROM json_each(json_extract(data,'$.items')) WHERE json_extract(value,'$.state') IN ('submitting','uncertain','queued','confirmed','failed')))"
      )
      .all(accountId) as { data: string }[]
    const kept = this.db
      .prepare(
        "SELECT data FROM mail_operations WHERE account_id=? AND json_extract(data,'$.state')='reconciled' AND EXISTS (SELECT 1 FROM json_each(json_extract(data,'$.items')) WHERE json_array_length(json_extract(value,'$.preserved')) > 0) ORDER BY json_extract(data,'$.createdAt') DESC LIMIT 50"
      )
      .all(accountId) as { data: string }[]
    const operations = [...rows, ...kept].map((row) => MailOperation.parse(JSON.parse(row.data)))
    return [...new Map(operations.map((operation) => [operation.id, operation])).values()]
  }
  recoverOperations(accountId: string) {
    // Boot-only recovery. Ordinary journal reads NEVER mutate a live submission.
    this.db.transaction(() => {
      for (const operation of this.unresolvedOperations(accountId)) {
        if (
          operation.state !== 'submitting' &&
          !operation.items.some((item) => item.state === 'submitting')
        )
          continue
        for (const item of operation.items) {
          if (item.state === 'submitting') {
            item.state = 'uncertain'
            item.error = 'Action interrupted. Check again before retrying.'
            item.undoable = false
          } else if (item.state === 'queued') {
            item.state = 'failed'
            item.error = 'Action interrupted before it reached this message.'
          }
        }
        operation.state = operation.items.some((item) => item.state === 'uncertain')
          ? 'uncertain'
          : 'confirmed'
        this.saveOperation(operation)
      }
    })()
  }
  saveUndo(original: MailOperation, undo: MailOperation) {
    this.db.transaction(() => {
      this.saveOperation(original)
      this.saveOperation(undo)
    })()
  }
  // Clean start's runs, newest first.
  cleanRun(accountId: string, id?: string): CleanStart | null {
    const row = (
      id
        ? this.db.prepare('SELECT data FROM clean_runs WHERE account_id=? AND id=?').get(accountId, id)
        : this.db.prepare('SELECT data FROM clean_runs WHERE account_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(accountId)
    ) as { data: string } | undefined
    return row ? CleanStart.parse(JSON.parse(row.data)) : null
  }
  saveCleanRun(run: CleanStart) {
    const value = CleanStart.parse(run)
    this.db
      .prepare(
        'INSERT INTO clean_runs(account_id,id,created_at,data) VALUES(?,?,?,?) ON CONFLICT(account_id,id) DO UPDATE SET data=excluded.data'
      )
      .run(value.accountId, value.id, value.createdAt, JSON.stringify(value))
    return value
  }
  // Stores a new run with the messages it froze, each conversation's messages together in the
  // order the conversations were listed.
  freezeClean(run: CleanStart, items: { messageId: string; threadId: string }[]) {
    this.db.transaction(() => {
      // Only the latest run is offered (its progress and Undo); the one before it stays while
      // sync may still meet its changes in history, and older ones go.
      const older = (
        this.db
          .prepare('SELECT id FROM clean_runs WHERE account_id=? ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET 1')
          .all(run.accountId) as { id: string }[]
      ).map((row) => row.id)
      for (const id of older)
        for (const table of ['clean_items', 'clean_batches', 'clean_runs'])
          this.db.prepare(`DELETE FROM ${table} WHERE account_id=? AND ${table === 'clean_runs' ? 'id' : 'run_id'}=?`).run(run.accountId, id)
      this.saveCleanRun(run)
      const order = new Map<string, number>()
      for (const item of items) if (!order.has(item.threadId)) order.set(item.threadId, order.size)
      const insert = this.db.prepare(
        'INSERT OR IGNORE INTO clean_items(account_id,run_id,message_id,thread_id,position) VALUES(?,?,?,?,?)'
      )
      for (const item of items) insert.run(run.accountId, run.id, item.messageId, item.threadId, order.get(item.threadId)!)
    })()
  }
  // The next messages no batch took yet: whole conversations in order, at most `limit` messages
  // (a conversation larger than that alone is split).
  cleanTake(accountId: string, runId: string, limit: number) {
    const rows = this.db
      .prepare(
        'SELECT message_id AS messageId,thread_id AS threadId,position FROM clean_items WHERE account_id=? AND run_id=? AND batch IS NULL ORDER BY position,message_id LIMIT ?'
      )
      .all(accountId, runId, limit + 1) as { messageId: string; threadId: string; position: number }[]
    if (rows.length <= limit) return rows.map(({ messageId, threadId }) => ({ messageId, threadId }))
    const last = rows[limit]!.position
    const whole = rows.slice(0, limit).filter((row) => row.position !== last)
    return (whole.length ? whole : rows.slice(0, limit)).map(({ messageId, threadId }) => ({ messageId, threadId }))
  }
  cleanBatches(accountId: string, runId: string): MailOperation[] {
    return (
      this.db.prepare('SELECT data FROM clean_batches WHERE account_id=? AND run_id=? ORDER BY rowid').all(accountId, runId) as {
        data: string
      }[]
    ).map((row) => CleanBatch.parse(JSON.parse(row.data)))
  }
  cleanBatch(accountId: string, id: string): MailOperation | null {
    const row = this.db.prepare('SELECT data FROM clean_batches WHERE account_id=? AND id=?').get(accountId, id) as
      | { data: string }
      | undefined
    return row ? CleanBatch.parse(JSON.parse(row.data)) : null
  }
  // Journals a batch (or an Undo's compensation) of a run; a new batch takes its messages, so
  // nothing takes them twice.
  saveCleanBatch(runId: string, operation: MailOperation, take = false) {
    const value = CleanBatch.parse(operation)
    this.db.transaction(() => {
      this.db
        .prepare(
          'INSERT INTO clean_batches(account_id,run_id,id,data) VALUES(?,?,?,?) ON CONFLICT(account_id,id) DO UPDATE SET data=excluded.data'
        )
        .run(value.accountId, runId, value.id, JSON.stringify(value))
      if (take) {
        const mark = this.db.prepare('UPDATE clean_items SET batch=? WHERE account_id=? AND run_id=? AND message_id=?')
        for (const item of value.items) mark.run(value.group!.index, value.accountId, runId, item.messageId)
      }
    })()
    return value
  }
  // A batch that never reached Gmail: its messages go back to be taken again, and it goes.
  releaseCleanBatch(accountId: string, runId: string, id: string) {
    this.db.transaction(() => {
      const batch = this.cleanBatch(accountId, id)
      if (!batch || batch.undoOf) return
      this.db
        .prepare('UPDATE clean_items SET batch=NULL,state=NULL WHERE account_id=? AND run_id=? AND batch=?')
        .run(accountId, runId, batch.group!.index)
      this.db.prepare('DELETE FROM clean_batches WHERE account_id=? AND id=?').run(accountId, id)
    })()
  }
  // What became of messages: `archived` (Gmail confirmed the change), `unchanged` (archived
  // already, so nothing of the run's), `failed`, `restored` by Undo, or `kept` (Undo left them as a
  // later change made them, or couldn't restore them).
  markClean(accountId: string, runId: string, ids: string[], state: CleanItemState) {
    const mark = this.db.prepare('UPDATE clean_items SET state=? WHERE account_id=? AND run_id=? AND message_id=?')
    this.db.transaction(() => {
      for (const id of ids) mark.run(state, accountId, runId, id)
    })()
  }
  // Messages Gmail didn't change after all, for a later batch to take again.
  retakeClean(accountId: string, runId: string, ids: string[]) {
    const mark = this.db.prepare('UPDATE clean_items SET batch=NULL,state=NULL WHERE account_id=? AND run_id=? AND message_id=?')
    this.db.transaction(() => {
      for (const id of ids) mark.run(accountId, runId, id)
    })()
  }
  // A settled batch or compensation in one transaction: its journal entry, its label change on the
  // cached copies of `apply`, and what became of its messages.
  cleanSettled(
    runId: string,
    operation: MailOperation,
    apply: { messageId: string; threadId: string }[],
    delta: LabelDelta,
    marks: [string[], CleanItemState][]
  ) {
    this.db.transaction(() => {
      this.saveCleanBatch(runId, operation)
      if (apply.length) this.applyLabels(operation.accountId, apply, delta)
      for (const [ids, state] of marks) if (ids.length) this.markClean(operation.accountId, runId, ids, state)
    })()
  }
  // A run's conversations by what became of them: archived (every message archived, or archived
  // already), failed (any failed), and of the archived ones undone (every message the run changed
  // given back) and kept (any left as a later change made it).
  cleanCounts(accountId: string, runId: string) {
    const row = this.db
      .prepare(
        `SELECT count(*) AS conversations,
          sum(done=total) AS archived, sum(failed>0) AS failed,
          sum(restored>0 AND restored+unchanged=total) AS undone, sum(kept>0) AS kept, sum(still>0 AND kept=0) AS left FROM (
            SELECT count(*) AS total,
              sum(state IN ('archived','unchanged','restored','kept')) AS done,
              sum(state='failed') AS failed,
              sum(state='restored') AS restored,
              sum(state='unchanged') AS unchanged,
              sum(state='kept') AS kept,
              sum(state='archived') AS still
            FROM clean_items WHERE account_id=? AND run_id=? GROUP BY thread_id)`
      )
      .get(accountId, runId) as Record<string, number | null>
    const value = (key: string) => row[key] ?? 0
    return {
      conversations: value('conversations'),
      archived: value('archived'),
      failed: value('failed'),
      undone: value('undone'),
      kept: value('kept'),
      left: value('left')
    }
  }
  // Which of these label changes history reports are Clean start's own, already shown by the
  // cache: Inbox taken from a message a run archived (`-` and the ID), or given back to one its
  // Undo restored (`+`), whose cached copy shows that Inbox state, or which isn't cached. Sync
  // doesn't read those conversations again for them (src/main/mail/sync.ts).
  cleanEchoes(accountId: string, events: { messageId: string; added: boolean }[]) {
    const echoes = new Set<string>()
    if (!events.length) return echoes
    const own = this.db.prepare(
      "SELECT 1 FROM clean_items WHERE account_id=? AND message_id=? AND state=? LIMIT 1"
    )
    const cached = this.db.prepare(`SELECT ${MESSAGE_SQL.labels} AS labels FROM messages m WHERE account_id=? AND id=?`)
    for (const { messageId, added } of events) {
      if (!own.get(accountId, messageId, added ? 'restored' : 'archived')) continue
      const row = cached.get(accountId, messageId) as { labels: string | null } | undefined
      const inbox = row ? (JSON.parse(row.labels ?? '[]') as string[]).includes('INBOX') : added
      if (inbox === added) echoes.add(`${added ? '+' : '-'}${messageId}`)
    }
    return echoes
  }
  // A label change Gmail confirmed for these messages, shown in the cached conversations that hold
  // them (labels and the Inbox list), as an action's read of Gmail would show it. Every conversation
  // named counts as changed now, cached or not, so a read of one begun earlier (the background
  // download, a search) is not stored over it.
  applyLabels(accountId: string, items: { messageId: string; threadId: string }[], delta: LabelDelta) {
    const byThread = new Map<string, Set<string>>()
    for (const item of items) byThread.set(item.threadId, (byThread.get(item.threadId) ?? new Set()).add(item.messageId))
    const threads: Thread[] = []
    for (const [threadId, ids] of byThread) {
      const thread = this.thread(accountId, threadId)
      if (!thread) continue
      threads.push({
        ...thread,
        messages: thread.messages.map((message) =>
          ids.has(message.id)
            ? {
                ...message,
                labels: [...new Set([...message.labels.filter((label) => !delta.remove.includes(label)), ...delta.add])]
              }
            : message
        )
      })
    }
    this.db.transaction(() => {
      if (threads.length) this.cacheAction(accountId, threads)
      this.generation++
      for (const threadId of byThread.keys()) this.changes.set(`${accountId}\u0000${threadId}`, this.generation)
    })()
  }
  // An action's read of Gmail (its preflight or reconcile): the conversations' current labels,
  // and the Inbox list follows them, an action that brings one back into the Inbox included.
  cacheAction(accountId: string, threads: Thread[], operation?: MailOperation) {
    this.db.transaction(() => {
      this.commit(accountId, threads, [], this.state(accountId), false, true)
      for (const thread of threads)
        this.db
          .prepare('UPDATE threads SET inbox=? WHERE account_id=? AND id=?')
          .run(
            Number(
              thread.messages.some(
                  (message) =>
                    message.labels.includes('INBOX') &&
                    !message.labels.includes('TRASH') &&
                    !message.labels.includes('SPAM')
                )
            ),
            accountId,
            thread.id
          )
      if (operation) this.saveOperation(operation)
    })()
  }
  // Gmail accounts. A row another provider left (0.4.0 to 0.7.x) reads as no account until
  // startup removes it (`removeAccount`).
  accounts(): Account[] {
    return (this.db.prepare('SELECT data FROM accounts ORDER BY rowid').all() as { data: string }[])
      .flatMap(row => {
        const account = Account.safeParse(JSON.parse(row.data))
        return account.success ? [account.data] : []
      })
  }
  account(id?: string): Account | null {
    const selected = id ?? this.setting('selected-account', value => typeof value === 'string' ? value : null, null)
    if (!selected) return this.accounts()[0] ?? null
    const row = this.db.prepare('SELECT data FROM accounts WHERE id=?').get(selected) as { data: string } | undefined
    const account = row ? Account.safeParse(JSON.parse(row.data)) : null
    return account?.success ? account.data : null
  }
  // Accounts stored for Outlook, iCloud Mail or Proton Mail, with where their credentials are.
  otherProviderAccounts(): { id: string; location: string | null }[] {
    return (
      this.db
        .prepare(
          "SELECT id FROM accounts WHERE json_extract(data,'$.provider') IS NOT NULL AND json_extract(data,'$.provider')<>'gmail'"
        )
        .all() as { id: string }[]
    ).map(({ id }) => ({
      id,
      location: this.setting(`account-credentials:${id}`, (value) => (typeof value === 'string' ? value : null), null)
    }))
  }
  // Removes an account and everything the cache keeps for it, in one transaction: its mail,
  // drafts, sends, actions, timers, workflow, AI chats, settings and sync state. The ID is kept
  // in `removed-accounts` until its own AI keys are gone too (`forgetRemovedAccount`).
  // Its rows are zeroed as they go (secure_delete, for this removal only), the search index is
  // merged so no segment keeps its words, and the free pages and the WAL are given back at once
  // rather than at the daily reclaim. On macOS the file is plain SQLite, and pages still in use keep
  // stale copies of the account's headers in their unused space (left as they split while the mail
  // was written), so the file is then rewritten whole (`vacuum`: a pause of a few seconds on a large
  // cache, for a rare action). With too little free space, or a failure, the next start does it. An
  // earlier build's cache still compacting waits for the rewrite the compaction ends with. Windows'
  // cache is encrypted whole and needs no rewrite.
  removeAccount(id: string) {
    const secure = this.db.pragma('secure_delete', { simple: true }) as number
    this.db.pragma('secure_delete = ON')
    try {
      this.deleteAccount(id)
      // What follows only overwrites what the deletion left; it may need room the disk lacks, so it
      // runs after the deletion committed (with the marks that make the next start finish it), never
      // inside it: a full disk must not bring back an account whose credentials are already gone.
      try {
        this.mergeRemovedWords()
        if ((this.db.pragma('auto_vacuum', { simple: true }) as number) === 2) this.db.pragma('incremental_vacuum')
        this.db.pragma('wal_checkpoint(TRUNCATE)')
        if (this.plain && !this.legacy) this.vacuum(this.path)
      } catch {
        /* The account is gone; the next start merges the index and rewrites the file. */
      }
    } finally {
      this.db.pragma(`secure_delete = ${secure}`)
    }
  }
  // A contentless index only marks deleted rows; merging its segments drops the removed account's
  // words. Marked in the deletion's own transaction (`storage-merge`), and done again at the next
  // start until it succeeds.
  private mergeRemovedWords() {
    if (!this.setting('storage-merge', (value) => value === true, false)) return
    this.db.exec("INSERT INTO message_index(message_index) VALUES('optimize')")
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='message_search'").get())
      this.db.exec("INSERT INTO message_search(message_search) VALUES('optimize')")
    this.db.prepare("DELETE FROM app_settings WHERE key='storage-merge'").run()
  }
  private deleteAccount(id: string) {
    this.db.transaction(() => {
      const tables = (
        this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
      )
        .map((table) => table.name)
        .filter(
          (name) =>
            name !== 'accounts' &&
            (this.db.pragma(`table_info(${name})`) as { name: string }[]).some((column) => column.name === 'account_id')
        )
      // Children before the rows they reference.
      const order = ['ai_turns', 'draft_files', 'messages', 'sync_pending', 'notify_quiet']
      tables.sort((a, b) => Number(!order.includes(a)) - Number(!order.includes(b)))
      for (const table of tables) this.db.prepare(`DELETE FROM ${table} WHERE account_id=?`).run(id)
      // Kept by body, with no account: the removed account's go with everyone's.
      this.db.prepare('DELETE FROM probe_passes').run()
      const escaped = id.replace(/[\\%_]/g, '\\$&')
      // Keys that end with the account, and the namespaces the Outlook and IMAP adapters of 0.4.0
      // to 0.7.x wrote with the account in the middle (folder state, message locators, draft
      // replacements).
      for (const pattern of [`%:${escaped}`, `imap:${escaped}:%`, `outlook-locator:${escaped}:%`, `outlook-draft-replacement:${escaped}:%`])
        this.db.prepare("DELETE FROM app_settings WHERE key LIKE ? ESCAPE '\\'").run(pattern)
      for (const key of ['aiMailConsent:v1', 'aiConfigurationRevisions:v1', 'aiOpenChat']) {
        const value = this.setting(key, (value) => value as Record<string, unknown>, null)
        if (!value || typeof value !== 'object') continue
        const strip = (record: unknown) =>
          record && typeof record === 'object'
            ? Object.fromEntries(Object.entries(record as Record<string, unknown>).filter(([key]) => key !== id))
            : record
        this.saveSetting(
          key,
          key === 'aiMailConsent:v1'
            ? { ...value, accounts: strip(value.accounts), revisions: strip(value.revisions) }
            : strip(value)
        )
      }
      if (this.setting('selected-account', (value) => value, null) === id)
        this.db.prepare("DELETE FROM app_settings WHERE key='selected-account'").run()
      this.db.prepare('DELETE FROM accounts WHERE id=?').run(id)
      this.saveSetting('removed-accounts', [...new Set([...this.removedAccounts(), id])])
      // What removeAccount does next, marked here so a start finishes it should it fail: merging the
      // index, and on the plain cache rewriting the file so nothing of the account stays in it.
      this.saveSetting('storage-merge', true)
      if (this.plain && !this.legacy) this.saveSetting('storage-vacuum', true)
    })()
    // Its body dictionary (made from its mail) went with its other tables.
    this.newestDictionary.delete(id)
    for (const key of this.dictionaries.keys()) if (key.startsWith(`${id}\u0000`)) this.dictionaries.delete(key)
    this.generation++
  }
  removedAccounts(): string[] {
    return this.setting(
      'removed-accounts',
      (value) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []),
      [] as string[]
    )
  }
  forgetRemovedAccount(id: string) {
    this.saveSetting('removed-accounts', this.removedAccounts().filter((value) => value !== id))
  }
  selectAccount(id: string) {
    if (!this.account(id)) throw new Error('This account is unavailable.')
    this.saveSetting('selected-account', id)
  }
  setAccount(account: Account) {
    this.db
      .prepare('INSERT INTO accounts (id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(account.id, JSON.stringify(account))
    this.db.prepare('INSERT OR IGNORE INTO sync (account_id) VALUES (?)').run(account.id)
  }
  connectAccount(account: Account, credentialLocation: string, personalClient = false) {
    this.db.transaction(() => {
      this.setAccount(account)
      this.saveSetting(`account-credentials:${account.id}`, credentialLocation)
      this.saveSetting(`personal-client:${account.id}`, personalClient)
    })()
  }
  state(accountId: string): SyncState {
    const row = this.db
      .prepare('SELECT cursor, page_token, last_sync, window_size FROM sync WHERE account_id=?')
      .get(accountId) as
      | {
          cursor: string | null
          page_token: string | null
          last_sync: number | null
          window_size: number
        }
      | undefined
    return {
      cursor: row?.cursor ?? null,
      pageToken: row?.page_token ?? null,
      lastSync: row?.last_sync ?? null,
      windowSize: row?.window_size ?? 20
    }
  }
  hasThread(accountId: string, id: string) {
    return !!this.db.prepare('SELECT 1 FROM threads WHERE account_id=? AND id=?').get(accountId, id)
  }
  threadForMessage(accountId: string, id: string): string | undefined {
    return (
      this.db
        .prepare('SELECT thread_id FROM messages WHERE account_id=? AND id=?')
        .get(accountId, id) as { thread_id: string } | undefined
    )?.thread_id
  }
  thread(accountId: string, id: string): Thread | null {
    if (!this.hasThread(accountId, id)) return null
    const rows = this.db
      .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE account_id=? AND thread_id=? ORDER BY date,id`)
      .all(accountId, id) as MessageRow[]
    return Thread.parse({ id, messages: rows.map((row) => this.decode(accountId, row).message) })
  }
  // Opening a conversation keeps its bodies for OPENED_DAYS (`evictBodies`).
  // Written at most hourly per conversation, so opening one seldom waits on a write.
  opened(accountId: string, id: string, at = Date.now()) {
    this.db
      .prepare('UPDATE threads SET opened_at=? WHERE account_id=? AND id=? AND coalesce(opened_at,0)<?')
      .run(at, accountId, id, at - 3_600_000)
  }
  // A stored message, and its body's JSON (null for a message an earlier build stored, or with no
  // body), decompressed only here.
  private decode(accountId: string, row: MessageRow): { message: unknown; body: string | null } {
    if (row.labels === null) return { message: JSON.parse(row.data) as unknown, body: null }
    const body = row.body ? decompressBody(row.body, this.dictionary(accountId, row.dict)) : null
    return { message: columnsMessage({ ...row, labels: row.labels }, body), body }
  }
  private parsed(accountId: string, rows: MessageRow[]) {
    return rows.map((row) => Message.parse(this.decode(accountId, row).message))
  }
  private dictionary(accountId: string, id: number | null) {
    if (id === null) return undefined
    const key = `${accountId}\u0000${id}`
    let bytes = this.dictionaries.get(key)
    if (!bytes) {
      const row = this.db.prepare('SELECT bytes FROM body_dicts WHERE account_id=? AND id=?').get(accountId, id) as
        | { bytes: Buffer }
        | undefined
      if (!row) throw new Error('A message body dictionary is missing.')
      bytes = row.bytes
      this.dictionaries.set(key, bytes)
    }
    return bytes
  }
  // The dictionary new bodies of the account are compressed with: its newest, if it has one.
  private currentDictionary(accountId: string) {
    if (!this.newestDictionary.has(accountId)) {
      const row = this.db
        .prepare('SELECT id,bytes FROM body_dicts WHERE account_id=? ORDER BY id DESC LIMIT 1')
        .get(accountId) as { id: number; bytes: Buffer } | undefined
      this.newestDictionary.set(accountId, row ?? null)
    }
    return this.newestDictionary.get(accountId) ?? null
  }
  // Makes the account's dictionary from its own mail once it has DICTIONARY_SAMPLES whole messages
  // (bodies.ts). Kept for good: the bodies compressed with it need it. Returns whether one exists.
  // Only outside a transaction, so it is committed before any body is compressed with it: inside
  // one that later rolled back, bodies written after would name a dictionary that isn't there.
  private trainDictionary(accountId: string) {
    if (this.currentDictionary(accountId)) return true
    if (this.db.inTransaction) return false
    // An account without the mail for one yet is asked again an hour later, not every step.
    if (Date.now() - (this.untrained.get(accountId) ?? 0) < 3_600_000) return false
    this.untrained.set(accountId, Date.now())
    // Random messages among the newest 2,000 with a body, chosen by rowid first and read one at a
    // time, so no large row is sorted or held more than once.
    const rowids = (
      this.db
        .prepare(
          `SELECT rowid FROM (SELECT rowid FROM messages WHERE account_id=? AND (body IS NOT NULL OR labels IS NULL)
           ORDER BY date DESC LIMIT 2000) ORDER BY random() LIMIT 200`
        )
        .all(accountId) as { rowid: number }[]
    ).map((row) => row.rowid)
    const read = this.db.prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE rowid=?`)
    const samples: string[] = []
    for (const rowid of rowids) {
      const message = Message.safeParse(this.decode(accountId, read.get(rowid) as MessageRow).message)
      const body = message.success && !message.data.partial ? (messageColumns(message.data).body ?? '') : ''
      if (body.length > 512) samples.push(body.slice(0, 16384))
      if (samples.length >= DICTIONARY_SAMPLES) break
    }
    if (samples.length < DICTIONARY_SAMPLES) return false
    const bytes = trainDictionary(samples)
    this.db.prepare('INSERT INTO body_dicts(account_id,id,bytes) VALUES(?,1,?)').run(accountId, bytes)
    // Published once the insert has committed (it ran on its own).
    this.newestDictionary.set(accountId, { id: 1, bytes })
    return true
  }
  // Where the compaction is, or null when nothing waits for it.
  compaction(): Compaction | null {
    return this.setting(
      'storage-compaction',
      (value) => {
        const state = value as Compaction
        return typeof state?.cursor === 'number' && typeof state.done === 'number' && typeof state.total === 'number' ? state : null
      },
      null
    )
  }
  // The compaction's progress for the accounts' status: messages moved over, of all of them.
  compactionProgress() {
    const state = this.compaction()
    return state ? { done: state.done, total: state.total } : null
  }
  // Moves messages an earlier build stored into columns (schema 20), a conversation at a time in
  // one transaction each step, at most about `limit` messages a step: each is compressed, indexed
  // by its whole text and taken out of the earlier index, and the bodies `evictBodies` wouldn't
  // keep are left as list details. Nothing a commit, a read or the revision sees changes but how
  // the messages are kept and which bodies stay downloaded. Returns where it is, or null once
  // done: then the earlier index goes and the next start rewrites the file whole (`vacuum`).
  compact(limit = 200, now = Date.now()): Compaction | null {
    const state = this.compaction()
    if (!state) return null
    // Dictionaries first, each committed on its own (`trainDictionary`).
    for (const account of this.accounts()) this.trainDictionary(account.id)
    return this.db.transaction(() => {
      const next = this.db.prepare(
        'SELECT rowid,account_id,thread_id FROM messages WHERE rowid>? AND labels IS NULL ORDER BY rowid LIMIT 1'
      )
      const kept = new Map<string, Set<string>>()
      let { cursor, done } = state
      for (let moved = 0; moved < limit; ) {
        const row = next.get(cursor) as { rowid: number; account_id: string; thread_id: string } | undefined
        if (!row) {
          this.db.prepare("DELETE FROM app_settings WHERE key='storage-compaction'").run()
          this.dropLegacyIndex()
          this.legacy = false
          this.saveSetting('storage-vacuum', true)
          return null
        }
        cursor = row.rowid
        if (!kept.has(row.account_id)) kept.set(row.account_id, this.keptThreads(row.account_id))
        const count = this.compactThread(row.account_id, row.thread_id, kept.get(row.account_id)!, now)
        moved += count
        done += count
      }
      const value = { cursor, done: Math.min(done, state.total), total: state.total }
      this.saveSetting('storage-compaction', value)
      return value
    })()
  }
  private compactThread(accountId: string, threadId: string, kept: Set<string>, now: number) {
    const thread = this.db
      .prepare('SELECT date,starred,opened_at FROM threads WHERE account_id=? AND id=?')
      .get(accountId, threadId) as { date: number; starred: number; opened_at: number | null }
    const keep = kept.has(threadId) || this.recentThread(thread, now)
    let moved = 0,
      dropped = false
    for (const row of this.db
      .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE account_id=? AND thread_id=? AND labels IS NULL`)
      .all(accountId, threadId) as MessageRow[]) {
      moved++
      const parsed = Message.safeParse(JSON.parse(row.data))
      // One an earlier build stored in a shape this build can't read stays as it is (its
      // conversation can't be shown either) and is read from Gmail again.
      if (!parsed.success) {
        this.queueRead(accountId, [threadId], false)
        continue
      }
      const message = parsed.data
      const drop = !keep && this.evictable(message)
      dropped ||= drop
      this.writeMessage(accountId, threadId, drop ? evicted(message, this.snippet(message)) : message, { row, message: null, body: null }, indexText(message))
    }
    if (dropped) this.db.prepare('UPDATE threads SET partial=1 WHERE account_id=? AND id=?').run(accountId, threadId)
    return moved
  }
  private recentThread(thread: { date: number; starred: number; opened_at: number | null }, now: number) {
    return thread.date >= now - BODY_DAYS * 86400000 || !!thread.starred || (thread.opened_at ?? 0) >= now - OPENED_DAYS * 86400000
  }
  // A whole message whose body may go: not the user's own sent mail or a draft.
  private evictable(message: Message) {
    return !message.partial && !message.labels.includes('SENT') && !message.labels.includes('DRAFT') &&
      (!!message.text || !!message.html || message.attachments.length > 0 || !!message.invite || !!message.forwarded?.length || !!message.deliveryReport)
  }
  private snippet(message: Message) {
    return visibleText(message.preview || message.text).slice(0, 200)
  }
  // Conversations whose bodies stay whatever their age, besides the recent, starred and recently
  // opened ones: the newest of the Inbox and of its unread mail (what prefetching downloads), and
  // those a timer or an unsent draft names.
  private keptThreads(accountId: string) {
    const ids = (sql: string, ...args: (string | number)[]) =>
      (this.db.prepare(sql).all(accountId, ...args) as { id: string | null }[]).flatMap((row) => (row.id ? [row.id] : []))
    return new Set([
      ...ids(RETAINED.inbox),
      ...ids(RETAINED.unread),
      // A timer still to come or needing the user, not every one the conversation ever had.
      ...ids("SELECT json_extract(data,'$.threadId') AS id FROM schedules WHERE account_id=? AND coalesce(json_extract(data,'$.state'),'') NOT IN ('returned','cancelled','sent')"),
      ...ids(
        `SELECT json_extract(data,'$.threadId') AS id FROM drafts WHERE account_id=? AND json_extract(data,'$.state') NOT IN ('discarded','sent')
         UNION SELECT json_extract(data,'$.sourceThreadId') FROM drafts WHERE account_id=? AND json_extract(data,'$.state') NOT IN ('discarded','sent')`,
        accountId
      )
    ])
  }
  // Bodies that aged out go back to their list details (bodies.ts `evicted`), at most `limit`
  // messages a step: a conversation's whose newest message is older than BODY_DAYS, not starred,
  // not opened in the last OPENED_DAYS and not kept otherwise (`keptThreads`); the user's own sent
  // mail and drafts never. Its row, its Waiting on you and Done columns and its search index
  // entry stay as they are (the index still finds the body's words); opening it, a reply or AI
  // downloads it again. Nothing is a change for the revision: the conversation's mail is the same.
  // Returns how many went.
  evictBodies(limit = 200, now = Date.now()) {
    if (this.legacy) return 0
    let evicted_ = 0
    for (const account of this.accounts()) {
      if (evicted_ >= limit) break
      const kept = this.keptThreads(account.id)
      const rows = this.db
        .prepare(
          `SELECT ${MESSAGE_COLUMNS.split(',').map((column) => `m.${column}`).join(',')} FROM threads t JOIN messages m ON m.account_id=t.account_id AND m.thread_id=t.id
           WHERE t.account_id=? AND t.date<? AND NOT t.${RETAINED.starred} AND coalesce(t.opened_at,0)<? AND m.partial=0 AND m.body IS NOT NULL
           AND NOT ${hasLabel('m.labels', 'SENT')} AND NOT ${hasLabel('m.labels', 'DRAFT')}
           AND t.id NOT IN (SELECT value FROM json_each(?)) LIMIT ?`
        )
        .all(account.id, now - BODY_DAYS * 86400000, now - OPENED_DAYS * 86400000, JSON.stringify([...kept]), limit - evicted_) as MessageRow[]
      if (!rows.length) continue
      this.db.transaction(() => {
        for (const row of rows) {
          const decoded = this.decode(account.id, row)
          const message = Message.parse(decoded.message)
          this.writeMessage(account.id, row.thread_id, evicted(message, this.snippet(message)), { row, message, body: decoded.body })
          this.db.prepare('UPDATE threads SET partial=1 WHERE account_id=? AND id=?').run(account.id, row.thread_id)
        }
      })()
      evicted_ += rows.length
    }
    return evicted_
  }
  // A step of upkeep that needs no Gmail: the accounts' body dictionaries once they have the mail
  // for one, images and attachments past their age, and drafts discarded long ago that never
  // reached Gmail (nothing there can name them, and no write can be on its way).
  upkeep(now = Date.now()) {
    for (const account of this.accounts()) this.trainDictionary(account.id)
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM remote_images WHERE used_at<?').run(now - REMOTE_IMAGE_DAYS * 86400000)
      this.db.prepare('DELETE FROM probe_passes WHERE used_at<?').run(now - REMOTE_IMAGE_DAYS * 86400000)
      this.db
        .prepare('DELETE FROM probe_passes WHERE key IN (SELECT key FROM probe_passes ORDER BY used_at DESC LIMIT -1 OFFSET ?)')
        .run(PROBE_PASSES)
      this.db.prepare('DELETE FROM attachment_cache WHERE fetched_at<?').run(now - ATTACHMENT_DAYS * 86400000)
      const discarded = `SELECT account_id,id FROM drafts WHERE json_extract(data,'$.state')='discarded'
        AND json_extract(data,'$.providerDraftId') IS NULL AND json_extract(data,'$.pending') IS NULL
        AND json_extract(data,'$.updatedAt')<?`
      this.db.prepare(`DELETE FROM draft_files WHERE (account_id,draft_id) IN (${discarded})`).run(now - DISCARDED_DAYS * 86400000)
      this.db.prepare(`DELETE FROM drafts WHERE (account_id,id) IN (${discarded})`).run(now - DISCARDED_DAYS * 86400000)
    })()
  }
  // Gives free pages back to the file system, at most `pages` a step, once the cache can
  // (auto_vacuum=INCREMENTAL, from the VACUUM after the compaction). Returns how many are left.
  reclaim(pages = 4096) {
    if ((this.db.pragma('auto_vacuum', { simple: true }) as number) !== 2) return 0
    this.db.pragma(`incremental_vacuum(${Math.max(1, Math.floor(pages))})`)
    return this.db.pragma('freelist_count', { simple: true }) as number
  }
  // Rewrites the file whole once, at the start after the compaction finished: it drops the space
  // the earlier JSON took and turns on auto_vacuum=INCREMENTAL, so `reclaim` can shrink it later.
  // The search index is keyed by each message's rowid. SQLite's VACUUM copies rows whole and keeps
  // them, but doesn't promise to for a table without an INTEGER PRIMARY KEY: should they ever
  // change, the index is written again from what is cached.
  // It is only an optimisation of a cache that reads fine without it: with too little free space
  // for its copy and the WAL (twice the live data, by the cache's folder and the temporary one), or
  // when it fails anyway (SQLITE_FULL, I/O, locks), the start goes on and the next start tries
  // again. A cache that turns out unreadable still fails the open.
  private vacuum(path: string) {
    const pages = (name: string) => this.db.pragma(name, { simple: true }) as number
    const needed = 2 * (pages('page_count') - pages('freelist_count')) * pages('page_size') + 64 * 1024 * 1024
    for (const directory of new Set([dirname(path), tmpdir()])) {
      const free = this.freeSpace(directory)
      if (free !== null && free < needed) return
    }
    const rowids = () => this.db.prepare('SELECT count(*) AS count,coalesce(sum(rowid),0) AS sum,coalesce(max(rowid),0) AS max FROM messages').get()
    const before = JSON.stringify(rowids())
    try {
      this.db.pragma('auto_vacuum = INCREMENTAL')
      this.rewrite()
    } catch (error) {
      if (/^SQLITE_(CORRUPT|NOTADB)/.test((error as { code?: string }).code ?? '')) throw error
      console.error('The mail cache was not rewritten; tried again at the next start:', (error as { code?: string }).code ?? 'unknown error')
      return
    }
    if (JSON.stringify(rowids()) !== before) this.reindex()
    this.db.prepare("DELETE FROM app_settings WHERE key='storage-vacuum'").run()
    this.db.pragma('wal_checkpoint(TRUNCATE)')
  }
  // The free bytes of the file system holding a folder, or null when it can't say.
  protected freeSpace(directory: string): number | null {
    try {
      const stats = statfsSync(directory)
      return Number(stats.bavail) * Number(stats.bsize)
    } catch {
      return null
    }
  }
  protected rewrite() {
    this.db.exec('VACUUM')
  }
  private reindex() {
    this.db.transaction(() => {
      this.db.exec("INSERT INTO message_index(message_index) VALUES('delete-all')")
      const insert = this.db.prepare('INSERT INTO message_index(rowid,from_name,subject,body) VALUES(?,?,?,?)')
      const mark = this.db.prepare('UPDATE messages SET indexed=? WHERE rowid=?')
      const read = this.db.prepare(`SELECT account_id,${MESSAGE_COLUMNS} FROM messages WHERE rowid=?`)
      for (const { rowid } of this.db.prepare('SELECT rowid FROM messages').all() as { rowid: number }[]) {
        const row = read.get(rowid) as MessageRow & { account_id: string }
        const message = Message.safeParse(this.decode(row.account_id, row).message)
        if (!message.success) continue
        insert.run(row.rowid, message.data.from, message.data.subject, indexText(message.data))
        mark.run(message.data.partial ? 0 : 1, row.rowid)
      }
    })()
  }
  // Writes one message of a conversation in columns, over its stored row when it has one (kept by
  // rowid, so the search index needs no change when only its labels did): its body compressed
  // again only when it changed, and its index entry written again only when what the index reads of
  // it changed. A message only listed over one whose body went (`evictBodies`) keeps the body's
  // words in the index, so a search still finds it.
  private writeMessage(
    accountId: string,
    threadId: string,
    m: Message,
    before?: { row: MessageRow; message: Message | null; body: string | null },
    // What the index reads of a message whose body goes as it is written (the compaction's).
    words?: string
  ) {
    const columns = messageColumns(m)
    let body: Buffer | null = null,
      dict: number | null = null
    if (columns.body !== null) {
      if (before?.row.body && before.body === columns.body) {
        body = before.row.body
        dict = before.row.dict
      } else {
        const current = this.currentDictionary(accountId)
        body = compressBody(columns.body, current?.bytes)
        dict = current?.id ?? null
      }
    }
    const text = words ?? indexText(m)
    let indexed = words === undefined && m.partial ? 0 : 1,
      keep = false
    const old = before?.row.labels !== null ? before?.message : null
    if (old && before && old.from === m.from && old.subject === m.subject) {
      if (m.partial && before.row.indexed === 1) {
        keep = true
        indexed = 1
      } else keep = before.row.indexed === indexed && indexText(old) === text
    }
    const values = [threadId, m.date, columns.labels, columns.sender, columns.recipients, columns.cc, columns.reply_to,
      columns.subject, columns.partial, columns.files, columns.head, body, dict, indexed]
    let rowid: number
    if (before) {
      rowid = before.row.rowid
      this.db
        .prepare(
          `UPDATE messages SET thread_id=?,date=?,data='',labels=?,sender=?,recipients=?,cc=?,reply_to=?,subject=?,partial=?,
           files=?,head=?,body=?,dict=?,indexed=? WHERE rowid=?`
        )
        .run(...values, rowid)
      if (before.row.labels === null && this.legacy) this.db.prepare('DELETE FROM message_search WHERE rowid=?').run(rowid)
    } else
      rowid = Number(
        this.db
          .prepare(
            `INSERT INTO messages(account_id,id,thread_id,date,data,labels,sender,recipients,cc,reply_to,subject,partial,files,head,body,dict,indexed)
             VALUES(?,?,?,?,'',?,?,?,?,?,?,?,?,?,?,?,?)`
          )
          .run(accountId, m.id, ...values).lastInsertRowid
      )
    if (keep) return
    if (before) this.db.prepare('DELETE FROM message_index WHERE rowid=?').run(rowid)
    this.db
      .prepare('INSERT INTO message_index(rowid,from_name,subject,body) VALUES(?,?,?,?)')
      .run(rowid, m.from, m.subject, text)
  }
  // A list view's rows from the row columns, newest first and then by ID, as a window asks for them
  // (`ListWindow`: the first page, the page after a row, or every row down to one), leaving out
  // `hidden` (snoozed conversations) and, with `unread`, read ones; `rest` says whether the view
  // holds rows after them.
  private window(
    accountId: string,
    where: string,
    options: ListWindow & { hidden?: Iterable<string>; only?: string[] } = {}
  ): { rows: Row[]; rest: boolean } {
    // `only` keeps these conversations alone (Waiting on you's), as the hidden ones are left out.
    const hidden = JSON.stringify([...(options.hidden ?? [])]),
      only = options.only ? [JSON.stringify(options.only)] : []
    const filter = `account_id=? AND ${where} AND row IS NOT NULL${options.unread ? ' AND unread=1' : ''}
      ${options.only ? 'AND id IN (SELECT value FROM json_each(?))' : ''} AND id NOT IN (SELECT value FROM json_each(?))`
    // After a key: older, or as old with a later ID. Through a key: newer, or as old and not after.
    const after = 'date<=? AND (date<? OR id>?)',
      through = 'date>=? AND (date>? OR id<=?)'
    const key = (value: RowKey) => [value.date, value.date, value.id]
    const rows = (
      this.db
        .prepare(
          `SELECT ${ROW_COLUMNS} FROM threads WHERE ${filter}${options.after ? ` AND ${after}` : ''}${options.through ? ` AND ${through}` : ''}
           ${ROW_ORDER} LIMIT ?`
        )
        .all(
          accountId,
          ...only,
          hidden,
          ...(options.after ? key(options.after) : []),
          ...(options.through ? key(options.through) : []),
          options.through ? LIST_MAX : (options.limit ?? LIST_PAGE)
        ) as RowColumns[]
    ).map(readRow)
    const last = rows.at(-1) ?? options.through ?? options.after
    const rest =
      !!last &&
      !!this.db.prepare(`SELECT 1 FROM threads WHERE ${filter} AND ${after} LIMIT 1`).get(accountId, ...only, hidden, ...key(last))
    return { rows, rest }
  }
  private count(accountId: string, where: string, hidden: Iterable<string> = []) {
    const out = JSON.stringify([...hidden])
    return this.counted(
      `${accountId}\u0000${where}\u0000${out}`,
      () =>
        this.db
          .prepare(
            `SELECT count(*) AS total,coalesce(sum(unread),0) AS unread FROM threads WHERE account_id=? AND ${where}
             AND row IS NOT NULL AND id NOT IN (SELECT value FROM json_each(?))`
          )
          .get(accountId, out) as { total: number; unread: number }
    )
  }
  // Counts asked for again before anything is written: one action publishes many statuses, and each
  // counts every account's Inbox. SQLite's own count of the rows this connection (the cache's only
  // one) has changed says when they are out of date.
  // A count read inside a transaction isn't kept: a rollback isn't a change to SQLite.
  private counts = { changes: -1, values: new Map<string, { total: number; unread: number }>() }
  private counted(key: string, read: () => { total: number; unread: number }) {
    if (this.db.inTransaction) return read()
    const { changes } = this.db.prepare('SELECT total_changes() AS changes').get() as { changes: number }
    if (changes !== this.counts.changes) this.counts = { changes, values: new Map() }
    const value = this.counts.values.get(key) ?? read()
    this.counts.values.set(key, value)
    return { ...value }
  }
  // The Inbox as listed: conversations in its projection (`threads.inbox`), newest first.
  inbox(accountId: string, options: ListWindow & { hidden?: Iterable<string> } = {}): Row[] {
    return this.window(accountId, 'inbox=1', options).rows
  }
  inboxWindow(accountId: string, options: ListWindow & { hidden?: Iterable<string>; only?: string[] } = {}) {
    return this.window(accountId, 'inbox=1', options)
  }
  // Inbox conversations waiting on the user's reply, newest first: the newest message that isn't a
  // draft came from someone else (not one of `own`) within WAITING_DAYS, names one of `own` in To
  // (Cc alone doesn't) among a few recipients (WAITING_TO, WAITING_RECIPIENTS), and is no list or
  // machine's mail (List-Id, List-Unsubscribe, Precedence, Auto-Submitted, a bulk sender's headers,
  // an automated address, or one of Gmail's bulk categories). And it is a real exchange or a real
  // question: the user has written to its sender before (`correspondents`) or in this conversation,
  // or its own words ask something (`asksSomething`). The user writing last ends it. `hidden`
  // (snoozed or reminded conversations) is left out. Every condition is SQL over the `waiting_*`
  // columns (indexed by `thread_waiting`, which the query names: left to choose, SQLite reads the whole
  // Inbox) and the correspondents' key, so no limit leaves a waiting conversation out; conversations
  // an earlier build stored get their columns here first.
  waiting(accountId: string, own: ReadonlySet<string>, now = Date.now(), hidden: Iterable<string> = []): string[] {
    const since = now - WAITING_DAYS * 86400000
    const unread = this.db
      .prepare(
        'SELECT id FROM threads WHERE account_id=? AND inbox=1 AND (waiting_from IS NULL OR waiting_asks IS NULL) AND date>=?'
      )
      .all(accountId, since) as { id: string }[]
    if (unread.length) {
      const update = this.db.prepare(
        'UPDATE threads SET waiting_from=?,waiting_at=?,waiting_to=?,waiting_asks=? WHERE account_id=? AND id=?'
      )
      this.db.transaction(() => {
        for (const { id } of unread) {
          let thread: Thread | null
          try {
            thread = this.thread(accountId, id)
          } catch {
            thread = null
          }
          const value = thread ? summarize(thread).waiting : { from: '', at: 0, to: '[]', asks: 0 }
          update.run(value.from, value.at, value.to, value.asks, accountId, id)
        }
      })()
    }
    const addresses = JSON.stringify([...own].map((address) => address.toLowerCase()))
    return (
      this.db
        .prepare(
          `SELECT id FROM threads t INDEXED BY thread_waiting WHERE account_id=@account AND inbox=1 AND waiting_from<>'' AND waiting_at>=@since
           AND trash=0 AND spam=0 AND row IS NOT NULL
           AND waiting_from NOT IN (SELECT value FROM json_each(@own))
           AND EXISTS (SELECT 1 FROM json_each(waiting_to) WHERE value IN (SELECT value FROM json_each(@own)))
           AND (waiting_asks=1 OR EXISTS (SELECT 1 FROM correspondents c WHERE c.account_id=@account AND c.address=t.waiting_from))
           AND id NOT IN (SELECT value FROM json_each(@hidden)) ${ROW_ORDER}`
        )
        .all({ account: accountId, since, own: addresses, hidden: JSON.stringify([...hidden]) }) as { id: string }[]
    ).map((row) => row.id)
  }
  inboxCounts(accountId: string, hidden: Iterable<string> = []) {
    return this.count(accountId, 'inbox=1', hidden)
  }
  // Which of these conversations the Inbox lists.
  inboxIds(accountId: string, ids: string[]): string[] {
    if (!ids.length) return []
    const listed = new Set(
      (
        this.db
          .prepare('SELECT id FROM threads WHERE account_id=? AND inbox=1 AND id IN (SELECT value FROM json_each(?))')
          .all(accountId, JSON.stringify(ids)) as { id: string }[]
      ).map((row) => row.id)
    )
    return ids.filter((id) => listed.has(id))
  }
  // Every Inbox conversation, newest first and then by ID, from the index alone: a large Inbox is
  // listed without reading its rows.
  inboxKeys(accountId: string, hidden: Iterable<string> = []): { id: string; date: number; unread: boolean }[] {
    return (
      this.db
        .prepare(
          `SELECT id,date,unread FROM threads INDEXED BY thread_inbox_keys WHERE account_id=? AND inbox=1 AND row IS NOT NULL
           AND id NOT IN (SELECT value FROM json_each(?)) ${ROW_ORDER}`
        )
        .all(accountId, JSON.stringify([...hidden])) as { id: string; date: number; unread: number }[]
    ).map((value) => ({ id: value.id, date: value.date, unread: !!value.unread }))
  }
  // These Inbox conversations' facts, by ID, for Splits (which match on them in JavaScript) without
  // reading a message or parsing a row; `rows` gives the rows a split shows.
  facts(accountId: string, ids: string[]): Map<string, ThreadFacts> {
    if (!ids.length) return new Map()
    // Reading a whole Inbox in turn is faster than finding thousands of conversations by ID.
    const named = ids.length < 1000
    return new Map(
      (
        this.db
          .prepare(
            `SELECT id,facts FROM threads WHERE account_id=? AND facts IS NOT NULL AND ${named ? 'id IN (SELECT value FROM json_each(?))' : 'inbox=1'}`
          )
          .all(accountId, ...(named ? [JSON.stringify(ids)] : [])) as { id: string; facts: string }[]
      ).map((value) => [value.id, factsThread(value.id, value.facts)])
    )
  }
  // The list rows of these conversations, by ID.
  rows(accountId: string, ids: string[]): Map<string, Row> {
    if (!ids.length) return new Map()
    return new Map(
      (
        this.db
          .prepare(`SELECT ${ROW_COLUMNS} FROM threads WHERE account_id=? AND row IS NOT NULL AND id IN (SELECT value FROM json_each(?))`)
          .all(accountId, JSON.stringify(ids)) as RowColumns[]
      ).map((value) => [value.id, readRow(value)])
    )
  }
  // Starred conversations outside Trash and Spam, as the Starred tab shows them, those in Trash or
  // Spam, or those Done lists (`doneThread`). Done asks the Inbox, Trash and Spam columns too, so a
  // conversation an earlier build moved meanwhile is never listed both there and in Done.
  private mailboxWhere(view: Exclude<MailboxView, 'REMINDERS'>) {
    return view === 'STARRED'
      ? 'starred=1'
      : view === 'TRASH'
        ? 'trash=1'
        : view === 'SPAM'
          ? 'spam=1'
          : 'done=1 AND inbox=0 AND trash=0 AND spam=0'
  }
  mailbox(accountId: string, view: Exclude<MailboxView, 'REMINDERS'>, options: ListWindow = {}): Row[] {
    return this.window(accountId, this.mailboxWhere(view), options).rows
  }
  mailboxWindow(accountId: string, view: Exclude<MailboxView, 'REMINDERS'>, options: ListWindow = {}) {
    return this.window(accountId, this.mailboxWhere(view), options)
  }
  mailboxCount(accountId: string, view: Exclude<MailboxView, 'REMINDERS'>) {
    return this.count(accountId, this.mailboxWhere(view)).total
  }
  // These conversations alone (the Reminders view's, which the schedules owner names), wherever
  // they are, newest first like every list.
  onlyWindow(accountId: string, ids: string[], options: ListWindow = {}) {
    return this.window(accountId, '1=1', { ...options, only: ids })
  }
  row(accountId: string, id: string): Row | null {
    const value = this.db
      .prepare(`SELECT ${ROW_COLUMNS} FROM threads WHERE account_id=? AND id=?`)
      .get(accountId, id) as (Omit<RowColumns, 'row'> & { row: string | null }) | undefined
    return value?.row ? readRow({ ...value, row: value.row }) : null
  }
  // Conversations whose bodies are not all downloaded, newest first: the Inbox's unread ones that
  // retention keeps (RETAINED), or any of these IDs (what the window asked for).
  // `exclude` leaves out conversations before the limit (those prefetching already tried).
  partialThreads(
    accountId: string,
    options: { unreadInbox: true; limit: number; exclude?: string[] } | { ids: string[] }
  ): string[] {
    if ('ids' in options)
      return (
        this.db
          .prepare('SELECT id FROM threads WHERE account_id=? AND partial=1 AND id IN (SELECT value FROM json_each(?))')
          .all(accountId, JSON.stringify(options.ids)) as { id: string }[]
      ).map((row) => row.id)
    return (
      this.db
        .prepare(
          `SELECT id FROM threads WHERE account_id=? AND inbox=1 AND unread=1 AND partial=1 AND id IN (${RETAINED.unread})
           AND id NOT IN (SELECT value FROM json_each(?)) ${ROW_ORDER} LIMIT ?`
        )
        .all(accountId, accountId, JSON.stringify(options.exclude ?? []), options.limit) as { id: string }[]
    ).map((row) => row.id)
  }
  // The newest conversations of a list still only listed (their bodies not downloaded), so the
  // background can download them before they are opened: the Inbox's, or Starred's, only among
  // those retention keeps (RETAINED).
  partialNewest(accountId: string, where: 'inbox' | 'starred', limit: number, exclude: string[] = []): string[] {
    return (
      this.db
        .prepare(
          `SELECT id FROM threads WHERE account_id=? AND ${where === 'inbox' ? `inbox=1 AND id IN (${RETAINED.inbox})` : `${RETAINED.starred} AND trash=0 AND spam=0`}
           AND partial=1 AND id NOT IN (SELECT value FROM json_each(?)) ${ROW_ORDER} LIMIT ?`
        )
        .all(accountId, ...(where === 'inbox' ? [accountId] : []), JSON.stringify(exclude), limit) as { id: string }[]
    ).map((row) => row.id)
  }
  // Puts listed conversations already cached into the Inbox projection when their labels say they
  // are in the Inbox (a conversation a search cached is not listed until then), as `commit` decides
  // it: by a message in the Inbox, also when another of its messages is in Trash. Returns how many
  // changed.
  project(accountId: string, ids: string[]) {
    if (!ids.length) return 0
    const changed = this.db
      .prepare(
        `SELECT id FROM threads WHERE account_id=? AND inbox=0 AND id IN (SELECT value FROM json_each(?))
         AND EXISTS (SELECT 1 FROM json_each(json_extract(row,'$.labels')) WHERE value='INBOX')`
      )
      .all(accountId, JSON.stringify(ids)) as { id: string }[]
    if (!changed.length) return 0
    const projected = JSON.stringify(changed.map((row) => row.id))
    this.db.transaction(() => {
      this.db
        .prepare('UPDATE threads SET inbox=1 WHERE account_id=? AND id IN (SELECT value FROM json_each(?))')
        .run(accountId, projected)
      // Found by the background download, not new: never mail to notify about.
      this.db
        .prepare(
          'INSERT OR IGNORE INTO notify_quiet(account_id,message_id) SELECT account_id,id FROM messages WHERE account_id=? AND thread_id IN (SELECT value FROM json_each(?))'
        )
        .run(accountId, projected)
    })()
    this.generation++
    for (const { id } of changed) this.changes.set(`${accountId}\u0000${id}`, this.generation)
    return changed.length
  }
  backfill(accountId: string): BackfillState[] {
    return (
      this.db
        .prepare('SELECT scope,generation,page_token,since,oldest,listed,total,done FROM sync_backfill WHERE account_id=?')
        .all(accountId) as {
        scope: BackfillScope
        generation: number
        page_token: string | null
        since: number | null
        oldest: number | null
        listed: number
        total: number
        done: number
      }[]
    ).map((row) => ({
      scope: row.scope,
      generation: row.generation,
      pageToken: row.page_token,
      since: row.since,
      oldest: row.oldest,
      listed: row.listed,
      total: row.total,
      done: !!row.done
    }))
  }
  // Saves where a scope has reached, only if it is still where the step began: the same
  // generation, at the same page (`from`, its page token then). A full resync that started the
  // download over meanwhile wins, even over a step that began at the first page too. Returns
  // whether saved.
  saveBackfill(accountId: string, value: BackfillState, from: string | null = value.pageToken) {
    return this.db.transaction(() => {
      const stored = this.db
        .prepare('SELECT page_token,generation FROM sync_backfill WHERE account_id=? AND scope=?')
        .get(accountId, value.scope) as { page_token: string | null; generation: number } | undefined
      if ((stored?.generation ?? 0) !== value.generation || (stored?.page_token ?? null) !== from) return false
      this.db
        .prepare(
          `INSERT INTO sync_backfill(account_id,scope,generation,page_token,since,oldest,listed,total,done) VALUES(?,?,?,?,?,?,?,?,?)
           ON CONFLICT(account_id,scope) DO UPDATE SET page_token=excluded.page_token,since=excluded.since,
           oldest=excluded.oldest,listed=excluded.listed,total=excluded.total,done=excluded.done`
        )
        .run(accountId, value.scope, value.generation, value.pageToken, value.since, value.oldest, value.listed, value.total, Number(value.done))
      return true
    })()
  }
  // Starts the background download over, as after a full resync: every list is read again, as a
  // new generation of each scope.
  resetBackfill(accountId: string) {
    this.db.transaction(() => {
      const generation =
        1 +
        ((this.db.prepare('SELECT max(generation) AS value FROM sync_backfill WHERE account_id=?').get(accountId) as {
          value: number | null
        }).value ?? 0)
      const reset = this.db.prepare(
        `INSERT INTO sync_backfill(account_id,scope,generation) VALUES(?,?,?) ON CONFLICT(account_id,scope) DO UPDATE SET
         generation=excluded.generation,page_token=NULL,since=NULL,oldest=NULL,listed=0,total=0,done=0`
      )
      for (const scope of ['inbox', 'recent'] satisfies BackfillScope[]) reset.run(accountId, scope, generation)
    })()
  }
  cachedMessages(accountId: string): number {
    return this.counted(`${accountId}\u0000messages`, () => ({
      total: (this.db.prepare('SELECT count(*) AS count FROM messages WHERE account_id=?').get(accountId) as { count: number }).count,
      unread: 0
    })).total
  }
  private accountEmail(accountId: string) {
    const row = this.db.prepare('SELECT data FROM accounts WHERE id=?').get(accountId) as
      { data: string } | undefined
    return row ? Account.parse(JSON.parse(row.data)).email : null
  }
  // A full-text match on the search index, and, while the compaction runs, on the earlier index of
  // the messages it hasn't moved over yet (each message is in exactly one of them).
  private matches(args: (string | number)[], match: string) {
    args.push(match)
    if (!this.legacy) return 'm.rowid IN (SELECT rowid FROM message_index WHERE message_index MATCH ?)'
    args.push(match)
    return '(m.rowid IN (SELECT rowid FROM message_index WHERE message_index MATCH ?) OR m.rowid IN (SELECT rowid FROM message_search WHERE message_search MATCH ?))'
  }
  private searchWhere(accountId: string, query: SearchQuery, args: (string | number)[]) {
    const sql = this.sql
    return query.groups
      .map(
        (group) =>
          '(' +
          group
            .map((term) => {
              if (term.kind === 'attachment') return `${sql.files}>0`
              const has = `instr(${sql.labels},?)>0`
              if (term.kind === 'label' || term.kind === 'notLabel') {
                args.push(JSON.stringify(term.value))
                return (term.kind === 'notLabel' ? 'NOT ' : '') + has
              }
              // As in Gmail, from:me is the mail the account sent and to:me mail to its address.
              const me = term.value.toLowerCase() === 'me'
              if (term.kind === 'from' && me) {
                args.push(JSON.stringify('SENT'))
                return has
              }
              if (term.kind === 'from' || term.kind === 'to') {
                const address = me ? this.accountEmail(accountId) : term.value
                if (!address) return '0'
                const whole = wholeAddress(address)
                const pattern = '%' + address.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%'
                const fields = term.kind === 'from' ? [sql.from] : [sql.to, sql.cc]
                // The LIKE is only a quick filter before header_has for a whole address.
                return `(${fields
                  .map((header) => {
                    args.push(pattern, ...(whole ? [address] : []))
                    return `(lower(coalesce(${header},'')) LIKE ? ESCAPE '\\'${whole ? ` AND header_has(${header},?)` : ''})`
                  })
                  .join(' OR ')})`
              }
              return this.matches(
                args,
                (term.kind === 'subject' ? 'subject : ' : '') + '"' + term.value.replace(/"/g, '""') + '"'
              )
            })
            .join(' AND ') +
          ')'
      )
      .join(' OR ')
  }
  search(accountId: string, query: SearchQuery, offset: number, count = 20) {
    const args: (string | number)[] = [accountId]
    const where = this.searchWhere(accountId, query, args)
    args.push(count + 1, offset)
    const messages = this.db
      .prepare(
        `SELECT m.id,m.thread_id FROM messages m WHERE m.account_id=? AND NOT ${junk(this.sql.labels)} AND (${where}) ORDER BY m.date DESC,m.id LIMIT ? OFFSET ?`
      )
      .all(...args) as { id: string; thread_id: string }[]
    return {
      messages: messages.slice(0, count).map((m) => ({ id: m.id, threadId: m.thread_id })),
      hasMore: messages.length > count
    }
  }
  messagesById(accountId: string, ids: string[]) {
    const statement = this.db.prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE account_id=? AND id=?`)
    return ids.flatMap((id) => {
      const row = statement.get(accountId, id) as MessageRow | undefined
      return row ? this.parsed(accountId, [row]) : []
    })
  }
  clearDeliveries(accountId: string) {
    this.db.transaction(() => {
      this.db
        .prepare('DELETE FROM app_settings WHERE key IN (?,?)')
        .run(`parcels:${accountId}`, `ai-deliveries:${accountId}`)
      this.db.prepare('DELETE FROM delivery_seen WHERE account_id=?').run(accountId)
      this.db.prepare('DELETE FROM delivery_receipts WHERE account_id=?').run(accountId)
    })()
  }
  deliverySettings(accountId: string) {
    return this.setting(`ai-deliveries:${accountId}`, (value) => DeliverySettings.parse(value), noDeliveries)
  }
  saveDeliverySettings(accountId: string, settings: DeliverySettings) {
    this.saveSetting(`ai-deliveries:${accountId}`, settings)
  }
  parcels(accountId: string): Parcel[] {
    return this.setting(`parcels:${accountId}`, (value) => Parcel.array().parse(value), [])
  }
  saveParcels(accountId: string, parcels: Parcel[]) {
    this.saveSetting(`parcels:${accountId}`, Parcel.array().parse(parcels))
  }
  deliveryReceipts(accountId: string): Receipt[] {
    const rows = this.db
      .prepare('SELECT DISTINCT receipt FROM delivery_receipts WHERE account_id=?')
      .all(accountId) as { receipt: string }[]
    return rows.map((row) => Receipt.parse(JSON.parse(row.receipt)))
  }
  saveReceipt(accountId: string, parcels: Parcel[], parcel: Parcel, receipt: Receipt | null) {
    this.db.transaction(() => {
      this.saveParcels(accountId, parcels)
      if (receipt) {
        const insert = this.db.prepare(
          'INSERT INTO delivery_receipts(account_id,message_id,parcel_id,receipt) VALUES(?,?,?,?)'
        )
        for (const source of parcel.sources)
          insert.run(accountId, source.id, parcel.id, JSON.stringify(receipt))
      } else
        this.db
          .prepare('DELETE FROM delivery_receipts WHERE account_id=? AND parcel_id=?')
          .run(accountId, parcel.id)
    })()
  }
  // Use the recent thread index to find messages, including archived mail. A date cursor
  // would miss earlier messages the background download brought in late. Reconsider a preview
  // once if the actual body becomes available.
  deliveryMail(accountId: string, since: number, limit: number) {
    const { labels, partial } = this.sql
    const rows = this.db
      .prepare(
        `SELECT m.id FROM threads t INDEXED BY thread_rows
      CROSS JOIN messages m ON m.account_id=t.account_id AND m.thread_id=t.id
      LEFT JOIN delivery_seen d ON d.account_id=m.account_id AND d.message_id=m.id
      WHERE t.account_id=? AND t.date>=? AND m.date>=?
        AND (d.partial IS NULL OR (d.partial=1 AND NOT (${partial})))
        AND NOT (${junk(labels)} OR ${hasLabel(labels, 'SENT')} OR ${hasLabel(labels, 'DRAFT')})
      ORDER BY m.date,m.id LIMIT ?`
      )
      .all(accountId, since, since, limit) as { id: string }[]
    return this.messagesById(
      accountId,
      rows.map((row) => row.id)
    )
  }
  deliverySubjects(accountId: string, ids: string[]) {
    const labels = this.sql.labels
    const rows = this.db
      .prepare(
        `SELECT id,coalesce(subject,json_extract(data,'$.subject')) AS subject
      FROM messages m WHERE account_id=? AND id IN (SELECT value FROM json_each(?))
      AND NOT (${junk(labels)} OR ${hasLabel(labels, 'SENT')} OR ${hasLabel(labels, 'DRAFT')})`
      )
      .all(accountId, JSON.stringify(ids)) as { id: string; subject: string }[]
    return new Map(rows.map((row) => [row.id, row.subject]))
  }
  saveDeliveryBatch(
    accountId: string,
    parcels: Parcel[],
    messages: Pick<Message, 'id' | 'partial' | 'date'>[],
    since: number
  ) {
    this.db.transaction(() => {
      this.saveParcels(accountId, parcels)
      const seen = this.db.prepare(`INSERT INTO delivery_seen(account_id,message_id,partial,date)
        VALUES(?,?,?,?) ON CONFLICT(account_id,message_id) DO UPDATE SET partial=excluded.partial`)
      for (const m of messages) seen.run(accountId, m.id, Number(!!m.partial), m.date)
      this.db.prepare('DELETE FROM delivery_seen WHERE account_id=? AND date<?').run(accountId, since)
    })()
  }
  // Run at the end of a cache commit which could have removed a source. Keep a parcel
  // while at least one mail survives, but never use a removed mail as evidence again.
  private pruneDeliverySources(accountId: string, excluded: string[]) {
    if (excluded.length) {
      const ids = JSON.stringify(excluded)
      for (const table of ['delivery_seen', 'delivery_receipts'])
        this.db
          .prepare(
            `DELETE FROM ${table} WHERE account_id=? AND message_id IN (SELECT value FROM json_each(?))`
          )
          .run(accountId, ids)
    }
    const parcels = this.parcels(accountId)
    if (!parcels.length) return
    const ids = new Set(parcels.flatMap((p) => [...p.sources, ...p.possible].map((s) => s.id)))
    const live = this.deliverySubjects(accountId, [...ids])
    if (live.size === ids.size) return
    const kept = parcels
      .map((p) => ({
        ...p,
        sources: p.sources.filter((s) => live.has(s.id)),
        possible: p.possible.filter((s) => live.has(s.id)),
        check:
          p.sources.some((s) => !live.has(s.id)) || p.check?.refs.some((id) => !live.has(id))
            ? undefined
            : p.check
      }))
      .filter((p) => p.sources.length)
    this.saveParcels(accountId, kept)
  }
  // Newest cached messages matching an explicit Ask AI scope; Trash and Spam are excluded.
  scopeMessages(
    accountId: string,
    scope: { query: SearchQuery | null; from: number | null; to: number | null },
    limit: number
  ) {
    const args: (string | number)[] = [accountId]
    const conditions = [`NOT ${junk(this.sql.labels)}`]
    if (scope.query?.groups.length)
      conditions.push(`(${this.searchWhere(accountId, scope.query, args)})`)
    if (scope.from !== null) {
      conditions.push('m.date>=?')
      args.push(scope.from)
    }
    if (scope.to !== null) {
      conditions.push('m.date<?')
      args.push(scope.to)
    }
    const where = conditions.join(' AND ')
    const matched = (
      this.db
        .prepare(`SELECT count(*) AS count FROM messages m WHERE m.account_id=? AND ${where}`)
        .get(...args) as { count: number }
    ).count
    const rows = this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.account_id=? AND ${where} ORDER BY m.date DESC,m.id LIMIT ?`
      )
      .all(...args, limit) as MessageRow[]
    return { matched, messages: this.parsed(accountId, rows) }
  }
  // Whether an address is in the From, To, Cc or Reply-To of the account's mail outside Trash and
  // Spam, with a display name it goes by there. A substring prefilter, then the parsed headers
  // (read from their columns: no body is decompressed).
  addressInHeaders(accountId: string, address: string): { found: boolean; name: string } {
    const needle = '%' + address.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%'
    const sql = this.sql
    const fields = [sql.from, sql.to, sql.cc, sql.replyTo]
    const rows = this.db
      .prepare(
        `SELECT ${fields.map((field, index) => `${field} AS h${index}`).join(',')} FROM messages m WHERE m.account_id=? AND NOT ${junk(sql.labels)} AND (${fields
          .map((field) => `lower(coalesce(${field},'')) LIKE ? ESCAPE '\\'`)
          .join(' OR ')}) ORDER BY m.date DESC LIMIT 40`
      )
      .all(accountId, ...fields.map(() => needle)) as Record<string, string | null>[]
    let found = false,
      name = ''
    for (const row of rows) {
      for (const header of fields.map((_field, index) => row[`h${index}`])) {
        if (!header) continue
        try {
          for (const value of parseDraftAddresses(header))
            if (value.address.toLowerCase() === address.toLowerCase()) {
              found = true
              name ||= value.name
            }
        } catch {
          // A malformed received header vouches for no address.
        }
      }
      if (found && name) break
    }
    return { found, name }
  }
  // Cached conversations with a message carrying a label (SENT, a user label), newest first;
  // Trash and Spam are left out.
  labeledThreads(accountId: string, label: string, limit: number): Row[] {
    const labels = this.sql.labels
    const ids = this.db
      .prepare(
        `SELECT m.thread_id AS id,max(m.date) AS last FROM messages m WHERE m.account_id=? AND instr(${labels},?)>0 AND NOT ${junk(labels)} GROUP BY m.thread_id ORDER BY last DESC LIMIT ?`
      )
      .all(accountId, JSON.stringify(label), limit) as { id: string }[]
    return ids.flatMap(({ id }) => {
      const row = this.row(accountId, id)
      return row ? [row] : []
    })
  }
  // Ask AI retrieval below: account-partitioned, newest or best first, Trash and Spam excluded.
  // The From headers of the account's sent mail, which name its own sending addresses.
  sentFrom(accountId: string): string[] {
    return (
      this.db
        .prepare(
          `SELECT DISTINCT ${this.sql.from} AS sender FROM messages m WHERE m.account_id=? AND ${hasLabel(this.sql.labels, 'SENT')} LIMIT 50`
        )
        .all(accountId) as { sender: string }[]
    ).map((row) => row.sender)
  }
  // Messages outside one conversation whose From, To or Cc contains any of the addresses. This is
  // a substring prefilter; the caller checks the parsed addresses.
  mentioning(
    accountId: string,
    addresses: string[],
    except: string | null,
    range: { from: number; to: number } | null,
    limit: number
  ) {
    if (!addresses.length) return []
    const args: (string | number)[] = [accountId, except ?? '']
    const sql = this.sql
    const header = (field: string) =>
      addresses
        .map((address) => {
          args.push('%' + address.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%')
          return `lower(coalesce(${field},'')) LIKE ? ESCAPE '\\'`
        })
        .join(' OR ')
    const where = [sql.from, sql.to, sql.cc].map(header).join(' OR ')
    if (range) args.push(range.from, range.to)
    return this.parsed(
      accountId,
      this.db
        .prepare(
          `SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.account_id=? AND m.thread_id<>? AND NOT ${junk(sql.labels)} AND (${where})${range ? ' AND m.date>=? AND m.date<?' : ''} ORDER BY m.date DESC,m.id LIMIT ?`
        )
        .all(...args, limit) as MessageRow[]
    )
  }
  // Full-text matches for an FTS5 query, best bm25 score (most negative) first; a subject match
  // weighs twice a sender or body match. While the compaction runs, the messages it hasn't moved
  // over are ranked in the earlier index, alongside.
  ranked(accountId: string, match: string, range: { from: number; to: number } | null, limit: number) {
    const select = (index: string) =>
      `SELECT ${MESSAGE_COLUMNS.split(',').map((column) => `m.${column}`).join(',')},bm25(${index},1.0,2.0,1.0) AS score FROM ${index} JOIN messages m ON m.rowid=${index}.rowid
       WHERE ${index} MATCH ? AND m.account_id=? AND NOT ${junk(this.sql.labels)}${range ? ' AND m.date>=? AND m.date<?' : ''}`
    const args: (string | number)[] = [match, accountId, ...(range ? [range.from, range.to] : [])]
    const rows = this.db
      .prepare(
        `${select('message_index')}${this.legacy ? ` UNION ALL ${select('message_search')}` : ''} ORDER BY score,date DESC LIMIT ?`
      )
      .all(...args, ...(this.legacy ? args : []), limit) as (MessageRow & { score: number })[]
    return rows.map((row) => ({ message: Message.parse(this.decode(accountId, row).message), score: row.score }))
  }
  // Writes conversations read from Gmail, removes those Gmail no longer has, and checkpoints sync,
  // in one transaction. A conversation read as list details only (`partial` messages) keeps the
  // bodies already cached for those messages, with the fresh labels: a metadata read never
  // replaces a downloaded body. `options.quiet` marks what it stores as never to notify (the
  // background download), `options.listed` is the complete Inbox listing of a full resync, which
  // decides the Inbox projection of conversations already cached.
  commit(
    accountId: string,
    threads: Thread[],
    removed: string[],
    state: SyncState,
    replaceInbox = false,
    searchOnly = false,
    expectedRevision?: number,
    skipped: string[] = [],
    unanswered: string[] = [],
    options: { quiet?: boolean; listed?: string[] } = {}
  ) {
    const changed = [...threads.map((thread) => thread.id), ...removed]
    if (expectedRevision !== undefined && this.changedSince(accountId, changed, expectedRevision))
      throw new Error('Mailbox changed during reading; retry the operation.')
    // threads.inbox is membership of the Inbox projection, never a substitute for provider labels
    // (which remain per-message in data). Clearing it retains every absent message and its FTS row.
    // One transaction owns cache content, deletions and the history checkpoint.
    // Skipped threads were not read: their cached copy and projection stay as they were.
    const kept = JSON.stringify([...skipped, ...unanswered])
    const quietSince = Date.now() - 2 * 86400000
    this.db.transaction(() => {
      // What the background download stores is older mail, never newer than mail the cache already
      // holds; a message newer than all of it arrived meanwhile, and notifies like new mail.
      const newest = options.quiet
        ? ((this.db.prepare('SELECT max(date) AS date FROM threads WHERE account_id=?').get(accountId) as { date: number | null })
            .date ?? -1)
        : -1
      if (replaceInbox) {
        const listed = JSON.stringify(options.listed ?? [])
        const cleared = this.db
          .prepare(
            'SELECT id FROM threads WHERE account_id=? AND inbox=1 AND id NOT IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT value FROM json_each(?))'
          )
          .all(accountId, kept, listed) as { id: string }[]
        changed.push(...cleared.map((row) => row.id))
        this.db
          .prepare(
            'UPDATE threads SET inbox=0 WHERE account_id=? AND inbox=1 AND id NOT IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT value FROM json_each(?))'
          )
          .run(accountId, kept, listed)
        if (options.listed?.length) {
          const added = this.db
            .prepare('SELECT id FROM threads WHERE account_id=? AND inbox=0 AND id IN (SELECT value FROM json_each(?))')
            .all(accountId, listed) as { id: string }[]
          changed.push(...added.map((row) => row.id))
          this.db
            .prepare('UPDATE threads SET inbox=1 WHERE account_id=? AND id IN (SELECT value FROM json_each(?))')
            .run(accountId, listed)
        }
        // History can't vouch for any cached conversation after the gap: each is read back as
        // list details later (pending()), so none keeps labels from before it.
        this.db
          .prepare(
            'INSERT OR IGNORE INTO sync_pending(account_id,thread_id) SELECT account_id,id FROM threads WHERE account_id=?'
          )
          .run(accountId)
      }
      for (const id of removed) {
        this.db
          .prepare(
            'DELETE FROM notify_quiet WHERE account_id=? AND message_id IN (SELECT id FROM messages WHERE account_id=? AND thread_id=?)'
          )
          .run(accountId, accountId, id)
        this.db.prepare('DELETE FROM threads WHERE account_id=? AND id=?').run(accountId, id)
        // A summary goes with its conversation; chats that quoted it stay until deleted.
        this.db
          .prepare('DELETE FROM ai_summaries WHERE account_id=? AND thread_id=?')
          .run(accountId, id)
        this.db
          .prepare('DELETE FROM sync_pending WHERE account_id=? AND thread_id=?')
          .run(accountId, id)
      }
      let lostSource = removed.length > 0
      const excluded: string[] = []
      const existing = this.db.prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE account_id=? AND thread_id=?`)
      const summary = this.db.prepare(
        'UPDATE threads SET date=?,unread=?,starred=?,trash=?,spam=?,partial=?,row=?,facts=?,waiting_from=?,waiting_at=?,waiting_to=?,waiting_asks=?,done=? WHERE account_id=? AND id=?'
      )
      const correspond = this.db.prepare('INSERT OR IGNORE INTO correspondents(account_id,address) VALUES(?,?)')
      for (const input of threads) {
        let thread = Thread.parse(input)
        if (thread.messages.length === 0 || thread.messages.some((m) => m.threadId !== thread.id))
          throw new Error('Invalid conversation membership')
        const before = new Map(
          (existing.all(accountId, thread.id) as MessageRow[]).map((row) => {
            const decoded = this.decode(accountId, row)
            const message = Message.safeParse(decoded.message)
            return [row.id, { row, message: message.success ? message.data : null, body: decoded.body }] as const
          })
        )
        if (thread.messages.some((m) => m.partial))
          thread = {
            ...thread,
            messages: thread.messages.map((m) => {
              const old = m.partial ? before.get(m.id)?.message : null
              // The fresh labels, and the list headers an earlier build didn't keep.
              return old && !old.partial
                ? {
                    ...old,
                    labels: m.labels,
                    ...(m.unsubscribe ? { unsubscribe: m.unsubscribe } : {}),
                    ...(m.bulk ? { bulk: m.bulk } : {}),
                    ...(m.dmarc ? { dmarc: m.dmarc } : {})
                  }
                : m
            })
          }
        this.db
          .prepare(
            searchOnly
              ? 'INSERT INTO threads (account_id,id,inbox) VALUES (?,?,0) ON CONFLICT(account_id,id) DO NOTHING'
              : 'INSERT INTO threads (account_id,id,inbox) VALUES (?,?,?) ON CONFLICT(account_id,id) DO UPDATE SET inbox=excluded.inbox'
          )
          .run(
            ...(searchOnly
              ? [accountId, thread.id]
              : [
                  accountId,
                  thread.id,
                  Number(thread.messages.some((m) => m.labels.includes('INBOX')))
                ])
          )
        const ids = new Set(thread.messages.map((m) => m.id))
        for (const [id, { row }] of before)
          if (!ids.has(id)) {
            lostSource = true
            this.db.prepare('DELETE FROM messages WHERE rowid=?').run(row.rowid)
          }
        for (const m of thread.messages) {
          if (before.has(m.id) && m.labels.some((label) => ['TRASH', 'SPAM', 'SENT', 'DRAFT'].includes(label)))
            excluded.push(m.id)
          this.writeMessage(accountId, thread.id, m, before.get(m.id))
          // Mail the background download stores never notifies: what is unread in the Inbox, and
          // anything from the last two days (the notification look-back reaches one day back).
          if (
            options.quiet &&
            !before.has(m.id) &&
            m.date <= newest &&
            ((m.labels.includes('UNREAD') && m.labels.includes('INBOX')) || m.date > quietSince)
          )
            this.db
              .prepare('INSERT OR IGNORE INTO notify_quiet(account_id,message_id) VALUES(?,?)')
              .run(accountId, m.id)
        }
        const value = summarize(thread)
        summary.run(value.date, value.unread, value.starred, value.trash, value.spam, value.partial,
          storedRow(value.row), JSON.stringify(value.facts), value.waiting.from, value.waiting.at, value.waiting.to,
          value.waiting.asks, value.done, accountId, thread.id)
        // Whom the user has written to stays known once a sent message of theirs was cached.
        const written = new Set(
          thread.messages
            .filter((m) => m.labels.includes('SENT') && !m.labels.includes('DRAFT'))
            .flatMap((m) => [...headerAddresses(m.to), ...headerAddresses(m.cc ?? '')])
        )
        for (const address of written) correspond.run(accountId, address)
        // A read of list details settles a read-back of labels, not one that needs the bodies.
        if (!searchOnly)
          this.db
            .prepare(`DELETE FROM sync_pending WHERE account_id=? AND thread_id=?${value.partial ? ' AND body=0' : ''}`)
            .run(accountId, thread.id)
      }
      if (lostSource || excluded.length) this.pruneDeliverySources(accountId, excluded)
      for (const id of skipped) this.skip(accountId, id, true, false)
      for (const id of unanswered) this.skip(accountId, id, true, true)
      if (!searchOnly)
        this.db
          .prepare('UPDATE sync SET cursor=?,last_sync=? WHERE account_id=?')
          .run(state.cursor, state.lastSync, accountId)
    })()
    // Only a commit that changed a thread is a new revision; a checkpoint alone is not.
    if (!changed.length) return
    this.generation++
    for (const id of changed) this.changes.set(`${accountId}\u0000${id}`, this.generation)
  }
  // Queues a thread that failed on its own for a later read. Its inbox eligibility only ever
  // widens. An unreadable reply counts an attempt and backs off. An unanswered read (server
  // error or no response) may have met a brief outage that the other reads in its pass missed,
  // so the first in a row is due again at the next poll; only a second one backs off.
  private skip(accountId: string, id: string, inbox: boolean, unanswered: boolean) {
    const previous = this.db
      .prepare('SELECT attempts,unanswered FROM sync_pending WHERE account_id=? AND thread_id=?')
      .get(accountId, id) as { attempts: number; unanswered: number } | undefined
    const attempts = (previous?.attempts ?? 0) + Number(!unanswered),
      streak = unanswered ? (previous?.unanswered ?? 0) + 1 : 0
    const retryAt = !unanswered
      ? Date.now() + Math.min(RETRY_MAX, RETRY_BASE * 2 ** (attempts - 1))
      : streak === 1
        ? 0
        : Date.now() + Math.min(UNANSWERED_MAX, UNANSWERED_BASE * 2 ** (streak - 2))
    this.db
      .prepare(
        `INSERT INTO sync_pending(account_id,thread_id,inbox,attempts,unanswered,retry_at) VALUES(?,?,?,?,?,?)
         ON CONFLICT(account_id,thread_id) DO UPDATE SET inbox=max(inbox,excluded.inbox),attempts=excluded.attempts,unanswered=excluded.unanswered,retry_at=excluded.retry_at`
      )
      .run(accountId, id, Number(inbox), attempts, streak, retryAt)
  }
  // Pending threads due for a read-back, newest conversation first. A retry time beyond the
  // longest backoff means the clock moved back, so that thread is due as well.
  // Only read-backs of labels and membership: those that need the bodies again (`body`) are
  // prefetching's (`bodyPending`).
  pending(accountId: string, limit: number, fifo = false): string[] {
    const now = Date.now()
    return (
      this.db
        .prepare(
          `SELECT thread_id AS id FROM sync_pending p WHERE account_id=? AND body=0 AND (retry_at<=? OR retry_at>?)
           ORDER BY ${fifo ? 'p.rowid' : '(SELECT max(date) FROM messages m WHERE m.account_id=p.account_id AND m.thread_id=p.thread_id) DESC NULLS FIRST,thread_id'}
           LIMIT ?`
        )
        .all(accountId, now, now + RETRY_MAX, limit) as { id: string }[]
    ).map((row) => row.id)
  }
  // Commits a read-back of due pending threads. A fresh copy joins the inbox projection only
  // when its entry allows it (listed or touched by history); otherwise it can only leave it.
  // Every due entry leaves the queue unless the thread was skipped again and is still worth a
  // retry: cached, or with an entry that may join the inbox.
  settle(
    accountId: string,
    due: string[],
    threads: Thread[],
    removed: string[],
    skipped: string[],
    unanswered: string[] = []
  ) {
    this.db.transaction(() => {
      const entry = this.db.prepare(
          'SELECT inbox FROM sync_pending WHERE account_id=? AND thread_id=?'
        ),
        projected = this.db.prepare('SELECT inbox FROM threads WHERE account_id=? AND id=?')
      const eligible = new Set(
        threads
          .filter((t) =>
            [entry, projected].some(
              (query) => (query.get(accountId, t.id) as { inbox: number } | undefined)?.inbox
            )
          )
          .map((t) => t.id)
      )
      const retry = (id: string) =>
        this.hasThread(accountId, id) ||
        !!(entry.get(accountId, id) as { inbox: number } | undefined)?.inbox
      const again = new Set(skipped.filter(retry)),
        unansweredAgain = new Set(unanswered.filter(retry))
      for (const id of due)
        if (!again.has(id) && !unansweredAgain.has(id))
          this.db
            .prepare('DELETE FROM sync_pending WHERE account_id=? AND thread_id=?')
            .run(accountId, id)
      this.commit(accountId, threads, removed, this.state(accountId))
      for (const thread of threads)
        this.db
          .prepare('UPDATE threads SET inbox=? WHERE account_id=? AND id=?')
          .run(
            Number(
              eligible.has(thread.id) && thread.messages.some((m) => m.labels.includes('INBOX'))
            ),
            accountId,
            thread.id
          )
      for (const id of again) this.skip(accountId, id, false, false)
      for (const id of unansweredAgain) this.skip(accountId, id, false, true)
    })()
  }
  // Conversations listed or touched but not read yet (the background download's failures, a long
  // history's rest): sync reads their list details back later, as a conversation that may join
  // the Inbox when `inbox`.
  queueRead(accountId: string, ids: string[], inbox: boolean) {
    const insert = this.db.prepare(
      `INSERT INTO sync_pending(account_id,thread_id,inbox) VALUES(?,?,?)
       ON CONFLICT(account_id,thread_id) DO UPDATE SET inbox=max(inbox,excluded.inbox)`
    )
    this.db.transaction(() => {
      for (const id of ids) insert.run(accountId, id, Number(inbox))
    })()
  }
  // Which of these conversations prefetching should read whole: one with a message only listed,
  // or decoded by an earlier build.
  wantsBody(accountId: string, ids: string[]): string[] {
    if (!ids.length) return []
    const wanted = new Set(
      (
        this.db
          .prepare(
            `SELECT id FROM threads WHERE account_id=? AND id IN (SELECT value FROM json_each(?)) AND (partial=1
             OR EXISTS (SELECT 1 FROM sync_pending p WHERE p.account_id=threads.account_id AND p.thread_id=threads.id AND p.body=1))`
          )
          .all(accountId, JSON.stringify(ids)) as { id: string }[]
      ).map((row) => row.id)
    )
    return ids.filter((id) => wanted.has(id))
  }
  // Cached conversations whose bodies must be read again (decoded by an earlier build), newest
  // first.
  // Those backing off after a failed read wait for their time (a retry time beyond the longest
  // backoff means the clock moved back, so that one is due), and `exclude` leaves out others, both
  // before the limit, so failing entries never hold the rest back.
  bodyPending(accountId: string, limit: number, exclude: string[] = []): string[] {
    const now = Date.now()
    return (
      this.db
        .prepare(
          `SELECT p.thread_id AS id FROM sync_pending p JOIN threads t ON t.account_id=p.account_id AND t.id=p.thread_id
           WHERE p.account_id=? AND p.body=1 AND (p.retry_at<=? OR p.retry_at>?)
           AND p.thread_id NOT IN (SELECT value FROM json_each(?)) ORDER BY t.date DESC,t.id LIMIT ?`
        )
        .all(accountId, now, now + RETRY_MAX, JSON.stringify(exclude), limit) as { id: string }[]
    ).map((row) => row.id)
  }
  // A whole read of a conversation decoded by an earlier build failed on its own: it is read again
  // after 15 minutes, doubling to a day.
  bodyFailed(accountId: string, id: string) {
    const entry = this.db
      .prepare('SELECT attempts FROM sync_pending WHERE account_id=? AND thread_id=? AND body=1')
      .get(accountId, id) as { attempts: number } | undefined
    if (!entry) return
    const attempts = entry.attempts + 1
    this.db
      .prepare('UPDATE sync_pending SET attempts=?,retry_at=? WHERE account_id=? AND thread_id=? AND body=1')
      .run(attempts, Date.now() + Math.min(RETRY_MAX, RETRY_BASE * 2 ** (attempts - 1)), accountId, id)
  }
  // A conversation Gmail no longer has (404 to a whole read): removed from the cache, like sync
  // removes one, unless a commit changed it since `revision`. Returns whether it was removed.
  removeGone(accountId: string, id: string, revision: number) {
    // Changed meanwhile: sync decides.
    if (!this.hasThread(accountId, id) || this.changedSince(accountId, [id], revision)) return false
    this.commit(accountId, [], [id], this.state(accountId), false, true)
    return true
  }
  // Whole conversations prefetching or opening read: their bodies, with no change to the Inbox
  // projection, settling any read-back that waited for the bodies. A conversation a commit
  // changed since `revision` keeps that commit's copy. Returns the IDs written.
  cacheBodies(accountId: string, threads: Thread[], revision: number) {
    const fresh = threads.filter((thread) => !this.changedSince(accountId, [thread.id], revision))
    if (!fresh.length) return []
    this.db.transaction(() => {
      this.commit(accountId, fresh, [], this.state(accountId), false, true)
      for (const thread of fresh)
        if (!thread.messages.some((m) => m.partial))
          this.db
            .prepare('DELETE FROM sync_pending WHERE account_id=? AND thread_id=? AND body=1')
            .run(accountId, thread.id)
    })()
    return fresh.map((thread) => thread.id)
  }
  // Threads backing off after Gmail could not give them: an unreadable reply, or unanswered
  // reads on two passes in a row. A first unanswered read, due again next poll, is not counted.
  skippedThreads(accountId: string) {
    return (
      this.db
        .prepare(
          'SELECT count(*) AS count FROM sync_pending WHERE account_id=? AND (attempts>0 OR unanswered>1)'
        )
        .get(accountId) as { count: number }
    ).count
  }
  cacheSearch(accountId: string, threads: Thread[], expectedRevision?: number) {
    this.commit(accountId, threads, [], this.state(accountId), false, true, expectedRevision)
  }
  backup(path: string) {
    return this.db.backup(path)
  }
  close() {
    this.db.close()
  }
  // Whether the cache is still open: quitting closes it while a timer may still tick.
  get open() {
    return this.db.open
  }
}

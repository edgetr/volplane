import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { mapConcurrent } from '../concurrent'
import { decodeWords, mayEncode, plainSnippet } from '../../shared/text'
import { DraftId } from '../../shared/id'
import {
  Thread,
  Message,
  Id,
  PAGE_SIZE,
  type Attachment,
  type ForwardedMessage,
  type Invite,
  Label,
  type LabelDelta
} from '../../shared/contracts'
import {
  AppError,
  GmailNotFound,
  GmailMutationRejected,
  GmailNotSubmitted,
  GmailReadRejected,
  GmailUnavailable
} from '../errors'
import { parseDeliveryStatus } from './delivery-status'
import { parseInvite } from './calendar'
import { embeddedParts, parameter, typedName, uncomment } from './mime'
import { BATCH_SIZE, COST, QuotaLane, background, type GmailMethod, type Priority } from './quota'

const Body = z.object({
  data: z.string().optional(),
  attachmentId: z.string().optional(),
  size: z.number().int().nonnegative().optional()
})
type Part = {
  partId?: string
  mimeType?: string
  filename?: string
  body?: z.infer<typeof Body>
  headers?: { name: string; value: string }[]
  parts?: Part[]
}
const PartSchema: z.ZodType<Part> = z.lazy(() =>
  z.object({
    partId: z.string().optional(),
    mimeType: z.string().optional(),
    filename: z.string().optional(),
    body: Body.optional(),
    headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
    parts: z.array(PartSchema).optional()
  })
)
const ProviderMessage = z.object({
  snippet: z.string().optional(),
  id: Id,
  threadId: Id,
  labelIds: z.array(z.string()).default([]),
  internalDate: z.string(),
  payload: PartSchema
})
const ProviderThread = z.object({ id: Id, messages: z.array(ProviderMessage).min(1) })
// How deep a message's parts may nest. Parsing and decoding recurse once a level, so a deeper tree
// (only hostile mail builds one; forwarded chains rarely pass 20) would overflow the stack; it is
// refused as unreadable before any of that, walked with a stack of our own.
const PART_DEPTH = 64
function shallowParts(value: unknown) {
  const messages = (value as { messages?: unknown } | null)?.messages
  if (!Array.isArray(messages)) return
  const stack: [unknown, number][] = messages.map((message) => [(message as { payload?: unknown } | null)?.payload, 1])
  while (stack.length) {
    const [part, depth] = stack.pop()!
    const parts = (part as { parts?: unknown } | null)?.parts
    if (!Array.isArray(parts) || !parts.length) continue
    if (depth >= PART_DEPTH) throw new AppError('invalid', 'Google returned a message nested too deeply to read.')
    for (const child of parts) stack.push([child, depth + 1])
  }
}
// A conversation as Gmail sent it, once its parts are known to nest within PART_DEPTH.
function providerThread<T extends z.ZodTypeAny>(value: unknown, schema: T): z.infer<T> {
  return decoded(() => {
    shallowParts(value)
    return schema.parse(value)
  })
}
function mimeDisposition(part: Part): 'inline' | 'attachment' | null {
  const value = dispositionToken(part)
  return value === 'inline' || value === 'attachment' ? value : null
}
export const MessageList = z.object({
  messages: z.array(z.object({ id: Id, threadId: Id })).default([]),
  nextPageToken: z.string().optional()
})
export const ThreadList = z.object({
  threads: z.array(z.object({ id: Id })).default([]),
  nextPageToken: z.string().optional(),
  resultSizeEstimate: z.number().int().nonnegative().optional()
})
// Gmail reports each history message with its labels; sync reads them as inbox evidence.
const HistoryMessage = z.object({
  id: Id,
  threadId: Id.optional(),
  labelIds: z.array(z.string()).optional()
})
const HistoryEntry = z.object({
  id: z.string().optional(),
  messagesAdded: z.array(z.object({ message: HistoryMessage })).default([]),
  messagesDeleted: z.array(z.object({ message: HistoryMessage })).default([]),
  labelsAdded: z
    .array(z.object({ message: HistoryMessage, labelIds: z.array(Id).optional() }))
    .default([]),
  labelsRemoved: z
    .array(z.object({ message: HistoryMessage, labelIds: z.array(Id).optional() }))
    .default([])
})
export const HistoryPage = z.object({
  history: z.array(HistoryEntry).default([]),
  historyId: z.string().min(1),
  nextPageToken: z.string().optional()
})
// Text and calendar parts larger than these are not downloaded into the message. Attached messages
// Gmail leaves unexpanded (a base64 .eml) are read up to the body limit in all, and at most as many
// as a message shows forwarded ones, per message.
const BODY_LIMIT = 5000000,
  CALENDAR_LIMIT = 1000000,
  EMBEDDED_COUNT = 50
const BODY_TYPES = ['text/plain', 'text/html']
const SIGNATURES = ['application/pkcs7-signature', 'application/x-pkcs7-signature', 'application/pgp-signature']
const mime = (part: Part) => (part.mimeType ?? '').toLowerCase()
const headerOf = (part: Part, name: string) =>
  part.headers?.find((header) => header.name.toLowerCase() === name)?.value
// The disposition as written, comments removed and lowercased: inline, attachment or another
// value; null without one.
function dispositionToken(part: Part) {
  const value = headerOf(part, 'content-disposition')
  return (value === undefined ? '' : uncomment(value)).split(';')[0]?.trim().toLowerCase() || null
}
// A Content-ID longer than an attachment keeps (1,024) names nothing, so one part's never makes
// its whole conversation unreadable.
const contentIdOf = (part: Part) => {
  const value = headerOf(part, 'content-id')?.trim().replace(/^<|>$/g, '')
  return value && value.length <= 1024 ? value : null
}
// The charset a part's Content-Type declares (a text file's own encoding); Gmail's mimeType
// leaves it out.
const charsetOf = (part: Part) => {
  const value = parameter(headerOf(part, 'content-type'), 'charset')?.toLowerCase()
  return value && /^[\w.:-]{1,40}$/.test(value) ? value : null
}
const contentLocationOf = (part: Part) => {
  const value = headerOf(part, 'content-location')?.trim().replace(/^<|>$/g, '')
  return value && value.length <= 1024 ? value : null
}
// A text/plain or text/html part is the message's own text unless it is a file: a disposition
// of attachment (or one this reader doesn't know), as mailparser reads it, or a name without any
// disposition. A Content-ID alone doesn't make it a file (LinkedIn's and Notion's bodies carry one).
function bodyText(part: Part) {
  if (!BODY_TYPES.includes(mime(part))) return false
  const disposition = dispositionToken(part)
  return disposition === 'inline' || (!disposition && !part.filename)
}
const calendarPart = (part: Part) =>
  ['text/calendar', 'application/ics'].includes(mime(part)) || /\.ics$/i.test(part.filename ?? '')
// S/MIME's encrypted form: enveloped data, or an smime.p7m that doesn't say what it holds.
function smimeEncrypted(part: Part) {
  if (!['application/pkcs7-mime', 'application/x-pkcs7-mime'].includes(mime(part))) return false
  const kind = parameter(headerOf(part, 'content-type'), 'smime-type')?.toLowerCase()
  return kind ? kind === 'enveloped-data' || kind === 'authenveloped-data' : /\.p7m$/i.test(part.filename ?? '')
}
// A charset only an HTML body's own <meta> names.
function metaCharset(bytes: Buffer) {
  const head = bytes.subarray(0, 4096).toString('latin1')
  const name = /<meta\b[^>]*?charset\s*=\s*["']?\s*([A-Za-z0-9_.:-]+)/i.exec(head)?.[1]
  // HTML reads a meta that names UTF-16 as UTF-8: the bytes it is in are ASCII-compatible.
  return name && /^utf-?16/i.test(name) ? 'utf-8' : name
}
// A text part's characters: its Content-Type's charset (comments removed), else (for HTML) its
// meta's, else UTF-8, and Windows-1252 when the bytes are no valid UTF-8, as legacy senders still
// write them.
function decodeText(part: Part, bytes: Buffer) {
  const charset =
    parameter(headerOf(part, 'content-type'), 'charset') ??
    (mime(part) === 'text/html' ? metaCharset(bytes) : undefined)
  if (charset)
    try {
      return new TextDecoder(charset).decode(bytes)
    } catch {
      /* A charset the decoder doesn't know reads as undeclared. */
    }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('windows-1252').decode(bytes)
  }
}
const partBytes = (part: Part) => (part.body?.data ? Buffer.from(part.body.data, 'base64url') : null)
const headerText = (value: string | undefined) => {
  const text = value ?? ''
  return mayEncode(text) ? (decodeWords(text) ?? text) : text
}
// What a part shows: HTML and plain text, kept apart; a multipart/alternative gives its best.
type Shown = { html: string[]; text: string[] }
const nothing = (): Shown => ({ html: [], text: [] })
const merge = (shown: Shown[]): Shown => ({
  html: shown.flatMap((value) => value.html),
  text: shown.flatMap((value) => value.text)
})

// One Gmail message in Volplane's shape. `oversized` names the body parts (messageId/partId) that
// were too large to download; the message then says so instead of failing.
function decodeMessage(m: z.infer<typeof ProviderMessage>, oversized: ReadonlySet<string> = new Set()): Message {
  const headers = m.payload.headers ?? []
  const header = (name: string) => headers.find((h) => h.name.toLowerCase() === name)?.value ?? ''
  const attachments: Attachment[] = []
  // Parts are scoped: 0 is the message itself, n is its nth forwarded message. A Content-ID
  // names one image within its scope; a repeated one keeps the first and leaves the rest as files.
  const scopes = new Map<number, { ids: string[]; cids: Set<string> }>([[0, { ids: [], cids: new Set() }]])
  const forwarded: ForwardedMessage[] = []
  // Calendar text read in each scope; an attached calendar names its event after an alternative.
  const calendars: { scope: number; named: boolean; text: string }[] = []
  // Calendar alternatives, listed as files only when their scope gave no invite card.
  const hiddenCalendars: { part: Part; id: string; scope: number; read: boolean }[] = []
  let encrypted = false,
    tooLarge = false
  let deliveryReport: Message['deliveryReport']
  const isReport =
    m.payload.mimeType?.toLowerCase() === 'multipart/report' &&
    /(?:^|;)\s*report-type\s*=\s*(?:"delivery-status"|delivery-status)(?=\s*(?:;|$))/i.test(
      header('content-type')
    )
  if (isReport) {
    // Only the outer report's own machine part is eligible. Attached or
    // forwarded reports do not describe the outer message's delivery.
    const parts = (m.payload.parts ?? []).filter(
      (part) =>
        part.mimeType?.toLowerCase() === 'message/delivery-status' &&
        !part.filename &&
        mimeDisposition(part) !== 'attachment'
    )
    const machine = parts[0]
    const children = machine?.parts ?? []
    const direct = machine?.body?.data
    // Gmail may expose the machine text as one plain child, with an
    // empty message/delivery-status container. Ambiguous shapes stay partial.
    const child =
      children.length === 1 &&
      children[0]?.mimeType?.toLowerCase() === 'text/plain' &&
      !children[0].filename &&
      !children[0].parts?.length &&
      mimeDisposition(children[0]) !== 'attachment'
        ? children[0]
        : undefined
    let machineText = direct ? Buffer.from(direct, 'base64url').toString('utf8') : undefined
    if (child?.body?.data) {
      machineText = Buffer.from(child.body.data, 'base64url').toString('utf8')
      // Actual Gmail FULL can move the DSN's first (per-message) group
      // into this plain child's headers, leaving recipient groups in data.
      // Rejoin only that same child's validated headers; never outer mail.
      if (child.headers?.some((field) => field.name.toLowerCase() === 'reporting-mta')) {
        const validHeaders = child.headers.every(
          (field) => /^[!-9;-~]+$/.test(field.name) && !/[\r\n]/.test(field.value)
        )
        machineText = validHeaders
          ? child.headers.map((field) => `${field.name}: ${field.value}`).join('\r\n') +
            '\r\n\r\n' +
            machineText
          : undefined
      }
    }
    deliveryReport =
      parts.length === 1 && !(direct && children.length) && machineText
        ? parseDeliveryStatus(machineText)
        : { recipients: [], incomplete: true }
  }
  const file = (p: Part, id: string, scope: number, name = 'attachment') => {
    const owner = scopes.get(scope)!
    let contentId = contentIdOf(p)
    if (contentId) {
      if (owner.cids.has(contentId)) contentId = null
      else owner.cids.add(contentId)
    }
    const contentLocation = contentLocationOf(p)
    const charset = charsetOf(p)
    attachments.push({
      id,
      filename: (p.filename || name).slice(0, 1024),
      mimeType: p.mimeType && p.mimeType.length <= 200 && /^[\w.+-]+\/[\w.+-]+$/.test(p.mimeType) ? p.mimeType : 'application/octet-stream',
      size: p.body?.size ?? 0,
      contentId,
      ...(contentLocation ? { contentLocation } : {}),
      ...(charset ? { charset } : {}),
      contentDisposition: mimeDisposition(p),
      available: !!(p.body?.attachmentId || p.body?.data)
    })
    owner.ids.push(id)
  }
  // `render` is false inside parts whose text isn't this message's (a delivery report's machine
  // part, a report's returned message); their files are still listed.
  const walk = (p: Part, path: string, scope: number, render: boolean, report: boolean): Shown => {
    const id = p.partId || path
    const type = mime(p)
    const children = p.parts ?? []
    const named = !!(p.filename || contentIdOf(p) || p.body?.attachmentId)
    const descend = (child: Part, index: number, inside = render, to = scope) =>
      walk(child, `${path}.${index}`, to, inside, report || type === 'multipart/report')
    if (type.startsWith('multipart/')) {
      if (type === 'multipart/encrypted' && scope === 0) encrypted = true
      // A named/CID multipart node can have an empty body and real child resources; it is not
      // itself a file unless it has none.
      if (!children.length) {
        if (named) file(p, id, scope)
        return nothing()
      }
      const shown = children.map((child, index) => descend(child, index))
      if (type !== 'multipart/alternative') return merge(shown)
      // RFC 2046: the last alternative is the preferred one; HTML is shown over plain text.
      const last = (has: (value: Shown) => boolean) => shown.findLast(has)
      return {
        html: last((value) => value.html.length > 0)?.html ?? [],
        text: last((value) => value.text.length > 0)?.text ?? []
      }
    }
    if (type === 'message/rfc822') {
      // A forwarded message shows under this one, up to 50 of them; a report's returned message,
      // and one whose bytes couldn't be read into parts, doesn't. One that doesn't show stays a
      // file whenever it has bytes, named or not.
      const shows = render && !report && children.length > 0 && forwarded.length < 50
      if (named || (!shows && !!p.body?.data)) file(p, id, scope, 'Forwarded message.eml')
      // One left unexpanded because it is over the size limit stays a file, and the message says
      // it can't show everything.
      if (!children.length && render && !report && oversized.has(`${m.id}/${id}`)) tooLarge = true
      if (!shows) {
        children.forEach((child, index) => descend(child, index, false))
        return nothing()
      }
      const inner = children.length === 1 ? children[0]! : p
      const from = (name: string) => headerText(headerOf(inner, name) ?? headerOf(p, name))
      const index = forwarded.length + 1
      scopes.set(index, { ids: [], cids: new Set() })
      const entry: ForwardedMessage = {
        from: from('from'),
        to: from('to'),
        ...(from('cc') ? { cc: from('cc') } : {}),
        date: from('date'),
        subject: from('subject'),
        text: '',
        html: '',
        attachments: []
      }
      forwarded.push(entry)
      const shown = merge(children.map((child, at) => descend(child, at, true, index)))
      entry.html = shown.html.join('\n')
      entry.text = shown.text.join('\n')
      return nothing()
    }
    // A part that isn't multipart may still hold parts (Gmail's delivery-status child); their
    // text is not the message's.
    children.forEach((child, index) => descend(child, index, false))
    if (calendarPart(p)) {
      const bytes = partBytes(p)
      const hidden = type === 'text/calendar' && !p.filename && dispositionToken(p) !== 'attachment'
      // The message's own calendars give its invite card, a forwarded message's its own.
      const read = !!bytes && render
      if (read) calendars.push({ scope, named: !hidden, text: decodeText(p, bytes) })
      // The invite card shows a calendar alternative. A calendar the sender attached stays a file
      // to download, named or not ("invite.ics"), as any other attached file does.
      if (!hidden) {
        if (named || p.body?.data || dispositionToken(p) === 'attachment') file(p, id, scope, 'invite.ics')
      } else if (p.body?.data || p.body?.attachmentId) hiddenCalendars.push({ part: p, id, scope, read })
      return nothing()
    }
    // A signature and PGP/MIME's version part are no files the reader asked for.
    if (SIGNATURES.includes(type) || type === 'application/pgp-encrypted') return nothing()
    if (smimeEncrypted(p) && scope === 0) encrypted = true
    if (bodyText(p)) {
      if (!render) return nothing()
      if (oversized.has(`${m.id}/${id}`)) {
        tooLarge = true
        return nothing()
      }
      const value = decodeText(p, partBytes(p) ?? Buffer.alloc(0))
      return type === 'text/html' ? { html: [value], text: [] } : { html: [], text: [value] }
    }
    // A text part that is a file is listed whenever it has content, another part when it has a
    // name. A part without one is still a file when it says it is an attachment, or holds content
    // that isn't text or a report's (an attached message's PDF, an image its body locates by
    // Content-Location), named for its type ("attachment.pdf").
    if (BODY_TYPES.includes(type) ? named || !!p.body?.data : named) file(p, id, scope)
    else if (dispositionToken(p) === 'attachment' || (!!p.body?.data && !/^(text|message)\//.test(type)))
      file(p, id, scope, typedName(type))
    return nothing()
  }
  const shown = walk(m.payload, '0', 0, true, false)
  // Each scope's card: the calendar alternative names the event best; an attached .ics follows.
  // Calendar text that can't be read gives no invite card.
  const invites = new Map<number, Invite>()
  for (const calendar of calendars.sort((a, b) => Number(a.named) - Number(b.named))) {
    if (invites.has(calendar.scope)) continue
    const read = parseInvite(calendar.text)
    if (read) invites.set(calendar.scope, read)
  }
  // A calendar alternative no card stands for stays a file to download: one that couldn't be
  // read, or one in a part whose text isn't shown (a report's returned message).
  for (const calendar of hiddenCalendars)
    if (!(calendar.read && invites.has(calendar.scope))) file(calendar.part, calendar.id, calendar.scope, 'invite.ics')
  for (const [index, entry] of forwarded.entries()) {
    entry.attachments = scopes.get(index + 1)!.ids.slice(0, 1000)
    const invite = invites.get(index + 1)
    if (invite) entry.invite = invite
  }
  const invite = invites.get(0)
  if (new Set(attachments.map((a) => a.id)).size !== attachments.length)
    throw new AppError('invalid', 'Google returned ambiguous attachment identifiers.')
  return {
    ...unsubscribe(header),
    id: m.id,
    threadId: m.threadId,
    from: header('from'),
    to: header('to'),
    cc: header('cc'),
    replyTo: header('reply-to'),
    rfcMessageId: header('message-id'),
    references: header('references'),
    inReplyTo: header('in-reply-to'),
    ...(deliveryReport ? { deliveryReport } : {}),
    subject: header('subject'),
    date: Number(m.internalDate),
    labels: m.labelIds,
    text: shown.text.join('\n'),
    preview: m.snippet === undefined ? undefined : plainSnippet(m.snippet),
    html: shown.html.join('\n'),
    attachments,
    ...(invite ? { invite } : {}),
    ...(forwarded.length ? { forwarded } : {}),
    ...(encrypted ? { notice: 'encrypted' as const } : tooLarge ? { notice: 'tooLarge' as const } : {})
  }
}
// A conversation that can't be decoded is unreadable, never an account-wide failure: anything a
// decoder throws other than its own refusals (a RangeError in a date, say) becomes one.
function decoded<T>(read: () => T): T {
  try {
    return read()
  } catch (error) {
    if (error instanceof AppError || error instanceof z.ZodError) throw error
    throw new AppError('invalid', 'Google returned a message Volplane cannot read.')
  }
}
// A message's List-Unsubscribe (RFC 2369) and List-Unsubscribe-Post (RFC 8058) headers as Gmail
// gives them, kept for unsubscribing later; one longer than any Volplane would act on is left out.
function unsubscribe(header: (name: string) => string): Pick<Message, 'unsubscribe' | 'bulk' | 'dmarc'> {
  const list = header('list-unsubscribe').trim(),
    post = header('list-unsubscribe-post').trim()
  return {
    ...(list && list.length <= 2000 ? { unsubscribe: { list, ...(post && post.length <= 200 ? { post } : {}) } } : {}),
    ...(bulkMail(header) ? { bulk: true as const } : {}),
    ...dmarc(header)
  }
}
// Headers only bulk or automated sending writes: Exchange's suppression of auto-replies, Gmail's
// feedback loop ID for bulk senders, and those of the sending services (Amazon SES, SendGrid,
// Mailgun, Mailchimp and Mandrill, the Certified Senders Alliance).
const BULK_HEADERS = ['x-auto-response-suppress', 'feedback-id', 'x-ses-outgoing', 'x-sg-eid', 'x-mailgun-sid', 'x-mc-user', 'x-mandrill-user', 'x-csa-complaints']
// Mail sent to a list or by a machine (RFC 2919's List-Id, Precedence, RFC 3834's Auto-Submitted,
// and BULK_HEADERS).
export function bulkMail(header: (name: string) => string) {
  const precedence = header('precedence').trim().toLowerCase(),
    submitted = header('auto-submitted').trim().toLowerCase()
  return (
    !!header('list-id').trim() ||
    ['bulk', 'list', 'junk'].includes(precedence) ||
    (!!submitted && !submitted.startsWith('no')) ||
    BULK_HEADERS.some((name) => !!header(name).trim())
  )
}
// What Gmail's own Authentication-Results (its authserv-id mx.google.com; the first such header,
// which Gmail adds on top of anything the sender wrote) says of DMARC for the From domain.
export function dmarc(header: (name: string) => string, all?: string[]): Pick<Message, 'dmarc'> {
  const values = all ?? [header('authentication-results')]
  const own = values.find((value) => /^\s*mx\.google\.com\s*;/i.test(value))
  if (!own) return {}
  const result = /(?:^|[;\s])dmarc=([a-z]+)/i.exec(own)?.[1]?.toLowerCase()
  if (!result || result === 'none') return {}
  return { dmarc: result === 'pass' ? 'pass' : 'fail' }
}
// A conversation read with format=metadata: each message's headers, labels and snippet, no body
// (`partial`; a multipart/mixed message probably carries files, which the list shows until the
// body says).
const MetadataMessage = z.object({
  snippet: z.string().optional(),
  id: Id,
  threadId: Id,
  labelIds: z.array(z.string()).default([]),
  internalDate: z.string().regex(/^\d+$/),
  sizeEstimate: z.number().int().nonnegative().optional(),
  payload: z
    .object({
      mimeType: z.string().optional(),
      headers: z.array(z.object({ name: z.string(), value: z.string() })).optional()
    })
    .optional()
})
export function decodeMetadataThread(value: unknown): Thread {
  const thread = z.object({ id: Id, messages: z.array(MetadataMessage).min(1) }).parse(value)
  return Thread.parse({
    id: thread.id,
    messages: thread.messages
      .map((m): Message => {
        if (m.threadId !== thread.id)
          throw new AppError('invalid', 'Google returned inconsistent conversation membership.')
        const headers = m.payload?.headers ?? []
        const header = (name: string) => headers.find((h) => h.name.toLowerCase() === name)?.value ?? ''
        const type = (m.payload?.mimeType || header('content-type').split(';')[0] || '').trim().toLowerCase()
        return {
          ...unsubscribe(header),
          id: m.id,
          threadId: m.threadId,
          from: header('from'),
          to: header('to'),
          cc: header('cc'),
          replyTo: header('reply-to'),
          rfcMessageId: header('message-id'),
          references: header('references'),
          inReplyTo: header('in-reply-to'),
          subject: header('subject'),
          date: Number(m.internalDate),
          labels: m.labelIds,
          text: '',
          ...(m.snippet === undefined ? {} : { preview: plainSnippet(m.snippet) }),
          html: '',
          attachments: [],
          partial: { attachments: type === 'multipart/mixed' }
        }
      })
      .sort((a, b) => a.date - b.date)
  })
}
export function decodeThread(value: unknown, oversized: ReadonlySet<string> = new Set()): Thread {
  const thread = providerThread(value, ProviderThread)
  return decoded(() => Thread.parse({
    id: thread.id,
    messages: thread.messages
      .map((m): Message => {
        if (m.threadId !== thread.id)
          throw new AppError('invalid', 'Google returned inconsistent conversation membership.')
        return decodeMessage(m, oversized)
      })
      .sort((a, b) => a.date - b.date)
  }))
}
export type GmailDiagnostic = {
  utc: string
  event: 'start' | 'end' | 'cooldown'
  method: string
  adapter: number
  attempt: number
  inFlight: number
  status?: number
  delayMs?: number
  priority?: Priority
  cost?: number
}
let diagnostic: ((event: GmailDiagnostic) => void) | undefined
let adapterSequence = 0
// Main-only optional private test observations; never a renderer capability.
export function observeGmailRequests(observer: (event: GmailDiagnostic) => void) {
  diagnostic = observer
}
const MAX_ATTEMPTS = 7
const MAX_QUEUE_WAIT = 120000
// The headers a list row, a reply and the read-back need, asked for with format=metadata.
const METADATA_HEADERS = [
  'From',
  'To',
  'Cc',
  'Reply-To',
  'Subject',
  'Date',
  'List-Unsubscribe',
  'List-Unsubscribe-Post',
  'List-Id',
  'Precedence',
  'Auto-Submitted',
  'X-Auto-Response-Suppress',
  'Feedback-ID',
  'X-SES-Outgoing',
  'X-SG-EID',
  'X-Mailgun-Sid',
  'X-MC-User',
  'X-Mandrill-User',
  'X-CSA-Complaints',
  'Authentication-Results',
  'Message-ID',
  'In-Reply-To',
  'References',
  'Content-Type'
]
const metadataQuery = () => {
  const query = new URLSearchParams({ format: 'metadata' })
  for (const name of METADATA_HEADERS) query.append('metadataHeaders', name)
  return query
}
function retryAfterDelay(value: string | null, receivedAt: number) {
  if (!value) return 0
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed)
    return Number.isFinite(seconds) ? seconds * 1000 : Infinity
  }
  const date = Date.parse(trimmed)
  return Number.isFinite(date) ? Math.max(0, date - receivedAt) : 0
}
function abortable<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new AppError('cancelled', 'Operation cancelled.'))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
// How long a request may go without moving: Gmail starting to answer, the next chunk of an
// upload being taken or the next chunk of an answer arriving. A large send or download takes as
// long as it keeps moving; one that stalls this long ends.
const STALL = 20000
// After an upload, Gmail's own processing before it answers grows with the size sent.
const STALL_PER_MB = 1000
// The last chunk is taken while up to a few MB still sit in the connection's buffers, which a slow
// uplink drains at no less than this rate.
const BUFFERED = 4 * 1048576
const SLOWEST = 32 * 1024
// A request body this size or larger is uploaded in chunks, so its progress keeps it alive and
// an end before the last chunk is known to have left Gmail without the request.
const STREAM_UPLOAD = 64 * 1024
const UPLOAD_CHUNK = 64 * 1024
// One request's own deadline beside the caller's cancellation, moved on by every sign of progress.
class Watchdog {
  private expire = new AbortController()
  private timer: ReturnType<typeof setTimeout> | undefined
  readonly signal: AbortSignal
  constructor(cancel: AbortSignal) {
    this.signal = AbortSignal.any([cancel, this.expire.signal])
  }
  arm(ms: number) {
    clearTimeout(this.timer)
    this.timer = setTimeout(
      () => this.expire.abort(new DOMException('Gmail stopped answering.', 'TimeoutError')),
      ms
    )
  }
  clear() {
    clearTimeout(this.timer)
  }
}
// A request body sent in chunks: `done` once the last chunk was taken for the connection. Until
// then Gmail cannot have the whole request.
type Upload = { bytes: Uint8Array; done: boolean; answered?: boolean }
// A read's answer, its body already received.
type Answer = { status: number; ok: boolean; headers: Headers; text: string }
function stopped<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
const RATE_REASONS = ['rateLimitExceeded', 'userRateLimitExceeded']
const rateReason = (body: unknown) => {
  const reason = z
    .object({ error: z.object({ errors: z.array(z.object({ reason: z.string() })).optional() }) })
    .safeParse(body)
  return reason.success ? reason.data.error.errors?.find((e) => RATE_REASONS.includes(e.reason))?.reason : undefined
}
// One part of a batch response: the inner response's status, headers and body.
type BatchPart = { status: number; headers: Map<string, string>; body: string }
// Reads a multipart/mixed batch response into its parts by Content-ID (`response-<id>`).
export function batchParts(contentType: string, text: string): Map<string, BatchPart> {
  const boundary = parameter(contentType, 'boundary')
  if (!boundary) throw new AppError('invalid', 'Gmail returned an unreadable batch response.')
  const parts = new Map<string, BatchPart>()
  for (const chunk of text.split(`--${boundary}`).slice(1)) {
    if (chunk.startsWith('--')) break
    const body = chunk.replace(/^\r?\n/, '')
    const split = /\r?\n\r?\n/.exec(body)
    if (!split) continue
    const outer = body.slice(0, split.index)
    const id = /^content-id:\s*<?([^>\r\n]*)>?/im.exec(outer)?.[1]?.trim()
    const inner = body.slice(split.index + split[0].length)
    const head = /\r?\n\r?\n/.exec(inner)
    const lines = (head ? inner.slice(0, head.index) : inner).split(/\r?\n/)
    const status = Number(/^HTTP\/[\d.]+\s+(\d{3})/.exec(lines[0] ?? '')?.[1])
    if (!id || !Number.isInteger(status)) continue
    const headers = new Map<string, string>()
    for (const line of lines.slice(1)) {
      const colon = line.indexOf(':')
      if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim())
    }
    parts.set(id.replace(/^response-/, ''), {
      status,
      headers,
      body: head ? inner.slice(head.index + head[0].length).replace(/\r?\n$/, '') : ''
    })
  }
  return parts
}
// What a batch read of one conversation came to: the conversation, or why not (a 404 is
// GmailNotFound, a refusal GmailReadRejected, an unreadable answer a parse error, and a server
// error or rate limit that outlasted every retry GmailUnavailable).
export type BatchRead = { id: string; thread: Thread } | { id: string; error: unknown }
export class Gmail {
  // One quota lane per account owns token acquisition and actual fetch starts for every sync,
  // search, reader, download and background adapter (src/main/mail/quota.ts). Server cooldown
  // pauses queued starts; already in-flight requests retain their bounded abort/timeout.
  private static lanes = new Map<string, QuotaLane>()
  private lane: QuotaLane
  private adapter = ++adapterSequence
  constructor(
    private token: () => Promise<string>,
    private signal: AbortSignal,
    accountId = 'single-account',
    // Fixed, or read at each request (the background download turns urgent when the user scrolls
    // past what it has).
    private priorityOf: Priority | (() => Priority) = 'user'
  ) {
    let lane = Gmail.lanes.get(accountId)
    if (!lane) Gmail.lanes.set(accountId, (lane = new QuotaLane()))
    this.lane = lane
  }
  private record(
    event: GmailDiagnostic['event'],
    method: string,
    attempt: number,
    extra: Partial<GmailDiagnostic> = {}
  ) {
    try {
      diagnostic?.({
        utc: new Date().toISOString(),
        event,
        method,
        adapter: this.adapter,
        attempt,
        inFlight: this.lane.inFlight,
        priority: this.priority,
        ...extra
      })
    } catch {
      /* Observations cannot change the provider result. */
    }
  }
  private get priority(): Priority {
    return typeof this.priorityOf === 'function' ? this.priorityOf() : this.priorityOf
  }
  // The quota method a read is billed as. A message, draft or conversation read whole (`full`,
  // Gmail's default, or `raw`) costs three times its `metadata` or `minimal` read.
  private method(path: string, query: URLSearchParams): GmailMethod {
    const format = query.get('format'),
      whole = !format || format === 'full' || format === 'raw'
    if (path === 'profile') return 'profile'
    if (path === 'history') return 'history.list'
    if (path === 'labels') return 'labels.list'
    if (path === 'settings/sendAs') return 'settings.sendAs.list'
    if (path.includes('/attachments/')) return 'attachments.get'
    if (path.startsWith('threads/')) return whole ? 'threads.get.full' : 'threads.get'
    if (path.startsWith('messages/')) return whole ? 'messages.get.full' : 'messages.get'
    if (path.startsWith('drafts/')) return whole ? 'drafts.get.full' : 'drafts.get'
    if (path === 'drafts') return 'drafts.list'
    if (path === 'threads') return 'threads.list'
    return 'messages.list'
  }
  async get(path: string, query: Record<string, string> | URLSearchParams = {}): Promise<unknown> {
    const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`)
    const params = query instanceof URLSearchParams ? query : new URLSearchParams(query)
    params.forEach((value, key) => url.searchParams.append(key, value))
    const method = this.method(path, params)
    const response = await this.read(url, method, COST[method])
    if (response.status === 404)
      throw new GmailNotFound(
        path === 'history'
          ? 'history'
          : path.startsWith('threads/')
            ? 'thread'
            : path.includes('/attachments/')
              ? 'attachment'
              : 'message'
      )
    if (!response.ok)
      throw response.status < 500 && response.status !== 408
        ? new GmailReadRejected(response.status)
        : new GmailUnavailable('provider', `Gmail returned HTTP ${response.status}.`)
    const result: unknown = JSON.parse(response.text)
    if (this.signal.aborted) throw new AppError('cancelled', 'Operation cancelled.')
    return result
  }
  // A read with the retry loop: no response, a server error or a rate limit is tried again after
  // a cooldown, up to MAX_ATTEMPTS. Returns the first other response; 401 and an account-wide 403
  // fail here. The body is received inside the loop, so an answer that stalls or breaks off part
  // way is tried again like no answer.
  private async read(url: URL, method: string, cost: number, init: RequestInit = {}): Promise<Answer> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      let response: Answer
      try {
        response = await this.receive(await this.start(url, method, attempt, init, undefined, cost))
      } catch (e) {
        if (e instanceof AppError) throw e
        if (this.signal.aborted) throw new AppError('cancelled', 'Operation cancelled.')
        this.cooldown(method, attempt)
        if (attempt === MAX_ATTEMPTS - 1)
          throw new GmailUnavailable('offline', 'Cannot reach Gmail. Check your internet connection.')
        continue
      }
      const receivedAt = Date.now()
      if (this.signal.aborted) throw new AppError('cancelled', 'Operation cancelled.')
      if (response.status === 401)
        throw new AppError('expired', 'Google access expired. Reconnect to continue syncing.')
      if ([429, 500, 502, 503, 504].includes(response.status) || response.status === 403) {
        let body: unknown = null
        try {
          body = JSON.parse(response.text)
        } catch {
          body = null
        }
        const reason = rateReason(body)
        if (response.status !== 403 || reason) {
          const delay = this.cooldown(
            method,
            attempt,
            retryAfterDelay(response.headers.get('retry-after'), receivedAt)
          )
          if (attempt < MAX_ATTEMPTS - 1 && delay <= MAX_QUEUE_WAIT) continue
          const message = `Gmail is temporarily limiting requests${reason ? ` (${reason})` : ` (HTTP ${response.status})`}. Try refreshing later.`
          // Rate limits and a server-requested pause concern the whole account; a server error
          // that outlasted every retry may concern only this resource.
          throw response.status >= 500 && !reason && delay <= MAX_QUEUE_WAIT
            ? new GmailUnavailable('provider', message)
            : new AppError('provider', message)
        }
        throw new AppError(
          'provider',
          `Gmail returned HTTP ${response.status}. Check your access or try refreshing later.`
        )
      }
      return response
    }
    throw new AppError('provider', 'Gmail is temporarily unavailable.')
  }
  // Receives an answer's body, as long as it keeps arriving.
  private async receive({ response, watch }: { response: Response; watch: Watchdog }): Promise<Answer> {
    const chunks: Uint8Array[] = []
    const reader = response.body?.getReader()
    try {
      while (reader) {
        watch.arm(STALL)
        const { done, value } = await stopped(reader.read(), watch.signal)
        if (done) break
        chunks.push(value)
      }
    } catch (error) {
      reader?.cancel().catch(() => {})
      throw error
    } finally {
      watch.clear()
    }
    return {
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      text: Buffer.concat(chunks).toString('utf8')
    }
  }
  private cooldown(method: string, attempt: number, serverDelay = 0) {
    const delay = Math.max(
      serverDelay,
      Math.min(32000, 1000 * 2 ** attempt + Math.floor(Math.random() * 1000))
    )
    this.lane.pause(Date.now() + delay)
    this.record('cooldown', method, attempt, { delayMs: delay })
    return delay
  }
  // Waits for the request's quota units and a slot (quota.ts), then for any cooldown, and only
  // then obtains credentials: a response may extend the cooldown during token acquisition, so
  // that token is discarded and the wait repeats. Work the user asked for waits at most
  // MAX_QUEUE_WAIT; background work waits as long as it takes, until cancelled.
  private async start(
    url: URL,
    method: string,
    attempt: number,
    init: RequestInit = {},
    beforeStart?: () => void,
    cost = 1,
    upload?: Upload
  ): Promise<{ response: Response; watch: Watchdog }> {
    const priority = this.priority
    const deadline = background(priority) ? Infinity : Date.now() + MAX_QUEUE_WAIT
    const release = await this.lane.acquire(cost, priority, this.signal, deadline)
    let token: string
    try {
      for (;;) {
        if (this.signal.aborted) throw new AppError('cancelled', 'Operation cancelled.')
        const until = this.lane.cooldown
        if (Date.now() >= deadline || until > deadline)
          throw new AppError('provider', 'Gmail requests are paused. Try refreshing later.')
        if (until > Date.now()) {
          await this.delay(Math.ceil(until - Date.now()))
          continue
        }
        let timeout: ReturnType<typeof setTimeout> | undefined
        try {
          token = await abortable(
            Number.isFinite(deadline)
              ? Promise.race([
                  this.token(),
                  new Promise<never>((_resolve, reject) => {
                    timeout = setTimeout(
                      () => reject(new AppError('provider', 'Gmail requests are paused. Try refreshing later.')),
                      Math.max(0, deadline - Date.now())
                    )
                  })
                ])
              : this.token(),
            this.signal
          )
        } finally {
          clearTimeout(timeout)
        }
        if (this.signal.aborted) throw new AppError('cancelled', 'Operation cancelled.')
        if (Date.now() >= deadline)
          throw new AppError('provider', 'Gmail requests are paused. Try refreshing later.')
        if (this.lane.cooldown <= Date.now()) break
      }
      beforeStart?.()
    } catch (error) {
      release()
      throw error
    }
    this.record('start', method, attempt, { cost })
    const watch = new Watchdog(this.signal)
    watch.arm(STALL)
    let request: Promise<Response>
    try {
      request = fetch(url, {
        ...init,
        ...(upload ? { body: this.chunks(upload, watch), duplex: 'half' } : {}),
        headers: {
          ...init.headers,
          ...(upload ? { 'Content-Length': String(upload.bytes.length) } : {}),
          Authorization: `Bearer ${token}`
        },
        signal: watch.signal
      } as RequestInit)
    } catch (error) {
      request = Promise.reject(error)
    }
    return request.then(
      (value) => {
        if (upload) upload.answered = true
        watch.clear()
        release()
        this.record('end', method, attempt, { status: value.status })
        return { response: value, watch }
      },
      (error: unknown) => {
        watch.clear()
        release()
        this.record('end', method, attempt)
        throw error
      }
    )
  }
  // An upload's body, a chunk at a time as the connection takes it. Each chunk taken gives the
  // request another STALL; once the last is taken, Gmail gets STALL, a second per MB and the time
  // the connection's buffers may still take to drain. An answer that came first ends the timing.
  private chunks(upload: Upload, watch: Watchdog) {
    let sent = 0
    const size = upload.bytes.length
    return new ReadableStream<Uint8Array>({
      pull: (controller) => {
        if (sent >= size) {
          upload.done = true
          if (!upload.answered)
            watch.arm(
              STALL + Math.ceil(size / 1048576) * STALL_PER_MB + Math.ceil((Math.min(size, BUFFERED) / SLOWEST) * 1000)
            )
          controller.close()
          return
        }
        const chunk = upload.bytes.subarray(sent, sent + UPLOAD_CHUNK)
        sent += chunk.length
        if (!upload.answered) watch.arm(STALL)
        controller.enqueue(chunk)
      }
    })
  }
  private async delay(ms: number) {
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer)
        reject(new AppError('cancelled', 'Operation cancelled.'))
      }
      const timer = setTimeout(() => {
        this.signal.removeEventListener('abort', abort)
        resolve()
      }, ms)
      this.signal.addEventListener('abort', abort, { once: true })
      if (this.signal.aborted) abort()
    })
  }
  // Mutations use the shared pacing lane but NEVER the GET retry loop. A lost
  // response is uncertain; only a later GET can reconcile it, never resubmit it.
  private async post(
    path: string,
    body: unknown,
    beforeStart?: () => void,
    verb = 'POST'
  ): Promise<unknown> {
    let response: Response
    const method: GmailMethod =
      path === 'messages/send'
        ? 'messages.send'
        : path.startsWith('drafts')
          ? verb === 'PUT'
            ? 'drafts.update'
            : verb === 'DELETE'
              ? 'drafts.delete'
              : 'drafts.create'
          : path === 'messages/batchModify'
            ? 'messages.batchModify'
            : path.startsWith('messages/')
              ? 'messages.modify'
              : 'labels.create'
    const json = verb === 'DELETE' ? undefined : JSON.stringify(body)
    const bytes = json === undefined ? undefined : Buffer.from(json)
    const upload = bytes && bytes.length >= STREAM_UPLOAD ? { bytes, done: false } : undefined
    let watch: Watchdog
    try {
      ;({ response, watch } = await this.start(
        new URL(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`),
        method,
        0,
        {
          method: verb,
          headers: { 'Content-Type': 'application/json' },
          ...(json === undefined || upload ? {} : { body: json })
        },
        beforeStart,
        COST[method],
        upload
      ))
    } catch (error) {
      if (error instanceof AppError) throw error
      // Ended before Gmail had the whole request: nothing can have changed.
      if (upload && !upload.done) throw new GmailNotSubmitted()
      throw new AppError(
        'uncertain',
        'Gmail may have received this action. Check again before retrying.'
      )
    }
    if (response.status === 401) throw new AppError('expired', 'Reconnect Google to change mail.')
    if (response.status === 429 || response.status >= 500) {
      this.cooldown('mutation', 0, retryAfterDelay(response.headers.get('retry-after'), Date.now()))
      throw new AppError('uncertain', 'Gmail did not confirm this action. Check again before retrying.')
    }
    if (!response.ok) throw new GmailMutationRejected(response.status)
    // batchModify answers 204 with no body.
    if (verb === 'DELETE' || response.status === 204) return null
    try {
      return JSON.parse((await this.receive({ response, watch })).text) as unknown
    } catch {
      throw new AppError(
        'uncertain',
        'Gmail’s answer was incomplete. Check again before retrying.'
      )
    }
  }
  async messageLabels(id: string) {
    const value = z
      .object({
        id: Id,
        threadId: Id,
        labelIds: z.array(Id).default([]),
        historyId: z.string().min(1)
      })
      .parse(await this.get(`messages/${encodeURIComponent(Id.parse(id))}`, { format: 'minimal' }))
    if (value.id !== id) throw new AppError('invalid', 'Gmail returned an unexpected message.')
    return value
  }
  async modifyMessage(id: string, delta: LabelDelta, beforeStart?: () => void) {
    const value = z
      .object({
        id: Id,
        threadId: Id,
        labelIds: z.array(Id),
        // Gmail can return only id/threadId/labelIds for a successful modify.
        historyId: z.string().min(1).optional()
      })
      .parse(
        await this.post(
          `messages/${encodeURIComponent(Id.parse(id))}/modify`,
          {
            addLabelIds: delta.add,
            removeLabelIds: delta.remove
          },
          beforeStart
        )
      )
    if (value.id !== id)
      throw new AppError('uncertain', 'Gmail returned an unexpected action result.')
    return value
  }
  // One label change for up to 1,000 messages in one call (`messages.batchModify`, 50 quota
  // units), as Clean start archives and restores them. Gmail answers 204 with no body: success
  // proves the call was applied, and history shows which messages it changed.
  async batchModify(ids: string[], delta: LabelDelta, beforeStart?: () => void) {
    if (!ids.length || ids.length > 1000) throw new AppError('invalid', 'A batch holds 1 to 1,000 messages.')
    await this.post(
      'messages/batchModify',
      { ids: ids.map((id) => Id.parse(id)), addLabelIds: delta.add, removeLabelIds: delta.remove },
      beforeStart
    )
  }
  // One page of message IDs (with their conversations) matching a Gmail search, 500 a page.
  async messages(q: string, pageToken?: string) {
    return MessageList.parse(
      await this.get('messages', { q, maxResults: '500', ...(pageToken ? { pageToken } : {}) })
    )
  }
  async mutationCheckpoint(messageId: string, cursor: string, delta: LabelDelta): Promise<string> {
    const expected = new Map<string, 'add' | 'remove'>([
      ...delta.add.map((label) => [label, 'add'] as const),
      ...delta.remove.map((label) => [label, 'remove'] as const)
    ])
    const seen = new Set<string>()
    let checkpoint: string | null = null
    let token: string | undefined
    let pages = 0
    do {
      if (++pages > 20)
        throw new AppError('busy', 'Too much changed in Gmail to undo this safely. Check again instead.')
      const page = await this.history(cursor, token)
      for (const event of page.history)
        for (const [direction, changes] of [
          ['add', event.labelsAdded],
          ['remove', event.labelsRemoved]
        ] as const)
          for (const change of changes) {
            if (change.message.id !== messageId) continue
            if (!change.labelIds || !event.id)
              throw new AppError('invalid', 'Incomplete Gmail label history. Undo unavailable.')
            for (const label of change.labelIds) {
              if (!expected.has(label)) continue
              if (expected.get(label) !== direction || seen.has(label))
                throw new AppError('busy', 'Concurrent label history preserved. Undo unavailable.')
              seen.add(label)
              checkpoint = event.id
            }
          }
      token = page.nextPageToken
    } while (token)
    if (!checkpoint || seen.size !== expected.size)
      throw new AppError(
        'invalid',
        'Gmail did not provide complete action history. Undo unavailable.'
      )
    // Use the explicit label-event boundary, never a later mailbox/read cursor.
    // History does not identify the actor; this is conservative transition evidence,
    // not an atomic exclusion of a same-label edit between preflight and submission.
    return checkpoint
  }
  async labels() {
    return z.object({ labels: z.array(Label.strip()).default([]) }).parse(await this.get('labels'))
      .labels
  }
  async createLabel(name: string) {
    const created = z.object({ id: Id, name: z.string().min(1) }).parse(
      await this.post('labels', {
        name,
        labelListVisibility: 'labelShow',
        messageListVisibility: 'show'
      })
    )
    // The create response may omit type. Resolve the canonical user label by ID;
    // never repeat creation merely because the response/list was incomplete.
    if (created.name !== name)
      throw new AppError(
        'provider',
        'Gmail created a different label. Refresh labels before trying again.'
      )
    let canonical: Label[]
    try {
      canonical = await this.labels()
    } catch {
      throw new AppError(
        'provider',
        'Label created. Cannot refresh labels. Refresh labels before trying again.'
      )
    }
    const label = canonical.find(
      (label) => label.id === created.id && label.name === created.name && label.type === 'user'
    )
    if (!label) throw new AppError('provider', 'Label created. Refresh labels before trying again.')
    return label
  }
  async touchedLabels(messageId: string, cursor: string): Promise<string[]> {
    const labels = new Set<string>()
    let token: string | undefined
    let pages = 0
    do {
      if (++pages > 20)
        throw new AppError('busy', 'Too much changed in Gmail to undo this safely. Check again instead.')
      const page = await this.history(cursor, token)
      for (const event of page.history)
        for (const change of [...event.labelsAdded, ...event.labelsRemoved])
          if (change.message.id === messageId) {
            if (!change.labelIds)
              throw new AppError('invalid', 'Incomplete Gmail label history. Undo unavailable.')
            change.labelIds.forEach((label) => labels.add(label))
          }
      token = page.nextPageToken
    } while (token)
    return [...labels]
  }
  async profile() {
    return z
      .object({ emailAddress: z.email(), historyId: z.string().min(1) })
      .parse(await this.get('profile'))
  }
  async sendAs() {
    return z
      .object({
        sendAs: z.array(
          z.object({
            sendAsEmail: z.email(),
            displayName: z.string().optional(),
            replyToAddress: z.string().optional(),
            isPrimary: z.boolean().optional(),
            isDefault: z.boolean().optional(),
            verificationStatus: z.string().optional()
          })
        )
      })
      .parse(await this.get('settings/sendAs')).sendAs
  }
  async sendMessage(raw: string, threadId: string | null, beforeStart: () => void) {
    return z
      .object({ id: Id, threadId: Id })
      .parse(
        await this.post('messages/send', { raw, ...(threadId ? { threadId } : {}) }, beforeStart)
      )
  }
  async rawMessage(id: string) {
    const value = z
      .object({
        id: Id,
        threadId: Id,
        raw: z.string().max(40000000),
        labelIds: z.array(Id).default([]),
        internalDate: z.string().regex(/^\d+$/)
      })
      .parse(await this.get(`messages/${encodeURIComponent(Id.parse(id))}`, { format: 'raw' }))
    if (value.id !== id) throw new AppError('invalid', 'Gmail returned an unexpected message.')
    return value
  }
  async sentCandidates(after: number, before: number, pageToken?: string) {
    return MessageList.parse(
      await this.get('messages', {
        labelIds: 'SENT',
        q: `after:${Math.floor(after / 1000)} before:${Math.ceil(before / 1000)}`,
        maxResults: String(PAGE_SIZE),
        ...(pageToken ? { pageToken } : {})
      })
    )
  }
  // One page of thread IDs, newest first: the Inbox by default, or another label or a search.
  async list(
    pageToken?: string,
    options: { labelIds?: string; q?: string; maxResults?: number; includeSpamTrash?: boolean } = {}
  ) {
    const { labelIds = options.q === undefined ? 'INBOX' : undefined, q, maxResults = PAGE_SIZE } = options
    return ThreadList.parse(
      await this.get('threads', {
        ...(labelIds ? { labelIds } : {}),
        ...(q ? { q } : {}),
        maxResults: String(maxResults),
        ...(options.includeSpamTrash ? { includeSpamTrash: 'true' } : {}),
        ...(pageToken ? { pageToken } : {})
      })
    )
  }
  // A conversation: whole (`full`, bodies and attachment parts downloaded), or its list details
  // only (`metadata`: headers, labels and snippet, each message `partial`), a third of the quota.
  async thread(id: string, format: 'full' | 'metadata' = 'full') {
    if (format === 'metadata') {
      const value = await this.get(`threads/${encodeURIComponent(Id.parse(id))}`, metadataQuery())
      const thread = decodeMetadataThread(value)
      if (thread.id !== id) throw new AppError('invalid', 'Google returned an unexpected conversation.')
      return thread
    }
    const value = providerThread(
      await this.get(`threads/${encodeURIComponent(Id.parse(id))}`, { format: 'full' }),
      ProviderThread
    )
    if (value.id !== id)
      throw new AppError('invalid', 'Google returned an unexpected conversation.')
    const oversized = new Set<string>()
    await this.hydrateMessages(value.messages, oversized)
    return decodeThread(value, oversized)
  }
  async observeThread(id: string, format: 'full' | 'metadata' = 'full') {
    const value = providerThread(
      await this.get(
        `threads/${encodeURIComponent(Id.parse(id))}`,
        format === 'metadata' ? metadataQuery() : { format: 'full' }
      ),
      ProviderThread.extend({ historyId: z.string().min(1) })
    )
    if (value.id !== id) throw new AppError('invalid', 'Google returned an unexpected conversation.')
    const observedAt = Date.now() // Membership snapshot precedes any slow body hydration.
    if (format === 'metadata')
      return { thread: decodeMetadataThread(value), historyId: value.historyId, observedAt }
    const oversized = new Set<string>()
    await this.hydrateMessages(value.messages, oversized)
    return { thread: decodeThread(value, oversized), historyId: value.historyId, observedAt }
  }
  // The list details of several conversations in batch requests (BATCH_SIZE calls each, every
  // call billed as a metadata read). Each conversation comes back on its own: read, or why not.
  // A call Gmail answered with a rate limit or a server error is asked again in a later batch
  // after a cooldown, up to MAX_ATTEMPTS; no response, cancellation and expired access fail the
  // whole call.
  async threadBatch(ids: string[]): Promise<BatchRead[]> {
    const results = new Map<string, BatchRead>()
    let pending = [...new Set(ids)]
    for (let attempt = 0; pending.length && attempt < MAX_ATTEMPTS; attempt++) {
      const retry: string[] = []
      for (let index = 0; index < pending.length; index += BATCH_SIZE) {
        const chunk = pending.slice(index, index + BATCH_SIZE)
        const boundary = `volplane_${randomUUID().replace(/-/g, '')}`
        const query = metadataQuery().toString()
        const body =
          chunk
            .map(
              (id, at) =>
                `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <${at}>\r\n\r\nGET /gmail/v1/users/me/threads/${encodeURIComponent(Id.parse(id))}?${query}\r\n\r\n`
            )
            .join('') + `--${boundary}--\r\n`
        const response = await this.read(
          new URL('https://gmail.googleapis.com/batch/gmail/v1'),
          'batch',
          chunk.length * COST['threads.get'],
          { method: 'POST', headers: { 'Content-Type': `multipart/mixed; boundary=${boundary}` }, body }
        )
        if (!response.ok)
          throw response.status < 500 && response.status !== 408
            ? new AppError('provider', `Gmail returned HTTP ${response.status}. Check your access or try refreshing later.`)
            : new GmailUnavailable('provider', `Gmail returned HTTP ${response.status}.`)
        const parts = batchParts(response.headers.get('content-type') ?? '', response.text)
        if (this.signal.aborted) throw new AppError('cancelled', 'Operation cancelled.')
        let limited = 0,
          again = 0
        for (const [at, id] of chunk.entries()) {
          const part = parts.get(String(at))
          if (!part) {
            results.set(id, { id, error: new GmailUnavailable('provider', 'Gmail left a conversation out of its answer.') })
            retry.push(id)
            again++
            continue
          }
          if (part.status === 401) throw new AppError('expired', 'Google access expired. Reconnect to continue syncing.')
          let json: unknown = null
          try {
            json = JSON.parse(part.body)
          } catch {
            json = null
          }
          if (part.status === 404) results.set(id, { id, error: new GmailNotFound('thread') })
          else if (part.status === 429 || part.status >= 500 || (part.status === 403 && rateReason(json))) {
            limited = Math.max(limited, retryAfterDelay(part.headers.get('retry-after') ?? null, Date.now()))
            results.set(id, {
              id,
              error:
                part.status >= 500
                  ? new GmailUnavailable('provider', `Gmail returned HTTP ${part.status}.`)
                  : new AppError('provider', 'Gmail is temporarily limiting requests. Try refreshing later.')
            })
            retry.push(id)
            again++
          } else if (part.status === 403)
            throw new AppError('provider', 'Gmail returned HTTP 403. Check your access or try refreshing later.')
          else if (part.status < 200 || part.status >= 300) results.set(id, { id, error: new GmailReadRejected(part.status) })
          else
            try {
              const thread = decodeMetadataThread(json)
              results.set(id, thread.id === id ? { id, thread } : { id, error: new AppError('invalid', 'Google returned an unexpected conversation.') })
            } catch (error) {
              results.set(id, { id, error })
            }
        }
        // Calls this batch has to ask again pause every start for the account first, as a
        // rate-limited or failed request does.
        if (again && attempt < MAX_ATTEMPTS - 1) this.cooldown('batch', attempt, limited)
      }
      pending = retry
    }
    return ids.filter((id, index) => ids.indexOf(id) === index).map((id) => results.get(id)!)
  }
  // Downloads what Gmail left out of a FULL read: body text up to 5 MB and calendar parts up to
  // 1 MB (unless `bodies` is false), and attached messages it didn't expand, which are read into
  // the part tree Gmail gives an expanded one (`embeddedParts`) within the message's allowance. A
  // larger body part or attached message is named in `oversized` (messageId/partId) and left out,
  // so the conversation still opens and the message says it is too large. Attached messages are
  // read only where the decoder would show them: never inside a delivery report or a part that
  // isn't multipart.
  private async hydrateMessages(messages: z.infer<typeof ProviderThread>['messages'], oversized: Set<string>) {
    // Each message has its own attached-message allowance. Discover those trees in parallel,
    // keeping their internal traversal ordered, then read independent text/calendar parts.
    const reads = await mapConcurrent(messages, 4, (message) => this.hydrate(message.id, message.payload, oversized))
    await mapConcurrent(reads.flat(), 4, (read) => read())
  }
  private async hydrate(
    messageId: string,
    part: Part,
    oversized: Set<string>,
    bodies = true,
    path = '0',
    embedded = { count: EMBEDDED_COUNT, bytes: BODY_LIMIT },
    quiet = false
  ): Promise<(() => Promise<void>)[]> {
    const reads: (() => Promise<void>)[] = []
    const type = mime(part)
    const key = `${messageId}/${part.partId || path}`
    const text = bodyText(part)
    const limit = !bodies ? 0 : text ? BODY_LIMIT : calendarPart(part) ? CALENDAR_LIMIT : 0
    if (limit && part.body?.attachmentId && !part.body.data) {
      const body = part.body
      reads.push(async () => {
        const bytes = (body.size ?? 0) > limit ? null : await this.attachmentBody(messageId, body.attachmentId!)
        if (bytes && bytes.length <= limit) body.data = bytes.toString('base64url')
        else if (text) oversized.add(key)
      })
    }
    if (type === 'message/rfc822' && !part.parts?.length && !quiet && (part.body?.data || part.body?.attachmentId)) {
      const size = part.body.data ? Math.floor((part.body.data.length * 3) / 4) : (part.body.size ?? 0)
      if (!embedded.count || size > embedded.bytes) oversized.add(key)
      else {
        const bytes = part.body.data
          ? Buffer.from(part.body.data, 'base64url')
          : await this.attachmentBody(messageId, part.body.attachmentId!)
        if (bytes.length > embedded.bytes) oversized.add(key)
        else {
          embedded.count--
          embedded.bytes -= bytes.length
          // The reader never throws; were it to, the message stays a file to download.
          let inner: ReturnType<typeof embeddedParts> = null
          try {
            inner = embeddedParts(bytes, part.partId || path)
          } catch {
            inner = null
          }
          if (inner) part.parts = [inner]
        }
      }
    }
    const inside = quiet || type === 'multipart/report' || !(type.startsWith('multipart/') || type === 'message/rfc822')
    for (const [index, child] of (part.parts ?? []).entries())
      reads.push(...(await this.hydrate(messageId, child, oversized, bodies, `${path}.${index}`, embedded, inside)))
    return reads
  }
  async search(query: string, pageToken?: string, includeSpamTrash = false) {
    return MessageList.parse(
      await this.get('messages', {
        q: query,
        maxResults: String(PAGE_SIZE),
        ...(includeSpamTrash ? { includeSpamTrash: 'true' } : {}),
        ...(pageToken ? { pageToken } : {})
      })
    )
  }
  private async attachmentBody(messageId: string, attachmentId: string) {
    const body = z
      .object({ data: z.string(), size: z.number().int().nonnegative() })
      .parse(
        await this.get(
          `messages/${encodeURIComponent(Id.parse(messageId))}/attachments/${encodeURIComponent(attachmentId)}`
        )
      )
    if (body.size > 50000000)
      throw new AppError('invalid', 'This attachment exceeds the 50 MB download limit.')
    const bytes = Buffer.from(body.data, 'base64url')
    if (bytes.length !== body.size || !/^[A-Za-z0-9_\-=]*$/.test(body.data))
      throw new AppError('invalid', 'Gmail returned an invalid attachment.')
    return bytes
  }
  async attachment(threadId: string, messageId: string, attachment: Attachment): Promise<Buffer> {
    const message = ProviderMessage.parse(
      await this.get(`messages/${encodeURIComponent(Id.parse(messageId))}`, { format: 'full' })
    )
    if (message.id !== messageId || message.threadId !== threadId)
      throw new AppError('invalid', 'Google returned an unexpected message.')
    const matching = () => {
      const matches: Part[] = []
      const walk = (part: Part, path = '0') => {
        if ((part.partId || path) === attachment.id) matches.push(part)
        part.parts?.forEach((child, index) => walk(child, `${path}.${index}`))
      }
      walk(message.payload)
      return matches
    }
    let matches = matching()
    // A file inside an attached message Gmail didn't expand is read from that message, as the
    // conversation read it.
    if (!matches.length) {
      await this.hydrate(messageId, message.payload, new Set(), false)
      matches = matching()
    }
    const found = matches.length === 1 ? matches[0] : undefined
    // The file as the message lists it now, read the way the conversation was.
    const current = decoded(() => decodeMessage(message)).attachments.find((file) => file.id === attachment.id)
    if (
      !found ||
      !current ||
      current.contentId !== attachment.contentId ||
      (attachment.contentDisposition !== undefined &&
        current.contentDisposition !== attachment.contentDisposition) ||
      current.filename !== attachment.filename ||
      current.mimeType !== attachment.mimeType ||
      current.size !== attachment.size
    )
      throw new AppError('invalid', 'Attachment changed. Refresh the conversation and try again.')
    const bytes = found.body?.attachmentId
      ? await this.attachmentBody(messageId, found.body.attachmentId)
      : Buffer.from(found.body?.data ?? '', 'base64url')
    if (bytes.length !== attachment.size)
      throw new AppError('invalid', 'Gmail returned an incomplete attachment.')
    return bytes
  }
  async getDraft(id: string) {
    const value = z
      .object({
        id: DraftId,
        message: z.object({ id: Id, threadId: Id, raw: z.string(), labelIds: z.array(z.string()).optional() })
      })
      .parse(await this.get(`drafts/${encodeURIComponent(DraftId.parse(id))}`, { format: 'raw' }))
    if (value.id !== id) throw new AppError('invalid', 'Gmail returned an unexpected draft.')
    return value
  }
  async listDrafts(pageToken?: string) {
    return z
      .object({
        // A draft this list can't read is left out rather than failing the rest.
        drafts: z
          .array(z.unknown())
          .default([])
          .transform((items) =>
            items.flatMap((item) => {
              const parsed = z.object({ id: DraftId }).safeParse(item)
              return parsed.success ? [parsed.data] : []
            })
          ),
        nextPageToken: z.string().optional()
      })
      .parse(await this.get('drafts', { maxResults: '100', ...(pageToken ? { pageToken } : {}) }))
  }
  async createDraft(raw: string, threadId: string | null) {
    return z
      .object({ id: DraftId, message: z.object({ id: Id, threadId: Id }) })
      .parse(await this.post('drafts', { message: { raw, ...(threadId ? { threadId } : {}) } }))
  }
  async updateDraft(id: string, raw: string, threadId: string | null) {
    return z
      .object({ id: DraftId, message: z.object({ id: Id, threadId: Id }) })
      .parse(
        await this.post(
          `drafts/${encodeURIComponent(DraftId.parse(id))}`,
          { message: { raw, ...(threadId ? { threadId } : {}) } },
          undefined,
          'PUT'
        )
      )
  }
  async deleteDraft(id: string) {
    await this.post(`drafts/${encodeURIComponent(DraftId.parse(id))}`, undefined, undefined, 'DELETE')
  }
  // `size`: records a page, up to Gmail's 500 (sync and Clean start read 500; Undo's per-message
  // checks 100).
  async history(cursor: string, pageToken?: string, size = 100) {
    return HistoryPage.parse(
      await this.get('history', {
        startHistoryId: cursor,
        maxResults: String(size),
        ...(pageToken ? { pageToken } : {})
      })
    )
  }
}

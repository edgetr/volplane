import { z } from 'zod'
import { DraftId, Id } from './id'

export const Header = z
  .string()
  .max(8000)
  .refine((v) => !/[\x00-\x1f\x7f]/.test(v), 'Headers cannot contain line breaks.')
export const DraftFile = z
  .object({
    id: Id,
    filename: Header,
    mimeType: z.string().regex(/^[\w.+-]+\/[\w.+-]+$/),
    size: z.number().int().nonnegative().max(20000000),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    contentDisposition: z.enum(['inline', 'attachment']).optional(),
    contentId: z
      .string()
      .regex(/^[a-zA-Z0-9_.@-]{1,200}$/)
      .optional()
  })
  .strict()
export type DraftFile = z.infer<typeof DraftFile>
export const DraftFields = z
  .object({
    from: Header,
    replyTo: Header.optional(),
    to: Header,
    cc: Header,
    bcc: Header,
    subject: Header,
    html: z.string().max(1000000),
    text: z.string().max(1000000),
    format: z.enum(['rich', 'plain']),
    attachments: z
      .array(DraftFile)
      .max(30)
      .refine(
        (files) =>
          new Set(files.map((f) => f.id)).size === files.length &&
          new Set(files.flatMap((f) => (f.contentId ? [f.contentId] : []))).size ===
            files.filter((f) => f.contentId).length &&
          files.reduce((sum, file) => sum + file.size, 0) <= 20000000,
        'Attachments exceed the limit or contain duplicates.'
      )
  })
  .strict()
export type DraftFields = z.infer<typeof DraftFields>
export const DraftRecovery = z
  .object({
    raw: z.string().max(40000000).nullable().default(null),
    id: Id,
    kind: z.enum(['window', 'gmail', 'baseline']),
    createdAt: z.number(),
    fields: DraftFields,
    providerMessageId: Id.nullable()
  })
  .strict()
export type DraftRecovery = z.infer<typeof DraftRecovery>
export const Draft = z
  .object({
    id: Id,
    accountId: Id,
    mode: z.enum(['new', 'reply', 'replyAll', 'forward']),
    threadId: Id.nullable(),
    sourceThreadId: Id.nullable().default(null),
    sourceMessageId: Id.nullable().default(null),
    signatureContentId: Id.nullable().default(null),
    originalsPending: z.boolean().default(false),
    inReplyTo: Header,
    references: Header,
    messageId: Header,
    sendId: Id.nullable().default(null),
    version: z.number().int().nonnegative().default(0),
    revision: z.number().int().nonnegative(),
    fields: DraftFields,
    // A reply's fields as Volplane made it (recipients, subject, quote), kept with the draft so a
    // reply whose own writing is emptied again counts as made, also after a restart. Drafts from
    // before it, and others, have none.
    made: DraftFields.optional(),
    updatedAt: z.number(),
    providerDraftId: DraftId.nullable(),
    providerMessageId: Id.nullable(),
    syncedRevision: z.number().int().nonnegative().nullable(),
    state: z.enum([
      'local',
      'uploading',
      'synced',
      'conflict',
      'error',
      'uncertain',
      'discarded',
      'sent'
    ]),
    error: z.string().nullable(),
    recoveries: z.array(DraftRecovery),
    pending: z
      .object({
        revision: z.number().int(),
        raw: z.string().max(40000000),
        action: z.enum(['create', 'update', 'delete'])
      })
      .strict()
      .nullable(),
    baselineRaw: z.string().max(40000000).nullable()
  })
  .strict()
export type Draft = z.infer<typeof Draft>
// The renderer never needs raw provider MIME or the journal payload.
export const DraftView = Draft.omit({ pending: true, baselineRaw: true }).extend({
  recoveries: z.array(
    DraftRecovery.omit({ raw: true }).extend({ hasOriginal: z.boolean().default(false) })
  )
})
export type DraftView = z.infer<typeof DraftView>
export function draftView(draft: Draft): DraftView {
  const { pending: _pending, baselineRaw: _baseline, ...view } = draft
  return {
    ...view,
    recoveries: view.recoveries.map(({ raw, ...recovery }) => ({ ...recovery, hasOriginal: !!raw }))
  }
}
export const DraftKey = z.object({ accountId: Id, id: Id }).strict()
export const DraftEdit = DraftKey.extend({
  revision: z.number().int().nonnegative(),
  fields: DraftFields
}).strict()
export const draftRequests = {
  showDraft: DraftKey,
  releaseComposer: DraftKey,
  ackComposerClose: DraftKey.extend({
    revision: z.number().int().nonnegative(),
    token: z.string().uuid()
  }).strict(),
  cancelComposerClose: DraftKey.extend({ token: z.string().uuid() }).strict(),
  // The window holds reply text no composer has taken yet, or a reply draft being made for it.
  holdInput: z.object({ held: z.boolean() }).strict(),
  // The window's answer to a close's input stage: its typed reply text is in drafts, or some is
  // left with no draft to go into.
  flushedInput: z.object({ token: z.string().uuid(), unsaved: z.boolean() }).strict(),
  // The window's answer after the user chose Discard: it dropped the text it reported under the
  // token. `unsaved` is text it still holds (changed since); `drafts` are the untouched reply
  // drafts made only for the dropped text.
  droppedInput: z
    .object({
      token: z.string().uuid(),
      unsaved: z.boolean(),
      drafts: z
        .array(DraftKey.extend({ revision: z.number().int().nonnegative() }).strict())
        .max(16)
    })
    .strict(),
  drafts: z.object({ accountId: Id }).strict(),
  // Gmail's own drafts adopted into Drafts, then the list as `drafts` gives it.
  adoptDrafts: z.object({ accountId: Id }).strict(),
  draft: DraftKey,
  createDraft: z
    .object({
      accountId: Id,
      mode: z.enum(['new', 'reply', 'replyAll', 'forward']),
      threadId: Id.optional(),
      sourceMessageId: Id.optional()
    })
    .strict(),
  saveDraft: DraftEdit,
  uploadDraft: DraftKey,
  checkDraft: DraftKey,
  cancelDraftDiscard: z.object({ permit: z.string().uuid() }).strict(),
  prepareDraftDiscard: DraftKey.extend({ revision: z.number().int().nonnegative() }).strict(),
  discardDraft: DraftKey.extend({ revision: z.number().int().nonnegative(), permit: z.string().uuid().optional() }).strict(),
  resolveDraft: DraftKey.extend({
    revision: z.number().int().nonnegative(),
    version: z.number().int().nonnegative(),
    recoveryId: Id.optional()
  }).strict(),
  exportDraftRecovery: DraftKey.extend({ recoveryId: Id }).strict(),
  recoverDraftEdit: DraftKey.extend({ recoveryId: Id }).strict(),
  attachDraft: DraftKey.extend({ revision: z.number().int().nonnegative() }).strict(),
  inlineDraft: DraftKey.extend({ revision: z.number().int().nonnegative(), fileId: Id }).strict(),
  dropDraft: DraftKey.extend({
    revision: z.number().int().nonnegative(),
    filename: Header,
    mimeType: z.string().max(200),
    base64: z
      .string()
      .max(28000000)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/)
  }).strict(),
  popoutDraft: DraftKey,
  popinDraft: DraftKey,
  contacts: z.object({ accountId: Id, query: z.string().max(200) }).strict()
}

// What a mailto: link (RFC 6068) fills a new message with. Main parses the link; the window
// gets only these fields.
export const MailtoFields = z
  .object({ to: Header, cc: Header, bcc: Header, subject: Header, text: z.string().max(4096) })
  .strict()
export type MailtoFields = z.infer<typeof MailtoFields>
// Percent-decoded, `+` kept literal. To, Cc and Bcc must be valid recipient lists and accumulate
// across repeats (the path's addresses come first in To); the first Subject and Body count, and
// every other header is ignored. Line breaks stay only in the body. Null for anything else.
export function mailtoFields(url: string): MailtoFields | null {
  if (url.length > 4096 || !/^mailto:/i.test(url)) return null
  const link = url.slice(7).replace(/#.*/s, '')
  const [path = '', query = ''] = link.split(/\?(.*)/s)
  let subject: string | undefined, body: string | undefined
  try {
    const lists: Record<'to' | 'cc' | 'bcc', string[]> = {
      to: [decodeURIComponent(path)],
      cc: [],
      bcc: []
    }
    for (const field of query.split('&')) {
      if (!field) continue
      const [name = '', value = ''] = field.split(/=(.*)/s).map(decodeURIComponent)
      const header = name.toLowerCase()
      if (header === 'to' || header === 'cc' || header === 'bcc') lists[header].push(value)
      else if (header === 'subject') subject ??= value
      else if (header === 'body') body ??= value
    }
    const [to, cc, bcc] = (['to', 'cc', 'bcc'] as const).map((header) =>
      parseDraftAddresses(lists[header].filter(Boolean).join(','))
        .map(({ name, address }) =>
          name ? `"${name.replace(/["\\]/g, '')}" <${address}>` : address
        )
        .join(', ')
    )
    const parsed = MailtoFields.safeParse({
      to,
      cc,
      bcc,
      subject: (subject ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim(),
      text: (body ?? '').replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    })
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

// Automated senders nobody writes to: noreply@, no-reply@, do-not-reply@ and the like.
export function isNoReplyAddress(address: string) {
  const local = address.slice(0, Math.max(0, address.lastIndexOf('@'))).toLowerCase()
  return /no[-_.]?reply|do[-_.]?not[-_.]?reply/.test(local)
}

// Recipients as entered, less empty entries and separators with nothing after them, such as the
// ", " a picked suggestion leaves: "a@x, , b@y, " is "a@x, b@y". A list that can't be split is
// left as it is for validation to report.
export function normalizeRecipients(value: string) {
  try {
    const fragments = recipientFragments(value)
    const kept = fragments.filter(Boolean)
    return kept.length === fragments.length ? value.trim() : kept.join(', ')
  } catch {
    return value
  }
}

// Received headers reach this parser too (From, To, Cc of any mail), so a value is bounded before
// any matching: a recipient past 2,000 characters (a header line holds 998) or a list past 16 KB
// is refused. A display name never ends in whitespace before `<`, so the match never backtracks
// over a run of spaces.
const FRAGMENT_LIMIT = 2_000,
  VALUE_LIMIT = 16_384
export function parseDraftAddresses(value: string) {
  if (/[\x00-\x1f\x7f]/.test(value))
    throw new Error('Recipients cannot contain control characters.')
  if (!value.trim()) return []
  if (value.length > VALUE_LIMIT) throw new Error('Enter valid email addresses in To, Cc and Bcc.')
  const fragments = recipientFragments(value)
  if (fragments.length > 100 || fragments.some((v) => !v || v.length > FRAGMENT_LIMIT))
    throw new Error('Enter valid email addresses in To, Cc and Bcc.')
  return fragments.map((fragment) => {
    if (
      !/^(?:[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[^\s<>]+|(?:"(?:[^"\\]|\\.)*"|[^<>";,:\s](?:[^<>";,:]*[^<>";,:\s])?)\s*<[^\s<>]+>)$/.test(
        fragment
      )
    )
      throw new Error('Enter valid email addresses in To, Cc and Bcc.')
    const angled = fragment.match(/^(.*?)\s*<([^<>]+)>$/)
    const address = angled ? angled[2]! : fragment
    if (!z.email().safeParse(address).success)
      throw new Error('Enter valid email addresses in To, Cc and Bcc.')
    const name = angled
      ? (angled[1] || '')
          .trim()
          .replace(/^"|"$/g, '')
          .replace(/\\([\\"])/g, '$1')
      : ''
    return { name, address }
  })
}

// The entries between separators outside quotes and angle brackets, trimmed. Throws on a list
// whose quotes or angle brackets don't pair up.
function recipientFragments(value: string) {
  const fragments: string[] = []
  let quoted = false,
    angle = false,
    escaped = false,
    start = 0
  for (let i = 0; i < value.length; i++) {
    const char = value[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (char === '\\' && quoted) {
      escaped = true
      continue
    }
    if (char === '"') {
      quoted = !quoted
      continue
    }
    if (!quoted && char === '<') {
      if (angle) throw new Error('Invalid recipient list.')
      angle = true
    }
    if (!quoted && char === '>') {
      if (!angle) throw new Error('Invalid recipient list.')
      angle = false
    }
    if (!quoted && !angle && (char === ',' || char === ';')) {
      fragments.push(value.slice(start, i).trim())
      start = i + 1
    }
  }
  fragments.push(value.slice(start).trim())
  if (quoted || angle || escaped) throw new Error('Enter valid email addresses in To, Cc and Bcc.')
  return fragments
}

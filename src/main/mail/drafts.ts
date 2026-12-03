import { randomUUID, createHash } from 'node:crypto'
import MailComposer from 'nodemailer/lib/mail-composer'
import { simpleParser, type AddressObject, type EmailAddress } from 'mailparser'
import sanitizeHtml from 'sanitize-html'
import {
  Draft,
  DraftFields,
  normalizeRecipients,
  parseDraftAddresses,
  type DraftFile
} from '../../shared/drafts'
import type { Account, Request, Thread } from '../../shared/contracts'
import type { MailRepository } from '../../data/repository'
import type { MailProvider as Gmail } from './provider'
import { AppError, GmailMutationRejected, GmailNotFound, GmailNotSubmitted, publicError } from '../errors'
import { mapConcurrent } from '../concurrent'
import { heavyForParser, htmlText } from './html-tags'
import { headerAddresses } from '../../shared/search'

// Mail written before the 2026-10-17 rename carries X-Glide-* correlation, so
// reconciliation reads both names; one message must not carry two values.
export const IDENTITY_HEADERS = {
  draft: ['x-volplane-draft-id', 'x-glide-draft-id'],
  send: ['x-volplane-send-id', 'x-glide-send-id']
} as const
export function identityHeader(headers: { get(key: string): unknown }, kind: 'draft' | 'send') {
  for (const name of IDENTITY_HEADERS[kind]) {
    const value = headers.get(name)
    if (typeof value === 'string') return value
  }
  return null
}

// HTML too heavy for the sanitizer's parser (nesting thousands deep, which only hostile mail
// carries, quoted in a draft) is kept as its text, read linearly (html-tags.ts).
export const heavyText = (html: string) =>
  `<p>${htmlText(html).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>')}</p>`
export function cleanDraftHtml(html: string, cids?: Set<string>) {
  if (heavyForParser(html)) return heavyText(html)
  return sanitizeHtml(html, {
    allowedTags: [
      'p',
      'br',
      'strong',
      'b',
      'em',
      'i',
      'u',
      's',
      'ul',
      'ol',
      'li',
      'blockquote',
      'a',
      'img'
    ],
    allowedAttributes: { a: ['href', 'title'], img: ['src', 'alt'] },
    allowedSchemesByTag: { img: ['cid'] },
    exclusiveFilter: (frame) =>
      frame.tag === 'img' &&
      (!/^cid:[a-zA-Z0-9_.@-]{1,200}$/.test(frame.attribs.src || '') ||
        (!!cids && !cids.has((frame.attribs.src || '').slice(4)))),
    allowedSchemes: ['https', 'http', 'mailto'],
    allowProtocolRelative: false,
    disallowedTagsMode: 'discard'
  })
}
const QUOTE_BREAK = '\uE000'
// Quoted mail keeps its visible line structure: block elements become paragraphs and
// whitespace-preserving text (pre, white-space: pre*) keeps its line breaks.
export function quoteHtml(html: string) {
  if (heavyForParser(html)) return heavyText(html)
  // Whether each open element keeps whitespace, and how many of them do.
  const preserving: boolean[] = []
  let preserved = 0
  const blocks = sanitizeHtml(html.replaceAll(QUOTE_BREAK, ''), {
    allowedTags: false,
    allowedAttributes: false,
    allowVulnerableTags: true,
    allowedSchemes: ['https', 'http', 'mailto', 'cid'],
    onOpenTag: (name, attribs) => {
      const keeps = name === 'pre' || /white-space\s*:\s*pre/i.test(attribs.style ?? '')
      preserving.push(keeps)
      if (keeps) preserved++
    },
    onCloseTag: () => {
      if (preserving.pop()) preserved--
    },
    textFilter: (text) => (preserved ? text.replace(/\r?\n/g, QUOTE_BREAK) : text),
    transformTags: Object.fromEntries(
      'div pre section article header footer main aside center address h1 h2 h3 h4 h5 h6 table tr dt dd figure'
        .split(' ')
        .map((tag) => [tag, 'p'])
    )
  })
  return cleanDraftHtml(blocks.replaceAll(QUOTE_BREAK, '<br />'))
}
export function draftAddresses(value: string) {
  try {
    return parseDraftAddresses(value)
  } catch {
    throw new AppError('invalid', 'Enter valid email addresses in To, Cc and Bcc.')
  }
}
// The mailboxes a received From, To, Cc or Reply-To names, for a reply: read as the composer
// reads a list when it can be, names kept; else each address the header names, without names (a
// group such as "undisclosed-recipients:;" or "Team: a@x.com, b@x.com;", a name with a colon or
// a comment, a tab from a folded line). What can't be read names nobody; a reply never fails on
// the headers of the mail it answers.
function receivedAddresses(header: string) {
  try {
    return parseDraftAddresses(header)
  } catch {
    return headerAddresses(header.slice(0, 16_384)).flatMap((address) => {
      try {
        return parseDraftAddresses(address)
      } catch {
        return []
      }
    })
  }
}
// Who a reply to a message goes to: its Reply-To or sender (or, for the account's own message,
// its recipients), and for Reply all everyone else on it in Cc, the account itself left out.
export function replyAddresses(message: Thread['messages'][number], account: Account, mode: 'reply' | 'replyAll') {
  const own = account.email.toLowerCase()
  const others = (header: string) => receivedAddresses(header).filter((v) => v.address.toLowerCase() !== own)
  const source = others(message.replyTo || message.from)
  const recipients = source.length ? source : others(message.to)
  const to = recipients.map((v) => (v.name ? `"${v.name.replace(/["\\\r\n]/g, '')}" <${v.address}>` : v.address)).join(', ')
  let cc = ''
  if (mode === 'replyAll') {
    const seen = new Set([own, ...recipients.map((v) => v.address.toLowerCase())])
    cc = [...receivedAddresses(message.to), ...receivedAddresses(message.cc || '')]
      .filter((v) => {
        const id = v.address.toLowerCase()
        if (seen.has(id)) return false
        seen.add(id)
        return true
      })
      .map((v) => v.address)
      .join(', ')
  }
  return { to, cc }
}
// The subject of a reply or forward of a message.
export const replySubject = (subject: string, mode: 'reply' | 'replyAll' | 'forward') =>
  (mode === 'forward' ? /^fwd:/i : /^re:/i).test(subject) ? subject : `${mode === 'forward' ? 'Fwd' : 'Re'}: ${subject}`
export function draftSourceMessage(thread?: Thread | null) {
  return thread?.messages.findLast((message) => !message.labels.includes('DRAFT'))
}
export function referencedDraftCids(html: string) {
  return new Set(
    [...cleanDraftHtml(html).matchAll(/<img\b[^>]*\bsrc="cid:([a-zA-Z0-9_.@-]{1,200})"/g)].map(
      (match) => match[1]
    )
  )
}
export function quotedInlineFiles(message: Thread['messages'][number]) {
  const cids = referencedDraftCids(message.html)
  return message.attachments.filter(
    (file) => file.contentId && file.contentDisposition !== 'attachment' && cids.has(file.contentId)
  )
}
export function normalizeDraftFields(value: DraftFields, account: Account) {
  const fields = DraftFields.parse(value)
  if (fields.from !== account.email)
    throw new AppError('unauthorized', 'Use the connected account address as From.')
  fields.html = cleanDraftHtml(fields.html)
  // An empty entry or a separator left after the last recipient names nobody.
  for (const id of ['to', 'cc', 'bcc'] as const) fields[id] = normalizeRecipients(fields[id])
  return fields
}
export async function draftSendBody(fields: DraftFields, sanitizedHtml?: string) {
  if (fields.format === 'plain') return { text: fields.text, html: '' }
  const html =
    sanitizedHtml ??
    cleanDraftHtml(
      fields.html,
      new Set(fields.attachments.flatMap((file) => (file.contentId ? [file.contentId] : [])))
    )
  const text = html.trim()
    ? (
        await simpleParser(Buffer.from('Content-Type: text/html; charset=utf-8\r\n\r\n' + html), {
          skipImageLinks: true,
          skipTextToHtml: true
        })
      ).text || fields.text
    : fields.text
  return { text, html }
}
export async function draftMime(
  draft: Draft,
  repo: MailRepository,
  options: { messageId?: string; replyTo?: string; sendId?: string; date?: Date } = {}
) {
  const fields = draft.fields
  const html = cleanDraftHtml(
    fields.html,
    new Set(fields.attachments.flatMap((file) => (file.contentId ? [file.contentId] : [])))
  )
  const to = draftAddresses(normalizeRecipients(fields.to)),
    cc = draftAddresses(normalizeRecipients(fields.cc)),
    bcc = draftAddresses(normalizeRecipients(fields.bcc))
  const bodyCids = fields.format === 'rich' ? referencedDraftCids(html) : new Set<string>()
  const files = fields.attachments.map((file) => {
    const stored = repo.draftFile(draft.accountId, draft.id, file.id)
    if (
      !stored ||
      stored.bytes.length !== file.size ||
      createHash('sha256').update(stored.bytes).digest('hex') !== file.sha256
    )
      throw new AppError('invalid', 'An attachment could not be recovered. Add it again.')
    const related =
      !!file.contentId && bodyCids.has(file.contentId) && file.contentDisposition !== 'attachment'
    return {
      filename: file.filename,
      content: stored.bytes,
      contentType: file.mimeType,
      contentDisposition: file.contentDisposition || (related ? 'inline' : 'attachment'),
      ...(related
        ? { cid: file.contentId }
        : file.contentId
          ? { headers: { 'Content-ID': `<${file.contentId}>` } }
          : {})
    }
  })
  const body = options.sendId ? await draftSendBody(fields, html) : { text: fields.text, html }
  const mail = new MailComposer({
    from: fields.from,
    // Parsed as To is, so MailComposer never re-reads a name as further addresses.
    replyTo: options.replyTo || fields.replyTo ? draftAddresses(normalizeRecipients(options.replyTo || fields.replyTo || '')) : undefined,
    to,
    cc,
    bcc,
    subject: fields.subject,
    text: body.text,
    html: fields.format === 'rich' ? html : undefined,
    messageId: options.messageId || draft.messageId,
    date: options.date,
    headers: {
      'X-Volplane-Draft-ID': draft.id,
      ...(options.sendId ? { 'X-Volplane-Send-ID': options.sendId } : {})
    },
    inReplyTo: draft.inReplyTo || undefined,
    references: draft.references || undefined,
    attachments: files,
    disableFileAccess: true,
    disableUrlAccess: true
  }).compile()
  mail.keepBcc = true
  return (await mail.build()).toString('base64url')
}
// The display name a mail client reads for one recipient of a sent draft: the header written by
// the same composer `draftMime` uses, read back by the parser that reads Gmail's copies (which
// decodes encoded words leniently). Null when it does not read back as that one recipient.
export async function deliveredName(name: string, address: string) {
  const raw = await new MailComposer({
    to: [{ name, address }],
    text: '',
    disableFileAccess: true,
    disableUrlAccess: true
  })
    .compile()
    .build()
  const parsed = await simpleParser(raw, {
    skipImageLinks: true,
    skipHtmlToText: true,
    skipTextToHtml: true
  })
  const to = Array.isArray(parsed.to) ? parsed.to : parsed.to ? [parsed.to] : []
  const values = to.flatMap((entry) => entry.value)
  return values.length === 1 && values[0]!.address ? values[0]!.name : null
}
// Each recipient a parsed header names, written as parseDraftAddresses reads it back: one
// recipient for one address whatever its name holds. mailparser's own `.text` leaves a quote in a
// name unescaped, so a name could read back as more recipients. Groups give their members.
const recipients = (value: EmailAddress): string[] => {
  if (value.group) return value.group.flatMap(recipients)
  const address = (value.address ?? '').replace(/[\x00-\x1f\x7f]/g, '')
  if (!address) return []
  const name = (value.name ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim()
  return [name ? `"${name.replace(/[\\"]/g, '\\$&')}" <${address}>` : address]
}
export async function parseDraftMime(raw: string, from: string) {
  if (raw.length > 40000000 || !/^[A-Za-z0-9_-]+={0,2}$/.test(raw))
    throw new AppError('invalid', 'The mail provider returned an oversized or invalid draft.')
  const parsed = await simpleParser(Buffer.from(raw, 'base64url'), {
    skipImageLinks: true,
    skipHtmlToText: true,
    skipTextToHtml: true
  })
  const files = parsed.attachments.map((file) => ({
    metadata: {
      id: randomUUID(),
      filename: (file.filename || 'attachment').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 255),
      mimeType: /^[\w.+-]+\/[\w.+-]+$/.test(file.contentType)
        ? file.contentType
        : 'application/octet-stream',
      size: file.content.length,
      sha256: createHash('sha256').update(file.content).digest('hex'),
      ...(file.contentDisposition === 'inline' || file.contentDisposition === 'attachment'
        ? { contentDisposition: file.contentDisposition }
        : {}),
      ...(file.contentId ? { contentId: file.contentId.trim().replace(/^<|>$/g, '').trim() } : {})
    } satisfies DraftFile,
    bytes: file.content
  }))
  if (files.reduce((size, file) => size + file.bytes.length, 0) > 20000000)
    throw new AppError(
      'invalid',
      'The remote draft exceeds the 20 MB attachment limit. Both local and Gmail versions remain unchanged.'
    )
  const field = (value: AddressObject | AddressObject[] | undefined) =>
    (Array.isArray(value) ? value : value ? [value] : []).flatMap((v) => v.value.flatMap(recipients)).join(', ')
  const actualFrom = parsed.from?.value
  if (!actualFrom || actualFrom.length !== 1 || !actualFrom[0]?.address)
    throw new AppError('invalid', 'Gmail returned an invalid From address.')
  return {
    fields: DraftFields.parse({
      from: actualFrom[0].address || from,
      ...(field(parsed.replyTo) ? { replyTo: field(parsed.replyTo) } : {}),
      to: field(parsed.to),
      cc: field(parsed.cc),
      bcc: field(parsed.bcc),
      subject: parsed.subject || '',
      html: cleanDraftHtml(parsed.html || ''),
      text: parsed.text || '',
      format: parsed.html ? 'rich' : 'plain',
      attachments: files.map((f) => f.metadata)
    }),
    files,
    messageId: parsed.messageId || '',
    inReplyTo: parsed.inReplyTo || '',
    references: Array.isArray(parsed.references) ? parsed.references.join(' ') : parsed.references || '',
    correlationId: identityHeader(parsed.headers, 'draft')
  }
}
export async function equivalentDraftMime(left: string, right: string, from: string) {
  const a = await parseDraftMime(left, from),
    b = await parseDraftMime(right, from)
  const key = (fields: DraftFields) =>
    JSON.stringify({
      ...fields,
      text: fields.text.replace(/\r\n/g, '\n').trim(),
      html: fields.html.trim(),
      attachments: fields.attachments.map(({ id: _id, ...file }) => file)
    })
  return key(a.fields) === key(b.fields)
}
// Gmail's own drafts adopted in one call, and the pages of Gmail's draft list read for them.
const ADOPT_LIMIT = 50
const ADOPT_PAGES = 5
export class Drafts {
  private lanes = new Map<string, Promise<unknown>>()
  constructor(
    private repo: MailRepository,
    private account: (id: string, write?: boolean) => Account,
    private provider: (signal: AbortSignal) => Gmail,
    private run: <T>(task: (signal: AbortSignal) => Promise<T>) => Promise<T>,
    private changed: (draft: Draft) => void
  ) {}
  get(accountId: string, id: string) {
    this.account(accountId)
    return this.repo.draft(accountId, id)
  }
  list(accountId: string) {
    this.account(accountId)
    return this.repo.drafts(accountId)
  }
  private save(draft: Draft) {
    const saved = this.repo.saveDraft(draft)
    this.changed(saved)
    return saved
  }
  create(input: Request<'createDraft'>, selectedQuote?: string, routed?: { account: Account; thread: Thread }) {
    const account = this.account(input.accountId)
    const fields: DraftFields = {
      from: account.email,
      to: '',
      cc: '',
      bcc: '',
      subject: '',
      text: '',
      html: '<p></p>',
      format: 'rich',
      attachments: []
    }
    let inReplyTo = '',
      references = '',
      threadId: string | null = null,
      sourceThreadId: string | null = null,
      sourceMessageId: string | null = null,
      originalsPending = false
    if (input.mode !== 'new') {
      // A routed reply/forward is main's explicit source snapshot. It has no provider thread
      // relationship in the destination mailbox, and stores no foreign local IDs there.
      const thread = routed?.thread ?? (input.threadId && this.repo.thread(account.id, input.threadId))
      if (!thread) throw new AppError('invalid', 'Open a cached conversation first.')
      const message = input.sourceMessageId
        ? thread.messages.find(
            (message) => message.id === input.sourceMessageId && !message.labels.includes('DRAFT')
          )
        : draftSourceMessage(thread)
      if (!message)
        throw new AppError(
          'invalid',
          'This conversation has no delivered message to reply to or forward.'
        )
      sourceThreadId = routed ? null : thread.id
      sourceMessageId = routed ? null : message.id
      originalsPending = !routed && (
        input.mode === 'forward'
          ? message.attachments.length > 0
          : quotedInlineFiles(message).length > 0)
      if (input.mode !== 'forward' && !message.rfcMessageId)
        throw new AppError('invalid', 'Refresh this conversation while connected before replying.')
      if (input.mode !== 'forward') {
        const recipients = replyAddresses(message, routed?.account ?? account, input.mode)
        fields.to = recipients.to
        fields.cc = recipients.cc
        threadId = routed ? null : thread.id
        inReplyTo = message.rfcMessageId || ''
        references = [message.references || message.inReplyTo, inReplyTo].filter(Boolean).join(' ')
      }
      fields.subject = replySubject(message.subject, input.mode)
      fields.text = `\n\n${message.from} wrote:\n${message.text
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n')}`
      const quote = message.text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\n/g, '<br>')
      // A given quote (a selection in the reader, or the quote a Volplane AI card shows) is quoted
      // instead, exactly as given; an empty one quotes nothing. A forward keeps its originals.
      if (selectedQuote === undefined)
        fields.html = `<p></p><blockquote>${message.html ? quoteHtml(message.html) : `<p>${quote}</p>`}</blockquote>`
      else {
        const quoted = selectedQuote
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/\n/g, '<br>')
        fields.html = selectedQuote ? `<p></p><blockquote><p>${quoted}</p></blockquote>` : '<p></p>'
        fields.text = selectedQuote
          ? `\n\n${selectedQuote
              .split('\n')
              .map((line) => `> ${line}`)
              .join('\n')}`
          : ''
        if (input.mode !== 'forward') originalsPending = false
      }
    }
    return this.save(
      Draft.parse({
        id: randomUUID(),
        accountId: account.id,
        mode: input.mode,
        threadId,
        sourceThreadId,
        sourceMessageId,
        originalsPending,
        inReplyTo,
        references,
        messageId: `<${randomUUID()}@volplane.local>`,
        revision: 0,
        fields,
        ...(input.mode === 'reply' || input.mode === 'replyAll' ? { made: fields } : {}),
        updatedAt: Date.now(),
        providerDraftId: null,
        providerMessageId: null,
        syncedRevision: null,
        state: 'local',
        error: null,
        recoveries: [],
        pending: null,
        baselineRaw: null
      })
    )
  }
  // Gmail's own drafts (written on the web, a phone or another app) join Drafts: each one Volplane
  // doesn't hold yet is read once and kept as a synced draft, editable and sendable like any other.
  // A draft Volplane wrote carries its correlation header and is never adopted twice (`check`
  // settles an interrupted upload). A synced draft unchanged here whose Gmail draft is gone (sent
  // or deleted elsewhere) leaves the list; anything edited here stays. At most `ADOPT_LIMIT` new
  // drafts a call, the newest first, as Gmail lists them.
  // One adoption at a time per account: a request while one runs gets that one's answer.
  private adopting = new Map<string, Promise<Draft[]>>()
  adoptGmail(accountId: string) {
    const running = this.adopting.get(accountId)
    if (running) return running
    const run = this.adoptOnce(accountId).finally(() => this.adopting.delete(accountId))
    this.adopting.set(accountId, run)
    return run
  }
  private async adoptOnce(accountId: string) {
    const account = this.account(accountId)
    // The drafts that may leave the list if Gmail's listing lacks them, as they were before it was
    // read: one saved or changed meanwhile is never taken for gone.
    const before = new Map(
      this.repo
        .drafts(accountId)
        .filter((draft) => draft.providerDraftId && draft.state === 'synced' && draft.revision === draft.syncedRevision && !draft.pending && !draft.sendId)
        .map((draft) => [draft.id, draft.version])
    )
    const gone = await this.run(async (signal) => {
      const gmail = this.provider(signal)
      const known = this.repo.draftProviderIds(accountId)
      const listed = new Set<string>()
      let pageToken: string | undefined,
        complete = true,
        adopted = 0
      for (let page = 0; ; page++) {
        if (page === ADOPT_PAGES) {
          complete = false
          break
        }
        const result = await gmail.listDrafts(pageToken)
        for (const item of result.drafts) listed.add(item.id)
        const missing = result.drafts.filter((item) => !known.has(item.id))
        for (let index = 0; index < missing.length && adopted < ADOPT_LIMIT;) {
          // Keep reads bounded by the remaining adoption allowance. Store in listing order,
          // so a faster old draft never takes a newer one's place in the limit.
          const chunk = missing.slice(index, index + Math.min(4, ADOPT_LIMIT - adopted))
          index += chunk.length
          const read = await mapConcurrent(chunk, 4, async (item) => {
            const remote = await gmail.getDraft(item.id)
            if (remote.message.labelIds?.some((label) => label === 'TRASH' || label === 'SPAM')) return null
            // An unreadable draft stays in Gmail; the rest are still adopted.
            try {
              const parsed = await parseDraftMime(remote.message.raw, account.email)
              return parsed.correlationId ? null : { remote, parsed }
            } catch {
              return null
            }
          })
          for (const value of read) {
            if (!value) continue
            const { remote, parsed } = value
            try {
              this.repo.adoptDraft(
                Draft.parse({
                  id: randomUUID(),
                  accountId,
                  mode: parsed.inReplyTo ? 'reply' : 'new',
                  threadId: remote.message.threadId,
                  sourceThreadId: null,
                  sourceMessageId: null,
                  originalsPending: false,
                  inReplyTo: parsed.inReplyTo,
                  references: parsed.references,
                  messageId: parsed.messageId || `<${randomUUID()}@volplane.local>`,
                  revision: 0,
                  fields: parsed.fields,
                  updatedAt: Date.now(),
                  providerDraftId: remote.id,
                  providerMessageId: remote.message.id,
                  syncedRevision: 0,
                  state: 'synced',
                  error: null,
                  recoveries: [],
                  pending: null,
                  baselineRaw: remote.message.raw
                }),
                parsed.files
              )
            } catch {
              continue
            }
            adopted++
          }
        }
        pageToken = result.nextPageToken
        if (!pageToken) break
      }
      return complete
        ? this.repo.drafts(accountId).filter((draft) => before.get(draft.id) === draft.version && !listed.has(draft.providerDraftId!))
        : []
    })
    // Each one the listing lacked is checked again in its own lane, after whatever it was doing,
    // and leaves the list only if it is still unchanged and Gmail says the draft no longer exists.
    await mapConcurrent(gone, 4, (draft) =>
      this.lane(accountId, draft.id, async (gmail) => {
        const current = this.repo.draft(accountId, draft.id)
        if (current.version !== draft.version || current.state !== 'synced' || !current.providerDraftId) return
        try {
          await gmail.getDraft(current.providerDraftId)
        } catch (error) {
          if (!(error instanceof GmailNotFound)) return
          // An edit saved while Gmail was asked (edits don't wait for the lane) keeps the draft.
          const latest = this.repo.draft(accountId, draft.id)
          if (latest.version !== draft.version || latest.state !== 'synced' || latest.revision !== latest.syncedRevision || latest.pending || latest.sendId)
            return
          this.save({ ...latest, state: 'discarded' })
        }
      }).catch(() => {})
    )
    return this.list(accountId)
  }
  edit(input: Request<'saveDraft'>) {
    const fields = normalizeDraftFields(input.fields, this.account(input.accountId))
    const saved = this.repo.editDraft(input.accountId, input.id, input.revision, fields)
    this.changed(saved)
    return saved
  }
  // Explicitly copying an AI draft to another account retains the original. Provider locators
  // never cross accounts; attachment bytes are re-imported under new local file identities.
  copy(source: Draft, accountId: string, files: Parameters<Drafts['addFiles']>[1]) {
    const account = this.account(accountId)
    const copied = this.save(Draft.parse({
      ...source, id: randomUUID(), accountId, threadId: null, sourceThreadId: null,
      sourceMessageId: null, signatureContentId: null, originalsPending: false,
      messageId: `<${randomUUID()}@volplane.local>`, revision: 0, version: 0, sendId: null,
      providerDraftId: null, providerMessageId: null, syncedRevision: null,
      state: 'local', error: null, recoveries: [], pending: null, baselineRaw: null,
      updatedAt: Date.now(), fields: { ...source.fields, from: account.email, attachments: [] }
    }))
    return files.length ? this.addFiles({ accountId, id: copied.id, revision: copied.revision }, files) : copied
  }
  addFiles(
    input: Request<'attachDraft'>,
    files: {
      filename: string
      mimeType: string
      bytes: Buffer
      contentId?: string
      contentDisposition?: 'inline' | 'attachment'
    }[]
  ) {
    const draft = this.get(input.accountId, input.id)
    if (draft.sendId || draft.state === 'sent')
      throw new AppError('busy', 'This draft is in Outbox or already sent.')
    if (draft.state === 'discarded' || draft.pending?.action === 'delete')
      throw new AppError('invalid', 'Draft was discarded or is being discarded.')
    if (draft.revision !== input.revision)
      throw new AppError(
        'busy',
        'The draft changed. Your file is not attached; try again on the current version.'
      )
    const total =
      draft.fields.attachments.reduce((size, f) => size + f.size, 0) +
      files.reduce((size, f) => size + f.bytes.length, 0)
    if (total > 20000000 || draft.fields.attachments.length + files.length > 30)
      throw new AppError(
        'invalid',
        'Attachments exceed the 20 MB or 30 file limit. The draft is unchanged.'
      )
    const imported = files.map((file) => ({
      metadata: {
        id: randomUUID(),
        filename: file.filename.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 255) || 'attachment',
        mimeType: /^[\w.+-]+\/[\w.+-]+$/.test(file.mimeType)
          ? file.mimeType
          : 'application/octet-stream',
        size: file.bytes.length,
        sha256: createHash('sha256').update(file.bytes).digest('hex'),
        contentDisposition: file.contentDisposition || (file.contentId ? 'inline' : 'attachment'),
        ...(file.contentId ? { contentId: file.contentId } : {})
      } satisfies DraftFile,
      bytes: file.bytes
    }))
    const saved = this.repo.addDraftFiles(input.accountId, input.id, imported, (current) => {
      current.fields.attachments.push(...imported.map((f) => f.metadata))
      current.revision++
      current.updatedAt = Date.now()
      if (!['conflict', 'uncertain', 'uploading'].includes(current.state)) current.state = 'local'
      return current
    })
    this.changed(saved)
    return saved
  }
  withSendLane<T>(accountId: string, id: string, task: (gmail: Gmail) => Promise<T>) {
    return this.lane(accountId, id, task)
  }
  private lane<T>(accountId: string, id: string, task: (gmail: Gmail) => Promise<T>) {
    this.account(accountId, true)
    const key = accountId + ':' + id
    const previous = this.lanes.get(key)
    const promise = (previous?.catch(() => {}) ?? Promise.resolve()).then(() =>
      this.run(async (signal) => {
        this.account(accountId, true)
        const current = this.repo.draft(accountId, id)
        if (current.sendId || current.state === 'sent')
          throw new AppError('busy', 'This draft is in Outbox or already sent.')
        const gmail = this.provider(signal),
          profile = await gmail.profile()
        if (
          profile.emailAddress.toLowerCase() !== this.account(accountId, true).email.toLowerCase()
        )
          throw new AppError(
            'unauthorized',
            'The connected mail identity changed. Reconnect this account.'
          )
        return task(gmail)
      })
    )
    this.lanes.set(key, promise)
    void promise
      .finally(() => {
        if (this.lanes.get(key) === promise) this.lanes.delete(key)
      })
      .catch(() => {})
    return promise
  }
  // Gmail answered 404 for this draft's copy: it was deleted elsewhere. Nothing of it is kept, so
  // the next Save to Gmail creates a copy instead of asking for the removed one for ever.
  private forgetRemote(draft: Draft) {
    draft.providerDraftId = null
    draft.providerMessageId = null
    draft.baselineRaw = null
    draft.syncedRevision = null
    draft.pending = null
    return draft
  }
  // A save that found the Gmail copy gone stops there: the draft is local, and saving again
  // deliberately puts a new copy in Gmail.
  private removedRemotely(accountId: string, id: string) {
    const latest = this.forgetRemote(this.get(accountId, id))
    if (latest.state === 'discarded') return this.save(latest)
    if (latest.state !== 'conflict') latest.state = 'local'
    latest.error = 'Gmail no longer has this draft: it was deleted or sent there. Save again to put it back.'
    return this.save(latest)
  }
  private async preserveRemote(
    draft: Draft,
    remote: { id: string; message: { id: string; raw: string } }
  ) {
    const parsed = await parseDraftMime(remote.message.raw, this.account(draft.accountId).email)
    const saved = this.repo.addDraftFiles(draft.accountId, draft.id, parsed.files, (current) => {
      current.recoveries.push({
        id: randomUUID(),
        kind: 'gmail',
        raw: remote.message.raw,
        createdAt: Date.now(),
        fields: parsed.fields,
        providerMessageId: remote.message.id
      })
      current.state = 'conflict'
      current.error = 'Gmail changed this draft. Both versions are preserved.'
      // The observed baseline advances only for deliberate resolution; upload stays blocked.
      current.baselineRaw = remote.message.raw
      current.providerMessageId = remote.message.id
      // Gmail edits stop an interrupted discard; it never deletes a version not yet reviewed.
      if (current.pending?.action === 'delete') current.pending = null
      return current
    })
    this.changed(saved)
    return saved
  }
  check(accountId: string, id: string) {
    return this.lane(accountId, id, async (gmail) => {
      const observed = this.get(accountId, id)
      if (observed.sendId || observed.state === 'sent')
        throw new AppError('busy', 'This draft is in Outbox or already sent.')
      if (observed.state === 'discarded') return observed
      if (
        observed.state === 'uncertain' &&
        !observed.providerDraftId &&
        observed.pending?.action === 'create'
      ) {
        let pageToken: string | undefined
        const matches: Awaited<ReturnType<Gmail['getDraft']>>[] = []
        do {
          const page = await gmail.listDrafts(pageToken)
          for (const item of page.drafts) {
            const remote = await gmail.getDraft(item.id)
            // A Gmail draft Volplane can't read (too large, no single From) is not the one it
            // uploaded, and never fails the check for the one that is.
            const parsed = await parseDraftMime(remote.message.raw, this.account(accountId).email).catch(() => null)
            // Gmail may replace RFC Message-ID even on create. This application
            // header is an observed correlation only, never an idempotency key.
            if (parsed?.correlationId === observed.id) matches.push(remote)
          }
          pageToken = page.nextPageToken
        } while (pageToken)
        if (matches.length !== 1) {
          const latest = this.get(accountId, id)
          if (matches.length) {
            latest.error = 'Multiple matching drafts found. No automatic retry was made.'
            return this.save(latest)
          }
          // The whole Drafts listing has no copy: the interrupted save never landed. The draft is
          // local again, so it can be saved, sent, scheduled or discarded; nothing is retried here.
          latest.pending = null
          if (latest.state === 'uncertain') latest.state = 'local'
          latest.error = 'Gmail has no copy of this draft. Save again deliberately.'
          return this.save(latest)
        }
        const remote = matches[0]!
        const same = await equivalentDraftMime(
          observed.pending.raw,
          remote.message.raw,
          this.account(accountId).email
        )
        const latest = this.get(accountId, id)
        latest.providerDraftId = remote.id
        latest.providerMessageId = remote.message.id
        if (!same) {
          this.save(latest)
          return this.preserveRemote(latest, remote)
        }
        latest.baselineRaw = remote.message.raw
        latest.syncedRevision = observed.pending.revision
        latest.pending = null
        latest.state =
          latest.state === 'conflict'
            ? 'conflict'
            : latest.revision === latest.syncedRevision
              ? 'synced'
              : 'local'
        latest.error = null
        return this.save(latest)
      }
      if (!observed.providerDraftId) return observed
      try {
        const remote = await gmail.getDraft(observed.providerDraftId)
        if (observed.state === 'uncertain' && observed.pending?.action === 'update') {
          if (
            await equivalentDraftMime(
              observed.pending.raw,
              remote.message.raw,
              this.account(accountId).email
            )
          ) {
            const latest = this.get(accountId, id)
            latest.baselineRaw = remote.message.raw
            latest.providerMessageId = remote.message.id
            latest.syncedRevision = observed.pending.revision
            latest.pending = null
            latest.state =
              latest.state === 'conflict'
                ? 'conflict'
                : latest.revision === latest.syncedRevision
                  ? 'synced'
                  : 'local'
            latest.error = null
            return this.save(latest)
          }
        }
        if (remote.message.raw !== observed.baselineRaw)
          return this.preserveRemote(observed, remote)
        if (observed.state === 'uncertain' && observed.pending?.action === 'delete') {
          // Gmail still has the unchanged draft: finish the interrupted discard, never undo it.
          await gmail.deleteDraft(observed.providerDraftId)
          const discarded = this.get(accountId, id)
          discarded.state = 'discarded'
          discarded.pending = null
          discarded.error = null
          return this.save(discarded)
        }
        const latest = this.get(accountId, id)
        if (latest.state === 'uncertain') {
          latest.pending = null
          latest.state = latest.revision === latest.syncedRevision ? 'synced' : 'local'
          latest.error = 'Gmail still has the previous version. Save again deliberately to retry.'
          return this.save(latest)
        }
        return latest
      } catch (error) {
        if (error instanceof GmailNotFound) {
          const latest = this.get(accountId, id)
          if (observed.pending?.action === 'delete') {
            latest.state = 'discarded'
            latest.pending = null
            latest.error = null
          } else {
            this.forgetRemote(latest)
            latest.state = 'conflict'
            latest.error = 'The remote draft was removed. Your local version is preserved.'
          }
          return this.save(latest)
        }
        throw error
      }
    }).catch((error) => {
      const draft = this.get(accountId, id)
      if (draft.sendId || draft.state === 'sent') throw error
      draft.error = publicError(error).message
      if (!['conflict', 'uncertain', 'discarded'].includes(draft.state)) draft.state = 'error'
      return this.save(draft)
    })
  }
  upload(accountId: string, id: string) {
    return this.lane(accountId, id, async (gmail) => {
      let draft = this.get(accountId, id)
      if (draft.sendId || draft.state === 'sent')
        throw new AppError('busy', 'This draft is in Outbox or already sent.')
      if (draft.state === 'discarded') return draft
      if (['uncertain', 'conflict'].includes(draft.state))
        throw new AppError('invalid', draft.error || 'Resolve this draft before saving to Gmail.')
      normalizeDraftFields(draft.fields, this.account(accountId, true))
      const revision = draft.revision
      const raw = await draftMime(draft, this.repo)
      if (Buffer.from(raw, 'base64url').length > 35000000)
        throw new AppError('invalid', 'The encoded draft exceeds the Gmail size limit.')
      if (draft.providerDraftId) {
        let remote: Awaited<ReturnType<Gmail['getDraft']>>
        try {
          remote = await gmail.getDraft(draft.providerDraftId)
        } catch (error) {
          if (!(error instanceof GmailNotFound)) throw error
          return this.removedRemotely(accountId, id)
        }
        if (remote.message.raw !== draft.baselineRaw) return this.preserveRemote(draft, remote)
        // Retain preflight version: GET then PUT is not an atomic Gmail compare-and-swap. Only the
        // copy this upload replaces is kept: each holds the whole draft again, attachments
        // included, so keeping one for every Save to Gmail grew a draft without bound.
        const parsed = await parseDraftMime(remote.message.raw, this.account(accountId).email)
        let replaced: string[] = []
        this.repo.addDraftFiles(accountId, id, parsed.files, (current) => {
          replaced = current.recoveries
            .filter((recovery) => recovery.kind === 'baseline')
            .flatMap((recovery) => recovery.fields.attachments.map((file) => file.id))
          current.recoveries = current.recoveries.filter((recovery) => recovery.kind !== 'baseline')
          current.recoveries.push({
            id: randomUUID(),
            kind: 'baseline',
            raw: remote.message.raw,
            createdAt: Date.now(),
            fields: parsed.fields,
            providerMessageId: remote.message.id
          })
          return current
        })
        if (replaced.length) this.repo.dropDraftFiles(accountId, id, replaced)
      }
      const uploading = this.get(accountId, id)
      // A discard that landed while the MIME was built wins before anything reaches Gmail.
      if (uploading.state === 'conflict' || uploading.state === 'discarded') return uploading
      uploading.state = 'uploading'
      uploading.error = null
      uploading.pending = { revision, raw, action: draft.providerDraftId ? 'update' : 'create' }
      this.save(uploading)
      try {
        const response = draft.providerDraftId
          ? await gmail.updateDraft(draft.providerDraftId, raw, draft.threadId)
          : await gmail.createDraft(raw, draft.threadId)
        const current = this.get(accountId, id)
        if (current.state === 'discarded') {
          // The discard won while Gmail was saving: delete the draft this upload left there.
          await gmail.deleteDraft(response.id)
          current.pending = null
          return this.save(current)
        }
        current.providerDraftId = response.id
        current.providerMessageId = response.message.id
        // Persist the confirmed IDs before an optional read fails or the process exits.
        current.syncedRevision = revision
        current.baselineRaw = raw
        current.pending = null
        current.state =
          current.state === 'conflict'
            ? 'conflict'
            : current.revision === revision
              ? 'synced'
              : 'local'
        this.save(current)
        const remote = await gmail.getDraft(response.id)
        const expected = await parseDraftMime(raw, this.account(accountId).email),
          observed = await parseDraftMime(remote.message.raw, this.account(accountId).email)
        const key = (fields: DraftFields) =>
          JSON.stringify({
            ...fields,
            text: fields.text.replace(/\r\n/g, '\n').trim(),
            html: fields.html.trim(),
            attachments: fields.attachments.map(({ id: _id, ...file }) => file)
          })
        const latest = this.get(accountId, id)
        if (key(expected.fields) !== key(observed.fields))
          return this.preserveRemote(latest, remote)
        latest.baselineRaw = remote.message.raw
        latest.providerMessageId = remote.message.id
        latest.error = null
        return this.save(latest)
      } catch (error) {
        const latest = this.get(accountId, id)
        if (latest.state === 'discarded') return latest
        // An upload that ended before Gmail had the whole draft changed nothing there.
        if (error instanceof GmailNotSubmitted) latest.pending = null
        // Gmail deleted the copy between the preflight read and the write.
        if (error instanceof GmailMutationRejected && error.status === 404 && draft.providerDraftId)
          return this.removedRemotely(accountId, id)
        // A save Gmail refused wrote nothing: an error to save again, never an uncertain result.
        if (error instanceof GmailMutationRejected) latest.pending = null
        latest.state =
          publicError(error).code === 'uncertain' || latest.pending ? 'uncertain' : 'error'
        latest.error = publicError(error).message
        return this.save(latest)
      }
    }).catch((error) => {
      const draft = this.get(accountId, id)
      if (draft.sendId || draft.state === 'sent') throw error
      if (draft.state === 'discarded') return draft
      draft.error = publicError(error).message
      if (!['conflict', 'uncertain'].includes(draft.state)) draft.state = 'error'
      return this.save(draft)
    })
  }
  resolve(input: Request<'resolveDraft'>) {
    const draft = this.get(input.accountId, input.id)
    if (draft.sendId || draft.state === 'sent')
      throw new AppError('busy', 'This draft is in Outbox or already sent.')
    if (
      draft.revision !== input.revision ||
      draft.version !== input.version ||
      draft.state !== 'conflict'
    )
      throw new AppError('busy', 'Draft changed. Review the current versions.')
    const selected = input.recoveryId && draft.recoveries.find((r) => r.id === input.recoveryId)
    if (input.recoveryId && !selected)
      throw new AppError('invalid', 'Recovered version unavailable.')
    // Deliberate selection; retain every alternate version in the recovery history.
    draft.recoveries.push({
      id: randomUUID(),
      kind: 'window',
      raw: null,
      createdAt: Date.now(),
      fields: draft.fields,
      providerMessageId: null
    })
    if (selected) draft.fields = selected.fields
    draft.revision++
    draft.state = 'local'
    draft.error = null
    draft.updatedAt = Date.now()
    return this.save(draft)
  }
  discard(input: Request<'discardDraft'>) {
    const draft = this.get(input.accountId, input.id)
    if (draft.sendId || draft.state === 'sent')
      throw new AppError('busy', 'Undo the delayed send before discarding.')
    if (draft.state === 'discarded') return Promise.resolve(draft)
    if (draft.revision !== input.revision)
      throw new AppError('busy', 'Draft changed. Review it before discarding.')
    if (draft.state === 'uncertain')
      throw new AppError('busy', 'Check the interrupted Gmail save before discarding.')
    // A queued upload stops at its commit point, but one already writing to Gmail
    // finishes first so the draft it leaves there is deleted below, not orphaned.
    const writing =
      draft.state === 'uploading' ||
      (!!draft.pending && this.lanes.has(input.accountId + ':' + input.id))
    if (!draft.providerDraftId && !writing) {
      draft.state = 'discarded'
      draft.error = null
      return Promise.resolve(this.save(draft))
    }
    return this.lane(input.accountId, input.id, async (gmail) => {
      const current = this.get(input.accountId, input.id)
      if (current.state === 'discarded') return current
      if (current.revision !== input.revision)
        throw new AppError('busy', 'Draft changed. Review it before discarding.')
      if (current.state === 'uncertain' || current.state === 'uploading')
        throw new AppError('busy', 'Check the interrupted Gmail save before discarding.')
      if (!current.providerDraftId) {
        current.state = 'discarded'
        current.error = null
        return this.save(current)
      }
      // Deleted elsewhere already: the discard has nothing left to remove in Gmail.
      const gone = () => {
        const latest = this.forgetRemote(this.get(input.accountId, input.id))
        latest.state = 'discarded'
        latest.error = null
        return this.save(latest)
      }
      let remote: Awaited<ReturnType<Gmail['getDraft']>>
      try {
        remote = await gmail.getDraft(current.providerDraftId)
      } catch (error) {
        if (!(error instanceof GmailNotFound)) throw error
        const latest = this.get(input.accountId, input.id)
        if (latest.revision !== input.revision)
          throw new AppError('busy', 'Draft changed. Review it before discarding.')
        return gone()
      }
      if (remote.message.raw !== current.baselineRaw) return this.preserveRemote(current, remote)
      const ready = this.get(input.accountId, input.id)
      if (ready.revision !== input.revision || ready.state === 'conflict')
        throw new AppError('busy', 'Draft changed. Review it before discarding.')
      ready.state = 'uploading'
      ready.pending = { revision: current.revision, raw: '', action: 'delete' }
      this.save(ready)
      try {
        await gmail.deleteDraft(current.providerDraftId!)
        const latest = this.get(input.accountId, input.id)
        latest.pending = null
        latest.state = 'discarded'
        latest.error = null
        return this.save(latest)
      } catch (error) {
        if (error instanceof GmailMutationRejected && error.status === 404) return gone()
        const latest = this.get(input.accountId, input.id)
        latest.state = 'uncertain'
        latest.error = publicError(error).message
        return this.save(latest)
      }
    })
  }
}

import { createHash, randomUUID } from 'node:crypto'
import { simpleParser } from 'mailparser'
import { SendOperation, type SendView, sendView } from '../../shared/sends'
import { draftView, type DraftView } from '../../shared/drafts'
import type { Account, Request } from '../../shared/contracts'
import type { MailRepository } from '../../data/repository'
import type { MailProvider as Gmail } from './provider'
import {
  draftAddresses,
  draftMime,
  draftSendBody,
  IDENTITY_HEADERS,
  identityHeader,
  normalizeDraftFields,
  parseDraftMime
} from './drafts'
import { AppError, GmailMutationRejected, GmailNotFound, GmailNotSubmitted, publicError } from '../errors'
import { MailOperations } from './operations'
import { unresolvedContent } from './workflow'
import type { Schedule } from '../../shared/schedules'
import { AiMailAuthorization } from '../../shared/ai'
import { aiAuthorizationValid } from '../ai/accounts'

export type ScheduledSendGuard = {
  prepare: (gmail: Gmail, operation: SendOperation) => Promise<void>
  handoff: (operation: SendOperation) => Schedule
}
export const UNDO_SEND_MS = 10000
// Sending has a stricter comparison than draft conflict detection. Gmail may
// rewrite transport Date and Message-ID; neither change authorizes ignoring
// reply headers, recipients, send correlation, or any decoded content bytes.
export async function sendMimeIdentity(raw: string) {
  if (raw.length > 40000000 || !/^[A-Za-z0-9_-]+={0,2}$/.test(raw))
    throw new AppError('invalid', 'Invalid send MIME.')
  const parsed = await simpleParser(Buffer.from(raw, 'base64url'), {
    skipImageLinks: true,
    skipHtmlToText: true,
    skipTextToHtml: true
  })
  for (const names of [
    ['from'],
    ['to'],
    ['cc'],
    ['bcc'],
    ['reply-to'],
    ['subject'],
    ['message-id'],
    ['in-reply-to'],
    ['references'],
    IDENTITY_HEADERS.send,
    IDENTITY_HEADERS.draft
  ] as const)
    if (parsed.headerLines.filter((line) => (names as readonly string[]).includes(line.key)).length > 1)
      throw new AppError('invalid', 'Duplicate send identity header.')
  const addresses = (value: typeof parsed.to) =>
    (Array.isArray(value) ? value : value ? [value] : []).flatMap((entry) =>
      entry.value.map((address) => ({
        address: address.address?.toLowerCase() || '',
        name: address.name || ''
      }))
    )
  const text = (value: string) => value.replace(/\r\n/g, '\n')
  const sendId = identityHeader(parsed.headers, 'send')
  const draftId = identityHeader(parsed.headers, 'draft')
  const cids = parsed.attachments
    .map((file) => (file.contentId || '').trim().replace(/^<|>$/g, '').trim())
    .filter(Boolean)
  if (new Set(cids).size !== cids.length)
    throw new AppError('invalid', 'Duplicate inline resource identity.')
  return {
    messageId: parsed.messageId || '',
    sendId: typeof sendId === 'string' ? sendId : '',
    draftId: typeof draftId === 'string' ? draftId : '',
    identity: JSON.stringify({
      from: addresses(parsed.from),
      to: addresses(parsed.to),
      cc: addresses(parsed.cc),
      bcc: addresses(parsed.bcc),
      replyTo: addresses(parsed.replyTo),
      subject: parsed.subject || '',
      inReplyTo: parsed.inReplyTo || '',
      references:
        typeof parsed.references === 'string' ? [parsed.references] : parsed.references || [],
      text: text(parsed.text || ''),
      html: text(parsed.html || ''),
      files: parsed.attachments.map((file) => ({
        name: file.filename || '',
        type: file.contentType,
        disposition: file.contentDisposition,
        cid: (file.contentId || '').trim().replace(/^<|>$/g, '').trim(),
        bytes: file.content.length,
        sha256: createHash('sha256').update(file.content).digest('hex')
      }))
    })
  }
}
export class Sends {
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private lanes = new Set<string>()
  private stopped = false
  private generation = 0
  constructor(
    private repo: MailRepository,
    private account: (id: string, write?: boolean) => Account,
    private run: <T>(task: (gmail: Gmail) => Promise<T>) => Promise<T>,
    private changed: (draft: DraftView) => void,
    private draftLane: <T>(
      accountId: string,
      draftId: string,
      task: (gmail: Gmail) => Promise<T>
    ) => Promise<T>,
    private scheduleGuard?: ScheduledSendGuard,
    private fixedAccountId?: string
  ) {}
  private get(accountId: string, id: string) {
    this.account(accountId)
    const operation = this.repo.send(accountId, id)
    if (!operation) throw new AppError('invalid', 'Send unavailable.')
    return operation
  }
  list(accountId: string): SendView[] {
    this.account(accountId)
    return this.repo.sends(accountId).map((operation) => ({
      ...sendView(operation),
      paused:
        operation.state === 'delayed' &&
        (this.stopped || (!this.timers.has(operation.id) && !this.lanes.has(operation.id)))
    }))
  }
  view(accountId: string, id: string): SendView {
    const operation = this.get(accountId, id)
    return { ...sendView(operation), paused: operation.state === 'delayed' &&
      (this.stopped || (!this.timers.has(operation.id) && !this.lanes.has(operation.id))) }
  }
  recover(accountId: string) {
    for (const operation of this.repo.sends(accountId)) {
      if (operation.state === 'delayed') {
        this.cancel(accountId, operation.id)
      } else if (operation.state === 'submitting') {
        operation.state = 'uncertain'
        operation.priorUncertain = true
        if (operation.history.at(-1)?.state === 'submitting')
          operation.history.at(-1)!.state = 'uncertain'
        operation.error = 'Submission interrupted. Check Gmail before any deliberate retry.'
        this.repo.saveSend(operation)
      }
      if (operation.archive === 'pending' && operation.state === 'accepted') {
        operation.archive = 'uncertain'
        operation.archiveError =
          'Archive interrupted. Check Mail actions; the message was already sent.'
        this.repo.saveSend(operation)
      }
    }
  }
  private async identity(gmail: Gmail, accountId: string, from: string) {
    const account = this.account(accountId, true)
    const profile = await gmail.profile()
    if (profile.emailAddress.toLowerCase() !== account.email.toLowerCase())
      throw new AppError('unauthorized', 'The mail identity changed. Reconnect this account.')
    const identities = await gmail.sendAs()
    const selected = identities.find(
      (value) =>
        value.sendAsEmail.toLowerCase() === from.toLowerCase() &&
        (value.isPrimary || value.verificationStatus === 'accepted')
    )
    if (!selected || from.toLowerCase() !== account.email.toLowerCase())
      throw new AppError('unauthorized', 'This From address is not approved in Gmail.')
    if (selected.replyToAddress) draftAddresses(selected.replyToAddress)
    return selected.replyToAddress || ''
  }
  private authorize(accountId: string, authorization?: AiMailAuthorization) {
    if (authorization && (!authorization.accountIds.includes(accountId) || !aiAuthorizationValid(this.repo, authorization)))
      throw new AppError('unauthorized', 'The AI or account settings changed. Review the message and send it again deliberately.')
  }
  async queue(input: Request<'queueSend'>, schedule?: { id: string; generation: number }, aiAuthorization?: AiMailAuthorization) {
    const authorization = aiAuthorization ? AiMailAuthorization.parse(aiAuthorization) : undefined
    this.authorize(input.accountId, authorization)
    if (this.stopped || this.lanes.has(input.id))
      throw new AppError('busy', 'A send is already being prepared.')
    this.lanes.add(input.id)
    const generation = this.generation
    try {
      return await this.draftLane(input.accountId, input.id, async (gmail) => {
        const draft = this.repo.draft(input.accountId, input.id)
        if (
          draft.originalsPending ||
          draft.sendId ||
          draft.revision !== input.revision ||
          draft.version !== input.version ||
          !['local', 'synced', 'error'].includes(draft.state) ||
          draft.pending
        )
          throw new AppError('busy', 'Draft changed. Review it before sending.')
        const fields = normalizeDraftFields(draft.fields, this.account(input.accountId, true))
        const unresolved = unresolvedContent({
          subject: fields.subject,
          ...(await draftSendBody(fields))
        })
        if (unresolved.length)
          throw new AppError(
            'invalid',
            `Resolve snippet variables before sending: ${unresolved.join(', ')}.`
          )
        const seen = new Set<string>()
        for (const key of ['to', 'cc', 'bcc'] as const)
          fields[key] = draftAddresses(fields[key])
            .filter((value) => {
              const id = value.address.toLowerCase()
              if (seen.has(id)) return false
              seen.add(id)
              return true
            })
            .map((value) =>
              value.name ? `"${value.name.replace(/"/g, '')}" <${value.address}>` : value.address
            )
            .join(', ')
        if (!seen.size) throw new AppError('invalid', 'Add at least one recipient.')
        const replyTo = await this.identity(gmail, input.accountId, fields.from)
        fields.replyTo = replyTo
        // Existing Gmail drafts are compared before sending; never delete an externally edited version.
        // A 404 means the Gmail copy was deleted or already sent there, so this send stops (a timer's
        // too). The draft forgets that copy, and sending it again is the user's deliberate choice.
        const remoteDraft = draft.providerDraftId
          ? await gmail.getDraft(draft.providerDraftId).catch((error: unknown) => {
              if (!(error instanceof GmailNotFound)) throw error
              const message =
                'Gmail no longer has this draft: it was deleted or sent there. Check Gmail before sending it again.'
              const latest = this.repo.draft(input.accountId, input.id)
              if (latest.revision === draft.revision && latest.version === draft.version && !latest.sendId) {
                latest.providerDraftId = null
                latest.providerMessageId = null
                latest.baselineRaw = null
                latest.syncedRevision = null
                latest.state = 'local'
                latest.error = message
                this.changed(draftView(this.repo.saveDraft(latest)))
              }
              throw new AppError('busy', message)
            })
          : null
        if (remoteDraft && remoteDraft.message.raw !== draft.baselineRaw)
          throw new AppError(
            'busy',
            'Gmail changed the draft. Check Gmail and resolve it before sending.'
          )
        const id = randomUUID(),
          messageId = `<${randomUUID()}@volplane.local>`,
          now = Date.now()
        const raw = await draftMime({ ...draft, fields }, this.repo, {
          messageId,
          replyTo,
          sendId: id,
          date: new Date(now)
        })
        // A conservative product cap below Gmail's 35 MiB media limit, including base64 expansion.
        if (raw.length > 40000000 || Buffer.from(raw, 'base64url').length > 30000000)
          throw new AppError('invalid', 'This message exceeds Volplane’s encoded message size limit.')
        if (this.stopped || generation !== this.generation)
          throw new AppError('cancelled', 'Volplane is closing. The draft remains saved.')
        const operation = SendOperation.parse({
          id,
          accountId: input.accountId,
          ...(authorization ? { aiAuthorization: authorization } : {}),
          draftId: draft.id,
          scheduleId: schedule?.id ?? null,
          scheduleGeneration: schedule?.generation ?? null,
          revision: draft.revision,
          messageId,
          raw,
          sha256: createHash('sha256').update(raw).digest('hex'),
          subject: fields.subject,
          to: fields.to || fields.cc || 'Bcc recipients',
          createdAt: now,
          deadline: Date.now() + UNDO_SEND_MS,
          state: 'delayed',
          attempts: 0,
          attemptedAt: null,
          checkedAt: null,
          providerMessageId: null,
          providerThreadId: null,
          threadId: draft.threadId,
          archive: input.archive && draft.threadId ? 'pending' : 'none',
          archiveOperationId: null,
          archiveMessageIds: draft.threadId
            ? this.repo
                .thread(input.accountId, draft.threadId)
                ?.messages.filter((message) => !message.labels.includes('DRAFT'))
                .map((message) => message.id) || []
            : [],
          draftCleanup: remoteDraft ? 'pending' : 'none',
          error: null,
          archiveError: null,
          cleanupError: null
        })
        this.authorize(input.accountId, authorization)
        this.changed(draftView(this.repo.freezeSend(operation, input.version)))
        this.arm(operation)
        return sendView(operation)
      })
    } finally {
      this.lanes.delete(input.id)
    }
  }
  private arm(operation: SendOperation) {
    const timer = setTimeout(
      () => {
        this.timers.delete(operation.id)
        void this.submit(operation.accountId, operation.id).catch(() => {})
      },
      Math.max(0, operation.deadline - Date.now())
    )
    this.timers.set(operation.id, timer)
  }
  cancel(accountId: string, id: string) {
    const operation = this.get(accountId, id)
    if (!['delayed', 'failed'].includes(operation.state))
      throw new AppError('invalid', 'Undo has expired. A submitted message cannot be recalled.')
    clearTimeout(this.timers.get(id))
    this.timers.delete(id)
    if (operation.priorUncertain || (operation.state === 'delayed' && operation.attempts > 0)) {
      operation.priorUncertain = true
      operation.state = 'uncertain'
      operation.error = 'Retry cancelled. The earlier submission remains uncertain; check Gmail.'
      this.repo.saveSend(operation)
      return sendView(operation)
    }
    operation.state = 'cancelled'
    operation.error = 'Not submitted. The draft is ready to edit.'
    operation.archive = 'none'
    operation.draftCleanup = 'none'
    this.changed(draftView(this.repo.finishSend(operation, false)))
    return sendView(operation)
  }
  private async submit(accountId: string, id: string) {
    if (this.stopped || this.lanes.has(id)) return
    this.lanes.add(id)
    const generation = this.generation
    let began = false
    try {
      await this.run(async (gmail) => {
        const operation = this.get(accountId, id)
        if (operation.state !== 'delayed') return
        this.authorize(accountId, operation.aiAuthorization)
        if (createHash('sha256').update(operation.raw).digest('hex') !== operation.sha256)
          throw new AppError('invalid', 'The immutable send record failed its integrity check.')
        const frozen = await parseDraftMime(operation.raw, this.account(accountId).email)
        const replyTo = await this.identity(gmail, accountId, frozen.fields.from)
        if ((frozen.fields.replyTo || '') !== replyTo)
          throw new AppError(
            'unauthorized',
            'Gmail Reply-To changed. Cancel this send and review the draft.'
          )
        // A scheduled send's timer was handed over with its first attempt (one transaction,
        // `beginSend`). A later attempt is the user's own Retry in Outbox, not the timer's, so the
        // timer's checks (still queued, no reply yet) no longer decide it.
        const timed = !!operation.scheduleId && operation.attempts === 0
        if (timed) {
          if (!this.scheduleGuard) throw new AppError('invalid', 'Scheduled send owner unavailable.')
          await this.scheduleGuard.prepare(gmail, operation)
        }
        const response = await gmail.sendMessage(operation.raw, operation.threadId, () => {
          const latest = this.get(accountId, id)
          this.authorize(accountId, latest.aiAuthorization)
          if (
            this.stopped ||
            generation !== this.generation ||
            latest.state !== 'delayed' ||
            Date.now() < latest.deadline
          )
            throw new AppError('cancelled', 'Sending cancelled before submission.')
          const schedule = timed ? this.scheduleGuard!.handoff(latest) : undefined
          latest.state = 'submitting'
          latest.attemptedAt = Date.now()
          latest.attempts++
          latest.history.push({
            startedAt: latest.attemptedAt,
            state: 'submitting',
            error: null,
            providerMessageId: null,
            providerThreadId: null
          })
          latest.error = null
          this.repo.beginSend(latest, schedule) // One FULL transaction owns timer handoff and submission before actual fetch.
          began = true
        })
        const latest = this.get(accountId, id)
        latest.providerMessageId = response.id
        latest.providerThreadId = response.threadId
        if (latest.history.at(-1)) {
          latest.history.at(-1)!.providerMessageId = response.id
          latest.history.at(-1)!.providerThreadId = response.threadId
        }
        latest.state = 'uncertain'
        latest.priorUncertain = true
        if (latest.history.at(-1)) latest.history.at(-1)!.state = 'uncertain'
        latest.error = 'Gmail accepted the request. Verifying Sent…'
        this.repo.saveSend(latest)
        await this.reconcileWith(gmail, latest)
      })
    } catch (error) {
      const operation = this.get(accountId, id)
      if (operation.state === 'accepted' || operation.state === 'cancelled') return
      // Gmail refused it, access had expired, or the upload ended before Gmail had the whole
      // message: this attempt sent nothing.
      const refused =
        error instanceof GmailMutationRejected ||
        error instanceof GmailNotSubmitted ||
        publicError(error).code === 'expired'
      operation.state = operation.priorUncertain || (began && !refused) ? 'uncertain' : 'failed'
      if (operation.state === 'uncertain') operation.priorUncertain = true
      if (began && operation.history.at(-1)) {
        operation.history.at(-1)!.state = refused ? 'rejected' : 'uncertain'
        operation.history.at(-1)!.error = publicError(error).message
      }
      operation.error =
        operation.state === 'uncertain'
          ? 'Delivery is uncertain. Check Gmail before a deliberate retry.'
          : publicError(error).message
      this.repo.saveSend(operation)
    } finally {
      this.lanes.delete(id)
    }
  }
  async reconcile(accountId: string, id: string) {
    if (this.lanes.has(id)) throw new AppError('busy', 'Wait for the current send check.')
    this.lanes.add(id)
    try {
      return await this.run((gmail) => this.reconcileWith(gmail, this.get(accountId, id)))
    } finally {
      this.lanes.delete(id)
    }
  }
  private async reconcileWith(gmail: Gmail, operation: SendOperation): Promise<SendView> {
    if (!['uncertain', 'accepted'].includes(operation.state)) return sendView(operation)
    if (createHash('sha256').update(operation.raw).digest('hex') !== operation.sha256)
      throw new AppError('invalid', 'The immutable send record failed its integrity check.')
    await this.identity(gmail, operation.accountId, this.account(operation.accountId).email)
    let token: string | undefined,
      pages = 0
    const responseIds = new Set(
      operation.history.flatMap((attempt) =>
        attempt.providerMessageId ? [attempt.providerMessageId] : []
      )
    )
    const knownIds = new Set(responseIds)
    if (operation.providerMessageId) knownIds.add(operation.providerMessageId)
    const candidates = new Set<string>(knownIds)
    do {
      const page = await gmail.search(`in:anywhere rfc822msgid:${operation.messageId}`, token, true)
      page.messages.forEach((value) => candidates.add(value.id))
      token = page.nextPageToken
      if (++pages >= 3 && token)
        throw new AppError('busy', 'The bounded RFC check is incomplete. No retry was made.')
    } while (token)
    const expected = await sendMimeIdentity(operation.raw)
    if (
      expected.sendId !== operation.id ||
      expected.draftId !== operation.draftId ||
      expected.messageId !== operation.messageId
    )
      throw new AppError('invalid', 'The immutable send identity does not match its journal.')
    const starts = operation.history.map((attempt) => attempt.startedAt)
    if (!starts.length && operation.attemptedAt) starts.push(operation.attemptedAt)
    const matches: {
      id: string
      threadId: string
      messageId: string
      basis: 'returned-id' | 'rfc822msgid' | 'send-marker'
    }[] = []
    let conflict = false,
      inspectedBytes = 0
    const inspect = async (id: string) => {
      if (candidates.size > 60)
        throw new AppError(
          'busy',
          'The bounded Sent check has too many candidates. No retry was made.'
        )
      let message: Awaited<ReturnType<Gmail['rawMessage']>>
      try {
        message = await gmail.rawMessage(id)
      } catch (error) {
        // A returned ID may have been deleted since. It is no longer evidence; still inspect the
        // independently found MIME.
        if (knownIds.has(id) && error instanceof GmailNotFound && error.resource === 'message') return
        throw error
      }
      inspectedBytes += message.raw.length
      if (inspectedBytes > 80000000)
        throw new AppError(
          'busy',
          'The bounded Sent check exceeded its byte limit. No retry was made.'
        )
      const parsed = await sendMimeIdentity(message.raw)
      const receivedAt = Number(message.internalDate)
      if (
        message.labelIds.includes('SENT') &&
        Number.isSafeInteger(receivedAt) &&
        starts.some((start) => receivedAt >= start - 120000 && receivedAt <= start + 120000) &&
        (!operation.threadId || message.threadId === operation.threadId) &&
        /^<[^\s<>]+@[^\s<>]+>$/.test(parsed.messageId) &&
        parsed.sendId === operation.id &&
        parsed.draftId === operation.draftId &&
        expected.identity === parsed.identity
      )
        matches.push({
          ...message,
          messageId: parsed.messageId,
          basis: responseIds.has(id)
            ? 'returned-id'
            : parsed.messageId === operation.messageId
              ? 'rfc822msgid'
              : 'send-marker'
        })
      else if (knownIds.has(id) || parsed.sendId === operation.id) conflict = true
    }
    for (const id of candidates) await inspect(id)
    // An uncertain response may leave no provider ID and Gmail may rewrite the
    // client RFC ID. A bounded read of recent Sent is a positive-match fallback,
    // never a proof of absence or a general idempotency guarantee.
    let truncated = false
    if (!matches.length && !knownIds.size && starts.length) {
      token = undefined
      for (let page = 0; page < 3; page++) {
        const recent = await gmail.sentCandidates(
          Math.min(...starts) - 120000,
          Math.max(...starts) + 120000,
          token
        )
        for (const message of recent.messages)
          if (!candidates.has(message.id)) {
            candidates.add(message.id)
            await inspect(message.id)
          }
        if (!recent.nextPageToken) break
        token = recent.nextPageToken
        if (page === 2) truncated = true
      }
    }
    operation.checkedAt = Date.now()
    operation.matchingMessageIds = matches.map((message) => message.id)
    operation.identityConflict = conflict
    const unresolvedAttempts = Math.max(
      operation.history.filter((attempt) => attempt.state !== 'rejected').length,
      operation.attempts -
        operation.history.filter((attempt) => attempt.state === 'rejected').length
    )
    if (conflict || truncated || matches.length !== 1 || unresolvedAttempts > 1) {
      if (conflict || matches.length > 1 || unresolvedAttempts > 1) operation.state = 'uncertain'
      operation.error = conflict
        ? 'Sent identity evidence conflicts with this message. Delivery remains uncertain; no automatic retry was made.'
        : truncated
          ? 'The bounded Sent check is incomplete. Delivery remains uncertain; no automatic retry was made.'
          : matches.length
            ? matches.length > 1
              ? 'Multiple Sent matches found. No automatic retry was made.'
              : 'One Sent message is confirmed; another attempted submission remains uncertain. No automatic retry was made.'
            : 'No matching Sent message found yet. Delivery remains uncertain; search may be delayed.'
      this.repo.saveSend(operation)
      return sendView(operation)
    }
    operation.providerMessageId = matches[0]!.id
    operation.providerThreadId = matches[0]!.threadId
    operation.providerRfcMessageId = matches[0]!.messageId
    operation.confirmation = matches[0]!.basis
    const acceptedAttempt =
      operation.history.find((attempt) => attempt.providerMessageId === matches[0]!.id) ||
      operation.history.find((attempt) => attempt.state !== 'rejected')
    if (acceptedAttempt) acceptedAttempt.state = 'accepted'
    operation.state = 'accepted'
    operation.error = null
    this.changed(draftView(this.repo.finishSend(operation, true)))
    // Sender confirmation is distinct from destination receipt and later bounce reports.
    if (operation.archive === 'pending') {
      try {
        const owner = new MailOperations(this.repo, gmail, operation.accountId, () => {})
        const action = await owner.prepare(
          [operation.threadId!],
          'archive',
          undefined,
          operation.archiveMessageIds
        )
        operation.archiveOperationId = action.id
        this.repo.saveSend(operation)
        const result = await owner.execute(action.id)
        operation.archive = result.items.every((item) =>
          ['confirmed', 'reconciled'].includes(item.state)
        )
          ? 'confirmed'
          : 'uncertain'
        operation.archiveError =
          operation.archive === 'confirmed'
            ? null
            : 'Sent. Archive was not fully confirmed; check Mail actions.'
      } catch (error) {
        operation.archive = 'failed'
        operation.archiveError = `Sent. ${publicError(error).message}`
      }
      this.repo.saveSend(operation)
    }
    if (operation.draftCleanup === 'pending') {
      const draft = this.repo.draft(operation.accountId, operation.draftId)
      try {
        if (
          draft.providerDraftId &&
          (await gmail.getDraft(draft.providerDraftId)).message.raw === draft.baselineRaw
        ) {
          await gmail.deleteDraft(draft.providerDraftId)
          operation.draftCleanup = 'confirmed'
        } else throw new AppError('busy', 'The remote draft changed and was preserved.')
      } catch {
        operation.draftCleanup = 'preserved'
        operation.cleanupError =
          'Sent. The remote draft could not be safely removed; check Drafts in Gmail before using it.'
      }
      this.repo.saveSend(operation)
    }
    return sendView(operation)
  }
  async retry(input: Request<'retrySend'>) {
    const checked = await this.reconcile(input.accountId, input.id)
    const operation = this.get(input.accountId, input.id)
    if (checked.state === 'accepted') return checked
    if (operation.matchingMessageIds.length || operation.identityConflict)
      throw new AppError(
        'invalid',
        'A Sent copy is already confirmed. No additional retry was queued.'
      )
    if (operation.state !== 'uncertain' || !operation.checkedAt || this.stopped)
      throw new AppError('invalid', 'Check the uncertain submission first.')
    operation.state = 'delayed'
    operation.priorUncertain = true
    operation.deadline = Date.now() + UNDO_SEND_MS
    operation.error = 'Deliberate retry queued. A duplicate remains possible.'
    this.repo.saveSend(operation)
    this.arm(operation)
    return sendView(operation)
  }
  // A send in its Undo delay, being prepared or on its way to Gmail. Quitting would cancel the
  // countdown or interrupt the submission, so Restart to update waits for none to be left.
  pending() {
    return this.timers.size > 0 || this.lanes.size > 0
  }
  stop() {
    this.stopped = true
    this.generation++
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    const account = this.fixedAccountId ? this.repo.account(this.fixedAccountId) : this.repo.account()
    let failed = false
    if (account)
      for (const operation of this.repo.sends(account.id))
        if (operation.state === 'delayed') {
          try {
            this.cancel(account.id, operation.id)
          } catch {
            failed = true
          }
        }
    if (failed)
      throw new AppError(
        'provider',
        'Pending sends are paused. Undo them in Outbox after local storage is available.'
      )
  }
  resume() {
    this.stopped = false
  }
}

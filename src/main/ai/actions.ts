import type { MailRepository } from '../../data/repository'
import type { MailAction, MailBulk } from '../../shared/contracts'
import { parseDraftAddresses, type DraftView } from '../../shared/drafts'
import type {
  AiFiles,
  AiMailboxAction,
  AiMailboxProposal,
  AiMessageProposal,
  AiOutcome,
  AiProposal,
  AiRecipient
} from '../../shared/ai'
import { AppError, publicError } from '../errors'
import { draftSendBody } from '../mail/drafts'
import { draftOverCard, type AiMail } from './tools'
import { checkFile, fileSettings, mimeType, readApproved } from './files'
import { mapConcurrent } from '../concurrent'

// Carrying out a proposal the user approved on its card, through the owners that already do each
// thing: the draft owner for drafts, the send owner (with its Undo delay) for sends, the schedules
// owner for reminders and send-later, the operation journal for mailbox changes and the Gmail
// adapter (through the mail service) for a new label. Main re-checks what it can before each.

export const MAILBOX_ACTIONS: Record<AiMailboxAction, MailAction> = {
  archive: 'archive',
  inbox: 'inbox',
  trash: 'trash',
  untrash: 'restore',
  read: 'read',
  unread: 'unread',
  star: 'star',
  unstar: 'unstar',
  addLabel: 'applyLabel',
  removeLabel: 'removeLabel',
  spam: 'spam'
}

export type Carried = {
  state: 'approved' | 'pending' | 'failed'
  outcome: AiOutcome
  proposal?: AiProposal
}
type Account = { id: string; email: string }

const address = (recipient: AiRecipient) =>
  recipient.name
    ? `"${recipient.name.replace(/["\r\n\\]/g, '')}" <${recipient.address}>`
    : recipient.address
export const recipientHeader = (recipients: AiRecipient[]) => recipients.map(address).join(', ')
const escape = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
// A plain-text body as the composer's paragraphs.
export function bodyHtml(text: string) {
  const paragraphs = text.split(/\n{2,}/).filter((part) => part.trim())
  return paragraphs.length
    ? paragraphs.map((part) => `<p>${escape(part).replace(/\n/g, '<br>')}</p>`).join('')
    : '<p></p>'
}
const same = (left: string, right: AiRecipient[]) => {
  try {
    const parsed = parseDraftAddresses(left).map((value) => value.address.toLowerCase())
    return (
      parsed.length === right.length &&
      right.every((value, index) => parsed[index] === value.address.toLowerCase())
    )
  } catch {
    return false
  }
}
const message = (error: unknown) => publicError(error).message.slice(0, 500)

// Makes the draft a message card shows, through the draft owner: the reply, forward or new
// message, with the card's recipients, subject and body above the signature and quoted original.
export async function makeDraft(
  mail: AiMail,
  account: Account,
  proposal: AiMessageProposal,
  validate: () => void = () => {},
  // The file permissions as they are at each use: revoking them stops an approval in progress.
  settings: (() => AiFiles) | null = null
): Promise<DraftView> {
  validate()
  // A reply or forward quotes exactly what the card shows (its whole `quoted`, or nothing).
  const input = {
      accountId: account.id,
      mode: proposal.mode,
      ...(proposal.mode !== 'new' && proposal.threadId ? { threadId: proposal.threadId } : {}),
      ...(proposal.mode !== 'new' && proposal.messageId
        ? { sourceMessageId: proposal.messageId }
        : {})
    }
  const crossAccount = !!proposal.sourceAccountId && proposal.sourceAccountId !== account.id && proposal.mode !== 'new'
  if (crossAccount && !mail.createRoutedDraft)
    throw new AppError('invalid', 'This message cannot yet be copied to that account. Create a new message instead.')
  const created = crossAccount
    ? await mail.createRoutedDraft!(input, proposal.quoted, proposal.sourceAccountId!, proposal.authorization)
    : await mail.createDraft(input, proposal.mode === 'new' ? undefined : proposal.quoted)
  validate()
  // Below the body goes exactly the card's signature and quote, with exactly its attachments; a
  // signature or attachment that changed since leaves no draft and no send.
  const below =
    (proposal.signature ? `\n${proposal.signature}\n` : '') +
    (proposal.quoted
      ? `\n\n${proposal.quoted
          .split('\n')
          .map((line) => `> ${line}`)
          .join('\n')}`
      : '')
  const files = (list: { name: string; size: number }[]) =>
    list.map((file) => `${file.size}:${file.name}`).sort().join('\n')
  if (
    created.fields.text !== below ||
    files(created.fields.attachments.map((file) => ({ name: file.filename, size: file.size }))) !==
      files(proposal.attachments)
  ) {
    await mail
      .discardDraft({ accountId: account.id, id: created.id, revision: created.revision })
      .catch(() => {})
    throw new AppError(
      'invalid',
      'The signature or attachments changed since this card was made. Ask again for a new card.'
    )
  }
  const html = created.fields.html.startsWith('<p></p>')
    ? created.fields.html.slice(7)
    : created.fields.html
  const saved = mail.saveDraft({
    accountId: account.id,
    id: created.id,
    revision: created.revision,
    fields: {
      ...created.fields,
      to: recipientHeader(proposal.to),
      cc: recipientHeader(proposal.cc),
      bcc: recipientHeader(proposal.bcc),
      subject: proposal.subject,
      html: `${bodyHtml(proposal.body)}${html}`,
      text: `${proposal.body}${created.fields.text}`,
      // AI cards display plain text; keep its spacing in the submitted message too.
      format: 'plain'
    }
  })
  // What was saved is what the card showed, or nothing is sent from it.
  if (
    !same(saved.fields.to, proposal.to) ||
    !same(saved.fields.cc, proposal.cc) ||
    !same(saved.fields.bcc, proposal.bcc) ||
    saved.fields.subject !== proposal.subject ||
    saved.fields.from.toLowerCase() !== account.email.toLowerCase()
  )
    throw new AppError(
      'invalid',
      'The draft came out differently from the card. Review it in the composer.'
    )
  if (!proposal.files?.length) return saved
  // Files from this Mac go in last, read now and only as the card showed them; a file that changed
  // or left the allowed folders leaves no draft behind.
  try {
    if (!settings || !mail.addDraftFiles) throw new AppError('invalid', 'Files cannot be attached here. Attach them in the composer.')
    // Read and checked under one set of permissions, which must still be the current ones at the
    // moment the files join the draft: a change meanwhile attaches nothing.
    const allowed = settings()
    const files = await mapConcurrent(proposal.files, 4, async (file) => ({
      filename: file.name, mimeType: mimeType(file.name), bytes: await readApproved(allowed, file)
    }))
    await mapConcurrent(proposal.files, 4, (file) => checkFile(allowed, file.path))
    if (JSON.stringify(settings()) !== JSON.stringify(allowed))
      throw new AppError('invalid', 'File access changed in Settings. Ask again for a new card.')
    validate()
    const attached = mail.addDraftFiles({ accountId: account.id, id: saved.id, revision: saved.revision }, files)
    if (attached.fields.attachments.length !== saved.fields.attachments.length + files.length)
      throw new AppError('invalid', 'The files did not attach as the card showed. Review the draft in the composer.')
    return attached
  } catch (error) {
    // Only the draft as this approval made it goes: one edited meanwhile stays the user's.
    try {
      if (mail.draft(account.id, saved.id).revision === saved.revision)
        await mail.discardDraft({ accountId: account.id, id: saved.id, revision: saved.revision })
    } catch {
      // The draft stays in Drafts.
    }
    throw error instanceof AppError ? error : new AppError('invalid', (error as Error).message)
  }
}

// The card's message again from its draft as it is now, after the user changed it.
export async function reshown(
  proposal: AiMessageProposal,
  draft: DraftView
): Promise<AiMessageProposal> {
  // Shown whole or not at all: a draft beyond what a card holds is refused, never cut.
  const sent = await draftSendBody(draft.fields)
  const over = await draftOverCard(draft, sent.text)
  if (over) throw new AppError('invalid', over)
  const mark = (value: string, before: AiRecipient[]) =>
    parseDraftAddresses(value).map((entry) => ({
      address: entry.address,
      name: entry.name,
      new:
        before.find((recipient) => recipient.address.toLowerCase() === entry.address.toLowerCase())
          ?.new ?? true
    }))
  // Files from this Mac are in the draft's attachments by now.
  const { files: _files, ...rest } = proposal
  return {
    ...rest,
    from: draft.fields.from,
    to: mark(draft.fields.to, proposal.to),
    cc: mark(draft.fields.cc, proposal.cc),
    bcc: mark(draft.fields.bcc, proposal.bcc),
    subject: draft.fields.subject,
    body: sent.text,
    signature: '',
    quoted: '',
    attachments: draft.fields.attachments.map((file) => ({ name: file.filename, size: file.size })),
    draft: { id: draft.id, revision: draft.revision, version: draft.version }
  }
}

// Approves a proposal. A send card whose draft changed since it was shown is shown again instead
// (pending, with the draft as it is now); nothing is sent until the user clicks Send on that.
export async function approve(
  repo: MailRepository,
  mail: AiMail,
  account: Account,
  proposal: AiProposal,
  outcome: AiOutcome | null,
  validate: () => void = () => {}
): Promise<Carried> {
  validate()
  const at = Date.now()
  switch (proposal.kind) {
    case 'message': {
      let draftId = outcome?.draftId
      try {
        if (proposal.intent === 'draft') {
          if (proposal.draft)
            return { state: 'approved', outcome: { at, draftId: proposal.draft.id } }
          const draft = await makeDraft(mail, account, proposal, validate, () => fileSettings(repo))
          return { state: 'approved', outcome: { at, draftId: draft.id } }
        }
        let draft: DraftView
        if (proposal.draft) {
          draft = mail.draft(account.id, proposal.draft.id)
          if (draft.fields.from.toLowerCase() !== proposal.from.toLowerCase())
            throw new AppError('invalid', 'The draft From address changed. Ask again for a new card.')
          if (
            draft.revision !== proposal.draft.revision ||
            draft.version !== proposal.draft.version ||
            draft.sendId
          )
            return {
              state:
                draft.sendId || ['sent', 'discarded'].includes(draft.state) ? 'failed' : 'pending',
              outcome: {
                at,
                ...(draftId ? { draftId } : {}),
                ...(outcome?.draftRevision !== undefined ? { draftRevision: outcome.draftRevision } : {}),
                changed: true,
                ...(draft.sendId || ['sent', 'discarded'].includes(draft.state)
                  ? { message: 'This draft was already sent or discarded.' }
                  : {})
              },
              proposal: await reshown(proposal, draft)
            }
        } else {
          draft = await makeDraft(mail, account, proposal, validate, () => fileSettings(repo))
          draftId = draft.id
        }
        if (proposal.intent === 'schedule') {
          if (proposal.dueAt === null || proposal.dueAt <= Date.now())
            return {
              state: 'failed',
              outcome: {
                at,
                ...(draftId ? { draftId } : {}),
                message: 'That time has passed. Ask again for a new one.'
              }
            }
          validate()
          const schedule = await mail.saveSchedule({
            accountId: account.id,
            kind: 'send',
            dueAt: proposal.dueAt,
            zone: proposal.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
            condition: 'always',
            snooze: false,
            threadId: null,
            draftId: draft.id,
            draftRevision: draft.revision,
            draftVersion: draft.version
          }, proposal.authorization)
          return {
            state: 'approved',
            outcome: {
              at,
              draftId: draft.id,
              schedule: { id: schedule.id, generation: schedule.generation }
            }
          }
        }
        // The click on Send is the send action: the send owner sends this revision after its Undo delay.
        validate()
        const send = await mail.queueSend({
          accountId: account.id,
          id: draft.id,
          revision: draft.revision,
          version: draft.version,
          archive: false
        }, proposal.authorization)
        return { state: 'approved', outcome: { at, draftId: draft.id, sendId: send.id } }
      } catch (error) {
        return {
          state: 'failed',
          outcome: { at, ...(draftId ? { draftId } : {}), message: message(error) }
        }
      }
    }
    case 'mailbox':
      return mailbox(mail, account, proposal)
    case 'reminder':
      try {
        if (!repo.hasThread(account.id, proposal.threadId))
          return {
            state: 'failed',
            outcome: { at, message: 'This conversation is no longer available.' }
          }
        if (proposal.dueAt <= Date.now())
          return {
            state: 'failed',
            outcome: { at, message: 'That time has passed. Ask again for a new one.' }
          }
        const schedule = await mail.saveSchedule({
          accountId: account.id,
          kind: 'reminder',
          dueAt: proposal.dueAt,
          zone: proposal.zone,
          condition: proposal.condition,
          snooze: false,
          threadId: proposal.threadId,
          draftId: null,
          draftRevision: null,
          draftVersion: null
        })
        return {
          state: 'approved',
          outcome: { at, schedule: { id: schedule.id, generation: schedule.generation } }
        }
      } catch (error) {
        return { state: 'failed', outcome: { at, message: message(error) } }
      }
    case 'label':
      try {
        const label = await mail.createLabel({ accountId: account.id, name: proposal.name })
        return { state: 'approved', outcome: { at, labelId: label.id } }
      } catch (error) {
        return { state: 'failed', outcome: { at, message: message(error) } }
      }    // A coding task starts through the coding-agent owner (`startAgent` in service.ts).
    case 'agent':
      return { state: 'failed', outcome: { at, message: 'This task could not be started.' } }
  }
}

// A mailbox change through the mail service's bulk action, the one the selection uses: journaled
// operations of at most 20 conversations and 200 messages, one after another, stopping at the
// first that fails or leaves anything uncertain or unsubmitted. A change that did not reach every
// conversation is failed, saying exactly how far it got; what it did stays undoable.
async function mailbox(mail: AiMail, account: Account, proposal: AiMailboxProposal): Promise<Carried> {
  const at = Date.now()
  let bulk: MailBulk
  try {
    bulk = await mail.bulkAction({
      accountId: account.id,
      threadIds: proposal.threads.map((thread) => thread.id),
      action: MAILBOX_ACTIONS[proposal.action],
      ...(proposal.label ? { labelId: proposal.label.id } : {})
    })
  } catch (error) {
    return { state: 'failed', outcome: { at, message: message(error) } }
  }
  const made = bulk.operations.length
    ? { operations: bulk.operations.map((value) => value.id), group: bulk.group }
    : {}
  const were = (count: number) => `${count} ${count === 1 ? 'was' : 'were'}`
  const notes = [
    ...(bulk.queued ? [`${were(bulk.queued)} queued until the account reconnects.`] : []),
    ...(bulk.missing ? [`${were(bulk.missing)} no longer available and left out.`] : [])
  ]
  if (bulk.applied + bulk.queued + bulk.missing === bulk.conversations && bulk.applied + bulk.queued)
    return {
      state: 'approved',
      outcome: { at, ...made, ...(notes.length ? { message: notes.join(' ').slice(0, 500) } : {}) }
    }
  const conversations = (count: number) => `${count} conversation${count === 1 ? '' : 's'}`
  const told = [
    bulk.applied || bulk.failed
      ? `Stopped partway: changed ${bulk.applied} of ${conversations(bulk.conversations)}.`
      : 'Nothing was changed.',
    ...(bulk.failed ? [`${bulk.failed} need${bulk.failed === 1 ? 's' : ''} review in Mail actions.`] : []),
    ...(bulk.unsubmitted && (bulk.applied || bulk.failed)
      ? [`${were(bulk.unsubmitted)} not changed.`]
      : []),
    ...notes,
    ...(bulk.error ? [bulk.error] : [])
  ]
  return { state: 'failed', outcome: { at, ...made, message: told.join(' ').slice(0, 500) } }
}

// Undoes what approving did: the mailbox change (every batch of it, newest first, through the
// journal's group), or the timer it set while that timer is still as it set it. The card is undone
// only when everything it changed was reverted. An Undo that reverted only part of it leaves the
// card failed, saying exactly what was and was not undone, with Undo again for the rest; one that
// changed nothing (or found the timer changed since) throws, and the card stays as it was.
export async function undo(
  mail: AiMail,
  account: Account,
  proposal: AiProposal,
  outcome: AiOutcome
): Promise<{ state: 'undone' | 'failed'; outcome: AiOutcome }> {
  const at = Date.now()
  if (proposal.kind === 'mailbox') {
    // A group is undone whole from any of its operations; separate operations one by one.
    const ids = outcome.group
      ? outcome.operations!.slice(-1)
      : [...(outcome.operations ?? [])].reverse()
    const results: MailBulk[] = []
    const problems: string[] = []
    for (const id of ids)
      try {
        results.push(await mail.undoAction({ accountId: account.id, id }))
      } catch (error) {
        if (ids.length === 1) throw error
        problems.push(message(error))
      }
    if (!results.length) throw new AppError('invalid', problems[0] ?? 'Nothing was undone.')
    const sum = (key: 'conversations' | 'applied' | 'failed' | 'unsubmitted') =>
      results.reduce((total, value) => total + value[key], 0)
    const [total, undone, failed, remaining] = [
      sum('conversations'),
      sum('applied'),
      sum('failed'),
      sum('unsubmitted')
    ]
    if (undone === total && !problems.length) return { state: 'undone', outcome: { ...outcome, at } }
    const told = [
      `Undo reverted ${undone} of ${total} conversation${total === 1 ? '' : 's'}.`,
      ...(failed ? [`${failed} need${failed === 1 ? 's' : ''} review in Mail actions.`] : []),
      ...(remaining ? [`${remaining} ${remaining === 1 ? 'was' : 'were'} not undone yet.`] : []),
      ...results.flatMap((value) => (value.error ? [value.error] : [])),
      ...problems
    ]
    return {
      state: 'failed',
      outcome: { ...outcome, at, message: [...new Set(told)].join(' ').slice(0, 500) }
    }
  }
  if (!outcome.schedule) throw new AppError('invalid', 'This cannot be undone here.')
  const { id, generation } = outcome.schedule
  const schedule = mail.schedules(account.id).find((value) => value.id === id)
  if (!schedule) throw new AppError('invalid', 'This timer is gone.')
  // Only the timer as this card set it: one edited, resumed or cancelled since holds the user's
  // newer intent, which Undo never cancels.
  if (schedule.generation !== generation)
    throw new AppError('invalid', 'This timer changed after the card set it, so Undo left it.')
  mail.cancelSchedule({ accountId: account.id, id, generation })
  return { state: 'undone', outcome: { ...outcome, at } }
}

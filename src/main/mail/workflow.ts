import { createHash, randomUUID } from 'node:crypto'
import sanitizeHtml from 'sanitize-html'
import type { MailRepository, ThreadFacts } from '../../data/repository'
import { hasFiles, type Account, type Request, type Result, type Thread } from '../../shared/contracts'
import { windowRows, type ListWindow } from '../../shared/lists'
import { draftView, type Draft, type DraftFile } from '../../shared/drafts'
import {
  TOPIC_ASSIGNMENTS,
  TOPIC_MIN,
  MAX_SPLITS,
  WorkflowContent,
  escapeWorkflowText,
  variableNames,
  type Split,
  type TopicAssignment,
  type WorkflowState
} from '../../shared/workflow'
import { AppError } from '../errors'
import { cleanDraftHtml, draftAddresses } from './drafts'
import { NOISE_EXAMPLES, noiseSource, type NoiseExample } from '../../shared/noise'

// All criteria in a custom split apply to one delivered inbox message.
// Distinct saved splits may overlap. Important/Other use a local thread override first.
// A cached conversation or the facts its list row keeps (repository `facts`) both do.
export function splitMatches(
  split: Split,
  thread: Thread | ThreadFacts,
  correction?: WorkflowState['corrections'][string],
  topic?: TopicAssignment
) {
  const messages = thread.messages.filter(
    (message) =>
      message.labels.includes('INBOX') &&
      !message.labels.some((label) => ['DRAFT', 'TRASH', 'SPAM'].includes(label))
  )
  if (!messages.length) return false
  const important =
    correction && correction !== 'notNoise'
      ? correction === 'important'
      : messages.some((message) => message.labels.includes('IMPORTANT'))
  // An AI classification applies only to the message it read. A new reply returns to its
  // ordinary inbox split until AI sorts it; a user's correction always takes precedence.
  const newest = [...messages].sort((a, b) => b.date - a.date || a.id.localeCompare(b.id))[0]!
  const noise = correction
    ? correction === 'noise'
    : topic?.noise === true && (topic.noiseMessageId ?? topic.messageId) === newest.id
  if (split.kind === 'noise') return noise
  if (split.kind !== 'custom') return !noise && (split.kind === 'important' ? important : !important)
  // Sorting by topic adds a conversation to the split it chose; Move to Split decides alone.
  if (topic?.split === split.id) return true
  if (topic?.manual || split.topic) return false
  return messages.some((message) => {
    // The facts of a list row carry the sender's addresses already read.
    let senders: string[] | null = null
    if ('senders' in message && message.senders !== undefined) senders = message.senders
    else
      try {
        senders = draftAddresses(message.from).map((value) => value.address.toLowerCase())
      } catch {
        /* Unparseable headers cannot match an address predicate. */
      }
    const from =
      (!split.from && !split.senders?.length) ||
      (!!senders &&
        (senders.includes(split.from.toLowerCase()) ||
          senders.some((address) => split.senders?.includes(address) ?? false)))
    return (
      from &&
      (!split.subject ||
        message.subject.toLocaleLowerCase().includes(split.subject.toLocaleLowerCase())) &&
      split.labels.every((label) => message.labels.includes(label)) &&
      (!split.attachment || hasFiles(message))
    )
  })
}
// Snippet variables still unfilled in what the user wrote. Quoted mail (a reply's or forward's
// `<blockquote>`, `> ` lines in plain text) is someone else's text: braces there are sent as they
// are and never block a send.
export function unresolvedContent(fields: { subject: string; html: string; text: string }) {
  const attributes: string[] = []
  const own = sanitizeHtml(fields.html, {
    allowedTags: false,
    allowedAttributes: false,
    allowVulnerableTags: true,
    exclusiveFilter: (frame) => frame.tag === 'blockquote'
  })
  const text = fields.text
    .split('\n')
    .filter((line) => !/^\s*>/.test(line))
    .join('\n')
  const decoded = sanitizeHtml(own, {
    allowedTags: [],
    allowedAttributes: {},
    transformTags: {
      '*': (tagName, attribs) => {
        attributes.push(...Object.values(attribs))
        return { tagName, attribs }
      }
    }
  })
    .replace(/&#123;|&#x7b;/gi, '{')
    .replace(/&#125;|&#x7d;/gi, '}')
  const active = [text, decoded, ...attributes]
  const names = variableNames(fields.subject, ...active)
  if (!names.length && /\{\{[^{}]+\}\}/.test([fields.subject, ...active].join('\n')))
    names.push('unresolved placeholder')
  return names
}
// How far back turning on sorting by topic reaches.
export const TOPIC_BACKLOG = 7 * 86400000
// Keeps the stored assignments within their bound. Move to Split choices are the user's and are
// never dropped for sorted ones; each kind keeps at most half the bound, its newest. A sorted
// conversation dropped while still in the inbox moves `topicSince` past it, so it is never
// sent to the provider again.
function trimTopics(
  state: WorkflowState,
  thread: (id: string) => { inbox: boolean; newest: number } | null = () => null
) {
  const limit = TOPIC_ASSIGNMENTS / 2
  const manual = Object.keys(state.topics).filter((id) => state.topics[id]!.manual)
  for (const id of manual.slice(0, Math.max(0, manual.length - limit))) delete state.topics[id]
  const sorted = Object.keys(state.topics).filter((id) => !state.topics[id]!.manual)
  if (sorted.length <= limit) return
  // Conversations that left the inbox go first, then the oldest.
  const order = sorted
    .map((id, index) => ({ id, index, info: thread(id) }))
    .sort(
      (a, b) =>
        Number(!!a.info?.inbox) - Number(!!b.info?.inbox) ||
        (a.info?.newest ?? 0) - (b.info?.newest ?? 0) ||
        a.index - b.index
    )
  for (const { id, info } of order.slice(0, sorted.length - limit)) {
    delete state.topics[id]
    if (info?.inbox) state.topicSince = Math.max(state.topicSince ?? 0, info.newest + 1)
  }
}
export class PersonalWorkflow {
  private correctionUndos = new Map<string, {
    accountId: string; threadId: string; revision: number; expiresAt: number
    classification: Request<'correctSplit'>['classification']; feedback: NoiseExample | null
  }>()
  private forgottenNoise = new Map<string, {
    token: string; epoch: number; expiresAt: number; feedback: NoiseExample[]
  }>()
  constructor(
    private repo: MailRepository,
    private account: (id: string) => Account,
    private changed: (draft: Draft) => void
  ) {}
  // Which active splits each Inbox conversation is in, a bit for each (MAX_SPLITS fits), 0 for none
  // and -1 for one the splits leave out. Kept between views: a view is read again after every
  // change, and matching a large Inbox whole each time holds every window up. Personal settings
  // (their revision) drop it all, a changed conversation its own.
  private matched: { accountId: string; settings: number; revision: number; splits: Map<string, number> } | null = null
  private match(accountId: string, state: WorkflowState, active: Split[], inbox: { id: string }[]) {
    const revision = this.repo.revision()
    if (this.matched?.accountId !== accountId || this.matched.settings !== state.revision)
      this.matched = { accountId, settings: state.revision, revision, splits: new Map() }
    const { splits } = this.matched
    for (const id of this.repo.changedAfter(accountId, this.matched.revision)) splits.delete(id)
    this.matched.revision = revision
    const facts = this.repo.facts(accountId, inbox.flatMap(({ id }) => (splits.has(id) ? [] : [id])))
    for (const [id, thread] of facts) {
      const listed = thread.messages.some(
        (message) =>
          message.labels.includes('INBOX') &&
          !message.labels.some((label) => ['DRAFT', 'TRASH', 'SPAM'].includes(label))
      )
      splits.set(
        id,
        listed
          ? active.reduce(
              (bits, split, index) =>
                splitMatches(split, thread, state.corrections[id], state.topics[id]) ? bits | (1 << index) : bits,
              0
            )
          : -1
      )
    }
    return splits
  }
  // Splits divide the Inbox as listed (`hidden`: snoozed conversations left out), so their counts
  // add up with the Inbox tab's. Matching reads each conversation's facts from the row columns,
  // never its messages; each split returns its first page of rows, `split` its first `limit`.
  view(
    accountId: string,
    options: { hidden?: Iterable<string>; split?: string; window?: ListWindow } = {}
  ): Result<'workflow'> {
    this.account(accountId)
    const state = this.repo.workflow(accountId),
      active = state.splits.filter((split) => split.active),
      inbox = this.repo.inboxKeys(accountId, options.hidden),
      matches = this.match(accountId, state, active, inbox),
      threads = inbox.filter(({ id }) => (matches.get(id) ?? -1) >= 0)
    const splits = active.map((split, index) => {
      const matched = threads.filter(({ id }) => matches.get(id)! & (1 << index))
      return {
        id: split.id,
        ...windowRows(matched, split.id === options.split ? (options.window ?? {}) : {}),
        count: matched.length,
        unread: matched.filter((value) => value.unread).length
      }
    })
    // Only the rows the splits show are read.
    const rows = this.repo.rows(accountId, [...new Set(splits.flatMap((split) => split.rows.map((value) => value.id)))])
    return {
      state,
      splits: splits.map((split) => ({
        ...split,
        rows: split.rows.flatMap((value) => {
          const row = rows.get(value.id)
          return row ? [row] : []
        })
      })),
      cachedInboxThreads: threads.length,
      cachedMessages: this.repo.cachedMessages(accountId),
      coverage: 'downloaded_inbox',
      overlap: true
    }
  }
  saveSplits(input: Request<'saveSplits'>) {
    this.account(input.accountId)
    if (
      new Set(input.splits.map((split) => split.id)).size !== input.splits.length ||
      input.splits.filter((split) => split.kind === 'important').length > 1 ||
      input.splits.filter((split) => split.kind === 'other').length > 1 ||
      input.splits.filter((split) => split.kind === 'noise').length > 1
    )
      throw new AppError('invalid', 'Split IDs and built-in classifications must be unique.')
    for (const split of input.splits)
      if (
        split.from &&
        (draftAddresses(split.from).length !== 1 ||
          draftAddresses(split.from)[0]?.address !== split.from)
      )
        throw new AppError('invalid', 'Use one exact sender address.')
    return this.repo.editWorkflow(input.accountId, input.revision, (state) => {
      // A topic split given rules becomes a rule split; the conversations sorted into it stay.
      state.splits = input.splits.map(({ topic, ...split }) =>
        topic &&
        !split.from &&
        !split.senders?.length &&
        !split.subject &&
        !split.labels.length &&
        !split.attachment
          ? { ...split, topic }
          : split
      )
      // A removed split returns its conversations to no split, where sorting leaves them: they
      // are not sent to the provider again.
      const kept = new Set(state.splits.filter((split) => ['custom', 'noise'].includes(split.kind)).map((split) => split.id))
      for (const [threadId, topic] of Object.entries(state.topics))
        if (topic.split && !kept.has(topic.split))
          state.topics[threadId] = { split: null, manual: topic.manual, retired: true }
    })
  }
  saveAutomation(input: Request<'saveAutomation'>) {
    this.account(input.accountId)
    return this.repo.editWorkflow(input.accountId, input.revision, (state) => {
      const topicOrganize = input.topicOrganize ?? state.topicOrganize
      const noiseSorting = input.noiseSorting ?? state.noiseSorting
      if (input.autoOrganize !== state.autoOrganize || topicOrganize !== state.topicOrganize || noiseSorting !== state.noiseSorting)
        state.topicEpoch++
      // Turning it on sorts the past week's conversations first, then new mail as it arrives.
      if ((noiseSorting && !state.noiseSorting) ||
        (input.autoOrganize && topicOrganize && !(state.autoOrganize && state.topicOrganize)))
        state.topicSince = Date.now() - TOPIC_BACKLOG
      state.autoOrganize = input.autoOrganize
      state.autoCleanup = input.autoCleanup
      state.topicOrganize = topicOrganize
      state.noiseSorting = noiseSorting
      if (!noiseSorting && !(state.autoOrganize && topicOrganize)) delete state.deliveryConsent
      else if (input.includeDeliveries) state.deliveryConsent = true
    })
  }
  // Move to Split: the user's own choice for one conversation, which sorting never changes.
  assignSplit(input: Request<'assignSplit'>) {
    this.account(input.accountId)
    if (!this.repo.thread(input.accountId, input.threadId))
      throw new AppError('invalid', 'Conversation unavailable.')
    return this.repo.editWorkflow(
      input.accountId,
      this.repo.workflow(input.accountId).revision,
      (state) => {
        if (
          input.splitId &&
          !state.splits.some((split) => split.id === input.splitId && split.kind === 'custom')
        )
          throw new AppError('invalid', 'This split is unavailable.')
        delete state.topics[input.threadId]
        state.topics[input.threadId] = { split: input.splitId, manual: true }
        trimTopics(state)
      }
    )
  }
  // What one sorting request decided, saved at the workflow revision it read: new topic splits
  // and conversations sorted. Splits and manual choices made since stay as they are.
  sortTopics(input: {
    accountId: string
    revision: number
    epoch: number
    splits: Split[]
    assignments: Record<string, string | null>
    messages?: Record<string, string>
    cached: ReadonlySet<string>
  }) {
    this.account(input.accountId)
    return this.repo.editWorkflow(input.accountId, input.revision, (state) => {
      const topics = state.autoOrganize && state.topicOrganize
      const noise = state.noiseSorting
      if (state.topicEpoch !== input.epoch || !(topics || noise))
        throw new AppError('cancelled', 'Sorting by topic was switched since it started.')
      if (input.splits.length && (!topics || input.splits.some((split) => split.kind !== 'custom')))
        throw new AppError('invalid', 'Custom split creation is disabled for this request.')
      for (const id of Object.values(input.assignments)) {
        const target = state.splits.find((split) => split.id === id)
        if (target && ((target.kind === 'noise' && !noise) || (target.kind === 'custom' && !topics)))
          throw new AppError('invalid', 'This sorting mode is disabled.')
      }
      for (const threadId of Object.keys(state.topics))
        if (!input.cached.has(threadId)) delete state.topics[threadId]
      const proposed = new Set(input.splits.map((split) => split.id))
      const targets = new Set(
        state.splits
          .filter((split) => ((topics && split.kind === 'custom') || (noise && split.kind === 'noise')) && split.active && !split.hidden)
          .map((split) => split.id)
      )
      const newest = (id: string) =>
        this.repo.thread(input.accountId, id)?.messages
          .filter((message) => message.labels.includes('INBOX') &&
            !message.labels.some((label) => ['DRAFT', 'TRASH', 'SPAM', 'SENT'].includes(label)))
          .sort((a, b) => b.date - a.date || a.id.localeCompare(b.id))[0]
      // Only conversations still cached and not moved by hand meanwhile are sorted.
      const applied = Object.entries(input.assignments).filter(
        ([threadId, split]) =>
          input.cached.has(threadId) &&
          !state.topics[threadId]?.manual &&
          !state.topics[threadId]?.retired &&
          (!input.messages || (!!input.messages[threadId] && input.messages[threadId] === newest(threadId)?.id)) &&
          (!split || targets.has(split) || proposed.has(split))
      )
      // Where each conversation is now: archived or trashed while the request ran, it leaves no
      // member in a new split.
      const place = (id: string) => {
        const messages =
          this.repo
            .thread(input.accountId, id)
            ?.messages.filter((message) => !message.labels.some((label) => ['DRAFT', 'TRASH', 'SPAM'].includes(label))) ?? []
        if (!messages.length) return null
        return {
          inbox: messages.some((message) => message.labels.includes('INBOX')),
          newest: Math.max(...messages.map((message) => message.date))
        }
      }
      // A new split is added only with the inbox conversations it still gets; otherwise they stay
      // in no split.
      const added = input.splits.filter(
        (split) =>
          applied.filter(([id, target]) => target === split.id && place(id)?.inbox).length >= TOPIC_MIN &&
          !state.splits.some((value) => value.name.toLowerCase() === split.name.toLowerCase())
      )
      state.splits = [...state.splits, ...added].slice(0, MAX_SPLITS)
      const live = new Set(state.splits.map((split) => split.id))
      for (const [threadId, split] of applied) {
        const previous = state.topics[threadId]
        const messageId = input.messages?.[threadId]
        const isNoise = state.splits.some((value) => value.id === split && value.kind === 'noise')
        // A combined pass may need only the other classification for this message. Existing
        // custom membership stays current; an earlier no-topic result can still join a new topic.
        const topicCurrent = messageId && (previous?.topicMessageId ?? previous?.messageId) === messageId
        const noiseCurrent = messageId && (previous?.noiseMessageId ?? previous?.messageId) === messageId
        const updateTopic = topics && (!topicCurrent || (!previous?.split && split && !isNoise))
        const updateNoise = noise && !noiseCurrent
        delete state.topics[threadId]
        state.topics[threadId] = {
          split: null,
          ...previous,
          manual: false,
          ...(updateTopic ? { split: !isNoise && split && live.has(split) ? split : null,
            ...(messageId ? { topicMessageId: messageId } : {}) } : {}),
          ...(updateNoise && messageId ? { noise: isNoise, noiseMessageId: messageId } : {})
        }
      }
      trimTopics(state, place)
      // Trimming may have taken a new split's conversations; one left with fewer than three in
      // the inbox is not added after all.
      for (const split of added) {
        const members = Object.keys(state.topics).filter((id) => state.topics[id]!.split === split.id)
        if (members.filter((id) => place(id)?.inbox).length >= TOPIC_MIN) continue
        state.splits = state.splits.filter((value) => value.id !== split.id)
        for (const id of members) state.topics[id] = { ...state.topics[id]!, split: null }
      }
    })
  }
  recordAutoCleanup(input: {
    accountId: string
    at: number
    result: NonNullable<ReturnType<MailRepository['workflow']>['autoCleanupResult']> | null
  }) {
    this.account(input.accountId)
    const state = this.repo.workflow(input.accountId)
    return this.repo.editWorkflow(input.accountId, state.revision, (latest) => {
      latest.autoCleanupLastRunAt = input.at
      if (input.result) latest.autoCleanupResult = input.result
    })
  }
  correct(input: Request<'correctSplit'>) {
    this.account(input.accountId)
    const thread = this.repo.thread(input.accountId, input.threadId)
    if (!thread)
      throw new AppError('invalid', 'Conversation unavailable.')
    const now = Date.now(), key = `${input.accountId}\0${input.threadId}`
    for (const [id, receipt] of this.correctionUndos)
      if (receipt.expiresAt <= now) this.correctionUndos.delete(id)
    const undo = input.undo ? this.correctionUndos.get(key) : null
    if (input.undo && (!undo || undo.revision !== input.expectedCorrectionRevision))
      throw new AppError('busy', 'This correction can no longer be undone.')
    if (!input.undo && input.source && JSON.stringify(noiseSource(thread)) !== JSON.stringify(input.source))
      throw new AppError('busy', 'This conversation changed. Reopen it and try again.')
    const before = this.repo.workflow(input.accountId)
    const previous = before.corrections[input.threadId] ?? 'default'
    const previousFeedback = before.noiseFeedback.find((value) => value.source.threadId === input.threadId) ?? null
    const classification = undo?.classification ?? input.classification
    const saved = this.repo.editWorkflow(
      input.accountId,
      before.revision,
      (state) => {
        if (
          input.expectedCorrectionRevision !== undefined &&
          (state.correctionRevisions[input.threadId] ?? 0) !== input.expectedCorrectionRevision
        )
          throw new AppError('busy', 'This conversation was sorted again. Reopen it and try again.')
        if (classification === 'default') delete state.corrections[input.threadId]
        else state.corrections[input.threadId] = classification
        state.correctionRevisions[input.threadId] = state.revision + 1
        state.noiseFeedback = state.noiseFeedback.filter((value) => value.source.threadId !== input.threadId)
        if (undo?.feedback) state.noiseFeedback.push(structuredClone(undo.feedback))
        else if (!input.undo && input.source && (classification === 'noise' || classification === 'notNoise'))
          state.noiseFeedback.push({ source: input.source, classification,
            correctionRevision: state.revision + 1, correctedAt: now })
        state.noiseFeedback.sort((a, b) => b.correctionRevision - a.correctionRevision)
        if (undo?.feedback && state.noiseFeedback.length > NOISE_EXAMPLES)
          state.noiseFeedback = [
            ...state.noiseFeedback.filter((value) => value.source.threadId !== input.threadId).slice(0, NOISE_EXAMPLES - 1),
            structuredClone(undo.feedback)
          ].sort((a, b) => b.correctionRevision - a.correctionRevision)
        else state.noiseFeedback = state.noiseFeedback.slice(0, NOISE_EXAMPLES)
        // Every explicit correction invalidates a sort and any older Forget Undo receipt.
        state.topicEpoch++
      }
    )
    this.correctionUndos.delete(key)
    if (!input.undo) {
      this.correctionUndos.set(key, { accountId: input.accountId, threadId: input.threadId,
        revision: saved.correctionRevisions[input.threadId]!, expiresAt: now + 10000,
        classification: previous, feedback: previousFeedback })
      while (this.correctionUndos.size > NOISE_EXAMPLES)
        this.correctionUndos.delete(this.correctionUndos.keys().next().value!)
    }
    return saved
  }
  forgetNoiseFeedback(input: Request<'forgetNoiseFeedback'>) {
    this.account(input.accountId)
    const previous = this.repo.workflow(input.accountId)
    if (input.threadId && !previous.noiseFeedback.some((value) => value.source.threadId === input.threadId))
      throw new AppError('invalid', 'This example is no longer saved.')
    const affected = new Set(input.threadId ? [input.threadId] : previous.noiseFeedback.map((value) => value.source.threadId))
    for (const receipt of this.correctionUndos.values())
      if (receipt.accountId === input.accountId && (!input.threadId || receipt.threadId === input.threadId))
        affected.add(receipt.threadId)
    const state = this.repo.editWorkflow(input.accountId, input.revision, (value) => {
      value.noiseFeedback = input.threadId
        ? value.noiseFeedback.filter((example) => example.source.threadId !== input.threadId) : []
      for (const id of affected) value.correctionRevisions[id] = value.revision + 1
      value.topicEpoch++
    })
    for (const [key, receipt] of this.correctionUndos)
      if (receipt.accountId === input.accountId && affected.has(receipt.threadId)) this.correctionUndos.delete(key)
    const token = randomUUID()
    this.forgottenNoise.set(input.accountId, { token, epoch: state.topicEpoch,
      expiresAt: Date.now() + 10000, feedback: previous.noiseFeedback })
    return { state, token }
  }
  restoreNoiseFeedback(input: Request<'restoreNoiseFeedback'>) {
    this.account(input.accountId)
    const receipt = this.forgottenNoise.get(input.accountId), current = this.repo.workflow(input.accountId)
    if (!receipt || receipt.token !== input.token || receipt.expiresAt <= Date.now() || receipt.epoch !== current.topicEpoch)
      throw new AppError('busy', 'Noise learning changed. This action can no longer be undone.')
    const state = this.repo.editWorkflow(input.accountId, current.revision, (value) => {
      value.noiseFeedback = structuredClone(receipt.feedback)
      value.topicEpoch++
    })
    this.forgottenNoise.delete(input.accountId)
    return state
  }
  saveContent(input: Request<'saveContent'>) {
    const account = this.account(input.accountId),
      content = WorkflowContent.parse(input.content)
    content.html = cleanDraftHtml(
      content.html,
      new Set(content.files.flatMap((file) => (file.contentId ? [file.contentId] : [])))
    )
    if (content.kind === 'signature' && content.from !== account.email)
      throw new AppError('unauthorized', 'A signature must use the connected account From address.')
    return this.repo.editWorkflow(input.accountId, input.revision, (state) => {
      const previous = state.contents.find((item) => item.id === content.id)
      if (JSON.stringify(previous?.files ?? []) !== JSON.stringify(content.files))
        throw new AppError('invalid', 'Save files from a draft first.')
      if (previous && previous.kind !== content.kind)
        throw new AppError('invalid', 'Content kind cannot change.')
      content.updatedAt = Date.now()
      state.contents = [...state.contents.filter((item) => item.id !== content.id), content]
    })
  }
  fromDraft(input: Request<'contentFromDraft'>) {
    const account = this.account(input.accountId),
      draft = this.repo.draft(input.accountId, input.id)
    if (
      draft.revision !== input.revision ||
      draft.sendId ||
      ['conflict', 'discarded', 'sent'].includes(draft.state)
    )
      throw new AppError('busy', 'Draft changed. Review it first.')
    if (
      draft.fields.attachments.length > 10 ||
      draft.fields.html.length > 100000 ||
      draft.fields.text.length > 100000
    )
      throw new AppError('invalid', 'Content exceeds the library limit.')
    const files = draft.fields.attachments.map((metadata) => {
      const file = this.repo.draftFile(input.accountId, input.id, metadata.id)
      if (!file || JSON.stringify(file.metadata) !== JSON.stringify(metadata))
        throw new AppError('invalid', 'File unavailable.')
      return file
    })
    const content = WorkflowContent.parse({
      id: randomUUID(),
      title: input.title,
      kind: input.kind,
      html:
        draft.fields.format === 'plain'
          ? `<p>${escapeWorkflowText(draft.fields.text).replace(/\n/g, '<br>')}</p>`
          : draft.fields.html,
      text: draft.fields.text,
      files: draft.fields.attachments,
      updatedAt: Date.now(),
      from: account.email,
      newMessage: true,
      reply: true,
      forward: false
    })
    return this.repo.saveContentFiles(
      input.accountId,
      content,
      files,
      this.repo.workflow(input.accountId).revision
    )
  }
  select(input: Request<'selectSignature'>) {
    const account = this.account(input.accountId)
    return this.repo.editWorkflow(input.accountId, input.revision, (state) => {
      if (
        input.id &&
        !state.contents.some(
          (content) =>
            content.id === input.id &&
            content.kind === 'signature' &&
            content.from === account.email
        )
      )
        throw new AppError('invalid', 'Signature unavailable for this From address.')
      state.signatureId = input.id
    })
  }
  insert(input: Request<'insertContent'>, auto = false) {
    const account = this.account(input.accountId),
      draft = this.repo.draft(input.accountId, input.id),
      content = this.repo
        .workflow(input.accountId)
        .contents.find((content) => content.id === input.contentId)
    if (!content) throw new AppError('invalid', 'Content unavailable.')
    if (
      draft.revision !== input.revision ||
      draft.sendId ||
      !['local', 'synced', 'error'].includes(draft.state) ||
      draft.pending
    )
      throw new AppError('busy', 'Draft changed. Review it before inserting.')
    if (content.kind === 'signature') {
      if (content.from !== account.email || draft.fields.from !== account.email)
        throw new AppError('unauthorized', 'Signature From does not match.')
      if (draft.signatureContentId)
        throw new AppError(
          'invalid',
          'This draft already received a signature. Edit its existing footer.'
        )
    }
    const render = (value: string, html: boolean) =>
      value.replace(/\{\{([\s\S]*?)\}\}/g, (original, source: string) => {
        const name = html
          ? sanitizeHtml(source, { allowedTags: [], allowedAttributes: {} })
          : source
        const replacement = input.variables[name.trim()]
        return replacement === undefined || !replacement.trim()
          ? original
          : html
            ? escapeWorkflowText(replacement).replace(/\n/g, '<br>')
            : replacement
      })
    let html = render(content.html, true),
      text = render(content.text, false)
    const files = this.repo.contentFiles(input.accountId, content.id).map((file) => {
      if (
        !content.files.some((value) => JSON.stringify(value) === JSON.stringify(file.metadata)) ||
        createHash('sha256').update(file.bytes).digest('hex') !== file.metadata.sha256
      )
        throw new AppError('invalid', 'Library file changed.')
      const cid = file.metadata.contentId ? `${randomUUID()}@volplane.local` : undefined
      if (file.metadata.contentId && cid)
        html = html.replace(/src="cid:([^"]+)"/g, (original, current: string) =>
          current === file.metadata.contentId ? `src="cid:${cid}"` : original
        )
      return {
        bytes: file.bytes,
        metadata: {
          ...file.metadata,
          id: randomUUID(),
          ...(cid ? { contentId: cid } : {})
        } satisfies DraftFile
      }
    })
    if (
      files.length !== content.files.length ||
      draft.fields.attachments.length + files.length > 30 ||
      [...draft.fields.attachments, ...files.map((file) => file.metadata)].reduce(
        (size, file) => size + file.size,
        0
      ) > 20000000
    )
      throw new AppError('invalid', 'Content files exceed the draft limit.')
    const saved = this.repo.addDraftFiles(input.accountId, input.id, files, (current) => {
      if (auto && content.kind === 'signature') {
        current.fields.html = `<p></p>${html}${current.fields.html}`
        current.fields.text = `\n${text}\n${current.fields.text}`
      } else {
        current.fields.html += `<p></p>${html}`
        current.fields.text += `\n${text}`
      }
      current.fields.html = cleanDraftHtml(current.fields.html)
      current.fields.attachments.push(...files.map((file) => file.metadata))
      if (content.kind === 'signature') current.signatureContentId = content.id
      current.revision++
      current.updatedAt = Date.now()
      current.state = 'local'
      return current
    })
    this.changed(saved)
    return draftView(saved)
  }
  applySignature(draft: Draft) {
    const state = this.repo.workflow(draft.accountId),
      content = state.contents.find((content) => content.id === state.signatureId)
    if (
      !content ||
      !{
        new: content.newMessage,
        reply: content.reply,
        replyAll: content.reply,
        forward: content.forward
      }[draft.mode]
    )
      return draftView(draft)
    return this.insert(
      {
        accountId: draft.accountId,
        id: draft.id,
        revision: draft.revision,
        contentId: content.id,
        variables: {}
      },
      true
    )
  }
  contact(input: Request<'contactContext'>): Result<'contactContext'> {
    this.account(input.accountId)
    const names = new Set<string>(),
      matches = new Set<string>()
    // The newest 300 messages with the address in a header (a substring match, checked below).
    for (const message of this.repo.mentioning(input.accountId, [input.address], null, null, 300)) {
      let found = false
      for (const header of [message.from, message.to, message.cc || ''])
        try {
          for (const contact of draftAddresses(header))
            if (contact.address.toLowerCase() === input.address.toLowerCase()) {
              found = true
              if (contact.name) names.add(contact.name)
            }
        } catch {
          /* Received malformed headers do not become contact facts. */
        }
      if (found) matches.add(message.threadId)
    }
    const threads = [...matches]
      .flatMap((id) => {
        const row = this.repo.row(input.accountId, id)
        return row ? [row] : []
      })
      .sort((a, b) => b.date - a.date)
      .slice(0, 12)
    if (!threads.length)
      throw new AppError('invalid', 'There is no mail with this address.')
    return {
      address: input.address,
      names: [...names].slice(0, 5),
      threads,
      cachedMessages: this.repo.cachedMessages(input.accountId),
      provenance: 'downloaded_headers'
    }
  }
}

import { clipped, tokens } from './budget'
import sanitizeHtml from 'sanitize-html'
import { heavyForParser, htmlText } from '../mail/html-tags'
import { createHash } from 'node:crypto'
import type { MailRepository } from '../../data/repository'
import type { Message } from '../../shared/contracts'
import { MAX_TURN_DEPENDENCIES, type AiReason, type AiTurnRecord } from '../../shared/ai'
import { askPeriod, type Period } from '../../shared/calendar'
import { parseDraftAddresses, type DraftView } from '../../shared/drafts'
import { wallTime, type Schedule } from '../../shared/schedules'

// An instant as the user's wall time with its offset ("2026-10-18T14:05+03:00"), so the model reads
// and repeats times in the user's own zone instead of UTC.
export function localStamp(instant: number, zone: string) {
  const wall = wallTime(instant, zone)
  const minutes = Math.round((Date.parse(`${wall}Z`) - (instant - (((instant % 1000) + 1000) % 1000))) / 60000)
  const sign = minutes < 0 ? '-' : '+'
  const size = Math.abs(minutes)
  return `${wall.slice(0, 16)}${sign}${String(Math.floor(size / 60)).padStart(2, '0')}:${String(size % 60).padStart(2, '0')}`
}

// An HTML body's text: through the sanitizer, or read linearly when its nesting would make the
// sanitizer's parser take quadratic time or it fails anyway (mail is untrusted).
const htmlBodyText = (html: string) => {
  if (heavyForParser(html)) return htmlText(html)
  try {
    return sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} })
  } catch {
    return htmlText(html)
  }
}

// A message whose body is not downloaded yet (its list details only) is sent as its preview,
// said as such, so an answer never claims to have read what it hasn't.
export const PREVIEW_ONLY = '[Only the preview of this message is downloaded; its full text is not available.]'
const bodyText = (message: Message) =>
  message.partial
    ? `${message.preview ?? ''}\n${PREVIEW_ONLY}`.trim()
    : message.text || htmlBodyText(message.html)
export function mailText(message: Message) {
  return {
    id: message.id,
    threadId: message.threadId,
    from: message.from,
    to: message.to,
    date: new Date(message.date).toISOString(),
    subject: message.subject,
    text: bodyText(message)
  }
}

// What a message or a conversation said when AI read it: a change to either makes what was
// written from it stale. Labels are not part of it, so reading or archiving leaves a summary or a
// quote current; a label a tool result stated is a dependency of its own (`labelsKey`).
export const revision = (messages: Message[]) =>
  createHash('sha256').update(JSON.stringify(messages.map(mailText))).digest('hex')
export const messageRevision = (message: Message) => revision([message])

// An answer's dependency set: everything it was produced from, as it was then. A message ID maps
// to the message's content revision, and `labels:<message ID>` to the label facts a tool result
// stated about that message ("+INBOX -UNREAD": carried or not), only the labels it stated. Label
// facts accompany a message the set holds, so they never count toward its cap. `draft:<ID>` and
// `timer:<ID>` map a draft or timer a tool result showed to its revision (`draftRevision`,
// `timerRevision`). `split:<thread ID>` maps a conversation a split listing showed to its local
// Important/Other correction then ("default" for none), which the split's membership depends on.
export type Dependencies = Map<string, string>
const LABELS = 'labels:'
const DRAFT = 'draft:'
const TIMER = 'timer:'
const SPLIT = 'split:'
export const labelsKey = (messageId: string) => `${LABELS}${messageId}`
export const draftKey = (id: string) => `${DRAFT}${id}`
export const timerKey = (id: string) => `${TIMER}${id}`
export const splitKey = (threadId: string) => `${SPLIT}${threadId}`
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
// What a draft said when a result showed it: its revision and fields, and whether it is still a
// draft or is being sent, sent or discarded.
export const draftRevision = (draft: DraftView) =>
  hash([
    draft.revision,
    draft.fields,
    draft.state === 'sent' || draft.state === 'discarded'
      ? draft.state
      : draft.sendId
        ? 'sending'
        : 'draft'
  ])
// What a timer was when a result listed it: when it is due and on what condition, its state and
// generation (an edit, resume or cancel moves it), and a scheduled send's subject.
export const timerRevision = (timer: Schedule) =>
  hash([
    timer.kind,
    timer.generation,
    timer.state,
    timer.dueAt,
    timer.zone,
    timer.condition,
    timer.threadId,
    timer.draftId,
    timer.kind === 'send' ? timer.subject : null
  ])
// Where a dependency check reads the drafts and timers it holds; without it, none is current.
export type Records = {
  draft: (id: string) => DraftView | null
  timers: () => Schedule[]
  // Local split corrections by conversation.
  corrections: () => Record<string, string>
}
const facts = (value: string) =>
  new Map(value.split(' ').filter(Boolean).map((fact) => [fact.slice(1), fact[0] === '+']))
const factText = (value: Map<string, boolean>) =>
  [...value]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([label, carried]) => `${carried ? '+' : '-'}${label}`)
    .join(' ')
// What a result states about a message's labels: for each of `labels`, whether it carries it.
export const labelFacts = (message: Message, labels: readonly string[]) =>
  factText(new Map(labels.map((label) => [label, message.labels.includes(label)])))
// Label facts and split corrections accompany conversations the set holds, so they don't count.
const counted = (keys: Iterable<string>) =>
  [...keys].filter((key) => !key.startsWith(LABELS) && !key.startsWith(SPLIT)).length
// Adds entries to a dependency set, all or none. False when one contradicts what the set already
// holds (a message changed, or a label went another way, since the answer first saw it) or the set
// would hold more than `cap` entries. Label facts about one message are joined.
export function addDependencies(
  depends: Dependencies,
  entries: Iterable<readonly [string, string]>,
  cap: number,
  tupleCap = MAX_TURN_DEPENDENCIES
) {
  const merged = new Map<string, string>()
  for (const [key, value] of entries) {
    const held = merged.get(key) ?? depends.get(key)
    if (held === undefined || held === value) {
      merged.set(key, value)
      continue
    }
    if (!key.startsWith(LABELS)) return false
    const joined = facts(held)
    for (const [label, carried] of facts(value)) {
      if (joined.get(label) === !carried) return false
      joined.set(label, carried)
    }
    merged.set(key, factText(joined))
  }
  const added = [...merged.keys()].filter((key) => !depends.has(key))
  if (depends.size + added.length > tupleCap) return false
  if (counted(depends.keys()) + counted(added) > cap) return false
  for (const [key, value] of merged) depends.set(key, value)
  return true
}

// Everything in a dependency set is still as it was: every message cached, unchanged, readable by
// Ask AI and carrying or lacking each label a result stated, and every draft and timer unchanged.
export function dependenciesCurrent(
  repo: MailRepository,
  accountId: string,
  depends: Dependencies,
  eligible: (message: Message) => boolean,
  records?: Records
) {
  const ids = new Set(
    [...depends.keys()]
      .filter((key) => !key.startsWith(DRAFT) && !key.startsWith(TIMER) && !key.startsWith(SPLIT))
      .map((key) => (key.startsWith(LABELS) ? key.slice(LABELS.length) : key))
  )
  const messages = new Map(repo.messagesById(accountId, [...ids]).map((value) => [value.id, value]))
  if (messages.size !== ids.size) return false
  let timers: Map<string, Schedule> | null = null
  let corrections: Record<string, string> | null = null
  for (const [key, value] of depends) {
    if (key.startsWith(SPLIT)) {
      if (!records) return false
      corrections ??= records.corrections()
      if ((corrections[key.slice(SPLIT.length)] ?? 'default') !== value) return false
      continue
    }
    if (key.startsWith(DRAFT)) {
      const draft = records?.draft(key.slice(DRAFT.length))
      if (!draft || draftRevision(draft) !== value) return false
      continue
    }
    if (key.startsWith(TIMER)) {
      if (!records) return false
      timers ??= new Map(records.timers().map((timer) => [timer.id, timer]))
      const timer = timers.get(key.slice(TIMER.length))
      if (!timer || timerRevision(timer) !== value) return false
      continue
    }
    const labels = key.startsWith(LABELS)
    const message = messages.get(labels ? key.slice(LABELS.length) : key)
    if (!message || !eligible(message)) return false
    if (labels) {
      const stated = facts(value)
      if (labelFacts(message, [...stated.keys()]) !== factText(stated)) return false
    } else if (value !== messageRevision(message)) return false
  }
  return true
}

// Ask AI reads downloaded mail only, most relevant first, within a total budget. Each group has
// its own share, so a long open conversation still leaves room for related mail.
const TOTAL = { messages: 40, tokens: 23040 }
export type MailReason = Exclude<AiReason, 'tool'>
const GROUPS = {
  conversation: { messages: 20, share: .56 },
  search: { messages: 8, share: .25 },
  correspondent: { messages: 8, share: .25 },
  topic: { messages: 10, share: .3 },
  recent: { messages: 12, share: .3 }
}
// Related mail from one other conversation, so a long thread cannot fill a group.
const PER_THREAD = 3
// A topic match must score at least this share of the best match's bm25 relevance.
const RELEVANCE = 0.3
const PEOPLE = 6
const TERMS = 12

const STOPWORDS = new Set(
  `about above after again against all also and answer answered any anything are around arrive arrived arrives ask asked back been before being below between both but came can come comes could did does doing done down during each else email emails even ever every everything few find for from further get gets give got had happen happened has have having her here hers him his how into its just know last latest let like list mail mails make many mention mentioned message messages more most much need new not now off once only other our out over own past please receive received recent recently regarding replied reply respond said same say says send sent she should show since some something still such summarise summarize summary tell than that the their them then there these they thing things this those thread threads through today too under until very want was were what when where which while who whom whose why will with would write wrote yesterday yet you your yours
  acaba ait ama ancak anlat başka bana beni benim bir biraz bize bizim bugün bul burada cevap cevapla çok daha dair diye dün eğer gelen geçen gerek gerekiyor gibi giden göster hakkında hangi hani hem hep her hiç için ile ise kadar kendi kim kime kimden konu konusu lazım listele mail mailler maili mesaj mesajlar mesajı mı mi nasıl ne neden nedir nerede niye olan olarak oldu olsun önce özetle özet sana sen sonra söyle şey şimdi şu tüm var veya yani yanıt yanıtla yok zaman
  january february march april june july august september october november december monday tuesday wednesday thursday friday saturday sunday week weeks month months year years day days hafta ay yıl sene gün ocak şubat mart nisan mayıs haziran temmuz ağustos eylül ekim kasım aralık pazartesi salı çarşamba perşembe cuma cumartesi pazar`.split(
    /\s+/
  )
)

// Salient words of a text for full-text search: letters and digits, stopwords and short words
// removed, in order of first appearance.
export function salientTerms(text: string) {
  return [
    ...new Set(
      text
        .toLowerCase()
        .normalize('NFC')
        .split(/[^\p{L}\p{N}]+/u)
        .filter(
          (word) => (/\d/.test(word) ? word.length >= 2 : word.length >= 3) && !STOPWORDS.has(word)
        )
    )
  ]
}
// One FTS5 query term. Longer words match as a prefix of their stem, so suffixes still match
// ("invoices", "faturayı"); numbers match exactly.
export const ftsTerm = (word: string) =>
  /^\d+$/.test(word) || word.length < 4
    ? `"${word}"`
    : `"${word.length >= 6 ? word.slice(0, Math.max(5, word.length - 2)) : word}"*`

export function addresses(header: string | undefined) {
  if (!header?.trim()) return []
  try {
    return parseDraftAddresses(header).map((value) => ({
      name: value.name,
      address: value.address.toLowerCase()
    }))
  } catch {
    // A malformed received header still names its addresses.
    return [...header.matchAll(/[^\s<>,;"']+@[^\s<>,;"']+\.[^\s<>,;"']+/g)].map((match) => ({
      name: '',
      address: match[0].toLowerCase()
    }))
  }
}
export const junk = (message: Message) =>
  message.labels.some((label) => label === 'TRASH' || label === 'SPAM')
// Mail Ask AI may read for a question: anything outside Trash and Spam, and the open
// conversation's own messages when it lives only there.
export function askEligible(repo: MailRepository, accountId: string, threadId: string | null) {
  const thread = threadId ? repo.thread(accountId, threadId) : null
  const junkOnly = !!thread?.messages.length && thread.messages.every(junk)
  return (message: Message) => !junk(message) || (junkOnly && message.threadId === threadId)
}

// Plain body text without quoted history, trimmed to a length.
export function body(message: Message, limit: number) {
  const text = bodyText(message)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => !/^\s*>/.test(line))
    .join('\n')
    .replace(/[ \t ]+/g, ' ')
    .replace(/\n\s*\n\s*(\n\s*)+/g, '\n\n')
    .trim()
  return text.length > limit ? `${text.slice(0, limit).trimEnd()} …` : text
}

export type AskMail = {
  message: Message
  reason: MailReason
  item: {
    id: string
    threadId: string
    from: string
    to: string
    cc?: string
    date: string
    subject: string
    text: string
    // Its files, by the id read_attachment takes.
    attachments?: { id: string; name: string; type: string; size: number }[]
  }
}

// What main resolved for one question: the open conversation, the matches of the search on
// screen and the chat's earlier answers that are still eligible, from its own records.
export type AskScope = {
  threadId: string | null
  // The conversation open on screen, which alone may be read from Trash or Spam when it lives only
  // there; a stored summary chat's conversation that is not on screen never is. Defaults to threadId.
  open?: string | null
  search: string[]
  history: { question: string; cited: string[] }[]
  // Tokens of the total budget kept free for the open conversation's summary.
  reserve?: number
  // The budgets' multiple for the model's context window (`contextScale`), 1 by default.
  tokenLimit?: number
  threadOnly?: boolean
  scale?: number
}

// A message's files as Ask AI's mail lists them (not those shown in its body), by the id
// read_attachment takes: `<message id>/<part id>`.
export const files = (message: Message) =>
  message.attachments
    .filter((file) => file.contentDisposition !== 'inline')
    .slice(0, 20)
    .map((file) => ({ id: `${message.id}/${file.id}`, name: file.filename.slice(0, 200), type: file.mimeType.slice(0, 100), size: file.size }))
// Assembles the mail for one Ask AI question from the local cache, in priority order: the open
// conversation, the active search, other mail with the conversation's people, the question's
// topic (and the chat's earlier topic and sources), then recent mail in the named period, or
// recent mail at all when nothing else applies. Every message appears once.
export function askContext(
  repo: MailRepository,
  account: { id: string; email: string },
  input: AskScope,
  question: string,
  now: number,
  zone: string
) {
  const included = new Map<string, AskMail>()
  const used = { messages: 0, tokens: input.reserve ?? 0 }
  const scale = input.scale ?? 1
  const total = { messages: Math.round(TOTAL.messages * scale), tokens: input.tokenLimit ?? TOTAL.tokens }
  const share = (reason: MailReason) => ({
    messages: Math.round(GROUPS[reason].messages * scale),
    tokens: Math.floor(total.tokens * (input.threadOnly ? 1 : GROUPS[reason].share))
  })
  const groups = new Map<
    MailReason,
    { messages: number; tokens: number; threads: Map<string, number> }
  >()
  const add = (message: Message, reason: MailReason, limit = share(reason)) => {
    const group = groups.get(reason) ?? {
      messages: 0,
      tokens: 0,
      threads: new Map<string, number>()
    }
    groups.set(reason, group)
    const remaining = Math.min(total.tokens - used.tokens, limit.tokens - group.tokens)
    if (
      remaining <= 0 ||
      included.has(message.id) ||
      used.messages >= total.messages ||
      group.messages >= limit.messages
    )
      return false
    if (reason !== 'conversation' && (group.threads.get(message.threadId) ?? 0) >= PER_THREAD)
      return false
    const bodyLimit = Math.floor(Math.min(remaining, limit.tokens * .65, total.tokens * (reason === 'conversation' ? .1 : .04)))
    const item = {
      id: message.id,
      threadId: message.threadId,
      from: message.from.slice(0, 500),
      to: message.to.slice(0, 2000),
      ...(message.cc ? { cc: message.cc.slice(0, 2000) } : {}),
      date: localStamp(message.date, zone),
      subject: message.subject.slice(0, 1000),
      text: clipped(body(message, Math.min(50000, Math.max(1000, bodyLimit * 6))), bodyLimit),
      ...(files(message).length ? { attachments: files(message) } : {})
    }
    const size = tokens(JSON.stringify(item)) + 1
    if (used.tokens + size > total.tokens || group.tokens + size > limit.tokens)
      return false
    included.set(message.id, { message, reason, item })
    used.messages++
    used.tokens += size
    group.messages++
    group.tokens += size
    group.threads.set(message.threadId, (group.threads.get(message.threadId) ?? 0) + 1)
    return true
  }
  const period: Period | null = askPeriod(question, now, zone)

  // The conversation as the user sees it; Trash and Spam copies only when it lives there and is the
  // one open on screen.
  const thread = input.threadId ? repo.thread(account.id, input.threadId) : null
  const onScreen = (input.open === undefined ? input.threadId : input.open) === input.threadId
  const shown = thread
    ? thread.messages.some((m) => !junk(m)) || !onScreen
      ? thread.messages.filter((m) => !junk(m))
      : thread.messages
    : []
  for (const message of [...shown].reverse()) add(message, 'conversation')

  for (const message of input.threadOnly ? [] : repo.messagesById(account.id, input.search))
    if (!junk(message)) add(message, 'search')

  // People of the open conversation other than the account's own sending addresses, the most
  // frequent first; a sender counts twice.
  const own = new Set([
    account.email.toLowerCase(),
    ...repo.sentFrom(account.id).flatMap((h) => addresses(h).map((a) => a.address))
  ])
  const weight = new Map<string, number>(),
    names = new Map<string, string>()
  for (const message of shown)
    for (const [header, value] of [
      [message.from, 2],
      [message.to, 1],
      [message.cc, 1]
    ] as const)
      for (const { name, address } of addresses(header)) {
        if (own.has(address)) continue
        weight.set(address, (weight.get(address) ?? 0) + value)
        if (name && !names.has(address)) names.set(address, name)
      }
  const people = [...weight.keys()].sort((a, b) => weight.get(b)! - weight.get(a)!).slice(0, PEOPLE)
  const counted = new Map<string, number>()
  for (const message of input.threadOnly ? [] : repo.mentioning(account.id, people, input.threadId, period, 120)) {
    const mentioned = [message.from, message.to, message.cc]
      .flatMap(addresses)
      .map((value) => value.address)
    const matched = people.filter((address) => mentioned.includes(address))
    if (matched.length && add(message, 'correspondent'))
      for (const address of matched) counted.set(address, (counted.get(address) ?? 0) + 1)
  }

  // Earlier answers' sources stay in view for follow-ups, then full-text matches for the
  // question, the chat's recent questions and the open conversation's subject.
  const cited = input.history.flatMap((turn) => turn.cited).reverse()
  for (const message of repo.messagesById(account.id, [...new Set(cited)].slice(0, 20)))
    if (!input.threadOnly && !junk(message)) add(message, 'topic')
  const terms = [
    ...new Set([
      ...salientTerms(question).slice(0, 8),
      ...input.history
        .slice(-2)
        .flatMap((turn) => salientTerms(turn.question))
        .slice(0, 4),
      ...salientTerms(shown.at(-1)?.subject ?? '').slice(0, 4)
    ])
  ].slice(0, TERMS)
  let matched = 0
  if (!input.threadOnly && terms.length) {
    const matches = repo.ranked(account.id, terms.map(ftsTerm).join(' OR '), period, 80)
    const best = matches[0]?.score ?? 0
    for (const { message, score } of matches)
      if (score <= best * RELEVANCE && message.threadId !== input.threadId && add(message, 'topic'))
        matched++
  }

  // A question without a matching topic ("what came in yesterday?") reads the period's mail, or
  // the newest mail when nothing else applies; alone, it may use the whole budget.
  if (!input.threadOnly && !matched && (period || (!included.size && /\b(inbox|recent|latest|newest|unread|catch me up|anything new|what.s new|today|this week|updates)\b|gelen kutu|son (?:postalar|mesajlar)|bugün/iu.test(question)))) {
    const room = included.size ? share('recent') : total
    for (const message of repo.scopeMessages(
      account.id,
      { query: null, from: period?.from ?? null, to: period?.to ?? null },
      80
    ).messages)
      if (message.threadId !== input.threadId) add(message, 'recent', room)
  }

  const order: MailReason[] = ['conversation', 'search', 'correspondent', 'topic', 'recent']
  const mail = [...included.values()].sort(
    (a, b) =>
      order.indexOf(a.reason) - order.indexOf(b.reason) ||
      (a.reason === 'conversation' ? a.message.date - b.message.date : 0)
  )
  return {
    mail,
    people: [...counted.keys()]
      .sort((a, b) => counted.get(b)! - counted.get(a)!)
      .map((address) => (names.get(address) || address).slice(0, 200)),
    period,
    // Tokens of the total budget still free once the mail and the reserve are counted.
    remaining: Math.max(0, total.tokens - used.tokens)
  }
}

// Summaries Volplane AI wrote earlier, sent with Ask AI's mail as their own group: the open
// conversation's always when it fits the reserve, then those of other conversations already
// included, within this share of what the mail left.
export const SUMMARIES = { count: 6, tokens: 3000, each: 1000 }
export type AskSummary = {
  record: AiTurnRecord
  item: { threadId: string; subject: string; onScreen: boolean; outdated: boolean; summary: string }
}
// A summary as one JSON line. Citations to messages that were not sent are dropped, so a model
// that copies them cannot cite mail it never saw.
export function summaryItem(
  record: AiTurnRecord,
  current: string | null,
  onScreen: boolean,
  sent: ReadonlySet<string> | null
): AskSummary {
  // Citations are written one way ([m:a, m:b]) whether or not they are filtered, so the size
  // reserved for a summary before the mail is chosen is the size of what is sent.
  const text = record.answer.replace(/\[m:([^\]]{1,512})\]/g, (_match, ids: string) => {
    const kept = ids
      .split(/[,\s]+/)
      .map((part) => part.replace(/^m:/, ''))
      .filter((id) => !!id && (!sent || sent.has(id)))
    return kept.length ? `[${kept.map((id) => `m:${id}`).join(', ')}]` : ''
  })
  return {
    record,
    item: {
      threadId: record.source.threadId ?? '',
      subject: record.source.subject.slice(0, 300),
      onScreen,
      outdated: current !== record.source.revision,
      summary: clipped(text, SUMMARIES.each)
    }
  }
}
export const summarySize = (summary: AskSummary) => tokens(JSON.stringify(summary.item)) + 1

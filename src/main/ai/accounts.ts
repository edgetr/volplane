import { z } from 'zod'
import type { MailRepository } from '../../data/repository'
import type { AiMailAuthorization, AiProvider } from '../../shared/ai'

export type AiAccount = { id: string; email: string; name: string; label?: string }
// The record earlier versions kept the user's mail-sharing choices in. A key entered is all the
// permission AI needs now; the record keeps only the revisions approved sends are bound to.
const Permissions = z.object({
  legacyAccount: z.string().nullable(),
  revision: z.number().int().nonnegative(),
  revisions: z.record(z.string(), z.object({ openai: z.number().int().nonnegative(), anthropic: z.number().int().nonnegative(), openrouter: z.number().int().nonnegative(), chatgpt: z.number().int().nonnegative().optional() }).strict()).default({}),
  accounts: z.record(z.string(), z.object({
    openai: z.boolean(), anthropic: z.boolean(), openrouter: z.boolean()
  }).strict())
}).strict()
const KEY = 'aiMailConsent:v1'
const CONFIGURATION = 'aiConfigurationRevision:v1'
const configurationRevision = (repo: MailRepository) => repo.setting(CONFIGURATION, (value) => z.number().int().nonnegative().parse(value), 0)
// Per account: a change to the keys an account uses fences only the accounts using them.
const CONFIGURATIONS = 'aiConfigurationRevisions:v1'
const configurationRevisions = (repo: MailRepository) =>
  repo.setting(CONFIGURATIONS, (value) => z.record(z.string(), z.number().int().nonnegative()).parse(value), {} as Record<string, number>)

// Capture migration ownership before protected-key loading can fail and before the
// account manager can admit a new mailbox. Null is a durable decision too.
export function captureLegacyAiAccount(repo: MailRepository): string | null {
  const stored = repo.setting('aiLegacyAccount:v1', value => z.object({ accountId: z.string().nullable() }).strict().parse(value), null)
  if (stored) return stored.accountId
  const original = typeof repo.accounts === 'function' ? repo.accounts()[0]?.id ?? null : repo.account()?.id ?? null
  repo.saveSetting('aiLegacyAccount:v1', { accountId: original })
  return original
}

// Used by the send/schedule owner immediately before submitting an AI-approved message: the
// accounts it names still exist and the keys, provider, model and effort they use are unchanged.
export function aiAuthorizationValid(repo: MailRepository, authorization: AiMailAuthorization) {
  const stored = repo.setting(KEY, (value) => Permissions.parse(value), null)
  const configurations = configurationRevisions(repo)
  const configured = authorization.configurations
    ? authorization.configurations.length === authorization.accountIds.length &&
      authorization.accountIds.every((id) => authorization.configurations!.find((entry) => entry.accountId === id)?.revision === (configurations[id] ?? 0))
    : configurationRevision(repo) === authorization.configurationRevision
  return !!stored && configured && authorization.accountIds.length === authorization.accountRevisions.length &&
    new Set(authorization.accountIds).size === authorization.accountIds.length &&
    authorization.accountIds.every((id) => !!repo.account(id) &&
      authorization.accountRevisions.find((entry) => entry.accountId === id)?.revision === (stored.revisions[id]?.[authorization.provider] ?? 0))
}

// SQLite remains the only owner of account settings; provider keys stay in the encrypted key owner.
export class AiAccountPolicy {
  constructor(private repo: MailRepository) {
    if (!this.read()) this.repo.saveSetting(KEY, { legacyAccount: captureLegacyAiAccount(repo), revision: 0, accounts: {} })
  }
  private read() {
    return this.repo.setting(KEY, (value) => Permissions.parse(value), null)
  }
  authorization(provider: AiProvider, accountIds: string[]): AiMailAuthorization {
    const current = this.read()
    const configurations = configurationRevisions(this.repo)
    return { provider, accountIds, configurationRevision: configurationRevision(this.repo), accountRevisions: accountIds.map((accountId) => ({ accountId, revision: current?.revisions[accountId]?.[provider] ?? 0 })),
      configurations: accountIds.map((accountId) => ({ accountId, revision: configurations[accountId] ?? 0 })) }
  }
  // The keys, provider, model or effort of these accounts changed: what they authorized ends. The
  // global epoch moves too, for authorizations made before epochs were per account.
  configurationChanged(accountIds: string[]) {
    this.repo.saveSetting(CONFIGURATION, configurationRevision(this.repo) + 1)
    const current = configurationRevisions(this.repo)
    this.repo.saveSetting(CONFIGURATIONS, { ...current, ...Object.fromEntries(accountIds.map((id) => [id, (current[id] ?? 0) + 1])) })
  }
}

export const normalizeAccountLabel = (value: string) => value.normalize('NFKC').toLocaleLowerCase('en-US').replace(/\s+/gu, ' ').trim()
const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// Account references inside a denial, a condition, a hypothetical or a description of past use
// do not authorize sending. Resolve these through the explicit clarification instead. Polite
// requests such as "could you send ..." remain affirmative; "could I/we send ..." do not.
const UNCERTAIN_SENDER = /\b(?:no|not|never|without|avoid(?:ing)?|except|excluding|neither|nor|unless|if|when|whenever|provided|assuming|maybe|perhaps|possibly|hypothetical(?:ly)?|suppos(?:e|ing)|imagine|whether|consider|refrain(?:ing)?|refuse(?:d)?|forbid(?:den)?|prohibit(?:ed)?|prevent(?:ed)?|stop|previously|earlier|formerly)\b|\b(?:don|doesn|didn|won|wouldn|shouldn|can|couldn|isn|aren)['’]t\b|\bcannot\b|\b(?:would|could|should|might|may|can)\s+(?:i|we|one|someone|it|a user|the user|send(?:ing)?|us(?:e|ing)|be)\b|\b(?:instead of|rather than|used to|last time|in case|in the event|as long as|on condition|only after|subject to)\b|\b(?:hayır|hayir|değil|degil|asla|eğer|eger|olmadan)\b/u
const REQUEST_PREFIX = `(?:please\\s+)?(?:(?:can|could|would|will)\\s+you\\s+(?:please\\s+)?|i\\s+(?:want|need)(?:\\s+you)?\\s+to\\s+|let['’]s\\s+)?`
const OUTBOUND_VERB = '(?:send|reply|respond|forward|draft|write|compose|schedule)'
const SEND_DIRECTIVE = new RegExp(`^${REQUEST_PREFIX}(?:${OUTBOUND_VERB}|use)\\b`, 'u')
// Inline account selection admits a small command grammar, not arbitrary prose before
// "using". A longer instruction can name its account first ("Use Personal. Draft ...") or
// answer the account question. This leaves requested message content without From authority.
const MESSAGE_OBJECT = '(?:(?:(?:this|that|the|a|an|my)\\s+)?(?:mail|email|message|reply|forward|draft)|it|this|that)'
// Free-form names here would also admit purpose clauses ("to explain using Personal").
// An address or the user's literal person reference is unambiguous; other prose asks.
const RECIPIENT = '(?:this\\s+person|that\\s+person|the\\s+recipient|[^\\s@,;!?<>]+@[^\\s@,;!?<>]+)'
const SIMPLE_OUTBOUND = new RegExp(`^${REQUEST_PREFIX}${OUTBOUND_VERB}(?:\\s+${MESSAGE_OBJECT})?(?:\\s+to\\s+${RECIPIENT})?\\s+$`, 'u')
const DIRECT_OUTBOUND = new RegExp(`^${REQUEST_PREFIX}${OUTBOUND_VERB}\\s+$`, 'u')
const DIRECT_USE = new RegExp(`^${REQUEST_PREFIX}$`, 'u')
const OUTBOUND_TAIL = new RegExp(`^(?:to\\s+(?:${RECIPIENT}|[\\p{L}][\\p{L}\\p{M}'’-]*)(?:\\s+about\\s+[^.!?;]+)?|with\\s+(?:a\\s+)?(?:(?:short|brief)\\s+)?(?:reply|response|message))[.!?]?$`, 'u')
// Requested content and narrative descriptions are data, even when the user typed them. Ask
// for the account separately so an identity written in a body/subject cannot become its From.
const MESSAGE_CONTENT = /\b(?:body|text|subject|content|wording|quote[ds]?|verbatim|exactly|say(?:ing)?|says|stat(?:e|ing)|mention(?:ing)?|explain(?:ing)?|includ(?:e|ing)|containing)\b|(?:^|[^0-9]):(?![0-9])/u
const DESCRIPTIVE_USE = /\b(?:i|we|he|she|they|someone)\s+(?:am|are|was|were|is|have|had|will|would|might|may|can|could|used|sent|send|use|using)\b/u
const SOURCE_MAIL = /\b(?:mail|email|message|conversation|thread|note|letter|correspondence)\b/u

function outboundReference(words: string, match: RegExpMatchArray) {
  const preposition = /^(using|from|via|with|use)\b/u.exec(match[0])?.[1]
  const before = words.slice(0, match.index)
  const after = words.slice(match.index! + match[0].length).trimStart()
  const ownClause = !after || /^[.!?;](?:\s|$)/u.test(after)
  // A named account used "as an example" or "in a sentence" is still requested content.
  // Use ends its own directive; sender commands may continue only with an outgoing clause.
  if (!ownClause && (preposition === 'use' || !OUTBOUND_TAIL.test(after))) return false
  // "The email from/via/with Personal" identifies source material, not its outgoing From.
  // These prepositions are admitted only immediately after the outbound command itself.
  if (preposition === 'from' || preposition === 'via' || preposition === 'with')
    return DIRECT_OUTBOUND.test(before)
  if (preposition === 'use') return DIRECT_USE.test(before)
  if (preposition === 'using') {
    if (!SIMPLE_OUTBOUND.test(before)) return false
    if (/\b(?:reply|respond|forward)\b/u.test(before) && SOURCE_MAIL.test(before)) return false
    return true
  }
  return false
}

function onlyAccountQuotations(words: string, accounts: AiAccount[], clarifying: boolean) {
  const references = new Set(accounts.flatMap((account) => [account.email, account.label].filter((value): value is string => !!value).map(normalizeAccountLabel)))
  const word = (value: string | undefined) => !!value && /[\p{L}\p{N}]/u.test(value)
  const closing: Record<string, string> = { '"': '"', "'": "'", '“': '”', '‘': '’', '`': '`' }
  for (let index = 0; index < words.length; index++) {
    const opener = words[index]!
    if (!['"', "'", '“', '”', '‘', '’', '`'].includes(opener)) continue
    if (["'", '’'].includes(opener) && word(words[index - 1]) && word(words[index + 1])) continue
    const close = closing[opener]
    if (!close) return false
    let end = index + 1
    for (; end < words.length; end++) {
      if (words[end] === '\\') { end++; continue }
      if (words[end] !== close) continue
      if (["'", '’'].includes(close) && word(words[end - 1]) && word(words[end + 1])) continue
      break
    }
    if (end === words.length || !references.has(normalizeAccountLabel(words.slice(index + 1, end)))) return false
    const before = words.slice(0, index)
    const after = words.slice(end + 1)
    const senderLabel = /(?:^|\b)(?:using|from|via|with|use)\s+(?:my\s+)?$/u.test(before)
    const answerLabel = clarifying && /^(?:(?:use|using|from|via|with)\s+)?(?:my\s+)?$/u.test(before) && /^(?:\s+(?:mail|email|account))?(?:,?\s+please)?[.!]?$/u.test(after)
    if (!senderLabel && !answerLabel) return false
    index = end
  }
  return true
}

function affirmativeReference(words: string, expression: RegExp, clarification = false) {
  for (const match of words.matchAll(expression)) {
    const following = words.slice(match.index + match[0].length)
    if (/^\s*(?:(?:mail|email|account)\s+)?(?:or\b|and\b|[&/])/u.test(following)) continue
    const reference = match[1]!
    const start = match.index + match[0].lastIndexOf(reference)
    // A literal account label can itself contain words such as "If" or "Never". Exclude only
    // that matched identity from the intent check; surrounding user text keeps all its meaning.
    const intent = `${words.slice(0, start)} account ${words.slice(start + reference.length)}`
    if ((clarification || outboundReference(words, match)) &&
      !UNCERTAIN_SENDER.test(intent) && !MESSAGE_CONTENT.test(intent) && !DESCRIPTIVE_USE.test(intent) &&
      (clarification || SEND_DIRECTIVE.test(intent))) return true
  }
  return false
}

// Only sender phrases in the current user request select an account. A recipient, source
// message, model argument, previous action or the selected mailbox never supplies a default.
export function explicitSender(question: string, accounts: AiAccount[], clarifying = false): AiAccount | null {
  const normalized = normalizeAccountLabel(question)
  const words = clarifying
    ? normalized.replace(/^(?:my (?:email(?: address)?|mail|account) is |i (?:am using|use) |i['’]m using )/u, '')
    : normalized
  if (!onlyAccountQuotations(words, accounts, clarifying)) return null
  const mentioned = new Set<string>()
  const chosen = new Map<string, AiAccount>()
  for (const account of accounts) {
    for (const reference of [account.email, account.label].filter((value): value is string => !!value)) {
      const name = normalizeAccountLabel(reference)
      const escaped = escapePattern(name).replace(/ /g, '\\s+')
      const opening = `(?:^|\\b)(?:using|from|via|with|use)\\s+(?:my\\s+)?["'“”]?(${escaped})["'“”]?`
      const boundary = `(?=\\s|[.,!?;:](?:\\s|$)|$)`
      // Count even an unclosed reference before admitting any account. Otherwise "from Work
      // using Personal" would discard Work and silently choose the closed Personal reference.
      if (new RegExp(`${opening}${boundary}`, 'u').test(words)) mentioned.add(account.id)
      // A label prefix in prose ("with Personal thoughts") does not name a sending account.
      // Require an account noun or the end of that clause, rather than a following space.
      const sender = new RegExp(`${opening}(?:\\s+(?:mail|email|account)${boundary}|(?=\\s*[.,!?;:](?:\\s|$)|\\s*$))`, 'gu')
      const answer = new RegExp(`^(?:(?:use|using|from|via|with)\\s+)?(?:my\\s+)?["'“”]?(${escaped})["'“”]?(?:\\s+(?:mail|email|account))?(?:,?\\s+please)?[.!]?$`, 'gu')
      if (affirmativeReference(words, sender) || (clarifying && affirmativeReference(words, answer, true))) {
        chosen.set(account.id, account)
        mentioned.add(account.id)
      }
    }
  }
  return mentioned.size === 1 && chosen.size === 1 ? [...chosen.values()][0]! : null
}

export const SENDER_QUESTION = 'Choose a sending account in the From dropdown.'

import { z } from 'zod'
import { Delivery } from './deliveries'
import { Split } from './workflow'
import { Header } from './drafts'
import { AGENT_FILES, AGENT_LIMITS, AgentAccessSchema, AgentRunStateSchema, CodingAgentSchema } from './agents'

const Id = z.string().min(1).max(200)
const Empty = z.object({}).strict()
// `chatgpt` is the user's ChatGPT plan through Sign in with ChatGPT; the others take an API key.
export const AiProvider = z.enum(['openai', 'anthropic', 'openrouter', 'chatgpt'])
export type AiProvider = z.infer<typeof AiProvider>
export const AI_PROVIDERS = AiProvider.options
// How much a model should think before answering, by the names providers use for it. Which of
// them a model takes differs (OpenAI's `none` and `minimal`, Claude's `xhigh` and `max`), so a
// model lists its own (`AiModel.reasoning`) and the choice is kept per provider and model.
export const AI_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export const AiEffort = z.enum(AI_EFFORTS)
export type AiEffort = z.infer<typeof AiEffort>
// `default` sends nothing and lets the provider decide; the others are sent as that provider's
// own effort parameter.
export const AiReasoning = z.enum(['default', ...AI_EFFORTS])
export type AiReasoning = z.infer<typeof AiReasoning>
// What a model offers: its levels, lowest first, and the one the provider uses when none is sent
// (when the provider says).
export const AiModelReasoning = z
  .object({ levels: z.array(AiEffort).min(1).max(AI_EFFORTS.length), default: AiEffort.optional() })
  .strict()
export type AiModelReasoning = z.infer<typeof AiModelReasoning>
export const AiModel = z
  .object({
    slug: Id,
    name: z.string().min(1).max(200),
    free: z.boolean().optional(),
    // USD per million input and output tokens, when the provider lists a fixed price (OpenRouter).
    price: z.object({ prompt: z.number().nonnegative(), completion: z.number().nonnegative() }).strict().optional(),
    // Provider-reported creation time, when known; newest first in the picker.
    created: z.number().optional(),
    featured: z.boolean().optional(),
    // The effort levels it accepts; absent when it takes none or the provider doesn't say.
    reasoning: AiModelReasoning.optional(),
    // False when the provider lists the model's parameters and tools are not among them.
    tools: z.boolean().optional(),
    // The most output tokens a request may ask for, when the provider lists it (Anthropic).
    output: z.number().int().positive().optional(),
    // The files it reads, when the provider lists them (`fileInputs` decides when it doesn't).
    files: z.array(z.enum(['image', 'pdf'])).max(2).optional(),
    // The tokens of input it reads, when the provider lists it (`contextScale`).
    context: z.number().int().positive().optional()
  })
  .strict()
export type AiModel = z.infer<typeof AiModel>
// How much mail a request may carry, as a multiple of what fits a 128,000-token model: the model's
// own context window decides, from what the provider lists, else the provider's usual window. A
// larger window takes more mail, up to four times as much.
export function contextScale(provider: AiProvider, model: AiModel | undefined) {
  const tokens = model?.context ?? (provider === 'openrouter' ? 128000 : 200000)
  return Math.min(4, Math.max(1, Math.floor((tokens / 128000) * 2) / 2))
}
// Whether a model reads images and PDFs sent with a request. What the provider lists decides;
// without a list, Claude and OpenAI models read both, and on OpenRouter a PDF is always read (it is
// turned into text for a model that can't take the file) but an image only by a model that says so.
export function fileInputs(provider: AiProvider, model: AiModel | undefined) {
  if (model?.files) return { image: model.files.includes('image'), pdf: provider === 'openrouter' || model.files.includes('pdf') }
  return { image: provider !== 'openrouter', pdf: true }
}
// Which provider a pasted key is for, by its prefix; null when the prefix doesn't say (the user
// picks).
export function keyProvider(key: string): AiProvider | null {
  const value = key.trim()
  if (value.startsWith('sk-ant-')) return 'anthropic'
  if (value.startsWith('sk-or-')) return 'openrouter'
  if (value.startsWith('sk-')) return 'openai'
  return null
}
// The model a new key starts on (the newest listed first): a fast, inexpensive one for mail, and on
// OpenRouter the free router, so nothing paid is chosen for the user. ChatGPT lists its models in
// its own order and starts on the first. Any other is a choice in Settings.
export function recommendedModel(provider: AiProvider, models: readonly Pick<AiModel, 'slug'>[]) {
  const pick =
    provider === 'chatgpt'
      ? models[0]
      : provider === 'openrouter'
      ? models.find((model) => model.slug === 'openrouter/free')
      : provider === 'anthropic'
        ? models.find((model) => /haiku/i.test(model.slug))
        : models.find((model) => /^gpt-[\d.]+-mini$/.test(model.slug))
  return (pick ?? models[0])?.slug ?? null
}
// The level a model runs at: the one chosen if the model still offers it, else the provider's
// default, so a level a model dropped (or one chosen for another model) is never sent.
export function effortOf(
  chosen: AiReasoning | undefined,
  model: { reasoning?: AiModelReasoning } | null | undefined
): AiReasoning {
  return chosen && chosen !== 'default' && model?.reasoning?.levels.includes(chosen) ? chosen : 'default'
}
// Effort levels by model family, for providers whose model lists carry only ids (OpenAI) or may
// carry no capabilities (Anthropic). First match wins; no match, or no levels, means the model
// offers none, so nothing is shown or sent for a family not listed here. Anthropic's list is read
// first (`capabilities.effort`); OpenRouter lists each model's own (`reasoning.supported_efforts`).
type Family = readonly [pattern: RegExp, levels: readonly AiEffort[], fallback?: AiEffort]
const family = (table: readonly Family[], id: string): AiModelReasoning | undefined => {
  const match = table.find(([pattern]) => pattern.test(id.toLowerCase()))
  return match?.[1].length ? { levels: [...match[1]], ...(match[2] ? { default: match[2] } : {}) } : undefined
}
// OpenAI: `reasoning.effort` on the Responses API, from each model's page at
// developers.openai.com/api/docs/models (October 2026). o-series pages don't list levels; every
// o-series reasoning model takes low, medium and high.
const OPENAI_FAMILIES: readonly Family[] = [
  // Pro models run at one level and chat snapshots don't reason; o1-mini and o1-preview take none.
  [/-(?:pro|chat)(?:-|$)|^o1-(?:mini|preview)/, []],
  [/^gpt-6(?:\.\d+)?-astra/, ['low', 'medium', 'high', 'xhigh', 'max']],
  [/^gpt-6\.\d+-sol/, ['low', 'medium', 'high', 'xhigh', 'max'], 'medium'],
  [/^gpt-6(?:\.\d+)?-(?:sol|terra|luna)/, ['none', 'low', 'medium', 'high', 'xhigh', 'max'], 'medium'],
  [/^gpt-5\.(?:[6-9]|\d{2})/, ['none', 'low', 'medium', 'high', 'xhigh', 'max'], 'medium'],
  [/^gpt-5\.5/, ['none', 'low', 'medium', 'high', 'xhigh'], 'medium'],
  [/^gpt-5\.[24]/, ['none', 'low', 'medium', 'high', 'xhigh'], 'none'],
  [/^gpt-5\.1/, ['none', 'low', 'medium', 'high'], 'none'],
  [/^gpt-5(?:-mini|-nano)?(?:-\d{4}-\d{2}-\d{2})?$/, ['minimal', 'low', 'medium', 'high']],
  [/^o\d/, ['low', 'medium', 'high']]
]
export const openAiReasoning = (id: string) => family(OPENAI_FAMILIES, id)
// Anthropic: `output_config.effort` (platform.claude.com/docs/en/build-with-claude/effort). Models
// before Claude Opus 4.5, and Haiku 4.5, take none. `listed` is what the Models API says the
// model takes, when it says; the family still gives the default (high, except medium on Opus 5.5
// and 5.6, Sonnet 5.6 and Haiku 5.5).
const CLAUDE_FAMILIES: readonly Family[] = [
  [/^claude-(?:opus-5-[56]|sonnet-5-6|haiku-5-5)/, ['low', 'medium', 'high', 'xhigh', 'max'], 'medium'],
  [/^claude-(?:fable|mythos|opus-5|opus-4-[78]|sonnet-5|haiku-5)/, ['low', 'medium', 'high', 'xhigh', 'max'], 'high'],
  [/^claude-(?:opus|sonnet)-4-6/, ['low', 'medium', 'high', 'max'], 'high'],
  [/^claude-opus-4-5/, ['low', 'medium', 'high'], 'high']
]
export function anthropicReasoning(id: string, listed?: readonly AiEffort[]): AiModelReasoning | undefined {
  const known = family(CLAUDE_FAMILIES, id)
  if (!listed) return known
  return listed.length ? { levels: [...listed], ...(known?.default ? { default: known.default } : {}) } : undefined
}
// Claude's Messages API requires max_tokens, and thinking counts toward it. The key is the user's
// own, so a request asks for all the model allows: the Models API's `max_tokens` for it, else its
// family's.
const CLAUDE_OUTPUT: readonly [RegExp, number][] = [
  [/^claude-(?:opus-4-[6-9]|sonnet-4-6|[a-z]+-(?:[5-9]|\d{2})(?:-|$))/, 128000],
  [/^claude-(?:opus-4-5|sonnet-4|haiku-4|3-7-sonnet)/, 64000],
  [/^claude-opus-4/, 32000]
]
export function anthropicOutput(id: string, listed?: number) {
  return listed ?? CLAUDE_OUTPUT.find(([pattern]) => pattern.test(id))?.[1] ?? 8192
}
export const AiError = z
  .object({
    message: z.string().max(1000),
    code: z.string().max(100).nullable(),
    param: z.string().max(200).nullable(),
    status: z.number().int().nullable(),
    requestId: z.string().max(200).nullable(),
    // setup: the key is missing or rejected; usage: credit, quota or rate limit;
    // retry: transient; stop: the request itself was refused.
    recovery: z.enum(['setup', 'usage', 'retry', 'stop'])
  })
  .strict()
export type AiError = z.infer<typeof AiError>
export const AiTask = z.enum(['ask', 'summary', 'replies', 'write'])
export type AiTask = z.infer<typeof AiTask>
export const WriteAction = z.enum(['draft', 'rewrite', 'shorten', 'formal', 'friendly', 'translate'])
export type WriteAction = z.infer<typeof WriteAction>
// Why Ask AI looked at a message: the open conversation, the active search, other mail with the
// open conversation's people, the question's topic, or recent mail (in the question's period).
export const AiReason = z.enum(['conversation', 'search', 'correspondent', 'topic', 'recent', 'tool'])
export type AiReason = z.infer<typeof AiReason>
// What Ask AI gathered beyond the messages themselves, for the coverage line.
export const AiContext = z
  .object({
    // The open conversation's people whose other mail was included, most included first.
    people: z.array(z.string().max(200)).max(10),
    // The period the question named ("last week"), when one was recognised.
    period: z.string().max(60).nullable(),
    // Conversations whose stored summary was sent along, the open conversation's first.
    summaries: z.array(Id).max(10).optional()
  })
  .strict()
export type AiContext = z.infer<typeof AiContext>
// A thread source has threadId and no context; an Ask AI source has context, and the open
// conversation as threadId when there was one.
export const AiSource = z
  .object({
    accountId: Id,
    threadId: Id.nullable(),
    revision: z.string().length(64),
    messageIds: z.array(Id).max(200),
    messages: z
      .array(
        z
          .object({
            id: Id,
            threadId: Id,
            from: z.string().max(500),
            subject: z.string().max(1000),
            date: z.number(),
            reason: AiReason.optional()
          })
          .strict()
      )
      .max(200),
    subject: z.string().max(1000),
    context: AiContext.nullable()
  })
  .strict()
  .refine((value) => (value.threadId !== null || value.context !== null) && (value.messageIds.length > 0 || (value.threadId === null && value.context !== null)))
export type AiSource = z.infer<typeof AiSource>
// The mail list on screen, so Volplane AI can say where the user is.
export const AskView = z.enum(['inbox', 'starred', 'trash', 'spam', 'done', 'reminders'])
export type AskView = z.infer<typeof AskView>
// What the user is looking at when asking, and which chat it continues. Main chooses the mail
// itself and keeps the chat's answers, so neither earlier answers nor search matches come from
// the renderer.
export const AskInput = z
  .object({
    accountId: Id,
    // Chosen locally in From; never supplied by the model.
    senderAccountId: Id.nullable().optional(),
    threadId: Id.nullable(),
    // The search on screen, by its request ID; main reads the matches from that search session.
    search: Id.nullable(),
    chat: z.string().uuid(),
    // Earlier answered turns of this chat, by request ID. A chat that continues a summary starts
    // with the summary's request ID.
    history: z.array(z.string().uuid()).max(400),
    compact: z.boolean().optional(),
    view: AskView.optional()
  })
  .strict()
export type AskInput = z.infer<typeof AskInput>
export const AiReply = z.object({ label: z.string().max(60), body: z.string().max(8000) }).strict()
// The http(s) address AI text may open a link to: the URL exactly as `new URL` reads it, its
// fragment included. One carrying credentials is refused, since they would ride past the comparison.
export function linkKey(value: string): string | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null
  const key = `${url.origin}${url.pathname}${url.search}${url.hash}`
  return key.length <= 4096 ? key : null
}
export const AI_LINKS = 100
export const AiCitations = z
  .object({
    cited: z.array(Id).max(200),
    invalid: z.array(z.string().max(128)).max(200),
    // The answer's links whose exact address (`linkKey`) was in what its request sent the model:
    // mail, files and tool results read, the user's own questions. Only these open.
    links: z.array(z.string().max(4096)).max(AI_LINKS).optional()
  })
  .strict()
// A file on this Mac a card attaches (src/main/ai/files.ts): its path, the allowed folder it is in,
// and its size and modification time when the card was made, which approval checks again.
export const AiLocalFile = z
  .object({
    path: z.string().min(1).max(1024),
    name: z.string().min(1).max(255),
    folder: z.string().max(1024),
    size: z.number().int().nonnegative(),
    modified: z.number().int().nonnegative()
  })
  .strict()
export type AiLocalFile = z.infer<typeof AiLocalFile>
// Whether Volplane AI may find and attach files, and in which folders.
export const AiFiles = z
  .object({ enabled: z.boolean(), folders: z.array(z.string().min(1).max(1024)).max(20) })
  .strict()
export type AiFiles = z.infer<typeof AiFiles>
// The IDs a tool showed the model, by kind: a proposal may name only these (or the turn's mail).
export const AiToolIds = z
  .object({
    threads: z.array(Id).max(200).optional(),
    messages: z.array(Id).max(200).optional(),
    drafts: z.array(Id).max(50).optional(),
    labels: z.array(Id).max(200).optional(),
    files: z.array(z.string().min(1).max(1024)).max(50).optional()
  })
  .strict()
export type AiToolIds = z.infer<typeof AiToolIds>
// One tool call Volplane AI made while answering, as a quiet activity line main wrote.
export const AiToolEvent = z
  .object({
    type: z.literal('tool'),
    id: Id,
    tool: z.string().max(60),
    state: z.enum(['running', 'done', 'failed']),
    label: z.string().max(300),
    ids: AiToolIds.optional()
  })
  .strict()
export type AiToolEvent = z.infer<typeof AiToolEvent>
// A recipient of a proposed message, as main validated it: the address came from the user's words
// in the chat or from a header of the account's mail. `new` marks one new to the conversation.
export const AiRecipient = z
  .object({ address: z.email().max(320), name: z.string().max(200), new: z.boolean() })
  .strict()
export type AiRecipient = z.infer<typeof AiRecipient>
// Main captures this permission generation. Renderer/model-supplied copies never grant access;
// only a stored proposal or a send/schedule created by its approval carries it onward.
export const AiMailAuthorization = z.object({
  provider: AiProvider,
  accountIds: z.array(Id).min(1).max(2),
  configurationRevision: z.number().int().nonnegative(),
  accountRevisions: z.array(z.object({ accountId: Id, revision: z.number().int().nonnegative() }).strict()).min(1).max(2),
  // Each account's own configuration epoch (its keys, provider, model, effort). Present on every
  // authorization made since accounts may use their own keys; older ones check the global epoch.
  configurations: z.array(z.object({ accountId: Id, revision: z.number().int().nonnegative() }).strict()).min(1).max(2).optional()
}).strict()
export type AiMailAuthorization = z.infer<typeof AiMailAuthorization>
// What a card shows and approval does; every field is main's, never the model's text as such.
export const AiMessageProposal = z
  .object({
    kind: z.literal('message'),
    // A draft to save or open, a message to send, or a draft to send at a time.
    intent: z.enum(['draft', 'send', 'schedule']),
    mode: z.enum(['new', 'reply', 'replyAll', 'forward']),
    accountId: Id.optional(),
    accountLabel: z.string().max(100).optional(),
    sourceAccountId: Id.optional(),
    authorization: AiMailAuthorization.optional(),
    threadId: Id.nullable(),
    messageId: Id.nullable(),
    from: z.string().max(320),
    to: z.array(AiRecipient).max(20),
    cc: z.array(AiRecipient).max(20),
    bcc: z.array(AiRecipient).max(20),
    subject: z.string().max(1000),
    body: z.string().max(50000),
    // The account's signature for this kind of message, added below the body, as its text.
    signature: z.string().max(20000),
    // The original quoted below a reply or forward, whole, exactly as the draft quotes it; empty
    // when there is none.
    quoted: z.string().max(50000),
    attachments: z
      .array(z.object({ name: z.string().max(300), size: z.number().int().nonnegative() }).strict())
      .max(30),
    // Files from this Mac the draft gets once approved, after the attachments above.
    files: z.array(AiLocalFile).max(10).optional(),
    // The draft the card is tied to, at the revision it shows; null until one is made for it.
    draft: z
      .object({ id: Id, revision: z.number().int().nonnegative(), version: z.number().int().nonnegative() })
      .strict()
      .nullable(),
    dueAt: z.number().nullable(),
    zone: z.string().max(100).nullable()
  })
  .strict()
export type AiMessageProposal = z.infer<typeof AiMessageProposal>
export const AiMailboxAction = z.enum([
  'archive',
  'inbox',
  'trash',
  'untrash',
  'read',
  'unread',
  'star',
  'unstar',
  'addLabel',
  'removeLabel',
  'spam'
])
export type AiMailboxAction = z.infer<typeof AiMailboxAction>
// A mailbox change over conversations frozen when it was proposed.
export const AiMailboxProposal = z
  .object({
    kind: z.literal('mailbox'),
    action: AiMailboxAction,
    label: z.object({ id: Id, name: z.string().max(225) }).strict().nullable(),
    // The search a bulk change was proposed from; null for named conversations.
    query: z.string().max(300).nullable(),
    threads: z
      .array(
        z
          .object({ id: Id, from: z.string().max(300), subject: z.string().max(300), date: z.number() })
          .strict()
      )
      .min(1)
      .max(100)
  })
  .strict()
export type AiMailboxProposal = z.infer<typeof AiMailboxProposal>
export const AiReminderProposal = z
  .object({
    kind: z.literal('reminder'),
    threadId: Id,
    subject: z.string().max(300),
    dueAt: z.number(),
    zone: z.string().max(100),
    condition: z.enum(['always', 'no-reply'])
  })
  .strict()
export const AiLabelProposal = z.object({ kind: z.literal('label'), name: z.string().min(1).max(225) }).strict()
// What a coding task takes along besides its instructions, all as untrusted context: the
// conversation it comes from, that conversation's stored summary, and this chat's recent turns.
export const AgentContext = z.object({ conversation: z.boolean(), summary: z.boolean(), chat: z.boolean() }).strict()
export type AgentContext = z.infer<typeof AgentContext>
// A card from before these existed took the conversation alone.
export const agentContext = (proposal: { threadId: string | null; context?: AgentContext | undefined }): AgentContext =>
  proposal.context ?? { conversation: !!proposal.threadId, summary: false, chat: false }
// An attachment of the conversation's mail a coding task takes along, as `<message ID>/<part ID>`.
export const agentFileKey = (file: { messageId: string; id: string }) => `${file.messageId}/${file.id}`
// A task for the user's coding agent in one of their projects, or in a folder of its own when
// neither `project` nor `newProject` is set (src/main/agents/). The card shows the agent, the
// project, the whole task, the access the agent gets, and what goes along with it.
export const AiAgentProposal = z
  .object({
    kind: z.literal('agent'),
    agent: CodingAgentSchema,
    project: z.object({ path: z.string().min(1).max(1024), name: z.string().max(255) }).strict().nullable(),
    newProject: z.string().min(1).max(100).nullable(),
    task: z.string().min(1).max(AGENT_LIMITS.task),
    threadId: Id.nullable(),
    subject: z.string().max(300),
    access: AgentAccessSchema,
    // An earlier task of this chat to continue, in its session.
    resume: z.object({ run: Id, sessionId: z.string().min(1).max(200) }).strict().nullable(),
    context: AgentContext.optional(),
    // The conversation's attachments written into the task's folder when it starts.
    attachments: z
      .array(
        z
          .object({ messageId: Id, id: Id, name: z.string().min(1).max(255), size: z.number().int().nonnegative() })
          .strict()
      )
      .max(AGENT_FILES.count)
      .optional()
  })
  .strict()
export type AiAgentProposal = z.infer<typeof AiAgentProposal>
export const AiProposal = z.discriminatedUnion('kind', [
  AiMessageProposal,
  AiMailboxProposal,
  AiReminderProposal,
  AiLabelProposal,
  AiAgentProposal
])
export type AiProposal = z.infer<typeof AiProposal>
// What approving did: the operations (Undo undoes them all), the draft, send, timer or label it
// made, a send card shown again because its draft changed, or why it failed.
export const AiOutcome = z
  .object({
    at: z.number(),
    operations: z.array(Id).max(100).optional(),
    // The bulk action the operations belong to; Undo of it reverts every one.
    group: Id.optional(),
    draftId: Id.optional(),
    // The revision of the draft as this card made it, which a card shown again from an edited
    // draft never moves: Discard takes the draft along only while it is still this one.
    draftRevision: z.number().int().nonnegative().optional(),
    sendId: Id.optional(),
    schedule: z.object({ id: Id, generation: z.number().int().nonnegative() }).strict().optional(),
    labelId: Id.optional(),
    // The coding-agent task approving started, as it last stood.
    run: z
      .object({
        id: Id,
        state: AgentRunStateSchema,
        summary: z.string().max(4000),
        error: z.string().max(400).nullable()
      })
      .strict()
      .optional(),
    // What went along with that task; the summary or chat turns no longer current stay out.
    context: z.array(z.enum(['conversation', 'summary', 'chat'])).max(3).optional(),
    changed: z.boolean().optional(),
    message: z.string().max(500).optional()
  })
  .strict()
export type AiOutcome = z.infer<typeof AiOutcome>
export const AiProposalEvent = z
  .object({
    type: z.literal('proposal'),
    id: Id,
    tool: z.string().max(60),
    proposal: AiProposal,
    authorization: AiMailAuthorization.optional(),
    // approving is held while main carries an approval out; a restart finds it failed, never redone.
    state: z.enum(['pending', 'approving', 'approved', 'declined', 'failed', 'undone']),
    outcome: AiOutcome.nullable(),
    // Transient aiDecide edit response; absent from the stored event.
    editApplied: z.boolean().optional()
  })
  .strict()
export type AiProposalEvent = z.infer<typeof AiProposalEvent>
export const AiEvent = z.discriminatedUnion('type', [AiToolEvent, AiProposalEvent])
export type AiEvent = z.infer<typeof AiEvent>
export const NEXT_STEPS = 3
export const NextSteps = z.array(z.string().min(1).max(80)).max(NEXT_STEPS)
// An answer may end with a <next> block of follow-ups the user could ask. It is never part of the
// answer: main takes it off when the answer completes, and a streaming answer hides it as it comes.
// A step that names an address or a link is dropped, so a click never puts words in the user's
// mouth that came from mail.
export function splitNext(text: string): { text: string; next: string[] } {
  const start = text.search(/<next>/i)
  if (start < 0) return { text, next: [] }
  const block = text.slice(start).replace(/^<next>/i, '').replace(/<\/next>[\s\S]*$/i, '')
  const next = block
    .split('\n')
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').replace(/\s+/g, ' ').trim())
    .filter((line) => line && line.length <= 80 && !/[@<>]|https?:|www\./i.test(line) && !/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(line))
  return { text: text.slice(0, start).trimEnd(), next: [...new Set(next)].slice(0, NEXT_STEPS) }
}
const ContextUsage = z.object({
  input: z.number().int().nonnegative(), window: z.number().int().positive(),
  measured: z.boolean(), outside: z.number().int().nonnegative()
}).strict()
const Checkpoint = z.object({
  count: z.number().int().min(1).max(400), hash: z.string().length(64), text: z.string().min(1).max(12000)
}).strict()
export const AiRequest = z
  .object({
    accountId: Id.optional(),
    id: z.string().uuid(),
    provider: AiProvider,
    model: Id,
    reasoning: AiReasoning,
    source: AiSource.nullable(),
    task: AiTask,
    action: WriteAction.nullable(),
    draft: z.object({ id: Id, revision: z.number().int().nonnegative() }).strict().nullable(),
    replies: z.array(AiReply).max(5).nullable(),
    citations: AiCitations.nullable(),
    state: z.enum([
      'streaming',
      'completed',
      'cancelled',
      'failed',
      'incomplete',
      'interrupted',
      'stale'
    ]),
    text: z.string().max(65536),
    responseId: z.string().max(200).nullable(),
    // Provider-reported cost in USD when the provider exposes it (OpenRouter); null otherwise.
    cost: z.number().nonnegative().nullable(),
    error: AiError.nullable(),
    startedAt: z.number(),
    completedAt: z.number().nullable(),
    // Progress while the model thinks, when the provider reports it: the newest reasoning text
    // it streamed (empty when it only announces thinking) and when thinking started and ended.
    // Never answer text, never cached.
    thinking: z.string().max(4096).optional(),
    thinkingStartedAt: z.number().optional(),
    thinkingEndedAt: z.number().optional(),
    // Above 1 while the free router re-sends the request to another free model.
    attempt: z.number().int().min(1).max(10).optional(),
    // Earlier Ask AI turns left out of this request because their mail changed, is gone or
    // moved to Trash or Spam.
    omitted: z.array(z.string().uuid()).max(400).optional(),
    // Ask AI's tool calls and proposals so far, in order.
    events: z.array(AiEvent).max(80).optional(),
    // Whether Volplane AI could use tools on this request; unavailable when the model takes none.
    tools: z.enum(['on', 'unavailable']).optional(),
    contextUsage: ContextUsage.optional(),
    senderClarification: z.boolean().optional(),
    compacting: z.boolean().optional(),
    compacted: z.number().int().positive().optional(),
    memory: z.string().max(12000).optional(),
    moreToCompact: z.boolean().optional(),
    // Follow-ups the answer suggests, offered under the newest answer; asked only on a click.
    next: NextSteps.optional()
  })
  .strict()
export type AiRequest = z.infer<typeof AiRequest>
// One completed turn of a stored chat, as main keeps it in SQLite: the question and answer, who
// answered, the mail it was given and every message it depends on (with that message's revision
// then). A summary is a turn too (kind `summary`, no question): it is the conversation's summary
// card and the first turn of the chat that continues it.
export const MAX_TURN_DEPENDENCIES = 800
export const AiTurnRecord = z
  .object({
    id: z.string().uuid(),
    kind: z.enum(['ask', 'summary']),
    question: z.string().max(4000),
    answer: z.string().max(65536),
    provider: AiProvider,
    model: Id,
    reasoning: AiReasoning,
    startedAt: z.number(),
    completedAt: z.number(),
    cost: z.number().nonnegative().nullable(),
    source: AiSource,
    citations: AiCitations,
    // Message IDs with their content revision, `labels:<message ID>` with the label facts a tool
    // result stated about it, and the drafts and timers results showed (`Dependencies` in
    // src/main/ai/context.ts).
    depends: z.array(z.tuple([Id, z.string().min(1).max(2000)])).max(MAX_TURN_DEPENDENCIES),
    checkpoint: Checkpoint.optional(),
    compacted: z.number().int().positive().optional(),
    omitted: z.array(z.string().uuid()).max(400),
    // The tool calls made while answering and the proposals among them, in order, with each
    // proposal's state and outcome.
    events: z.array(AiEvent).max(80).optional(),
    contextUsage: ContextUsage.optional(),
    senderClarification: z.boolean().optional(),
    next: NextSteps.optional()
  })
  .strict()
export type AiTurnRecord = z.infer<typeof AiTurnRecord>
export const AiChatKind = z.enum(['ask', 'summary'])
// A stored chat in the history list: Ask AI's, or one that continues a conversation's summary
// (titled by that conversation's subject).
export const AiChatItem = z
  .object({
    id: z.string().uuid(),
    kind: AiChatKind,
    threadId: Id.nullable(),
    title: z.string().max(200),
    createdAt: z.number(),
    updatedAt: z.number()
  })
  .strict()
export type AiChatItem = z.infer<typeof AiChatItem>
// A turn as the renderer shows it: the stored answer as a completed request.
export const AiChatTurn = z
  .object({ question: z.string().max(4000), summary: z.boolean(), request: AiRequest })
  .strict()
export type AiChatTurn = z.infer<typeof AiChatTurn>
export const AiChatView = AiChatItem.extend({ turns: z.array(AiChatTurn).max(400) }).strict()
export type AiChatView = z.infer<typeof AiChatView>
// The writing style an account's drafts follow (src/main/ai/style.ts): what the user says about
// themselves, a default style, how they adapt to audiences, and optionally the whole guide in
// their own words (`advanced`). Learned from their sent mail or written by them, and saved only
// when they save it.
export const StyleAudience = z
  .object({
    id: z.string().uuid(),
    name: z.string().trim().min(1).max(80),
    // Who belongs to it, in the user's words: kinds of people, organizations or addresses.
    who: z.string().trim().max(240),
    rules: z.string().trim().min(1).max(1200)
  })
  .strict()
export type StyleAudience = z.infer<typeof StyleAudience>
export const StyleFields = z
  .object({
    about: z
      .object({
        describe: z.string().trim().max(200),
        signOff: z.string().trim().max(80),
        schedulingLink: z.string().trim().max(300).refine((value) => value === '' || /^https:\/\/[^\s<>"]+$/.test(value), 'Use an https link.')
      })
      .strict(),
    prompt: z.string().trim().max(4000),
    audiences: z.array(StyleAudience).max(12),
    advanced: z.string().max(12000).nullable()
  })
  .strict()
export type StyleFields = z.infer<typeof StyleFields>
export const WritingStyle = StyleFields.extend({
  // The summary of how the user writes, from the analysis that learned it.
  summary: z.string().max(12000),
  learnedAt: z.number().nullable(),
  samples: z.number().int().nonnegative(),
  updatedAt: z.number()
}).strict()
export type WritingStyle = z.infer<typeof WritingStyle>
// A run that learns an account's writing style from its sent mail: what it looked at (searches
// and the messages it read, shown as it goes), the summary as it streams, and the style it
// proposes, which the user reviews before saving.
export const StyleRun = z
  .object({
    id: z.string().uuid(),
    accountId: Id,
    state: z.enum(['reading', 'writing', 'completed', 'failed', 'cancelled']),
    startedAt: z.number(),
    completedAt: z.number().nullable(),
    log: z
      .array(
        z
          .object({
            kind: z.enum(['search', 'read']),
            label: z.string().max(300),
            count: z.number().int().nonnegative().nullable(),
            at: z.number()
          })
          .strict()
      )
      .max(80),
    // What the run is looking at now: a list of sent mail, or one message being read.
    view: z
      .union([
        z
          .object({
            kind: z.literal('search'),
            label: z.string().max(300),
            results: z
              .array(z.object({ to: z.string().max(300), subject: z.string().max(300), snippet: z.string().max(300), date: z.number() }).strict())
              .max(12)
          })
          .strict(),
        z
          .object({
            kind: z.literal('message'),
            to: z.string().max(300),
            subject: z.string().max(300),
            date: z.number(),
            text: z.string().max(2000)
          })
          .strict()
      ])
      .nullable(),
    text: z.string().max(16000),
    draft: StyleFields.extend({ summary: z.string().max(12000) }).strict().nullable(),
    samples: z.number().int().nonnegative(),
    people: z.number().int().nonnegative(),
    provider: AiProvider.nullable(),
    model: Id.nullable(),
    cost: z.number().nonnegative().nullable(),
    error: z.string().max(500).nullable()
  })
  .strict()
export type StyleRun = z.infer<typeof StyleRun>
// A reply written with a style that is not saved yet, to try it on a conversation. It is only
// shown: it never becomes a draft and is never sent.
export const StylePreview = z
  .object({
    id: z.string().uuid(),
    accountId: Id,
    threadId: Id,
    provider: AiProvider,
    model: Id,
    state: z.enum(['streaming', 'completed', 'failed', 'cancelled']),
    text: z.string().max(20000),
    error: z.string().max(500).nullable(),
    cost: z.number().nonnegative().nullable()
  })
  .strict()
export type StylePreview = z.infer<typeof StylePreview>
export const AiProviderState = z
  .object({
    provider: AiProvider,
    configured: z.boolean(),
    lastFour: z.string().max(4).nullable(),
    verifiedAt: z.number().nullable(),
    // The ChatGPT account signed in, for `chatgpt` (its email).
    account: z.string().max(320).nullable().optional()
  })
  .strict()
export type AiProviderState = z.infer<typeof AiProviderState>
export const OrganizationStatus = z.object({
  id: z.string().uuid(),
  accountId: Id,
  at: z.number(),
  state: z.enum(['running', 'completed', 'failed', 'cancelled']),
  provider: AiProvider,
  model: Id,
  cost: z.number().nonnegative().nullable(),
  added: z.number().int().nonnegative(),
  source: AiSource.nullable(),
  error: z.string().max(1000).nullable()
}).strict()
export type OrganizationStatus = z.infer<typeof OrganizationStatus>
// The newest sorting by topic: `added` splits it created, `sorted` conversations it placed in a
// split, and when the next may start (`nextAt`, later after each failure in a row).
export const TopicStatus = OrganizationStatus.extend({
  sorted: z.number().int().nonnegative(),
  failures: z.number().int().nonnegative(),
  nextAt: z.number()
}).strict()
export type TopicStatus = z.infer<typeof TopicStatus>
export const AiStatus = z
  .object({
    // disconnected: no key for the active provider; reconnect: the provider rejected the key.
    connection: z.enum(['disconnected', 'connected', 'reconnect']),
    provider: AiProvider.nullable(),
    providers: z.array(AiProviderState).length(AI_PROVIDERS.length),
    // Whether the account on screen uses the shared keys or its own.
    keys: z.enum(['shared', 'own']).optional(),
    accountId: Id.nullable().optional(),
    // Each account's provider under the keys it uses (shared or its own), and whether it is ready.
    accountProviders: z.array(z.object({ accountId: Id, provider: AiProvider.nullable(), connected: z.boolean() }).strict()).max(100).optional(),
    models: z.array(AiModel).max(2000),
    // When the model list was last fetched from the provider.
    modelsAt: z.number().nullable(),
    selectedModel: Id.nullable(),
    // The level chosen for the selected model; `default` when none, or when it no longer offers it.
    reasoning: AiReasoning,
    modelState: z.enum(['empty', 'loading', 'ready', 'error']),
    error: AiError.nullable(),
    notice: z.string().max(1000).nullable(),
    request: AiRequest.nullable(),
    organization: OrganizationStatus.nullable().optional(),
    topics: TopicStatus.nullable().optional(),
    // Conversations of the account on screen with a drafted reply waiting on its card.
    autoDrafts: z.array(Id).max(400).optional(),
    // Drafting replies is running for the account on screen (shown in the activity indicator).
    drafting: z.boolean().optional(),
    delivery: z.object({
      version: z.number(), running: z.boolean(), cost: z.number().nullable()
    }).strict().optional(),
    // Learning the writing style of the account on screen, and a preview of it.
    style: StyleRun.nullable().optional(),
    stylePreview: StylePreview.nullable().optional(),
    // Costs read back after recent requests finished, by request ID, so an answer still gets
    // its cost when a newer request is the one shown.
    costs: z
      .array(z.object({ id: z.string().uuid(), cost: z.number().nonnegative() }).strict())
      .max(20)
  })
  .strict()
export type AiStatus = z.infer<typeof AiStatus>
export const WritingPreferences = z
  .array(z.object({ id: z.string().uuid(), text: z.string().max(500), createdAt: z.number() }).strict())
  .max(50)
// How the user writes to one person in one account (src/main/ai/people.ts).
export const PersonMemory = z
  .object({
    address: z.email().max(320),
    name: z.string().max(200),
    note: z.string().min(1).max(400),
    source: z.enum(['learned', 'user']),
    updatedAt: z.number(),
    // How many of the user's messages to them the learned note was written from.
    samples: z.number().int().nonnegative()
  })
  .strict()
export type PersonMemory = z.infer<typeof PersonMemory>
export const PeopleMemory = z.array(PersonMemory).max(500)
// Drafting replies in the background (src/main/ai/drafting.ts), per account: off until the user
// turns it on, only for mail that arrives after that. `allow` always gets a draft considered and
// `block` never does; each entry is an address or a domain written as @example.com.
const Sender = z.string().trim().toLowerCase().regex(/^(?:[^\s@]+@[^\s@]+\.[^\s@]+|@[^\s@]+\.[^\s@]+)$/).max(320)
export const AutoDraftSettings = z
  .object({
    enabled: z.boolean(),
    enabledAt: z.number().nullable(),
    allow: z.array(Sender).max(200),
    block: z.array(Sender).max(200)
  })
  .strict()
export type AutoDraftSettings = z.infer<typeof AutoDraftSettings>
// What drafting decided for one incoming message: a draft card in a stored chat, no reply needed
// (with why), or a failure that is not retried for that message.
export const AutoDraftItem = z
  .object({
    threadId: Id,
    messageId: Id,
    state: z.enum(['drafted', 'skipped', 'failed']),
    chat: z.string().uuid().nullable(),
    turn: z.string().uuid().nullable(),
    proposal: Id.nullable(),
    reason: z.string().max(300),
    at: z.number(),
    cost: z.number().nonnegative().nullable()
  })
  .strict()
export type AutoDraftItem = z.infer<typeof AutoDraftItem>
export const AutoDraftStatus = z
  .object({
    settings: AutoDraftSettings,
    drafted: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    cost: z.number().nonnegative().nullable(),
    running: z.boolean(),
    error: z.string().max(500).nullable()
  })
  .strict()
export type AutoDraftStatus = z.infer<typeof AutoDraftStatus>
export const aiRequests = {
  aiStatus: Empty,
  aiDeliveries: z.object({ all: z.boolean() }).strict(),
  aiDeliveryConsent: z.object({
    accountId: Id,
    allow: z.boolean(),
    previous: z.literal(false).optional()
  }).strict(),
  aiReceived: z.object({ accountId: Id, id: z.string().uuid(), undo: z.string().uuid().optional() }).strict(),
  // Key settings name the account they were made for; main refuses them for another one.
  aiSetKey: z.object({ provider: AiProvider, key: z.string().trim().min(8).max(512), accountId: Id.optional() }).strict(),
  aiRemoveKey: z.object({ provider: AiProvider, accountId: Id.optional() }).strict(),
  aiProvider: z.object({ provider: AiProvider, accountId: Id.optional() }).strict(),
  // Sign in with ChatGPT in the browser for the keys the account uses; Cancel stops waiting for it.
  aiChatGpt: z.object({ accountId: Id.optional() }).strict(),
  aiChatGptCancel: Empty,
  aiModels: Empty,
  aiUsage: Empty,
  aiModel: z.object({ slug: Id, accountId: Id.optional() }).strict(),
  // The level for one model (the selected one when none is named); main refuses a level the model
  // doesn't list.
  aiReasoning: z.object({ effort: AiReasoning, model: Id.optional(), accountId: Id.optional() }).strict(),
  // The account uses its own keys, or the shared ones again (which removes its own).
  aiKeyScope: z.object({ accountId: Id, own: z.boolean() }).strict(),
  aiSource: z.object({ accountId: Id, threadId: Id }).strict(),
  aiGenerate: z
    .object({
      source: AiSource.optional(),
      ask: AskInput.optional(),
      task: AiTask.optional(),
      prompt: z.string().trim().max(4000),
      action: WriteAction.optional(),
      draft: z
        .object({ id: Id, revision: z.number().int().nonnegative(), text: z.string().max(20000) })
        .strict()
        .optional()
    })
    .strict()
    .refine((value) => {
      const task = value.task ?? 'ask'
      return (
        (task === 'write') === !!(value.draft && value.action) &&
        (task !== 'ask' || !!value.prompt) &&
        (value.action !== 'draft' || !!value.prompt) &&
        (value.action !== 'translate' || !!value.prompt) &&
        // Ask AI chooses its own mail; the other tasks work on one conversation (optional for writing).
        (task === 'ask') === !!value.ask &&
        (task === 'ask' ? !value.source : task === 'write' || !!value.source) &&
        (!value.source || value.source.context === null)
      )
    }, 'Incomplete AI request.'),
  aiSummary: z.object({ accountId: Id, threadId: Id }).strict(),
  aiPreferences: z.object({ accountId: Id }).strict(),
  aiSavePreference: z
    .object({ accountId: Id, id: z.string().uuid().optional(), text: z.string().trim().min(1).max(500) })
    .strict(),
  aiDeletePreference: z.object({ accountId: Id, id: z.string().uuid() }).strict(),
  aiAutoDraftStatus: z.object({ accountId: Id }).strict(),
  aiSaveAutoDraft: z
    .object({ accountId: Id, enabled: z.boolean(), allow: AutoDraftSettings.shape.allow, block: AutoDraftSettings.shape.block })
    .strict(),
  // The draft waiting for a conversation, as the chat that holds its card.
  aiAutoDraft: z.object({ accountId: Id, threadId: Id }).strict(),
  aiFiles: Empty,
  // Turns finding files on or off, removes folders or restores the defaults; adds none.
  aiSaveFiles: AiFiles,
  // Adds a folder Volplane AI may use, picked in the system folder picker.
  aiChooseFolder: Empty,
  aiPeople: z.object({ accountId: Id }).strict(),
  aiSavePerson: z
    .object({ accountId: Id, address: z.email().max(320), note: z.string().trim().min(1).max(400) })
    .strict(),
  aiForgetPerson: z.object({ accountId: Id, address: z.email().max(320) }).strict(),
  aiStyle: z.object({ accountId: Id }).strict(),
  aiLearnStyle: z.object({ accountId: Id }).strict(),
  aiCancelStyle: z.object({ accountId: Id }).strict(),
  aiSaveStyle: z
    .object({
      accountId: Id,
      style: StyleFields,
      summary: z.string().max(12000),
      // The run whose analysis this saves, when it came from one.
      run: z.string().uuid().nullable()
    })
    .strict(),
  aiForgetStyle: z.object({ accountId: Id }).strict(),
  aiPreviewStyle: z.object({ accountId: Id, threadId: Id, style: StyleFields }).strict(),
  aiCancelPreview: z.object({ accountId: Id }).strict(),
  aiStyleConversations: z.object({ accountId: Id }).strict(),
  aiCancel: z.object({ id: z.string().uuid() }).strict(),
  // A page of stored chats, newest first, after `before`: the last chat of the page shown.
  aiChats: z
    .object({
      accountId: Id,
      before: z.object({ updatedAt: z.number(), id: z.string().uuid() }).strict().optional()
    })
    .strict(),
  // Opens a chat in Ask AI and remembers it as the one ⌘J shows; null reads that chat. An ID
  // without a stored chat (New chat) is remembered as an empty chat.
  aiChat: z.object({ accountId: Id, id: z.string().uuid().nullable() }).strict(),
  aiDeleteChat: z.object({ accountId: Id, id: z.string().uuid() }).strict(),
  aiRestoreChat: z.object({ accountId: Id, id: z.string().uuid() }).strict(),
  // The user's answer to a proposal card of a stored turn: approve it, decline it, open its message
  // in the composer, or undo what approving did.
  aiDecide: z
    .object({
      accountId: Id,
      chat: z.string().uuid(),
      turn: z.string().uuid(),
      proposal: Id,
      decision: z.enum(['approve', 'decline', 'open', 'undo', 'edit']),
      // A coding-agent card's agent, project and task as the user set them before starting it.
      agentEdit: z
        .object({
          agent: CodingAgentSchema,
          // The access the card showed; a different setting now refuses the edit.
          access: AgentAccessSchema,
          // Null with no newProject: a folder of its own.
          project: z.string().min(1).max(1024).nullable(),
          newProject: z.string().trim().min(1).max(100).nullable(),
          task: z.string().trim().min(1).max(AGENT_LIMITS.task),
          // What the user kept of what the card takes along; they can only drop.
          context: AgentContext.optional(),
          attachments: z.array(z.string().min(1).max(401)).max(AGENT_FILES.count).optional()
        })
        .strict()
        .optional(),
      edit: z.object({
        senderAccountId: Id,
        to: Header,
        cc: Header,
        bcc: Header,
        subject: Header.max(1000),
        body: z.string().max(50000)
      }).strict().optional(),
      // What the card showed when approved, declined or opened: SHA-256 of `shownPayload(proposal)`.
      // Main acts only on the proposal it hashes to; any other shows the card again as it is now.
      shown: z.string().regex(/^[a-f0-9]{64}$/).optional()
    })
    .strict()
  ,
  aiOrganize: z.object({ accountId: Id }).strict()
}
// A proposal as one canonical text (keys sorted), the payload an approval's `shown` token hashes.
export function shownPayload(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(shownPayload).join(',')}]`
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${shownPayload(entry)}`)
      .join(',')}}`
  return JSON.stringify(value ?? null)
}
export const aiResults = {
  aiStatus: AiStatus,
  aiDeliveries: z.object({
    rows: z.array(Delivery).max(3),
    offer: z.object({ accountId: Id, email: z.string() }).strict().nullable()
  }).strict(),
  aiDeliveryConsent: z.null(),
  aiReceived: z.string().uuid().nullable(),
  aiSetKey: AiStatus,
  aiRemoveKey: AiStatus,
  aiProvider: AiStatus,
  aiChatGpt: AiStatus,
  aiChatGptCancel: AiStatus,
  aiModels: AiStatus,
  aiUsage: z.null(),
  aiModel: AiStatus,
  aiReasoning: AiStatus,
  aiKeyScope: AiStatus,
  aiSource: AiSource,
  aiGenerate: AiStatus,
  aiOrganize: z.object({ splits: z.array(Split).max(8), cost: z.number().nonnegative().nullable() }).strict(),
  aiCancel: AiStatus,
  aiSummary: z
    .object({
      // The summary's request ID: the first turn of the chat that continues it.
      id: z.string().uuid(),
      text: z.string().max(65536),
      model: Id,
      completedAt: z.number(),
      stale: z.boolean(),
      citations: AiCitations,
      // The newest stored chat that continues this summary.
      chat: AiChatView.nullable()
    })
    .strict()
    .nullable(),
  aiChats: z.object({ chats: z.array(AiChatItem).max(100), more: z.boolean() }).strict(),
  aiChat: AiChatView.nullable(),
  aiDeleteChat: z.null(),
  // The restored chat, or null when the deletion can no longer be undone.
  aiRestoreChat: AiChatItem.nullable(),
  aiDecide: AiProposalEvent,
  aiPreferences: WritingPreferences,
  aiSavePreference: WritingPreferences,
  aiDeletePreference: WritingPreferences,
  aiAutoDraftStatus: AutoDraftStatus,
  aiSaveAutoDraft: AutoDraftStatus,
  aiAutoDraft: AiChatView.nullable(),
  aiFiles: AiFiles,
  aiSaveFiles: AiFiles,
  aiChooseFolder: AiFiles,
  aiPeople: PeopleMemory,
  aiSavePerson: PeopleMemory,
  aiForgetPerson: PeopleMemory,
  aiStyle: WritingStyle.nullable(),
  aiLearnStyle: AiStatus,
  aiCancelStyle: AiStatus,
  aiSaveStyle: WritingStyle,
  aiForgetStyle: z.null(),
  aiPreviewStyle: AiStatus,
  aiCancelPreview: AiStatus,
  // Conversations a style can be tried on: this Mac's newest with someone else's message, archived
  // ones included, Trash and Spam left out.
  aiStyleConversations: z
    .array(z.object({ id: Id, subject: z.string().max(300), from: z.string().max(300), date: z.number() }).strict())
    .max(30)
}

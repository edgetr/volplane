import {
  useId,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject
} from 'react'
import { createPortal } from 'react-dom'
import type {
  AiChatView,
  AiProposalEvent,
  AiReason,
  AiRequest,
  AiSource,
  AiStatus,
  AiTask,
  AskInput,
  AskView,
  WriteAction
} from '../shared/ai'
import { splitNext } from '../shared/ai'
import type { Result } from '../shared/contracts'
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronUpIcon,
  CopyIcon,
  RefreshIcon,
  SummaryIcon
} from './icons'
import { displaySender, errorMessage, Hint, IconButton, Kbd, shortDate } from './ui'
import { citationOrder, plainText, StreamingText } from './ai-text'
import { AiText } from './lazy'
import { AiActivity } from './AiActivity'
import { useItemMenu } from './ItemMenu'
import { escapeFor } from './layers'
import { approveKey, ProposalCard, ToolLines } from './AiCards'
import { SenderPicker, useAiSender } from './AiSender'

export type Ai = {
  status: AiStatus | null
  setStatus: (value: AiStatus) => void
  setup: () => void
}
export type AiInput = {
  source?: AiSource
  ask?: AskInput
  task: AiTask
  prompt: string
  action?: WriteAction
  draft?: { id: string; revision: number; text: string }
}

// A key entered is all AI needs: there is no switch to turn it on and nothing to allow.
export const aiReady = (status: AiStatus | null) =>
  !!status && status.connection === 'connected' && !!status.selectedModel
// Whether an account's AI requests have a key to run on that its provider accepted: its own keys
// when it uses them, else the shared ones.
export const accountAiReady = (status: AiStatus | null, accountId: string) => {
  const entry = status?.accountProviders?.find((value) => value.accountId === accountId)
  const provider = entry ? entry.provider : status?.provider
  return !!provider && (entry ? entry.connected : status?.connection === 'connected')
}

// Explicit user requests only. Anything missing opens the setup UI instead.
export async function generate(ai: Ai, input: AiInput) {
  if (!aiReady(ai.status)) {
    ai.setup()
    return null
  }
  const next = await window.volplane.aiGenerate(input)
  ai.setStatus(next)
  return next.request
}


export function liveRequest(
  status: AiStatus | null,
  match: (request: AiRequest) => boolean
): AiRequest | null {
  const request = status?.request
  return request && match(request) ? request : null
}

// What ran and what it used, for the hint beside an AI result: the model, its effort, the cost,
// and lines the caller adds (which mail an answer read).
export const aiDetails = (
  status: AiStatus | null,
  request: AiRequest | null,
  model?: string | null,
  ...more: (string | false | null | undefined)[]
) =>
  [
    modelName(status, request?.model ?? model),
    request?.reasoning && request.reasoning !== 'default' && `${request.reasoning.charAt(0).toUpperCase()}${request.reasoning.slice(1)} effort`,
    request?.cost != null && `Cost ${costLabel(request.cost)}`,
    ...more
  ]
    .filter(Boolean)
    .join('\n')

// While a request streams, AiActivity says what it is doing instead.
const stateLabels: Partial<Record<AiRequest['state'], string>> = {
  cancelled: 'Cancelled',
  stale: 'Mail changed',
  failed: 'Failed',
  incomplete: 'Incomplete',
  interrupted: 'Interrupted'
}
const stopNotes: Partial<Record<AiRequest['state'], string>> = {
  stale: 'stopped because the mail changed',
  failed: 'failed',
  incomplete: 'came back incomplete',
  interrupted: 'was interrupted'
}
// The provider's own figure for a finished request, read back after completion (OpenRouter).
export const costLabel = (cost: number) =>
  cost === 0 ? '$0' : `$${cost.toLocaleString('en-US', { maximumSignificantDigits: 2, maximumFractionDigits: 8 })}`
export const modelName = (status: AiStatus | null, slug: string | null | undefined) =>
  (slug && status?.models.find((model) => model.slug === slug)?.name) || slug || ''
// "Free router" for "Free router (any free model)", and no "Vendor: " prefix.
export const shortModelName = (name: string) =>
  name.replace(/\s*\([^)]*\)\s*$/, '').replace(/^[^:]{1,40}:\s+/, '') || name
// Ended without finishing, other than by the user cancelling.
const retryable = (request: AiRequest | null) => !!request && !!stopNotes[request.state]
// The renderer session grants no clipboard permission, so navigator.clipboard is refused;
// a copy command on a detached selection needs none. Focus returns where it was.
function copyText(text: string) {
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const area = document.createElement('textarea')
  area.value = text
  area.readOnly = true
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.append(area)
  area.select()
  const copied = document.execCommand?.('copy') ?? false
  area.remove()
  active?.focus({ preventScroll: true })
  return copied
}

function AiRecovery({
  ai,
  request,
  onRetry
}: {
  ai: Ai
  request: AiRequest | null
  onRetry?: () => void
}) {
  const recovery = request?.error?.recovery
  // On the ChatGPT plan a usage limit leads with Manage usage (OpenAI's guidelines); Retry follows.
  const plan = recovery === 'usage' && request?.provider === 'chatgpt'
  const usage = recovery === 'usage' && (
    <button
      type="button"
      className="text-button accent"
      onClick={() => void window.volplane.aiUsage({}).catch(() => {})}
    >
      {plan ? 'Manage usage' : 'Open usage page'}
    </button>
  )
  return (
    <>
      {plan && usage}
      {onRetry && recovery !== 'setup' && (
        <button type="button" className={plan ? 'text-button' : 'text-button accent'} onClick={onRetry}>
          Retry
        </button>
      )}
      {!plan && usage}
      {recovery === 'setup' && (
        <button type="button" className="text-button accent" onClick={ai.setup}>
          Open AI settings
        </button>
      )}
    </>
  )
}

function CancelButton({
  ai,
  request,
  onError
}: {
  ai: Ai
  request: AiRequest
  onError: (message: string) => void
}) {
  return (
    <button
      type="button"
      className="text-button"
      onClick={() =>
        void window.volplane
          .aiCancel({ id: request.id })
          .then(ai.setStatus)
          .catch((e) => onError(errorMessage(e)))
      }
    >
      Cancel
    </button>
  )
}

// Footer: what a streaming request is doing (AiActivity), then only what needs attention, with the
// model, effort and cost behind a hint. Cards with their own header (`headed`) hold Cancel and the
// hint there instead.
export function AiMeta({
  ai,
  request,
  headed = false,
  details = [],
  onRetry,
  children
}: {
  ai: Ai
  request: AiRequest | null
  headed?: boolean
  // More lines for the hint.
  details?: (string | false)[]
  onRetry?: () => void
  children?: ReactNode
}) {
  const [error, setError] = useState<string | null>(null)
  const problem = request?.error ?? null
  const streaming = request?.state === 'streaming'
  const state = request && !streaming ? stateLabels[request.state] : undefined
  const about = !headed && !streaming ? aiDetails(ai.status, request, null, ...details) : ''
  return (
    <div className="ai-meta">
      {request && (
        <AiActivity
          request={request}
          model={shortModelName(modelName(ai.status, request.model))}
          notice={streaming ? ai.status?.notice : null}
        />
      )}
      {state && <span className="ai-state">{state}</span>}
      {children}
      {!headed && streaming && request && (
        <CancelButton ai={ai} request={request} onError={setError} />
      )}
      {(problem || error) && (
        <span className="ai-error" role="alert" title={problem?.requestId ?? undefined}>
          {error ?? problem?.message}
        </span>
      )}
      <AiRecovery ai={ai} request={request} onRetry={retryable(request) ? onRetry : undefined} />
      {about && <Hint text={about} />}
    </div>
  )
}

// Title row of an AI card in the reader: the title, then the card's actions, or Cancel while the
// request streams.
function AiHeader({
  ai,
  request,
  title,
  busyTitle,
  children
}: {
  ai: Ai
  request: AiRequest | null
  title: string
  busyTitle: string
  children: ReactNode
}) {
  const [error, setError] = useState<string | null>(null)
  const streaming = request?.state === 'streaming'
  return (
    <header className="ai-card-head">
      <span className="ai-card-title">{streaming ? busyTitle : title}</span>
      {error && (
        <span className="ai-error" role="alert">
          {error}
        </span>
      )}
      <span className="ai-card-actions">
        {streaming && request ? (
          <CancelButton ai={ai} request={request} onError={setError} />
        ) : (
          children
        )}
      </span>
    </header>
  )
}

function AiSkeleton() {
  return (
    <div className="ai-skeleton" aria-hidden="true">
      <span />
      <span />
      <span />
    </div>
  )
}

// A request that stopped before writing anything is one line in place of its card.
function AiStopped({
  ai,
  request,
  what,
  message,
  onRetry
}: {
  ai: Ai
  request: AiRequest
  what: string
  message?: string
  onRetry?: () => void
}) {
  return (
    <div className="ai-line ai-stopped">
      <span className="ai-error" role="alert" title={request.error?.requestId ?? undefined}>
        {message ?? request.error?.message ?? `${what} ${stopNotes[request.state] ?? 'stopped'}.`}
      </span>
      <AiRecovery ai={ai} request={request} onRetry={onRetry} />
    </div>
  )
}

// What still keeps Ask AI from answering where the panel can't set it up in place (no account,
// protected storage unavailable) or once a key is in: the models loading or failing, or no model.
export function AskUnavailable({ ai }: { ai: Ai }) {
  const status = ai.status
  if (!status || aiReady(status)) return null
  const reason =
    status.connection === 'reconnect'
      ? 'The provider rejected the API key.'
      : status.connection !== 'connected'
        ? 'Add an API key in Settings to use AI.'
        : status.modelState === 'loading'
          ? 'Loading models…'
          : status.modelState === 'error'
            ? 'Models could not load.'
            : 'No model is available.'
  return (
    <p className="ai-offline">
      {reason}
      {status.modelState !== 'loading' && (
        <button type="button" className="text-button accent" onClick={ai.setup}>
          Open AI settings
        </button>
      )}
    </p>
  )
}


type Summary = Result<'aiSummary'>

// A stored chat changed on another surface (Ask AI deleted or restored one, or an answer joined
// one), so the other surface can read its chat again once it is idle. Each surface ignores its own.
const chatListeners = new Set<(origin: object) => void>()
export function chatsChanged(origin: object) {
  for (const listener of chatListeners) listener(origin)
}

type ChatRef = { id: string; kind: AiChatView['kind'] }
export const asTurns = (view: AiChatView): AskTurn[] =>
  view.turns.map((turn) => ({ question: turn.question, summary: turn.summary, request: turn.request }))

// One Ask AI conversation, shared by the docked panel and the chat under a summary. Main picks the
// mail for every question and stores the chat's answers; this keeps what is on screen: the turns,
// the question being typed, one submitted question waiting while an answer is written (so a
// follow-up asked mid-answer follows that answer), and the session a question was asked in.
// Ending the session (reset) cancels the answer still being written, and an answer main admits
// after that is cancelled instead of joining the log. `lead` is the summary a chat under it
// starts with, sent first as an earlier turn.
export function useAskChat({
  ai,
  accountId,
  threadId,
  search,
  view,
  lead = null,
  onChanged
}: {
  ai: Ai
  accountId: string | null
  threadId: string | null
  search: string | null
  view?: AskView
  lead?: string | null
  // Another surface changed a stored chat.
  onChanged?: () => void
}) {
  const [turns, setTurns] = useState<AskTurn[]>([])
  const [question, setQuestion] = useState('')
  const sender = useAiSender(accountId)
  const queuedSender = useRef<string | null>(null)
  // A submitted question leaves the field at once and waits here until no answer is being
  // written.
  const [queued, setQueued] = useState<string | null>(null)
  // A new question main has not admitted yet, shown in the log until its answer takes its place.
  const [asking, setAsking] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const chat = useRef<ChatRef>({ id: crypto.randomUUID(), kind: 'ask' })
  const session = useRef(0)
  const origin = useRef({})
  const changed = useRef(onChanged)
  changed.current = onChanged
  useEffect(() => {
    const listener = (from: object) => {
      if (from !== origin.current) changed.current?.()
    }
    chatListeners.add(listener)
    return () => void chatListeners.delete(listener)
  }, [])
  // Snapshots follow the live request; one the service dropped (provider, model or consent
  // changed) no longer streams. A cost read back after a follow-up started reaches its own answer.
  useEffect(() => {
    const status = ai.status
    if (!status) return
    setTurns((previous) => {
      let changed = false
      const next = previous.map((turn) => {
        if (turn.request.id === status.request?.id) {
          if (turn.request === status.request) return turn
          changed = true
          return { ...turn, request: status.request }
        }
        const cost = status.costs.find((value) => value.id === turn.request.id)?.cost ?? turn.request.cost
        const state = turn.request.state === 'streaming' ? 'cancelled' : turn.request.state
        if (cost === turn.request.cost && state === turn.request.state) return turn
        changed = true
        return { ...turn, request: { ...turn.request, cost, state } }
      })
      return changed ? next : previous
    })
  }, [ai.status])
  const live = turns.find((turn) => turn.request.state === 'streaming')?.request ?? null
  const liveRef = useRef(live)
  liveRef.current = live
  // An answer this chat saw being written joined the stored chat once it completed.
  const written = useRef<string | null>(null)
  useEffect(() => {
    const was = written.current
    written.current = live?.id ?? null
    if (
      was &&
      was !== live?.id &&
      turns.some((turn) => turn.request.id === was && turn.request.state === 'completed')
    )
      chatsChanged(origin.current)
  }, [live, turns])
  const cancelledRef = useRef<string | null>(null)
  const cancelLive = () => {
    const current = liveRef.current
    if (current?.state !== 'streaming' || cancelledRef.current === current.id) return
    cancelledRef.current = current.id
    void window.volplane
      .aiCancel({ id: current.id })
      .then(ai.setStatus)
      .catch(() => {})
  }
  // Text that will not be asked goes back to the input, ahead of anything typed since, whole
  // even past the typing limit.
  const restore = (text: string) =>
    setQuestion((current) => (current.trim() ? `${text} ${current}` : text))
  const unqueue = () => {
    if (queued === null) return
    restore(queued)
    setQueued(null)
  }
  // Ends the session and shows another chat: a stored one, or a new one. The waiting question
  // goes back to the field, or is dropped with the field's text when the chat's subject changed.
  const reset = (next: { chat: ChatRef; turns: AskTurn[] }, text: 'keep' | 'clear' = 'keep') => {
    if (text === 'keep') unqueue()
    else {
      setQueued(null)
      setQuestion('')
    }
    session.current++
    cancelLive()
    chat.current = next.chat
    setTurns(next.turns)
    setAsking(null)
    setError(null)
  }
  const end = () => {
    session.current++
    cancelLive()
    setAsking(null)
  }
  useEffect(() => end, [])
  // Asks with the earlier turns' completed answers as the conversation so far, a summary the chat
  // starts with always first; Retry asks the last question again in place.
  const ask = async (text: string, earlier: number, senderAccountId = sender.selected, compact = false) => {
    if (!accountId || pending || live) return false
    const asked = session.current
    setError(null)
    setPending(true)
    if (!compact && earlier >= turns.length) setAsking(text)
    try {
      const done = turns
        .slice(0, earlier)
        .filter((turn) => !turn.manual && turn.request.state === 'completed' && (turn.request.text.trim() || turn.request.events?.some(event => event.type === 'proposal')))
      const first = [...new Set([...(lead ? [lead] : []), ...done.filter((turn) => turn.summary).map((turn) => turn.request.id)])]
      const answers = done.filter((turn) => !turn.summary)
      const history = [
        ...first,
        ...answers.slice(Math.max(0, answers.length - (400 - first.length))).map((turn) => turn.request.id)
      ]
      const request = await generate(ai, {
        task: 'ask',
        prompt: text,
        ask: { accountId, senderAccountId, threadId, search, chat: chat.current.id, history, ...(compact ? { compact: true } : {}), ...(view ? { view } : {}) }
      })
      if (!request) return false
      if (asked !== session.current) {
        if (request.state === 'streaming')
          void window.volplane
            .aiCancel({ id: request.id })
            .then(ai.setStatus)
            .catch(() => {})
        return false
      }
      setTurns((previous) => [...previous.slice(0, earlier), { question: text, request, manual: compact }])
      return true
    } catch (e) {
      if (asked === session.current) setError(errorMessage(e))
      return false
    } finally {
      setPending(false)
      if (asked === session.current) setAsking(null)
    }
  }
  const account = useRef(accountId)
  account.current = accountId
  useEffect(() => {
    if (queued === null || pending || live) return
    const text = queued,
      from = account.current
    setQueued(null)
    // Not asked, or ended by closing or New chat: back to the field, as a question typed there
    // would stay. Another account's field never gets it.
    void ask(text, turns.length, queuedSender.current).then((sent) => {
      if (!sent && from === account.current) restore(text)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queued, pending, live])
  const submit = () => {
    const text = question.trim()
    if (!text || queued !== null) return false
    queuedSender.current = sender.selected
    setQueued(text)
    setQuestion('')
    return true
  }
  // A suggested next step, clicked: asked like a typed question, leaving the field's text alone.
  const askNext = (text: string) => {
    if (queued !== null) return
    queuedSender.current = sender.selected
    setQueued(text)
  }
  // A card's new state, from main's answer to the user's decision on it.
  const patch = (turn: string, event: AiProposalEvent) =>
    setTurns((previous) =>
      previous.map((value) =>
        value.request.id === turn && value.request.events
          ? {
              ...value,
              request: {
                ...value.request,
                events: value.request.events.map((entry) =>
                  entry.type === 'proposal' && entry.id === event.id ? event : entry
                )
              }
            }
          : value
      )
    )
  return {
    accountId,
    sender,
    patch,
    origin,
    turns,
    question,
    setQuestion,
    queued,
    asking,
    pending,
    error,
    live,
    chat,
    idle: !live && !pending && queued === null,
    ask,
    submit,
    askNext,
    compact: () => ask('Compact conversation', turns.length, null, true),
    reset,
    end,
    unqueue,
    cancelLive
  }
}
type AskChat = ReturnType<typeof useAskChat>

const summarized = (count = 0) => `Summarized ${count} earlier ${count === 1 ? 'question' : 'questions'}`

// The turns of a chat as a list of questions and answers, with the question waiting to be asked.
export function AskTurns({
  ai,
  chat,
  onOpenSource,
  onActed,
  summaries = true
}: {
  ai: Ai
  chat: AskChat
  onOpenSource: (info: SourceInfo, messageId: string) => void
  // A card changed mail through these operations.
  onActed?: (operations: string[]) => void
  // Whether a summary the chat starts with is shown among its turns.
  summaries?: boolean
}) {
  const last = chat.turns.length - 1
  // The newest card waiting, which ⌘↵ approves: the one filled button in the chat.
  const lead = chat.turns
    .flatMap((turn) => (turn.request.state === 'completed' ? (turn.request.events ?? []) : []))
    .findLast((event) => event.type === 'proposal' && event.state === 'pending')?.id
  return (
    <>
      {chat.turns.map((turn, index) =>
        !summaries && turn.summary ? null : turn.manual ? (
          <div key={turn.request.id} className="ask-turn">
            {turn.request.state === 'completed'
              ? <div className="ai-meta">
                  <span role="status">{summarized(turn.request.compacted)}</span>
                  <Hint text={aiDetails(ai.status, turn.request)} />
                </div>
              : <AiMeta ai={ai} request={turn.request} />}
          </div>
        ) : (
          <AskAnswer
            key={turn.request.id}
            ai={ai}
            turn={turn}
            accountId={chat.accountId}
            chat={chat.chat.current.id}
            lead={lead}
            onEvent={(event) => {
              chat.patch(turn.request.id, event)
              if (event.state === 'approved' && event.outcome?.operations?.length) onActed?.(event.outcome.operations)
            }}
            onOpenSource={onOpenSource}
            onRetry={
              index === last && chat.queued === null ? () => void chat.ask(turn.question, index) : undefined
            }
            onNext={index === last && chat.idle ? chat.askNext : undefined}
            onAsk={chat.idle ? chat.askNext : undefined}
          />
        )
      )}
      {[chat.asking, chat.queued].map(
        (text, index) =>
          text !== null && (
            <div key={index} className="ask-turn">
              <p className="ask-question">{text}</p>
            </div>
          )
      )}
    </>
  )
}

// How full the model's memory of this chat is: a ring in the question field, opening what it
// remembers and the control that shortens it. Adapted from shadcn AI Elements Context.
function ChatContext({ chat }: { chat: AskChat }) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const usage = chat.turns.findLast(turn => turn.request.contextUsage)?.request.contextUsage
  const notes = [...new Set(chat.turns.flatMap(turn => turn.request.memory ? [turn.request.memory] : []))]
  const completed = chat.turns.filter(turn => turn.request.state === 'completed')
  const latest = completed.at(-1)
  const originals = completed.filter(turn => !turn.manual)
  const ready = latest?.request.moreToCompact ?? (!latest?.manual && originals.length > 1)
  if (!usage && !notes.length && !ready) return null
  const percent = usage ? Math.min(100, Math.ceil(100 * usage.input / usage.window)) : 0
  return (
    <div className="chat-context" onKeyDown={event => {
      if (open && event.key === 'Escape') {
        event.stopPropagation()
        event.preventDefault()
        event.currentTarget.querySelector('button')?.focus()
        setOpen(false)
      }
    }}>
      <IconButton label={usage ? `Chat memory ${percent}% full` : 'Chat memory'} aria-expanded={open} aria-controls={id}
        onClick={() => setOpen(value => !value)}>
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16">
          <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" opacity=".22" strokeWidth="2" />
          <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="2" pathLength="100"
            strokeDasharray={String(percent) + ' 100'} transform="rotate(-90 8 8)" />
        </svg>
      </IconButton>
      {open && <div id={id} className="context-details">
        {usage && <div>{usage.measured ? '' : 'About '}{percent}% of the model’s memory used</div>}
        {!!usage?.outside && <div>{usage.outside} earlier {usage.outside === 1 ? 'question' : 'questions'} no longer remembered</div>}
        {!!notes.length && <details><summary>Show summary of earlier questions</summary>{notes.map((text, i) => <p key={i}>{text}</p>)}</details>}
        <button type="button" className="context-compact" disabled={!ready || !chat.idle}
          onClick={() => { setOpen(false); void chat.compact() }}>Summarize earlier questions</button>
      </div>}
    </div>
  )
}

// The question field: Enter asks, or queues behind the answer being written.
export function AskForm({
  chat,
  input,
  label,
  placeholder,
  disabled,
  className = '',
  onKeyDown,
  onAsked,
  hold
}: {
  chat: AskChat
  input: RefObject<HTMLInputElement | null>
  label: string
  placeholder: string
  disabled: boolean
  className?: string
  onKeyDown?: (event: ReactKeyboardEvent<HTMLInputElement>) => void
  onAsked?: () => void
  // Set while the question can't be asked yet (AI being set up): Enter does this instead and the
  // question stays in the field.
  hold?: () => void
}) {
  return (
    <div className="ask-compose">
    {chat.sender.accounts.length > 1 && <div className="ai-sender-row"><span>From</span><SenderPicker above accounts={chat.sender.accounts} value={chat.sender.selected} onChange={chat.sender.choose} disabled={disabled || chat.queued !== null} /></div>}
    <form
      className={`ask-form ${className}`}
      onSubmit={(event) => {
        event.preventDefault()
        if (hold) hold()
        else if (chat.submit()) onAsked?.()
      }}
    >
      <input
        ref={input}
        aria-label={label}
        placeholder={placeholder}
        value={chat.question}
        maxLength={4000}
        onChange={(event) => chat.setQuestion(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <ChatContext key={chat.chat.current.id} chat={chat} />
      <IconButton
        type="submit"
        className="ask-send"
        label="Ask"
        disabled={!chat.question.trim() || chat.queued !== null || disabled}
      >
        <ArrowUpIcon size={15} />
      </IconButton>
    </form>
    </div>
  )
}

export function ThreadSummary({
  ai,
  accountId,
  threadId,
  messageKey,
  binding = '',
  slot,
  onSlotKeyDown,
  view,
  onSummarize,
  onCite,
  onOpenSource,
  onLeave,
  onActed
}: {
  ai: Ai
  accountId: string
  threadId: string
  // Changes when the open conversation gains or loses messages, so staleness is rechecked.
  messageKey: string
  binding?: string
  // The reader's place for Summarize among the conversation's actions: with no summary on screen
  // (none yet, or hidden) the control is one button there, and nothing stands over the mail.
  // Without a slot (the card on its own) it is a line where the card would be.
  slot?: HTMLElement | null
  // The action row's own arrow keys, which a button drawn into it through a portal must be given.
  onSlotKeyDown?: (event: ReactKeyboardEvent<HTMLButtonElement>) => void
  view?: AskView
  onSummarize: () => void
  onCite: (id: string) => void
  // A source in another conversation; the card's own messages go to onCite.
  onOpenSource?: (info: SourceInfo, messageId: string) => void
  // Escape in the question field gives focus back to the reader.
  onLeave?: () => void
  onActed?: (operations: string[]) => void
}) {
  const [cached, setCached] = useState<Summary>(null)
  // Hide folds away the summary on screen; a newer summary or another conversation shows again.
  const [hidden, setHidden] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  // Reads the summary again when another surface changed the chat under it.
  const [reread, setReread] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const summaryChat = useRef<HTMLDivElement>(null)
  const live = liveRequest(
    ai.status,
    (request) =>
      request.task === 'summary' &&
      request.source?.threadId === threadId &&
      request.source.accountId === accountId
  )
  const completed = live?.state === 'completed' ? live.id : null
  // The chat under the summary starts with the summary itself, so the model knows what it said.
  const lead = cached?.id ?? null
  const chat = useAskChat({
    ai,
    accountId,
    threadId,
    search: null,
    view,
    lead,
    onChanged: () => setReread((value) => value + 1)
  })
  useEffect(() => {
    if (cached) setCached(null)
  }, [accountId, threadId])
  useEffect(() => {
    let active = true
    void window.volplane
      .aiSummary({ accountId, threadId })
      .then((value) => {
        if (active) setCached(value)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [accountId, threadId, messageKey, completed, reread])
  // Another conversation or summary starts its own chat; the stored chat that continues this
  // summary is shown when this card has nothing newer of its own.
  const shownLead = useRef<string | null>(null)
  const stored = cached?.chat ?? null
  useEffect(() => {
    const next = stored ? { chat: { id: stored.id, kind: stored.kind }, turns: asTurns(stored) } : null
    if (shownLead.current !== lead) {
      shownLead.current = lead
      chat.reset(next ?? { chat: { id: crypto.randomUUID(), kind: 'summary' }, turns: [] }, 'clear')
      return
    }
    if (!chat.idle || !next) return
    const answered = chat.turns.filter((turn) => !turn.summary && turn.request.state === 'completed').length
    if (next.chat.id !== chat.chat.current.id || next.turns.filter((turn) => !turn.summary).length > answered)
      chat.reset(next)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lead, stored])
  // A chat Ask AI deleted is not continued here; the next question starts another.
  useEffect(() => {
    if (cached && !stored && chat.idle && chat.turns.some((turn) => turn.request.state === 'completed' && !turn.summary))
      chat.reset({ chat: { id: crypto.randomUUID(), kind: 'summary' }, turns: [] })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cached])
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  // Cancelling before any text leaves the earlier summary, or the Summarize control, in place.
  const usable = live && !(live.state === 'cancelled' && !live.text.trim()) ? live : null
  // The cached summary this request wrote (main stamps both with one completion time). The
  // request stays shown so its reasoning trace remains, which the cache never holds.
  const own =
    !!usable && !!cached && usable.state === 'completed' && usable.completedAt === cached.completedAt
  const shown =
    usable &&
    (own || usable.state === 'streaming' || !cached || usable.startedAt > cached.completedAt)
      ? usable
      : null
  const key =
    shown && !own ? shown.id : cached ? `${accountId}:${threadId}:${cached.completedAt}` : null
  if (!key || hidden === key) {
    if (slot === undefined)
      return (
        <button
          type="button"
          className="ai-line ai-idle"
          onClick={key ? () => setHidden(null) : onSummarize}
        >
          {key ? 'Show summary' : 'Summarize'}
          {!key && <Kbd binding={binding} />}
        </button>
      )
    return (
      slot &&
      createPortal(
        <IconButton
          className="ai-trigger"
          label={key ? 'Show summary' : 'Summarize'}
          binding={key ? '' : binding}
          onClick={key ? () => setHidden(null) : onSummarize}
          onKeyDown={onSlotKeyDown}
        >
          <SummaryIcon />
        </IconButton>,
        slot
      )
    )
  }
  // A request that ends with no text, even a completed one, is never an empty card.
  if (shown && shown.state !== 'streaming' && !shown.text.trim())
    return (
      <AiStopped
        ai={ai}
        request={shown}
        what="Summary"
        message={shown.state === 'completed' ? 'No summary came back.' : undefined}
        onRetry={onSummarize}
      />
    )
  const text = shown ? shown.text : (cached?.text ?? '')
  const streaming = shown?.state === 'streaming'
  const body = streaming
    ? 'ai-body streaming'
    : shown && shown.state !== 'completed'
      ? 'ai-body ai-partial'
      : 'ai-body'
  // Questions continue the stored summary on screen, not a request still being written.
  const asking = !!cached && (!shown || own)
  const openSource = (info: SourceInfo, messageId: string) =>
    info.threadId === threadId || !onOpenSource ? onCite(messageId) : onOpenSource(info, messageId)
  return (
    <section className="ai-card ai-summary" aria-label="Summary" aria-busy={streaming}>
      <AiHeader ai={ai} request={shown} title="Summary" busyTitle="Summarizing…">
        <Hint text={aiDetails(ai.status, shown, cached?.model)} />
        <IconButton label="Regenerate" onClick={onSummarize}>
          <RefreshIcon size={15} />
        </IconButton>
        <IconButton
          label={copied ? 'Copied' : 'Copy'}
          onClick={() => setCopied(copyText(plainText(text).trim()))}
        >
          {copied ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
        </IconButton>
        <IconButton label="Hide" onClick={() => setHidden(key)}>
          <ChevronUpIcon size={15} />
        </IconButton>
      </AiHeader>
      {/* The skeleton stands in only until the provider's first sign of work, reasoning or text. */}
      {streaming && !text.trim() ? (
        shown?.thinkingStartedAt === undefined && <AiSkeleton />
      ) : (
        <div className={body}>
          <AiText
            text={text}
            onCite={onCite}
            streaming={streaming}
            valid={
              shown
                ? (id) => !!shown.source?.messageIds.includes(id)
                : (id) => !!cached?.citations.cited.includes(id)
            }
            links={shown ? shown.citations?.links : cached?.citations.links}
          />
        </div>
      )}
      <AiMeta ai={ai} request={shown} headed onRetry={onSummarize}>
        {(!shown || own) && cached?.stale && (
          <>
            <span className="ai-state">Outdated</span>
            <button type="button" className="text-button accent" onClick={onSummarize}>
              Refresh
            </button>
          </>
        )}
      </AiMeta>
      {asking && (
        <div className="ai-summary-chat" ref={summaryChat} onKeyDown={(event) => approveKey(event, summaryChat.current)}>
          <AskTurns ai={ai} chat={chat} onOpenSource={openSource} onActed={onActed} summaries={false} />
          {chat.error && (
            <p className="ai-error" role="alert">
              {chat.error}
            </p>
          )}
          <AskForm
            chat={chat}
            input={input}
            label="Ask about this conversation"
            placeholder={
              chat.turns.some((turn) => !turn.summary) ? 'Ask a follow-up…' : 'Ask about this conversation…'
            }
            disabled={false}
            onKeyDown={(event) => {
              // One Escape leaves the field for the reader; a layer above takes it first.
              if (!escapeFor(event.nativeEvent, 'composer')) return
              event.preventDefault()
              event.stopPropagation()
              input.current?.blur()
              onLeave?.()
            }}
          />
        </div>
      )}
    </section>
  )
}

// Replies as they stream, in the "### Label" format main parses at completion; text before the
// first label is not a reply.
const partialReplies = (text: string) =>
  text
    .split(/^###\s+/m)
    .slice(1)
    .map((block) => {
      const [label = '', ...body] = block.split('\n')
      return { label: label.trim().slice(0, 60), body: body.join('\n').trim() }
    })
    .filter((reply) => reply.label)
    .slice(0, 5)

export function SuggestedReplies({
  ai,
  accountId,
  threadId,
  onUse,
  onSuggest
}: {
  ai: Ai
  accountId: string
  threadId: string
  onUse: (body: string) => void
  onSuggest?: () => void
}) {
  const [hidden, setHidden] = useState<string | null>(null)
  const live = liveRequest(
    ai.status,
    (request) =>
      request.task === 'replies' &&
      request.source?.threadId === threadId &&
      request.source.accountId === accountId
  )
  if (!live || live.state === 'cancelled') return null
  // Hidden replies stay one click away; showing them again never sends another request.
  if (hidden === live.id)
    return (
      <div className="ai-replies-note">
        <button type="button" className="ai-line ai-idle" onClick={() => setHidden(null)}>
          Show suggested replies
        </button>
      </div>
    )
  const streaming = live.state === 'streaming'
  // While streaming, each reply shows as soon as its label is written; only a completed
  // request's parsed replies can be used.
  const usable = live.state === 'completed' ? (live.replies ?? []) : streaming ? partialReplies(live.text) : []
  if (!streaming && !usable.length)
    return (
      <div className="ai-replies-note">
        <AiStopped
          ai={ai}
          request={live}
          what="Suggestions"
          message={live.state === 'completed' ? 'No replies came back.' : undefined}
          onRetry={onSuggest}
        />
      </div>
    )
  return (
    <section
      className="ai-card ai-replies"
      aria-label="Suggested replies"
      aria-busy={live.state === 'streaming'}
    >
      <AiHeader ai={ai} request={live} title="Suggested replies" busyTitle="Suggesting replies…">
        <Hint text={aiDetails(ai.status, live)} />
        {onSuggest && (
          <IconButton label="Regenerate" onClick={onSuggest}>
            <RefreshIcon size={15} />
          </IconButton>
        )}
        <IconButton label="Hide" onClick={() => setHidden(live.id)}>
          <ChevronUpIcon size={15} />
        </IconButton>
      </AiHeader>
      <div className="reply-chips">
        {/* A chip keeps its element from streaming to completed, so it settles without moving. */}
        {usable.map((reply, index) => (
          <button
            key={index}
            type="button"
            className={streaming ? 'reply-chip pending' : 'reply-chip'}
            style={{ '--i': index } as CSSProperties}
            disabled={streaming}
            onClick={() => onUse(reply.body)}
          >
            <strong>{reply.label}</strong>
            <span>
              <StreamingText text={reply.body} streaming={streaming && index === usable.length - 1} />
            </span>
          </button>
        ))}
        {streaming &&
          [0, 1, 2].slice(usable.length).map((index) => (
            <span key={`skeleton-${index}`} className="reply-chip skeleton" aria-hidden="true">
              <i />
              <i />
            </span>
          ))}
      </div>
      <AiMeta ai={ai} request={live} headed />
    </section>
  )
}

export type SourceInfo = { threadId: string; from: string; subject: string; date: number }

// Which mail an answer looked at and why, for its hint.
export function coverage(source: AiSource | null) {
  const context = source?.context
  if (!context) return ''
  if (!source.messageIds.length) return 'none'
  const count = (reason: AiReason) => source.messages.filter((message) => message.reason === reason).length
  const [person, ...others] = context.people
  const summaries = context.summaries ?? []
  const own = !!source.threadId && summaries.includes(source.threadId)
  const elsewhere = summaries.length - Number(own)
  return [
    count('conversation') && (own ? 'This conversation and its summary' : 'This conversation'),
    count('search') && `${count('search')} from this search`,
    count('correspondent') &&
      `${count('correspondent')} with ${person ?? 'the same people'}${others.length ? ` and ${others.length} other${others.length > 1 ? 's' : ''}` : ''}`,
    count('topic') && `${count('topic')} on the same topic`,
    count('recent') && `${count('recent')} ${context.period ? `from ${context.period}` : 'recent'}`,
    count('tool') && `${count('tool')} looked up`,
    elsewhere > 0 && `${elsewhere} other ${elsewhere > 1 ? 'summaries' : 'summary'}`
  ]
    .filter(Boolean)
    .join(', ')
}

// A turn of a chat; a summary that starts one shows as the summary instead of a question.
type AskTurn = { manual?: boolean; question: string; request: AiRequest; summary?: boolean }
// The answer as it streams, without the <next> block it may end with (or the start of its tag).
const streamingText = (text: string) => splitNext(text).text.replace(/<(?:n(?:e(?:x(?:t)?)?)?)?$/i, '')

function AskAnswer({
  ai,
  turn,
  accountId,
  chat,
  lead,
  onEvent,
  onOpenSource,
  onRetry,
  onNext,
  onAsk
}: {
  ai: Ai
  turn: AskTurn
  accountId: string | null
  chat: string
  // The card whose button is filled.
  lead: string | undefined
  onEvent: (event: AiProposalEvent) => void
  onOpenSource: (info: SourceInfo, messageId: string) => void
  onRetry?: () => void
  // Asks one of the answer's suggested next steps; only the newest answer offers them.
  onNext?: (step: string) => void
  // Asks a follow-up from a card (a finished coding task), whichever answer it is under.
  onAsk?: (step: string) => void
}) {
  const request = turn.request
  const text = streamingText(request.text)
  const known = (id: string): SourceInfo | null =>
    request.source?.messages.find((message) => message.id === id) ?? null
  const cite = (id: string) => {
    const info = known(id)
    if (info) onOpenSource(info, id)
  }
  const cited = citationOrder(request.text).filter((id) => !!known(id))
  const sourceMenu = useItemMenu<string>('Source actions', (id) => [
    [{ id: 'open', label: 'Open conversation', disabled: !known(id), run: () => cite(id) }]
  ])
  const streaming = request.state === 'streaming'
  const line = coverage(request.source)
  const omitted = request.omitted?.length ?? 0
  return (
    <div className="ask-turn">
      {turn.summary ? (
        <p className="ask-summary-label">Summary</p>
      ) : (
        <p className="ask-question">{turn.question}</p>
      )}
      <div className="ask-answer" aria-busy={streaming}>
        <ToolLines events={request.events} streaming={streaming} />
        {/* As in the summary card, the skeleton stands in only until the first reasoning or text. */}
        {streaming && !text.trim() ? (
          !request.compacting && request.thinkingStartedAt === undefined && <AiSkeleton />
        ) : text.trim() ? (
          <div
            className={
              streaming ? 'ai-body streaming' : request.state === 'completed' ? 'ai-body' : 'ai-body ai-partial'
            }
          >
            <AiText
              text={text}
              onCite={cite}
              streaming={streaming}
              valid={(id) => !!known(id)}
              links={request.citations?.links}
            />
          </div>
        ) : (
          request.state === 'completed' &&
          !request.events?.some((event) => event.type === 'proposal') && <p className="ai-note">No answer came back.</p>
        )}
        {request.events?.map((event) =>
          event.type === 'proposal' ? (
            <ProposalCard
              key={event.id}
              event={event}
              accountId={accountId}
              chat={chat}
              turn={request.id}
              lead={event.id === lead}
              actionable={request.state === 'completed'}
              onEvent={onEvent}
              {...(onAsk ? { onNext: onAsk } : {})}
            />
          ) : null
        )}
        {cited.length > 0 && (
          <ol className="ask-sources" aria-label="Sources">
            {cited.map((id) => {
              const info = known(id)!
              return (
                <li key={id}>
                  <button type="button" onClick={() => cite(id)} {...sourceMenu.bind(id)}>
                    <span className="ask-source-from">{displaySender(info.from)}</span>
                    <span className="ask-source-subject">{info.subject || '(No subject)'}</span>
                    <span className="ask-source-date">{shortDate(info.date)}</span>
                  </button>
                </li>
              )
            })}
          </ol>
        )}
        {sourceMenu.element}
        {!!request.citations?.invalid.length && (
          <p className="ai-note">Some citations didn’t match the mail Volplane sent</p>
        )}
        {onNext && request.state === 'completed' && !!request.next?.length && (
          <div className="ask-next" aria-label="Next steps">
            {request.next.map((step) => (
              <button key={step} type="button" className="ask-next-step" onClick={() => onNext(step)}>
                {step}
              </button>
            ))}
          </div>
        )}
        <AiMeta
          ai={ai}
          request={request}
          onRetry={onRetry}
          details={[
            line && `Mail used: ${line}`,
            !!request.compacted && summarized(request.compacted),
            omitted > 0 &&
              `Left out ${omitted === 1 ? 'an earlier answer' : `${omitted} earlier answers`} built on mail that changed or moved to Trash or Spam`
          ]}
        >
          {request.tools === 'unavailable' && (
            <span className="ai-state">This model can’t look up or act on your mail</span>
          )}
        </AiMeta>
      </div>
    </div>
  )
}

// Replies Volplane AI drafted for this conversation in the background: the waiting one's send card
// and next steps, read again whenever the conversation gains a message (a newer reply replaces a
// waiting one), and any already acted on kept on screen so Send's Undo stays while it is open.
export function DraftedReply({
  accountId,
  threadId,
  latest,
  waiting,
  onContinue,
  onActed
}: {
  accountId: string
  threadId: string
  // The conversation's newest message: a new one may come with a new drafted reply.
  latest: string | undefined
  // Whether main lists a draft waiting for this conversation.
  waiting: boolean
  // Opens the draft's chat in Ask AI, asking a next step when one is given.
  onContinue: (chat: string, question?: string) => void
  onActed?: (operations: string[]) => void
}) {
  const [views, setViews] = useState<AiChatView[]>([])
  // Chats whose card has a decision on its way to main: kept whatever arrives meanwhile.
  const deciding = useRef(new Set<string>())
  useEffect(() => setViews([]), [accountId, threadId])
  // The message a drafted reply answers.
  const answers = (view: AiChatView) => {
    const event = view.turns[0]?.request.events?.find((value) => value.type === 'proposal')
    return event?.type === 'proposal' && event.proposal.kind === 'message' ? event.proposal.messageId : null
  }
  const acted = (view: AiChatView) =>
    !!view.turns[0]?.request.events?.some((event) => event.type === 'proposal' && event.state !== 'pending')
  useEffect(() => {
    // Nothing waits any more. A pending card stays while it answers the newest message (its Send
    // may be under way, with Undo to come); one a newer message made out of date goes.
    if (!waiting) {
      setViews((current) => current.filter((view) => acted(view) || deciding.current.has(view.id) || answers(view) === latest))
      return
    }
    let live = true
    void quietly(() => window.volplane.aiAutoDraft({ accountId, threadId })).then((next) => {
      if (live && next)
        setViews((current) => [...current.filter((view) => view.id !== next.id && (acted(view) || deciding.current.has(view.id))), next])
    })
    return () => {
      live = false
    }
  }, [accountId, threadId, waiting, latest])
  const patch = (id: string, next: AiProposalEvent) =>
    setViews((current) =>
      current.map((view) =>
        view.id !== id
          ? view
          : {
              ...view,
              turns: view.turns.map((value, index) =>
                index
                  ? value
                  : {
                      ...value,
                      request: {
                        ...value.request,
                        events: value.request.events?.map((entry) => (entry.type === 'proposal' && entry.id === next.id ? next : entry))
                      }
                    }
              )
            }
      )
    )
  return (
    <>
      {views.map((view) => {
        const turn = view.turns[0]
        if (!turn) return null
        const request = turn.request
        const pending = request.events?.some((event) => event.type === 'proposal' && event.state === 'pending')
        return (
          <section key={view.id} className="ai-card drafted-reply" aria-label="Drafted reply">
            <p className="drafted-head">
              Drafted reply
              {request.text && <Hint text={request.text} />}
            </p>
            {request.events?.map((event) =>
              event.type === 'proposal' ? (
                <ProposalCard
                  key={event.id}
                  event={event}
                  accountId={accountId}
                  chat={view.id}
                  turn={request.id}
                  actionable
                  onEvent={(next) => {
                    patch(view.id, next)
                    if (next.state === 'approved' && next.outcome?.operations?.length) onActed?.(next.outcome.operations)
                  }}
                  onNext={(step) => onContinue(view.id, step)}
                  onDeciding={(value) => {
                    if (value) deciding.current.add(view.id)
                    else deciding.current.delete(view.id)
                  }}
                />
              ) : null
            )}
            <div className="ask-next" aria-label="Next steps">
              {pending &&
                request.next?.map((step) => (
                  <button key={step} type="button" className="ask-next-step" onClick={() => onContinue(view.id, step)}>
                    {step}
                  </button>
                ))}
              <button type="button" className="text-button" onClick={() => onContinue(view.id)}>
                Continue in Ask AI
              </button>
            </div>
          </section>
        )
      })}
    </>
  )
}

// A bridge call whose failure leaves the panel as it is.
export async function quietly<T>(run: () => Promise<T>): Promise<T | null> {
  try {
    return await run()
  } catch {
    return null
  }
}

export function WritingPreferences({ accountId }: { accountId: string }) {
  type Preference = Result<'aiPreferences'>[number]
  const [values, setValues] = useState<Preference[]>([])
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    // An answer for an account no longer shown would list its preferences under this one.
    let live = true
    void window.volplane
      .aiPreferences({ accountId })
      .then((next) => live && setValues(next))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [accountId])
  const run = (task: () => Promise<Preference[]>) => {
    setError(null)
    return task()
      .then(setValues)
      .catch((e) => {
        setError(errorMessage(e))
        throw e
      })
  }
  return (
    <section className="settings-section ai-preferences" aria-label="Writing preferences">
      <h4>Writing preferences</h4>
      {values.map((value) =>
        editing?.id === value.id ? (
          <form
            key={value.id}
            className="preference-row"
            onSubmit={(event) => {
              event.preventDefault()
              if (editing.text.trim())
                void run(() =>
                  window.volplane.aiSavePreference({ accountId, id: value.id, text: editing.text })
                ).then(
                  () => setEditing(null),
                  () => {}
                )
            }}
          >
            <input
              className="dialog-input"
              aria-label="Edit preference"
              value={editing.text}
              maxLength={500}
              autoFocus
              onChange={(event) => setEditing({ id: value.id, text: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  setEditing(null)
                }
              }}
            />
            <button type="submit" className="text-button accent">
              Save
            </button>
          </form>
        ) : (
          <div key={value.id} className="preference-row">
            <span>{value.text}</span>
            <button
              type="button"
              className="text-button"
              onClick={() => setEditing({ id: value.id, text: value.text })}
            >
              Edit
            </button>
            <button
              type="button"
              className="text-button"
              aria-label={`Remove ${value.text}`}
              onClick={() =>
                void run(() => window.volplane.aiDeletePreference({ accountId, id: value.id })).catch(
                  () => {}
                )
              }
            >
              Remove
            </button>
          </div>
        )
      )}
      <form
        className="preference-row"
        onSubmit={(event) => {
          event.preventDefault()
          if (draft.trim())
            void run(() => window.volplane.aiSavePreference({ accountId, text: draft })).then(
              () => setDraft(''),
              () => {}
            )
        }}
      >
        <input
          className="dialog-input"
          aria-label="New writing preference"
          placeholder="Add a preference"
          value={draft}
          maxLength={500}
          onChange={(event) => setDraft(event.target.value)}
        />
        <button type="submit" className="text-button accent" disabled={!draft.trim()}>
          Add
        </button>
      </form>
      {error && (
        <p className="ai-error" role="alert">
          {error}
        </p>
      )}
    </section>
  )
}

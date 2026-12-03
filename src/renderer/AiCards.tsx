import {
  useEffect,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode
} from 'react'
import {
  agentContext,
  agentFileKey,
  shownPayload,
  type AgentContext,
  type AiAgentProposal,
  type AiEvent,
  type AiMailboxAction,
  type AiMessageProposal,
  type AiProposal,
  type AiProposalEvent,
  type AiRecipient,
  type AiToolEvent
} from '../shared/ai'
import { Outbox } from './Delivery'
import { displaySender, errorMessage, Kbd, shortDate } from './ui'
import { SenderPicker, useAiSender } from './AiSender'
import { accessNote, AgentChoice, AgentProgress, OWN_FOLDER, taskOf, useAgents } from './Agents'
import { AGENT_NAMES } from '../shared/agents'
import { macKeys } from '../shared/keys'

// The token of the proposal a card shows, which its approval carries (main's `proposalToken`).
async function shownToken(proposal: AiProposal) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(shownPayload(proposal)))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

// Volplane AI's tool lines and cards. Every word on a card comes from main's validated proposal,
// never from the model's text; the buttons answer through aiDecide, where main checks the card
// once more and carries it out through the mail owners.

function Spinner() {
  return (
    <svg
      className="ai-spinner"
      width="12"
      height="12"
      viewBox="0 0 12 12"
      aria-hidden="true"
      focusable="false"
    >
      <circle
        cx="6"
        cy="6"
        r="4.5"
        fill="none"
        stroke="currentColor"
        strokeOpacity="0.25"
        strokeWidth="1.6"
      />
      <path
        d="M6 1.5a4.5 4.5 0 0 1 4.5 4.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  )
}
function Chevron() {
  return (
    <svg
      className="ai-chevron"
      width="10"
      height="10"
      viewBox="0 0 10 10"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M3.5 2l3 3-3 3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function ToolLine({ event }: { event: AiToolEvent }) {
  const running = event.state === 'running'
  return (
    <li className={`ai-tool-line ${event.state}`} role={running ? 'status' : undefined}>
      {running && <Spinner />}
      <span className={running ? 'ai-shimmer' : undefined}>{event.label}</span>
    </li>
  )
}
// What Volplane AI looked up while answering, as quiet lines. More than one fold under the newest,
// open while the answer is written and closed once it is done, like the reasoning trace.
export function ToolLines({
  events,
  streaming
}: {
  events: AiEvent[] | undefined
  streaming: boolean
}) {
  const lines = (events ?? []).filter((event): event is AiToolEvent => event.type === 'tool')
  const [open, setOpen] = useState<boolean>()
  if (!lines.length) return null
  const expanded = open ?? streaming
  if (lines.length === 1)
    return (
      <ul className="ai-tool-lines" aria-label="Tools">
        <ToolLine event={lines[0]!} />
      </ul>
    )
  const latest = lines.at(-1)!
  return (
    <div className="ai-tools">
      <button
        type="button"
        className="ai-trace-toggle"
        aria-expanded={expanded}
        onClick={() => setOpen(!expanded)}
      >
        {latest.state === 'running' && <Spinner />}
        <span className={latest.state === 'running' ? 'ai-shimmer' : undefined}>
          {expanded ? `${lines.length} steps` : latest.label}
        </span>
        <Chevron />
      </button>
      {expanded && (
        <ul className="ai-tool-lines" aria-label="Tools">
          {lines.map((event) => (
            <ToolLine key={event.id} event={event} />
          ))}
        </ul>
      )}
    </div>
  )
}

const time = (instant: number, zone: string | null) =>
  new Intl.DateTimeFormat(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    ...(zone ? { timeZone: zone } : {})
  }).format(instant)
const size = (bytes: number) =>
  bytes >= 1048576
    ? `${(bytes / 1048576).toFixed(1)} MB`
    : bytes >= 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${bytes} B`
const count = (value: number) => `${value} ${value === 1 ? 'conversation' : 'conversations'}`

const MESSAGE_TITLES: Record<AiMessageProposal['mode'], string> = {
  new: 'New message',
  reply: 'Reply',
  replyAll: 'Reply all',
  forward: 'Forward'
}
// The verb on a mailbox card's button, its title with the count, and what is shown once done.
const MAILBOX: Record<
  AiMailboxAction,
  { verb: string; title: (n: number, label: string) => string; done: string }
> = {
  archive: { verb: 'Archive', title: (n) => `Archive ${n}`, done: 'Archived' },
  inbox: { verb: 'Move to Inbox', title: (n) => `Move ${n} to Inbox`, done: 'Moved to Inbox' },
  trash: { verb: 'Move to Trash', title: (n) => `Move ${n} to Trash`, done: 'Moved to Trash' },
  untrash: {
    verb: 'Remove from Trash',
    title: (n) => `Remove ${n} from Trash`,
    done: 'Removed from Trash'
  },
  read: { verb: 'Mark read', title: (n) => `Mark ${n} read`, done: 'Marked read' },
  unread: { verb: 'Mark unread', title: (n) => `Mark ${n} unread`, done: 'Marked unread' },
  star: { verb: 'Star', title: (n) => `Star ${n}`, done: 'Starred' },
  unstar: { verb: 'Remove star', title: (n) => `Remove star from ${n}`, done: 'Star removed' },
  addLabel: {
    verb: 'Apply label',
    title: (n, label) => `Label ${n} ${label}`,
    done: 'Label applied'
  },
  removeLabel: {
    verb: 'Remove label',
    title: (n, label) => `Remove ${label} from ${n}`,
    done: 'Label removed'
  },
  spam: { verb: 'Report spam', title: () => 'Report spam', done: 'Reported as spam' }
}
// How many conversations a mailbox card lists before Show all.
const SHOWN = 3

// An address exactly as it will be sent, isolated left to right so nothing beside it (a name, a
// mark) can reorder how it reads.
const Address = ({ value, named = false }: { value: string; named?: boolean }) => (
  <bdi dir="ltr" className="ai-proposal-address">
    {named ? `<${value}>` : value}
  </bdi>
)
function Recipients({ label, values }: { label: string; values: AiRecipient[] }) {
  if (!values.length) return null
  return (
    <>
      <dt>{label}</dt>
      <dd>
        {values.map((value) => (
          <span key={value.address} className="ai-proposal-recipient">
            {value.name && <bdi className="ai-proposal-name">{value.name}</bdi>}
            <Address value={value.address} named={!!value.name} />
            {value.new && <span className="ai-proposal-new">New</span>}
          </span>
        ))}
      </dd>
    </>
  )
}

// What goes along with a coding task: the conversation, its summary, this chat and the mail's
// attachments, each with Remove while the card waits (`onDrop`, by its key).
function AgentAlong({
  proposal,
  context,
  attachments,
  onDrop
}: {
  proposal: AiAgentProposal
  context: AgentContext
  attachments: string[]
  onDrop?: (key: string) => void
}) {
  const items = [
    ...(context.conversation && proposal.threadId ? [{ key: 'conversation', label: `“${proposal.subject || '(No subject)'}”` }] : []),
    ...(context.summary ? [{ key: 'summary', label: 'Its summary' }] : []),
    ...(context.chat ? [{ key: 'chat', label: 'This chat' }] : []),
    ...(proposal.attachments ?? [])
      .filter((file) => attachments.includes(agentFileKey(file)))
      .map((file) => ({ key: agentFileKey(file), label: file.name, size: file.size }))
  ]
  if (!items.length) return null
  return (
    <dl className="ai-proposal-fields">
      <dt>With</dt>
      <dd>
        <ul className="ai-proposal-files" aria-label="Goes along">
          {items.map((item) => (
            <li key={item.key}>
              <span>{item.label}</span>
              {'size' in item && <span className="ai-proposal-size">{size(item.size)}</span>}
              {onDrop && (
                <button type="button" className="text-button" aria-label={`Remove ${item.label}`} onClick={() => onDrop(item.key)}>
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
      </dd>
    </dl>
  )
}

type Decision = 'approve' | 'decline' | 'open' | 'undo' | 'edit'
// One proposal. `actionable` is false while the answer that made it is still being written, and
// after it ended without completing: such a card was never stored and cannot be approved.
export function ProposalCard({
  event,
  accountId,
  chat,
  turn,
  actionable,
  onEvent,
  onNext,
  onDeciding
}: {
  event: AiProposalEvent
  accountId: string | null
  chat: string
  turn: string
  actionable: boolean
  onEvent: (event: AiProposalEvent) => void
  // Asks a follow-up in the chat, such as telling someone a coding task finished.
  onNext?: (step: string) => void
  // Told when a decision on the card is sent to main and when main answered it.
  onDeciding?: (deciding: boolean) => void
}) {
  const [busy, setBusyState] = useState<Decision | null>(null)
  const setBusy = (value: Decision | null) => {
    setBusyState(value)
    onDeciding?.(value !== null)
  }
  const [error, setError] = useState<string | null>(null)
  const [all, setAll] = useState(false)
  const sender = useAiSender(accountId)
  const [editing, setEditing] = useState(false)
  const [editBase, setEditBase] = useState<AiProposal | null>(null)
  const [fields, setFields] = useState<{ senderAccountId: string; to: string; cc: string; bcc: string; subject: string; body: string } | null>(null)
  useEffect(() => setError(null), [event.state])
  const agents = useAgents(event.proposal.kind === 'agent')
  const agentBase = event.proposal.kind === 'agent'
    ? {
        agent: event.proposal.agent,
        project: event.proposal.project?.path ?? null,
        newProject: event.proposal.newProject,
        task: event.proposal.task,
        context: agentContext(event.proposal),
        attachments: (event.proposal.attachments ?? []).map(agentFileKey)
      }
    : null
  const [agentFields, setAgentFields] = useState(agentBase)
  const agentKey = event.proposal.kind === 'agent' ? shownPayload(event.proposal) : ''
  // The access the card shows: the card's own for its agent, the setting's for another.
  const shownAccess =
    event.proposal.kind !== 'agent' || !agentFields
      ? null
      : agentFields.agent === event.proposal.agent
        ? event.proposal.access
        : (agents.view?.settings.agents[agentFields.agent].access ?? event.proposal.access)
  useEffect(() => setAgentFields(agentBase), [agentKey])
  // A coding card starts as the user set it: edited first when they changed it, then approved,
  // each bound to the card it was made from.
  const startAgent = async () => {
    if (!accountId || busy || !agentFields || !agentBase) return
    setBusy('approve')
    setError(null)
    try {
      let current = event
      if (JSON.stringify(agentFields) !== JSON.stringify(agentBase)) {
        const edited = await window.volplane.aiDecide({
          accountId,
          chat,
          turn,
          proposal: event.id,
          decision: 'edit',
          agentEdit: { ...agentFields, access: shownAccess!, newProject: agentFields.project ? null : agentFields.newProject?.trim() || null },
          shown: await shownToken(event.proposal)
        })
        onEvent(edited)
        if (!edited.editApplied) {
          setError('The card changed in another window. Review it and start again.')
          return
        }
        current = edited
      }
      onEvent(
        await window.volplane.aiDecide({
          accountId,
          chat,
          turn,
          proposal: event.id,
          decision: 'approve',
          shown: await shownToken(current.proposal)
        })
      )
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(null)
    }
  }
  const decide = async (decision: Decision) => {
    if (!accountId || busy) return
    setBusy(decision)
    setError(null)
    try {
      const next = await window.volplane.aiDecide({
          accountId,
          chat,
          turn,
          proposal: event.id,
          decision,
          ...(decision === 'edit' && fields ? { edit: fields } : {}),
          // Approval, Discard and Open in composer are bound to exactly the proposal this card shows.
          ...(decision === 'approve' || decision === 'decline' || decision === 'edit' || decision === 'open'
            ? { shown: await shownToken(decision === 'edit' && editBase ? editBase : event.proposal) }
            : {})
        })
      onEvent(next)
      if (decision === 'edit') {
        if (next.editApplied) setEditing(false)
        else {
          setEditBase(next.proposal)
          setError('The card changed in another window. Your edits have not been applied. Cancel to review it, or save again to replace it with your edits.')
        }
      }
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(null)
    }
  }
  const { proposal, state, outcome } = event
  const pending = state === 'pending' && actionable
  const working = state === 'approving' || busy === 'approve'
  const disabled = !pending || !!busy || editing
  const discard = (
    <button
      type="button"
      className="text-button"
      disabled={disabled}
      onClick={() => void decide('decline')}
    >
      Discard
    </button>
  )
  let title: string
  let primary: string
  let content: ReactNode
  let done: ReactNode = null
  let extra: ReactNode = null
  let approveCard = () => void decide('approve')
  let ready = true
  switch (proposal.kind) {
    case 'message': {
      title = proposal.intent === 'schedule' ? 'Send later' : MESSAGE_TITLES[proposal.mode]
      primary =
        proposal.intent === 'send'
          ? 'Send'
          : proposal.intent === 'schedule'
            ? 'Schedule'
            : 'Save draft'
      const draftId = outcome?.draftId ?? proposal.draft?.id
      extra = (
        <button
          type="button"
          className="text-button"
          disabled={
            !actionable || !!busy || state === 'approving' || (state !== 'pending' && !draftId)
          }
          onClick={() => void decide('open')}
        >
          Open in composer
        </button>
      )
      content = (
        <>
          {editing && fields ? <div className="ai-message-editor">
            <div className="ai-sender-row"><span>From</span><SenderPicker accounts={sender.accounts} value={fields.senderAccountId} disabled={!!busy} onChange={(id) => setFields({ ...fields, senderAccountId: id })} /></div>
            {(['to', 'cc', 'bcc', 'subject'] as const).map((name) => <label key={name}>{({ to: 'To', cc: 'Cc', bcc: 'Bcc', subject: 'Subject' })[name]}<input aria-label={name === 'to' ? 'To' : name === 'cc' ? 'Cc' : name === 'bcc' ? 'Bcc' : 'Subject'} value={fields[name]} disabled={!!busy} maxLength={name === 'subject' ? 1000 : 8000} onChange={(event) => setFields({ ...fields, [name]: event.target.value })} /></label>)}
            <textarea aria-label="Message body" value={fields.body} maxLength={50000} disabled={!!busy} onChange={(event) => setFields({ ...fields, body: event.target.value })} />
            <div className="button-row"><button type="button" disabled={!!busy || !fields.senderAccountId || ![fields.to, fields.cc, fields.bcc].some((value) => value.trim())} onClick={() => void decide('edit')}>Save changes</button><button type="button" disabled={!!busy} onClick={() => setEditing(false)}>Cancel</button></div>
          </div> : <>
          <dl className="ai-proposal-fields">
            <dt>From</dt>
            <dd>
              {proposal.accountLabel && proposal.accountLabel !== proposal.from && <span>{proposal.accountLabel} </span>}
              <Address value={proposal.from} />
            </dd>
            <Recipients label="To" values={proposal.to} />
            <Recipients label="Cc" values={proposal.cc} />
            <Recipients label="Bcc" values={proposal.bcc} />
            <dt>Subject</dt>
            <dd>{proposal.subject || '(No subject)'}</dd>
            {proposal.intent === 'schedule' && proposal.dueAt !== null && (
              <>
                <dt>Sends</dt>
                <dd>{time(proposal.dueAt, proposal.zone)}</dd>
              </>
            )}
          </dl>
          <div className="ai-proposal-body" tabIndex={-1}>
            {proposal.body || ' '}
            {proposal.signature && (
              <div className="ai-proposal-signature">{proposal.signature}</div>
            )}
          </div>
          </>}
          {proposal.quoted && (
            <details className="ai-proposal-quote">
              <summary>Quoted text</summary>
              <div>{proposal.quoted}</div>
            </details>
          )}
          {proposal.attachments.length + (proposal.files?.length ?? 0) > 0 && (
            <ul className="ai-proposal-files" aria-label="Attachments">
              {proposal.attachments.map((file, index) => (
                <li key={index}>
                  <span>{file.name}</span>
                  <span className="ai-proposal-size">{size(file.size)}</span>
                </li>
              ))}
              {proposal.files?.map((file) => (
                <li key={file.path} title={file.path}>
                  <span>{file.name}</span>
                  <span className="ai-proposal-size">{file.folder}</span>
                  <span className="ai-proposal-size">{size(file.size)}</span>
                </li>
              ))}
            </ul>
          )}
          {state === 'pending' && outcome?.changed && (
            <p className="ai-note">The draft changed. Review it before sending.</p>
          )}
          {pending && !editing && <button type="button" className="text-button" disabled={!!busy} onClick={() => {
            const addresses = (values: AiRecipient[]) => values.map((value) => value.name ? `"${value.name.replace(/["\\]/g, '')}" <${value.address}>` : value.address).join(', ')
            setFields({ senderAccountId: proposal.accountId ?? sender.selected ?? '', to: addresses(proposal.to), cc: addresses(proposal.cc), bcc: addresses(proposal.bcc), subject: proposal.subject, body: proposal.body })
            setEditBase(proposal)
            setEditing(true)
          }}>Edit message</button>}
        </>
      )
      if (state === 'approved')
        done =
          proposal.intent === 'send' && outcome?.draftId ? (
              <Outbox accountId={proposal.accountId ?? accountId ?? ''} draftId={outcome.draftId}
                {...(accountId ? { proposalAuthority: { accountId, chat, turn, proposal: event.id } } : {})} />
          ) : (
            <p className="ai-proposal-outcome">
              {proposal.intent === 'schedule' ? 'Scheduled' : 'Saved to Drafts'}
              {proposal.intent === 'schedule' && outcome?.schedule && (
                <button
                  type="button"
                  className="text-button"
                  disabled={!!busy}
                  onClick={() => void decide('undo')}
                >
                  Undo
                </button>
              )}
            </p>
          )
      break
    }
    case 'mailbox': {
      const words = MAILBOX[proposal.action]
      title = words.title(proposal.threads.length, proposal.label?.name ?? '')
      primary = words.verb
      const rows = all ? proposal.threads : proposal.threads.slice(0, SHOWN)
      content = (
        <>
          <ul className="ai-proposal-threads" aria-label="Conversations">
            {rows.map((thread) => (
              <li key={thread.id}>
                <span className="ask-source-from">{displaySender(thread.from)}</span>
                <span className="ask-source-subject">{thread.subject || '(No subject)'}</span>
                <span className="ask-source-date">{shortDate(thread.date)}</span>
              </li>
            ))}
          </ul>
          {proposal.threads.length > SHOWN && (
            <button
              type="button"
              className="text-button"
              aria-expanded={all}
              onClick={() => setAll(!all)}
            >
              {all ? 'Show fewer' : `Show all ${proposal.threads.length}`}
            </button>
          )}
        </>
      )
      if (state === 'approved' || (state === 'failed' && outcome?.operations?.length))
        done = (
          <p className="ai-proposal-outcome">
            {state === 'approved' ? `${words.done} ${count(proposal.threads.length)}` : null}
            {outcome?.operations?.length ? (
              <button
                type="button"
                className="text-button"
                disabled={!!busy}
                onClick={() => void decide('undo')}
              >
                Undo
              </button>
            ) : null}
          </p>
        )
      break
    }
    case 'reminder':
      title = 'Remind me'
      primary = 'Set reminder'
      content = (
        <dl className="ai-proposal-fields">
          <dt>About</dt>
          <dd>{proposal.subject || '(No subject)'}</dd>
          <dt>When</dt>
          <dd>
            {time(proposal.dueAt, proposal.zone)}
            {proposal.condition === 'no-reply' && (
              <span className="ai-proposal-new">If no reply</span>
            )}
          </dd>
        </dl>
      )
      if (state === 'approved')
        done = (
          <p className="ai-proposal-outcome">
            Reminder set
            <button
              type="button"
              className="text-button"
              disabled={!!busy}
              onClick={() => void decide('undo')}
            >
              Undo
            </button>
          </p>
        )
      break
    case 'agent': {
      const name = AGENT_NAMES[proposal.agent]
      title = `${name} task`
      primary = 'Start'
      approveCard = () => void startAgent()
      // No project runs it in a folder of its own; only a new project needs a name.
      ready = !!agentFields && !!agentFields.task.trim() && (agentFields.project !== null || agentFields.newProject === null || !!agentFields.newProject.trim())
      const run = outcome?.run
      // Once started, the card shows what went along (a summary or chat no longer current stays out).
      const went = outcome?.context
      const along = went
        ? { conversation: went.includes('conversation'), summary: went.includes('summary'), chat: went.includes('chat') }
        : agentContext(proposal)
      content = pending && agentFields ? (
        <>
          <AgentChoice view={agents.view} value={agentFields} disabled={!!busy} onChange={setAgentFields} />
          <p className="setting-note">{accessNote(agentFields.agent, shownAccess ?? proposal.access)}</p>
          <AgentAlong
            proposal={proposal}
            context={agentFields.context}
            attachments={agentFields.attachments}
            {...(busy
              ? {}
              : {
                  onDrop: (key: string) =>
                    setAgentFields(
                      key === 'conversation' || key === 'summary' || key === 'chat'
                        ? { ...agentFields, context: { ...agentFields.context, [key]: false } }
                        : { ...agentFields, attachments: agentFields.attachments.filter((value) => value !== key) }
                    )
                })}
          />
        </>
      ) : (
        <>
          <dl className="ai-proposal-fields">
            <dt>Project</dt>
            <dd title={proposal.project?.path}>
              {proposal.project ? `${proposal.project.name} (${proposal.project.path})` : (proposal.newProject ?? OWN_FOLDER)}
            </dd>
          </dl>
          <div className="ai-proposal-body" tabIndex={-1}>
            {proposal.task}
          </div>
          <AgentAlong
            proposal={proposal}
            context={along}
            attachments={(proposal.attachments ?? []).map(agentFileKey)}
          />
        </>
      )
      if (state === 'approved' && run) {
        const task = taskOf(agents.view, run.id)
        const finished = (task?.run.state ?? run.state) === 'completed'
        done = (
          <>
            <AgentProgress task={task} fallback={run} />
            {finished && onNext && (
              <div className="ask-next" aria-label="Next steps">
                {[
                  ...(proposal.threadId ? ['Reply to say it’s done'] : []),
                  `Ask ${name} to publish it as an update`
                ].map((step) => (
                  <button key={step} type="button" className="ask-next-step" onClick={() => onNext(step)}>
                    {step}
                  </button>
                ))}
              </div>
            )}
          </>
        )
      }
      break
    }
    case 'label':
      title = 'Create label'
      primary = 'Create label'
      content = (
        <dl className="ai-proposal-fields">
          <dt>Name</dt>
          <dd>{proposal.name}</dd>
        </dl>
      )
      if (state === 'approved') done = <p className="ai-proposal-outcome">Label created</p>
      break
  }
  const closed = state === 'declined' || state === 'undone'
  return (
    <section
      className={`ai-proposal ${state}`}
      aria-label={title}
      tabIndex={0}
      data-card={event.id}
      data-pending={pending || undefined}
    >
      <header className="ai-proposal-head">
        <strong>{title}</strong>
        {state === 'declined' && <span className="ai-state">Discarded</span>}
        {state === 'undone' && <span className="ai-state">Undone</span>}
      </header>
      {!closed && content}
      {state === 'pending' && (
        <div className="ai-proposal-actions">
          <button
            type="button"
            className="primary"
            data-primary
            disabled={disabled || !ready}
            onClick={approveCard}
          >
            {primary}
            {pending && <Kbd binding="⌘↵" />}
          </button>
          {extra}
          {discard}
        </div>
      )}
      {working && (
        <p className="ai-activity" role="status">
          <Spinner />
          <span className="ai-shimmer">Working</span>
        </p>
      )}
      {state === 'approved' &&
        proposal.kind === 'message' &&
        proposal.intent !== 'send' &&
        outcome?.draftId && <div className="ai-proposal-actions">{extra}</div>}
      {done}
      {state === 'failed' && (
        <>
          <p className="ai-error" role="alert">
            {outcome?.message ?? 'This could not be done.'}
          </p>
          {proposal.kind === 'message' && outcome?.draftId && (
            <div className="ai-proposal-actions">{extra}</div>
          )}
        </>
      )}
      {error && (
        <p className="ai-error" role="alert">
          {error}
        </p>
      )}
    </section>
  )
}

// ⌘↵ approves the card that has focus, or else the newest card still waiting in `container`. It
// never approves on Escape, and a card that is not waiting is left alone.
export function approveKey(event: ReactKeyboardEvent<HTMLElement>, container: HTMLElement | null) {
  const keys = macKeys(event)
  if (
    event.key !== 'Enter' ||
    !keys.metaKey ||
    event.shiftKey ||
    event.altKey ||
    keys.ctrlKey ||
    event.nativeEvent.isComposing ||
    !container
  )
    return false
  const focused = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(
    '[data-card]'
  )
  const card =
    focused && container.contains(focused)
      ? focused
      : [...container.querySelectorAll<HTMLElement>('[data-card][data-pending]')].at(-1)
  const button = card?.matches('[data-pending]')
    ? card.querySelector<HTMLButtonElement>('button[data-primary]')
    : null
  if (!button || button.disabled) return false
  event.preventDefault()
  event.stopPropagation()
  button.click()
  return true
}

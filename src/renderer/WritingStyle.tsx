import { useEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import type { Account, AccountsView } from '../shared/accounts'
import { accountTitle } from '../shared/accounts'
import type { AiProvider, StyleAudience, StyleFields, StyleRun, WritingStyle } from '../shared/ai'
import type { Thread } from '../shared/contracts'
import { accountAiReady, costLabel, modelName, shortModelName, type Ai } from './Ai'
import { AiText } from './AiMarkdown'
import { PROVIDER_LABELS } from './AiProvider'
import { CloseIcon, FileIcon, PlusIcon, RefreshIcon, SearchIcon, SparkleIcon } from './icons'
import { displaySender, errorMessage, IconButton, mailDate, previewText } from './ui'
import { thisDevice } from '../shared/platform'

// Settings → AI → Writing style: each account with its style, and the studio that learns one
// from the account's own sent mail, lets the user review and try it, and saves it.

const EMPTY: StyleFields = {
  about: { describe: '', signOff: '', schedulingLink: '' },
  prompt: '',
  audiences: [],
  advanced: null
}
// The guide an advanced style starts from: the parts it is made of, as variables.
const DEFAULT_GUIDE = 'About me:\n{about}\n\nHow I write:\n{style}\n\nHow I adapt to who I write to:\n{audiences}'
const VARIABLES = ['{about}', '{style}', '{audiences}', '{sign_off}', '{scheduling_link}']
// A style can be saved or tried once the guide in use says something: the default style, or the
// whole guide under Advanced.
const usable = (fields: StyleFields) => !!(fields.advanced !== null ? fields.advanced.trim() : fields.prompt.trim())
const fieldsOf = (style: Pick<WritingStyle, keyof StyleFields>): StyleFields => ({
  about: { ...style.about },
  prompt: style.prompt,
  audiences: style.audiences.map((value) => ({ ...value })),
  advanced: style.advanced
})
const learnedLine = (style: WritingStyle | null) =>
  !style
    ? 'Not set up'
    : style.learnedAt
      ? `Learned ${mailDate(style.learnedAt)} from ${style.samples} sent message${style.samples === 1 ? '' : 's'}`
      : 'Written by you'

export function WritingStyleSettings({
  ai,
  accountId,
  onOpen
}: {
  ai: Ai
  // The account on screen.
  accountId: string
  // Opens the studio for an account, putting it on screen first when it is another one.
  onOpen: (accountId: string) => void
}) {
  const [accounts, setAccounts] = useState<Account[]>([])
  const [styles, setStyles] = useState<Record<string, WritingStyle | null>>({})
  useEffect(() => {
    let live = true
    const read = (view: AccountsView) => {
      // Every account: a style is learned from the mail on this Mac too, connected or not.
      if (live) setAccounts(view.accounts.map((value) => value.account))
    }
    void window.volplane.accounts?.({}).then(read).catch(() => {})
    const off = window.volplane.onAccounts?.(read)
    return () => {
      live = false
      off?.()
    }
  }, [])
  // Each account's saved style is read while it is on screen.
  useEffect(() => {
    let live = true
    void window.volplane
      .aiStyle({ accountId })
      .then((style) => live && setStyles((current) => ({ ...current, [accountId]: style })))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [accountId])
  const ready = (id: string) => accountAiReady(ai.status, id)
  const shown = accounts
  return (
    <section className="settings-section writing-style-settings" aria-label="Writing style">
      <h4>Writing style</h4>
      {shown.map((account) => {
        const style = account.id === accountId ? (styles[account.id] ?? null) : undefined
        const available = ready(account.id)
        return (
          <div key={account.id} className="setting-row style-account">
            <div>
              <strong>{accountTitle(account)}</strong>
              <span>
                {!available
                  ? 'Add an API key in Settings → AI to use a writing style.'
                  : style === undefined
                    ? account.email
                    : learnedLine(style)}
              </span>
            </div>
            <button
              type="button"
              className={style ? 'text-button' : 'primary'}
              disabled={!available}
              onClick={() => onOpen(account.id)}
            >
              {style ? 'Edit writing style' : 'Create my writing style'}
            </button>
          </div>
        )
      })}
    </section>
  )
}

type Stage = 'loading' | 'intro' | 'learning' | 'review'
// Unsaved edits, by account, kept when the studio closes so reopening it finds them again; saving or
// forgetting the style clears them.
const working = new Map<string, { fields: StyleFields; summary: string; fromRun: string | null; at: number }>()

export function StyleStudio({
  ai,
  accountId,
  account,
  onClose,
  onRestoreFocus
}: {
  ai: Ai
  accountId: string
  account: Account | null
  onClose: () => void
  // Where focus goes once the studio has closed.
  onRestoreFocus?: () => void
}) {
  const [stage, setStage] = useState<Stage>('loading')
  const [saved, setSaved] = useState<WritingStyle | null>(null)
  const [fields, setFields] = useState<StyleFields>(EMPTY)
  const [summary, setSummary] = useState('')
  const [fromRun, setFromRun] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  // Learning again replaces unsaved edits, so it asks first.
  const [confirmLearn, setConfirmLearn] = useState(false)
  // Counts edits, so a save marks only what it sent as saved.
  const revision = useRef(0)
  // Answers that arrive after the studio closed change nothing (learning they started is ended).
  const open = useRef(true)
  useEffect(
    () => () => {
      open.current = false
    },
    []
  )
  const run = ai.status?.style?.accountId === accountId ? ai.status.style : null
  const provider = ai.status?.provider ? PROVIDER_LABELS[ai.status.provider] : 'your AI provider'
  useEffect(() => {
    let live = true
    void window.volplane
      .aiStyle({ accountId })
      .then((style) => {
        if (!live) return
        setSaved(style)
        const kept = working.get(accountId)
        if (kept) {
          setFields(kept.fields)
          setSummary(kept.summary)
          setFromRun(kept.fromRun)
          setDirty(true)
          setNotice('Unsaved changes from before.')
        } else if (style) {
          setFields(fieldsOf(style))
          setSummary(style.summary)
        }
        const running = run && (run.state === 'reading' || run.state === 'writing')
        // An analysis that finished after the style was last saved is offered for review again.
        const finished = run?.state === 'completed' && !!run.draft && (run.completedAt ?? 0) > Math.max(style?.updatedAt ?? 0, kept?.at ?? 0)
        setStage(running || finished ? 'learning' : style || kept ? 'review' : 'intro')
      })
      .catch((cause) => {
        if (live) {
          setError(errorMessage(cause))
          setStage('intro')
        }
      })
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId])
  const act = async (task: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await task()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }
  const learn = () => {
    setConfirmLearn(false)
    return act(async () => {
      const status = await window.volplane.aiLearnStyle({ accountId })
      // Closed while it started: the run it started ends too.
      if (!open.current) return void window.volplane.aiCancelStyle({ accountId }).catch(() => {})
      ai.setStatus(status)
      setStage('learning')
    })
  }
  const review = (value: StyleRun) => {
    if (!value.draft) return
    const { summary: text, ...draft } = value.draft
    const next = { ...draft, advanced: fields.advanced }
    setFields(next)
    setSummary(text)
    setFromRun(value.id)
    setDirty(true)
    revision.current++
    working.set(accountId, { fields: next, summary: text, fromRun: value.id, at: Date.now() })
    setStage('review')
  }
  const save = () => {
    const sent = { fields, summary, fromRun, revision: revision.current }
    return act(async () => {
      const value = await window.volplane.aiSaveStyle({ accountId, style: sent.fields, summary: sent.summary, run: sent.fromRun })
      if (!open.current) return
      setSaved(value)
      // Edits made while it saved are still unsaved.
      if (revision.current === sent.revision) {
        setDirty(false)
        setFromRun(null)
        working.delete(accountId)
      }
      setNotice('Saved. New drafts follow this style.')
    })
  }
  const forget = () => {
    const sent = revision.current
    return act(async () => {
      await window.volplane.aiForgetStyle({ accountId })
      // Edits typed while it forgot stay, as unsaved changes.
      if (revision.current !== sent) {
        if (open.current) setSaved(null)
        return
      }
      working.delete(accountId)
      if (!open.current) return
      setSaved(null)
      setFields(EMPTY)
      setSummary('')
      setFromRun(null)
      setDirty(false)
      setStage('intro')
    })
  }
  const edit = (change: (current: StyleFields) => StyleFields) => {
    setFields((current) => {
      const next = change(current)
      working.set(accountId, { fields: next, summary, fromRun, at: Date.now() })
      return next
    })
    revision.current++
    setDirty(true)
    setNotice(null)
  }
  // Closing ends whatever the studio started (learning still being written, a preview); unsaved
  // edits stay for the next opening.
  const close = () => {
    open.current = false
    void window.volplane.aiCancelStyle({ accountId }).catch(() => {})
    onClose()
  }
  return (
    <Dialog.Root open onOpenChange={(next) => !next && close()}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content
          className="dialog style-studio"
          aria-describedby={undefined}
          // Only Escape and Close end it: a run or unsaved edits never go on a stray click or focus.
          onInteractOutside={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            onRestoreFocus?.()
          }}
        >
          <div className="style-studio-side">
            <header className="style-studio-head">
              <Dialog.Title>
                Writing style
                {account && <span>{accountTitle(account)}</span>}
              </Dialog.Title>
              <IconButton label="Close" binding="Esc" onClick={close}>
                <CloseIcon />
              </IconButton>
            </header>
            <div className="style-studio-body">
              {stage === 'intro' && (
                <section className="style-intro">
                  <h3>Learn how you write</h3>
                  <p>
                    Volplane reads up to 24 of your sent messages from the last year and sends them to {provider} to describe
                    how you write. Nothing is saved until you review it.
                  </p>
                  <div className="button-row">
                    <button type="button" className="primary" disabled={busy} onClick={() => void learn()}>
                      Find my writing style
                    </button>
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={() => {
                        setFields(EMPTY)
                        setStage('review')
                      }}
                    >
                      Write it myself
                    </button>
                  </div>
                </section>
              )}
              {stage === 'learning' && <Learning ai={ai} run={run} busy={busy} onReview={review} onRetry={() => void learn()} />}
              {stage === 'review' && (
                <Review
                  fields={fields}
                  summary={summary}
                  learned={saved && !fromRun ? learnedLine(saved) : fromRun ? 'Learned just now. Review it, then save.' : null}
                  onEdit={edit}
                  onRelearn={() => (dirty ? setConfirmLearn(true) : void learn())}
                  busy={busy}
                />
              )}
              {stage === 'loading' && <p className="style-quiet">Loading…</p>}
            </div>
            {confirmLearn && (
              <div className="style-confirm" role="alert">
                <span>Learning again replaces your unsaved changes.</span>
                <button type="button" className="text-button danger" disabled={busy} onClick={() => void learn()}>
                  Learn again
                </button>
                <button type="button" className="text-button" onClick={() => setConfirmLearn(false)}>
                  Keep editing
                </button>
              </div>
            )}
            {(error || notice) && (
              <p className={error ? 'error' : 'style-notice'} role={error ? 'alert' : 'status'}>
                {error ?? notice}
              </p>
            )}
            {stage === 'review' && (
              <footer className="style-studio-foot">
                {saved && (
                  <button type="button" className="text-button danger" disabled={busy} onClick={() => void forget()}>
                    Forget this style
                  </button>
                )}
                <span className="style-spacer" />
                <button type="button" disabled={busy} onClick={close}>
                  {dirty ? 'Cancel' : 'Done'}
                </button>
                <button type="button" className="primary" disabled={busy || !dirty || !usable(fields)} onClick={() => void save()}>
                  Save
                </button>
              </footer>
            )}
          </div>
          <div className="style-studio-stage">
            {stage === 'review' ? (
              <Preview ai={ai} accountId={accountId} fields={fields} />
            ) : (
              <LiveView run={stage === 'learning' ? run : null} />
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

// Which provider and model a studio request ran on, a paid model marked, and what it cost.
function StudioMeta({ ai, provider, model, cost }: { ai: Ai; provider: AiProvider | null; model: string | null; cost: number | null }) {
  if (!provider || !model) return null
  const name = modelName(ai.status, model)
  const paid = provider === 'openrouter' && !ai.status?.models.find((value) => value.slug === model)?.free
  return (
    <div className="ai-meta style-meta">
      <span className="ai-model" title={name}>
        <SparkleIcon size={12} />
        {PROVIDER_LABELS[provider]} {shortModelName(name)}
      </span>
      {paid && <i className="chip paid">paid</i>}
      {cost !== null && <span className="ai-cost">Cost {costLabel(cost)}</span>}
    </div>
  )
}

const PHASES = [
  ['reading', 'Read'],
  ['writing', 'Analyze'],
  ['completed', 'Review']
] as const

function Learning({
  ai,
  run,
  busy,
  onReview,
  onRetry
}: {
  ai: Ai
  run: StyleRun | null
  busy: boolean
  onReview: (run: StyleRun) => void
  onRetry: () => void
}) {
  const log = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = log.current
    if (element) element.scrollTop = element.scrollHeight
  }, [run?.log.length, run?.text])
  if (!run) return <p className="style-quiet">Starting…</p>
  const phase = PHASES.findIndex(([state]) => state === run.state)
  const title =
    run.state === 'reading'
      ? 'Reading your sent mail'
      : run.state === 'writing'
        ? 'Describing how you write'
        : run.state === 'completed'
          ? 'Your writing style'
          : run.state === 'cancelled'
            ? 'Stopped'
            : 'This did not work'
  return (
    <section className="style-learning">
      <ol className="style-phases" aria-label="Progress">
        {PHASES.map(([state, label], index) => (
          <li key={state} data-state={index < phase || run.state === 'completed' ? 'done' : index === phase ? 'now' : 'next'}>
            {label}
          </li>
        ))}
      </ol>
      <h3>{title}</h3>
      {run.samples > 0 && (
        <p className="style-quiet">
          {run.samples} {run.samples === 1 ? 'message' : 'messages'} to {run.people} {run.people === 1 ? 'person' : 'people'}
        </p>
      )}
      <div className="style-log" ref={log}>
        {run.log.map((entry, index) => (
          <div
            key={`${entry.at}-${index}`}
            className="style-log-row"
            data-kind={entry.kind}
            // The messages sent come in together; they settle in one after another, and the one on
            // screen is marked.
            data-current={run.view?.kind === 'message' && entry.kind === 'read' && entry.label.endsWith(`: ${run.view.subject || '(No subject)'}`) ? '' : undefined}
            style={{ animationDelay: `${Math.min(index, 24) * 45}ms` }}
          >
            {entry.kind === 'search' ? <SearchIcon size={13} /> : <FileIcon size={13} />}
            <span>{entry.label}</span>
            {entry.count !== null && <em>{entry.count}</em>}
          </div>
        ))}
        {run.text && (
          <div className="style-summary">
            <AiText text={run.text} valid={() => false} streaming={run.state === 'writing'} />
          </div>
        )}
      </div>
      <StudioMeta ai={ai} provider={run.provider} model={run.model} cost={run.cost} />
      {run.state === 'completed' && run.draft && (
        <div className="button-row">
          <button type="button" className="primary" onClick={() => onReview(run)}>
            Review my style
          </button>
        </div>
      )}
      {(run.state === 'failed' || run.state === 'cancelled') && (
        <>
          {run.error && (
            <p className="error" role="alert">
              {run.error}
            </p>
          )}
          <div className="button-row">
            <button type="button" className="primary" disabled={busy} onClick={onRetry}>
              Try again
            </button>
          </div>
        </>
      )}
    </section>
  )
}

function Review({
  fields,
  summary,
  learned,
  busy,
  onEdit,
  onRelearn
}: {
  fields: StyleFields
  summary: string
  learned: string | null
  busy: boolean
  onEdit: (change: (current: StyleFields) => StyleFields) => void
  onRelearn: () => void
}) {
  const advanced = fields.advanced !== null
  const about = (key: keyof StyleFields['about'], value: string) =>
    onEdit((current) => ({ ...current, about: { ...current.about, [key]: value } }))
  const audience = (id: string, change: Partial<StyleAudience>) =>
    onEdit((current) => ({ ...current, audiences: current.audiences.map((value) => (value.id === id ? { ...value, ...change } : value)) }))
  return (
    <section className="style-review">
      <div className="style-review-head">
        <span className="style-quiet">{learned}</span>
        <button type="button" className="text-button" disabled={busy} onClick={onRelearn}>
          <RefreshIcon size={13} />
          Learn again
        </button>
        <label className="style-advanced-toggle">
          Advanced
          <input
            type="checkbox"
            role="switch"
            className="switch"
            checked={advanced}
            onChange={(event) => onEdit((current) => ({ ...current, advanced: event.target.checked ? DEFAULT_GUIDE : null }))}
          />
        </label>
      </div>
      {summary && !advanced && (
        <details className="style-summary-card">
          <summary>How you write</summary>
          <AiText text={summary} valid={() => false} />
        </details>
      )}
      {advanced ? (
        <div className="style-group">
          <div className="style-group-head">
            <h4>Writing guide</h4>
            <button type="button" className="text-button" onClick={() => onEdit((current) => ({ ...current, advanced: DEFAULT_GUIDE }))}>
              Reset to default
            </button>
          </div>
          <p className="style-quiet">
            Sent with every draft written as you. You can use {VARIABLES.map((value, index) => (
              <span key={value}>
                <code>{value}</code>
                {index < VARIABLES.length - 1 ? ' ' : ''}
              </span>
            ))}
          </p>
          <textarea
            className="style-guide-input"
            aria-label="Writing guide"
            value={fields.advanced ?? ''}
            maxLength={12000}
            onChange={(event) => onEdit((current) => ({ ...current, advanced: event.target.value }))}
          />
        </div>
      ) : (
        <>
          <div className="style-group">
            <h4>About me</h4>
            <label className="style-field">
              <span>How you describe yourself</span>
              <input value={fields.about.describe} maxLength={200} placeholder="Founder at Edgetr" onChange={(event) => about('describe', event.target.value)} />
            </label>
            <label className="style-field">
              <span>Scheduling link</span>
              <input
                value={fields.about.schedulingLink}
                maxLength={300}
                placeholder="https://"
                inputMode="url"
                onChange={(event) => about('schedulingLink', event.target.value.trim())}
              />
            </label>
            <label className="style-field">
              <span>Sign-off</span>
              <textarea rows={2} value={fields.about.signOff} maxLength={80} onChange={(event) => about('signOff', event.target.value)} />
            </label>
          </div>
          <div className="style-group">
            <h4>Default style</h4>
            <textarea
              className="style-prompt-input"
              aria-label="Default style"
              value={fields.prompt}
              maxLength={4000}
              placeholder="How your drafts should sound: tone, greetings, length, structure, sign-off."
              onChange={(event) => onEdit((current) => ({ ...current, prompt: event.target.value }))}
            />
          </div>
          <div className="style-group">
            <div className="style-group-head">
              <h4>Audiences</h4>
              <button
                type="button"
                className="text-button"
                disabled={fields.audiences.length >= 12}
                onClick={() =>
                  onEdit((current) => ({
                    ...current,
                    audiences: [...current.audiences, { id: crypto.randomUUID(), name: '', who: '', rules: '' }]
                  }))
                }
              >
                <PlusIcon size={13} />
                Add audience
              </button>
            </div>
            {!fields.audiences.length && <p className="style-quiet">One style for everyone.</p>}
            {fields.audiences.map((value) => (
              <div key={value.id} className="style-audience">
                <div className="style-audience-head">
                  <input
                    aria-label="Audience name"
                    placeholder="Name"
                    value={value.name}
                    maxLength={80}
                    onChange={(event) => audience(value.id, { name: event.target.value })}
                  />
                  <IconButton
                    label={`Remove ${value.name || 'audience'}`}
                    onClick={() => onEdit((current) => ({ ...current, audiences: current.audiences.filter((entry) => entry.id !== value.id) }))}
                  >
                    <CloseIcon size={13} />
                  </IconButton>
                </div>
                <input
                  aria-label={`Who is in ${value.name || 'this audience'}`}
                  placeholder="Who: kinds of people, organizations or domains"
                  value={value.who}
                  maxLength={240}
                  onChange={(event) => audience(value.id, { who: event.target.value })}
                />
                <textarea
                  aria-label={`How you write to ${value.name || 'this audience'}`}
                  rows={3}
                  placeholder="How you write to them"
                  value={value.rules}
                  maxLength={1200}
                  onChange={(event) => audience(value.id, { rules: event.target.value })}
                />
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  )
}

// While the style is learned: what is being read, inside a softly turning ring.
function LiveView({ run }: { run: StyleRun | null }) {
  const view = run?.view ?? null
  const working = !!run && (run.state === 'reading' || run.state === 'writing')
  return (
    <div className={`style-live ${working ? 'working' : ''}`}>
      <div className="style-live-card">
        {!view ? (
          <div className="style-live-empty">
            <SparkleIcon size={18} />
            <span>{working ? 'Looking through your sent mail' : 'Your sent mail shows here while it is read'}</span>
          </div>
        ) : view.kind === 'search' ? (
          <div className="style-live-list" key={view.label}>
            <p className="style-live-label">
              <SearchIcon size={13} />
              {view.label}
            </p>
            {view.results.length
              ? view.results.map((entry, index) => (
                  <div key={index} className="style-live-row" style={{ animationDelay: `${index * 40}ms` }}>
                    <span className="style-live-to">To {entry.to || 'unknown'}</span>
                    <span className="style-live-subject">{entry.subject || '(No subject)'}</span>
                    <span className="style-live-snippet">{entry.snippet}</span>
                    <time>{mailDate(entry.date)}</time>
                  </div>
                ))
              : Array.from({ length: 6 }, (_, index) => <div key={index} className="style-live-skeleton" />)}
          </div>
        ) : (
          <article className="style-live-message" key={`${view.subject}-${view.date}`}>
            <h3>{view.subject || '(No subject)'}</h3>
            <p className="style-live-meta">
              <span>To {view.to}</span>
              <span>{mailDate(view.date, true)}</span>
            </p>
            <p className="style-live-text">{view.text}</p>
          </article>
        )}
      </div>
    </div>
  )
}

// The review's sandbox: a conversation from the inbox, as Volplane shows it, and a reply written
// with the style as it stands. Nothing here is saved or sent.
function Preview({ ai, accountId, fields }: { ai: Ai; accountId: string; fields: StyleFields }) {
  const [rows, setRows] = useState<{ id: string; subject: string; from: string; date: number }[]>([])
  const [threadId, setThreadId] = useState<string | null>(null)
  const [thread, setThread] = useState<Thread | null>(null)
  const [error, setError] = useState<string | null>(null)
  // The preview this sandbox asked for, and the style it was written with.
  const [requested, setRequested] = useState<{ id: string; style: string; threadId: string } | null>(null)
  const style = JSON.stringify(fields)
  // The conversation picked now, for answers to requests made for an earlier one.
  const picked = useRef(threadId)
  picked.current = threadId
  useEffect(() => {
    let live = true
    void window.volplane
      .aiStyleConversations({ accountId })
      .then((value) => {
        if (!live) return
        setRows(value)
        setThreadId((current) => current ?? value[0]?.id ?? null)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [accountId])
  useEffect(() => {
    if (!threadId) return
    let live = true
    setThread(null)
    // A preview for the conversation picked before ends with it.
    setRequested(null)
    void window.volplane.aiCancelPreview({ accountId }).catch(() => {})
    void window.volplane
      .thread({ id: threadId })
      .then((value) => live && setThread(value))
      .catch((cause) => live && setError(errorMessage(cause)))
    return () => {
      live = false
    }
  }, [threadId])
  const shown = ai.status?.stylePreview
  const preview =
    requested && shown?.id === requested.id && shown.accountId === accountId && shown.threadId === threadId && requested.threadId === threadId
      ? shown
      : null
  const outdated = !!preview && !!requested && requested.style !== style
  const writing = preview?.state === 'streaming'
  // The messages the preview writes from: no drafts, Trash or Spam, as main sends them.
  const messages = useMemo(
    () => thread?.messages.filter((message) => !message.labels.some((label) => ['DRAFT', 'TRASH', 'SPAM'].includes(label))).slice(-3) ?? [],
    [thread]
  )
  const write = () => {
    if (!threadId) return
    setError(null)
    const sent = style
    const conversation = threadId
    void window.volplane
      .aiPreviewStyle({ accountId, threadId, style: fields })
      .then((status) => {
        // Another conversation was picked meanwhile: this one's preview ends unseen.
        if (picked.current !== conversation) return void window.volplane.aiCancelPreview({ accountId }).catch(() => {})
        if (status.stylePreview) setRequested({ id: status.stylePreview.id, style: sent, threadId: conversation })
        ai.setStatus(status)
      })
      .catch((cause) => setError(errorMessage(cause)))
  }
  return (
    <div className="style-preview">
      <div className="style-preview-reader">
        <select
          className="style-preview-picker"
          aria-label="Conversation to try the style on"
          value={threadId ?? ''}
          onChange={(event) => setThreadId(event.target.value || null)}
        >
          {rows.map((row) => (
            <option key={row.id} value={row.id}>
              {row.subject || '(No subject)'}, from {displaySender(row.from)}
            </option>
          ))}
        </select>
        <div className="style-preview-messages">
          {messages.map((message) => (
            <article key={message.id} className="style-preview-message">
              <header>
                <strong>{displaySender(message.from)}</strong>
                <time>{mailDate(message.date, true)}</time>
              </header>
              <p>{previewText(message.text).slice(0, 900) || message.preview}</p>
            </article>
          ))}
          {!messages.length && !error && <p className="style-quiet">{rows.length ? 'Loading…' : `No conversations on ${thisDevice()} yet.`}</p>}
        </div>
      </div>
      <div className="style-preview-draft" aria-live="polite">
        <header>
          <span>Draft preview</span>
          <button type="button" className="text-button accent" disabled={!threadId || writing || !usable(fields)} onClick={write}>
            {preview ? <RefreshIcon size={13} /> : <SparkleIcon size={13} />}
            {preview ? 'Write again' : 'Preview my writing style'}
          </button>
        </header>
        <div className="style-preview-text">
          {preview?.text ? (
            <p>{preview.text}</p>
          ) : writing ? (
            <p className="style-quiet">Writing…</p>
          ) : (
            <p className="style-quiet">A reply to this conversation in your style. Nothing here is sent.</p>
          )}
          {preview?.state === 'cancelled' && (
            <p className="style-quiet">{preview.text ? 'Stopped before it finished.' : 'Stopped.'}</p>
          )}
          {outdated && <p className="style-quiet">Written before your latest changes.</p>}
          {(preview?.error || error) && (
            <p className="error" role="alert">
              {preview?.error ?? error}
            </p>
          )}
          {preview && <StudioMeta ai={ai} provider={preview.provider} model={preview.model} cost={preview.cost} />}
        </div>
      </div>
    </div>
  )
}

import { useEffect, useId, useRef, useState } from 'react'
import type { WorkflowState } from '../shared/workflow'
import { accountAiReady, costLabel, modelName, type Ai } from './Ai'
import { PROVIDER_LABELS } from './AiProvider'
import { Hint } from './ui'

type Props = {
  accountId: string
  state: WorkflowState
  ai: Ai
  onChange: () => void
}

// Settings → Advanced: Organize now with what sorting did, and automatic cleanup. Sorting itself is
// one switch on the AI page (`SortInboxSetting`).
export function AutomationSettings(props: Props) {
  return <AccountAutomationSettings key={props.accountId} {...props} />
}
// Settings → AI: Sort my inbox, one switch for the account on screen that turns sorting by topic
// (Auto organize with Sort new mail by topic) and Noise on or off together. On while any of them
// is on (an earlier version set them one by one); turning it on needs an AI provider and model.
export function SortInboxSetting(props: Props & { email: string }) {
  return <AccountSortInbox key={props.accountId} {...props} />
}
function AccountSortInbox({ email, ...props }: Props & { email: string }) {
  // Names the switch: the hint beside its label is a button of its own.
  const id = useId()
  const { state } = props
  const owner = useAutomation(props)
  // Without a key it shows off, whatever is saved: nothing sorts until a key is in.
  const ready = accountAiReady(props.ai.status, props.accountId)
  const on = ready && (state.autoOrganize || state.topicOrganize || state.noiseSorting)
  return (
    <section className="settings-section" aria-label="Sorting">
      <label className="setting-row" htmlFor={id}>
        <span>
          Sort my inbox
          <Hint text={`Sorts new mail in ${email} into topic splits and Noise.`} />
        </span>
        <input
          id={id}
          className="switch"
          role="switch"
          type="checkbox"
          checked={on}
          disabled={owner.busy || !ready}
          onChange={(event) => {
            const enabled = event.target.checked
            void owner.run((current) =>
              owner.save({ autoOrganize: enabled, topicOrganize: enabled, noiseSorting: enabled }, enabled, current)
            )
          }}
        />
      </label>
      {owner.message && (
        <p className="setting-note" role="status">
          {owner.message}
        </p>
      )}
    </section>
  )
}
type Fields = Partial<Pick<WorkflowState, 'autoOrganize' | 'topicOrganize' | 'noiseSorting' | 'autoCleanup'>>
// What the automation controls share: one change at a time, fenced by the account and the AI
// status it started with, each saved over a fresh read of main's state.
function useAutomation({ accountId, ai, onChange }: Props) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const alive = useRef(true)
  const generation = useRef(0)
  const pending = useRef(false)
  const status = useRef(ai.status)
  status.current = ai.status
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      generation.current++
    }
  }, [])
  const organization =
    ai.status?.organization?.accountId === accountId ? ai.status.organization : null
  const running = organization?.state === 'running'
  const topics = ai.status?.topics?.accountId === accountId ? ai.status.topics : null
  const changed = useRef(onChange)
  changed.current = onChange
  useEffect(() => {
    if (organization && !running) changed.current()
  }, [organization?.id, organization?.state])
  useEffect(() => {
    if (topics?.state === 'completed') changed.current()
  }, [topics?.id, topics?.state])
  const ready = async (current: () => boolean) => {
    const selected = status.current
    if (selected?.accountId && selected.accountId !== accountId) {
      setMessage('AI settings are loading for this account. Try again.')
      return false
    }
    if (selected?.connection !== 'connected' || !selected.provider || !selected.selectedModel) {
      setMessage('Connect an AI provider and choose a model above.')
      return false
    }
    return current() && sameProvider(selected)
  }
  const sameProvider = (selected: Ai['status']) =>
    status.current?.connection === 'connected' &&
    status.current.provider === selected?.provider &&
    status.current.selectedModel === selected?.selectedModel &&
    (!status.current.accountId || status.current.accountId === accountId)
  const run = async (action: (current: () => boolean) => Promise<void>) => {
    if (pending.current) return
    pending.current = true
    const started = generation.current
    const current = () => alive.current && generation.current === started
    setBusy(true)
    setMessage('')
    try {
      await action(current)
    } catch (error) {
      if (current())
        setMessage(error instanceof Error ? error.message : 'Could not update mail organization.')
    } finally {
      if (current()) {
        pending.current = false
        setBusy(false)
        changed.current()
      }
    }
  }
  const organize = async (current: () => boolean, confirmed = false) => {
    if ((!confirmed && !(await ready(current))) || !current()) return
    const result = await window.volplane.aiOrganize({ accountId })
    if (current())
      setMessage(
        result.splits.length
          ? `Added ${result.splits.length} ${result.splits.length === 1 ? 'split' : 'splits'}.`
          : 'No new splits were needed.'
      )
  }
  // `needsAi`: the change turns an AI feature on, so it needs a provider and a model first.
  const save = async (fields: Fields, needsAi: boolean, current: () => boolean) => {
    if (needsAi && !(await ready(current))) return
    if (!current()) return
    const selected = status.current
    const fresh = (await window.volplane.workflow({ accountId })).state
    if (!current() || (needsAi && !sameProvider(selected))) return
    await window.volplane.saveAutomation({
      accountId,
      revision: fresh.revision,
      autoOrganize: fields.autoOrganize ?? fresh.autoOrganize,
      topicOrganize: fields.topicOrganize ?? fresh.topicOrganize,
      noiseSorting: fields.noiseSorting ?? fresh.noiseSorting,
      autoCleanup: fields.autoCleanup ?? fresh.autoCleanup
    })
  }
  return { busy, message, setMessage, run, save, organize, organization, running, topics }
}
// The mail a run read, closed until opened.
function MailUsed({ source }: { source: { messageIds: string[]; messages: { id: string; subject: string; from: string }[] } }) {
  return (
    <details className="setting-note mail-used">
      <summary>
        Mail used ({source.messageIds.length})
      </summary>
      <ul>
        {source.messages.map((item) => (
          <li key={item.id}>
            <span>{item.subject || '(No subject)'}</span>
            <span>{item.from}</span>
          </li>
        ))}
      </ul>
    </details>
  )
}
function AccountAutomationSettings(props: Props) {
  const { accountId, state, ai } = props
  const { busy, setMessage, message, run, save, organize, organization, running, topics } = useAutomation(props)
  const used = (record: { provider: keyof typeof PROVIDER_LABELS; model: string; cost: number | null }) =>
    `${PROVIDER_LABELS[record.provider]} ${modelName(ai.status, record.model)}${record.cost === null ? '' : `, ${costLabel(record.cost)}`}`
  const sorting = state.autoOrganize && state.topicOrganize
  const cleanup = state.autoCleanupResult
  const unchanged = cleanup ? cleanup.unsubmitted + cleanup.queued + cleanup.missing : 0
  // Names the switch: the hint beside its label is a button of its own.
  const id = useId()
  const [undone, setUndone] = useState<string | null>(null)
  return (
    <section className="settings-section" aria-label="Mail organization">
      {(sorting || state.noiseSorting) && topics && topics.state !== 'cancelled' && (
        <>
          <div className="setting-row">
            <span role="status">
              {topics.state === 'running'
                ? 'Sorting…'
                : topics.state === 'failed'
                  ? topics.error
                  : `Sorted ${topics.sorted} ${topics.sorted === 1 ? 'conversation' : 'conversations'}${topics.added ? `, added ${topics.added} ${topics.added === 1 ? 'split' : 'splits'}` : ''}.`}
              <Hint text={used(topics)} />
            </span>
            {topics.state === 'running' && (
              <div className="button-row">
                <button
                  onClick={() => void window.volplane.aiCancel({ id: topics.id }).catch(() => {})}
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
          {topics.source && (
            <MailUsed source={topics.source} />
          )}
        </>
      )}
      <div className="setting-row">
        <span>
          AI splits
          <Hint text={`Reads recent inbox mail and adds splits for its topics.${organization?.source ? `\nLast run: ${used(organization)}` : ''}`} />
          {running && (
            <span className="setting-note" role="status">
              Organizing…
            </span>
          )}
        </span>
        <div className="button-row">
          {running ? (
            <button
              onClick={() => organization && void window.volplane.aiCancel({ id: organization.id }).catch(() => {})}
            >
              Cancel
            </button>
          ) : (
            <button disabled={busy} onClick={() => void run((current) => organize(current))}>
              Organize now
            </button>
          )}
        </div>
      </div>
      {organization?.source && (
        <MailUsed source={organization.source} />
      )}
      {organization?.error && (
        <p className="setting-note" role="status">
          {organization.error}
        </p>
      )}
      <label className="setting-row" htmlFor={id}>
        <span>
          Move read Promotions and Social mail to Trash after 30 days
          <Hint text="Runs once a day while Volplane is open. Keeps starred, important, unread, draft and sent mail, and mail with reminders or in your own splits." />
        </span>
        <input
          id={id}
          className="switch"
          role="switch"
          type="checkbox"
          checked={state.autoCleanup}
          disabled={busy}
          onChange={(event) => {
            const enabled = event.target.checked
            void run((current) => save({ autoCleanup: enabled }, false, current))
          }}
        />
      </label>
      {cleanup && (
        <div className="setting-row">
          <span role="status">
            {cleanup.error ||
              (cleanup.applied
                ? `Moved ${cleanup.applied} ${cleanup.applied === 1 ? 'conversation' : 'conversations'} to Trash.`
                : 'Nothing to move to Trash.')}
            {cleanup.failed + unchanged > 0 && (
              <span className="setting-note">
                {[
                  cleanup.failed ? `${cleanup.failed} need review.` : '',
                  unchanged ? `${unchanged} not changed.` : ''
                ]
                  .filter(Boolean)
                  .join(' ')}
              </span>
            )}
          </span>
          {cleanup.operationId && cleanup.applied > 0 && undone !== cleanup.operationId && (
            <div className="button-row">
              <button
                disabled={busy}
                onClick={() =>
                  void run(async (current) => {
                    const result = await window.volplane.undoAction({
                      accountId,
                      id: cleanup.operationId!
                    })
                    if (!current()) return
                    setMessage(
                      `Undid ${result.applied} of ${result.conversations} conversations.${result.error ? ` ${result.error}` : ''}${result.failed ? ` ${result.failed} need review.` : ''}${result.unsubmitted ? ` ${result.unsubmitted} not undone yet.` : ''}`
                    )
                    if (
                      result.applied === result.conversations &&
                      !result.failed &&
                      !result.unsubmitted
                    )
                      setUndone(cleanup.operationId)
                  })
                }
              >
                Undo cleanup
              </button>
            </div>
          )}
        </div>
      )}
      {message && (
        <p className="setting-note" role="status">
          {message}
        </p>
      )}
    </section>
  )
}

export function DeliverySetting({
  ai,
  accountId,
  email
}: Pick<Props, 'ai' | 'accountId'> & { email: string }) {
  const id = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const status = ai.status?.delivery
  const on = !!status?.accounts.includes(accountId)
  const cost = on && status?.cost != null ? ` The last request cost ${costLabel(status.cost)}.` : ''
  return (
    <section className="settings-section" aria-label="Deliveries">
      <label className="setting-row" htmlFor={id}>
        <span>
          Track deliveries
          <Hint
            text={`Your AI provider gets the sender, subject, date and an excerpt of each message received by ${email}, plus parcel details. Tracking starts with the last 14 days, including archived mail.${cost}`}
          />
        </span>
        <input
          id={id}
          className="switch"
          role="switch"
          type="checkbox"
          checked={on}
          aria-label="Track deliveries"
          disabled={busy || (!on && !accountAiReady(ai.status, accountId))}
          onChange={(event) => {
            setBusy(true)
            setError(false)
            void window.volplane
              .aiTrackDeliveries({ accountId, enabled: event.target.checked })
              .then(ai.setStatus, () => setError(true))
              .finally(() => setBusy(false))
          }}
        />
      </label>
      {error && (
        <p role="alert" className="setting-note">
          Couldn’t change delivery tracking. Try again.
        </p>
      )}
      {on && status?.failed && (
        <p role="status" className="setting-note">
          Couldn’t check deliveries. Volplane will try again later.
        </p>
      )}
    </section>
  )
}

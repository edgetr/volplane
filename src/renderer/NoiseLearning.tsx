import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { WorkflowState } from '../shared/workflow'

type Props = {
  accountId: string
  state: WorkflowState | null
  onChange: () => void | Promise<void>
}
type Receipt = { token: string; epoch: number; expiresAt: number; threadId?: string }
const PAGE_SIZE = 20
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : 'Could not update learned examples. Try again.'

export function NoiseLearning(props: Props) {
  return <AccountNoiseLearning key={props.accountId} {...props} />
}

function AccountNoiseLearning({ accountId, state, onChange }: Props) {
  // Keep main's returned snapshot until the parent's workflow reload catches up. Never rebuild
  // examples locally: a newer correction or failed Undo must stay exactly as main recorded it.
  const [saved, setSaved] = useState<WorkflowState | null>(null)
  const view = state && (!saved || state.revision >= saved.revision) ? state : saved
  const [limit, setLimit] = useState(PAGE_SIZE)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [receipt, setReceipt] = useState<Receipt | null>(null)
  const pending = useRef(false)
  const alive = useRef(true)
  const generation = useRef(0)
  const changed = useRef(onChange)
  changed.current = onChange
  const section = useRef<HTMLElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const focus = useRef<{ from: Element | null; index: number; threadId?: string } | null>(null)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      generation.current++
    }
  }, [])
  const adopt = (next: WorkflowState) =>
    setSaved((previous) => (!previous || next.revision >= previous.revision ? next : previous))
  useEffect(() => {
    if (state) return
    let active = true
    const started = generation.current
    const load = async () => {
      const result = await window.volplane.workflow({ accountId })
      if (active && alive.current && started === generation.current) adopt(result.state)
    }
    void load().catch((reason: unknown) => {
      if (active && alive.current && started === generation.current) setError(errorText(reason))
    })
    return () => {
      active = false
    }
  }, [state === null])
  useEffect(() => {
    if (!receipt) return
    const timer = setTimeout(
      () => {
        if (!alive.current) return
        const undo = section.current?.querySelector('[data-noise-undo]')
        if (
          undo === document.activeElement &&
          undo?.getAttribute('data-noise-undo') === receipt.token
        )
          focus.current = { from: undo, index: 0 }
        setReceipt((previous) => (previous?.token === receipt.token ? null : previous))
      },
      Math.max(0, receipt.expiresAt - Date.now())
    )
    return () => clearTimeout(timer)
  }, [receipt])
  useLayoutEffect(() => {
    if (busy) return
    const target = focus.current
    if (!target) return
    focus.current = null
    if (
      document.activeElement !== target.from &&
      !(target.from && !target.from.isConnected && document.activeElement === document.body)
    )
      return
    const buttons = [
      ...(section.current?.querySelectorAll<HTMLButtonElement>('[data-noise-thread]') ?? [])
    ]
    const restored =
      target.threadId && buttons.find((button) => button.dataset.noiseThread === target.threadId)
    const next =
      restored ||
      buttons[Math.min(target.index, buttons.length - 1)] ||
      section.current?.querySelector<HTMLButtonElement>('[data-noise-undo]') ||
      heading.current
    next?.focus()
  }, [view, receipt, busy])

  const run = async (action: (current: () => boolean) => Promise<void>) => {
    if (pending.current) return
    pending.current = true
    const started = ++generation.current
    const current = () => alive.current && started === generation.current
    setBusy(true)
    setError('')
    try {
      await action(current)
    } catch (reason) {
      if (!current()) return
      setError(errorText(reason))
      // A stale revision is shown, then refreshed; it never authorizes a retried deletion.
      try {
        const fresh = await window.volplane.workflow({ accountId })
        if (current()) {
          adopt(fresh.state)
          // An IPC failure may leave main's receipt intact. Only a confirmed newer learning
          // epoch invalidates it; an unrelated workflow revision or a failed read does not.
          if (receipt && fresh.state.topicEpoch > receipt.epoch) {
            const undo = section.current?.querySelector('[data-noise-undo]')
            if (undo === document.activeElement) focus.current = { from: undo, index: 0 }
            setReceipt((previous) =>
              previous && fresh.state.topicEpoch > previous.epoch ? null : previous
            )
          }
        }
      } catch (reloadError) {
        if (current()) setError(`${errorText(reason)} ${errorText(reloadError)}`)
      }
    } finally {
      if (current()) {
        pending.current = false
        setBusy(false)
        try {
          await changed.current()
        } catch (reloadError) {
          if (current())
            setError((previous) => [previous, errorText(reloadError)].filter(Boolean).join(' '))
        }
      }
    }
  }
  const forget = (threadId?: string) => {
    if (!view) return
    const from = document.activeElement
    const index = threadId
      ? view.noiseFeedback.findIndex((item) => item.source.threadId === threadId)
      : 0
    void run(async (current) => {
      const result = await window.volplane.forgetNoiseFeedback({
        accountId,
        revision: view.revision,
        ...(threadId ? { threadId } : {})
      })
      if (!current()) return
      focus.current = { from, index }
      adopt(result.state)
      setReceipt({
        token: result.token,
        epoch: result.state.topicEpoch,
        expiresAt: Date.now() + 10000,
        threadId
      })
    })
  }
  const undo = () => {
    if (!receipt || receipt.expiresAt <= Date.now()) return
    const from = document.activeElement
    const latest = receipt
    void run(async (current) => {
      const result = await window.volplane.restoreNoiseFeedback({ accountId, token: latest.token })
      if (!current()) return
      focus.current = { from, index: 0, threadId: latest.threadId }
      adopt(result)
      setReceipt((previous) => (previous?.token === latest.token ? null : previous))
    })
  }
  const examples = view?.noiseFeedback ?? []
  return (
    <section
      className="settings-section ai-preferences noise-learning"
      aria-label="Learned Noise examples"
      ref={section}
    >
      <div className="setting-row">
        <h4 ref={heading} tabIndex={-1}>
          Learned Noise examples
        </h4>
        <button
          type="button"
          className="text-button"
          disabled={busy || !examples.length}
          onClick={() => forget()}
        >
          Forget all
        </button>
      </div>
      {!view && !error && (
        <p className="setting-note" role="status">
          Loading learned examples…
        </p>
      )}
      {view && !examples.length && <p className="setting-note">No learned examples.</p>}
      {examples.slice(0, limit).map((example) => (
        <div className="setting-row noise-example" key={example.source.threadId}>
          <div>
            <strong>{example.classification === 'noise' ? 'Noise' : 'Not Noise'}</strong>
            <span>{example.source.from}</span>
            <span>{example.source.subject || '(No subject)'}</span>
            {example.source.text && (
              <p className="setting-note">
                {example.source.text.slice(0, 240)}
                {example.source.text.length > 240 ? '…' : ''}
              </p>
            )}
          </div>
          <button
            type="button"
            className="text-button"
            data-noise-thread={example.source.threadId}
            aria-label={`Forget ${example.source.subject || '(No subject)'}`}
            disabled={busy}
            onClick={() => forget(example.source.threadId)}
          >
            Forget
          </button>
        </div>
      ))}
      {examples.length > limit && (
        <button
          type="button"
          className="text-button"
          onClick={() => setLimit((value) => value + PAGE_SIZE)}
        >
          Show more
        </button>
      )}
      {receipt && (
        <div className="setting-row" role="status">
          <span>{receipt.threadId ? 'Example forgotten.' : 'Examples forgotten.'}</span>
          <button
            type="button"
            className="text-button accent"
            data-noise-undo={receipt.token}
            disabled={busy}
            onClick={undo}
          >
            Undo
          </button>
        </div>
      )}
      {error && (
        <p className="setting-note" role="alert">
          {error}
        </p>
      )}
      {!view && error && (
        <button
          type="button"
          className="text-button"
          disabled={busy}
          onClick={() =>
            void run(async (current) => {
              const result = await window.volplane.workflow({ accountId })
              if (current()) adopt(result.state)
            })
          }
        >
          Try again
        </button>
      )}
    </section>
  )
}

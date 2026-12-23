import { useEffect, useId, useState } from 'react'
import type { AiFiles, AutoDraftStatus, PersonMemory } from '../shared/ai'
import type { Ai } from './Ai'
import { accountAiReady, costLabel } from './Ai'
import { errorMessage, Hint } from './ui'
import { thisDevice } from '../shared/platform'

// Senders as the lists take them: addresses or @domains, one per line or separated by commas.
const senders = (text: string) =>
  [...new Set(text.split(/[\s,;]+/).map((value) => value.trim().toLowerCase()).filter(Boolean))]
const SENDER = /^(?:[^\s@]+@[^\s@]+\.[^\s@]+|@[^\s@]+\.[^\s@]+)$/

// Draft replies for this account: the switch (Settings → AI), or, while it is on, the senders
// always considered and never drafted for (Advanced).
export function AutoDraftSettings({ ai, accountId, part = 'all' }: { ai: Ai; accountId: string; part?: 'all' | 'switch' | 'lists' }) {
  // Names the switch: the hint beside its label is a button of its own.
  const id = useId()
  const [status, setStatus] = useState<AutoDraftStatus | null>(null)
  const [allow, setAllow] = useState('')
  const [block, setBlock] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Without a key it shows off, whatever is saved: nothing is drafted until a key is in.
  const ready = accountAiReady(ai.status, accountId)
  // The lists are filled once per account, and again when a key comes or goes (removing the last
  // one turns drafting off); later reads (as drafts come and go) refresh only the counts, so text
  // being typed into the lists stays.
  useEffect(() => {
    let live = true
    void window.volplane
      .aiAutoDraftStatus({ accountId })
      .then((value) => {
        if (!live) return
        setStatus(value)
        setAllow(value.settings.allow.join('\n'))
        setBlock(value.settings.block.join('\n'))
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [accountId, ready])
  const drafts = (ai.status?.autoDrafts ?? []).join(',')
  useEffect(() => {
    let live = true
    void window.volplane
      .aiAutoDraftStatus({ accountId })
      .then((value) => {
        if (live) setStatus((current) => (current ? { ...value, settings: current.settings } : value))
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [accountId, drafts])
  const enabled = ready && !!status?.settings.enabled
  if (!status || (part === 'lists' && !enabled)) return null
  const save = async (enabled: boolean) => {
    const lists = { allow: senders(allow), block: senders(block) }
    const wrong = [...lists.allow, ...lists.block].find((value) => !SENDER.test(value))
    if (wrong) return setError(`${wrong} is not an address or an @domain.`)
    setBusy(true)
    setError(null)
    try {
      setStatus(await window.volplane.aiSaveAutoDraft({ accountId, enabled, ...lists }))
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  const changed =
    senders(allow).join('\n') !== status.settings.allow.join('\n') || senders(block).join('\n') !== status.settings.block.join('\n')
  return (
    <section className="settings-section ai-preferences" aria-label="Draft replies">
      {part !== 'lists' && (
      <label className="setting-row" htmlFor={id}>
        <span>
          Draft replies
          <Hint text="Writes a reply in your style when new mail needs one. You review and send it." />
        </span>
        <input
          id={id}
          className="switch"
          role="switch"
          type="checkbox"
          checked={enabled}
          disabled={busy || !ready}
          onChange={(event) => void save(event.target.checked)}
        />
      </label>
      )}
      {part !== 'switch' && enabled && (
        <>
          {part === 'lists' && <h4>Draft replies</h4>}
          <div className="setting-row setting-lists">
            <label>
              Always consider
              <textarea
                aria-label="Always consider"
                placeholder="name@example.com or @example.com"
                value={allow}
                disabled={busy}
                onChange={(event) => setAllow(event.target.value)}
              />
            </label>
            <label>
              Never draft for
              <textarea
                aria-label="Never draft for"
                placeholder="name@example.com or @example.com"
                value={block}
                disabled={busy}
                onChange={(event) => setBlock(event.target.value)}
              />
            </label>
          </div>
          <div className="setting-row button-row">
            <span className="setting-note" role="status">
              {status.running ? 'Drafting…' : status.cost !== null ? `${costLabel(status.cost)} this session` : ''}
            </span>
            <button type="button" disabled={busy || !changed} onClick={() => void save(true)}>
              Save lists
            </button>
          </div>
        </>
      )}
      {(error ?? status.error) && (
        <p className="ai-error" role="alert">
          {error ?? status.error}
        </p>
      )}
    </section>
  )
}

// Settings → AI → Files: whether Volplane AI may find files to attach, and in which folders.
export function FileAccessSettings() {
  // Names the switch: the hint beside its label is a button of its own.
  const id = useId()
  const [value, setValue] = useState<AiFiles | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    void window.volplane.aiFiles({}).then(setValue).catch(() => {})
  }, [])
  if (!value) return null
  const save = async (next: AiFiles) => {
    setError(null)
    try {
      setValue(await window.volplane.aiSaveFiles(next))
    } catch (e) {
      setError(errorMessage(e))
    }
  }
  return (
    <section className="settings-section" aria-label="Files">
      <label className="setting-row" htmlFor={id}>
        <span>
          Attach files from {thisDevice()}
          <Hint text="When you ask Volplane AI to attach a file, it looks for it by name in these folders." />
        </span>
        <input
          id={id}
          className="switch"
          role="switch"
          type="checkbox"
          checked={value.enabled}
          onChange={(event) => void save({ ...value, enabled: event.target.checked })}
        />
      </label>
      {value.enabled && (
        <>
          {value.folders.map((folder) => (
            <div key={folder} className="preference-row">
              <span>{folder}</span>
              <button
                type="button"
                className="text-button"
                aria-label={`Remove ${folder}`}
                onClick={() => void save({ ...value, folders: value.folders.filter((entry) => entry !== folder) })}
              >
                Remove
              </button>
            </div>
          ))}
          <div className="setting-row button-row">
            <button
              type="button"
              onClick={() =>
                void window.volplane
                  .aiChooseFolder({})
                  .then((next) => {
                    setError(null)
                    setValue(next)
                  })
                  .catch((e) => setError(errorMessage(e)))
              }
            >
              Add folder…
            </button>
          </div>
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

// Settings → AI → People: how you write to each person, as Volplane AI learned it or you wrote it.
export function PeopleMemorySettings({ accountId }: { accountId: string }) {
  const [values, setValues] = useState<PersonMemory[]>([])
  const [editing, setEditing] = useState<{ address: string; note: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    void window.volplane
      .aiPeople({ accountId })
      .then((next) => live && setValues(next))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [accountId])
  const run = (task: () => Promise<PersonMemory[]>) => {
    setError(null)
    return task()
      .then((next) => {
        setValues(next)
        setEditing(null)
      })
      .catch((e) => setError(errorMessage(e)))
  }
  if (!values.length) return null
  return (
    <section className="settings-section ai-preferences" aria-label="How you write to people">
      <h4>How you write to people</h4>
      {values.map((value) =>
        editing?.address === value.address ? (
          <form
            key={value.address}
            className="preference-row"
            onSubmit={(event) => {
              event.preventDefault()
              if (editing.note.trim()) void run(() => window.volplane.aiSavePerson({ accountId, address: value.address, note: editing.note }))
            }}
          >
            <input
              className="dialog-input"
              aria-label={`How you write to ${value.address}`}
              value={editing.note}
              maxLength={400}
              autoFocus
              onChange={(event) => setEditing({ address: value.address, note: event.target.value })}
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
          <div key={value.address} className="preference-row person-row">
            <span>
              {value.name || value.address}
              <span className="setting-note">{value.note}</span>
            </span>
            <button type="button" className="text-button" onClick={() => setEditing({ address: value.address, note: value.note })}>
              Edit
            </button>
            <button
              type="button"
              className="text-button"
              aria-label={`Forget ${value.address}`}
              onClick={() => void run(() => window.volplane.aiForgetPerson({ accountId, address: value.address }))}
            >
              Forget
            </button>
          </div>
        )
      )}
      {error && (
        <p className="ai-error" role="alert">
          {error}
        </p>
      )}
    </section>
  )
}

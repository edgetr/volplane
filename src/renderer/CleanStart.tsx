import { useEffect, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import type { CleanStart } from '../shared/contracts'
import { CloseIcon } from './icons'
import { IconButton, Segmented, errorMessage, tip } from './ui'

// Clean start: archive every Inbox conversation older than a day, with Undo. Main counts what Gmail
// lists and runs it in batches in the background (src/main/mail/clean.ts); the window shows the
// count, the progress, Cancel and Undo, here and in a toast while the dialog is closed.
type Preset = 'week' | 'month' | 'quarter' | 'date'
const PRESETS: readonly (readonly [Preset, string])[] = [
  ['week', '1 week'],
  ['month', '1 month'],
  ['quarter', '3 months'],
  ['date', 'Date']
]
const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
// The start of the chosen day, in this computer's zone.
export function cutoff(preset: Preset, picked: string, now = new Date()) {
  if (preset === 'date') {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(picked)
    return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime() : null
  }
  const day = new Date(now)
  if (preset === 'week') day.setDate(day.getDate() - 7)
  else day.setMonth(day.getMonth() - (preset === 'month' ? 1 : 3))
  return startOfDay(day)
}
const dayLabel = (instant: number) =>
  new Date(instant).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })
const count = (value: number, one = 'conversation', many = 'conversations') =>
  `${value.toLocaleString()} ${value === 1 ? one : many}`
const busy = (state: string) => state === 'running' || state === 'waiting'
export const cleanActive = (run: CleanStart | null | undefined) => !!run && (busy(run.state) || busy(run.undo))
// The runs this window saw running, in the toast or in the dialog (the toast leaves the screen
// while the dialog is open): kept for the window's life, so the end of one is news here. What was
// dismissed is kept the same way, so opening the dialog never brings a dismissed line back.
const watched = new Set<string>()
const dismissed = new Set<string>()
const watch = (run: CleanStart | null) => {
  if (!run || !cleanActive(run)) return
  watched.add(run.id)
  // Running again (Resume, Undo, Undo again): how it ends this time is news again, also where an
  // earlier end with the same outcome was dismissed.
  for (const phase of dismissed) if (phase.startsWith(`${run.id}:`)) dismissed.delete(phase)
}

// What a run has done, in a line.
export function cleanLine(run: CleanStart) {
  const total = run.conversations
  if (busy(run.undo) || run.undo === 'stopped') {
    const done = `${run.undone.toLocaleString()} of ${count(run.archived)} back in the Inbox`
    return run.undo === 'waiting' ? `Undo waits for Gmail. ${done}.` : run.undo === 'stopped' ? `Undo stopped. ${done}.` : `Bringing back ${run.undone.toLocaleString()} of ${count(run.archived)}…`
  }
  if (run.undo === 'done')
    return `Brought back ${count(run.undone)}.${run.left ? ` ${count(run.left)} ${run.left === 1 ? 'is' : 'are'} still archived.` : ''}${run.kept ? ` ${count(run.kept)} changed since and stay as they are.` : ''}`
  if (run.state === 'running') return `Archiving ${run.archived.toLocaleString()} of ${count(total)}…`
  if (run.state === 'waiting') return `Clean start waits for Gmail. ${run.archived.toLocaleString()} of ${count(total)} archived.`
  if (run.state === 'stopped') return `Clean start stopped. ${run.archived.toLocaleString()} of ${count(total)} archived.`
  if (run.state === 'cancelled') return `Cancelled. ${run.archived.toLocaleString()} of ${count(total)} archived.`
  return `Archived ${count(run.archived)} from before ${dayLabel(run.before)}.${run.failed ? ` ${count(run.failed)} could not be archived.` : ''}`
}

function useControl(accountId: string | null) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const control = (id: string, action: 'cancel' | 'resume' | 'undo') => {
    if (!accountId) return
    setPending(true)
    setError(null)
    void window.volplane
      .cleanControl({ accountId, id, action })
      .catch((cause: unknown) => setError(errorMessage(cause)))
      .finally(() => setPending(false))
  }
  return { pending, error, control }
}

// The run's buttons: Cancel while it runs, Resume when it stopped, Undo once it has archived.
function RunActions({ run, pending, control }: { run: CleanStart; pending: boolean; control: (id: string, action: 'cancel' | 'resume' | 'undo') => void }) {
  const archiving = busy(run.state) && run.undo === 'none'
  const undoing = busy(run.undo)
  return (
    <>
      {(archiving || undoing) && (
        <button type="button" className="text-button" disabled={pending} onClick={() => control(run.id, 'cancel')}>
          Cancel
        </button>
      )}
      {!undoing && run.undo === 'none' && ['stopped', 'cancelled'].includes(run.state) && run.archived + run.failed < run.conversations && (
        <button type="button" className="text-button" disabled={pending} onClick={() => control(run.id, 'resume')}>
          Resume
        </button>
      )}
      {run.undo === 'stopped' && (
        <button type="button" className="text-button" disabled={pending} onClick={() => control(run.id, 'resume')}>
          Resume
        </button>
      )}
      {!undoing && run.archived > 0 && run.undo !== 'done' && run.undo !== 'stopped' && (
        <button type="button" className="text-button accent" disabled={pending} onClick={() => control(run.id, 'undo')}>
          Undo
        </button>
      )}
      {run.undo === 'done' && run.left > 0 && (
        <button type="button" className="text-button accent" disabled={pending} onClick={() => control(run.id, 'undo')}>
          Undo again
        </button>
      )}
    </>
  )
}

export function CleanStartDialog({
  open,
  onOpenChange,
  accountId,
  run,
  canModify
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  accountId: string | null
  // The account's latest run (Status.clean).
  run: CleanStart | null
  canModify: boolean
}) {
  watch(run)
  const [preset, setPreset] = useState<Preset>('month')
  const [picked, setPicked] = useState('')
  const [counted, setCounted] = useState<{ before: number; token: string; conversations: number } | null>(null)
  const [counting, setCounting] = useState(false)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Shows the date choice again after a finished run.
  const [fresh, setFresh] = useState(false)
  const runs = useControl(accountId)
  const serial = useRef(0)
  const before = cutoff(preset, picked)
  const showRun = !!run && !fresh && (cleanActive(run) || run.createdAt > Date.now() - 7 * 86400000)
  useEffect(() => {
    if (!open) {
      setFresh(false)
      setError(null)
      return
    }
    if (showRun || !accountId || before === null) {
      setCounted(null)
      return
    }
    const attempt = ++serial.current
    setCounting(true)
    setCounted(null)
    setError(null)
    void window.volplane
      .cleanPreview({ accountId, before })
      .then((value) => {
        if (attempt === serial.current) setCounted({ before: value.before, token: value.token, conversations: value.conversations })
      })
      .catch((cause: unknown) => {
        if (attempt === serial.current) setError(errorMessage(cause))
      })
      .finally(() => {
        if (attempt === serial.current) setCounting(false)
      })
  }, [open, accountId, before, showRun])
  const start = () => {
    if (!accountId || !counted?.conversations) return
    setStarting(true)
    setError(null)
    void window.volplane
      .cleanStart({ accountId, token: counted.token })
      .then(() => setFresh(false))
      .catch((cause: unknown) => setError(errorMessage(cause)))
      .finally(() => setStarting(false))
  }
  const progress = run ? (busy(run.undo) || run.undo === 'stopped' ? run.undone / Math.max(1, run.archived) : (run.archived + run.failed) / Math.max(1, run.conversations)) : 0
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog clean-start" aria-describedby={undefined}>
          <div className="dialog-heading">
            <Dialog.Title>Clean start</Dialog.Title>
            <Dialog.Close className="icon-button" aria-label="Close" {...tip('Close', 'Esc')}>
              <CloseIcon />
            </Dialog.Close>
          </div>
          {showRun && run ? (
            <>
              <p className="clean-line" role="status">
                {cleanLine(run)}
              </p>
              {cleanActive(run) && (
                <div className="clean-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)}>
                  <span style={{ transform: `scaleX(${Math.min(1, progress)})` }} />
                </div>
              )}
              {run.error && <p className="dialog-error">{run.error}</p>}
              {runs.error && <p className="dialog-error" role="alert">{runs.error}</p>}
              <div className="button-row clean-actions">
                <RunActions run={run} pending={runs.pending} control={runs.control} />
                {!cleanActive(run) && (
                  <button type="button" className="text-button" onClick={() => setFresh(true)}>
                    Choose another date
                  </button>
                )}
              </div>
            </>
          ) : (
            <>
              <p className="dialog-note">Archive every Inbox conversation from before a date. Nothing is deleted, and Undo brings it all back.</p>
              <div className="clean-choice">
                <Segmented label="Before" value={preset} options={PRESETS} onChange={setPreset} />
                {preset === 'date' && (
                  <input
                    type="date"
                    className="dialog-input"
                    aria-label="Date"
                    value={picked}
                    max={new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10)}
                    onChange={(event) => setPicked(event.target.value)}
                  />
                )}
              </div>
              <p className="clean-line" role="status">
                {before === null
                  ? 'Choose a date.'
                  : counting
                    ? 'Counting…'
                    : counted
                      ? counted.conversations
                        ? `${count(counted.conversations)} in the Inbox from before ${dayLabel(counted.before)}.`
                        : `Nothing in the Inbox is from before ${dayLabel(counted.before)}.`
                      : ''}
              </p>
              {error && <p className="dialog-error" role="alert">{error}</p>}
              <div className="button-row clean-actions">
                <Dialog.Close asChild>
                  <button type="button">Cancel</button>
                </Dialog.Close>
                <button
                  type="button"
                  className="primary"
                  disabled={!canModify || counting || starting || !counted?.conversations || cleanActive(run)}
                  onClick={start}
                >
                  {counted?.conversations ? `Archive ${count(counted.conversations)}` : 'Archive'}
                </button>
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

// The run's progress while the dialog is closed: while it runs, and once when it ends until
// dismissed.
export function CleanToast({ accountId, run, onOpen }: { accountId: string | null; run: CleanStart | null; onOpen: () => void }) {
  const [, redraw] = useState(0)
  const runs = useControl(accountId)
  watch(run)
  if (!run) return null
  const phase = `${run.id}:${run.state}:${run.undo}`
  // A run is news while it runs, and its end where this window saw it run, however long it took
  // (a large Inbox takes more than an hour); one this window never saw run, for an hour after it
  // started.
  const recent = cleanActive(run) || watched.has(run.id) || Date.now() - run.createdAt < 3600000
  if (!recent || dismissed.has(phase)) return null
  return (
    <div className="toast clean-toast" role="status">
      <button type="button" className="toast-text clean-open" onClick={onOpen}>
        {cleanLine(run)}
      </button>
      <RunActions run={run} pending={runs.pending} control={runs.control} />
      {!cleanActive(run) && (
        <IconButton
          label="Dismiss"
          onClick={() => {
            dismissed.add(phase)
            redraw((count) => count + 1)
          }}
        >
          <CloseIcon size={14} />
        </IconButton>
      )}
    </div>
  )
}

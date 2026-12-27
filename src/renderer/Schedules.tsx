import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { wallTime, type SaveSchedule, type Schedule } from '../shared/schedules'
import { describeTime, parseTime } from './time-parse'
import { scheduleCommands } from '../shared/commands'
import { CloseIcon } from './icons'
import { useItemMenu } from './ItemMenu'
import { useStatusPoll } from './use-status-poll'
import { firstItem } from './list-keys'
import { Hint, tip } from './ui'
import { thisDevice } from '../shared/platform'

const localTimerPolicy = () => `Works only while Volplane is open and ${thisDevice()} is awake.`
const failure = (error: unknown) =>
  error instanceof Error ? error.message : 'The time could not be saved.'
const formatTime = (instant: number, zone: string) =>
  new Intl.DateTimeFormat(undefined, {
    timeZone: zone,
    dateStyle: 'medium',
    timeStyle: 'short'
  }).format(instant)
// A timer's zone is named only when it is not this computer's.
const inZone = (text: string, zone: string) =>
  zone === Intl.DateTimeFormat().resolvedOptions().timeZone ? text : `${text}, ${zone.split('/').pop()!.replaceAll('_', ' ')} time`
const when = (value: Schedule) =>
  `${value.dueAt === null ? 'Someday' : inZone(formatTime(value.dueAt, value.zone), value.zone)}${value.condition === 'no-reply' ? ', if no reply' : ''}`
const stateLabel = (state: Schedule['state']) =>
  state === 'changed'
    ? 'Draft changed'
    : state === 'uncertain'
      ? 'Delivery uncertain'
      : state[0]!.toUpperCase() + state.slice(1)

const PRESETS: [string, string][] = [
  ['Later today', 'later today'],
  ['Tomorrow morning', 'tomorrow'],
  ['Next week', 'next week']
]
const pad = (value: number) => String(value).padStart(2, '0')
function editableTime(instant: number, zone: string, now: number) {
  const wall = wallTime(instant, zone)
  const month = new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' }).format(
    Date.UTC(2000, Number(wall.slice(5, 7)) - 1, 1)
  )
  const year = wall.slice(0, 4) === wallTime(now, zone).slice(0, 4) ? '' : ` ${wall.slice(0, 4)}`
  return `${month.toLowerCase()} ${Number(wall.slice(8, 10))}${year} ${wall.slice(11, 13)}:${pad(Number(wall.slice(14, 16)))}`
}

// A completed action belongs to the picker or list that started it. It must
// never close a new dialog or open a draft after a navigation.
function useMounted() {
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  return mounted
}

// The conversation action edits its existing reminder. Only a successful
// lookup with no active reminder may open a new one.
export function ReminderPicker({
  accountId, threadId, close, saved
}: {
  accountId: string
  threadId: string
  close: () => void
  saved: () => void
}) {
  const [lookup, setLookup] = useState<Schedule | null | 'loading' | 'failed'>('loading')
  useEffect(() => {
    if (lookup !== 'loading') return
    let active = true
    void window.volplane.schedules({ accountId }).then((values) => {
      if (active) setLookup(values.find((value) =>
        value.accountId === accountId && value.kind === 'reminder' && value.threadId === threadId &&
        ['pending', 'someday', 'checking', 'overdue'].includes(value.state)
      ) ?? null)
    }).catch(() => {
      if (active) setLookup('failed')
    })
    return () => { active = false }
  }, [accountId, threadId, lookup])
  if (lookup === 'loading' || lookup === 'failed')
    return (
      <Dialog.Root open onOpenChange={(open) => { if (!open) close() }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog schedule-picker" aria-describedby={undefined}
            onCloseAutoFocus={(event) => event.preventDefault()}>
            <div className="schedule-head">
              <Dialog.Title>Remind me</Dialog.Title>
              <Dialog.Close className="icon-button" aria-label="Close"><CloseIcon /></Dialog.Close>
            </div>
            {lookup === 'loading' ? <p role="status">Checking for a reminder…</p> : (
              <>
                <p role="alert">Couldn’t check for an existing reminder. Nothing changed.</p>
                <button className="text-button" onClick={() => setLookup('loading')}>Check again</button>
              </>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    )
  return (
    <SchedulePicker
      previous={lookup ?? undefined}
      close={close}
      saved={saved}
      source={async () => ({
        accountId, threadId,
        kind: 'reminder',
        dueAt: null,
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        condition: 'always',
        snooze: false,
        draftId: null,
        draftRevision: null,
        draftVersion: null
      })}
    />
  )
}

type ReminderAttempt = { input: SaveSchedule; remove: boolean; message: string }

export function SchedulePicker({
  source,
  previous,
  close,
  saved,
  inline = false
}: {
  source: () => Promise<SaveSchedule>
  previous?: Schedule
  // Shown in the dialog that is already open, in place of its list.
  inline?: boolean
  close: () => void
  saved?: () => void
}) {
  const [returnFocus] = useState(() => {
    const origin = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const fallback = origin?.closest('[role="dialog"]')?.querySelector<HTMLButtonElement>('button')
    return { origin, fallback }
  })
  const zone = previous?.zone || Intl.DateTimeFormat().resolvedOptions().timeZone
  const [text, setText] = useState(() =>
    previous?.dueAt ? editableTime(previous.dueAt, zone, Date.now()) : ''
  )
  const [condition, setCondition] = useState(previous?.condition === 'no-reply')
  const [snooze, setSnooze] = useState(previous?.snooze || false)
  const [base, setBase] = useState<SaveSchedule | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)
  const [unconfirmed, setUnconfirmed] = useState<ReminderAttempt | null>(null)
  const mounted = useMounted()
  const running = useRef(false)
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000)
    let active = true
    void source()
      .then((value) => {
        if (!active) return
        // Keep one identity through rechecks and any deliberate retry.
        setBase(value.kind === 'reminder' && !previous
          ? { ...value, creationId: crypto.randomUUID() }
          : value)
      })
      .catch((error) => {
        if (active) setError(failure(error))
      })
      .finally(() => {
        if (active) setBusy(false)
      })
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [])
  const locked = busy || !!unconfirmed
  const parsed = parseTime(text, now, zone)
  const reminder = base?.kind === 'reminder'
  // One line under the field: the time typed so far, or what went wrong. Nothing while empty.
  const invalid = !!error || (!!parsed && 'error' in parsed)
  const line =
    error ||
    (parsed
      ? 'dueAt' in parsed
        ? inZone(describeTime(parsed.dueAt, now, zone), zone)
        : parsed.error
      : text.trim()
        ? 'Try “tomorrow 9am” or “in 2 hours”'
        : '')
  // Down and Up in the When field choose a preset (-1 is the typed time); Enter takes it.
  const [active, setActive] = useState(-1)
  const presets = [
    ...PRESETS.flatMap(([label, preset]) => {
      const value = parseTime(preset, now, zone)
      return value && 'dueAt' in value
        ? [
            {
              label,
              dueAt: value.dueAt as number | null,
              when: describeTime(value.dueAt, now, zone)
            }
          ]
        : []
    }),
    ...(reminder ? [{ label: 'Someday', dueAt: null, when: '' }] : [])
  ]
  const chosen = active >= 0 ? presets[active] : undefined
  const finish = () => {
    if (!mounted.current) return
    saved?.()
    close()
  }
  // A read can fail independently of the write. Until the original account
  // answers, only a read is safe. Never infer success from another reminder
  // on this thread, even one with the same time.
  const check = async (attempt: ReminderAttempt) => {
    const { input, remove, message } = attempt
    const id = input.id ?? input.creationId
    const rows = await window.volplane.schedules({ accountId: input.accountId }).catch(() => null)
    if (!mounted.current) return
    if (!rows) {
      setUnconfirmed(attempt)
      setError('Couldn’t confirm the change. Check again to see if it was saved.')
      return
    }
    setUnconfirmed(null)
    const row = rows.find((item) => item.id === id && item.accountId === input.accountId &&
      item.kind === 'reminder' && item.threadId === input.threadId)
    if (row && row.generation === (input.generation ?? -1) + 1 &&
      (remove ? row.state === 'cancelled' :
        row.dueAt === input.dueAt && row.zone === input.zone &&
        row.condition === input.condition && row.snooze === input.snooze)) {
      finish()
      return
    }
    if (row ? row.generation !== input.generation : !!input.id)
      setError('This reminder changed. Reopen it in Scheduled to review it.')
    else setError(message)
  }
  const change = async (input: SaveSchedule, remove = false) => {
    if (locked || running.current) return
    running.current = true
    setBusy(true)
    setError('')
    try {
      if (remove && previous)
        await window.volplane.cancelSchedule({ accountId: input.accountId, id: previous.id, generation: previous.generation })
      else await window.volplane.saveSchedule(input)
      finish()
    } catch (error) {
      if (!mounted.current) return
      if (input.kind === 'reminder') await check({ input, remove, message: failure(error) })
      else setError(failure(error))
    } finally {
      running.current = false
      if (mounted.current) setBusy(false)
    }
  }
  const submit = (dueAt: number | null) => {
    if (!base || locked) return
    if (dueAt !== null && dueAt <= Date.now()) {
      setError('That time has passed.')
      return
    }
    void change({
      ...base,
      ...(previous ? { id: previous.id, generation: previous.generation } : {}),
      dueAt,
      zone,
      condition: condition ? 'no-reply' : 'always',
      snooze: reminder && snooze
    })
  }
  const title = (base?.kind ?? previous?.kind) === 'send' ? 'Send later' : 'Remind me'
  // Inline, Escape goes back to the list instead of closing the dialog around it (window capture
  // runs before the dialog's own).
  const leave = useRef(() => {})
  leave.current = () => {
    if (!busy) close()
  }
  useEffect(() => {
    if (!inline) return
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      leave.current()
    }
    window.addEventListener('keydown', escape, true)
    return () => window.removeEventListener('keydown', escape, true)
  }, [inline])
  const head = (
    <div className="schedule-head">
      {inline ? <h3>{title}</h3> : <Dialog.Title>{title}</Dialog.Title>}
      {inline ? (
        <button type="button" className="text-button" disabled={busy} onClick={close}>
          Back
        </button>
      ) : (
        <button
          type="button"
          className="icon-button"
          aria-label="Close"
          {...tip('Close', 'Esc')}
          disabled={busy}
          onClick={close}
        >
          <CloseIcon />
        </button>
      )}
    </div>
  )
  const body = (
    <>
      <form
        className="when-field"
        onSubmit={(event) => {
          event.preventDefault()
          if (locked) return
          if (chosen) submit(chosen.dueAt)
          else if (parsed && 'dueAt' in parsed) submit(parsed.dueAt)
          else setError(parsed?.error ?? 'Try “tomorrow 9am” or “in 2 hours”.')
        }}
      >
        <input
          aria-label="When"
          placeholder="tomorrow 9am, in 2 hours, mon 3pm…"
          value={text}
          readOnly={locked && !!base}
          autoFocus
          aria-activedescendant={chosen ? `when-preset-${active}` : undefined}
          onChange={(event) => {
            setText(event.target.value)
            setActive(-1)
            setError('')
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
            event.preventDefault()
            const step = event.key === 'ArrowDown' ? 1 : -1
            setActive((index) => Math.max(-1, Math.min(presets.length - 1, index + step)))
          }}
        />
        {base?.threadId && (
          <button
            type="button"
            className="condition-toggle"
            disabled={locked}
            aria-pressed={condition}
            onClick={() => setCondition((value) => !value)}
          >
            If no reply
          </button>
        )}
      </form>
      {line &&
        (invalid ? (
          <p className="when-preview invalid" role="alert">
            {line}
          </p>
        ) : (
          <p className="when-preview" role="status">
            {line}
          </p>
        ))}
      {unconfirmed && (
        <button
          type="button"
          className="text-button"
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            await check(unconfirmed)
            if (mounted.current) setBusy(false)
          }}
        >
          Check again
        </button>
      )}
      <div className="dialog-list when-presets">
        {presets.map((preset, index) => (
          <button
            key={preset.label}
            id={`when-preset-${index}`}
            data-active={index === active}
            disabled={locked || !base}
            onMouseMove={() => setActive(index)}
            onClick={() => submit(preset.dueAt)}
          >
            <strong>{preset.label}</strong>
            <span>{preset.when}</span>
          </button>
        ))}
      </div>
      {reminder && (
        <label className="schedule-toggle">
          <input
            type="checkbox"
            role="switch"
            className="switch"
            disabled={locked}
            checked={snooze}
            onChange={(event) => setSnooze(event.target.checked)}
          />
          Hide from inbox until then
        </label>
      )}
      {reminder && previous?.kind === 'reminder' && (
        <div className="button-row">
          <button
            type="button"
            className="text-button danger"
            disabled={locked}
            onClick={() => base && void change({ ...base, id: previous.id, generation: previous.generation }, true)}
          >
            Remove reminder
          </button>
        </div>
      )}
      <p className="schedule-policy" id="local-timer-policy">
        {localTimerPolicy()}
        <Hint
          text={`The mail account must be connected too. A time that passes meanwhile waits under Overdue until you resume it.${condition && base?.kind === 'send' ? '\nA reply that arrives in the last moments may not stop the send.' : ''}`}
        />
      </p>
    </>
  )
  if (inline) return <div className="schedule-picker inline">{head}{body}</div>
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) close()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content
          className="dialog schedule-picker"
          aria-describedby="local-timer-policy"
          onCloseAutoFocus={(event) => {
            const target = returnFocus.origin?.isConnected
              ? returnFocus.origin
              : returnFocus.fallback
            if (target?.isConnected) {
              event.preventDefault()
              target.focus()
            }
          }}
        >
          {head}
          {body}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

function useSchedules(accountId: string) {
  const read = useCallback(() => window.volplane.schedules({ accountId }), [accountId])
  return useStatusPoll(read, 1000)
}

const readError = 'Couldn’t refresh scheduled items. Checking again…'

export function Schedules({
  accountId,
  openThread,
  openDraft
}: {
  accountId: string
  openThread: (id: string) => void
  openDraft: (id: string) => void
}) {
  const mounted = useMounted()
  const { value: values, failed, refresh } = useSchedules(accountId)
  const [tab, setTab] = useState('pending'),
    [editing, setEditing] = useState<Schedule | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<{ message: string; cancel?: Schedule } | null>(null)
  const source = async (value: Schedule): Promise<SaveSchedule> => {
    const draft = value.draftId
      ? await window.volplane.draft({ accountId, id: value.draftId })
      : null
    return {
      accountId,
      kind: value.kind,
      dueAt: value.dueAt,
      zone: value.zone,
      condition: value.condition,
      snooze: value.snooze,
      threadId: value.threadId,
      draftId: value.draftId,
      draftRevision: draft?.revision ?? null,
      draftVersion: draft?.version ?? null
    }
  }
  const run = async (task: () => Promise<unknown>, cancel?: Schedule) => {
    setBusy(true)
    setError(null)
    try {
      await task()
    } catch (error) {
      setError({ message: failure(error), cancel })
    } finally {
      refresh()
      setBusy(false)
    }
  }
  const timerCommands = (value: Schedule) => {
    const key = { accountId, id: value.id, generation: value.generation }
    return scheduleCommands(
      { state: value.state, busy, handoff: !!value.handoffAt, draft: !!value.draftId },
      {
        open: () =>
          value.threadId ? openThread(value.threadId) : value.draftId && openDraft(value.draftId),
        edit: () => setEditing(value),
        cancel: () => void run(() => window.volplane.cancelSchedule(key), value),
        resume: () => void run(() => window.volplane.resumeSchedule(key)),
        editDraft: () =>
          void run(async () => {
            await window.volplane.cancelSchedule(key)
            if (mounted.current) openDraft(value.draftId!)
          }, value)
      }
    )
  }
  // The same commands as the row's buttons, rechecked when the menu is built and when one is chosen.
  const timerMenu = useItemMenu<Schedule>('Timer actions', (opened) => {
    // The list refreshes every second, so the timer is looked up again; one that is gone has no menu.
    const value = values?.find((item) => item.id === opened.id)
    return value
      ? [
          timerCommands(value).map((command) => ({
            id: command.id,
            label: command.label,
            disabled: !command.enabled,
            run: command.execute
          }))
        ]
      : []
  })
  const groups: Record<string, string[]> = {
    pending: ['pending', 'someday', 'checking', 'queued'],
    returned: ['returned'],
    overdue: ['overdue', 'changed', 'failed', 'uncertain'],
    completed: ['cancelled', 'sent']
  }
  const all = values ?? []
  const requested = error?.cancel
  const confirmed = requested && all.some((item) =>
    item.id === requested.id && item.accountId === requested.accountId &&
    item.generation > requested.generation && item.state === 'cancelled'
  )
  // The one count worth a look: what waits for the user.
  const overdue = all.filter((value) => groups.overdue!.includes(value.state)).length
  const shown = all.filter((value) => groups[tab]!.includes(value.state))
  // The dialog opened on Close while the list loaded; its first timer (or, with none in this
  // tab, the tab itself) takes focus once it is there, unless the user has moved on.
  const root = useRef<HTMLDivElement>(null)
  const loaded = values !== null
  // Back from the time picker, focus returns to the row it was opened from, or, once that row has
  // left this tab, to the first one.
  const edited = useRef<string | null>(null)
  useEffect(() => {
    if (editing) {
      edited.current = editing.id
      return
    }
    if (!edited.current) return
    const id = edited.current
    edited.current = null
    ;(
      root.current?.querySelector<HTMLElement>(`[data-schedule="${CSS.escape(id)}"]`) ??
      firstItem(root.current) ??
      root.current?.querySelector<HTMLElement>('.schedule-tabs [aria-pressed="true"]')
    )?.focus()
  }, [editing])
  useEffect(() => {
    if (!loaded) return
    const dialog = root.current?.closest('[role="dialog"]')
    const active = document.activeElement
    if (dialog?.contains(active) && !root.current?.contains(active))
      (
        firstItem(root.current) ??
        root.current?.querySelector<HTMLElement>('.schedule-tabs [aria-pressed="true"]')
      )?.focus()
  }, [loaded])
  if (editing)
    return (
      <SchedulePicker
        inline
        previous={editing}
        source={() => source(editing)}
        close={() => setEditing(null)}
        saved={refresh}
      />
    )
  return (
    <div className="schedules" ref={root}>
      <div className="segmented schedule-tabs">
        {Object.keys(groups).map((name) => (
          <button key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>
            {name[0]!.toUpperCase() + name.slice(1)}
            {name === 'overdue' && overdue > 0 && <span>{overdue}</span>}
          </button>
        ))}
      </div>
      {error && !confirmed && <p role="alert">{error.message}</p>}
      {failed && <p role="alert">{readError}</p>}
      {shown.map((value) => {
        const commands = timerCommands(value)
        return (
          <section
            className="schedule-row"
            key={value.id}
            aria-label={value.subject || '(No subject)'}
            data-list-item
            data-schedule={value.id}
            tabIndex={-1}
            onClick={(event) => {
              if ((event.target as Element).closest('button')) return
              const open = commands.find((command) => command.id === 'open')
              if (open?.enabled) open.execute()
            }}
            {...timerMenu.bind(value)}
          >
            <div>
              <strong>
                {value.subject || '(No subject)'}
                {/* The tab already names the usual state; another one gets a chip. */}
                {value.state !== tab && value.state !== 'someday' && (
                  <span className="chip">{stateLabel(value.state)}</span>
                )}
              </strong>
              <span>
                {value.kind === 'send' ? 'Send later' : 'Remind me'}: {when(value)}
              </span>
            </div>
            {value.error && <p>{value.error}</p>}
            {value.finalCheck && value.handoffAt && (
              <p className="schedule-cutoff">
                Given to Gmail {formatTime(value.handoffAt, value.zone)}. It can’t be recalled.
              </p>
            )}
            <div className="schedule-row-actions">
              {commands
                .filter((command) => command.enabled)
                .map((command) => (
                  <button
                    key={command.id}
                    className="text-button"
                    data-primary={command.id === 'open' || undefined}
                    onClick={command.execute}
                  >
                    {command.label}
                  </button>
                ))}
            </div>
          </section>
        )
      })}
      {!failed && loaded && !shown.length && (
        <p className="dialog-empty">{tab === 'pending' ? 'Nothing scheduled' : `Nothing ${tab}`}</p>
      )}
      {timerMenu.element}
    </div>
  )
}

export function DraftTimer({ accountId, draftId }: { accountId: string; draftId: string }) {
  const { value: schedules, failed, refresh } = useSchedules(accountId)
  const value = schedules?.find(
    (item) => item.draftId === draftId && !['cancelled', 'sent'].includes(item.state)
  )
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [editing, setEditing] = useState(false)
  if (!value) return failed ? <p role="alert">{readError}</p> : null
  const commands = scheduleCommands(
    { state: value.state, busy, handoff: !!value.handoffAt, draft: true },
    {
      open: () => {},
      editDraft: () => {},
      resume: () => {},
      edit: () => setEditing(true),
      cancel: () => {
        setBusy(true)
        setError('')
        void window.volplane
          .cancelSchedule({ accountId, id: value.id, generation: value.generation })
          .catch((error) => setError(failure(error)))
          .finally(() => {
            refresh()
            setBusy(false)
          })
      }
    }
  )
  return (
    <div className="draft-timer">
      <span>
        Send later: {when(value)}
        {value.state !== 'pending' && <span className="chip">{stateLabel(value.state)}</span>}
      </span>
      {commands
        .filter((command) => ['edit', 'cancel'].includes(command.id) && command.enabled)
        .map((command) => (
          <button key={command.id} className="text-button" onClick={command.execute}>
            {command.label}
          </button>
        ))}
      {value.error && <p>{value.error}</p>}
      {failed && <p role="alert">{readError}</p>}
      {error && <p role="alert">{error}</p>}
      {editing && (
        <SchedulePicker
          previous={value}
          close={() => setEditing(false)}
          saved={refresh}
          source={async () => {
            const draft = await window.volplane.draft({ accountId, id: draftId })
            return {
              accountId,
              kind: 'send',
              dueAt: value.dueAt,
              zone: value.zone,
              condition: value.condition,
              snooze: false,
              threadId: value.threadId,
              draftId,
              draftRevision: draft.revision,
              draftVersion: draft.version
            }
          }}
        />
      )}
    </div>
  )
}

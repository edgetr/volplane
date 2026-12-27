import { useCallback, useEffect, useRef, useState } from 'react'
import type { SendView } from '../shared/sends'
import type { Request } from '../shared/contracts'
import { deliveryCommands } from '../shared/commands'
import { useStatusPoll } from './use-status-poll'
import { firstItem } from './list-keys'

// When Send was pressed: the time today, else the date and time.
function sendTime(instant: number) {
  const day = new Date(instant).toDateString() === new Date().toDateString()
  return new Intl.DateTimeFormat(
    undefined,
    day ? { timeStyle: 'short' } : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }
  ).format(instant)
}

type DeliveryAction = 'cancelSend' | 'reconcileSend' | 'retrySend'
export function Delivery({
  value,
  refresh,
  onEdit,
  onOpen,
  onAction
}: {
  value: SendView
  refresh: () => void
  // Opens the draft of a cancelled send that is still a draft.
  onEdit?: () => void
  // Opens the conversation a sent message went into.
  onOpen?: () => void
  // AI cards use a stored proposal capability instead of another account's general mail RPCs.
  onAction?: (method: DeliveryAction) => Promise<unknown>
}) {
  const [now, setNow] = useState(Date.now()),
    [busy, setBusy] = useState(false),
    [failedState, setFailedState] = useState<SendView['state'] | null>(null),
    [retry, setRetry] = useState(false)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 200)
    return () => clearInterval(timer)
  }, [])
  const run = async (method: DeliveryAction) => {
    setRetry(false)
    setBusy(true)
    setFailedState(null)
    try {
      const key = { accountId: value.accountId, id: value.id }
      if (onAction) await onAction(method)
      else if (method === 'retrySend') await window.volplane.retrySend({ ...key, possibleDuplicate: true })
      else await window.volplane[method](key)
    } catch {
      setFailedState(value.state)
    } finally {
      refresh()
      setBusy(false)
    }
  }
  const canRetry = value.state === 'uncertain' && !value.matchingMessageIds.length && !value.identityConflict
  useEffect(() => {
    if (!canRetry) setRetry(false)
    if (failedState && failedState !== value.state) setFailedState(null)
  }, [canRetry, failedState, value.state])
  const commands = deliveryCommands(
    { state: value.state, busy },
    {
      undo: () => void run('cancelSend'),
      check: () => void run('reconcileSend'),
      retry: () => setRetry(true),
      returnDraft: () => void run('cancelSend')
    }
  )
  const button = (id: (typeof commands)[number]['id'], primary = false) => {
    const command = commands.find((entry) => entry.id === id)!
    return (
      <button
        className="text-button"
        data-primary={primary || undefined}
        disabled={!command.enabled}
        onClick={command.execute}
      >
        {command.label}
      </button>
    )
  }
  const label =
    value.state === 'delayed' && value.paused
      ? 'Send paused'
      : value.state === 'delayed'
        ? `Sending in ${Math.max(0, Math.ceil((value.deadline - now) / 1000))}s`
        : value.state === 'submitting'
          ? 'Sending…'
          : value.state === 'accepted'
            ? 'Sent'
            : value.state === 'uncertain'
              ? 'Delivery uncertain'
              : value.state === 'failed'
                ? 'Not sent'
                : 'Send cancelled'
  return (
    <div className={`delivery delivery-${value.state}`} aria-label="Send status">
      <div className="delivery-line">
        <strong role="status" aria-live="polite">
          {label}
        </strong>
        {value.state !== 'delayed' && (
          <time dateTime={new Date(value.createdAt).toISOString()}>{sendTime(value.createdAt)}</time>
        )}
        {value.state === 'delayed' && button('undo', true)}
        {value.state === 'uncertain' && (
          <>
            {button('check', true)}
            {canRetry && button('retry')}
          </>
        )}
        {value.state === 'failed' && button('returnDraft', true)}
        {value.state === 'cancelled' && onEdit && (
          <button className="text-button" data-primary onClick={onEdit}>
            Edit draft
          </button>
        )}
        {value.state === 'accepted' && onOpen && (
          <button className="text-button" data-primary onClick={onOpen}>
            Open
          </button>
        )}
      </div>
      {value.error && (value.state !== 'cancelled' || onEdit) && <p>{value.error}</p>}
      {value.archive !== 'none' && (
        <p>
          {value.archive === 'confirmed'
            ? 'Archived'
            : value.archive === 'pending'
              ? 'Archives once sent'
              : value.archive === 'uncertain'
                ? 'Archive not confirmed'
                : 'Not archived'}
          {value.archiveError ? `. ${value.archiveError}` : ''}
        </p>
      )}
      {value.cleanupError && <p role="alert">{value.cleanupError}</p>}
      {failedState === value.state && (
        <p role="alert">Couldn’t confirm the change. Check the send status before trying again.</p>
      )}
      {canRetry && retry && (
        <div role="alert">
          <p>This may already have been sent. Sending again could deliver it twice.</p>
          <button disabled={busy} onClick={() => void run('retrySend')}>
            Send again
          </button>
          <button onClick={() => setRetry(false)}>Keep checking</button>
        </div>
      )}
    </div>
  )
}
// Sends still under way or waiting on a decision come first, then the most recent finished ones.
const ACTIVE = ['delayed', 'submitting', 'uncertain', 'failed']
const RECENT = 10
export function Outbox({
  accountId,
  draftId,
  onEdit,
  onOpen,
  proposalAuthority
}: {
  accountId: string
  // One draft's latest send, shown in its composer.
  draftId?: string
  onEdit?: (draftId: string) => void
  onOpen?: (threadId: string) => void
  proposalAuthority?: Omit<Request<'aiSend'>, 'action' | 'possibleDuplicate'>
}) {
  const list = useRef<HTMLDivElement>(null)
  const sourceAccountId = proposalAuthority?.accountId,
    chat = proposalAuthority?.chat,
    turn = proposalAuthority?.turn,
    proposal = proposalAuthority?.proposal
  const authority = sourceAccountId && chat && turn && proposal
    ? { accountId: sourceAccountId, chat, turn, proposal }
    : null
  const read = useCallback(async () => {
    if (sourceAccountId && chat && turn && proposal) {
      const value = await window.volplane.aiSend({
        accountId: sourceAccountId, chat, turn, proposal, action: 'status'
      })
      return [value]
    }
    return window.volplane.sends({ accountId })
  }, [accountId, sourceAccountId, chat, turn, proposal])
  const { value: values, failed, refresh: readSends } = useStatusPoll(read, 700)
  // A slow draft list must not hold up Undo or a delivery confirmation.
  const listDrafts = !sourceAccountId && !draftId && !!onEdit
  const readDrafts = useCallback(async () => {
    const drafts = await window.volplane.drafts({ accountId })
    return new Set(drafts.map((draft) => draft.id))
  }, [accountId])
  const { value: drafts, refresh: reloadDrafts } = useStatusPoll(readDrafts, 700, listDrafts)
  const refresh = () => {
    readSends()
    reloadDrafts()
  }
  const all = values ?? []
  const shown = draftId
    ? all.filter((value) => value.draftId === draftId).slice(0, 1)
    : [
        ...all.filter((value) => ACTIVE.includes(value.state)),
        ...all.filter((value) => !ACTIVE.includes(value.state)).slice(0, RECENT)
      ]
  // The dialog opened on Close while the list loaded; its first send takes focus once it is
  // there, unless the user has moved on.
  const loaded = values !== null
  useEffect(() => {
    if (!loaded || draftId) return
    const dialog = list.current?.closest('[role="dialog"]')
    const active = document.activeElement
    if (dialog?.contains(active) && !list.current?.contains(active))
      firstItem(list.current)?.focus()
  }, [loaded])
  return (
    <div className="outbox-list" ref={list}>
      {shown.map((value) => (
        <section
          key={JSON.stringify([value.accountId, value.id])}
          aria-label={value.subject || 'Untitled send'}
          {...(draftId ? {} : { 'data-list-item': true, tabIndex: -1 })}
        >
          {!draftId && (
            <h3>
              {value.subject || '(No subject)'}
              <small>{value.to}</small>
            </h3>
          )}
          <Delivery
            value={value}
            refresh={refresh}
            {...(authority ? { onAction: (method: DeliveryAction) => window.volplane.aiSend({
              ...authority,
              action: method === 'cancelSend' ? 'undo' : method === 'reconcileSend' ? 'check' : 'retry',
              ...(method === 'retrySend' ? { possibleDuplicate: true as const } : {})
            }) } : {})}
            {...(onEdit && value.state === 'cancelled' && drafts?.has(value.draftId)
              ? { onEdit: () => onEdit(value.draftId) }
              : {})}
            {...(onOpen && value.providerThreadId
              ? { onOpen: () => onOpen(value.providerThreadId!) }
              : {})}
          />
        </section>
      ))}
      {failed && <p role="alert">Couldn’t refresh send status. Checking again…</p>}
      {!failed && !draftId && loaded && !shown.length && <p className="dialog-empty">No recent sends</p>}
    </div>
  )
}

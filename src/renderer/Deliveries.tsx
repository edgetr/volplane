import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AiStatus } from '../shared/ai'
import { localDay, type Delivery, type ParcelSource } from '../shared/deliveries'
import { macKeys } from '../shared/keys'
import { errorMessage, tip } from './ui'

export function useDeliveries(
  status: AiStatus | null,
  account: string | undefined,
  all: boolean,
  revision: string
) {
  const state = status?.delivery
  const enabled =
    !!account && !!state && (all ? !!state.accounts.length : state.accounts.includes(account))
  const scope = enabled ? (all ? JSON.stringify(state.accounts) : account) : undefined
  const [result, setResult] = useState<{ scope: string; rows: Delivery[]; error?: string }>()
  const [open, setOpen] = useState(false)
  const [day, setDay] = useState(() => localDay(Date.now()))
  useEffect(() => {
    if (!enabled) {
      setOpen(false)
      setResult(undefined)
      return
    }
    const tick = () => setDay(localDay(Date.now()))
    tick()
    const timer = setInterval(tick, 30000)
    window.addEventListener('focus', tick)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', tick)
    }
  }, [enabled])
  useEffect(() => {
    if (!scope) return
    let live = true
    void window.volplane.aiDeliveries({ all }).then(
      (rows) => {
        if (live)
          setResult({
            scope,
            rows: rows.sort(
              (a, b) =>
                Number(a.verdict === 'arrived') - Number(b.verdict === 'arrived') ||
                (a.due ?? 'z').localeCompare(b.due ?? 'z') ||
                b.sources[0]!.date - a.sources[0]!.date
            )
          })
      },
      (error) => {
        if (live)
          setResult((current) => ({
            scope,
            rows: current?.scope === scope ? current.rows : [],
            error: errorMessage(error)
          }))
      }
    )
    return () => {
      live = false
    }
  }, [scope, all, revision, state?.version, day, open])
  const current = result?.scope === scope ? result : undefined
  const today = localDay(Date.now())
  const due =
    current?.rows.filter(
      (row) => row.due === today && row.verdict !== 'arrived' && !state?.checking.includes(row.id)
    ) ?? []
  return {
    enabled,
    open: open && enabled,
    setOpen,
    rows: current?.rows,
    error: current?.error,
    due
  }
}

export function DeliveryLine({ due, onOpen }: { due: Delivery[]; onOpen: () => void }) {
  const first = due.find((p) => p.verdict === 'unsure') ?? due[0]
  if (!first) return null
  const label =
    first.verdict === 'unsure'
      ? 'Did this arrive?'
      : first.status === 'out_for_delivery'
        ? 'Out for delivery'
        : 'Expected today'
  return (
    <button type="button" className="waiting-line" {...tip('On the way')} onClick={onOpen}>
      <span className="waiting-label">{label}</span>
      <span className="waiting-names">
        <bdi>{first.name}</bdi>
      </span>
      {due.length > 1 && <span className="parcel-more">and {due.length - 1} more</span>}
    </button>
  )
}

const states = {
  ordered: 'Ordered',
  shipped: 'Shipped',
  out_for_delivery: 'Out for delivery',
  delivered: 'Delivered',
  cancelled: 'Cancelled'
}
function estimate(day: string, possibleArrival: boolean) {
  const today = localDay(Date.now())
  if (day === today && !possibleArrival) return 'Expected today'
  if (day === localDay(Date.now(), 1)) return 'Expected tomorrow'
  const date = new Date(day + 'T12:00').toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    ...(today.slice(0, 4) !== day.slice(0, 4) ? { year: 'numeric' } : {})
  })
  if (possibleArrival) return 'Estimate for ' + date
  return day < today ? 'Was due ' + date : 'Expected ' + date
}

type Receipt = { id: string; accountId: string; name: string; undo: string }
type Props = {
  rows: Delivery[] | undefined
  error?: string
  accountName: (id: string) => string | undefined
  onOpen: (accountId: string, source: ParcelSource) => void
}

export function OnTheWay({ rows, error, accountName, onOpen }: Props) {
  const [expanded, setExpanded] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [receipts, setReceipts] = useState<Receipt[]>([])
  const root = useRef<HTMLDivElement>(null)
  const focus = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (!focus.current || busy) return
    const target = root.current?.querySelector<HTMLElement>(`[data-parcel="${focus.current}"]`)
    if (target) {
      target.focus()
      focus.current = null
    }
  }, [rows, receipts, busy])
  const receive = async (value: Delivery | Receipt) => {
    if (busy) return
    const { id, accountId, name } = value
    setBusy(true)
    setFailure('')
    try {
      const undo = await window.volplane.aiReceived({
        id,
        accountId,
        ...('undo' in value ? { undo: value.undo } : {})
      })
      setReceipts((previous) =>
        undo ? [...previous, { id, accountId, name, undo }] : previous.filter((p) => p.id !== id)
      )
      focus.current = id
    } catch (cause) {
      setFailure(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }
  const shown = rows?.filter((row) => !receipts.some((p) => p.id === row.id))
  const last = receipts.at(-1)
  return (
    <div
      ref={root}
      className="parcels"
      onKeyDown={(event) => {
        const keys = macKeys(event)
        if (
          last &&
          keys.key === 'z' &&
          !event.nativeEvent.isComposing &&
          !keys.altKey &&
          !keys.ctrlKey &&
          !keys.metaKey &&
          !keys.shiftKey &&
          !event.repeat
        ) {
          event.preventDefault()
          event.stopPropagation()
          void receive(last)
        }
      }}
    >
      {(failure || error) && (
        <p role="alert" className="dialog-error">
          {failure || error}
        </p>
      )}
      {!shown && (
        <p role="status" className="dialog-empty">
          Loading parcels…
        </p>
      )}
      {shown && !shown.length && !error && <p className="dialog-empty">Nothing on the way</p>}
      {shown?.map((p) => {
        const account = accountName(p.accountId)
        const detail =
          p.verdict === 'arrived'
            ? 'Probably arrived'
            : p.verdict === 'unsure'
              ? 'Did this arrive?'
              : p.status === 'out_for_delivery' && p.due && p.due < localDay(Date.now())
                ? 'Was out for delivery'
                : states[p.status]
        const more = expanded === p.id
        return (
          <div key={p.id}>
            <div className="parcel-row">
              <button
                type="button"
                className="parcel-open"
                data-list-item
                data-parcel={p.id}
                onClick={() => onOpen(p.accountId, p.sources[0]!)}
                {...tip('Open latest message')}
              >
                <strong>
                  <bdi>{p.name}</bdi>
                </strong>
                <span className="parcel-details">
                  <span>{detail}</span>
                  {p.due && <span>{estimate(p.due, p.verdict !== 'show')}</span>}
                  {account && <bdi>{account}</bdi>}
                </span>
              </button>
              {p.sources.length > 1 && (
                <button
                  type="button"
                  className="text-button"
                  aria-expanded={more}
                  aria-label={`${p.sources.length} messages for ${p.name}`}
                  onClick={() => setExpanded(more ? undefined : p.id)}
                >
                  {p.sources.length} messages
                </button>
              )}
              <button
                type="button"
                className="text-button"
                aria-disabled={busy}
                aria-label={`Already got it, ${p.name}`}
                onClick={() => void receive(p)}
              >
                Already got it
              </button>
            </div>
            {more && p.sources.length > 1 && (
              <div className="dialog-list parcel-messages">
                {p.sources.map((source) => (
                  <button
                    type="button"
                    data-list-item
                    key={source.id}
                    onClick={() => onOpen(p.accountId, source)}
                  >
                    <strong>
                      <bdi>{source.subject || '(No subject)'}</bdi>
                    </strong>
                    <small>
                      {new Date(source.date).toLocaleDateString(undefined, {
                        day: 'numeric',
                        month: 'short'
                      })}
                    </small>
                  </button>
                ))}
              </div>
            )}
          </div>
        )
      })}
      {receipts.map((p) => (
        <div key={p.id} className="parcel-row parcel-receipt">
          <span role="status">
            Received <bdi>{p.name}</bdi>
          </span>
          <button
            type="button"
            data-list-item
            data-parcel={p.id}
            className="text-button accent"
            aria-disabled={busy}
            aria-label={`Undo receipt of ${p.name}`}
            {...tip('Undo', last === p ? 'Z' : '')}
            onClick={() => void receive(p)}
          >
            Undo
          </button>
        </div>
      ))}
    </div>
  )
}

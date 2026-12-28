import { useEffect, useState } from 'react'
import { localDay, type Delivery } from '../shared/deliveries'
import { tip } from './ui'

// Keep the current lines during a refresh. A new Inbox waits for its own answer
// before drawing the list, so an account change never shows another account's mail.
export function useDeliveries(
  version: number | undefined,
  inbox: string | null,
  all: boolean,
  revision: string
) {
  const [result, setResult] = useState<{ scope: string; rows: Delivery[] }>()
  const [day, setDay] = useState(() => localDay(Date.now()))
  const scope = inbox && JSON.stringify([inbox, day])
  useEffect(() => {
    if (!scope) return
    const tick = () => setDay(localDay(Date.now()))
    tick()
    const timer = setInterval(tick, 30000)
    window.addEventListener('focus', tick)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', tick)
    }
  }, [scope])
  useEffect(() => {
    if (!scope) return
    let live = true
    void Promise.resolve()
      .then(() => window.volplane.aiDeliveries({ all }))
      .then(
        (rows) => live && setResult({ scope, rows }),
        () => live && setResult({ scope, rows: [] })
      )
    return () => {
      live = false
    }
  }, [scope, all, revision, version])
  return !scope ? [] : result?.scope === scope ? result.rows : undefined
}

export function DeliveryLine({
  parcel,
  onOpen,
  onReceive
}: {
  parcel: Delivery
  onOpen: () => void
  onReceive: (keyboard: boolean) => void
}) {
  const label =
    parcel.verdict === 'unsure'
      ? 'Did this arrive?'
      : parcel.outForDelivery
        ? 'Out for delivery'
        : 'Expected today'
  return (
    <div className="parcel-line">
      <button
        type="button"
        className="waiting-line"
        onClick={onOpen}
        aria-label={`${label} ${parcel.name}. Open latest message`}
        {...tip(parcel.name)}
      >
        <span className="waiting-label">{label}</span>
        <bdi className="waiting-names">{parcel.name}</bdi>
      </button>
      <button
        type="button"
        className="text-button"
        aria-label={`Already got it, ${parcel.name}`}
        onClick={(event) => onReceive(event.detail === 0)}
      >
        Already got it
      </button>
    </div>
  )
}

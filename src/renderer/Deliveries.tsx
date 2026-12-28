import { useEffect, useState } from 'react'
import { localDay, type Delivery } from '../shared/deliveries'
import type { Result } from '../shared/contracts'
import { errorMessage, tip } from './ui'

type InboxDeliveries = Result<'aiDeliveries'>
const empty: InboxDeliveries = { rows: [], offer: null }

// Keep the current lines during a refresh. A new Inbox waits for its own answer
// before drawing the list, so an account change never shows another account's mail.
export function useDeliveries(
  version: number | undefined,
  inbox: string | null,
  all: boolean,
  revision: string
) {
  const [result, setResult] = useState<{ scope: string; value: InboxDeliveries; offered?: string }>()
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
        (value) => {
          if (!live) return
          setResult((last) => {
            // Never put another account's approval under the same click in All inboxes.
            const offered = (last?.scope === scope && last.offered) || value.offer?.accountId
            const offer = value.offer?.accountId === offered ? value.offer : null
            return { scope, offered, value: { ...value, offer } }
          })
        },
        () => live && setResult({ scope, value: empty })
      )
    return () => {
      live = false
    }
  }, [scope, all, revision, version])
  return !scope ? empty : result?.scope === scope ? result.value : undefined
}

export function DeliveryDisclosure({ enablingSort = false }: { enablingSort?: boolean }) {
  const [error, setError] = useState('')
  return (
    <>
      {enablingSort && 'Turning on sorting includes delivery checks. '}
      To check for deliveries, Volplane sends your AI provider excerpts of each new message
      and the last 14 days of mail, including archived mail.{' '}
      <button
        type="button"
        className="delivery-policy"
        onClick={() => {
          setError('')
          void window.volplane.openLink({ url: 'https://volplane.me/privacy' })
            .catch((cause) => setError(errorMessage(cause)))
        }}
      >
        Privacy policy
      </button>
      {error && <span role="alert">{error}</span>}
    </>
  )
}

export function DeliveryOffer({
  offer,
  onReturn
}: {
  offer: NonNullable<InboxDeliveries['offer']>
  onReturn: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const choose = async (allow: boolean, button: HTMLButtonElement) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await window.volplane.aiDeliveryConsent({ accountId: offer.accountId, allow })
      if (document.activeElement === button) onReturn()
    } catch (cause) {
      setError(errorMessage(cause))
      setBusy(false)
    }
  }
  return (
    <section className="ai-setup-card delivery-offer" aria-label="Delivery checks">
      <strong>Show deliveries due today for <bdi>{offer.email}</bdi>?</strong>
      <p><DeliveryDisclosure /></p>
      <div className="button-row">
        <button type="button" className="secondary" aria-disabled={busy}
          onClick={(event) => void choose(true, event.currentTarget)}>
          Include deliveries
        </button>
        <button type="button" className="text-button" aria-disabled={busy}
          onClick={(event) => void choose(false, event.currentTarget)}>
          Keep sorting only
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </section>
  )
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

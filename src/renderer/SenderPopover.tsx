import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { SENDER_LOGO_DAYS, type Message, type Result, type Row, type SenderLogo } from '../shared/contracts'
import type { PersonMemory } from '../shared/ai'
import { unsubscribeMethod } from '../shared/unsubscribe'
import { macKeys } from '../shared/keys'
import { errorMessage, shortDate } from './ui'

// ---- Sender logos ----

// What the window knows of sender logos, shared by the list and the reader: each item's logo domain
// (null: no logo for its mail), and each domain's logo. An item is a conversation's newest message
// or one message, with `version`, what main decides on as the window sees it (a row's newest sender
// and date; a message's sender, DMARC result and list headers): a new version is asked about again,
// and so is an answer older than main keeps its logos. Items main hasn't decided (offline, still
// being looked up) are asked about again, a few times, with growing waits.
type LogoItem = { accountId: string; threadId: string; messageId?: string; version: string }
export const rowLogo = (accountId: string, row: Pick<Row, 'id' | 'date' | 'from'>): LogoItem => ({
  accountId,
  threadId: row.id,
  version: `${row.date}\u0000${row.from}`
})
export const messageLogo = (accountId: string, message: Message): LogoItem => ({
  accountId,
  threadId: message.threadId,
  messageId: message.id,
  version: `${message.from}\u0000${message.dmarc ?? ''}\u0000${!!message.bulk || !!message.unsubscribe}`
})
// The conversation or message an item is about, then (after \u0001, which no ID holds) its version.
const itemKey = (item: LogoItem) => `${item.accountId}\u0000${item.threadId}\u0000${item.messageId ?? ''}\u0001${item.version}`
const DECIDED_FOR = SENDER_LOGO_DAYS * 86400000
// Each item's answer and when it came, and the version answered last for each conversation or
// message, so an earlier version's answer is dropped.
const answers = new Map<string, { domain: string | null; at: number }>()
const latest = new Map<string, string>()
const decided = {
  has: (key: string) => {
    const answer = answers.get(key)
    return !!answer && Date.now() - answer.at < DECIDED_FOR
  },
  get: (key: string) => (decided.has(key) ? answers.get(key)!.domain : undefined),
  set: (key: string, domain: string | null) => {
    const base = key.slice(0, key.indexOf('\u0001'))
    const previous = latest.get(base)
    if (previous && previous !== key) answers.delete(previous)
    latest.set(base, key)
    answers.set(key, { domain, at: Date.now() })
  },
  delete: (key: string) => answers.delete(key)
}
const logos = new Map<string, { logo: SenderLogo; url: string }>()
const asking = new Set<string>()
const attempts = new Map<string, number>()
const listeners = new Set<() => void>()
const RETRIES = 5
const changed = () => {
  for (const listener of listeners) listener()
}
async function ask(items: LogoItem[]) {
  const byAccount = new Map<string, LogoItem[]>()
  for (const item of items) byAccount.set(item.accountId, [...(byAccount.get(item.accountId) ?? []), item])
  for (const [accountId, list] of byAccount)
    for (let at = 0; at < list.length; at += 100) {
      const batch = list.slice(at, at + 100)
      for (const item of batch) asking.add(itemKey(item))
      try {
        const answer = await window.volplane.senderLogos({
          accountId,
          items: batch.map(({ threadId, messageId }) => ({ threadId, ...(messageId ? { messageId } : {}) }))
        })
        for (const logo of answer.logos)
          logos.set(logo.domain, { logo, url: `data:${logo.mimeType};base64,${logo.content}` })
        const again: LogoItem[] = []
        answer.items.forEach((value, index) => {
          const item = batch[index]!
          const key = itemKey(item)
          refused.delete(key)
          decided.set(key, value.domain)
          // An undecided domain is asked about again later; a stale logo shows meanwhile. A
          // final answer ends the count of tries, so the row knows the lookup has settled.
          if (!value.pending) {
            attempts.delete(key)
            return
          }
          const tries = (attempts.get(key) ?? 0) + 1
          attempts.set(key, tries)
          if (tries < RETRIES) again.push(item)
        })
        if (again.length) {
          const tries = Math.max(...again.map((item) => attempts.get(itemKey(item)) ?? 1))
          setTimeout(() => void ask(again), 3000 * 2 ** Math.min(4, tries - 1))
        }
      } catch {
        // The bridge refused (another account came on screen): asked again when shown again.
        for (const item of batch) refused.add(itemKey(item))
      } finally {
        for (const item of batch) asking.delete(itemKey(item))
        changed()
      }
    }
}
// The logo of each item the window shows, asked for once. Answers re-render the caller.
export function useSenderLogos(items: LogoItem[]) {
  const [, setVersion] = useState(0)
  useEffect(() => {
    const listener = () => setVersion((value) => value + 1)
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }, [])
  const wanted = items.filter((item) => !decided.has(itemKey(item)) && !asking.has(itemKey(item)))
  const key = wanted.map(itemKey).join('|')
  // What the caller wants as of its latest render: a scroll that passes rows by asks only for
  // those still wanted when its ask goes.
  const latest = useRef(wanted)
  latest.current = wanted
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pending = useRef(false)
  const asked = useRef(false)
  const latestKey = useRef(key)
  latestKey.current = key
  useEffect(() => {
    if (!wanted.length || pending.current) return
    pending.current = true
    const go = () => {
      pending.current = false
      timer.current = null
      asked.current = true
      const items = latest.current.filter((item) => !decided.has(itemKey(item)) && !asking.has(itemKey(item)))
      if (items.length) void ask(items)
    }
    // The first ask goes at once, so the first rows have their logos as they are drawn. Later ones
    // wait while what is wanted keeps changing (a scroll passing rows by asks for none of them),
    // but at most LOGO_WAIT_MS, so a window that keeps rendering (a launch, a sync) never starves.
    if (!asked.current) {
      queueMicrotask(go)
      return
    }
    const started = Date.now()
    let seen = key
    const tick = () => {
      if (latestKey.current !== seen && Date.now() - started < LOGO_WAIT_MS) {
        seen = latestKey.current
        timer.current = setTimeout(tick, LOGO_SETTLE_MS)
      } else go()
    }
    timer.current = setTimeout(tick, LOGO_SETTLE_MS)
  }, [key])
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current)
  }, [])
  const logo = (item: LogoItem) => {
    const domain = decided.get(itemKey(item))
    return domain ? (logos.get(domain)?.url ?? null) : null
  }
  // Whether the item's ask has come back at all (a logo, none, still looking, or refused).
  const answered = (item: LogoItem) => decided.has(itemKey(item)) || refused.has(itemKey(item))
  // Whether the answer is in: a sender still being looked up shows neither a logo nor an initial
  // yet, so a row never draws an initial that a logo then replaces.
  const settled = (item: LogoItem) => {
    const key = itemKey(item)
    return decided.has(key) && !asking.has(key) && (attempts.get(key) ?? RETRIES) >= RETRIES
  }
  return Object.assign(logo, { settled, answered })
}
// A later ask waits for what is wanted to hold still this long, and at most LOGO_WAIT_MS.
const LOGO_SETTLE_MS = 120
const LOGO_WAIT_MS = 600
// Asks the bridge refused, which won't be answered until asked again.
const refused = new Set<string>()
// Forgets answers that weren't decided, so they are asked again (the computer came back online).
export function retrySenderLogos() {
  for (const key of attempts.keys()) decided.delete(key)
  attempts.clear()
  changed()
}

// The mark before a sender: its logo, or (`initial`) the first letter of its name, or an empty slot
// of the same size so rows stay aligned. A BIMI logo (always SVG) is drawn for a circle, as BIMI
// asks; a site's own icon keeps its square.
export function SenderMark({
  logo,
  name,
  size = 'small',
  initial = false,
  slot = false
}: {
  logo: string | null
  name: string
  size?: 'small' | 'medium' | 'large'
  initial?: boolean
  // With no logo and no initial: keep an empty slot (true) or take no room at all.
  slot?: boolean
}) {
  if (!logo && !initial && !slot) return null
  return (
    <span
      className={`sender-mark ${size}${logo ? (logo.startsWith('data:image/svg+xml') ? ' logo bimi' : ' logo icon') : initial ? ' initial' : ''}`}
      aria-hidden="true"
    >
      {logo ? (
        <img src={logo} alt="" draggable={false} />
      ) : initial ? (
        name.trim().charAt(0).toUpperCase() || '?'
      ) : null}
    </span>
  )
}

// ---- The sender popover ----

export type SenderActions = {
  // A new message to the sender, from the conversation's account.
  compose: (address: string) => void
  search: (address: string) => void
  open: (threadId: string) => void
  // Settings → AI, where the note on how the user writes to them is edited.
  editStyle: () => void
  error: (message: string) => void
}
const sameContact = (a: Result<'contactContext'> | null, b: Result<'contactContext'> | null) =>
  JSON.stringify(a) === JSON.stringify(b)

// Clicking the sender's name opens it (never hover); so does I for the focused message. Its buttons
// are one list for Up and Down; Escape and a click outside close it, and focus goes back to where it
// was when it opened.
export function SenderPopover({
  accountId,
  threadId,
  name,
  address,
  logo,
  open,
  onOpenChange,
  actions,
  children
}: {
  accountId: string
  // The open conversation, which the recent conversations leave out.
  threadId: string
  name: string
  address: string
  logo: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
  actions: SenderActions
  children: ReactNode
}) {
  const [contact, setContact] = useState<Result<'contactContext'> | null>(null)
  const [person, setPerson] = useState<PersonMemory | null>(null)
  const [copied, setCopied] = useState(false)
  const origin = useRef<Element | null>(null)
  // Where focus was as it opens, before the popover moves it inside.
  useLayoutEffect(() => {
    if (open) origin.current = document.activeElement
  }, [open])
  useEffect(() => {
    if (!open || !address) return
    setCopied(false)
    let active = true
    void Promise.resolve()
      .then(() => window.volplane.contactContext({ accountId, address }))
      .then(
        (value) => active && setContact((previous) => (sameContact(previous, value) ? previous : value)),
        () => active && setContact(null)
      )
    void Promise.resolve()
      .then(() => window.volplane.aiPeople({ accountId }))
      .then(
        (values) => active && setPerson(values.find((value) => value.address === address.toLowerCase()) ?? null),
        () => active && setPerson(null)
      )
    return () => {
      active = false
    }
  }, [open, accountId, address])
  const recent = (contact?.threads ?? []).filter((row) => row.id !== threadId).slice(0, 6)
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const key = macKeys(event)
    if (event.nativeEvent.isComposing || key.metaKey || key.ctrlKey || event.altKey || event.shiftKey) return
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not([disabled])')]
    const index = items.indexOf(document.activeElement as HTMLButtonElement)
    const target =
      event.key === 'ArrowDown' || event.key === 'ArrowRight'
        ? index + 1
        : event.key === 'ArrowUp' || event.key === 'ArrowLeft'
          ? index - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? items.length - 1
              : null
    if (target === null) return
    event.preventDefault()
    event.stopPropagation()
    items[Math.max(0, Math.min(items.length - 1, target))]?.focus()
  }
  const act = (run: () => void) => () => {
    onOpenChange(false)
    run()
  }
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>{children}</Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="sender-popover"
          side="bottom"
          align="start"
          sideOffset={6}
          collisionPadding={12}
          aria-label={name || address}
          onKeyDown={keys}
          onCloseAutoFocus={(event) => {
            // Back to where focus was when it opened (the list beside the reader, for I).
            const back = origin.current
            if (back instanceof HTMLElement && back.isConnected && back !== document.body) {
              event.preventDefault()
              back.focus({ preventScroll: true })
            }
          }}
        >
          <div className="sender-identity">
            <SenderMark logo={logo} name={name || address} size="large" initial />
            <div>
              <h3>{name || address}</h3>
              {name && name !== address && <p title={address}>{address}</p>}
            </div>
          </div>
          <div className="sender-actions">
            <button
              type="button"
              className="text-button"
              onClick={() =>
                void window.volplane
                  .copyContact({ accountId, address })
                  .then(() => setCopied(true))
                  .catch((error) => actions.error(errorMessage(error)))
              }
            >
              {copied ? 'Copied' : 'Copy address'}
            </button>
            <button type="button" className="text-button" onClick={act(() => actions.compose(address))}>
              New message
            </button>
            <button type="button" className="text-button" onClick={act(() => actions.search(address))}>
              Search mail
            </button>
          </div>
          {person && (
            <section className="sender-style" aria-label="How you write to them">
              <h4>How you write to them</h4>
              <p>{person.note}</p>
              <button type="button" className="text-button" onClick={act(actions.editStyle)}>
                Edit in Settings
              </button>
            </section>
          )}
          {recent.length > 0 && (
            <section aria-label="Recent conversations">
              <h4>Recent conversations</h4>
              <div className="sender-threads">
                {recent.map((row) => (
                  <button key={row.id} type="button" title={row.subject} onClick={act(() => actions.open(row.id))}>
                    <span>{row.subject || '(No subject)'}</span>
                    <time>{shortDate(row.date)}</time>
                  </button>
                ))}
              </div>
            </section>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}

// ---- Unsubscribe ----

// "Unsubscribe" in a message's header, when its headers say how: one-click from main, a new message
// from the mailto: link for the user to send, or the link in the browser. "Unsubscribed" once the
// sender confirmed a one-click, on that sender's later messages too.
export function UnsubscribeButton({
  accountId,
  message,
  done,
  onDone,
  onError
}: {
  accountId: string
  message: Message
  done: boolean
  onDone: () => void
  onError: (message: string) => void
}) {
  const method = useMemo(() => unsubscribeMethod(message), [message.unsubscribe?.list, message.unsubscribe?.post])
  const [busy, setBusy] = useState(false)
  if (!method && !done) return null
  return (
    <button
      type="button"
      className="text-button unsubscribe-button"
      disabled={done || busy}
      onClick={() => {
        setBusy(true)
        void window.volplane
          .unsubscribe({ accountId, threadId: message.threadId, messageId: message.id })
          .then((value) => {
            if (value.result === 'unsubscribed') onDone()
            else if (value.result === 'failed') onError(value.message)
          })
          .catch((error) => onError(errorMessage(error)))
          .finally(() => setBusy(false))
      }}
    >
      {done ? 'Unsubscribed' : busy ? 'Unsubscribing…' : 'Unsubscribe'}
    </button>
  )
}

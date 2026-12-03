import {
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type Ref
} from 'react'
import type { Message } from '../shared/contracts'
import { parseDraftAddresses, type DraftView } from '../shared/drafts'
import { Kbd } from './ui'
import { escapeFor } from './layers'

// A reply draft that is still the user's to edit: not discarded, sent or waiting in Outbox.
const keptReply = (draft: DraftView, threadId: string) =>
  draft.threadId === threadId &&
  (draft.mode === 'reply' || draft.mode === 'replyAll') &&
  !draft.sendId &&
  draft.state !== 'discarded' &&
  draft.state !== 'sent'

// The newest reply draft kept for a conversation, which its reply bar shows and Reply opens
// again. It is read when the conversation opens and again when `reload` changes (a composer
// opened or closed); a draft that goes meanwhile leaves the bar at once. `hidden` drafts (one
// discarded a moment ago, while its Undo lasts) are not shown. `lookup` gives the kept draft for
// a conversation, or while a read of it is under way a promise of it once read, so a reply never
// decides on a read that has not come back.
export function useReplyDraft(
  accountId: string | null,
  threadId: string | null,
  reload: unknown,
  hidden: readonly string[]
) {
  const [draft, setDraft] = useState<DraftView | null>(null)
  const shown = useRef<DraftView | null>(null)
  const hiding = useRef(hidden)
  hiding.current = hidden
  // The read under way, and the conversation it is for.
  const reading = useRef<{ threadId: string; done: Promise<void> } | null>(null)
  const show = (value: DraftView | null) => {
    shown.current = value
    setDraft(value)
  }
  const visible = (value: DraftView | null, thread: string | null, ids: readonly string[]) =>
    value && value.threadId === thread && !ids.includes(value.id) ? value : null
  // In the commit that opens the conversation, so a Reply pressed right after it finds the read.
  useLayoutEffect(() => {
    if (!accountId || !threadId) {
      reading.current = null
      return show(null)
    }
    let active = true
    const read = () => {
      const entry = {
        threadId,
        done: Promise.resolve()
          .then(() => window.volplane.drafts({ accountId }))
          .then((list) => {
            if (!active) return
            const kept = list
              .filter((value) => keptReply(value, threadId))
              .sort((a, b) => b.updatedAt - a.updatedAt)
            show(kept[0] ?? null)
          })
          .catch(() => {})
      }
      reading.current = entry
      void entry.done.then(() => {
        if (reading.current === entry) reading.current = null
      })
    }
    read()
    const stop = window.volplane.onDraft?.((value) => {
      if (!active || shown.current?.id !== value.id || keptReply(value, threadId)) return
      show(null)
      read()
    })
    return () => {
      active = false
      stop?.()
    }
  }, [accountId, threadId, reload])
  return {
    draft: visible(draft, threadId, hidden),
    lookup: (thread: string): DraftView | null | Promise<DraftView | null> => {
      const now = () => visible(shown.current, thread, hiding.current)
      if (reading.current?.threadId !== thread) return now()
      return (async () => {
        for (let entry = reading.current; entry?.threadId === thread; ) {
          await entry.done
          entry = reading.current === entry ? null : reading.current
        }
        return now()
      })()
    }
  }
}

// The user's own writing in a draft, without the quote below it, on one line.
export function draftPreview(draft: DraftView) {
  const lines = draft.fields.text.split('\n')
  let end = lines.findIndex((line) => line.startsWith('>'))
  if (end > 0 && lines[end - 1]!.trimEnd().endsWith(':')) end--
  return (end < 0 ? lines : lines.slice(0, end)).join(' ').replace(/\s+/g, ' ').trim().slice(0, 200)
}

// Who a reply goes to, by first name: the Reply-To (or sender) unless that is the account itself,
// in which case the first other recipient. Without a name there, the sender's display name; else
// the full address, never a bare local part.
export function replyName(message: Message, accountEmail: string) {
  const own = accountEmail.toLowerCase()
  const others = (value: string) => {
    try {
      return parseDraftAddresses(value).filter((person) => person.address.toLowerCase() !== own)
    } catch {
      return []
    }
  }
  const first = (name: string) => name.trim().split(/\s+/)[0]!.replace(/[,;:]+$/, '')
  const target = others(message.replyTo || message.from)[0]
  if (target) {
    const sender = others(message.from)[0]
    return first(target.name) || (sender ? first(sender.name) : '') || target.address
  }
  const recipient = others(message.to)[0]
  return recipient ? first(recipient.name) || recipient.address : ''
}

// What the reader needs from its reply field: the field, so a reply command can move typing
// into it at once, and a wait for any IME composition in it to finish.
export type ReplyField = {
  readonly field: HTMLTextAreaElement | null
  composed: () => Promise<void>
}

// The reply field docked under a conversation. Its text is the conversation's reply buffer, owned
// by the reader; focusing the field starts the reply, whose composer takes that text when it opens.
export function QuickReply({
  ref,
  name,
  binding,
  disabled,
  frozen,
  value,
  onChange,
  onOpen,
  onEscape,
  kept = null,
  children
}: {
  ref?: Ref<ReplyField>
  name: string
  // The reply draft kept for this conversation, which the field opens again: its own writing.
  kept?: { preview: string } | null
  binding: string
  disabled: boolean
  // A native close is saving the text: it stays in place and takes no more typing.
  frozen: boolean
  value: string
  onChange: (text: string) => void
  onOpen: () => void
  // `empty` says the field held no text, so the reply it started can be given up.
  onEscape: (empty: boolean) => void
  children: ReactNode
}) {
  const input = useRef<HTMLTextAreaElement>(null)
  const composing = useRef(false)
  const waiting = useRef<(() => void)[]>([])
  const settle = () => {
    composing.current = false
    for (const resolve of waiting.current.splice(0)) resolve()
  }
  useImperativeHandle(
    ref,
    () => ({
      get field() {
        return input.current
      },
      composed: () =>
        composing.current
          ? new Promise<void>((resolve) => waiting.current.push(resolve))
          : Promise.resolve()
    }),
    []
  )
  // A field that goes away mid-composition holds nothing back.
  useLayoutEffect(() => settle, [])
  // A press anywhere on the bar outside its buttons lands in the field.
  const press = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && event.target.closest('button, textarea')) return
    event.preventDefault()
    input.current?.focus()
  }
  return (
    <div className={`quick-reply ${kept ? 'has-draft' : ''}`} onMouseDown={press}>
      {kept && <span className="quick-reply-draft">Draft</span>}
      <textarea
        ref={input}
        className="quick-reply-input"
        aria-label="Reply"
        rows={1}
        placeholder={kept?.preview || (name ? `Reply to ${name}…` : 'Reply…')}
        value={value}
        disabled={disabled}
        readOnly={frozen}
        spellCheck
        onChange={(event) => onChange(event.target.value)}
        onFocus={onOpen}
        onClick={onOpen}
        onCompositionStart={() => (composing.current = true)}
        onCompositionEnd={settle}
        onKeyDown={(event) => {
          if (!escapeFor(event.nativeEvent, 'composer')) return
          event.preventDefault()
          event.stopPropagation()
          onEscape(!event.currentTarget.value)
        }}
      />
      <Kbd binding={binding} />
      <div className="quick-reply-actions">{children}</div>
    </div>
  )
}

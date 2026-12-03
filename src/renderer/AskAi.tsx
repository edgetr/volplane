import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { AiChatItem, AiChatView, AskView } from '../shared/ai'
import {
  ArrowLeftIcon,
  ChevronDownIcon,
  ClockIcon,
  CloseIcon,
  ComposeIcon,
  EnvelopeOpenIcon,
  EyeIcon,
  HistoryIcon,
  PaperclipIcon,
  QuestionIcon,
  SparkleIcon,
  TrashIcon
} from './icons'
import { errorMessage, IconButton, Kbd, shortDate } from './ui'
import { useItemMenu } from './ItemMenu'
import { escapeFor } from './layers'
import { approveKey } from './AiCards'
import { AiSetupCard } from './AiSetupCard'
import {
  aiReady,
  asTurns,
  AskForm,
  AskTurns,
  AskUnavailable,
  chatsChanged,
  quietly,
  useAskChat,
  type Ai,
  type SourceInfo
} from './Ai'

// Ask AI: a full-height column docked beside the reader (a sheet over it in a narrow window) with
// a chat over the mailbox. Main picks the mail for every question and stores the chat; the panel
// sends what the user is looking at and which earlier answers the question follows. ⌘J opens the
// chat it showed last, also after a restart; the history lists the account's stored chats, newest
// first, to open, continue or delete (with Undo).
// What an empty chat offers, as quiet chips: questions about the open conversation, then about
// the mail. A click asks one like a typed question.
const CONVERSATION_PROMPTS = [
  [SparkleIcon, 'Summarize this', 'Summarize this conversation'],
  [ComposeIcon, 'Draft a reply', 'Draft a reply to this'],
  [QuestionIcon, 'What do they need from me?', 'What do they need from me here?'],
  [ClockIcon, 'Remind me if no reply', "Remind me in 3 days if there's no reply"]
] as const
const MAIL_PROMPTS = [
  [EnvelopeOpenIcon, 'Catch me up', 'Catch me up on my unread mail'],
  [EyeIcon, 'What needs my attention', 'What needs my attention today?'],
  [HistoryIcon, "Reply to what's waiting", 'Which conversations are waiting on my reply?'],
  [PaperclipIcon, 'Find attachments', 'Find files people sent me this week']
] as const
type Prompt = (typeof CONVERSATION_PROMPTS)[number] | (typeof MAIL_PROMPTS)[number]

// How long after closing the panel unmounts at the latest, should its closing transition (160ms in
// styles.css) never end.
const ASK_EXIT = 400
// Finishes the entrances (CSS animations: turns rising, prompts staggering, a body fading in) of
// what is in the panel now. Endless ones (a caret, the working pulse) carry on.
function settleEntrances(panel: HTMLElement | null) {
  for (const animation of panel?.getAnimations?.({ subtree: true }) ?? [])
    if ('animationName' in animation && Number.isFinite(animation.effect?.getComputedTiming().endTime))
      animation.finish()
}

function AskStart({
  name,
  conversation,
  disabled,
  onAsk
}: {
  name: string
  conversation: boolean
  disabled: boolean
  onAsk: (question: string) => void
}) {
  const groups: [string, readonly Prompt[]][] = [
    ...(conversation ? [['This conversation', CONVERSATION_PROMPTS] as [string, readonly Prompt[]]] : []),
    ['Your mail', conversation ? MAIL_PROMPTS.slice(0, 2) : MAIL_PROMPTS]
  ]
  // One stagger across both groups.
  let order = 0
  return (
    <div className="ask-start">
      <h3>{name ? `Hi ${name}` : 'Hi'}</h3>
      {groups.map(([label, prompts]) => (
        <div key={label} className="ask-prompts" role="group" aria-label={label}>
          {prompts.map(([Icon, title, question]) => (
            <button
              key={title}
              type="button"
              className="ask-prompt"
              style={{ animationDelay: `${order++ * 24}ms` }}
              disabled={disabled}
              onClick={() => onAsk(question)}
            >
              <Icon size={14} />
              {title}
            </button>
          ))}
        </div>
      ))}
    </div>
  )
}

export function AskAi({
  open,
  onClose,
  ai,
  accountId,
  threadId,
  search,
  view,
  onOpenSource,
  focusKey = 0,
  onRestoreFocus,
  onActed,
  request = null,
  sheet = false,
  name = ''
}: {
  open: boolean
  onClose: () => void
  ai: Ai
  accountId: string | null
  threadId: string | null
  // The request ID of the search on screen, if any; main reads its matches.
  search: string | null
  // The mail list on screen.
  view?: AskView
  onOpenSource: (info: SourceInfo, messageId: string) => void
  // Changes when Ask AI is invoked again while open, to bring focus back to the question.
  focusKey?: number
  // Where focus goes on close when the control the panel was opened from is gone.
  onRestoreFocus?: () => void
  // A card changed mail through these operations.
  onActed?: (operations: string[]) => void
  // A chat to show (a drafted reply's, a finished coding task's), and a question to ask in it.
  request?: { key: number; accountId: string; chat: string; question?: string } | null
  // Too little room to dock beside the mail: a sheet over the reader from the right instead.
  sheet?: boolean
  // The user's first name, for the empty chat's greeting.
  name?: string
}) {
  // Opening and closing are one state machine. `open` is where the panel is heading; it is
  // mounted (`present`) from the moment it opens until its closing transition ends. Opening
  // eases the column's width in from nothing (a sheet slides in; styles.css, Ask AI), closing
  // eases it back to nothing, and opening again on the way out turns the same transition around
  // from where it is, on the same element. Should no transition end (reduced motion, a window
  // that isn't drawn), it unmounts ASK_EXIT after closing.
  const [present, setPresent] = useState(open)
  if (open && !present) setPresent(true)
  const heading = useRef({ open, sheet })
  heading.current = { open, sheet }
  useEffect(() => {
    if (open || !present) return
    const timer = setTimeout(() => setPresent(false), ASK_EXIT)
    return () => clearTimeout(timer)
  }, [open, present])
  // The log or the history scrolled under the header, which then draws its edge.
  const [scrolled, setScrolled] = useState(false)
  // AI set up in the panel (no key yet), until it is ready.
  const [setup, setSetup] = useState(false)
  // Follows the newest text unless the user scrolled up.
  const [pinned, setPinned] = useState(true)
  const [mode, setMode] = useState<'chat' | 'history'>('chat')
  const [chats, setChats] = useState<AiChatItem[] | null>(null)
  // Whether older chats follow the ones loaded; the next page loads as the list's end comes near.
  const [more, setMore] = useState(false)
  const loadingMore = useRef(false)
  // The newest deletion and where its chat stood in the list, which Undo restores.
  const [removed, setRemoved] = useState<{ item: AiChatItem; index: number } | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const panel = useRef<HTMLElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const log = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const historyBox = useRef<HTMLDivElement>(null)
  const origin = useRef<HTMLElement | null>(null)
  // The row (by chat ID or index) that takes focus once the history renders, and whether the
  // question field does once the chat is back.
  const focusRow = useRef<string | number | null>(null)
  const focusInput = useRef(false)
  const account = useRef(accountId)
  const accountQuestions = useRef(new Map<string, string>())
  const chat = useAskChat({
    ai,
    accountId,
    threadId,
    search,
    view,
    // A summary chat open here may have gained an answer under its summary.
    onChanged: () => {
      const { idle, turns } = latest.current
      const id = chat.chat.current.id
      if (!accountId || !idle || !turns.length) return
      void quietly(() => window.volplane.aiChat({ accountId, id })).then((next) => {
        if (next && next.id === chat.chat.current.id && latest.current.idle && next.turns.length > latest.current.turns.length)
          adopt(next)
      })
    }
  })
  const latest = useRef({ idle: chat.idle, turns: chat.turns })
  latest.current = { idle: chat.idle, turns: chat.turns }
  // The closing transition ending unmounts the panel. One that ends while it is open again (or a
  // transition of its content) changes nothing.
  useEffect(() => {
    const element = panel.current
    if (!present || !element) return
    const ended = (event: Event) => {
      const { open, sheet } = heading.current
      const property = (event as TransitionEvent).propertyName
      if (event.target === element && !open && property === (sheet ? 'transform' : 'width')) setPresent(false)
    }
    element.addEventListener('transitionend', ended)
    return () => element.removeEventListener('transitionend', ended)
  }, [present])
  // What the panel already holds as it opens, or a whole chat shown in it, appears at once: only
  // the panel moves, so its content never shows mid-fade. Entrances are for turns that arrive while
  // it is open.
  const settle = useRef(false)
  useLayoutEffect(() => {
    if (present) settleEntrances(panel.current)
  }, [present])
  useLayoutEffect(() => {
    if (!settle.current) return
    settle.current = false
    settleEntrances(panel.current)
  }, [chat.turns])
  const adopt = (next: AiChatView) => {
    settle.current = true
    chat.reset({ chat: { id: next.id, kind: next.kind }, turns: asTurns(next) })
    setPinned(true)
  }
  // Remembers the chat on screen as the one ⌘J opens; a new chat is remembered empty.
  const remember = (id: string) => {
    if (accountId) void quietly(() => window.volplane.aiChat({ accountId, id }))
  }
  // A closed panel has no use for an answer still being written, so whichever way it closes
  // (Escape, the close control, the command, a parent closing it, unmount) the request is
  // cancelled once, and the session a question was asked in ends.
  useLayoutEffect(() => {
    if (open) {
      const active = document.activeElement
      if (!panel.current?.contains(active))
        origin.current = active instanceof HTMLElement && active !== document.body ? active : null
      if (mode === 'history')
        (list.current?.querySelector<HTMLElement>('button[aria-current]') ??
          list.current?.querySelector<HTMLElement>('button') ??
          historyBox.current)?.focus({ preventScroll: true })
      else input.current?.focus({ preventScroll: true })
      return
    }
    chat.unqueue()
    chat.end()
    setMode('chat')
    setRemoved(null)
    // Focus inside the closing panel returns to where it came from.
    const active = document.activeElement
    if (panel.current && (!active || active === document.body || panel.current.contains(active))) {
      if (origin.current?.isConnected) origin.current.focus({ preventScroll: true })
      else onRestoreFocus?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, focusKey])
  // Another account starts from its own last chat.
  const loaded = useRef<string | null>(null)
  useEffect(() => {
    if (account.current === accountId) return
    if (account.current) accountQuestions.current.set(account.current, [chat.asking, chat.queued, chat.question].filter(value => value?.trim()).join(' '))
    account.current = accountId
    loaded.current = null
    chat.reset({ chat: { id: crypto.randomUUID(), kind: 'ask' }, turns: [] }, 'clear')
    chat.setQuestion(accountId ? accountQuestions.current.get(accountId) ?? '' : '')
    setSetup(false)
    setMode('chat')
    setChats(null)
    setRemoved(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId])
  // With no key, the panel sets AI up in place (AiSetupCard).
  const keyMissing =
    !!accountId &&
    !!ai.status &&
    ai.status.connection !== 'connected' &&
    ai.status.error?.code !== 'protected_storage_unavailable'
  const ready = aiReady(ai.status)
  // Each opening asks afresh, before it paints; the closing panel keeps what it showed.
  useLayoutEffect(() => {
    if (!open) return
    setSetup(false)
  }, [open])
  useEffect(() => {
    if (open && keyMissing) setSetup(true)
    // Set up elsewhere meanwhile (Settings): nothing left to set up here.
    else if (ready) setSetup(false)
  }, [open, keyMissing, ready])
  const keying = keyMissing || setup
  // The request (a chat to show) handled last, by key.
  const handled = useRef<number | null>(null)
  // Moves when the panel closes or the account changes, so a restore still being read is dropped.
  const restoring = useRef(0)
  // A restore still being read when the panel closes is dropped, and the next opening reads again.
  // It is marked by its own number, so a read for another account or an earlier opening never
  // clears it.
  const restorePending = useRef(0)
  const restoreSeq = useRef(0)
  useEffect(() => {
    if (open) return
    restoring.current++
    if (restorePending.current) loaded.current = null
    restorePending.current = 0
  }, [open])
  useEffect(() => {
    restoring.current++
    restorePending.current = 0
  }, [accountId])
  // The first time the panel opens for an account, it shows the chat it showed last, unless a
  // question was asked meanwhile or a request names the chat to show.
  useEffect(() => {
    if (!open || !accountId || loaded.current === accountId) return
    loaded.current = accountId
    if (request?.accountId === accountId && handled.current !== request.key) return
    const before = chat.chat.current
    if (latest.current.turns.length || !latest.current.idle) return
    const generation = restoring.current
    const read = ++restoreSeq.current
    restorePending.current = read
    void quietly(() => window.volplane.aiChat({ accountId, id: null })).then((next) => {
      if (restorePending.current === read) restorePending.current = 0
      if (
        next &&
        // Closing the panel drops this restore.
        restoring.current === generation &&
        account.current === accountId &&
        chat.chat.current === before &&
        latest.current.idle &&
        !latest.current.turns.length
      )
        adopt(next)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, accountId])
  // Each request is carried out once, and not at all if the panel closed, the account changed,
  // or another chat was shown (New chat, the history) before its chat arrived.
  useEffect(() => {
    if (!request || !open || request.accountId !== accountId || handled.current === request.key) return
    handled.current = request.key
    loaded.current = accountId
    const before = chat.chat.current
    let live = true
    void quietly(() => window.volplane.aiChat({ accountId, id: request.chat })).then((next) => {
      if (!live || !next || account.current !== accountId || chat.chat.current !== before) return
      adopt(next)
      toChat()
      if (request.question) chat.askNext(request.question)
    })
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request?.key, open, accountId])
  useLayoutEffect(() => {
    if (pinned && log.current) log.current.scrollTop = log.current.scrollHeight
  }, [chat.turns, chat.queued, chat.asking, keying, pinned, present, mode])
  // Once the key setup is done, focus that left with its card goes to the question field.
  const gated = keying
  const wasGated = useRef(gated)
  useLayoutEffect(() => {
    const active = document.activeElement
    if (wasGated.current && !gated && open && (!active || active === document.body))
      input.current?.focus({ preventScroll: true })
    wasGated.current = gated
  }, [gated])
  useLayoutEffect(() => {
    if (mode === 'chat') {
      if (focusInput.current) input.current?.focus({ preventScroll: true })
      focusInput.current = false
      return
    }
    const target = focusRow.current
    if (target === null || !chats) return
    focusRow.current = null
    const rows = [...(list.current?.querySelectorAll<HTMLElement>('button[data-chat]') ?? [])]
    const row =
      typeof target === 'number' ? rows[target] : (rows.find((value) => value.dataset.chat === target) ?? rows[0])
    ;(row ?? historyBox.current)?.focus({ preventScroll: true })
  }, [mode, chats])
  const close = () => {
    chat.unqueue()
    chat.cancelLive()
    onClose()
  }
  const toChat = () => {
    focusInput.current = true
    setMode('chat')
    setScrolled(false)
    setListError(null)
  }
  const newChat = () => {
    const id = crypto.randomUUID()
    chat.reset({ chat: { id, kind: 'ask' }, turns: [] })
    remember(id)
    setPinned(true)
    if (mode === 'history') toChat()
    else input.current?.focus()
  }
  const showHistory = async () => {
    if (!accountId) return
    setMode('history')
    setScrolled(false)
    setRemoved(null)
    setListError(null)
    focusRow.current = chat.chat.current.id
    const next = await quietly(() => window.volplane.aiChats({ accountId }))
    if (account.current !== accountId) return
    if (!next) setListError('Chats could not load.')
    setChats(next?.chats ?? [])
    setMore(next?.more ?? false)
  }
  // The next page of older chats, after the last one shown; `focus` is the row that takes focus
  // once it arrives (the one after the last, for Down or End at the end of the list).
  const loadMore = async (focus?: number) => {
    const last = chats?.at(-1)
    if (!accountId || !more || !last || loadingMore.current) return
    loadingMore.current = true
    try {
      const next = await quietly(() =>
        window.volplane.aiChats({ accountId, before: { updatedAt: last.updatedAt, id: last.id } })
      )
      if (account.current !== accountId || !next) return
      setChats((current) => {
        const seen = new Set((current ?? []).map((value) => value.id))
        return [...(current ?? []), ...next.chats.filter((value) => !seen.has(value.id))]
      })
      setMore(next.more)
      if (focus !== undefined) focusRow.current = focus
    } finally {
      loadingMore.current = false
    }
  }
  const openChat = async (id: string) => {
    if (!accountId) return
    if (id === chat.chat.current.id) return toChat()
    try {
      const next = await window.volplane.aiChat({ accountId, id })
      if (account.current !== accountId) return
      if (!next) {
        const page = await window.volplane.aiChats({ accountId })
        if (account.current !== accountId) return
        setChats(page.chats)
        setMore(page.more)
        return
      }
      adopt(next)
      toChat()
    } catch (e) {
      setListError(errorMessage(e))
    }
  }
  const remove = async (item: AiChatItem) => {
    if (!accountId) return
    const index = chats?.findIndex((value) => value.id === item.id) ?? 0
    setListError(null)
    try {
      await window.volplane.aiDeleteChat({ accountId, id: item.id })
      // A reply for an account no longer on screen changes nothing here.
      if (account.current !== accountId) return
      const next = (chats ?? []).filter((value) => value.id !== item.id)
      setChats((current) => (current ?? []).filter((value) => value.id !== item.id))
      setRemoved({ item, index })
      focusRow.current = Math.max(0, Math.min(index, next.length - 1))
      if (item.id === chat.chat.current.id) {
        const id = crypto.randomUUID()
        chat.reset({ chat: { id, kind: 'ask' }, turns: [] })
        remember(id)
      }
      chatsChanged(chat.origin.current)
    } catch (e) {
      if (account.current === accountId) setListError(errorMessage(e))
    }
  }
  const undo = async () => {
    if (!accountId || !removed) return
    try {
      const restored = await window.volplane.aiRestoreChat({ accountId, id: removed.item.id })
      if (account.current !== accountId) return
      // Back where it stood in the list.
      if (restored)
        setChats((current) => {
          const others = (current ?? []).filter((value) => value.id !== restored.id)
          return [...others.slice(0, removed.index), restored, ...others.slice(removed.index)]
        })
      focusRow.current = removed.item.id
      setRemoved(null)
      chatsChanged(chat.origin.current)
    } catch (e) {
      if (account.current === accountId) setListError(errorMessage(e))
    }
  }
  const chatMenu = useItemMenu<string>('Chat actions', (id) => {
    const item = chats?.find((value) => value.id === id)
    return item
      ? [
          [{ id: 'open', label: 'Open', run: () => void openChat(item.id) }],
          [{ id: 'delete', label: 'Delete', binding: '⌫', run: () => void remove(item) }]
        ]
      : []
  })
  // Up and Down move between chats, Enter opens one, Delete or ⌫ removes it and Z undoes that. The
  // history box holds the handler, so Z still undoes once the last chat is gone with its list.
  const listKeys = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey) return
    const rows = [...(list.current?.querySelectorAll<HTMLButtonElement>('button[data-chat]') ?? [])]
    const focusedRow = document.activeElement instanceof HTMLElement
      ? document.activeElement.closest<HTMLLIElement>('[data-chat-row]')?.querySelector<HTMLButtonElement>('button[data-chat]')
      : null
    const index = rows.indexOf(focusedRow ?? (document.activeElement as HTMLButtonElement))
    const item = index >= 0 ? chats?.[index] : undefined
    const move = (to: number) => {
      event.preventDefault()
      rows[Math.max(0, Math.min(rows.length - 1, to))]?.focus()
    }
    if (event.key === 'ArrowDown') {
      move(index + 1)
      if (index >= rows.length - 2) void loadMore(index + 1 === rows.length - 1 ? undefined : rows.length)
    } else if (event.key === 'ArrowUp') move(index - 1)
    else if (event.key === 'Home') move(0)
    else if (event.key === 'End') {
      move(rows.length - 1)
      void loadMore()
    }
    else if ((event.key === 'Delete' || event.key === 'Backspace') && item) {
      event.preventDefault()
      void remove(item)
    } else if (event.key.toLowerCase() === 'z' && !event.shiftKey && removed) {
      event.preventDefault()
      void undo()
    }
  }
  if (!present) return null
  const empty = !chat.turns.length && chat.queued === null && chat.asking === null
  // What stands between the user and an answer, in place: setting AI up, or what the models are
  // doing.
  const gate =
    keying && accountId ? (
      <div className="ask-gate">
        {ai.status?.connection === 'reconnect' && (
          <p className="ai-error" role="alert">
            The provider rejected the API key.
          </p>
        )}
        <AiSetupCard
          ai={ai}
          accountId={accountId}
          onClose={() => setSetup(false)}
          onDismiss={close}
        />
      </div>
    ) : (
      <AskUnavailable ai={ai} />
    )
  return (
    <aside
      ref={panel}
      className="ask-panel"
      aria-label="Ask AI"
      data-layer="ask"
      data-dock={sheet ? 'sheet' : 'column'}
      data-state={open ? 'open' : 'closed'}
      data-scrolled={scrolled || undefined}
      // Closing, it takes no focus or pointer; nothing in it changes how it looks.
      inert={!open}
      onKeyDown={(event) => {
        // ⌘↵ approves the focused card, or the newest one waiting.
        if (mode === 'chat' && approveKey(event, log.current)) return
        // The drawer or a dialog over the panel closes first; the history goes back to the chat.
        if (!escapeFor(event.nativeEvent, 'ask')) return
        event.preventDefault()
        event.stopPropagation()
        if (mode === 'history') toChat()
        else close()
      }}
    >
      {/* The panel's full width whatever the column's: it slides in with the column's edge. */}
      <div className="ask-inner">
      <header className="ask-head">
        {mode === 'history' ? (
          <>
            <IconButton label="Back to chat" binding="Esc" onClick={toChat}>
              <ArrowLeftIcon size={15} />
            </IconButton>
            <span className="ask-title">Chats</span>
          </>
        ) : (
          <>
            <span className="ask-title">
              <SparkleIcon size={14} />
              Ask AI
            </span>
            <IconButton label="Chat history" disabled={!accountId} onClick={() => void showHistory()}>
              <HistoryIcon size={15} />
            </IconButton>
          </>
        )}
        <IconButton label="New chat" disabled={mode === 'chat' && !chat.turns.length} onClick={newChat}>
          <ComposeIcon size={15} />
        </IconButton>
        <IconButton label="Close" binding={mode === 'history' ? undefined : 'Esc'} onClick={close}>
          <CloseIcon size={15} />
        </IconButton>
      </header>
      {mode === 'history' ? (
        <div
          className="ask-history"
          ref={historyBox}
          tabIndex={-1}
          onKeyDown={listKeys}
          onScroll={(event) => {
            const element = event.currentTarget
            setScrolled(element.scrollTop > 0)
            if (element.scrollHeight - element.scrollTop - element.clientHeight < 120) void loadMore()
          }}
        >
          {removed && (
            <p className="ask-undo" role="status">
              Chat deleted
              <button type="button" className="text-button accent" onClick={() => void undo()}>
                Undo
                <Kbd binding="Z" />
              </button>
            </p>
          )}
          {listError && (
            <p className="ai-error" role="alert">
              {listError}
            </p>
          )}
          {chats &&
            (chats.length ? (
              <ul className="ask-chats" aria-label="Chats" ref={list}>
                {chats.map((item) => (
                  <li key={item.id} data-chat-row>
                    <button
                      type="button"
                      data-chat={item.id}
                      aria-current={item.id === chat.chat.current.id || undefined}
                      onClick={() => void openChat(item.id)}
                      {...chatMenu.bind(item.id)}
                    >
                      <span className="ask-chat-title">{item.title || '(No subject)'}</span>
                      <span className="ask-chat-date">{shortDate(item.updatedAt)}</span>
                    </button>
                    <IconButton
                      className="ask-chat-delete"
                      label={`Delete ${item.title || 'chat'}`}
                      onClick={() => void remove(item)}
                    >
                      <TrashIcon size={14} />
                    </IconButton>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="ask-empty">No chats yet</p>
            ))}
          {chatMenu.element}
        </div>
      ) : (
        <>
          <div className="ask-body">
            <div
              className="ask-log"
              ref={log}
              onScroll={(event) => {
                const element = event.currentTarget
                setScrolled(element.scrollTop > 0)
                setPinned(element.scrollHeight - element.scrollTop - element.clientHeight < 24)
              }}
            >
              <AskTurns ai={ai} chat={chat} onOpenSource={onOpenSource} onActed={onActed} />
              {gate}
              {empty && !keying && ready && (
                <AskStart
                  name={name}
                  conversation={!!threadId}
                  disabled={!accountId || !chat.idle}
                  onAsk={(question) => {
                    setPinned(true)
                    chat.askNext(question)
                  }}
                />
              )}
            </div>
            {!pinned && (
              <IconButton className="ask-latest" label="Scroll to latest" onClick={() => setPinned(true)}>
                <ChevronDownIcon size={15} />
              </IconButton>
            )}
          </div>
          {chat.error && (
            <p className="ai-error ask-error" role="alert">
              {chat.error}
            </p>
          )}
          <AskForm
            chat={chat}
            input={input}
            label="Ask AI"
            placeholder={chat.turns.length ? 'Ask a follow-up…' : 'Ask about your mail…'}
            disabled={!accountId}
            onAsked={() => setPinned(true)}
            {...(keying
              ? {
                  hold: () =>
                    panel.current?.querySelector<HTMLElement>('.ai-card input, .ai-card button.primary')?.focus()
                }
              : {})}
          />
        </>
      )}
      </div>
    </aside>
  )
}


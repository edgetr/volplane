import { memo, type MouseEvent, type ReactNode, type RefObject } from 'react'
import type { MailAction, MailboxView, Row } from '../shared/contracts'
import { commandKey } from '../shared/keys'
import { AccountMark } from './AccountQuickSettings'
import { SenderMark } from './SenderPopover'
import type { SearchWords } from '../shared/search'
import { markedRuns } from '../shared/search'
import { displaySender, dueDate, previewText, rowDate, tip } from './ui'
import {
  ArchiveIcon,
  BellIcon,
  CheckIcon,
  ClockIcon,
  DraftsIcon,
  EnvelopeOpenIcon,
  InboxIcon,
  MailIcon,
  PaperclipIcon,
  StarIcon
} from './icons'

// What a row does, read from the window when it happens: the window passes one ref for every row,
// so the rows' props stay equal from one render of the window to the next and a row renders again
// only when what it shows changed (its conversation, the cursor or a check on it, its logo, its
// account's state). A status event or a move of the cursor re-renders only the rows it concerns.
export type RowHandlers = {
  focus: (id: string) => void
  blur: () => void
  // `pointer`: a right-click, which leaves a menu already open for the row as it is.
  menu: (id: string, at: { x: number; y: number; above?: number }, pointer?: boolean) => void
  click: (id: string, event: MouseEvent<HTMLButtonElement>) => void
  action: (action: MailAction, id: string) => void
  remind: (id: string, button: HTMLElement) => void
}
// The labels and keys of the row's hover actions, as the command registry names them.
export type RowTips = Record<'archive' | 'restore' | 'notSpam' | 'moveToInbox' | 'read' | 'unread' | 'star' | 'unstar' | 'remind', { label: string; binding: string }> &
  Record<'toggleRead' | 'toggleStar' | 'primary', { binding: string }>

type Props = {
  row: Row
  selected: boolean
  checked: boolean
  drafted: boolean
  logo: string | null
  // In one-line rows (not beside the reader) the sender is a column: a sender without a logo shows
  // its initial there once the lookup has answered (`initial`), and an empty slot until then, so
  // names stay aligned.
  slot: boolean
  initial: boolean
  // The list has date sections, which name the day: rows show the time or the weekday (rowDate).
  // `day` is today's date, so rows read again when it changes.
  sections: boolean
  day: string
  // A search's words, marked in the sender, subject and preview of its results.
  marks: SearchWords | null
  // All inboxes: the row's account, as its mark.
  accountTitle: string | null
  accountHue: number
  accountPhoto: string | null
  accountEmail: string
  // The Reminders view: when the conversation's reminder is due.
  dueAt: number | null | undefined
  overdue: boolean
  view: MailboxView | null
  canModify: boolean
  connected: boolean
  tips: RowTips
  handlers: RefObject<RowHandlers>
  itemKey: string
}

export const MailRow = memo(function MailRow({
  row,
  selected,
  checked,
  drafted,
  logo,
  slot,
  initial,
  sections,
  marks,
  accountTitle,
  accountHue,
  accountPhoto,
  accountEmail,
  dueAt,
  overdue,
  view,
  canModify,
  connected,
  tips,
  handlers,
  itemKey
}: Props) {
  const starred = !!row.labels?.includes('STARRED')
  const sender = displaySender(row.from)
  const preview = previewText(row.snippet)
  const description = [
    accountTitle,
    starred && 'Starred',
    row.attachment && 'Has attachments',
    drafted && 'Reply drafted',
    dueAt !== undefined && `Reminder: ${dueDate(dueAt, overdue)}`
  ].filter(Boolean).join('. ')
  const on = () => handlers.current!
  const primary: [MailAction, ReactNode, 'archive' | 'restore' | 'notSpam' | 'moveToInbox'] =
    view === 'TRASH'
      ? ['restore', <MailIcon size={15} />, 'restore']
      : view === 'SPAM'
        ? ['notSpam', <MailIcon size={15} />, 'notSpam']
        : view === 'DONE'
          ? ['inbox', <InboxIcon size={15} />, 'moveToInbox']
          : ['archive', <ArchiveIcon size={15} />, 'archive']
  // The directional commands carry no key; U and S live on the toggles.
  const actions: [MailAction, ReactNode, { label: string }, string][] = [
    [primary[0], primary[1], tips[primary[2]], tips.primary.binding],
    [row.unread ? 'read' : 'unread', <EnvelopeOpenIcon size={15} />, tips[row.unread ? 'read' : 'unread'], tips.toggleRead.binding],
    [starred ? 'unstar' : 'star', <StarIcon size={15} />, tips[starred ? 'unstar' : 'star'], tips.toggleStar.binding]
  ]
  return (
    <div
      role="listitem"
      data-item={itemKey}
      className={`row ${checked ? 'checked' : ''} ${selected ? 'selected' : ''}`}
      // The whole row, hover actions included, answers right-click.
      onContextMenu={(event) => {
        event.preventDefault()
        on().menu(row.id, { x: event.clientX, y: event.clientY }, true)
      }}
    >
      <button
        className={`mail-row ${row.unread ? 'unread' : ''} ${selected ? 'selected' : ''} ${checked ? 'checked' : ''}`}
        data-thread={row.id}
        tabIndex={selected ? 0 : -1}
        aria-label={`${selected ? 'Selected. ' : ''}${checked ? 'Checked. ' : ''}${row.unread ? 'Unread. ' : ''}${sender}. ${row.subject || '(No subject)'}. ${row.count} ${row.count === 1 ? 'message' : 'messages'}.`}
        aria-description={description || undefined}
        onFocus={() => on().focus(row.id)}
        onBlur={() => on().blur()}
        onKeyDown={(event) => {
          const plain = !event.metaKey && !event.ctrlKey && !event.altKey
          if (plain && (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) {
            event.preventDefault()
            const box = event.currentTarget.getBoundingClientRect()
            on().menu(row.id, { x: box.left + 42, y: box.bottom, above: box.top })
          }
        }}
        onMouseDown={(event) => {
          // The press would focus (and so select) this row before the click, and extend the text
          // selection: the range starts at the selected row.
          if (event.shiftKey) event.preventDefault()
        }}
        onClick={(event) => on().click(row.id, event)}
      >
        <span className="row-gutter" aria-hidden="true">
          {checked ? (
            <CheckIcon size={13} />
          ) : (
            drafted && (
              <span className="row-drafted" title="Reply drafted">
                <DraftsIcon size={13} />
              </span>
            )
          )}
          <span className={`unread-dot ${row.unread ? '' : 'read'}`} />
        </span>
        <span className="sender">
          {accountTitle !== null && (
            <span className="row-account" {...tip(accountTitle, '', accountEmail)}>
              <AccountMark title={accountTitle} hue={accountHue} photo={accountPhoto} />
            </span>
          )}
          <SenderMark logo={logo} name={sender} slot={slot} initial={slot && initial} />
          <span className="sender-text">{marked(sender, marks?.any, marks?.from)}</span>
          {row.count > 1 && <span className="thread-count">{row.count}</span>}
        </span>
        <span className="mail-summary">
          <span className="subject">{marked(row.subject || '(No subject)', marks?.any, marks?.subject)}</span>
          {preview && preview !== row.subject && (
            <span className="snippet">{marked(preview, marks?.any)}</span>
          )}
        </span>
        <span className="row-meta">
          {starred && <span className="row-star"><StarIcon size={13} /></span>}
          {row.attachment && <PaperclipIcon size={13} />}
          {dueAt !== undefined ? (
            <span
              className="date reminder-due"
              data-overdue={overdue || undefined}
              title={dueAt === null ? undefined : new Date(dueAt).toLocaleString()}
            >
              <BellIcon size={12} />
              {dueDate(dueAt, overdue)}
            </span>
          ) : (
            <span className="date" title={new Date(row.date).toLocaleString()}>
              {rowDate(row.date, sections)}
            </span>
          )}
        </span>
      </button>
      <div className="row-actions" aria-hidden="true">
        {actions.map(([action, icon, named, binding]) => (
          <button
            key={action}
            tabIndex={-1}
            {...tip(named.label, binding)}
            className={action === 'unstar' ? 'on' : ''}
            // Never held back by a sync or an action on its way: main queues mail actions, as it
            // does for their keys.
            disabled={!canModify}
            onClick={() => on().action(action, row.id)}
          >
            {icon}
          </button>
        ))}
        <button
          tabIndex={-1}
          {...tip(tips.remind.label, tips.remind.binding)}
          disabled={!connected}
          onClick={(event) => on().remind(row.id, event.currentTarget)}
        >
          <ClockIcon size={15} />
        </button>
      </div>
    </div>
  )
})

// A row's text with the words a search asked for marked; plain text when nothing is searched.
function marked(text: string, ...sets: (ReadonlySet<string> | undefined)[]): ReactNode {
  if (!sets.some((set) => set?.size)) return text
  const runs = markedRuns(text, ...sets)
  if (runs.length === 1 && !runs[0]!.marked) return text
  return runs.map((run, index) => (run.marked ? <mark key={index}>{run.text}</mark> : run.text))
}

// Whether a click on a row checks it (⌘-click, or a click in its gutter) rather than opening it.
export const checksRow = (event: MouseEvent<HTMLButtonElement>) =>
  commandKey(event) || (event.target instanceof Element && !!event.target.closest('.row-gutter'))

import { Component, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import type {
  Attachment,
  AttachmentPreview,
  ForwardedMessage,
  Invite,
  Label,
  Message,
  Request,
  Result
} from '../shared/contracts'
import { READER_FRAME_NAME } from '../shared/commands'
import { parseDraftAddresses } from '../shared/drafts'
import { PdfPreview } from './PdfPreview'
import { DeliveryReport } from './DeliveryReport'
import {
  fittedDocument,
  foldQuote,
  imageDecodes,
  imageSources,
  inlineResolver,
  readerDocuments,
  readerTemplate,
  readerZoom,
  READER_SANDBOX,
  remoteViews,
  showsBody,
  type InlinePart,
  type MeasuredColors,
  type MeasuredPaints,
  type RemoteImages,
  type RemoteView
} from './mail-document'
import { ChevronDownIcon, CloseIcon, DownloadIcon, FileIcon, FolderIcon } from './icons'
import { useVerdicts } from './use-verdicts'
import { SenderMark, SenderPopover, UnsubscribeButton, type SenderActions } from './SenderPopover'
import {
  IconButton,
  displaySender,
  errorMessage,
  mailDate,
  previewText,
  tip
} from './ui'

export function threadLabels(messages: Message[], labels: Label[]) {
  const ids = [...new Set(messages.flatMap((message) => message.labels))]
  return ids.flatMap((id) => {
    const label = labels.find((value) => value.id === id && value.type === 'user')
    return label && !label.name.startsWith('CATEGORY_') ? [{ id, name: label.name }] : []
  })
}

// Only group headers that were already read when the conversation opened. The first
// message gives context, and the last exchange stays beside the reply. Never add a
// message to a group on refresh, even after Gmail acknowledges a read.
function historyGroups(messages: Message[]) {
  const groups: string[][] = []
  let run: string[] = []
  for (const message of messages.slice(1, -2)) {
    if (message.labels.includes('UNREAD')) run = []
    else {
      run.push(message.id)
      if (run.length === 3) groups.push(run)
    }
  }
  return groups
}

export function ThreadHistory({
  messages,
  expanded,
  active,
  searching,
  onReveal,
  children
}: {
  messages: Message[]
  expanded: string[]
  active: string | undefined
  searching: boolean
  onReveal: (id: string) => void
  children: (message: Message) => ReactNode
}) {
  const [groups, setGroups] = useState(() => (searching ? [] : historyGroups(messages)))
  // N/P, a citation or Expand all must mount the target in this render, before
  // the reader's focus frame. Leave the headers visible when focus moves on.
  const hidden = new Map<string, string[]>()
  if (groups.length && !searching) {
    const open = new Set(expanded)
    const positions = new Map(messages.map((message, i) => [message.id, i]))
    for (const group of groups) {
      const start = positions.get(group[0]!)
      if (start === undefined || start < 1 || start + group.length > messages.length - 2) continue
      const changed = group.some((id, i) => {
        const message = messages[start + i]!
        return id === active || open.has(id) || message.id !== id || message.labels.includes('UNREAD')
      })
      if (changed) continue
      for (const id of group) hidden.set(id, group)
    }
  }
  const remaining = groups.filter((group) => hidden.has(group[0]!))
  if (remaining.length !== groups.length) setGroups(remaining)

  return messages.map((message) => {
    const group = hidden.get(message.id)
    if (!group) return children(message)
    if (message.id !== group[0]) return null
    return (
      <button
        key={message.id}
        className="history-reveal"
        type="button"
        onClick={() => onReveal(message.id)}
      >
        <ChevronDownIcon size={14} />
        Show {group.length} more messages
      </button>
    )
  })
}

function people(list: string, self: string) {
  try {
    return parseDraftAddresses(list)
      .map(({ name, address }) =>
        address.toLowerCase() === self.toLowerCase() ? 'me' : name.trim() || address
      )
      .join(', ')
  } catch {
    return list
  }
}

function addressOf(from: string) {
  try {
    return parseDraftAddresses(from)[0]?.address ?? ''
  } catch {
    return ''
  }
}

// One object for a message with no preview loaded, so what is derived from it isn't made again on
// every render.
const NO_PREVIEWS: Record<string, never> = {}
export function MessageCard({
  message,
  accountId,
  accountEmail,
  dark,
  expanded,
  active,
  onFocus,
  onToggle,
  connected,
  loading = true,
  logo = null,
  sender: senderOwner,
  unsubscribed = false,
  onUnsubscribed,
  onError
}: {
  message: Message
  accountId: string
  accountEmail: string
  dark: boolean
  expanded: boolean
  active: boolean
  onFocus: () => void
  onToggle: () => void
  connected: boolean
  // The conversation is being read whole; once that ends, a message still only listed failed.
  loading?: boolean
  // The sender's brand logo (a data URL), and the sender popover's state and actions.
  logo?: string | null
  sender?: { open: boolean; onOpenChange: (open: boolean) => void; actions: SenderActions }
  // The user unsubscribed from this sender in this account; `onUnsubscribed` once they just did.
  unsubscribed?: boolean
  onUnsubscribed?: (address: string) => void
  onError?: (message: string) => void
}) {
  const open = expanded
  const [viewer, setViewer] = useState<{
    scope: string
    id: string
    name: string
    value: AttachmentPreview
  } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  const [saved, setSaved] = useState<string | null>(null)
  const [loaded, setLoaded] = useState<{
    scope: string
    values: Record<string, AttachmentPreview>
    // Files whose preview failed to load, and body images that don't decode.
    failed: string[]
  }>({ scope: '', values: {}, failed: [] })
  const previewFocus = useRef<HTMLButtonElement>(null)
  const focusOwner = useRef<{ scope: string } | null>(null)
  // Saving bytes changes availability, not the identity or page position of an open preview.
  const attachmentKey = JSON.stringify(
    message.attachments.map((file) => ({ ...file, downloaded: undefined }))
  )
  const downloadedKey = message.attachments.map((file) => !!file.downloaded).join(',')
  const scope = JSON.stringify([accountId, message.threadId, message.id, attachmentKey, open])
  const currentScope = useRef({ scope })
  if (currentScope.current.scope !== scope) currentScope.current = { scope }
  const previews = loaded.scope === scope ? loaded.values : NO_PREVIEWS
  const failed = useMemo(() => new Set(loaded.scope === scope ? loaded.failed : []), [loaded, scope])
  const preview = viewer?.scope === scope ? viewer.value : null
  const previewName = viewer?.scope === scope ? viewer.name : ''
  // Whether main has said this window may prepare the open message's bodies (verdicts.ts): until it
  // has, nothing of them is read, and what is read from them is read again once it does.
  const verdicts = useVerdicts(...(open ? [message.html, ...(message.forwarded ?? []).map((value) => value.html)] : []))
  // The images each body names (the message's own, then each forwarded one's), resolved among
  // that body's parts: by Content-ID, Content-Location or file name. Sets and indexes keep this
  // linear in the sources and parts, however many a message has.
  // Only an open message's: a closed one shows no body or files.
  const references = useMemo(() => {
    if (!open) return []
    const forwardedParts = new Set((message.forwarded ?? []).flatMap((value) => value.attachments))
    return [
      { html: message.html, parts: message.attachments.filter((file) => !forwardedParts.has(file.id)) },
      ...(message.forwarded ?? []).map((value) => {
        const own = new Set(value.attachments)
        return { html: value.html, parts: message.attachments.filter((file) => own.has(file.id)) }
      })
    ].map(({ html, parts }) => {
      const resolve = inlineResolver(parts)
      const found = new Map<string, Attachment>()
      for (const src of imageSources(html)) {
        const part = resolve(src)
        if (part) found.set(src, part)
      }
      return found
    })
  }, [message, open, verdicts])
  const inlineIds = [...new Set(references.flatMap((found) => [...found.values()].map((file) => file.id)))]
  const inlineSet = new Set(inlineIds)
  const inlineKey = inlineIds.join(',')
  // Body images have their own allowance, whatever type the part declares (main reads the bytes):
  // 100 images, each within 10 MB, 40 MB in all. Ordinary cards cannot displace mail content.
  // Only these are loaded into the body; one past the allowance keeps its card.
  const available = open
    ? message.attachments.filter((file) => file.available && (connected || file.downloaded))
    : []
  const availableById = new Map(available.map((file) => [file.id, file]))
  let images = 40000000
  const bodyParts: Attachment[] = []
  for (const id of inlineIds) {
    const file = availableById.get(id)
    if (bodyParts.length >= 100) break
    if (!file || file.size > 10000000 || file.size > images) continue
    images -= file.size
    bodyParts.push(file)
  }
  const bodyIds = new Set(bodyParts.map((file) => file.id))
  const bodyKey = bodyParts.map((file) => file.id).join(',')
  // Whether the body shows an image it names: it loaded as an image that decodes, or is still
  // loading. One left out (too large, past the allowance, unavailable, offline), whose preview
  // failed or whose bytes don't decode as an image is not.
  const showing = (file: Attachment) => {
    if (failed.has(file.id)) return false
    const value = previews[file.id]
    return value ? value.kind === 'image' : bodyIds.has(file.id)
  }
  // An image a body shows is no card too, unless the sender also attached it as a file; one it
  // names but can't show keeps its card, so it can still be downloaded.
  const shownInline = new Set(
    references.flatMap((found) =>
      [...found.values()]
        .filter((file) => file.contentDisposition !== 'attachment' && showing(file))
        .map((file) => file.id)
    )
  )
  // While a body waits for main's answer, a part it may show inline (a Content-ID, not an attachment)
  // is neither a card nor loaded as one: it would show and then vanish into the body.
  const waiting = verdicts.includes('pending')
  const unplaced = (file: Attachment) => waiting && !!file.contentId && file.contentDisposition !== 'attachment'
  const cards = message.attachments.filter((file) => !shownInline.has(file.id) && !unplaced(file))
  const inlineMaps = useMemo(
    () =>
      references.map((found) => {
        // Every image a part of the message carries: loaded, still loading, or not to be shown. None
        // of them is ever asked for remotely, whatever URL it is named by.
        const images: Record<string, InlinePart> = {}
        for (const [src, file] of found) {
          const value = previews[file.id]
          if (value?.kind === 'image' && !failed.has(file.id))
            images[src] = {
              src: `data:${value.mimeType};base64,${value.content}`,
              ...(value.width && value.height ? { width: value.width, height: value.height } : {}),
              ...(value.darkOnClear ? { darkOnClear: true } : {})
            }
          else images[src] = { waiting: !value && !failed.has(file.id) && bodyIds.has(file.id) }
        }
        return images
      }),
    [references, previews, failed, bodyKey]
  )
  // Whether the body shows anything, from the document the reader makes of it.
  // One not known yet is given its place: its body shows nothing until main answers.
  const hasBody = useMemo(
    () => open && (verdicts.startsWith('pending') || showsBody(message.html, message.text)),
    [open, message.html, message.text, verdicts]
  )
  const unread = message.labels.includes('UNREAD')
  const sender = displaySender(message.from)
  const address = addressOf(message.from)
  const headerLabel = `${active ? 'Focused message. ' : ''}${unread ? 'Unread. ' : ''}${message.from}. ${message.subject}${message.to.trim() ? `. To: ${message.to}` : ''}${message.cc?.trim() ? `. Cc: ${message.cc}` : ''}`
  // "to …, cc …" with each part only when it names someone; nothing at all for neither.
  const recipients = [
    message.to.trim() && `to ${people(message.to, accountEmail)}`,
    message.cc?.trim() && `cc ${people(message.cc, accountEmail)}`
  ]
    .filter(Boolean)
    .join(', ')
  const openInvite = (forwarded?: number) =>
    void window.volplane
      .openInvite({
        accountId,
        threadId: message.threadId,
        messageId: message.id,
        ...(forwarded === undefined ? {} : { forwarded })
      })
      .catch((e: unknown) => setError(errorMessage(e)))
  const resource = (attachmentId: string): Request<'previewAttachment'> => ({
    accountId,
    threadId: message.threadId,
    messageId: message.id,
    attachmentId
  })
  useEffect(() => {
    setViewer(null)
    setPending(null)
    setError(null)
    setSaved(null)
  }, [scope])
  useEffect(() => {
    let active = true
    let budget = 20000000
    // Card thumbnails: files shown as cards, not body images (loaded above or left to their alt).
    const thumbnails = available
      .filter((file) => {
        if (
          bodyIds.has(file.id) ||
          unplaced(file) ||
          (inlineSet.has(file.id) && file.contentDisposition !== 'attachment') ||
          file.size > 10000000 ||
          file.size > budget ||
          !(
            /^(image\/(png|jpeg|gif|webp)|text\/plain|application\/pdf)$/i.test(file.mimeType) ||
            /\.pdf$/i.test(file.filename)
          )
        )
          return false
        budget -= file.size
        return true
      })
      .slice(0, 12)
    const parts = [...bodyParts, ...thumbnails]
    let next = 0
    // Decoded size, which bytes don't bound: images past 150 megapixels in all keep their cards.
    let pixels = 150_000_000
    const load = async () => {
      while (active && next < parts.length) {
        const file = parts[next++]!
        try {
          const value = await window.volplane.previewAttachment(resource(file.id))
          if (value.kind === 'image') {
            const area = (value.width ?? 0) * (value.height ?? 0)
            if (area > pixels) throw new Error('Too many pixels for this message.')
            pixels -= area
          }
          // A body image counts as shown only once it decodes, as the frame would draw it: bytes
          // that only start like an image keep its card instead.
          if (value.kind === 'image' && bodyIds.has(file.id) && !(await imageDecodes(value)))
            throw new Error('The image cannot be decoded.')
          // The latest load decides: one that succeeds after an earlier failure (offline, a
          // transient error) shows the image again.
          if (active)
            setLoaded((previous) => ({
              scope,
              values: { ...(previous.scope === scope ? previous.values : {}), [file.id]: value },
              failed: (previous.scope === scope ? previous.failed : []).filter((id) => id !== file.id)
            }))
        } catch {
          // The file's card stays (a body image gets one), with explicit preview and download.
          if (active)
            setLoaded((previous) => {
              const earlier = previous.scope === scope ? previous.failed : []
              return {
                scope,
                values: previous.scope === scope ? previous.values : {},
                failed: earlier.includes(file.id) ? earlier : [...earlier, file.id]
              }
            })
        }
      }
    }
    void Promise.all([load(), load(), load()])
    return () => {
      active = false
    }
  }, [scope, connected, downloadedKey, inlineKey, waiting])
  const attachmentAction = async (id: string, filename: string, download = false) => {
    const owner = currentScope.current
    setError(null)
    setSaved(null)
    setPending(id)
    try {
      if (download) {
        const result = await window.volplane.downloadAttachment(resource(id))
        if (owner === currentScope.current && result.saved) setSaved(`Saved ${result.filename}`)
      } else {
        const value = previews[id] ?? (await window.volplane.previewAttachment(resource(id)))
        // As with the body's own loads, the latest decides: an image that decodes clears an
        // earlier failure, so the body shows it and its card goes; one that doesn't keeps its card.
        const decodes = value.kind === 'image' ? await imageDecodes(value) : null
        if (owner === currentScope.current) {
          setLoaded((previous) => {
            const earlier = previous.scope === owner.scope ? previous.failed : []
            return {
              scope: owner.scope,
              values: { ...(previous.scope === owner.scope ? previous.values : {}), [id]: value },
              failed:
                decodes === true
                  ? earlier.filter((entry) => entry !== id)
                  : decodes === false && !earlier.includes(id)
                    ? [...earlier, id]
                    : earlier
            }
          })
          setViewer({ scope: owner.scope, id, name: filename, value })
        }
      }
    } catch (e) {
      if (owner === currentScope.current) setError(errorMessage(e))
    } finally {
      if (owner === currentScope.current) setPending(null)
    }
  }
  return (
    <article
      className={`message ${open ? 'expanded' : 'collapsed'} ${active ? 'active-message' : ''} ${unread ? 'unread' : ''}`}
      data-message={message.id}
      onFocusCapture={onFocus}
    >
      {/* Keep the same button focused across expansion. When open, the header text lets
          clicks through to the toggle except on the sender and Unsubscribe. */}
      <div className={open ? 'message-head' : undefined}>
        <button
          className="message-header"
          aria-expanded={open}
          aria-controls={open ? `body-${message.id}` : undefined}
          onFocus={onFocus}
          onClick={onToggle}
          aria-label={headerLabel}
        >
          {!open && (
            <>
              <strong className="message-sender">{sender}</strong>
              <span className="message-preview">{previewText(message.preview || message.text)}</span>
              <time dateTime={new Date(message.date).toISOString()}>
                {mailDate(message.date, true)}
              </time>
            </>
          )}
        </button>
        {open && (
          <>
            <span className="message-from">
              <SenderMark logo={logo} name={sender} size="medium" initial />
              {senderOwner && address ? (
                <SenderPopover
                  accountId={accountId}
                  threadId={message.threadId}
                  name={sender}
                  address={address}
                  logo={logo}
                  open={senderOwner.open}
                  onOpenChange={senderOwner.onOpenChange}
                  actions={senderOwner.actions}
                >
                  <button type="button" className="sender-button" aria-label={`${sender}, ${address}`}>
                    <strong>{sender}</strong>
                    {address !== sender && <span>{address}</span>}
                  </button>
                </SenderPopover>
              ) : (
                <span className="sender-name">
                  <strong>{sender}</strong>
                  {address && address !== sender && <span>{address}</span>}
                </span>
              )}
            </span>
            <span className="message-meta">
              {onUnsubscribed && (
                <UnsubscribeButton
                  accountId={accountId}
                  message={message}
                  done={unsubscribed}
                  onDone={() => address && onUnsubscribed(address)}
                  onError={(text) => onError?.(text)}
                />
              )}
              <time dateTime={new Date(message.date).toISOString()}>
                {mailDate(message.date, true)}
              </time>
            </span>
            {recipients && <span className="message-to">{recipients}</span>}
          </>
        )}
      </div>
      {open && message.partial ? (
        // Only the list details are downloaded: the snippet shows while the body downloads, which
        // opening the conversation asks for at once.
        <div id={`body-${message.id}`} className="message-body message-partial">
          {message.preview && <p className="message-partial-text">{message.preview}</p>}
          {/* The snippet shows at once; the loading line only once the wait is noticeable. */}
          <p className={`message-notice${connected && loading ? ' pending-note' : ''}`} role="status">
            {!connected
              ? 'Reconnect to read this message.'
              : loading
                ? 'Loading message…'
                : 'This message couldn’t be downloaded.'}
          </p>
        </div>
      ) : open && (
        <div id={`body-${message.id}`} className="message-body">
          {message.deliveryReport && <DeliveryReport report={message.deliveryReport} />}
          {message.notice === 'encrypted' && (
            <p className="message-notice">This message is encrypted and can't be read in Volplane.</p>
          )}
          {message.notice === 'tooLarge' && (
            <p className="message-notice">
              This message is too large to show in full.{' '}
              <button
                type="button"
                className="text-button"
                onClick={() =>
                  void window.volplane
                    .openLink({ url: gmailMessageUrl(accountEmail, message.id) })
                    .catch((e: unknown) => setError(errorMessage(e)))
                }
              >
                Open in Gmail
              </button>
            </p>
          )}
          {message.invite && (
            <InviteCard invite={message.invite} subject={message.subject} onOpen={() => openInvite()} />
          )}
          {(hasBody ||
            (!message.attachments.length && !message.forwarded?.length && !message.notice && !message.invite)) && (
            <MessageBoundary text={message.text}>
              <MailBody
                html={message.html}
                text={message.text}
                dark={dark}
                inline={inlineMaps[0]!}
                accountId={accountId}
                threadId={message.threadId}
                messageId={message.id}
                bind={!message.labels.includes('DRAFT')}
              />
            </MessageBoundary>
          )}
          {message.forwarded?.map((forwarded, index) => (
            <Forwarded
              key={index}
              value={forwarded}
              dark={dark}
              inline={inlineMaps[index + 1]!}
              accountId={accountId}
              threadId={message.threadId}
              messageId={message.id}
              onOpenInvite={() => openInvite(index)}
            />
          ))}
          {(!!cards.length || !!error) && (
            <div className="attachments">
              {cards.map((attachment) => {
                // Without Gmail, only an attachment already on this Mac opens. One loading
                // keeps its buttons focusable (a disabled button would drop focus), inert.
                const loadable = attachment.available && (connected || !!attachment.downloaded)
                return (
                  <div className="attachment-card" key={attachment.id}>
                    <button
                      type="button"
                      className="attachment-tile"
                      aria-label={`Preview ${attachment.filename}`}
                      disabled={!loadable}
                      aria-disabled={pending ? true : undefined}
                      data-preview={attachment.id}
                      onClick={(event) => {
                        if (pending) return
                        previewFocus.current = event.currentTarget
                        focusOwner.current = currentScope.current
                        void attachmentAction(attachment.id, attachment.filename)
                      }}
                    >
                      <AttachmentSurface
                        value={previews[attachment.id]}
                        filename={attachment.filename}
                      />
                    </button>
                    <div className="attachment-info">
                      <div>
                        <span className="attachment-name" title={attachment.filename}>
                          {attachment.filename}
                        </span>
                        <small>
                          {!attachment.available
                            ? 'Refresh to load'
                            : !loadable
                              ? 'Reconnect to load'
                              : attachment.size
                                ? `${Math.ceil(attachment.size / 1024)} KB`
                                : ''}
                        </small>
                      </div>
                      <IconButton
                        label={`Download ${attachment.filename}`}
                        disabled={!loadable}
                        aria-disabled={pending ? true : undefined}
                        onClick={() => {
                          if (!pending)
                            void attachmentAction(attachment.id, attachment.filename, true)
                        }}
                      >
                        <DownloadIcon size={15} />
                      </IconButton>
                    </div>
                  </div>
                )
              })}
              {pending && <p role="status">Loading attachment…</p>}
              {saved && <p role="status">{saved}</p>}
              {error && <p role="alert">{error}</p>}
            </div>
          )}
        </div>
      )}
      <Dialog.Root
        open={!!preview}
        onOpenChange={(value) => {
          if (!value) setViewer(null)
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content
            className="dialog attachment-preview"
            aria-describedby={undefined}
            onKeyDown={(event) => {
              // Let the dialog loop Tab and the PDF viewer receive its page keys.
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') event.stopPropagation()
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              if (focusOwner.current === currentScope.current && previewFocus.current?.isConnected)
                previewFocus.current.focus()
            }}
          >
            <div className="dialog-heading">
              <Dialog.Title>{previewName}</Dialog.Title>
              <IconButton
                label={`Download ${previewName}`}
                aria-disabled={pending ? true : undefined}
                onClick={() => {
                  if (!pending && viewer) void attachmentAction(viewer.id, viewer.name, true)
                }}
              >
                <DownloadIcon />
              </IconButton>
              <Dialog.Close
                className="icon-button"
                aria-label="Close preview"
                {...tip('Close preview', 'Esc')}
              >
                <CloseIcon />
              </Dialog.Close>
            </div>
            {viewer &&
            (preview?.kind === 'pdf' ||
              message.attachments.some(
                (file) =>
                  file.id === viewer.id &&
                  (file.mimeType === 'application/pdf' || /\.pdf$/i.test(file.filename))
              )) ? (
              <PdfPreview resource={resource(viewer.id)} />
            ) : (
              <AttachmentSurface value={preview ?? undefined} filename={previewName} expanded />
            )}

            {preview?.kind === 'unavailable' && !/\.pdf$/i.test(previewName) && (
              <p>{preview.content}</p>
            )}
            {pending && <p role="status">Loading attachment…</p>}
            {saved && <p role="status">{saved}</p>}
            {error && <p role="alert">{error}</p>}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </article>
  )
}

function AttachmentSurface({
  value,
  filename,
  expanded = false
}: {
  value?: AttachmentPreview
  filename: string
  expanded?: boolean
}) {
  if (value?.kind === 'image' || value?.kind === 'pdf')
    return (
      <img
        src={`data:${value.kind === 'pdf' ? 'image/png' : value.mimeType};base64,${value.content}`}
        alt={filename}
      />
    )
  if (value?.kind === 'text')
    return <pre>{expanded ? value.content : value.content.slice(0, 1200)}</pre>
  const archive = /\.(zip|rar|7z|tar|gz|tgz)$/i.test(filename)
  return (
    <span className="attachment-file">
      {archive ? <FolderIcon size={36} /> : <FileIcon size={36} />}
    </span>
  )
}

// Gmail's own page for a message, in the account's mailbox.
const gmailMessageUrl = (email: string, id: string) =>
  `https://mail.google.com/mail/?authuser=${encodeURIComponent(email)}#all/${encodeURIComponent(id)}`

function inviteWhen(invite: Invite, now = Date.now()) {
  const thisYear = (instant: number) => new Date(instant).getFullYear() === new Date(now).getFullYear()
  const { start, end } = invite
  if ('date' in start) {
    // A date is a day wherever the reader is; its last day is the day before an exclusive end.
    const from = Date.parse(`${start.date}T00:00:00Z`)
    const last = end && 'date' in end ? Date.parse(`${end.date}T00:00:00Z`) - 86400000 : from
    const format = new Intl.DateTimeFormat(undefined, {
      timeZone: 'UTC',
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      ...(thisYear(from) ? {} : { year: 'numeric' })
    })
    return last > from ? format.formatRange(from, last) : format.format(from)
  }
  const format = new Intl.DateTimeFormat(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(thisYear(start.at) ? {} : { year: 'numeric' }),
    hour: 'numeric',
    minute: '2-digit'
  })
  return end && 'at' in end && end.at > start.at
    ? format.formatRange(start.at, end.at)
    : format.format(start.at)
}

function InviteCard({ invite, subject, onOpen }: { invite: Invite; subject: string; onOpen: () => void }) {
  return (
    <div className="invite-card">
      <div className="invite-details">
        <strong>{invite.summary || subject || '(No title)'}</strong>
        <dl>
          {invite.cancelled && (
            <>
              <dt>Status</dt>
              <dd>Cancelled</dd>
            </>
          )}
          <dt>When</dt>
          <dd>{inviteWhen(invite)}</dd>
          {invite.location && (
            <>
              <dt>Where</dt>
              <dd>{invite.location}</dd>
            </>
          )}
          {invite.organizer && (
            <>
              <dt>Organizer</dt>
              <dd>{invite.organizer}</dd>
            </>
          )}
        </dl>
      </div>
      <button type="button" className="text-button" onClick={onOpen}>
        Open in Calendar
      </button>
    </div>
  )
}

function Forwarded({
  value,
  dark,
  inline,
  accountId,
  threadId,
  messageId,
  onOpenInvite
}: {
  value: ForwardedMessage
  dark: boolean
  inline: Record<string, InlinePart>
  accountId: string
  threadId: string
  messageId: string
  onOpenInvite: () => void
}) {
  const sent = Date.parse(value.date)
  const fields: [string, string][] = [
    ['From', value.from],
    ['Date', Number.isFinite(sent) ? mailDate(sent, true) : value.date],
    ['Subject', value.subject],
    ['To', value.to],
    ['Cc', value.cc ?? '']
  ]
  return (
    <section className="forwarded" aria-label="Forwarded message">
      <dl>
        {fields
          .filter(([, text]) => text.trim())
          .map(([name, text]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{text}</dd>
            </div>
          ))}
      </dl>
      {value.invite && <InviteCard invite={value.invite} subject={value.subject} onOpen={onOpenInvite} />}
      {(value.html || value.text) && (
        <MessageBoundary text={value.text}>
          <MailBody
            html={value.html}
            text={value.text}
            dark={dark}
            inline={inline}
            accountId={accountId}
            threadId={threadId}
            messageId={messageId}
            bind={false}
          />
        </MessageBoundary>
      )}
    </section>
  )
}

// The screen's pixel density (devicePixelRatio: the display's scale times the window's zoom),
// followed as it changes (zoom, a move to another display).
function useDensity() {
  const [density, setDensity] = useState(() => (typeof devicePixelRatio === 'number' && devicePixelRatio > 0 ? devicePixelRatio : 1))
  useEffect(() => {
    if (typeof matchMedia !== 'function') return
    let query: MediaQueryList | null = null
    const changed = () => {
      setDensity(devicePixelRatio)
      watch()
    }
    const watch = () => {
      query?.removeEventListener('change', changed)
      query = matchMedia(`(resolution: ${devicePixelRatio}dppx)`)
      query.addEventListener('change', changed)
    }
    watch()
    return () => query?.removeEventListener('change', changed)
  }, [])
  return density
}

type Fit = { height: number; zoom: number; mode: 'wide' | 'scroll' | null }
// The height of a frame whose body scrolls in it (one taller than a frame may be, or one that
// couldn't be measured); the measuring window lays such a body out in a frame of this height too.
const SCROLL_HEIGHT = 640
// The dark reader's colours, as measuring computed them for a body at a width (null when it
// couldn't), and the backgrounds naming remote images it found at the latest width.
// `hints`: the images answered when they were measured (the words a loaded picture covers keep
// their sender's colours; a picture that won't load leaves them to be adapted).
type Colored = { key: string; width: number; hints: string; colors: MeasuredColors | null }
type Painted = { key: string; paints: MeasuredPaints }
// The document, width and background answers (`hints`) a pass measured.
type Pass = { html: string; width: number; hints: string }
const NO_PAINTS: MeasuredPaints = []
const NO_URLS: string[] = []
const NO_IMAGES: RemoteImages = {}
// How long measuring waits after the document changed (images arrived) before it measures again,
// so answers that land together share one pass.
const COALESCE = 40

// What the bodies opened last were shown with: main's answer for their remote images, the images
// measuring found drawn, and the colours, CSS images, fitted layout and pass of the body as last
// shown (its theme, its quote open or folded). Reopening a body shows it from these at once, its
// images included, and asks again only for what may still change. Bounded by count and by the
// bytes of the images and documents held: the last four bodies, 16 MB in all.
type Kept = {
  images: RemoteImages
  seen: string[]
  colored: Colored | null
  painted: Painted | null
  fit: (Fit & { key: string }) | null
  pass: (Pass & { key: string }) | null
}
export const KEPT_BODIES = 4
export const KEPT_BYTES = 16 * 1024 * 1024
const kept = new Map<string, Kept & { bytes: number }>()
function keep(body: string, value: Kept) {
  let bytes = body.length + (value.pass?.html.length ?? 0)
  for (const image of Object.values(value.images)) if (image.status === 'loaded') bytes += image.src.length
  kept.delete(body)
  kept.set(body, { ...value, bytes })
  let total = 0
  for (const entry of kept.values()) total += entry.bytes
  for (const [key, entry] of kept) {
    if (kept.size === 1 || (kept.size <= KEPT_BODIES && total <= KEPT_BYTES)) break
    kept.delete(key)
    total -= entry.bytes
  }
}

// The remote images a shown body names, from main, which reads them from the message it holds and
// fetches only those it finds there. What main's cache already holds is asked for as soon as the
// body shows, with no request leaving this computer, so a body opened before paints its images
// without waiting for measuring or the network; the rest only once measuring finds them drawn,
// never ahead. Asked again when the computer comes back online, and a few times later while any
// may still load (offline, a timeout), until the body closes.
const RETRY = [15000, 30000, 60000, 120000, 300000]
// An answer that won't change: loaded, or refused for good.
const settled = (image: RemoteView | undefined) => !!image && (image.status !== 'failed' || !image.retry)
function useRemoteImages(
  urls: string[],
  candidates: string[],
  body: string,
  initial: RemoteImages,
  accountId: string,
  threadId: string,
  messageId: string
) {
  // What main answered for this body, kept while more is asked for, so images already shown don't
  // blink back to their placeholders.
  const [state, setState] = useState<{ body: string; images: RemoteImages } | null>(null)
  const images = state?.body === body ? state.images : initial
  const latest = useRef(images)
  latest.current = images
  const answered = (next: RemoteImages) =>
    setState((previous) => {
      const merged = { ...(previous?.body === body ? previous.images : initial) }
      // An image that loaded stays, whatever a later answer says.
      for (const [url, image] of Object.entries(next)) if (merged[url]?.status !== 'loaded') merged[url] = image
      return { body, images: merged }
    })
  const known = candidates.join('\n')
  useEffect(() => {
    const asked = candidates.filter((url) => !settled(latest.current[url])).slice(0, 300)
    if (!asked.length) return
    let active = true
    void window.volplane
      .remoteImages({ accountId, threadId, messageId, urls: asked, cached: true })
      .then((result) => remoteViews(result.images))
      .then((views) => {
        if (active && Object.keys(views).length) answered(views)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [known, body])
  const key = urls.join('\n')
  useEffect(() => {
    if (!urls.length) return
    let active = true,
      attempt = 0,
      // Whether any image may still load: only then does coming back online ask again.
      waiting = false,
      timer: ReturnType<typeof setTimeout> | undefined
    const load = async () => {
      clearTimeout(timer)
      const asked = urls.filter((url) => !settled(latest.current[url]))
      let retry = false
      if (asked.length)
        try {
          const result = await window.volplane.remoteImages({ accountId, threadId, messageId, urls: asked })
          const views = await remoteViews(result.images)
          if (!active) return
          retry = Object.values(views).some((image) => image.status === 'failed' && image.retry)
          answered(views)
        } catch {
          if (!active) return
          retry = true
        }
      waiting = retry
      if (retry && attempt < RETRY.length) timer = setTimeout(() => void load(), RETRY[attempt++])
    }
    void load()
    const online = () => {
      if (waiting) void load()
    }
    window.addEventListener('online', online)
    return () => {
      active = false
      clearTimeout(timer)
      window.removeEventListener('online', online)
    }
  }, [key, body])
  // Loaded images measuring found painting 2×2 or less at their own size: trackers, shown no more
  // in this body. A decision of this message's layout, so it stays with this body (another message
  // naming the same image decides for itself); one whose own bytes are a pixel main refuses for all.
  const discard = (found: string[]) => {
    const fresh = found.filter((url) => latest.current[url]?.status === 'loaded')
    if (!fresh.length) return
    setState((previous) => {
      const merged = { ...(previous?.body === body ? previous.images : initial) }
      for (const url of fresh) merged[url] = { status: 'blocked' }
      return { body, images: merged }
    })
  }
  return { images, discard }
}

// One message's body (or a whole conversation) that failed to render shows a line saying so, and
// the message's plain text where it has one, instead of taking the window with it.
// A new `reset` (another conversation) tries again, without remounting what it holds.
export class MessageBoundary extends Component<
  { children: ReactNode; text?: string; line?: string; reset?: string },
  { failed: boolean; reset: string | undefined }
> {
  override state = { failed: false, reset: this.props.reset }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  static getDerivedStateFromProps(props: { reset?: string }, state: { failed: boolean; reset: string | undefined }) {
    return props.reset === state.reset ? null : { failed: false, reset: props.reset }
  }
  override render() {
    if (!this.state.failed) return this.props.children
    return (
      <div className="message-failed">
        <p className="message-notice">{this.props.line ?? 'This message couldn’t be displayed.'}</p>
        {this.props.text?.trim() && <pre className="message-failed-text">{this.props.text}</pre>}
      </div>
    )
  }
}

// Chromium puts the window's sandboxed message frames in a renderer process of their own, shared by
// all of them while any is alive. A reader that replaces its only frame (another conversation, a new
// document) leaves that process without a frame for a moment, so it starts shutting down and the
// next frame gets a new one, about 100 MB each, which linger after their frames are gone: 20
// conversations opened in a row made 28 processes and 3.8 GB. This empty frame, sandboxed exactly as
// mail is and loading nothing, keeps that one process alive, so every message frame goes on sharing
// it: 6 processes and 1.7 GB for the same 20. It is made with the first message frame (so a window
// that shows no mail keeps no such process: 81 MB) and kept while any message frame is drawn and for
// a minute after the last one went, so changing views or conversations never lets the process go.
// The isolation is unchanged: mail frames stay out of the window's process, opaque, script-free and
// under the deny-all CSP.
const ANCHOR_DOCUMENT = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'"></head><body></body></html>`
export const ANCHOR_KEEP = 60000
const messageFrames = { count: 0, lastAt: 0, listeners: new Set<() => void>() }
const framesChanged = () => messageFrames.listeners.forEach((listener) => listener())
// A message body's frame drawn (MailBody, while it isn't released); the returned function, gone.
function frameDrawn() {
  messageFrames.count++
  framesChanged()
  return () => {
    messageFrames.count--
    messageFrames.lastAt = Date.now()
    framesChanged()
  }
}
export function FrameAnchor() {
  const [, changed] = useState(0)
  useEffect(() => {
    const listener = () => changed((value) => value + 1)
    messageFrames.listeners.add(listener)
    return () => {
      messageFrames.listeners.delete(listener)
    }
  }, [])
  const left = messageFrames.count > 0 ? Infinity : messageFrames.lastAt ? messageFrames.lastAt + ANCHOR_KEEP - Date.now() : 0
  useEffect(() => {
    if (left <= 0 || left === Infinity) return
    const timer = setTimeout(() => changed((value) => value + 1), left)
    return () => clearTimeout(timer)
  })
  if (left <= 0) return null
  return <iframe className="frame-anchor" sandbox={READER_SANDBOX} srcDoc={ANCHOR_DOCUMENT} title="" aria-hidden tabIndex={-1} hidden />
}

// A message body far from the reader's view (more than two screens away) for a while gives up its
// frame (its document, decoded images and layout) and keeps only its height; it is drawn again from
// what the reader keeps before it comes into view. Without IntersectionObserver every body stays.
const NEAR_MARGIN = '200% 0px'
const RELEASE_MS = 10000
function useNearScreen(place: RefObject<HTMLElement | null>) {
  const [near, setNear] = useState(true)
  useEffect(() => {
    // The element around the body (the message's), which spans all of it.
    const element = place.current?.parentElement
    if (!element || typeof IntersectionObserver !== 'function') return
    let timer: ReturnType<typeof setTimeout> | undefined
    // Measured against the conversation's own scroller, so the margin reaches past its edges.
    const root = element.closest('.reader-scroll')
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.at(-1)?.isIntersecting ?? true
        clearTimeout(timer)
        if (visible) setNear(true)
        else timer = setTimeout(() => setNear(false), RELEASE_MS)
      },
      { root, rootMargin: NEAR_MARGIN }
    )
    observer.observe(element)
    return () => {
      clearTimeout(timer)
      observer.disconnect()
    }
  }, [])
  return near
}

// Until main says this window may prepare the body (verdicts.ts) nothing of it is read: the message
// shows no body yet, its place kept as an unmeasured body's is (no frame, no line saying so). Then
// the body is built and measured as any other; one main calls heavy shows as its text.
type BodyProps = Parameters<typeof PreparedBody>[0]
function MailBody(props: BodyProps) {
  const verdict = useVerdicts(props.html)
  if (verdict === 'pending') return <div className="mail-body" data-probing="" style={{ height: 120 }} />
  // A body shown as text while main couldn't answer is built again, whole, once it has.
  return <PreparedBody key={verdict} {...props} />
}

// The longest a new body waits, unseen, for its measured height before it shows anyway.
const REVEAL_MS = 600
function PreparedBody({
  html,
  text,
  dark,
  inline,
  accountId,
  threadId,
  messageId,
  bind
}: {
  html: string
  text: string
  dark: boolean
  inline: Record<string, InlinePart>
  accountId: string
  threadId: string
  messageId: string
  // Whether the frame offers Quote in reply for the message: never for a draft (it isn't a
  // quote source) or a forwarded body (the message's own body has that binding).
  bind: boolean
}) {
  const scale = Number.parseFloat(document.documentElement.style.fontSize || '14') / 14 || 1
  const [quoted, setQuoted] = useState(false)
  const fold = useMemo(() => foldQuote(html, text), [html, text])
  const shown = quoted ? { html, text } : fold
  // The screen's pixel density (its scale times the window's zoom): what a mail's resolution rules
  // and image-sets answer to, so the body is built (its images numbered), measured and coloured
  // again when it changes.
  const density = useDensity()
  const template = useMemo(() => readerTemplate(shown.html, shown.text, dark), [shown.html, shown.text, dark, density])
  // This body of this message (a forwarded message's has its own), and what it was last shown with.
  const body = useMemo(() => `${JSON.stringify([accountId, threadId, messageId])}\u0000${html}\u0000${text}`, [accountId, threadId, messageId, html, text])
  const remembered = useMemo(() => kept.get(body), [body])
  // The body as shown: its theme, density and whether the quote is open.
  const colorKey = useMemo(
    () => `${dark ? 'd' : 'l'}\u0000${density}\u0000${shown.html}\u0000${shown.html ? '' : shown.text}`,
    [dark, density, shown.html, shown.text]
  )
  // The remote images measuring found drawn, at any width and whether the quote was open, less
  // those a part of the message carries: each is asked for from when it is first seen.
  const [seen, setSeen] = useState<{ body: string; urls: string[] } | null>(null)
  const seenUrls = seen?.body === body ? seen.urls : (remembered?.seen ?? NO_URLS)
  const owned = Object.keys(inline).join('\n')
  const parts = useMemo(() => new Set(owned ? owned.split('\n') : []), [owned])
  const urls = useMemo(() => seenUrls.filter((url) => !parts.has(url)), [seenUrls, parts])
  const candidates = useMemo(() => template.images.filter((url) => url && !parts.has(url)), [template.images, parts])
  const { images: remote, discard } = useRemoteImages(urls, candidates, body, remembered?.images ?? NO_IMAGES, accountId, threadId, messageId)
  const [measuredColors, setMeasuredColors] = useState<Colored | null>(null)
  const colored =
    measuredColors?.key === colorKey ? measuredColors : remembered?.colored?.key === colorKey ? remembered.colored : null
  const colors = colored?.colors ?? null
  const [painted, setPainted] = useState<Painted | null>(null)
  const paintedNow = painted?.key === colorKey ? painted : remembered?.painted?.key === colorKey ? remembered.painted : null
  const paints = paintedNow?.paints ?? NO_PAINTS
  // What measuring is told of the images answered: each loaded one's natural size (a picture sized
  // by its own is placed by it), and the backgrounds that won't paint (refused, discarded, SVG).
  const hints = useMemo(() => {
    const backgrounds = new Set(paints.flatMap((paint) => paint.layers.flatMap((layer) => (typeof layer === 'number' ? [layer] : Array.isArray(layer) ? [layer[0]] : []))))
    const sizes: [number, number, number][] = [],
      refused: number[] = []
    template.images.forEach((url, number) => {
      const view = remote[url]
      const known = view?.status === 'loaded' && !!view.width && !!view.height
      if (known) sizes.push([number, Math.max(1, Math.round(view.width!)), Math.max(1, Math.round(view.height!))])
      if (backgrounds.has(number) && (view?.status === 'loaded' ? view.svg || !known : settled(view))) refused.push(number)
    })
    return { sizes, refused, key: JSON.stringify([sizes, refused]) }
  }, [paints, remote, template.images])
  const documents = useMemo(
    () => readerDocuments(shown.html, shown.text, dark, inline, scale, remote, colors, paints),
    [shown.html, shown.text, dark, inline, scale, remote, colors, paints, density]
  )
  const [error, setError] = useState<string | null>(null)
  const [binding, setBinding] = useState<{ token: string; name: string } | null>(null)
  const [fit, setFit] = useState<Fit | null>(() =>
    remembered?.fit?.key === colorKey ? { height: remembered.fit.height, zoom: remembered.fit.zoom, mode: remembered.fit.mode } : null
  )
  const [pass, setPass] = useState<(Pass & { key: string }) | null>(() => remembered?.pass ?? null)
  // The body shows once its measured height is known (at once for one shown before), so the
  // conversation appears whole instead of a frame that jumps to its height; never later than
  // `REVEAL_MS`, whatever measuring does.
  const [revealed, setRevealed] = useState(() => !!fit)
  useEffect(() => {
    if (revealed) return
    if (fit) {
      setRevealed(true)
      return
    }
    const timer = setTimeout(() => setRevealed(true), REVEAL_MS)
    return () => clearTimeout(timer)
  }, [fit, revealed])
  const frame = useRef<HTMLIFrameElement>(null)
  const standIn = useRef<HTMLDivElement>(null)
  // The body's box: its frame, or the stand-in while the frame is released.
  const box = { get current(): HTMLElement | null { return frame.current ?? standIn.current } }
  const place = useRef<HTMLSpanElement>(null)
  const near = useNearScreen(place)
  // While its frame is drawn, the window keeps the frame anchor (FrameAnchor).
  useEffect(() => (near ? frameDrawn() : undefined), [near])
  // One binding for the message's body, whichever of its documents the frame shows: main checks
  // the message itself when the menu opens, so images arriving or colours being applied don't
  // bind (and replace the frame) again.
  useEffect(() => {
    if (!bind) return
    let cancelled = false,
      token: string | undefined
    setBinding(null)
    void window.volplane
      .bindReader({ accountId, threadId, messageId })
      .then((value) => {
        token = value.token
        if (cancelled) void window.volplane.releaseReader({ token }).catch(() => {})
        else setBinding(value)
      })
      .catch((error) => {
        if (!cancelled) setError(errorMessage(error))
      })
    return () => {
      cancelled = true
      if (token) void window.volplane.releaseReader({ token }).catch(() => {})
    }
  }, [accountId, threadId, messageId, html, text, bind])
  useEffect(() => {
    keep(body, {
      images: remote,
      seen: seenUrls,
      colored,
      painted: paintedNow,
      fit: fit && { ...fit, key: colorKey },
      pass
    })
  }, [body, remote, seenUrls, colored, paintedNow, fit, pass, colorKey])
  // What the measuring passes read: the latest document and what it was built from.
  const inputs = useRef({ html: documents.measured, layer: documents.layer, key: colorKey, dark, scale, body, colored, paintedNow, seenUrls, template, hints, discard })
  inputs.current = { html: documents.measured, layer: documents.layer, key: colorKey, dark, scale, body, colored, paintedNow, seenUrls, template, hints, discard }
  const measurer = useRef<((delay: number) => void) | null>(null)
  // One pass measures the document the frame shows (the same body, its colours aside) at the frame's
  // own width (the body's padding is not the mail's): in the dark theme its colours, when none were
  // measured at that width (a mail's own media queries may change them), with the remote images
  // and CSS images Chromium draws and the fitted height, so images are asked for and colours applied
  // together. It measures again only when the document changes (images arrived) or the width does
  // (a resized window, a panel opening beside the reader); changes that come while a pass runs, or
  // close together, share one pass. A pass that fails asks for no image, and in the dark theme the
  // frame keeps the plain treatment.
  useEffect(() => {
    // The frame is replaced with each document; the element around it stays and resizes with it.
    const element = place.current?.parentElement
    if (!element) return
    let disposed = false,
      running = false,
      again = false,
      timer: ReturnType<typeof setTimeout> | undefined,
      last = pass ? { ...pass } : { html: '', width: 0, key: '', hints: '' },
      // The body and width colours were last measured for, known here before the window renders
      // them.
      colouredAt = inputs.current.colored ? { key: inputs.current.colored.key, width: inputs.current.colored.width, hints: inputs.current.colored.hints } : null
    // The frame's width (its viewport's, whatever its own scrollbar takes: a body that scrolls in it
    // is measured with that scrollbar in place, so media rules see the same width).
    let scrolls = false,
      measuredScrolling = false
    // Read from the frame, or the stand-in that keeps its place while it is released (the same
    // box), so a body scrolled far away is still measured at the width it will come back at.
    const width = () => Math.round(box.current?.clientWidth ?? 0)
    const measured = (now: typeof inputs.current, at: number, forColors: boolean, value: Result<'measureMessage'>) => {
      if (forColors) colouredAt = { key: now.key, width: at, hints: now.hints.key }
      if (forColors)
        setMeasuredColors((previous) =>
          previous?.key === now.key && previous.width === at && previous.hints === now.hints.key && JSON.stringify(previous.colors) === JSON.stringify(value.colors)
            ? previous
            : { key: now.key, width: at, hints: now.hints.key, colors: value.colors }
        )
      // The backgrounds this pass found replace those of earlier ones (another width's media rules
      // may name other images, or none); a pass cut short adds to them.
      setPainted((previous) => {
        const base = previous?.key === now.key ? previous : now.paintedNow
        const kept = value.partial ? new Map((base?.paints ?? []).map((paint) => [paint.id, paint])) : new Map<number, MeasuredPaints[number]>()
        for (const paint of value.paints) kept.set(paint.id, paint)
        const paints = [...kept.values()].slice(0, 2000)
        if (base && JSON.stringify(base.paints) === JSON.stringify(paints)) return base === previous ? previous : base
        return paints.length || base ? { key: now.key, paints } : previous
      })
      const images = now.template.images
      const found = value.images.flatMap((number) => (images[number] ? [images[number]] : []))
      if (found.length)
        setSeen((previous) => {
          const known = previous?.body === now.body ? previous.urls : now.seenUrls
          const added = found.filter((url) => !known.includes(url))
          return added.length || previous?.body !== now.body ? { body: now.body, urls: [...known, ...added].slice(0, 300) } : previous
        })
      setPass({ html: now.html, width: at, key: now.key, hints: now.hints.key })
      const trackers = value.trackers.flatMap((number) => (images[number] ? [images[number]] : []))
      if (trackers.length) now.discard(trackers)
      // Whether the body scrolls in its frame: measuring has already laid it out so (its scrollbar
      // in place) for what it reported, and later passes start from it.
      scrolls = measuredScrolling = value.scroll
      const zoom = readerZoom(now.scale) * (value.fit ?? 1)
      if (value.scroll) return scrolling(zoom)
      // A width that changed meanwhile has its own pass coming.
      if (at !== width()) return
      else
        setFit((current) =>
          current && current.height === value.height && current.zoom === zoom && current.mode === (value.wide ? 'wide' : null)
            ? current
            : { height: value.height, zoom, mode: value.wide ? 'wide' : null }
        )
    }
    // A body that couldn't be measured, or is taller than a frame may be, scrolls inside its frame
    // rather than being cut off.
    const scrolling = (zoom: number) =>
      setFit((current) =>
        current?.mode === 'scroll' && current.zoom === zoom && current.height === SCROLL_HEIGHT ? current : { height: SCROLL_HEIGHT, zoom, mode: 'scroll' }
      )
    const run = () => {
      timer = undefined
      if (disposed) return
      if (running) {
        again = true
        return
      }
      const at = width(),
        now = inputs.current
      if (at < 160 || (now.html === last.html && now.key === last.key && at === last.width && now.hints.key === last.hints && scrolls === measuredScrolling)) return
      // Colours again for a new width (a mail's media rules), and once images are answered (their
      // sizes, the pictures words lie over, those that won't load).
      const hinted = now.hints.key
      const forColors =
        now.dark &&
        !(now.colored?.width === at && now.colored.hints === hinted) &&
        !(colouredAt?.key === now.key && colouredAt.width === at && colouredAt.hints === hinted)
      last = { html: now.html, width: at, key: now.key, hints: now.hints.key }
      measuredScrolling = scrolls
      running = true
      void window.volplane
        .measureMessage({
          html: now.html,
          width: at,
          dark: now.dark,
          colors: forColors,
          declared: now.template.declared,
          sizes: now.hints.sizes,
          refused: now.hints.refused,
          ...(scrolls ? { scroll: true } : {}),
          // The layer name of the very document measured: a template built again (its cache let it
          // go) names its layer anew.
          layout: { account: accountId, message: messageId, layer: now.layer }
        })
        .then(
          (value) => {
            if (!disposed) measured(now, at, forColors, value)
          },
          () => {
            if (disposed) return
            if (forColors) {
              colouredAt = { key: now.key, width: at, hints: hinted }
              setMeasuredColors({ key: now.key, width: at, hints: hinted, colors: null })
            }
            if (at === width()) scrolling(readerZoom(now.scale))
          }
        )
        .finally(() => {
          running = false
          // What changed meanwhile is measured once the window has rendered this pass's answer.
          if (again && !disposed) {
            again = false
            measurer.current?.(COALESCE)
          }
        })
    }
    // A new body (another theme, the quote opened) is measured at once; the same body again (its
    // images arrived) after a moment, so answers landing together share the pass.
    measurer.current = (delay) => {
      if (running) {
        again = true
        return
      }
      clearTimeout(timer)
      timer = setTimeout(run, inputs.current.key === last.key ? delay : 0)
    }
    run()
    const observer = new ResizeObserver(() => measurer.current?.(120))
    observer.observe(element)
    return () => {
      disposed = true
      clearTimeout(timer)
      observer.disconnect()
      measurer.current = null
    }
  }, [])
  useEffect(() => {
    measurer.current?.(COALESCE)
  }, [documents.measured, hints.key, colorKey])
  // A frame drawn again after it was released is measured again, whatever changed meanwhile.
  useEffect(() => {
    if (near) measurer.current?.(COALESCE)
  }, [near])
  const source = fit
    ? fittedDocument(documents.shown, fit.zoom, fit.mode)
    : documents.shown
  // Main blocks navigation in subframes, which a new srcdoc on a loaded frame is, and the frame
  // can then stay blank; each document gets a frame of its own instead.
  const version = useRef({ source, count: 0 })
  if (version.current.source !== source) version.current = { source, count: version.current.count + 1 }
  return (
    <>
      <span ref={place} hidden />
      {near ? (
      <iframe
        ref={frame}
        title="Message body"
        key={`${binding?.token || 'unbound'}:${version.current.count}`}
        name={binding?.name || READER_FRAME_NAME}
        sandbox={READER_SANDBOX}
        referrerPolicy="no-referrer"
        srcDoc={source}
        scrolling={fit?.mode ? 'auto' : 'no'}
        className="mail-body"
        data-mode={documents.mode}
        data-revealed={revealed || undefined}
        // The frame's colour scheme matches its document's, so the frame stays transparent over
        // the message card instead of painting a backdrop of its own.
        style={{ height: fit?.height ?? 120, colorScheme: dark ? 'dark' : 'light' }}
      />
      ) : (
        // Far off screen: the frame's document and images are let go, its height kept.
        <div ref={standIn} className="mail-body" data-released="" data-revealed="" style={{ height: fit?.height ?? 120 }} />
      )}
      {fold.folded && (
        <button
          type="button"
          className="quote-toggle"
          aria-expanded={quoted}
          aria-label={quoted ? 'Hide quoted text' : 'Show quoted text'}
          {...tip(quoted ? 'Hide quoted text' : 'Show quoted text')}
          onClick={() => setQuoted((value) => !value)}
        >
          •••
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </>
  )
}

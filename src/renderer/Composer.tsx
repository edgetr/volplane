import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent
} from 'react'
import type { WriteAction } from '../shared/ai'
import { EditorContent, useEditor, Node, createDocument, mergeAttributes } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import type { Node as PmNode } from '@tiptap/pm/model'
import * as Dialog from '@radix-ui/react-dialog'
import {
  normalizeRecipients,
  parseDraftAddresses,
  type DraftFields,
  type DraftView
} from '../shared/drafts'
import { type Status } from '../shared/contracts'
import { composerCommands, type UiCommand } from '../shared/commands'
import { Outbox } from './Delivery'
import { SchedulePicker, DraftTimer } from './Schedules'
import { variableNames, type WorkflowContent } from '../shared/workflow'
import { thisDevice } from '../shared/platform'
import {
  CloseIcon,
  ComposeIcon,
  MoreIcon,
  PaperclipIcon,
  PopoutIcon,
  SnippetIcon,
  TrashIcon
} from './icons'
import { AiMeta, generate, liveRequest, type Ai } from './Ai'
import { AiDraft } from './ai-text'
import { IconButton, Kbd, Menu, MenuItem, tip } from './ui'
import { escapeFor, focusHeld } from './layers'
import { safeHtml, safePasted } from './safe-html'
import { copied, handDraft, pasted } from './paste'
import { pasteFollowUps } from './sayzen'
import { EditorHtml, openEditor } from './verdicts'
import { paragraphs, withLeadingText } from './draft-text'

export const InlineImage = Node.create({
  name: 'inlineImage',
  group: 'inline',
  inline: true,
  atom: true,
  addAttributes: () => ({ src: { default: '' }, alt: { default: 'Inline image' } }),
  parseHTML: () => [{ tag: 'img[src^="cid:"]' }],
  renderHTML: ({ HTMLAttributes }) => ['img', mergeAttributes(HTMLAttributes)],
  addNodeView:
    () =>
    ({ node }) => {
      const dom = document.createElement('span')
      dom.className = 'compose-inline-image'
      dom.textContent = node.attrs.alt || 'Inline image'
      return { dom }
    }
})

// The editor writes line breaks as <br>. Preserve spaces in its saved paragraphs
// and list items, or a save can collapse them and add an undo step. Keep normal
// HTML whitespace handling for indented source mail and its folded lines.
const draftParsing = (html: string) => ({ preserveWhitespace: !/[\r\n]/.test(html) })

// Line breaks inside a paragraph are real lines in the text form.
const plainText = (node: PmNode) =>
  node.textBetween(0, node.content.size, '\n', (leaf) => (leaf.type.name === 'hardBreak' ? '\n' : ''))
// One "> " per quote level, one quoted line per original line.
function quoteLines(node: PmNode): string[] {
  const lines: string[] = []
  node.forEach((child) =>
    lines.push(...(child.type.name === 'blockquote' ? quoteLines(child) : plainText(child).split('\n')))
  )
  return lines.map((line) => `> ${line}`)
}
// Two bodies are the same document when their blocks are. Empty paragraphs at the end don't count:
// the editor adds one below a closing quote as soon as the caret moves, and they hold no writing.
// `loose` (a reply) leaves out every paragraph with nothing but spaces and line breaks in it, so a
// reply whose writing was typed and deleted again is the same as before.
function sameBlocks(a: PmNode, b: PmNode, loose = false) {
  const blank = (node: PmNode) => {
    if (node.type.name !== 'paragraph' || node.textContent.trim()) return false
    let only = true
    node.forEach((child) => {
      if (!child.isText && child.type.name !== 'hardBreak') only = false
    })
    return only
  }
  const blocks = (doc: PmNode) => {
    const list: PmNode[] = []
    doc.forEach((node) => {
      if (!loose || !blank(node)) list.push(node)
    })
    while (list.at(-1)?.type.name === 'paragraph' && !list.at(-1)!.content.size) list.pop()
    return list
  }
  const left = blocks(a),
    right = blocks(b)
  return left.length === right.length && left.every((node, i) => node.eq(right[i]!))
}
const fileList = (fields: DraftFields) =>
  JSON.stringify(
    fields.attachments.map((file) => [
      file.id,
      file.sha256,
      file.contentId ?? null,
      file.contentDisposition ?? null
    ])
  )
const writeActions: [WriteAction, string][] = [
  ['draft', 'Write with AI…'],
  ['rewrite', 'Rewrite'],
  ['shorten', 'Shorten'],
  ['formal', 'More formal'],
  ['friendly', 'Friendlier'],
  ['translate', 'Translate…']
]
// Messages are shown as written; anything that is not a sentence (a validation dump) is not.
const failure = (e: unknown) =>
  e instanceof Error && e.message && !/^\s*[[{]/.test(e.message)
    ? e.message
    : 'Draft could not be saved.'
// Separators at the end of what was typed so far.
const trailing = /[\s,;]+$/
// An empty entry, or a separator the user just typed (or a suggestion added), is no recipient:
// every save drops them.
const validRecipients = (value: string) => {
  try {
    parseDraftAddresses(normalizeRecipients(value))
    return true
  } catch {
    return false
  }
}
const recipientIds = ['to', 'cc', 'bcc'] as const
const withRecipients = (fields: DraftFields): DraftFields => ({
  ...fields,
  to: normalizeRecipients(fields.to),
  cc: normalizeRecipients(fields.cc),
  bcc: normalizeRecipients(fields.bcc)
})
// Recipient fields are one line: pasted line breaks separate addresses, other control
// characters become spaces, so a header never holds a line break.
export const recipientText = (value: string) =>
  value.replace(/\s*[\r\n]+\s*/g, ', ').replace(/[\x00-\x1f\x7f]/g, ' ')
// Where the address being typed starts: after the last separator outside quotes and <>.
export function lastRecipientStart(value: string) {
  let quoted = false,
    angle = false,
    start = 0
  for (let i = 0; i < value.length; i++) {
    const char = value[i]
    if (char === '\\' && quoted) i++
    else if (char === '"') quoted = !quoted
    else if (!quoted && char === '<') angle = true
    else if (!quoted && char === '>') angle = false
    else if (!quoted && !angle && (char === ',' || char === ';')) start = i + 1
  }
  return start
}
const person = (value: string) => {
  try {
    return parseDraftAddresses(value)[0]
  } catch {
    return undefined
  }
}
type RecipientId = 'to' | 'cc' | 'bcc'
const recipientLabel = { to: 'To', cc: 'Cc', bcc: 'Bcc' } as const
export function Composer({
  initial,
  status,
  popup,
  onClose,
  onCommands,
  ai,
  insert,
  takeText,
  fresh = false,
  made,
  docked = false,
  onDiscard,
  onError,
  closeRef,
  sendHint = false,
  onSendHint
}: {
  initial: DraftView
  status: Status
  popup: boolean
  onClose: () => void
  onCommands?: (commands: UiCommand[]) => void
  ai?: Ai
  insert?: { id: number; text: string } | null
  // Text typed into the docked reply field before this draft existed.
  takeText?: () => string
  // `initial` is the draft as it was just made for this composer: closing it unchanged discards it.
  // Once this turns false, or anything in the draft changes, it is never fresh again here.
  fresh?: boolean
  // A reply draft the reply box made earlier and opens again, as it was made then: closed as it
  // was then, it is discarded like a fresh one.
  made?: DraftView
  // A reply docked at the bottom of its conversation. It closes as Close does once that
  // conversation leaves the screen, which takes this composer away.
  docked?: boolean
  // Takes over discarding a draft with something in it, so the window can offer Undo first.
  onDiscard?: (draft: DraftView) => void
  // What went wrong closing a docked reply after it left the screen, for the window to show.
  onError?: (message: string) => void
  // Closes this composer as Close does, resolving true once it closed, false if it stayed open.
  closeRef?: { current: (() => Promise<boolean>) | null }
  // The first send after the welcome says Undo works while it counts down, once.
  sendHint?: boolean
  onSendHint?: () => void
}) {
  const [hinted, setHinted] = useState(false)
  const closed = useRef(false)
  const finish = () => {
    if (closed.current) return
    closed.current = true
    onClose()
  }
  const root = useRef<HTMLElement>(null)
  const mounted = useRef(true)
  const [draft, setDraft] = useState(initial)
  const locked = !!draft.sendId || draft.state === 'sent'
  // The draft as it was made for this composer, or for the reply it opens again; otherwise as this
  // composer opened it.
  const start = useRef(fresh || !made ? initial : made)
  const canonical = useRef(initial)
  const [fields, setFields] = useState<DraftFields>(initial.fields)
  const edit = useRef(initial.fields)
  const dirty = useRef(false)
  const editBase = useRef(initial.revision)
  const serial = useRef(0)
  const [saving, setSaving] = useState(false)
  const [remoteBusy, setRemoteBusy] = useState(false)
  const [closing, setClosing] = useState(false)
  const closingRef = useRef(false)
  const closeToken = useRef<string | null>(null)
  const closeGeneration = useRef(0)
  const [error, setError] = useState<string | null>(null)
  const [showCc, setShowCc] = useState(!!initial.fields.cc)
  const [showBcc, setShowBcc] = useState(!!initial.fields.bcc)
  const [link, setLink] = useState<string | null>(null)
  const [linkError, setLinkError] = useState<string | null>(null)
  const [discard, setDiscard] = useState(false)
  const [sendLater, setSendLater] = useState(false)
  const discardTrigger = useRef<HTMLButtonElement | null>(null)
  const [showRecoveries, setShowRecoveries] = useState(false)
  // Cached contacts matching the address being typed; `active` is the highlighted one, if any.
  const [suggest, setSuggest] = useState<{
    field: RecipientId
    values: string[]
    active: number
  } | null>(null)
  const lookup = useRef(0)
  // A field the user committed with Enter shows its validation before it loses focus.
  const [committed, setCommitted] = useState<Partial<Record<RecipientId, boolean>>>({})
  const [libraryOpen, setLibraryOpen] = useState(false)
  const [library, setLibrary] = useState<WorkflowContent[]>([])
  const [picked, setPicked] = useState<WorkflowContent | null>(null)
  const [variables, setVariables] = useState<Record<string, string>>({})
  const [saveKind, setSaveKind] = useState<'snippet' | 'signature' | null>(null)
  const [contentTitle, setContentTitle] = useState('')
  const [libraryError, setLibraryError] = useState('')
  const [aiPrompt, setAiPrompt] = useState<{ action: 'draft' | 'translate'; text: string } | null>(
    null
  )
  const [aiRun, setAiRun] = useState<{ id: string; serial: number } | null>(null)
  const [aiError, setAiError] = useState<string | null>(null)
  // First line of the inserted signature, plus its whole text for single-paragraph (line-break) signatures.
  const [signature, setSignature] = useState({ line: '', joined: '' })
  const signatureLine = signature.line
  useEffect(() => {
    const id = draft.signatureContentId
    if (!id) return setSignature({ line: '', joined: '' })
    let active = true
    void window.volplane
      .workflow({ accountId: draft.accountId })
      .then((state) => {
        const content = state.state.contents.find((value) => value.id === id)
        const lines = (content?.text ?? '').split('\n').map((value) => value.trim()).filter(Boolean)
        if (active) setSignature({ line: lines[0] ?? '', joined: lines.join('') })
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [draft.accountId, draft.signatureContentId])
  const seenInsert = useRef(insert?.id)
  const [editing, setEditing] = useState<Partial<Record<RecipientId, boolean>>>({})
  const [showSubject, setShowSubject] = useState(false)
  // Whether focus last sat in the message body or in a header field; ⌘K differs between them.
  const [inBody, setInBody] = useState(initial.mode !== 'new')
  // Focus moves to a field the moment it is shown, once it has rendered.
  const focusField = (id: string) =>
    requestAnimationFrame(() => document.getElementById(`${draft.id}-${id}`)?.focus())
  const [quoteFolded, setQuoteFolded] = useState(
    initial.mode === 'reply' || initial.mode === 'replyAll'
  )
  const saveLane = useRef<Promise<void>>(Promise.resolve())
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  // What this editor may prepare without asking (verdicts.ts): main hands a window draft HTML only
  // once its probe window has prepared it, or as its text when that was too slow
  // (src/main/draft-html.ts), and the editor's own document needs no asking.
  const own = useRef<EditorHtml | null>(null)
  if (!own.current) {
    own.current = new EditorHtml()
    handDraft(own.current, initial, true)
    if (made) handDraft(own.current, made, true)
  }
  const bodies = own.current
  useEffect(() => openEditor(bodies), [])
  openEditor(bodies)
  const pasteAsPlain = useRef(false)
  const initialHtml = safeHtml(initial.fields.html)
  const editor = useEditor({
    extensions: [
      InlineImage,
      StarterKit.configure({
        heading: false,
        codeBlock: false,
        horizontalRule: false,
        link: {
          openOnClick: false,
          autolink: false,
          defaultProtocol: 'https',
          protocols: ['https', 'http', 'mailto'],
          isAllowedUri: (url) => /^(https?:|mailto:)/i.test(url)
        }
      })
    ],
    content: initialHtml,
    parseOptions: draftParsing(initialHtml),
    editorProps: {
      attributes: { role: 'textbox', 'aria-label': 'Message body', class: 'compose-editor' },
      transformPastedHTML: safePasted,
      // ProseMirror exposes the plain-paste modifier here, before handlePaste.
      transformPastedText: (text, plain) => {
        pasteAsPlain.current = plain
        return text
      },
      handlePaste: (view, event, slice) =>
        pasteFollowUps(view, event.clipboardData, pasteAsPlain.current ? slice : null) ||
        pasted(view, event.clipboardData),
      handleDrop: (view, event) => pasted(view, (event as DragEvent).dataTransfer, event as DragEvent),
      handleDOMEvents: { copy: (_view, event) => copied(bodies, event), cut: (_view, event) => copied(bodies, event) }
    },
    onUpdate: ({ editor, transaction }) => {
      // Only an edit changes the draft. The editor's own tidying (the empty line it keeps after a
      // quote, added on the first focus or click) leaves it as it was: otherwise opening a reply
      // saved it at once and set aside a body main handed over meanwhile.
      if (!transaction.docChanged) return
      change({
        // The editor's own document, written out: nothing to ask main about.
        html: bodies.wrote(editor.getHTML()),
        // Quoted history stays marked in the text form, so plain drafts and AI can tell it apart.
        text: editor.getText({
          blockSeparator: '\n',
          textSerializers: { blockquote: ({ node }) => quoteLines(node).join('\n') }
        })
      })
    }
  })
  // The editor starts from the body this composer opened with. A copy main handed over before the
  // editor existed (a snippet or signature main put in, Gmail's copy) is put in once it does, unless
  // the user has typed since, so the next save never writes the older body back over it.
  useEffect(() => {
    if (!editor || dirty.current || canonical.current === initial) return
    const html = safeHtml(canonical.current.fields.html)
    const doc = createDocument(html, editor.schema, draftParsing(html))
    if (!doc.eq(editor.state.doc)) editor.commands.setContent(doc, { emitUpdate: false })
  }, [editor])
  // A new message starts at To; one a contact or a mailto link addressed starts at Subject, or at
  // the body when that is filled in too.
  useEffect(() => {
    requestAnimationFrame(() => {
      if (focusHeld()) return
      const { to, subject } = initial.fields
      document
        .querySelector<HTMLElement>(
          initial.mode !== 'new'
            ? '.compose-editor'
            : !to.trim()
              ? '[aria-label="To"]'
              : !subject.trim()
                ? `[id="${initial.id}-subject"]`
                : `.compose-editor, [data-plain="${initial.id}"]`
        )
        ?.focus({ preventScroll: docked })
    })
  }, [initial.id])
  const replace = (value: DraftView) => {
    if (value.version < canonical.current.version) return
    handDraft(bodies, value)
    // Kept also once unmounted: a docked reply leaving the screen discards its draft by the
    // revision its last save made.
    canonical.current = value
    if (!mounted.current) return
    setDraft(value)
    if (!dirty.current) {
      editBase.current = value.revision
      // A field still being typed in keeps the separator the stored copy goes without.
      const next = { ...value.fields }
      for (const id of recipientIds)
        if (normalizeRecipients(edit.current[id]) === next[id]) next[id] = edit.current[id]
      edit.current = next
      setFields(next)
      // The stored copy is usually this composer's own save coming back, which the editor already
      // shows: setting it again would add an undo step that changes nothing. A copy that differs
      // keeps the caret in place rather than at the end of the body.
      const html = safeHtml(value.fields.html)
      const doc = editor && createDocument(html, editor.schema, draftParsing(html))
      if (editor && doc && !doc.eq(editor.state.doc)) {
        const { from, to } = editor.state.selection
        editor
          .chain()
          .setContent(doc, { emitUpdate: false })
          .setTextSelection({ from, to })
          .run()
      }
      if (value.fields.cc) setShowCc(true)
      if (value.fields.bcc) setShowBcc(true)
    }
    if (value.state === 'discarded') finish()
  }
  const flush = () => {
    clearTimeout(timeout.current)
    const run = async () => {
      if (!dirty.current) return
      const captured = serial.current,
        requested = withRecipients(structuredClone(edit.current)),
        base = canonical.current,
        expectedRevision = editBase.current
      setSaving(true)
      setError(null)
      try {
        const saved = await window.volplane.saveDraft({
          accountId: base.accountId,
          id: base.id,
          revision: expectedRevision,
          fields: requested
        })
        if (serial.current === captured) dirty.current = false
        else if (saved.revision === expectedRevision + 1 && saved.state !== 'conflict')
          editBase.current = saved.revision
        replace(saved)
      } catch (e) {
        setError(failure(e))
        throw e
      } finally {
        setSaving(false)
      }
    }
    const result = saveLane.current.catch(() => {}).then(run)
    saveLane.current = result
    return result
  }
  function change(update: Partial<DraftFields>) {
    if (closingRef.current || canonical.current.sendId || canonical.current.state === 'sent') return
    if (!dirty.current) editBase.current = canonical.current.revision
    edit.current = { ...edit.current, ...update }
    dirty.current = true
    serial.current++
    setFields(edit.current)
    clearTimeout(timeout.current)
    timeout.current = setTimeout(() => void flush().catch(() => {}), 300)
  }
  const cancelLink = () => {
    setLink(null)
    editor?.commands.focus()
  }
  const cancelDiscard = () => {
    setDiscard(false)
    discardTrigger.current?.focus()
  }
  useEffect(
    () =>
      window.volplane.onDraft((value) => {
        if (value.id === initial.id) replace(value)
      }),
    [editor, initial.id]
  )
  // Listening from the commit that mounts the composer, so no close request lands between the
  // window handing this draft over and the composer answering for it.
  useLayoutEffect(
    () =>
      window.volplane.onCloseDraft(({ id, token }) => {
        if (id === initial.id) {
          if (closeToken.current === token) return
          closeToken.current = token
          closeGeneration.current++
          closingRef.current = true
          setClosing(true)
          editor?.setEditable(false, false)
          void flush()
            .then(() =>
              window.volplane.ackComposerClose({
                accountId: initial.accountId,
                id,
                token,
                revision: canonical.current.revision
              })
            )
            .catch(() =>
              window.volplane
                .cancelComposerClose({ accountId: initial.accountId, id, token })
                .catch(() => {})
            )
        }
      }),
    [editor, initial.id]
  )
  useEffect(
    () =>
      window.volplane.onComposerCloseCancelled((id) => {
        if (id === initial.id) {
          closeToken.current = null
          closeGeneration.current++
          closingRef.current = false
          setClosing(false)
          editor?.setEditable(true, false)
        }
      }),
    [editor, initial.id]
  )
  // A composer replaced by another draft still saves the edits its autosave had not sent yet.
  useEffect(
    () => () => {
      mounted.current = false
      clearTimeout(timeout.current)
      if (dirty.current) void flush().catch(() => {})
    },
    []
  )
  // Close, pop in (a composer window hands its draft back) or pop out (the draft moves to its
  // own window). Edits freeze and are saved first; popping out, the new window holds the draft
  // before this composer lets it go, so it is never open in two editors or in none.
  const close = async (how: 'close' | 'popin' | 'popout' = 'close') => {
    const generation = ++closeGeneration.current
    closingRef.current = true
    setClosing(true)
    editor?.setEditable(false, false)
    try {
      await flush()
      if (generation !== closeGeneration.current) return false
      const key = { accountId: draft.accountId, id: draft.id }
      if (how === 'popin' || (how === 'close' && popup)) await window.volplane.popinDraft(key)
      else {
        if (how === 'popout') await window.volplane.popoutDraft(key)
        if (generation !== closeGeneration.current) return false
        // A draft closed just as it was made goes, through the draft owner (Gmail too, if it
        // was saved there). One it refuses to discard simply stays a draft.
        if (how === 'close' && !locked && !canonical.current.sendId && stillAsMade())
          await window.volplane
            .discardDraft({ ...key, revision: canonical.current.revision })
            .catch(() => null)
        if (generation !== closeGeneration.current) return false
        await window.volplane.releaseComposer(key)
        finish()
      }
      return true
    } catch (error) {
      /* Keep the editor open if storage did not acknowledge it. */
      setError(failure(error))
      if (generation === closeGeneration.current && !closeToken.current) {
        closingRef.current = false
        setClosing(false)
        editor?.setEditable(true, false)
      }
      return false
    }
  }
  useLayoutEffect(() => {
    if (!closeRef) return
    closeRef.current = () => close()
    return () => {
      closeRef.current = null
    }
  })
  // A docked reply goes as soon as its conversation leaves the screen, and closes as Close does
  // on its way out: its last edits saved, a reply as it was made discarded, the draft let go. A
  // composer opening next, or an account change, waits for that through `closeRef`. Declared after
  // the effect above, so its cleanup has cleared `closeRef` before this one sets it.
  const leaveAsMade = useRef<() => boolean>(() => false)
  const leaveError = useRef(onError)
  leaveError.current = onError
  useLayoutEffect(
    () => () => {
      if (!docked || closed.current || closingRef.current) return
      // Read now, while the editor is still there.
      const discarding = leaveAsMade.current()
      const key = { accountId: initial.accountId, id: initial.id }
      let leaving: Promise<boolean> | undefined
      const leave = () => leaving!
      leaving = (async () => {
        try {
          await flush()
          const current = canonical.current
          if (discarding && !current.sendId && current.state !== 'sent')
            await window.volplane
              .discardDraft({ ...key, revision: current.revision })
              .catch(() => null)
          await window.volplane.releaseComposer(key)
        } catch (error) {
          leaveError.current?.(failure(error))
        }
        if (closeRef?.current === leave) closeRef.current = null
        finish()
        return true
      })()
      if (closeRef) closeRef.current = leave
    },
    []
  )
  // Edits freeze like a close, so no autosave can move the revision being discarded.
  const confirmDiscard = async () => {
    const generation = ++closeGeneration.current
    closingRef.current = true
    setClosing(true)
    editor?.setEditable(false, false)
    const thaw = () => {
      if (generation === closeGeneration.current && !closeToken.current) {
        closingRef.current = false
        setClosing(false)
        editor?.setEditable(true, false)
      }
    }
    try {
      await flush()
      const value = await window.volplane.discardDraft({
        accountId: draft.accountId,
        id: draft.id,
        revision: canonical.current.revision
      })
      replace(value)
      setDiscard(false)
      // Gmail edits keep the draft as a conflict to review, so editing returns.
      if (value.state !== 'discarded') thaw()
    } catch (error) {
      setError(failure(error))
      thaw()
    }
  }
  // Discard a draft with something in it at once, with Undo: the composer saves and closes, and
  // the window discards the stored draft once Undo has passed. A draft Gmail is still saving, or
  // that needs review, asks first as before.
  const deferDiscard = async () => {
    const generation = ++closeGeneration.current
    closingRef.current = true
    setClosing(true)
    editor?.setEditable(false, false)
    try {
      await flush()
      if (generation !== closeGeneration.current) return
      const current = canonical.current
      if (current.sendId || !['local', 'synced', 'error'].includes(current.state)) {
        closingRef.current = false
        setClosing(false)
        editor?.setEditable(true, false)
        return setDiscard(true)
      }
      await window.volplane.releaseComposer({ accountId: current.accountId, id: current.id })
      if (generation !== closeGeneration.current) return
      onDiscard!(current)
      finish()
    } catch (error) {
      setError(failure(error))
      if (generation === closeGeneration.current && !closeToken.current) {
        closingRef.current = false
        setClosing(false)
        editor?.setEditable(true, false)
      }
    }
  }
  // The body as this composer started it, in the editor's own terms, for comparing against.
  const startDoc = useRef<PmNode | null>(null)
  const reply = initial.mode === 'reply' || initial.mode === 'replyAll'
  const sameBody = () => {
    const now = edit.current,
      then = start.current.fields
    if (now.format !== 'rich' || !editor) {
      const lines = (text: string) =>
        reply ? text.split('\n').filter((line) => line.trim()).join('\n') : text
      return lines(now.text) === lines(then.text) && now.html === then.html
    }
    if (!startDoc.current) {
      const html = safeHtml(then.html)
      startDoc.current = createDocument(html, editor.schema, draftParsing(html))
    }
    return sameBlocks(editor.state.doc, startDoc.current, reply)
  }
  // Exactly what it started with: every field, and the whole body with its signature and quote.
  // Only an empty recipient entry or a separator left after the last one doesn't count.
  const untouched = () => {
    const now = edit.current,
      then = start.current.fields
    return (
      recipientIds.every((id) => normalizeRecipients(now[id]) === normalizeRecipients(then[id])) &&
      (['from', 'replyTo', 'subject', 'format'] as const).every((id) => now[id] === then[id]) &&
      fileList(now) === fileList(then) &&
      sameBody()
    )
  }
  // Made for this composer (or for the reply it opens again) and as it was made. Once anything
  // differs a new message is the user's draft for good, even if they change it back; a reply whose
  // own writing was emptied again is as it was made.
  const claimed = fresh || !!made
  const asMade = useRef(claimed)
  useEffect(() => {
    if (asMade.current && !(claimed && (reply || untouched()))) asMade.current = false
  })
  const stillAsMade = () => asMade.current && claimed && untouched()
  leaveAsMade.current = stillAsMade
  // Nothing in it at all: no recipient, subject, file or text anywhere in the body.
  const blank = () =>
    (['to', 'cc', 'bcc', 'subject'] as const).every((id) => !edit.current[id].trim()) &&
    !edit.current.attachments.length &&
    !(edit.current.format === 'rich' && editor
      ? editor.state.doc.textContent
      : edit.current.text
    ).trim()
  const provider = async (check = false) => {
    setRemoteBusy(true)
    setError(null)
    try {
      await flush()
      const value = await window.volplane[check ? 'checkDraft' : 'uploadDraft']({
        accountId: draft.accountId,
        id: draft.id
      })
      replace(value)
    } catch (e) {
      setError(failure(e))
    } finally {
      setRemoteBusy(false)
    }
  }
  useEffect(() => {
    editor?.setEditable(!closing && !locked, false)
  }, [editor, closing, locked])
  const send = async (archive: boolean) => {
    setRemoteBusy(true)
    setError(null)
    try {
      await flush()
      const current = canonical.current
      await window.volplane.queueSend({
        accountId: current.accountId,
        id: current.id,
        revision: current.revision,
        version: current.version,
        archive
      })
      if (sendHint) {
        setHinted(true)
        onSendHint?.()
      }
      replace(await window.volplane.draft({ accountId: current.accountId, id: current.id }))
    } catch (e) {
      setError(failure(e))
    } finally {
      setRemoteBusy(false)
    }
  }
  // The attachment may have committed before its reply was lost. Read the
  // original draft once, without repeating the write or replacing local typing.
  const attachmentAttempt = useRef(0)
  const attachmentFailed = async (attempt: number, revision: number, cause: unknown, added = 0) => {
    const stored = await window.volplane.draft({ accountId: draft.accountId, id: draft.id }).catch(() => null)
    if (stored) replace(stored)
    if (attachmentAttempt.current !== attempt) return
    const progress = added ? `${added} file${added === 1 ? '' : 's'} added. ` : ''
    // A later revision can include the file whose reply never arrived, so
    // the number of acknowledged files may understate what was saved.
    const message = stored && stored.revision !== revision
      ? 'The draft changed while adding files.'
      : progress + failure(cause)
    const next = !stored
      ? 'Reopen the draft to check which files were added.'
      : dirty.current
        ? 'Check the draft before adding files again.'
        : 'Check the attachments and add only missing files.'
    setError(message + ' ' + next)
  }
  const attach = async () => {
    const attempt = ++attachmentAttempt.current
    setError(null)
    try {
      await flush()
      const revision = canonical.current.revision
      const value = await window.volplane.attachDraft({
        accountId: draft.accountId,
        id: draft.id,
        revision
      }).catch(async (error) => {
        await attachmentFailed(attempt, revision, error)
        return null
      })
      if (value) replace(value)
    } catch (e) {
      setError(failure(e))
    }
  }
  const openLibrary = async () => {
    try {
      setLibraryError('')
      const state = await window.volplane.workflow({ accountId: draft.accountId })
      setLibrary(state.state.contents.filter((content) => content.kind === 'snippet'))
      setPicked(null)
      setLibraryOpen(true)
    } catch (error) {
      setError(failure(error))
    }
  }
  const chooseSnippet = (content: WorkflowContent) => {
    let first: { name: string; address: string } | undefined
    try {
      first = parseDraftAddresses(normalizeRecipients(edit.current.to))[0]
    } catch {
      /* Missing/invalid recipients require explicit values. */
    }
    setVariables({
      'recipient.firstName': first?.name.trim().split(/\s+/)[0] || '',
      'recipient.email': first?.address || '',
      'sender.name': status.account?.name || ''
    })
    setPicked(content)
  }
  const insertSnippet = async () => {
    if (!picked) return
    try {
      await flush()
      const current = canonical.current
      replace(
        await window.volplane.insertContent({
          accountId: current.accountId,
          id: current.id,
          revision: current.revision,
          contentId: picked.id,
          variables
        })
      )
      setLibraryOpen(false)
      requestAnimationFrame(() =>
        fields.format === 'rich'
          ? editor?.commands.focus('end')
          : document.querySelector<HTMLTextAreaElement>('.plain-editor')?.focus()
      )
    } catch (error) {
      setLibraryError(failure(error))
    }
  }
  const saveReusable = async () => {
    if (!saveKind) return
    try {
      await flush()
      const current = canonical.current
      await window.volplane.contentFromDraft({
        accountId: current.accountId,
        id: current.id,
        revision: current.revision,
        title: contentTitle,
        kind: saveKind
      })
      setSaveKind(null)
      editor?.commands.focus()
    } catch (error) {
      setLibraryError(failure(error))
    }
  }
  const files = async (list: FileList | null) => {
    if (!list?.length) return
    const attempt = ++attachmentAttempt.current
    setError(null)
    let added = 0
    try {
      await flush()
      const batch = Array.from(list)
      if (
        batch.length + canonical.current.fields.attachments.length > 30 ||
        batch.reduce((size, file) => size + file.size, 0) +
          canonical.current.fields.attachments.reduce((size, file) => size + file.size, 0) >
          20000000
      )
        throw new Error('Attachments exceed the 20 MB or 30 file limit. No files were added.')
      for (const file of batch) {
        const bytes = new Uint8Array(await file.arrayBuffer())
        let binary = ''
        for (let i = 0; i < bytes.length; i += 8192)
          binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
        const revision = canonical.current.revision
        const value = await window.volplane.dropDraft({
          accountId: draft.accountId,
          id: draft.id,
          revision,
          filename: file.name,
          mimeType: file.type || 'application/octet-stream',
          base64: btoa(binary)
        }).catch(async (error) => {
          await attachmentFailed(attempt, revision, error, added)
          return null
        })
        if (!value) return
        replace(value)
        added++
      }
    } catch (e) {
      setError(
        (added
          ? `${added} file${added === 1 ? '' : 's'} added. Remaining files could not be added. `
          : '') + failure(e)
      )
    }
  }
  const resolve = async (recoveryId?: string) => {
    if (closingRef.current) return
    try {
      await flush()
      replace(
        await window.volplane.resolveDraft({
          accountId: draft.accountId,
          id: draft.id,
          revision: draft.revision,
          version: draft.version,
          ...(recoveryId ? { recoveryId } : {})
        })
      )
    } catch (e) {
      setError(failure(e))
    }
  }
  const commands = composerCommands(
    {
      busy: saving || remoteBusy || closing,
      rich: fields.format === 'rich',
      connected: status.canModify,
      conflict: draft.state === 'conflict',
      uncertain: draft.state === 'uncertain',
      locked,
      modal: link !== null || discard || sendLater || libraryOpen || !!saveKind,
      inBody,
      subjectHidden: (draft.mode === 'reply' || draft.mode === 'replyAll') && !showSubject
    },
    {
      snippets: () => void openLibrary(),
      saveSnippet: () => {
        setLibraryError('')
        setContentTitle('')
        setSaveKind('snippet')
      },
      saveSignature: () => {
        setLibraryError('')
        setContentTitle('')
        setSaveKind('signature')
      },
      sendLater: () => setSendLater(true),
      send: () => void send(false),
      sendArchive: () => void send(true),
      include: () =>
        void flush()
          .then(() =>
            window.volplane.includeDraftAttachments({
              accountId: draft.accountId,
              id: draft.id,
              revision: canonical.current.revision
            })
          )
          .then(replace)
          .catch((e) => setError(failure(e))),
      save: () => void flush().catch(() => {}),
      upload: () => void provider(),
      check: () => void provider(true),
      attach: () => void attach(),
      popout: () => void close('popout'),
      popin: () => void close('popin'),
      close: () => void close(),
      // An empty draft goes without a question; one with content goes with Undo where the
      // window offers it, and asks first where it cannot (a composer window closes with it).
      discard: () =>
        blank() || stillAsMade()
          ? void confirmDiscard()
          : onDiscard
            ? void deferDiscard()
            : setDiscard(true),
      bold: () => editor?.chain().focus().toggleBold().run(),
      italic: () => editor?.chain().focus().toggleItalic().run(),
      quote: () => editor?.chain().focus().toggleBlockquote().run(),
      link: () => {
        setLinkError(null)
        setLink(editor?.getAttributes('link').href || 'https://')
      },
      plain: () => {
        const format = fields.format === 'rich' ? 'plain' : 'rich'
        const html =
          format === 'rich'
            ? edit.current.text
                .split('\n')
                .map(
                  (text) =>
                    '<p>' +
                    text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') +
                    '</p>'
                )
                .join('')
            : edit.current.html
        // Back to rich, the editor takes the paragraphs made here from the text; going plain, it
        // is left as it is (it isn't shown, and the body keeps its HTML).
        if (format === 'rich') editor?.commands.setContent(bodies.wrote(html), { emitUpdate: false })
        change({ format, html })
      },
      cc: () => {
        setShowCc(!showCc)
        if (!showCc) focusField('cc')
      },
      bcc: () => {
        setShowBcc(!showBcc)
        if (!showBcc) focusField('bcc')
      },
      subject: () => {
        setShowSubject(true)
        focusField('subject')
      }
    }
  )
  useEffect(() => {
    onCommands?.(commands)
  })
  const command = (
    id: Parameters<typeof composerCommands>[1] extends Record<infer K, unknown> ? K : never
  ) => commands.find((c) => c.id === id)!
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat)
        return
      // Its shortcuts belong to the composer: keys typed into Ask AI or anywhere else outside it
      // never send, save or format this draft. Nothing focused still counts as the composer's.
      // Escape follows the layers instead: open above the view, the composer takes it from
      // anywhere in the view, and Ask AI, the drawer, dialogs and menus above it keep theirs.
      if (
        event.key !== 'Escape' &&
        event.target instanceof Element &&
        event.target !== document.body &&
        !root.current?.contains(event.target)
      )
        return
      if (
        event.target instanceof Element &&
        event.target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], details[open]')
      )
        return
      // A menu, dialog, the drawer or Ask AI above the composer takes this Escape.
      if (event.key === 'Escape' && !escapeFor(event, 'composer')) return
      // Escape in a recipient field closes its suggestions before the composer.
      if (
        event.key === 'Escape' &&
        suggest &&
        event.target instanceof Element &&
        event.target.closest('[data-recipient]')
      ) {
        event.preventDefault()
        event.stopImmediatePropagation()
        setSuggest(null)
        return
      }
      // The Write with AI bar closes first, wherever focus is; the composer's next Escape closes it.
      if (
        event.key === 'Escape' &&
        aiPrompt &&
        !(link !== null || discard) &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        event.preventDefault()
        event.stopImmediatePropagation()
        closeAiPrompt()
        return
      }
      // Keys typed into the bar are the bar's: Return writes, and no composer shortcut fires.
      if (event.target instanceof Element && event.target.closest('.compose-ai-prompt')) return
      if (
        event.key === 'Escape' &&
        document.querySelector('details[open]') &&
        (!(link !== null || discard) ||
          !(event.target instanceof Element && event.target.closest('.composer')))
      )
        return
      if (
        event.key === 'Escape' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        (link !== null || discard)
      ) {
        event.preventDefault()
        event.stopImmediatePropagation()
        const inLink = event.target instanceof Element && event.target.closest('.compose-link')
        setLink(null)
        setDiscard(false)
        if (link !== null && (inLink || !discard)) editor?.commands.focus()
        else discardTrigger.current?.focus()
        return
      }
      const found = commands.find((c) => c.enabled && c.matches(event))
      if (found) {
        if (
          ['bold', 'italic', 'quote', 'link'].includes(found.id) &&
          !(event.target instanceof Element && event.target.closest('.compose-editor'))
        )
          return
        event.preventDefault()
        event.stopImmediatePropagation()
        found.execute()
      }
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  })
  const label = saving
    ? 'Saving…'
    : dirty.current
      ? 'Unsaved'
      : draft.state === 'uploading'
        ? 'Saving to Gmail…'
        : draft.state === 'synced' && draft.syncedRevision === draft.revision
          ? 'Saved to Gmail'
          : status.sync === 'offline' || status.connection !== 'connected'
            ? `Offline. Saved on ${thisDevice()}.`
            : `Saved on ${thisDevice()}`
  // Every label the status can show, laid in one cell so it is always as wide as the longest:
  // typing flips it between them, and its text then starts in the same place each time.
  const labels = ['Saving…', 'Unsaved', 'Saving to Gmail…', 'Saved to Gmail', `Offline. Saved on ${thisDevice()}.`, `Saved on ${thisDevice()}`]
  const replying = draft.mode === 'reply' || draft.mode === 'replyAll'
  // The account's label names the sender; its address is the tooltip. Another sending address (an
  // alias) is shown as itself, since the label would hide it.
  const fromAddress = fields.from || status.account?.email || ''
  const fromName =
    status.account?.label && (!fields.from || fields.from.toLowerCase() === status.account.email.toLowerCase())
      ? status.account.label
      : fromAddress
  const hasQuote = fields.format === 'rich' && fields.html.includes('<blockquote')
  const tokens = (id: 'to' | 'cc' | 'bcc') => {
    if (editing[id] || !fields[id].trim()) return null
    try {
      const people = parseDraftAddresses(fields[id])
      return people.length ? people : null
    } catch {
      return null
    }
  }
  const aiThread = draft.threadId ?? draft.sourceThreadId
  const aiLive = aiRun
    ? liveRequest(ai?.status ?? null, (request) => request.id === aiRun.id)
    : null
  const focusWriting = () => {
    if (fields.format === 'rich') editor?.commands.focus()
    else root.current?.querySelector<HTMLTextAreaElement>('textarea.plain-editor')?.focus()
  }
  const closeAiPrompt = () => {
    setAiPrompt(null)
    focusWriting()
  }
  const writeAi = async (action: WriteAction, prompt = '') => {
    if (!ai || locked) return
    setAiError(null)
    try {
      await flush()
      const current = canonical.current
      const source = aiThread
        ? await window.volplane.aiSource({ accountId: current.accountId, threadId: aiThread })
        : undefined
      const request = await generate(ai, {
        ...(source ? { source } : {}),
        task: 'write',
        action,
        prompt,
        draft: {
          id: current.id,
          revision: current.revision,
          text: userPart().text.slice(0, 20000)
        }
      })
      if (request) {
        setAiRun({ id: request.id, serial: serial.current })
        setAiPrompt(null)
      }
    } catch (e) {
      setAiError(failure(e))
    }
  }
  // The user's own writing is everything above the quoted history and the signature.
  // AI sees and replaces only that part; quote, signature and inline images stay intact.
  const userPart = (): { from: number; to: number; text: string } => {
    if (fields.format === 'rich' && editor) {
      const parts: string[] = []
      let to = 0,
        stop = false
      editor.state.doc.forEach((node, offset) => {
        if (stop) return
        if (
          node.type.name === 'blockquote' ||
          (!!signatureLine &&
            (node.textContent.trim() === signatureLine ||
              node.textContent.replace(/\s+/g, '') === signature.joined.replace(/\s+/g, '')))
        ) {
          stop = true
          return
        }
        parts.push(plainText(node))
        if (node.textContent.trim() || node.type.name === 'image') to = offset + node.nodeSize
      })
      return { from: 0, to, text: parts.join('\n').trim() }
    }
    const text = edit.current.text
    const lines = text.split('\n')
    let end = lines.findIndex(
      (line) => line.startsWith('>') || (!!signatureLine && line.trim() === signatureLine)
    )
    // The "Name wrote:" line belongs to the quote below it.
    if (end > 0 && lines[end]!.startsWith('>') && lines[end - 1]!.trimEnd().endsWith(':')) end--
    // Blank lines before the quote or signature stay as its separator.
    while (end > 0 && !lines[end - 1]!.trim()) end--
    const to = end < 0 ? text.length : lines.slice(0, end).join('\n').length
    return { from: 0, to, text: text.slice(0, to).trim() }
  }
  // The body holds writing of the user's own, past whitespace, the signature and the quote.
  const written = !!ai && !!userPart().text
  // One editor transaction, so the editor's own undo restores the previous text.
  const replaceUserPart = (text: string, append = false) => {
    const part = userPart()
    const keep = append && part.text
    if (fields.format === 'rich' && editor) {
      editor
        .chain()
        .focus()
        .insertContentAt(
          keep ? part.to : { from: part.from, to: part.to },
          paragraphs(keep ? `\n${text}` : text)
        )
        .run()
      return
    }
    const area = document.querySelector<HTMLTextAreaElement>(`[data-plain="${draft.id}"]`)
    const value = keep ? `${edit.current.text.slice(0, part.to)}\n\n${text}` : text
    if (area) {
      area.focus()
      area.setSelectionRange(keep ? part.to : part.from, part.to)
      if (document.execCommand?.('insertText', false, keep ? `\n\n${text}` : text)) return
    }
    change({ text: `${value}${edit.current.text.slice(part.to)}` })
  }
  useEffect(() => {
    if (!insert || insert.id === seenInsert.current || locked || closingRef.current) return
    seenInsert.current = insert.id
    replaceUserPart(insert.text, true)
  }, [insert?.id])
  // A reply takes focus in the commit that mounts it, not a frame later, so keys pressed as the
  // reply field gives way land in the body, after any text the field handed over. That text is
  // only ever handed to the draft just made for it, so it opens the body, above the signature
  // whose boundary is not known yet. A reply created while focus moved on to Ask AI, a menu or a
  // dialog still takes the text but leaves focus there.
  useLayoutEffect(() => {
    if (initial.mode === 'new' || locked) return
    const held = focusHeld()
    const text = takeText?.() ?? ''
    // A kept reply opened again already holds writing: the text follows it, above the quote.
    const at = text && !fresh ? userPart().to : 0
    if (text && fields.format === 'rich' && editor) {
      const chain = editor.chain()
      ;(held ? chain : chain.focus(null, { scrollIntoView: !docked }))
        .insertContentAt(at, paragraphs(text))
        .run()
    } else if (text && at)
      change({
        text: `${edit.current.text.slice(0, at)}\n${text}${edit.current.text.slice(at)}`
      })
    else if (text) change(withLeadingText(edit.current, text))
    if (held) return
    if (fields.format === 'rich') editor?.view.focus()
    else document.querySelector<HTMLTextAreaElement>(`[data-plain="${initial.id}"]`)?.focus()
    // A docked reply is in view wherever the conversation is scrolled, and leaves it there.
    if (!docked && document.activeElement instanceof HTMLElement)
      document.activeElement.scrollIntoView?.({ block: 'nearest' })
  }, [])
  // Validation waits until the field is left or committed with Enter, never mid-address.
  const invalidRecipients = (id: RecipientId) =>
    !validRecipients(fields[id]) && (!editing[id] || !!committed[id])
  const findContacts = (id: RecipientId, value: string) => {
    const asked = ++lookup.current
    const query = value.slice(lastRecipientStart(value)).trim().slice(0, 200)
    void window.volplane
      .contacts({ accountId: draft.accountId, query })
      .then((values) => {
        if (asked === lookup.current && mounted.current)
          setSuggest(values.length ? { field: id, values, active: -1 } : null)
      })
      .catch(() => {})
  }
  // The chosen contact replaces the address being typed, ready for the next one.
  const acceptSuggestion = (id: RecipientId, value: string) => {
    const current = edit.current[id]
    const head = current.slice(0, lastRecipientStart(current)).replace(trailing, '')
    lookup.current++
    setSuggest(null)
    change({ [id]: `${head ? `${head}, ` : ''}${value}, ` })
  }
  const settleRecipients = (id: RecipientId) => {
    const value = edit.current[id],
      settled = normalizeRecipients(value)
    if (settled !== value) change({ [id]: settled })
  }
  const recipientKey = (id: RecipientId, event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    const open = suggest?.field === id ? suggest : null
    const plainKey = !event.metaKey && !event.ctrlKey && !event.altKey
    if (open && plainKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      const active = open.active + (event.key === 'ArrowDown' ? 1 : -1)
      setSuggest({ ...open, active: Math.max(-1, Math.min(open.values.length - 1, active)) })
      return
    }
    if (
      open &&
      plainKey &&
      open.active >= 0 &&
      (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey))
    ) {
      event.preventDefault()
      acceptSuggestion(id, open.values[open.active]!)
      return
    }
    // Never a line break in a header: Enter commits what was typed.
    if (event.key === 'Enter') {
      event.preventDefault()
      lookup.current++
      setSuggest(null)
      settleRecipients(id)
      setCommitted((value) => ({ ...value, [id]: true }))
    }
  }
  const run = (id: Parameters<typeof command>[0]) => {
    if (command(id).enabled) command(id).execute()
  }
  const toggle = (id: 'cc' | 'bcc', shown: boolean) => (
    <button
      type="button"
      className="text-button"
      tabIndex={-1}
      aria-pressed={shown}
      aria-disabled={!command(id).enabled}
      onClick={() => run(id)}
    >
      {command(id).label}
    </button>
  )
  return (
    <section
      ref={root}
      className={`composer ${popup ? 'composer-popup' : ''}`}
      aria-label="Composer"
      data-layer="composer"
      onFocus={(e) => {
        // Portalled dialogs bubble here too; only the composer's own fields count.
        if (e.target instanceof Element && root.current?.contains(e.target))
          setInBody(!!e.target.closest('.compose-editor, .plain-editor'))
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
        }
      }}
      onDrop={(e) => {
        e.preventDefault()
        void files(e.dataTransfer.files)
      }}
    >
      <h2 className="visually-hidden">
        {draft.mode === 'new'
          ? 'New message'
          : draft.mode === 'replyAll'
            ? 'Reply all'
            : draft.mode === 'reply'
              ? 'Reply'
              : 'Forward'}
      </h2>
      <div className="compose-fields">
        {(['to', 'cc', 'bcc'] as const)
          .filter((id) => id === 'to' || (id === 'cc' ? showCc : showBcc))
          .map((id) => (
            <div className="compose-row" key={id}>
              <label className="compose-label" htmlFor={`${draft.id}-${id}`}>
                {id === 'to' ? 'To' : id === 'cc' ? 'Cc' : 'Bcc'}
              </label>
              {tokens(id) ? (
                <button
                  type="button"
                  className="recipient-tokens"
                  aria-label={`${id === 'to' ? 'To' : id === 'cc' ? 'Cc' : 'Bcc'}: ${fields[id]}. Edit`}
                  disabled={closing || locked}
                  onClick={() => {
                    setEditing((value) => ({ ...value, [id]: true }))
                    requestAnimationFrame(() =>
                      document.getElementById(`${draft.id}-${id}`)?.focus()
                    )
                  }}
                >
                  {tokens(id)!.map((person) => (
                    // A name that holds an address of its own ("Ada - ada@school.edu" sent from a
                    // no-reply address) shows the address the message really goes to.
                    <span className="token" key={person.address} title={person.name.trim() ? `${person.name.trim()} <${person.address}>` : person.address}>
                      {(!person.name.includes('@') && person.name.trim()) || person.address}
                    </span>
                  ))}
                </button>
              ) : (
                <textarea
                  id={`${draft.id}-${id}`}
                  data-recipient={id}
                  rows={1}
                  readOnly={closing || locked}
                  aria-label={recipientLabel[id]}
                  aria-invalid={invalidRecipients(id)}
                  aria-autocomplete="list"
                  aria-expanded={suggest?.field === id}
                  aria-controls={suggest?.field === id ? `${draft.id}-${id}-contacts` : undefined}
                  aria-activedescendant={
                    suggest?.field === id && suggest.active >= 0
                      ? `${draft.id}-${id}-contact-${suggest.active}`
                      : undefined
                  }
                  value={fields[id]}
                  onFocus={() => setEditing((value) => ({ ...value, [id]: true }))}
                  onKeyDown={(event) => recipientKey(id, event)}
                  onChange={(e) => {
                    const value = recipientText(e.target.value)
                    change({ [id]: value })
                    if (committed[id]) setCommitted((current) => ({ ...current, [id]: false }))
                    findContacts(id, value)
                  }}
                  onBlur={() => {
                    lookup.current++
                    setSuggest(null)
                    settleRecipients(id)
                    setEditing((value) => ({ ...value, [id]: false }))
                  }}
                />
              )}
              {suggest?.field === id && (
                <div
                  className="recipient-suggestions"
                  role="listbox"
                  id={`${draft.id}-${id}-contacts`}
                  aria-label="Contacts"
                >
                  {suggest.values.map((value, index) => {
                    const found = person(value)
                    return (
                      <button
                        key={value}
                        type="button"
                        role="option"
                        id={`${draft.id}-${id}-contact-${index}`}
                        aria-selected={index === suggest.active}
                        tabIndex={-1}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => acceptSuggestion(id, value)}
                      >
                        <span className="suggestion-name">
                          {found?.name.trim() || found?.address || value}
                        </span>
                        {found?.name.trim() && (
                          <span className="suggestion-address">{found.address}</span>
                        )}
                      </button>
                    )
                  })}
                </div>
              )}
              {/* Out of the Tab order, so Tab goes field to field; each also has a command. */}
              {id === 'to' && (
                <div className="compose-row-tools">
                  <span className="compose-from-inline" title={fromAddress}>
                    From <bdi>{fromName}</bdi>
                  </span>
                  {replying && !showSubject && (
                    <button
                      type="button"
                      className="text-button"
                      tabIndex={-1}
                      onClick={() => run('subject')}
                    >
                      Subject
                    </button>
                  )}
                  {toggle('cc', showCc)}
                  {toggle('bcc', showBcc)}
                  <IconButton
                    label={command(popup ? 'popin' : 'popout').label}
                    tabIndex={-1}
                    aria-disabled={!command(popup ? 'popin' : 'popout').enabled}
                    onClick={() => run(popup ? 'popin' : 'popout')}
                  >
                    <PopoutIcon size={15} />
                  </IconButton>
                  <IconButton
                    label={command('close').label}
                    binding={command('close').binding}
                    tabIndex={-1}
                    aria-disabled={!command('close').enabled}
                    onClick={() => run('close')}
                  >
                    <CloseIcon size={15} />
                  </IconButton>
                </div>
              )}
            </div>
          ))}
        {(['to', 'cc', 'bcc'] as const).some(invalidRecipients) && (
          <p role="alert" className="compose-validation">
            Enter valid email addresses.
          </p>
        )}
        {(!replying || showSubject) && (
          <div className="compose-row">
            <input
              id={`${draft.id}-subject`}
              className="compose-subject"
              placeholder="Subject"
              aria-label="Subject"
              readOnly={closing || locked}
              value={fields.subject}
              onChange={(e) => change({ subject: e.target.value })}
            />
          </div>
        )}
      </div>
      {(draft.state === 'conflict' || showRecoveries) && (
        <div className="draft-conflict" role="alert">
          <strong>{draft.error || 'Recovered versions'}</strong>
          <div className="draft-versions">
            <div>
              <b>On {thisDevice()}</b>
              <p>{draft.fields.subject}</p>
              <pre>{draft.fields.text}</pre>
              <dl className="recovery-recipients">
                {draft.fields.to && (
                  <>
                    <dt>To</dt>
                    <dd>{draft.fields.to}</dd>
                  </>
                )}
                {draft.fields.cc && (
                  <>
                    <dt>Cc</dt>
                    <dd>{draft.fields.cc}</dd>
                  </>
                )}
                {draft.fields.bcc && (
                  <>
                    <dt>Bcc</dt>
                    <dd>{draft.fields.bcc}</dd>
                  </>
                )}
              </dl>
              <p>{draft.fields.attachments.map((f) => f.filename).join(', ')}</p>
              {draft.state === 'conflict' && (
                <button onClick={() => void resolve()}>Use this version</button>
              )}
            </div>
            {draft.recoveries
              .filter((r) => r.kind !== 'baseline')
              .map((r) => (
                <div key={r.id}>
                  <b>{r.kind === 'gmail' ? 'In Gmail' : 'Unsaved edit'}</b>
                  <p>{r.fields.subject}</p>
                  <pre>{r.fields.text}</pre>
                  <dl className="recovery-recipients">
                    {r.fields.to && (
                      <>
                        <dt>To</dt>
                        <dd>{r.fields.to}</dd>
                      </>
                    )}
                    {r.fields.cc && (
                      <>
                        <dt>Cc</dt>
                        <dd>{r.fields.cc}</dd>
                      </>
                    )}
                    {r.fields.bcc && (
                      <>
                        <dt>Bcc</dt>
                        <dd>{r.fields.bcc}</dd>
                      </>
                    )}
                  </dl>
                  <p>{r.fields.attachments.map((f) => f.filename).join(', ')}</p>
                  {locked || draft.state !== 'conflict' ? (
                    <button
                      onClick={() =>
                        void window.volplane
                          .recoverDraftEdit({
                            accountId: draft.accountId,
                            id: draft.id,
                            recoveryId: r.id
                          })
                          .catch((e) => setError(failure(e)))
                      }
                    >
                      Open as new draft
                    </button>
                  ) : (
                    <button onClick={() => void resolve(r.id)}>Use this version</button>
                  )}
                  {r.hasOriginal && (
                    <button
                      onClick={() =>
                        void window.volplane
                          .exportDraftRecovery({
                            accountId: draft.accountId,
                            id: draft.id,
                            recoveryId: r.id
                          })
                          .catch((e) => setError(failure(e)))
                      }
                    >
                      Export original
                    </button>
                  )}
                </div>
              ))}
          </div>
        </div>
      )}
      <div className={`compose-body ${hasQuote && quoteFolded ? 'quote-folded' : ''}`}>
        {fields.format === 'rich' ? (
          <EditorContent editor={editor} />
        ) : (
          <textarea
            className="plain-editor"
            data-plain={draft.id}
            aria-label="Plain text message"
            readOnly={closing || locked}
            value={fields.text}
            onChange={(e) => change({ text: e.target.value })}
          />
        )}
        {hasQuote && quoteFolded && (
          <button
            type="button"
            className="quote-toggle"
            aria-label="Show quoted text"
            {...tip('Show quoted text')}
            onClick={() => setQuoteFolded(false)}
          >
            •••
          </button>
        )}
      </div>
      {variableNames(fields.subject, fields.format === 'plain' ? fields.text : fields.html).length >
        0 && (
        <p className="compose-validation" role="status">
          Fill in before sending:{' '}
          {variableNames(
            fields.subject,
            fields.format === 'plain' ? fields.text : fields.html
          ).join(', ')}
        </p>
      )}
      <Dialog.Root
        open={libraryOpen || !!saveKind}
        onOpenChange={(open) => {
          if (!open) {
            setLibraryOpen(false)
            setSaveKind(null)
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content
            className="dialog snippet-dialog"
            aria-describedby={undefined}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              editor?.commands.focus()
            }}
          >
            <div className="dialog-heading">
              <Dialog.Title>{saveKind ? `Save as ${saveKind}` : 'Insert snippet'}</Dialog.Title>
              <Dialog.Close className="icon-button" aria-label="Close" {...tip('Close', 'Esc')}>
                <CloseIcon />
              </Dialog.Close>
            </div>
            {libraryError && <p role="alert">{libraryError}</p>}
            {saveKind ? (
              <form
                className="workflow-form"
                onSubmit={(event) => {
                  event.preventDefault()
                  void saveReusable()
                }}
              >
                <label>
                  Title
                  <input
                    aria-label="Reusable content title"
                    value={contentTitle}
                    onChange={(event) => setContentTitle(event.target.value)}
                    required
                    maxLength={100}
                  />
                </label>
                <button type="submit" className="primary">
                  Save {saveKind}
                </button>
              </form>
            ) : picked ? (
              <>
                <h3>{picked.title}</h3>
                <p className="snippet-preview">{picked.text}</p>
                <div className="workflow-form">
                  {variableNames(picked.html, picked.text).map((name) => (
                    <label key={name}>
                      {name}
                      <input
                        aria-label={`Variable ${name}`}
                        value={variables[name] || ''}
                        onChange={(event) =>
                          setVariables({ ...variables, [name]: event.target.value })
                        }
                      />
                    </label>
                  ))}
                </div>
                {picked.files.length > 0 && (
                  <p>{picked.files.map((file) => file.filename).join(', ')}</p>
                )}
                <div className="button-row">
                  <button onClick={() => setPicked(null)}>Back</button>
                  <button className="primary" onClick={() => void insertSnippet()}>
                    Insert snippet
                  </button>
                </div>
              </>
            ) : (
              <div className="content-library">
                {library.length ? (
                  library.map((content) => (
                    <button key={content.id} onClick={() => chooseSnippet(content)}>
                      <strong>{content.title}</strong>
                      <span>{content.text.slice(0, 160)}</span>
                    </button>
                  ))
                ) : (
                  <p className="dialog-empty">No snippets</p>
                )}
              </div>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      {!!fields.attachments.length && (
        <ul className="compose-attachments">
          {fields.attachments.map((file) => (
            <li key={file.id}>
              <PaperclipIcon size={13} />
              <span>
                {file.filename} <small>{Math.ceil(file.size / 1024)} KB</small>
              </span>
              {file.mimeType.startsWith('image/') &&
                (!file.contentId ||
                  file.contentDisposition === 'attachment' ||
                  !fields.html.includes(`cid:${file.contentId}`)) && (
                  <button
                    className="text-button"
                    disabled={locked || closing}
                    onClick={() =>
                      void flush()
                        .then(() =>
                          window.volplane.inlineDraft({
                            accountId: draft.accountId,
                            id: draft.id,
                            revision: canonical.current.revision,
                            fileId: file.id
                          })
                        )
                        .then(replace)
                        .catch((e) => setError(failure(e)))
                    }
                  >
                    Insert inline
                  </button>
                )}
              <button
                disabled={locked || closing}
                className="icon-button"
                aria-label={`Remove ${file.filename}`}
                {...tip(`Remove ${file.filename}`)}
                onClick={() =>
                  change({ attachments: fields.attachments.filter((f) => f.id !== file.id) })
                }
              >
                <CloseIcon size={13} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <Dialog.Root
        open={link !== null}
        onOpenChange={(open) => {
          if (!open) cancelLink()
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content
            className="dialog link-dialog"
            aria-describedby={undefined}
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              document.querySelector<HTMLInputElement>('.link-dialog input')?.focus()
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              editor?.commands.focus()
            }}
          >
            <div className="dialog-heading">
              <Dialog.Title>Link</Dialog.Title>
              <Dialog.Close
                className="icon-button"
                aria-label="Close link"
                {...tip('Close link', 'Esc')}
              >
                <CloseIcon />
              </Dialog.Close>
            </div>
            <form
              className="compose-link"
              onSubmit={(event) => {
                event.preventDefault()
                if (!/^(https?:|mailto:)/i.test(link || '')) {
                  setLinkError('Use an http, https or mailto link.')
                  return
                }
                editor?.chain().focus().extendMarkRange('link').setLink({ href: link! }).run()
                setLink(null)
              }}
            >
              <input
                className="dialog-input"
                aria-label="Link URL"
                value={link || ''}
                onChange={(event) => setLink(event.target.value)}
              />
              {linkError && <p role="alert">{linkError}</p>}
              <button type="submit" className="primary">
                Apply link
              </button>
              <Dialog.Close asChild>
                <button type="button">Cancel</button>
              </Dialog.Close>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      {(error || (draft.state !== 'conflict' && draft.error)) && (
        <p className="compose-error" role="alert">
          {error || draft.error}
        </p>
      )}
      {discard && (
        <div className="compose-discard" role="alert">
          <span>Discard this draft?</span>
          <button
            className="text-button danger"
            disabled={closing}
            onClick={() => void confirmDiscard()}
          >
            Discard
          </button>
          <button className="text-button" disabled={closing} onClick={cancelDiscard}>
            Keep editing
          </button>
        </div>
      )}
      {sendLater && (
        <SchedulePicker
          close={() => setSendLater(false)}
          source={async () => {
            await flush()
            const current = canonical.current
            return {
              accountId: current.accountId,
              kind: 'send',
              dueAt: null,
              zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              condition: 'always',
              snooze: false,
              threadId: current.threadId,
              draftId: current.id,
              draftRevision: current.revision,
              draftVersion: current.version
            }
          }}
        />
      )}
      {aiRun && ai && (
        <section className="compose-ai-preview" aria-label="AI suggestion">
          <AiDraft request={aiLive} />
          {aiLive?.state === 'completed' && serial.current !== aiRun.serial && (
            <p className="ai-note">Your draft changed after this request</p>
          )}
          <AiMeta ai={ai} request={aiLive}>
            {aiLive?.state === 'completed' && (
              <button
                type="button"
                className="text-button accent"
                disabled={locked || closing}
                onClick={() => {
                  replaceUserPart(aiLive.text)
                  setAiRun(null)
                }}
              >
                {serial.current !== aiRun.serial ? 'Replace newer edits' : 'Apply'}
              </button>
            )}
            {aiLive?.state !== 'streaming' && (
              <button
                type="button"
                className="text-button"
                onClick={() => {
                  setAiRun(null)
                  focusWriting()
                }}
              >
                Discard
              </button>
            )}
          </AiMeta>
        </section>
      )}
      {aiPrompt && (
        <form
          className="compose-ai-prompt"
          onSubmit={(event) => {
            event.preventDefault()
            if (aiPrompt.text.trim() && (aiPrompt.action === 'draft' || written))
              void writeAi(aiPrompt.action, aiPrompt.text.trim())
          }}
        >
          <input
            autoFocus
            aria-label={aiPrompt.action === 'draft' ? 'What to write' : 'Translate to'}
            placeholder={aiPrompt.action === 'draft' ? 'What should this say?' : 'Language'}
            value={aiPrompt.text}
            maxLength={4000}
            onChange={(event) => setAiPrompt({ ...aiPrompt, text: event.target.value })}
          />
          <button
            type="submit"
            className="text-button accent"
            disabled={!aiPrompt.text.trim() || (aiPrompt.action === 'translate' && !written)}
          >
            {aiPrompt.action === 'draft' ? 'Write' : 'Translate'}
          </button>
          <IconButton label="Close" binding="Esc" onClick={closeAiPrompt}>
            <CloseIcon />
          </IconButton>
        </form>
      )}
      {aiError && (
        <p className="compose-error" role="alert">
          {aiError}
        </p>
      )}
      <DraftTimer accountId={draft.accountId} draftId={draft.id} />
      <Outbox accountId={draft.accountId} draftId={draft.id} />
      {hinted && draft.sendId && <p className="send-hint">Undo stops the send until the countdown ends.</p>}
      <footer className="compose-actions">
        <button
          type="button"
          className="text-button send"
          aria-disabled={!command('send').enabled}
          {...tip(command('send').label, command('send').binding)}
          onClick={() => run('send')}
        >
          {command('send').label}
          <Kbd binding={command('send').binding} />
        </button>
        <button
          type="button"
          className="text-button"
          aria-disabled={!command('sendLater').enabled}
          onClick={() => run('sendLater')}
        >
          {command('sendLater').label}
        </button>
        {draft.recoveries.some((r) => r.kind !== 'baseline') && (
          <button
            type="button"
            className="text-button"
            onClick={() => setShowRecoveries((v) => !v)}
          >
            Recovered versions
          </button>
        )}
        <span className="compose-status" role="status" aria-live="polite">
          <span>{label}</span>
          {labels.map((value) => (
            <span key={value} className="compose-status-room" data-text={value} aria-hidden="true" />
          ))}
        </span>
        {ai && (
          <Menu label="Write with AI" trigger={<ComposeIcon />} placement="above" portal>
            {/* Everything but Write works on what the user wrote, so it waits for some. */}
            {writeActions
              .filter(([action]) => action === 'draft' || written)
              .map(([action, label]) => (
                <MenuItem
                  key={action}
                  disabled={locked || closing || aiLive?.state === 'streaming'}
                  onSelect={() =>
                    action === 'draft' || action === 'translate'
                      ? setAiPrompt({ action, text: '' })
                      : void writeAi(action)
                  }
                >
                  {label}
                </MenuItem>
              ))}
          </Menu>
        )}
        <IconButton
          label={command('snippets').label}
          aria-disabled={!command('snippets').enabled}
          onClick={() => run('snippets')}
        >
          <SnippetIcon />
        </IconButton>
        <IconButton
          label={command('attach').label}
          aria-disabled={!command('attach').enabled}
          onClick={() => run('attach')}
        >
          <PaperclipIcon />
        </IconButton>
        <Menu label="More" trigger={<MoreIcon />} placement="above" portal>
          {(
            [
              'save',
              'upload',
              'check',
              ...(draft.threadId ? (['sendArchive'] as const) : []),
              ...(draft.sourceThreadId ? (['include'] as const) : []),
              'saveSnippet',
              'saveSignature',
              'plain',
              'quote',
              popup ? 'popin' : 'popout'
            ] as const
          ).map((id) => (
            <MenuItem
              key={id}
              disabled={!command(id).enabled}
              binding={command(id).binding}
              onSelect={() => run(id)}
            >
              {command(id).label}
            </MenuItem>
          ))}
        </Menu>
        <button
          ref={discardTrigger}
          type="button"
          className="icon-button"
          aria-label={command('discard').label}
          {...tip(command('discard').label, command('discard').binding)}
          aria-disabled={!command('discard').enabled}
          onClick={() => run('discard')}
        >
          <TrashIcon />
        </button>
      </footer>
    </section>
  )
}

import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { EditorContent, useEditor } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import type { Label, Result } from '../shared/contracts'
import { Split as SplitSchema, type Split, type WorkflowContent, type WorkflowState } from '../shared/workflow'
import { isTyping } from '../shared/commands'
import { InlineImage } from './Composer'
import { safeHtml, safePasted } from './safe-html'
import { copied, pasted } from './paste'
import { EditorHtml, openEditor } from './verdicts'
import { ChevronDownIcon, CloseIcon, TagIcon } from './icons'
import { Kbd, SelectMenu } from './ui'

const message = (error: unknown) =>
  error instanceof Error ? error.message : 'Settings could not be saved.'

// Gmail's own labels a split can ask for, by the names Gmail shows. User labels come from Gmail.
const SYSTEM_LABELS: Record<string, string> = {
  STARRED: 'Starred',
  IMPORTANT: 'Important',
  UNREAD: 'Unread',
  CATEGORY_PERSONAL: 'Primary',
  CATEGORY_SOCIAL: 'Social',
  CATEGORY_PROMOTIONS: 'Promotions',
  CATEGORY_UPDATES: 'Updates',
  CATEGORY_FORUMS: 'Forums'
}
type Choice = { id: string; name: string }
export function labelChoices(labels: Label[] | null): Choice[] {
  return [
    ...Object.entries(SYSTEM_LABELS).map(([id, name]) => ({ id, name })),
    ...(labels ?? [])
      .filter((label) => label.type === 'user' && !label.name.startsWith('CATEGORY_'))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(({ id, name }) => ({ id, name }))
  ]
}

// A delete waits here with Undo until it times out, another change is made or Settings closes;
// only then is it written. Undo just drops it, so nothing (files included) is ever restored.
type Pending =
  | { kind: 'split'; id: string; name: string }
  | { kind: 'content'; id: string; name: string; label: 'Snippet' | 'Signature' }
const UNDO_MS = 6000
const blankSplit = (): Split => ({
  id: crypto.randomUUID(),
  name: '',
  kind: 'custom',
  from: '',
  subject: '',
  labels: [],
  attachment: false,
  active: true,
  hidden: false
})

export function WorkflowSettings({
  section: tab,
  accountId,
  accountEmail,
  data,
  onChange
}: {
  section: 'splits' | 'snippets' | 'signatures'
  accountId: string
  accountEmail: string
  data: Result<'workflow'>
  onChange: () => Promise<void>
}) {
  const [editing, setEditing] = useState<WorkflowContent | null>(null)
  const [creating, setCreating] = useState<Split | null>(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState<Pending | null>(null)
  // Deletes being written stay hidden until the page has reloaded without them.
  const [deleting, setDeleting] = useState<string[]>([])
  const [labels, setLabels] = useState<Label[] | null>(null)
  const [labelsFailed, setLabelsFailed] = useState(false)
  const state = data.state
  // The newest state this page knows: a save's own result can arrive before the reload.
  const latest = useRef(state)
  if (state.revision >= latest.current.revision) latest.current = state
  const pendingRef = useRef<Pending | null>(null)
  const changed = useRef(onChange)
  changed.current = onChange
  const sectionRef = useRef<HTMLElement>(null)
  const createRef = useRef<HTMLButtonElement>(null)
  const focusAfter = useRef<string | null>(null)

  // Writes go one at a time, each from the revision the one before it left.
  const writes = useRef<Promise<unknown>>(Promise.resolve())
  const write = (task: (state: WorkflowState) => Promise<WorkflowState | void>) => {
    const next = writes.current.then(async () => {
      const value = await task(latest.current)
      if (value) latest.current = value
    })
    writes.current = next.catch(() => {})
    return next
  }
  const erase = (current: WorkflowState, value: Pending) =>
    value.kind === 'split'
      ? window.volplane.saveSplits({
          accountId,
          revision: current.revision,
          splits: current.splits.filter((split) => split.id !== value.id)
        })
      : window.volplane.deleteContent({ accountId, revision: current.revision, id: value.id })
  // A composer saving a snippet can move the revision on while a delete waits; the delete is
  // tried once more against the newest state, unless that state no longer has the item.
  const commit = (value: Pending) => {
    setDeleting((ids) => [...ids, value.id])
    return write(async (current) => {
      try {
        return await erase(current, value)
      } catch {
        const fresh = (await window.volplane.workflow({ accountId })).state
        latest.current = fresh
        const present =
          value.kind === 'split'
            ? fresh.splits.some((split) => split.id === value.id)
            : fresh.contents.some((content) => content.id === value.id)
        if (!present) return fresh
        return erase(fresh, value)
      }
    })
      .then(() => changed.current())
      .finally(() => setDeleting((ids) => ids.filter((id) => id !== value.id)))
  }
  // A waiting delete is written before any other change.
  const settle = () => {
    const value = pendingRef.current
    if (!value) return writes.current
    pendingRef.current = null
    setPending(null)
    return commit(value)
  }
  const run = async (action: (state: WorkflowState) => Promise<WorkflowState | void>) => {
    try {
      setError('')
      await settle()
      await write(action)
      await onChange()
      return true
    } catch (error) {
      setError(message(error))
      await onChange().catch(() => {})
      return false
    }
  }
  const saveSplits = (make: (splits: Split[]) => Split[]) =>
    run((current) =>
      window.volplane.saveSplits({
        accountId,
        revision: current.revision,
        splits: make(current.splits)
      })
    )

  const remove = (value: Pending, row: HTMLElement | null) => {
    // One delete waits at a time; an earlier one is written now.
    if (pendingRef.current)
      void settle()
        .then(() => onChange())
        .catch((error: unknown) => setError(message(error)))
    // Focus moves to the next row (or the previous one, or Create) as the row leaves.
    const rows = [...(sectionRef.current?.querySelectorAll<HTMLElement>('[data-item]') ?? [])]
    const index = row ? rows.indexOf(row) : -1
    focusAfter.current = (rows[index + 1] ?? rows[index - 1])?.dataset.item ?? null
    pendingRef.current = value
    setPending(value)
  }
  const undo = () => {
    const value = pendingRef.current
    if (!value) return
    pendingRef.current = null
    setPending(null)
    focusAfter.current = value.id
  }
  useEffect(() => {
    const id = focusAfter.current
    if (id === null && !pending) return
    focusAfter.current = null
    const row = id
      ? sectionRef.current?.querySelector<HTMLElement>(`[data-item="${CSS.escape(id)}"]`)
      : null
    ;(row?.querySelector<HTMLElement>('[data-focus]') ?? createRef.current)?.focus()
  }, [pending])
  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(() => void run(async () => {}), UNDO_MS)
    // Z undoes, as it does for mail actions, unless a field has the key.
    const key = (event: KeyboardEvent) => {
      if (
        event.key.toLowerCase() !== 'z' ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing ||
        event.defaultPrevented ||
        isTyping(event.target)
      )
        return
      event.preventDefault()
      undo()
    }
    window.addEventListener('keydown', key)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('keydown', key)
    }
  }, [pending])
  // Leaving the page (another section, closing Settings) writes a delete still waiting.
  useEffect(
    () => () => {
      const value = pendingRef.current
      if (!value) return
      pendingRef.current = null
      void commit(value).catch(() => {})
    },
    []
  )
  useEffect(() => {
    if (tab !== 'splits') return
    let active = true
    void window.volplane
      .labels({ accountId })
      .then((value) => {
        if (active) setLabels(value)
      })
      .catch(() => {
        if (active) setLabelsFailed(true)
      })
    return () => {
      active = false
    }
  }, [accountId, tab])

  const gone = (id: string) => pending?.id === id || deleting.includes(id)
  const splits = state.splits.filter((split) => !gone(split.id))
  const contents = state.contents.filter(
    (content) => content.kind === (tab === 'snippets' ? 'snippet' : 'signature') && !gone(content.id)
  )
  const move = (id: string, delta: number) =>
    void saveSplits((values) => {
      const next = [...values],
        index = next.findIndex((split) => split.id === id),
        other = index + delta
      if (index < 0 || !next[other]) return next
      ;[next[index], next[other]] = [next[other]!, next[index]!]
      return next
    })
  const choices = labelChoices(labels)
  return (
    <section className="settings-section workflow-settings" ref={sectionRef}>
      {error && <p role="alert">{error}</p>}
      {tab === 'splits' ? (
        <>
          <p className="setting-note">{data.cachedInboxThreads} inbox conversations</p>
          <div className="workflow-list">
            {splits.map((split, index) => (
              <details key={split.id} className="workflow-item" data-item={split.id}>
                <summary data-focus>
                  <span className="workflow-name">{split.name}</span>
                  <span className="workflow-count">
                    {data.splits.find((value) => value.id === split.id)?.count ?? 'Inactive'}
                  </span>
                  <ChevronDownIcon size={14} />
                </summary>
                <SplitEditor
                  key={JSON.stringify(split)}
                  value={split}
                  choices={choices}
                  labelsFailed={labelsFailed}
                  onSave={(value) =>
                    saveSplits((values) =>
                      values.map((item) => (item.id === split.id ? value : item))
                    )
                  }
                  actions={
                    <>
                      <button
                        type="button"
                        className="text-button"
                        disabled={index === 0}
                        onClick={() => move(split.id, -1)}
                      >
                        Move up
                      </button>
                      <button
                        type="button"
                        className="text-button"
                        disabled={index === splits.length - 1}
                        onClick={() => move(split.id, 1)}
                      >
                        Move down
                      </button>
                      {split.kind === 'custom' && (
                        <button
                          type="button"
                          className="text-button"
                          onClick={(event) =>
                            remove(
                              { kind: 'split', id: split.id, name: split.name },
                              event.currentTarget.closest<HTMLElement>('[data-item]')
                            )
                          }
                        >
                          Delete split
                        </button>
                      )}
                    </>
                  }
                />
              </details>
            ))}
          </div>
          {creating ? (
            <div className="workflow-item workflow-new">
              <SplitEditor
                value={creating}
                fresh
                choices={choices}
                labelsFailed={labelsFailed}
                onSave={async (value) => {
                  if (await saveSplits((values) => [...values, value])) setCreating(null)
                }}
                actions={
                  <button type="button" className="text-button" onClick={() => setCreating(null)}>
                    Cancel
                  </button>
                }
              />
            </div>
          ) : (
            <button
              ref={createRef}
              className="text-button accent"
              onClick={() => setCreating(blankSplit())}
            >
              Create split
            </button>
          )}
        </>
      ) : (
        <>
          {tab === 'signatures' && (
            <div className="setting-row">
              <span>Default signature</span>
              <SelectMenu
                label="Default signature"
                value={state.signatureId && !gone(state.signatureId) ? state.signatureId : ''}
                options={[
                  ['', 'None'] as const,
                  ...contents.map((content) => [content.id, content.title] as const)
                ]}
                onChange={(id) =>
                  void run((current) =>
                    window.volplane.selectSignature({
                      accountId,
                      revision: current.revision,
                      id: id || null
                    })
                  )
                }
              />
            </div>
          )}
          {editing ? (
            <ContentEditor
              key={editing.id}
              value={editing}
              onCancel={() => setEditing(null)}
              onSave={async (content) => {
                await settle()
                await write((current) =>
                  window.volplane.saveContent({ accountId, revision: current.revision, content })
                )
                await onChange()
                setEditing(null)
              }}
            />
          ) : (
            <>
              <div className="content-library">
                {contents.map((content) => (
                  <div className="content-library-row" key={content.id} data-item={content.id}>
                    <button data-focus onClick={() => setEditing(content)}>
                      <strong>{content.title}</strong>
                      <span>{content.text.slice(0, 110)}</span>
                      <small>{content.files.length ? `${content.files.length} files` : ''}</small>
                    </button>
                    <button
                      aria-label={`Delete ${content.title}`}
                      onClick={(event) =>
                        remove(
                          {
                            kind: 'content',
                            id: content.id,
                            name: content.title,
                            label: content.kind === 'snippet' ? 'Snippet' : 'Signature'
                          },
                          event.currentTarget.closest<HTMLElement>('[data-item]')
                        )
                      }
                    >
                      Delete
                    </button>
                  </div>
                ))}
              </div>
              <button
                ref={createRef}
                className="text-button accent"
                onClick={() =>
                  setEditing({
                    id: crypto.randomUUID(),
                    title: '',
                    html: '<p></p>',
                    text: '',
                    files: [],
                    kind: tab === 'snippets' ? 'snippet' : 'signature',
                    from: accountEmail,
                    updatedAt: Date.now(),
                    newMessage: true,
                    reply: true,
                    forward: false
                  })
                }
              >
                Create {tab === 'snippets' ? 'snippet' : 'signature'}
              </button>
            </>
          )}
        </>
      )}
      {/* Always mounted, so the toast leaving fades like the app's own (motion.tsx). */}
      <div className="settings-toasts">
        {pending && (
          <div className="toast" role="status">
            <span className="toast-text">
              {pending.kind === 'split' ? 'Split' : pending.label} deleted
            </span>
            <button className="text-button" onClick={undo}>
              Undo
              <Kbd binding="Z" />
            </button>
          </div>
        )}
      </div>
    </section>
  )
}

function Switch({
  label,
  checked,
  onChange
}: {
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <label className="switch-row">
      {label}
      <input
        type="checkbox"
        role="switch"
        className="switch"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  )
}

function SplitEditor({
  value,
  fresh = false,
  choices,
  labelsFailed,
  onSave,
  actions
}: {
  value: Split
  fresh?: boolean
  choices: Choice[]
  labelsFailed: boolean
  onSave: (value: Split) => Promise<unknown>
  actions: ReactNode
}) {
  const [split, setSplit] = useState(value)
  const originalSenders = [value.from, ...(value.senders ?? [])].filter(Boolean).join(', ')
  const [senderText, setSenderText] = useState(originalSenders)
  const [validation, setValidation] = useState('')
  const dirty = fresh || senderText !== originalSenders || JSON.stringify(split) !== JSON.stringify(value)
  return (
    <form
      className="workflow-form"
      onSubmit={(event) => {
        event.preventDefault()
        const addresses = senderText.split(',').map((address) => address.trim().toLowerCase()).filter(Boolean)
        const checked = SplitSchema.safeParse({ ...split, from: addresses.length === 1 ? addresses[0] : '', senders: addresses.length > 1 ? addresses : undefined })
        if (!checked.success) {
          setValidation('Check the sender addresses and split details.')
          return
        }
        const normalizedSenders = (checked.data.senders ?? []).map((address) => address.trim().toLowerCase())
        if (new Set(normalizedSenders).size !== normalizedSenders.length) {
          setValidation('Each sender address can appear only once.')
          return
        }
        setValidation('')
        void onSave({ ...checked.data, senders: normalizedSenders.length ? normalizedSenders : undefined })
      }}
    >
      <label>
        Name
        <input
          aria-label="Split name"
          value={split.name}
          onChange={(event) => setSplit({ ...split, name: event.target.value })}
          required
          maxLength={60}
          autoFocus={fresh}
        />
      </label>
      {/* A topic split holds the conversations sorting put there; it has no rules to edit. */}
      {split.kind === 'custom' && !split.topic && (
        <>
          <label>
            Sender addresses
            <input
              aria-label="Split sender"
              type="email"
              multiple
              value={senderText}
              onChange={(event) => setSenderText(event.target.value)}
              placeholder="person@example.com, team@example.com"
            />
          </label>
          <label>
            Subject contains
            <input
              aria-label="Split subject"
              value={split.subject}
              onChange={(event) => setSplit({ ...split, subject: event.target.value })}
              maxLength={200}
            />
          </label>
          <div className="field">
            <span>Labels</span>
            <LabelField
              value={split.labels}
              choices={choices}
              onChange={(labels) => setSplit({ ...split, labels })}
            />
            {labelsFailed && (
              <p className="setting-note">
                Your Gmail labels couldn’t load. Reconnect Google to choose them.
              </p>
            )}
          </div>
          <Switch
            label="Has attachment"
            checked={split.attachment}
            onChange={(attachment) => setSplit({ ...split, attachment })}
          />
        </>
      )}
      <Switch
        label="Active"
        checked={split.active}
        onChange={(active) => setSplit({ ...split, active })}
      />
      <Switch
        label="Show as a tab, including when empty"
        checked={!split.hidden}
        onChange={(shown) => setSplit({ ...split, hidden: !shown })}
      />
      <div className="workflow-actions">
        {actions}
        <button type="submit" className="primary" disabled={!dirty}>
          Save split
        </button>
      </div>
      {validation && <p className="setting-note" role="alert">{validation}</p>}
    </form>
  )
}

// Labels are chosen by name, like the label picker, and kept as Gmail label IDs.
function LabelField({
  value,
  choices,
  onChange
}: {
  value: string[]
  choices: Choice[]
  onChange: (value: string[]) => void
}) {
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  // Enter adds a label once one is typed or chosen with the arrows; otherwise it saves the form.
  const [browsing, setBrowsing] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const list = useId()
  const name = (id: string) =>
    choices.find((choice) => choice.id === id)?.name ?? SYSTEM_LABELS[id] ?? 'Unknown label'
  const shown = choices.filter(
    (choice) =>
      !value.includes(choice.id) &&
      choice.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
  )
  const current = shown[Math.min(active, shown.length - 1)]
  const expanded = open && shown.length > 0
  const add = (choice: Choice) => {
    onChange([...value, choice.id])
    setQuery('')
    setActive(0)
    setBrowsing(false)
  }
  // The open list takes Escape before the Settings dialog does (window capture runs first).
  useEffect(() => {
    if (!expanded) return
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || document.activeElement !== input.current)
        return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
    }
    window.addEventListener('keydown', escape, true)
    return () => window.removeEventListener('keydown', escape, true)
  }, [expanded])
  return (
    <div className="label-field">
      <div
        className="label-tokens"
        onPointerDown={(event) => {
          if (event.target !== event.currentTarget) return
          event.preventDefault()
          input.current?.focus()
        }}
      >
        {value.map((id) => (
          <span className="chip" key={id}>
            {name(id)}
            <button
              type="button"
              aria-label={`Remove ${name(id)}`}
              onClick={() => onChange(value.filter((label) => label !== id))}
            >
              <CloseIcon size={12} />
            </button>
          </span>
        ))}
        <input
          ref={input}
          role="combobox"
          aria-label="Split labels"
          aria-expanded={expanded}
          aria-controls={list}
          aria-autocomplete="list"
          aria-activedescendant={expanded && current ? `${list}-${current.id}` : undefined}
          placeholder={value.length ? '' : 'Find label'}
          value={query}
          disabled={value.length >= 10}
          onFocus={() => setOpen(true)}
          onBlur={() => {
            setOpen(false)
            setBrowsing(false)
          }}
          onChange={(event) => {
            setQuery(event.target.value)
            setActive(0)
            setOpen(true)
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              const step = event.key === 'ArrowDown' ? 1 : -1
              if (!expanded) setOpen(true)
              else
                setActive(
                  (shown.length + Math.min(active, shown.length - 1) + step) % shown.length
                )
              setBrowsing(true)
            } else if (event.key === 'Enter' && expanded && current && (query.trim() || browsing)) {
              event.preventDefault()
              add(current)
            } else if (event.key === 'Backspace' && !query && value.length) {
              onChange(value.slice(0, -1))
            }
          }}
        />
      </div>
      {expanded && (
        <div role="listbox" id={list} className="label-options">
          {shown.map((choice, index) => (
            <div
              key={choice.id}
              role="option"
              id={`${list}-${choice.id}`}
              aria-selected={choice === current}
              ref={(element) => {
                if (element && choice === current) element.scrollIntoView?.({ block: 'nearest' })
              }}
              // Choosing keeps focus in the field.
              onPointerDown={(event) => {
                event.preventDefault()
                add(choice)
              }}
              onPointerMove={() => setActive(index)}
            >
              <TagIcon size={14} />
              {choice.name}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function ContentEditor({
  value,
  onSave,
  onCancel
}: {
  value: WorkflowContent
  onSave: (value: WorkflowContent) => Promise<void>
  onCancel: () => void
}) {
  // Main hands snippets and signatures over only once its probe window prepared them
  // (src/main/draft-html.ts); the editor's own document needs no asking (verdicts.ts).
  const own = useRef<EditorHtml | null>(null)
  if (!own.current) {
    own.current = new EditorHtml()
    if (value.html) own.current.kept.add(value.html)
  }
  const bodies = own.current
  useEffect(() => openEditor(bodies), [])
  openEditor(bodies)
  const [content, setContent] = useState(value),
    [error, setError] = useState(''),
    [link, setLink] = useState('')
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
          protocols: ['https', 'http', 'mailto'],
          isAllowedUri: (uri) => /^(https?:|mailto:)/i.test(uri)
        }
      })
    ],
    content: safeHtml(value.html),
    editorProps: {
      attributes: {
        class: 'compose-editor library-editor',
        role: 'textbox',
        'aria-label': 'Reusable content body'
      },
      transformPastedHTML: safePasted,
      handlePaste: (view, event) => pasted(view, event.clipboardData),
      handleDrop: (view, event) => pasted(view, (event as DragEvent).dataTransfer, event as DragEvent),
      handleDOMEvents: { copy: (_view, event) => copied(bodies, event), cut: (_view, event) => copied(bodies, event) }
    },
    onUpdate: ({ editor }) =>
      setContent((current) => ({
        ...current,
        // The editor's own document, written out: nothing to ask main about.
        html: bodies.wrote(editor.getHTML()),
        text: editor.getText({ blockSeparator: '\n' })
      }))
  })
  return (
    <form
      className="workflow-form"
      onSubmit={(event) => {
        event.preventDefault()
        void onSave(content).catch((error) => setError(message(error)))
      }}
    >
      <label>
        Title
        <input
          aria-label="Content title"
          value={content.title}
          required
          maxLength={100}
          onChange={(event) => setContent({ ...content, title: event.target.value })}
        />
      </label>
      {content.kind === 'signature' && (
        <>
          <label>
            From
            <input
              aria-label="Signature From"
              value={content.from}
              type="email"
              required
              onChange={(event) => setContent({ ...content, from: event.target.value })}
            />
          </label>
          {(['newMessage', 'reply', 'forward'] as const).map((policy) => (
            <Switch
              key={policy}
              label={{ newMessage: 'New messages', reply: 'Replies', forward: 'Forwards' }[policy]}
              checked={content[policy]}
              onChange={(checked) => setContent({ ...content, [policy]: checked })}
            />
          ))}
        </>
      )}
      <div className="button-row">
        <button type="button" onClick={() => editor?.chain().focus().toggleBold().run()}>
          Bold
        </button>
        <button type="button" onClick={() => editor?.chain().focus().toggleItalic().run()}>
          Italic
        </button>
        <input
          aria-label="Content link"
          placeholder="https://"
          value={link}
          onChange={(event) => setLink(event.target.value)}
        />
        <button
          type="button"
          disabled={!/^(https?:|mailto:)/i.test(link)}
          onClick={() => editor?.chain().focus().setLink({ href: link }).run()}
        >
          Link selection
        </button>
      </div>
      <EditorContent editor={editor} />
      {content.kind === 'snippet' && (
        <p className="setting-note">
          Variables: {'{{recipient.firstName}}'}, {'{{recipient.email}}'}, {'{{sender.name}}'}
        </p>
      )}
      {!!content.files.length && <p>{content.files.map((file) => file.filename).join(', ')}</p>}
      {error && <p role="alert">{error}</p>}
      <div className="workflow-actions">
        <button type="button" className="text-button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary">
          Save {content.kind}
        </button>
      </div>
    </form>
  )
}

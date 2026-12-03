import { parseable } from '../shared/html-cost'
import { fewTags, PROBE_LIMIT } from '../shared/html-size'

// Whether this window may prepare a body of mail HTML. Chromium can't be stopped while it parses or
// sanitizes, and some mail costs it seconds to minutes from a few kilobytes, so main first has every
// body that isn't short prepared in a window it can stop (src/main/probe.ts) and answers whether that
// finished in time: `ok`, or `heavy` (the body then shows as its text, as one `parseable` refuses
// does). Until main answers a body is `pending`: nothing of it is prepared, and the reader shows the
// message without its body. Kept for this window's life by the HTML itself, never a hash of it,
// so no body can pass for another; the least recently read go first.
export type Verdict = 'ok' | 'heavy' | 'pending'
const known = new Map<string, 'ok' | 'heavy'>()
const KNOWN_COUNT = 256,
  KNOWN_CHARS = 32_000_000
let knownChars = 0
const asked = new Map<string, Promise<'ok' | 'heavy'>>()
// Bodies whose request failed, by when: heavy for a few seconds, then asked again.
const failed = new Map<string, number>()
const RETRY_MS = 5000
const listeners = new Set<() => void>()
// The probe window's own page prepares every body it is given: it is the one that may be stopped.
let everything = false
export function prepareEverything() {
  everything = true
}

function remember(html: string, verdict: 'ok' | 'heavy') {
  if (known.has(html)) known.delete(html)
  else knownChars += html.length
  known.set(html, verdict)
  for (const oldest of known.keys()) {
    if (known.size <= 1 || (known.size <= KNOWN_COUNT && knownChars <= KNOWN_CHARS)) break
    known.delete(oldest)
    knownChars -= oldest.length
  }
}
// A verdict known here, read as used: the body on screen, read at every render, never ages out.
function recall(html: string) {
  const found = known.get(html)
  if (found) {
    known.delete(html)
    known.set(html, found)
  }
  return found
}

export function verdictOf(html: string): Verdict {
  if (!html || everything || fewTags(html) || inEditors(html)) return 'ok'
  const found = recall(html)
  if (found) return found
  const failedAt = failed.get(html)
  // A body whose request failed shows as text, also while it is asked again, then goes straight
  // to what main answers.
  if (failedAt !== undefined) {
    if (Date.now() - failedAt >= RETRY_MS && !asked.has(html)) ask(html)
    return 'heavy'
  }
  if (asked.has(html)) return 'pending'
  // What the synchronous count refuses (or is longer than any body main downloads) is heavy at once.
  if (html.length > PROBE_LIMIT || parseable(html) === null) {
    remember(html, 'heavy')
    return 'heavy'
  }
  ask(html)
  return 'pending'
}
const changed = () => {
  for (const listener of [...listeners]) listener()
}
function ask(html: string) {
  const probe = window.volplane?.probeBody
  // A request that fails says nothing of the body: answered as heavy (nothing is prepared without
  // main's answer) but not kept: once RETRY_MS has passed, whoever shows it reads it again and it is
  // asked again.
  const answer = (typeof probe === 'function' ? probe({ html }) : Promise.reject(new Error('No bridge'))).then(
    (verdict) => ({ verdict, keep: true }),
    () => ({ verdict: 'heavy' as const, keep: false })
  )
  asked.set(
    html,
    answer.then(({ verdict, keep }) => {
      asked.delete(html)
      if (keep) {
        failed.delete(html)
        remember(html, verdict)
      } else {
        failed.delete(html)
        failed.set(html, Date.now())
        if (failed.size > 64) failed.delete(failed.keys().next().value!)
        setTimeout(changed, RETRY_MS)
      }
      changed()
      return verdict
    })
  )
}

// The verdict once main has answered.
export function whenProbed(html: string): Promise<'ok' | 'heavy'> {
  const now = verdictOf(html)
  return now === 'pending' ? asked.get(html)! : Promise.resolve(now)
}

// Whether the window may prepare this HTML now, asking main nothing.
export const passed = (html: string) => !html || everything || fewTags(html) || inEditors(html) || recall(html) === 'ok'

// What a body main passed folds to: the probe window ran the same code on it. Returned as given.
export function admit(html: string) {
  if (html && !everything && !fewTags(html) && recall(html) !== 'ok') remember(html, 'ok')
  return html
}

// What one editor (a composer, the snippet editor) may prepare without asking, apart from the
// reader's verdicts so that nothing an editor does can push those out: the bodies main handed it
// (draft HTML reaches a window only once it passed, src/main/draft-html.ts; `kept` for good, as the
// body it started with, `latest` only the last ones), its own document written out (only the
// latest), and what it put on the clipboard itself (only the latest).
export class EditorHtml {
  kept = new Set<string>()
  latest = new Set<string>()
  own = ''
  copied = ''
  has(html: string) {
    return html === this.own || html === this.copied || this.latest.has(html) || this.kept.has(html)
  }
  // Returned as given.
  wrote(html: string) {
    this.own = html
    return html
  }
}
const editors = new Set<EditorHtml>()
function inEditors(html: string) {
  for (const editor of editors) if (editor.has(html)) return true
  return false
}
export function openEditor(editor: EditorHtml) {
  editors.add(editor)
  return () => void editors.delete(editor)
}

export function subscribeVerdicts(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

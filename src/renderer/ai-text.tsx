import { useRef, type ReactNode } from 'react'
import type { AiRequest } from '../shared/ai'
import { useStickToEnd } from './AiActivity'

// What AI text needs before its Markdown renderer loads (AiMarkdown.tsx, its own chunk): the
// citations it names, its plain text, and plain text that streams.

// A bracket cites one message, [m:ID], or several, [m:a, m:b].
export const CITATION = /(\[m:[A-Za-z0-9_,:\s-]{1,512}\])/
export const citationIds = (part: string) => {
  const inner = /^\[m:([A-Za-z0-9_,:\s-]{1,512})\]$/.exec(part)?.[1]
  return inner
    ? inner
        .split(/[,\s]+/)
        .map((id) => id.replace(/^m:/, ''))
        .filter((id) => /^[A-Za-z0-9_-]{1,128}$/.test(id))
    : []
}
export function citationOrder(text: string) {
  const order: string[] = []
  for (const part of text.split(CITATION))
    for (const id of citationIds(part)) if (!order.includes(id)) order.push(id)
  return order
}
// Citation markers and emphasis are for the reader; a copied answer is plain text.
export const plainText = (text: string) =>
  text
    .split(CITATION)
    .filter((part) => !citationIds(part).length)
    .join('')
    .replace(/(\*\*|__|~~)(\S(?:.*?\S)?)\1/g, '$2')
    .replace(/(^|[^*\w])\*(\S(?:[^*\n]*?\S)?)\*/g, '$1$2')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/ {2,}/g, ' ')
// The length of the shared start of two strings.
export const common = (a: string, b: string) => {
  const limit = Math.min(a.length, b.length)
  let index = 0
  while (index < limit && a.charCodeAt(index) === b.charCodeAt(index)) index++
  return index
}

// Newly arrived text keeps a fresh key, so its fade starts again for every new chunk.
export function Fresh({ from, children }: { from: string; children?: ReactNode }) {
  return (
    <span key={from} className="ai-fresh">
      {children}
    </span>
  )
}

// Plain text that streams (drafts and reply bodies): new text fades in and a caret follows it.
export function StreamingText({ text, streaming }: { text: string; streaming: boolean }) {
  const shown = useRef({ text: '', from: 0 })
  if (shown.current.text !== text)
    shown.current = { text, from: streaming ? common(shown.current.text, text) : text.length }
  if (!streaming) return <>{text}</>
  const from = Math.min(shown.current.from, text.length)
  return (
    <>
      {text.slice(0, from)}
      {from < text.length && <Fresh from={String(from)}>{text.slice(from)}</Fresh>}
      <span className="ai-caret" aria-hidden="true" />
    </>
  )
}

// A suggested draft body: plain text, as it will be inserted, following its end while it streams.
export function AiDraft({ request }: { request: AiRequest | null }) {
  const box = useRef<HTMLParagraphElement>(null)
  const text = request?.text ?? ''
  useStickToEnd(box, text)
  const streaming = request?.state === 'streaming'
  return (
    <p
      ref={box}
      className={streaming ? 'ai-draft streaming' : request?.state === 'completed' ? 'ai-draft' : 'ai-draft ai-partial'}
    >
      <StreamingText text={text} streaming={streaming} />
    </p>
  )
}

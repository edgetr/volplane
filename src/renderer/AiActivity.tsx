import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { AiRequest } from '../shared/ai'

// What a streaming request is doing, from main's progress fields: waiting for the provider,
// thinking (the provider reported reasoning), writing (answer text arrived), or done.
export type AiPhase = 'compacting' | 'waiting' | 'thinking' | 'writing' | 'done'
export function aiPhase(request: AiRequest): AiPhase {
  if (request.state !== 'streaming') return 'done'
  if (request.compacting) return 'compacting'
  if (request.text) return 'writing'
  if (request.thinkingStartedAt === undefined) return 'waiting'
  return request.thinkingEndedAt === undefined ? 'thinking' : 'writing'
}
export const elapsedLabel = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

// Seconds since `since`, ticking on whole seconds in its own state so a tick re-renders only
// this label. Nothing shows before `after` milliseconds.
export function Elapsed({ since, after = 0 }: { since: number; after?: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const tick = () => {
      const current = Date.now()
      setNow(current)
      timer = setTimeout(tick, 1000 - ((current - since) % 1000))
    }
    timer = setTimeout(tick, 1000 - ((Date.now() - since) % 1000))
    return () => clearTimeout(timer)
  }, [since])
  const ms = now - since
  return ms < after ? null : <span className="ai-elapsed">{elapsedLabel(ms)}</span>
}

// shadcn AI Elements Trace composition. The icon and title are the only
// moving parts. They use the real stream phase, never an elapsed-time guess.
function TraceIcon({ phase }: { phase: AiPhase }) {
  return (
    <svg className="ai-trace-icon" data-phase={phase} width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      {phase === 'compacting' ? (
        <g fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
          <path d="M3 3h10" /><path d="M2 8h12" /><path d="M3 13h10" />
        </g>
      ) : (
        <g fill="currentColor">
          <circle cx="3" cy="8" r="1.65" /><circle cx="8" cy="8" r="1.65" /><circle cx="13" cy="8" r="1.65" />
        </g>
      )}
    </svg>
  )
}

function Chevron() {
  return (
    <svg className="ai-chevron" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" focusable="false">
      <path d="M3.5 2l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// Keeps a scrolled box pinned to its end while content arrives, until the user scrolls up;
// scrolling back to the end pins it again. Adapted from shadcn-ui/chatbot-template's message
// scroller (MIT), components/ui/message-scroller.tsx.
export function useStickToEnd(ref: RefObject<HTMLElement | null>, content: unknown) {
  const pinned = useRef(true)
  useEffect(() => {
    const element = ref.current
    if (!element) return
    const scrolled = () => {
      pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 8
    }
    element.addEventListener('scroll', scrolled, { passive: true })
    return () => element.removeEventListener('scroll', scrolled)
  }, [ref])
  useLayoutEffect(() => {
    const element = ref.current
    if (element && pinned.current) element.scrollTop = element.scrollHeight
  }, [ref, content])
}

function Reasoning({ text }: { text: string }) {
  const box = useRef<HTMLDivElement>(null)
  useStickToEnd(box, text)
  return (
    <div ref={box} className="ai-trace" role="log" aria-label="Reasoning">
      {text}
    </div>
  )
}

// The progress line of an AI request and, when the model thought, its reasoning trace: a
// shimmering "Thinking" with live reasoning that opens while the model thinks and closes once
// it writes, then "Thought for 12s", which stays and can be reopened. The pattern follows
// shadcn-ui/chatbot-template's reasoning part (MIT), components/parts/reasoning-part.tsx.
export function AiActivity({
  request,
  model,
  notice
}: {
  request: AiRequest
  // The model's name, shown while waiting for it.
  model: ReactNode
  // The free router's retry notice, shown on hover of the retry line.
  notice?: string | null
}) {
  // Undefined follows the phase (open while thinking); a click makes it the person's choice.
  const [open, setOpen] = useState<boolean>()
  useEffect(() => setOpen(undefined), [request.id, request.attempt])
  const phase = aiPhase(request)
  const thinking = phase === 'thinking'
  const started = request.thinkingStartedAt
  const reasoning = request.thinking?.trim() ?? ''
  const expanded = !!reasoning && (open ?? thinking)
  const retrying = (request.attempt ?? 1) > 1
  // Like the template, a finished thought reads in whole seconds and never as zero.
  const duration =
    started === undefined ? 0 : Math.max(1, Math.round(((request.thinkingEndedAt ?? started) - started) / 1000))
  const trace = started !== undefined && (
    <>
      {thinking && <TraceIcon phase={phase} />}
      {thinking ? <span className="ai-shimmer">Thinking</span> : <span>Thought for</span>}
      {thinking ? (
        <Elapsed since={started} after={1000} />
      ) : (
        <span className="ai-elapsed">{elapsedLabel(duration * 1000)}</span>
      )}
    </>
  )
  // In the order it happened: the thought, then waiting or writing.
  return (
    <>
      {trace &&
        (reasoning ? (
          <button
            type="button"
            className={thinking ? 'ai-trace-toggle ai-activity' : 'ai-trace-toggle'}
            aria-expanded={expanded}
            onClick={() => setOpen(!expanded)}
          >
            {trace}
            <Chevron />
          </button>
        ) : (
          <span className={thinking ? 'ai-thought ai-activity' : 'ai-thought'} role={thinking ? 'status' : undefined}>
            {trace}
          </span>
        ))}
      {phase === 'compacting' && (
        <span className="ai-activity" role="status">
          <TraceIcon phase={phase} />
          <span className="ai-shimmer">Compacting conversation…</span>
          <Elapsed since={request.startedAt} after={1000} />
        </span>
      )}
      {(phase === 'waiting' || phase === 'writing') && (
        <span
          className="ai-activity"
          role="status"
          title={phase === 'waiting' && retrying ? (notice ?? undefined) : undefined}
        >
          <TraceIcon phase={phase} />
          <span className="ai-shimmer">
            {phase === 'writing' ? 'Writing…' : retrying ? 'Trying another free model' : <>Waiting for {model}</>}
          </span>
          {phase === 'waiting' && <Elapsed since={request.startedAt} after={2000} />}
        </span>
      )}
      {expanded && <Reasoning text={reasoning} />}
    </>
  )
}

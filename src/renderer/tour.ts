import { useEffect, useRef, useState } from 'react'
import type { CommandId } from '../shared/commands'

// The one-time welcome: coach marks on the real Inbox, one at a time, each pointing at the part of
// the window it teaches and moving on when the user does the thing. Nothing is opened or done for
// the user; nothing takes focus. Skip or Escape ends it at any step.
export type TourStep = 'move' | 'archive' | 'undo' | 'reply' | 'palette' | 'clean'
export const ORDER: TourStep[] = ['move', 'archive', 'undo', 'reply', 'palette', 'clean']
// The commands that complete each step.
const DONE_BY: Record<Exclude<TourStep, 'clean'>, CommandId[]> = {
  move: ['next', 'previous'],
  archive: ['archive'],
  undo: ['undo'],
  reply: ['reply', 'replyAll', 'forward'],
  palette: ['palette']
}

// The step on screen, and what moves it: `did` is told every command the window runs while the
// welcome shows (`active`).
export function useTour(pending: boolean, active: boolean, hasRows: boolean, canArchive: boolean) {
  const [step, setStep] = useState<TourStep>('move')
  const [restart, setRestart] = useState(0)
  // A tour starts from its first step each time it is asked for (the first launch, a replay).
  useEffect(() => {
    if (pending) setStep('move')
  }, [pending, restart])
  // Without conversations to move through, archive or reply to, the mail steps are skipped; an
  // account that can't change mail now (signed out, read-only) skips archiving and its Undo.
  const shown: TourStep =
    !hasRows && ['move', 'archive', 'undo', 'reply'].includes(step)
      ? 'palette'
      : !canArchive && ['archive', 'undo'].includes(step)
        ? 'reply'
        : step
  const latest = useRef({ active, shown })
  latest.current = { active, shown }
  const did = (id: CommandId) => {
    const { active, shown } = latest.current
    if (!active || shown === 'clean' || !DONE_BY[shown].includes(id)) return
    setStep(ORDER[ORDER.indexOf(shown) + 1]!)
  }
  return { step: shown, did, replay: () => setRestart((value) => value + 1) }
}

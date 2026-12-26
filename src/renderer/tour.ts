import { useEffect, useRef, useState } from 'react'
import type { CommandId } from '../shared/commands'

// The one-time welcome: coach marks on the real Inbox, one at a time, each pointing at the part of
// the window it teaches and moving on when the user does the thing. Nothing is opened or done for
// the user; nothing takes focus. Skip or Escape ends it at any step.
export type TourStep = 'move' | 'archive' | 'undo' | 'reply' | 'palette' | 'clean'
const ORDER: TourStep[] = ['move', 'archive', 'undo', 'reply', 'palette', 'clean']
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
export function useTour(pending: boolean, active: boolean, rowCount: number, canArchive: boolean, finish: () => void) {
  const [step, setStep] = useState<TourStep>('move')
  const [restart, setRestart] = useState(0)
  // A tour starts from its first step each time it is asked for (the first launch, a replay).
  useEffect(() => {
    if (pending) setStep('move')
  }, [pending, restart])
  // One conversation has nowhere to move. Leave Undo in place if the last
  // conversation just left, even while the list is empty.
  const steps = ORDER.filter((value) => {
    switch (value) {
      case 'move': return rowCount > 1
      case 'archive':
      case 'clean': return canArchive && rowCount > 1
      case 'undo': return canArchive && (rowCount > 1 || step === 'undo')
      case 'reply': return rowCount > 0
      case 'palette': return true
    }
  })
  const shown = steps.find((value) => ORDER.indexOf(value) >= ORDER.indexOf(step)) ?? 'palette'
  const current = { active, shown, steps, empty: rowCount === 0, finish }
  const latest = useRef(current)
  latest.current = current
  const did = (id: CommandId) => {
    const { active, shown, steps, empty, finish } = latest.current
    if (!active || shown === 'clean') return
    if (empty && shown === 'palette' && id === 'compose') return finish()
    if (!DONE_BY[shown].includes(id)) return
    const next = steps[steps.indexOf(shown) + 1]
    if (next) setStep(next)
    else finish()
  }
  return { step: shown, steps, did, replay: () => setRestart((value) => value + 1) }
}

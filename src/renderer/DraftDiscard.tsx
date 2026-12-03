import { useEffect, useRef, useState } from 'react'
import type { DraftView } from '../shared/drafts'
import { Kbd, errorMessage } from './ui'

// How long Undo is offered before a discarded draft really goes, as long as undo send waits.
export const DISCARD_UNDO = 10000

// A draft discarded from the composer goes at once from view, and from storage (and Gmail) only
// once Undo has passed, like undo send's delay before the provider call. Until then the stored
// draft is untouched, so Undo simply opens it again (or, for one discarded from a list, puts it
// back there). Every discard waits out its own full period,
// however many follow it; Undo brings back the newest first. A window that closes or reloads
// meanwhile keeps every draft still waiting, as quitting keeps a send that was still waiting.
export function useDraftDiscard(
  reopen: (id: string) => void,
  report: (message: string) => void,
  reopenAccount?: (draft: DraftView) => void
) {
  // Discards still waiting out their Undo, oldest first.
  const [waiting, setWaiting] = useState<DraftView[]>([])
  const queue = useRef<DraftView[]>([])
  // What Undo does for a discard that doesn't reopen its draft.
  const restores = useRef(new Map<string, () => void>())
  const permits = useRef(new Map<string, Promise<{ permit?: string; dueAt?: number; error?: string }>>())
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  // Discards sent to the draft owner and not yet answered: still out of view.
  const [settling, setSettling] = useState<string[]>([])
  const settlingDrafts = useRef(new Map<string, DraftView>())
  const latest = useRef({ reopen, report, reopenAccount })
  latest.current = { reopen, report, reopenAccount }
  const keyFor = (draft: Pick<DraftView, 'id' | 'accountId'>) =>
    JSON.stringify([draft.accountId, draft.id])
  const take = (target: Pick<DraftView, 'id' | 'accountId'>) => {
    const key = keyFor(target)
    clearTimeout(timers.current.get(key))
    timers.current.delete(key)
    const draft = queue.current.find((value) => keyFor(value) === key) ?? null
    queue.current = queue.current.filter((value) => keyFor(value) !== key)
    setWaiting(queue.current)
    return draft
  }
  const commit = (draft: DraftView) => {
    const key = keyFor(draft)
    settlingDrafts.current.set(key, draft)
    setSettling((ids) => [...ids, key])
    const permit = permits.current.get(key)
    permits.current.delete(key)
    void Promise.resolve(permit).then(async value => {
      if (value?.dueAt && value.dueAt > Date.now()) await new Promise(resolve => setTimeout(resolve, value.dueAt! - Date.now()))
      if (value?.error) throw new Error(value.error)
      return window.volplane.discardDraft({ accountId: draft.accountId, id: draft.id, revision: draft.revision, ...(value?.permit ? { permit: value.permit } : {}) })
    })
      .then((value) => {
        if (value.state !== 'discarded')
          latest.current.report('Gmail changed this draft, so it was kept. Review it in Drafts.')
      })
      .catch((error) => latest.current.report(errorMessage(error)))
      .finally(() => {
        settlingDrafts.current.delete(key)
        setSettling((ids) => ids.filter((id) => id !== key))
      })
  }
  useEffect(
    () => () => {
      for (const timer of timers.current.values()) clearTimeout(timer)
    },
    []
  )
  return {
    // The newest discard still waiting: the one the toast and Undo are for.
    pending: waiting.at(-1) ?? null,
    hidden: [
      ...waiting.map((draft) => draft.id),
      ...settling.flatMap((key) => settlingDrafts.current.get(key)?.id ?? [])
    ],
    hiddenFor: (accountId: string | null) => [
      ...waiting.filter((draft) => draft.accountId === accountId).map((draft) => draft.id),
      ...settling.flatMap((key) => {
        const draft = settlingDrafts.current.get(key)
        return draft?.accountId === accountId ? [draft.id] : []
      })
    ],
    start(draft: DraftView, restore?: () => void) {
      const key = keyFor(draft)
      take(draft)
      if (restore) restores.current.set(key, restore)
      else restores.current.delete(key)
      if (window.volplane.prepareDraftDiscard) permits.current.set(key, window.volplane.prepareDraftDiscard({ accountId: draft.accountId, id: draft.id, revision: draft.revision }).catch(cause => ({ error: errorMessage(cause) })))
      queue.current = [...queue.current, draft]
      setWaiting(queue.current)
      timers.current.set(
        key,
        setTimeout(() => {
          const due = take(draft)
          restores.current.delete(key)
          if (due) commit(due)
        }, DISCARD_UNDO)
      )
    },
    undo() {
      const newest = queue.current.at(-1)
      if (!newest) return
      take(newest)
      const reserved = permits.current.get(keyFor(newest))
      permits.current.delete(keyFor(newest))
      void reserved?.then(value => value.permit ? window.volplane.cancelDraftDiscard({ permit: value.permit }).catch(() => {}) : undefined)
      const restore = restores.current.get(keyFor(newest))
      restores.current.delete(keyFor(newest))
      if (restore) restore()
      else if (latest.current.reopenAccount) latest.current.reopenAccount(newest)
      else latest.current.reopen(newest.id)
    }
  }
}

export function DiscardToast({ binding, onUndo }: { binding: string; onUndo: () => void }) {
  return (
    <div className="toast" role="status">
      <span className="toast-text">Draft discarded</span>
      <button className="text-button" onClick={onUndo}>
        Undo
        <Kbd binding={binding} />
      </button>
    </div>
  )
}

import { createElement, use, useEffect, useRef, useState, type ComponentType } from 'react'

// Parts of the window that aren't on the inbox, list and reader path load as their own chunks:
// the composer (Tiptap), Settings and the writing style studio, Ask AI, schedules, the AI markdown
// renderer and the welcome. Each is asked for once the window is idle after its first paint (`preloadAll`), so
// by the time the user opens one it is already here and renders in the same commit: a loaded part
// never suspends, which keeps focus moves and keyboard flows exactly as they were. One opened
// before it arrived shows nothing (or its fallback) for the moment it takes to load.
type Loader<P> = () => Promise<ComponentType<P>>
export type LazyPart<P> = ComponentType<P> & { preload: () => Promise<unknown>; loaded: () => boolean }

const parts: (() => Promise<unknown>)[] = []

export function lazyPart<P extends object>(load: Loader<P>): LazyPart<P> {
  let loaded: ComponentType<P> | null = null
  let pending: Promise<ComponentType<P>> | null = null
  const preload = () =>
    (pending ??= load().then(
      (component) => (loaded = component),
      (error: unknown) => {
        // A failed load is tried again the next time the part is wanted.
        pending = null
        throw error
      }
    ))
  function Lazy(props: P) {
    if (loaded) return createElement(loaded, props)
    return createElement(use(preload()), props)
  }
  parts.push(() => preload().catch(() => {}))
  return Object.assign(Lazy, { preload, loaded: () => !!loaded })
}

// Every part, loaded in the background. Tests call it before rendering so parts render at once.
export const preloadAll = () => Promise.all(parts.map((load) => load()))

// Whether a part is here, asking for it while `wanted`. A dialog whose content is a lazy part opens
// only once that content is here (`open && useLoaded(part, open, failed)`), so the dialog's first
// focus lands in its content (Settings' section list, the Scheduled list) rather than on an empty
// dialog. A load that fails calls `failed`, which drops the request to open (so nothing waits on a
// dialog that won't come) and says so; the next request loads again.
export function useLoaded(part: Pick<LazyPart<object>, 'preload' | 'loaded'>, wanted: boolean, failed: (error: unknown) => void) {
  const [, arrived] = useState(0)
  const onFailed = useRef(failed)
  onFailed.current = failed
  const ready = part.loaded()
  useEffect(() => {
    if (!wanted || ready) return
    let active = true
    part.preload().then(
      () => active && arrived((value) => value + 1),
      (error: unknown) => active && onFailed.current(error)
    )
    return () => {
      active = false
    }
  }, [wanted, ready])
  return ready
}

// After the first paint, when the window has nothing else to do.
export function preloadWhenIdle() {
  const start = () => void preloadAll()
  if (typeof requestIdleCallback === 'function') requestIdleCallback(start, { timeout: 3000 })
  else setTimeout(start, 500)
}

export const Composer = lazyPart(() => import('./Composer').then((module) => module.Composer))
export const SettingsContent = lazyPart(() => import('./Settings').then((module) => module.SettingsContent))
export const StyleStudio = lazyPart(() => import('./WritingStyle').then((module) => module.StyleStudio))
export const AskAi = lazyPart(() => import('./AskAi').then((module) => module.AskAi))
export const Schedules = lazyPart(() => import('./Schedules').then((module) => module.Schedules))
export const SchedulePicker = lazyPart(() => import('./Schedules').then((module) => module.SchedulePicker))
export const Tour = lazyPart(() => import('./Welcome').then((module) => module.Tour))
export const AiText = lazyPart(() => import('./AiMarkdown').then((module) => module.AiText))

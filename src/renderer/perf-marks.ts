// Timings of what the user waits for, as User Timing measures the window's DevTools and the
// performance checks (`npm run perf`, tests) read: `volplane:view` from a view asked for to its
// rows drawn, `volplane:open` from a conversation asked for to its reader drawn. A new request of
// the same kind replaces one still waiting; the last 100 of each are kept.
export type Timed = 'view' | 'open'
const started = new Map<Timed, { at: number; detail: string }>()
const KEPT = 100

export function timingStart(kind: Timed, detail = '') {
  started.set(kind, { at: performance.now(), detail })
}

// Ends a timing once the frame after the change is drawn.
export function timingEnd(kind: Timed) {
  const start = started.get(kind)
  if (!start) return
  started.delete(kind)
  const done = () => {
    const name = `volplane:${kind}`
    try {
      if (performance.getEntriesByName(name, 'measure').length >= KEPT) performance.clearMeasures(name)
      performance.measure(name, { start: start.at, end: performance.now(), detail: start.detail })
    } catch {
      // A timeline without User Timing measures nothing.
    }
  }
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(done, 0))
  else done()
}

export const timings = (kind: Timed) =>
  performance.getEntriesByName(`volplane:${kind}`, 'measure').map((entry) => entry.duration)

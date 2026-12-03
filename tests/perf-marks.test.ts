import { afterEach, expect, it, vi } from 'vitest'
import { timingEnd, timingStart, timings } from '../src/renderer/perf-marks'

afterEach(() => {
  performance.clearMeasures()
  vi.useRealTimers()
})

it('measures from a request to the frame after its change is drawn, the newest request winning', async () => {
  timingStart('view', 'first')
  timingStart('view', 'second')
  timingEnd('view')
  // Nothing waits any more: a second end measures nothing.
  timingEnd('view')
  await new Promise((resolve) => setTimeout(resolve, 60))
  const entries = performance.getEntriesByName('volplane:view', 'measure') as PerformanceMeasure[]
  expect(entries).toHaveLength(1)
  expect(entries[0]!.detail).toBe('second')
  expect(timings('view')[0]).toBeGreaterThanOrEqual(0)
  expect(timings('open')).toEqual([])
})

it('keeps at most the last hundred of each', async () => {
  for (let index = 0; index < 130; index++) {
    timingStart('open', String(index))
    timingEnd('open')
  }
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(timings('open').length).toBeLessThanOrEqual(100)
})

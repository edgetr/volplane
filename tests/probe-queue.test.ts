// @vitest-environment node
// The probe window's queue and verdicts (src/main/probe-queue.ts), with a stand-in for the window:
// each body "prepares" until the check finishes it, takes the renderer down, or never returns.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Interrupted, Probes, type ProbeHost } from '../src/main/probe-queue'

type Started = { input: string; finish: () => void; crash: (error?: Error) => void; begin: () => void; stopped: boolean; fresh: boolean }
function host(limit = 2500) {
  const started: Started[] = []
  let sleeps = 0,
    foreground = true,
    // Each run's window is fresh unless a check says otherwise.
    fresh = false,
    // Whether the page begins at once or waits for the check's `begin`.
    handOver = true
  const value: ProbeHost<string> = {
    limit: () => limit,
    sleeps: () => sleeps,
    foreground: () => foreground,
    async run(input) {
      if (input === 'unloadable') throw new Error('The window did not load')
      let finish!: () => void, crash!: (error?: Error) => void, begin!: () => void
      const began = new Promise<void>((resolve) => (begin = resolve))
      const done = new Promise((resolve, reject) => {
        finish = () => resolve(true)
        crash = (error = new Error('gone')) => reject(error)
      })
      const entry: Started = { input, finish, crash, begin, stopped: false, fresh }
      started.push(entry)
      if (handOver) begin()
      return { started: began, done, fresh, stop: () => void (entry.stopped = true) }
    }
  }
  return {
    value,
    started,
    sleep: () => sleeps++,
    background: (value: boolean) => (foreground = !value),
    freshWindows: (value: boolean) => (fresh = value),
    slowHandOver: () => (handOver = false)
  }
}
// Lets the queue's promise chains settle.
const settle = () => vi.advanceTimersByTimeAsync(0)

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

it('prepares one body at a time, the most recently asked first, and keeps each verdict', async () => {
  const { value, started } = host()
  const probes = new Probes(value)
  const first = probes.probe('a', 'a')
  void probes.probe('b', 'b')
  void probes.probe('c', 'c')
  await settle()
  expect(started.map((entry) => entry.input)).toEqual(['a'])
  started[0]!.finish()
  expect(await first).toBe('ok')
  await settle()
  expect(started.map((entry) => entry.input)).toEqual(['a', 'c'])
  // Asking again moves a waiting body ahead of the rest.
  void probes.probe('d', 'd')
  void probes.probe('b', 'b')
  started[1]!.finish()
  await settle()
  expect(started.map((entry) => entry.input)).toEqual(['a', 'c', 'b'])
  expect(probes.known('a')).toBe('ok')
  expect(await probes.probe('a', 'a')).toBe('ok')
  expect(started.filter((entry) => entry.input === 'a')).toHaveLength(1)
})

it('puts bodies a window asks for ahead of those main prepares ahead', async () => {
  const { value, started } = host()
  const probes = new Probes(value)
  void probes.probe('open', 'open')
  probes.ahead('next', 'next')
  probes.ahead('after', 'after')
  void probes.probe('asked', 'asked')
  await settle()
  started[0]!.finish()
  await settle()
  expect(started.map((entry) => entry.input)).toEqual(['open', 'asked'])
  started[1]!.finish()
  await settle()
  expect(started.map((entry) => entry.input)).toEqual(['open', 'asked', 'after'])
  const next = probes.probe('next', 'next')
  started[2]!.finish()
  await settle()
  started[3]!.finish()
  expect(await next).toBe('ok')
})

it('calls a body heavy when preparing it outlasts the limit or takes the renderer down, and ends that renderer', async () => {
  const { value, started } = host(2500)
  const probes = new Probes(value)
  const slow = probes.probe('slow', 'slow')
  const after = probes.probe('after', 'after')
  await settle()
  await vi.advanceTimersByTimeAsync(2499)
  expect(started[0]!.stopped).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(await slow).toBe('heavy')
  expect(started[0]!.stopped).toBe(true)
  await settle()
  expect(started[1]!.input).toBe('after')
  await vi.advanceTimersByTimeAsync(2000)
  started[1]!.finish()
  expect(await after).toBe('ok')
  const gone = probes.probe('gone', 'gone')
  await settle()
  started[2]!.crash()
  expect(await gone).toBe('heavy')
  expect(probes.known('gone')).toBe('heavy')
})

it('times a body from when the page begins on it, not while the window loads or takes it', async () => {
  const { value, started, slowHandOver } = host(2500)
  slowHandOver()
  const probes = new Probes(value)
  const body = probes.probe('body', 'body')
  await settle()
  // Ten seconds handing it over count for nothing.
  await vi.advanceTimersByTimeAsync(10000)
  expect(started[0]!.stopped).toBe(false)
  started[0]!.begin()
  await settle()
  await vi.advanceTimersByTimeAsync(2000)
  started[0]!.finish()
  expect(await body).toBe('ok')
})

it('answers a run that says nothing of the body without keeping it: a window that would not load, one closed under it, a limit passed in the background', async () => {
  const { value, started, background } = host(2500)
  const probes = new Probes(value)
  expect(await probes.probe('unloadable', 'unloadable')).toBe('unknown')
  expect(probes.known('unloadable')).toBeUndefined()
  // Closed under it (the main window went).
  const cut = probes.probe('cut', 'cut')
  await settle()
  started[0]!.crash(new Interrupted('closed'))
  expect(await cut).toBe('unknown')
  expect(probes.known('cut')).toBeUndefined()
  // Timed out while no Volplane window was in view.
  background(true)
  const hidden = probes.probe('hidden', 'hidden')
  await settle()
  await vi.advanceTimersByTimeAsync(2500)
  expect(await hidden).toBe('unknown')
  expect(started[1]!.stopped).toBe(true)
  // Asked again, it runs again.
  background(false)
  const again = probes.probe('hidden', 'hidden')
  await settle()
  expect(started).toHaveLength(3)
  started[2]!.finish()
  expect(await again).toBe('ok')
})

it('runs a body once more when its first run timed out in a new window, and only then calls it heavy', async () => {
  const { value, started, freshWindows } = host(2500)
  freshWindows(true)
  const probes = new Probes(value)
  const body = probes.probe('body', 'body')
  await settle()
  await vi.advanceTimersByTimeAsync(2500)
  await settle()
  expect(started).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(2500)
  expect(await body).toBe('heavy')
  // The same once more succeeds when the warm run finishes in time.
  const other = probes.probe('other', 'other')
  await settle()
  await vi.advanceTimersByTimeAsync(2500)
  await settle()
  started.at(-1)!.finish()
  expect(await other).toBe('ok')
})

it('prepares a body again when the computer slept while it ran, rather than calling it heavy', async () => {
  const { value, started, sleep } = host(2500)
  const probes = new Probes(value)
  const body = probes.probe('body', 'body')
  await settle()
  sleep()
  await vi.advanceTimersByTimeAsync(2500)
  expect(started[0]!.stopped).toBe(true)
  await settle()
  expect(started).toHaveLength(2)
  started[1]!.finish()
  expect(await body).toBe('ok')
})

it('prepares a body again when the limit fired long after it was due (the process stood still)', async () => {
  const { value, started } = host(2500)
  const probes = new Probes(value)
  const body = probes.probe('body', 'body')
  await settle()
  vi.setSystemTime(Date.now() + 60000)
  await vi.advanceTimersByTimeAsync(2500)
  expect(started).toHaveLength(2)
  started[1]!.finish()
  expect(await body).toBe('ok')
})

it('forgets the least recently used verdicts past its size', async () => {
  const { value, started } = host()
  const probes = new Probes(value, 2)
  for (const key of ['a', 'b']) {
    const verdict = probes.probe(key, key)
    await settle()
    started.at(-1)!.finish()
    await verdict
  }
  expect(probes.known('a')).toBe('ok')
  const c = probes.probe('c', 'c')
  await settle()
  started.at(-1)!.finish()
  await c
  expect(probes.known('b')).toBeUndefined()
  expect(probes.known('a')).toBe('ok')
  expect(probes.known('c')).toBe('ok')
})

it('drops what waits when nothing is left to show it, and says when it has nothing left to prepare', async () => {
  const { value, started } = host()
  const idle = vi.fn()
  const probes = new Probes(value, 10, idle)
  const body = probes.probe('a', 'a')
  const waiting = probes.probe('b', 'b')
  probes.ahead('c', 'c')
  await settle()
  probes.clear()
  expect(await waiting).toBe('unknown')
  started[0]!.finish()
  expect(await body).toBe('ok')
  await settle()
  // Nothing more runs; the queue is idle.
  expect(started).toHaveLength(1)
  expect(idle).toHaveBeenCalledTimes(1)
  // Asked again later, it runs; once stopped (Quit), nothing does.
  const later = probes.probe('b', 'b')
  await settle()
  started.at(-1)!.finish()
  expect(await later).toBe('ok')
  probes.stop()
  expect(await probes.probe('d', 'd')).toBe('unknown')
  expect(started).toHaveLength(2)
})

it('answers a body that passed in an earlier run without preparing it, and keeps only passes', async () => {
  const { value, started } = host()
  const kept = new Set(['earlier'])
  const probes = new Probes({ ...value, passed: (key) => kept.has(key), pass: (key) => void kept.add(key) })
  await expect(probes.probe('earlier', 'earlier')).resolves.toBe('ok')
  expect(started).toEqual([])
  const fine = probes.probe('fine', 'fine')
  await settle()
  started[0]!.finish()
  await expect(fine).resolves.toBe('ok')
  expect(kept.has('fine')).toBe(true)
  const heavy = probes.probe('heavy', 'heavy')
  await settle()
  started[1]!.crash()
  await expect(heavy).resolves.toBe('heavy')
  expect(kept.has('heavy')).toBe(false)
})

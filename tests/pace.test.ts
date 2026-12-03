// @vitest-environment node
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SLACK, Ticker, throttled } from '../src/main/ticker'
import {
  BackgroundGate,
  backgroundGate,
  backgroundMode,
  IDLE_AFTER,
  Pacer,
  POLL,
  pollEvery,
  PRESENCE_EVERY,
  SLOW_STEP,
  TRIM_AFTER,
  type Activity
} from '../src/main/pace'
import { deferredStart } from '../src/main/startup'
import { MailRepository } from '../src/data/repository'
import { Backfill, Prefetch } from '../src/main/mail/backfill'
import type { Message, Thread } from '../src/shared/contracts'

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 })
})
afterEach(() => {
  vi.useRealTimers()
  backgroundGate.set('run')
})

describe('one clock for periodic work', () => {
  it('wakes once for every job due within a second, each on its own period', async () => {
    const ticker = new Ticker()
    const runs: string[] = []
    ticker.every(1000, () => runs.push('second'))
    ticker.every(5000, () => runs.push('five'))
    ticker.every(60000, () => runs.push('minute'), 2500)
    const timers = vi.getTimerCount()
    expect(timers).toBe(1)
    await vi.advanceTimersByTimeAsync(5000)
    expect(runs.filter((run) => run === 'second')).toHaveLength(5)
    expect(runs.filter((run) => run === 'five')).toHaveLength(1)
    expect(runs.filter((run) => run === 'minute')).toHaveLength(1)
    // Still one timer for all of them.
    expect(vi.getTimerCount()).toBe(1)
  })
  it('reads a changing period after each run, and stops when nothing is registered', async () => {
    const ticker = new Ticker()
    let period = 30000
    const run = vi.fn()
    const stop = ticker.every(() => period, run)
    await vi.advanceTimersByTimeAsync(30000)
    expect(run).toHaveBeenCalledTimes(1)
    // The run already scheduled keeps its time; the one after it takes the new period.
    period = 300000
    await vi.advanceTimersByTimeAsync(30000)
    expect(run).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(299000)
    expect(run).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(run).toHaveBeenCalledTimes(3)
    stop()
    expect(ticker.size()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('brings a job forward when its period shortens', async () => {
    const ticker = new Ticker()
    const run = vi.fn()
    let period = 300000
    ticker.every(() => period, run)
    await vi.advanceTimersByTimeAsync(40000)
    period = 30000
    ticker.reschedule(run, ticker.time() - 40000)
    await vi.advanceTimersByTimeAsync(SLACK)
    expect(run).toHaveBeenCalledTimes(1)
  })
  it('keeps its periods when the wall clock is set back or forward', async () => {
    const ticker = new Ticker()
    const second = vi.fn()
    const minute = vi.fn()
    ticker.every(1000, second)
    ticker.every(60000, minute)
    await vi.advanceTimersByTimeAsync(3000)
    expect(second).toHaveBeenCalledTimes(3)
    // Two minutes back: the one-second check goes on every second.
    vi.setSystemTime(Date.now() - 120000)
    await vi.advanceTimersByTimeAsync(3000)
    expect(second).toHaveBeenCalledTimes(6)
    // An hour forward: nothing runs early or in a burst.
    vi.setSystemTime(Date.now() + 3600000)
    await vi.advanceTimersByTimeAsync(1000)
    expect(second).toHaveBeenCalledTimes(7)
    expect(minute).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(53000)
    expect(minute).toHaveBeenCalledTimes(1)
  })
  it('keeps running the other jobs when one throws', async () => {
    const ticker = new Ticker()
    const after = vi.fn()
    ticker.every(1000, () => {
      throw new Error('broken')
    })
    ticker.every(1000, after)
    await vi.advanceTimersByTimeAsync(3000)
    expect(after).toHaveBeenCalledTimes(3)
  })
  it('folds a burst of calls into one at once and one with the final state', async () => {
    const run = vi.fn()
    const call = throttled(run, 150)
    call()
    for (let index = 0; index < 20; index++) call()
    expect(run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(150)
    expect(run).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(run).toHaveBeenCalledTimes(2)
    call()
    expect(run).toHaveBeenCalledTimes(3)
  })
})

describe('pace', () => {
  const ac = { battery: false, lowPower: false, thermal: 'nominal' as const }
  it('pauses background work on battery, in Low Power Mode or hot, and slows it with no window', () => {
    expect(backgroundMode(ac, true)).toBe('run')
    expect(backgroundMode(ac, false)).toBe('slow')
    expect(backgroundMode({ ...ac, battery: true }, true)).toBe('pause')
    expect(backgroundMode({ ...ac, lowPower: true }, true)).toBe('pause')
    expect(backgroundMode({ ...ac, thermal: 'serious' }, true)).toBe('pause')
    expect(backgroundMode({ ...ac, thermal: 'fair' }, true)).toBe('run')
  })
  it('polls more often while the user is here and less while away', () => {
    const at = (activity: Partial<Activity>) => pollEvery({ focused: false, shown: true, idle: 'active', ...activity })
    expect(at({ focused: true })).toBe(POLL.focused)
    expect(at({})).toBe(POLL.active)
    // With the windows closed new mail still notifies within a minute while the user is here.
    expect(at({ shown: false })).toBe(POLL.active)
    expect(at({ idle: 'idle', focused: true })).toBe(POLL.idle)
    expect(at({ idle: 'locked' })).toBe(POLL.locked)
    expect(at({ idle: 'unknown' })).toBe(POLL.active)
  })

  it('lets work through at once while running, every SLOW_STEP while slowed, and holds it while paused', async () => {
    const gate = new BackgroundGate()
    const signal = new AbortController().signal
    await gate.wait(signal)
    gate.set('slow')
    let passed = false
    void gate.wait(signal).then(() => (passed = true))
    await vi.advanceTimersByTimeAsync(SLOW_STEP - 1)
    expect(passed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(passed).toBe(true)
    gate.set('pause')
    passed = false
    void gate.wait(signal).then(() => (passed = true))
    await vi.advanceTimersByTimeAsync(10 * SLOW_STEP)
    expect(passed).toBe(false)
    gate.set('run')
    await vi.advanceTimersByTimeAsync(0)
    expect(passed).toBe(true)
  })
  it('lets urgent work through a pause once nudged, and ends a wait on cancellation', async () => {
    const gate = new BackgroundGate()
    gate.set('pause')
    let urgent = false
    let passed = false
    void gate.wait(new AbortController().signal, () => urgent).then(() => (passed = true))
    await vi.advanceTimersByTimeAsync(1000)
    urgent = true
    gate.nudge()
    await vi.advanceTimersByTimeAsync(0)
    expect(passed).toBe(true)
    const controller = new AbortController()
    const waiting = gate.wait(controller.signal)
    controller.abort()
    await expect(waiting).rejects.toMatchObject({ code: 'cancelled' })
  })

  const host = () => {
    const power = Object.assign(new EventEmitter(), {
      battery: false,
      idle: 'active' as Activity['idle'],
      isOnBatteryPower() {
        return this.battery
      },
      getSystemIdleState(threshold: number) {
        expect(threshold).toBe(IDLE_AFTER)
        return this.idle
      }
    })
    const window = { visible: true, minimized: false, focused: false }
    const windows = [
      { isVisible: () => window.visible, isMinimized: () => window.minimized, isFocused: () => window.focused }
    ]
    const gate = new BackgroundGate()
    const poll = vi.fn()
    const trim = vi.fn()
    const pacer = new Pacer({ power: power as never, app: new EventEmitter() as never, windows: () => windows, poll, trim, gate })
    return { power, window, gate, poll, trim, pacer }
  }
  it('polls at once, then every minute, every 30 seconds while focused, and at once when the user comes back late', async () => {
    const { power, window, poll, pacer } = host()
    pacer.start()
    expect(poll).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(POLL.active)
    expect(poll).toHaveBeenCalledTimes(2)
    power.idle = 'locked'
    await vi.advanceTimersByTimeAsync(POLL.active)
    expect(poll).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(POLL.locked - 1000)
    expect(poll).toHaveBeenCalledTimes(3)
    // Unlocked after four minutes of a five-minute wait: more than a minute late, so at once.
    power.idle = 'active'
    window.focused = true
    power.emit('unlock-screen')
    expect(poll).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(POLL.focused)
    expect(poll).toHaveBeenCalledTimes(5)
    pacer.stop()
    await vi.advanceTimersByTimeAsync(POLL.locked)
    expect(poll).toHaveBeenCalledTimes(5)
  })
  it('polls at once when input resumes after idling, with no event and the window still focused', async () => {
    const { power, window, poll, pacer } = host()
    window.focused = true
    pacer.start()
    expect(poll).toHaveBeenCalledTimes(1)
    power.idle = 'idle'
    await vi.advanceTimersByTimeAsync(POLL.focused)
    expect(poll).toHaveBeenCalledTimes(2)
    // Idle: the next poll is three minutes after that one. Input resumes 130 s in.
    await vi.advanceTimersByTimeAsync(130000)
    expect(poll).toHaveBeenCalledTimes(2)
    power.idle = 'active'
    await vi.advanceTimersByTimeAsync(PRESENCE_EVERY)
    expect(poll).toHaveBeenCalledTimes(3)
    // And every 30 seconds from then on.
    await vi.advanceTimersByTimeAsync(POLL.focused)
    expect(poll).toHaveBeenCalledTimes(4)
    pacer.stop()
  })
  it('follows power and windows, and trims windows hidden for a while', async () => {
    const { power, window, gate, trim, pacer } = host()
    pacer.start()
    expect(gate.current()).toBe('run')
    power.battery = true
    power.emit('on-battery')
    expect(gate.current()).toBe('pause')
    power.battery = false
    power.emit('on-ac')
    expect(gate.current()).toBe('run')
    power.emit('thermal-state-change', { state: 'critical' })
    expect(gate.current()).toBe('pause')
    power.emit('thermal-state-change', { state: 'nominal' })
    window.minimized = true
    pacer.windowsChanged()
    expect(gate.current()).toBe('slow')
    await vi.advanceTimersByTimeAsync(TRIM_AFTER - 1000)
    // Shown again before the time is up: nothing is trimmed.
    window.minimized = false
    pacer.windowsChanged()
    await vi.advanceTimersByTimeAsync(TRIM_AFTER)
    expect(trim).not.toHaveBeenCalled()
    window.visible = false
    pacer.windowsChanged()
    await vi.advanceTimersByTimeAsync(TRIM_AFTER)
    expect(trim).toHaveBeenCalledTimes(1)
    pacer.stop()
  })
  it('reads Low Power Mode at start and when the power source changes', async () => {
    let low = true
    const { power, gate } = host()
    const pacer = new Pacer({
      power: power as never,
      app: new EventEmitter() as never,
      windows: () => [{ isVisible: () => true, isMinimized: () => false, isFocused: () => false }],
      poll: () => {},
      trim: () => {},
      gate,
      lowPower: async () => low
    })
    pacer.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(gate.current()).toBe('pause')
    low = false
    power.emit('on-ac')
    await vi.advanceTimersByTimeAsync(0)
    expect(gate.current()).toBe('run')
    pacer.stop()
  })
})

describe('deferred start', () => {
  it('runs once when due, and again after a Quit that held it back is cancelled', () => {
    let quitting = false
    const start = vi.fn()
    const startup = deferredStart(start, () => quitting)
    startup.attempt()
    expect(start).not.toHaveBeenCalled()
    // Due while Quit waits for a window to save its reply.
    quitting = true
    startup.due()
    expect(start).not.toHaveBeenCalled()
    // Keep Editing: the Quit is cancelled, and polling and update checks start.
    quitting = false
    startup.attempt()
    expect(start).toHaveBeenCalledTimes(1)
    startup.attempt()
    startup.due()
    expect(start).toHaveBeenCalledTimes(1)
  })
})

describe('background work and power', () => {
  const account = { id: 'pace-account', email: 'owner@example.invalid', name: 'Owner' }
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  const open = () => {
    const dir = mkdtempSync(join(tmpdir(), 'volplane-pace-'))
    dirs.push(dir)
    const repo = new MailRepository(join(dir, 'mail.sqlite3'))
    repo.setAccount(account)
    return repo
  }
  const message = (thread: string, date: number, partial: boolean): Message => ({
    id: `${thread}-m`,
    threadId: thread,
    from: 'Ada <ada@example.invalid>',
    to: account.email,
    subject: `Subject ${thread}`,
    date,
    labels: ['INBOX', 'UNREAD'],
    text: partial ? '' : `Body of ${thread}`,
    html: '',
    attachments: [],
    ...(partial ? { partial: { attachments: false }, preview: 'Preview' } : {})
  })
  const thread = (id: string, date: number, partial = false): Thread => ({ id, messages: [message(id, date, partial)] })
  const tasks = () => {
    const running = new Set<Promise<void>>()
    const controller = new AbortController()
    const run = (task: (signal: AbortSignal) => Promise<void>) => {
      const value = task(controller.signal)
      running.add(value)
      return value.finally(() => running.delete(value))
    }
    return { run, running, controller }
  }

  it('prefetches the conversations around the selection on battery, and the rest once on mains power', async () => {
    vi.useRealTimers()
    const repo = open()
    const now = Date.now()
    repo.commit(account.id, [thread('a', now, true), thread('b', now - 1000, true), thread('c', now - 2000, true)], [], { cursor: '1', lastSync: 1 })
    const reads: string[] = []
    const provider = () => ({
      thread: async (id: string) => {
        reads.push(id)
        return thread(id, now - ['a', 'b', 'c'].indexOf(id) * 1000)
      }
    })
    const { run, running, controller } = tasks()
    const prefetch = new Prefetch(repo, account.id, provider as never, () => {}, run)
    backgroundGate.set('pause')
    prefetch.fill()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(reads).toEqual([])
    // The window asks for one: it goes ahead of the paused rest.
    prefetch.want(['c'])
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(reads).toEqual(['c'])
    backgroundGate.set('run')
    while (running.size) await Promise.allSettled([...running])
    expect(reads.sort()).toEqual(['a', 'b', 'c'])
    controller.abort()
    repo.close()
  })

  it('holds the background download on battery, unless the Inbox is scrolled past what is downloaded', async () => {
    vi.useRealTimers()
    const repo = open()
    const now = Date.now()
    const listed: string[] = []
    const all = new Map(['x', 'y'].map((id, index) => [id, thread(id, now - index * 1000, true)]))
    const provider = () => ({
      list: async () => {
        listed.push('page')
        return { threads: [...all.keys()].map((id) => ({ id })), resultSizeEstimate: 2 }
      },
      threadBatch: async (ids: string[]) => ids.map((id) => ({ id, thread: all.get(id)! })),
      thread: async (id: string) => all.get(id)!
    })
    const { run, running, controller } = tasks()
    const backfill = new Backfill(repo, account.id, provider as never, () => {}, run)
    backgroundGate.set('pause')
    backfill.start()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(listed).toEqual([])
    // Scrolling past the end of the Inbox: older mail now, whatever the power.
    const older = await backfill.older()
    expect(older.added).toBeGreaterThan(0)
    expect(listed.length).toBeGreaterThan(0)
    expect(repo.hasThread(account.id, 'x')).toBe(true)
    controller.abort()
    while (running.size) await Promise.allSettled([...running])
    repo.close()
  })
})

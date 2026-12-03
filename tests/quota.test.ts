// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { COST, QUOTA, QuotaLane, type Priority } from '../src/main/mail/quota'

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-10-26T10:00:00Z'))
})
afterEach(() => vi.useRealTimers())

// Takes slots and records the order and time they were given in; each releases at once unless kept.
function harness(lane = new QuotaLane()) {
  const started: { name: string; at: number }[] = []
  const epoch = Date.now()
  const take = (name: string, cost: number, priority: Priority, options: { keep?: boolean; signal?: AbortSignal; deadline?: number } = {}) =>
    lane
      .acquire(cost, priority, options.signal ?? new AbortController().signal, options.deadline)
      .then((release) => {
        started.push({ name, at: Date.now() - epoch })
        if (!options.keep) release()
        return release
      })
  return { lane, started, take }
}

it('stays well under Gmail’s 6,000 units a user a minute: no 60-second window spends more than 5,200', async () => {
  expect(QUOTA.burst + QUOTA.perMinute).toBeLessThanOrEqual(5200)
  expect(QUOTA.background.perMinute).toBeLessThan(QUOTA.perMinute)
  const { started, take } = harness()
  // Metadata reads at the user's priority, as fast as the bucket allows, for three minutes.
  for (let index = 0; index < 400; index++) void take(`r${index}`, COST['threads.get'], 'user')
  await vi.advanceTimersByTimeAsync(180000)
  const spent = (from: number) =>
    started.filter((value) => value.at >= from && value.at < from + 60000).length * COST['threads.get']
  for (let from = 0; from <= 120000; from += 5000) expect(spent(from)).toBeLessThanOrEqual(5200)
  // The first burst is immediate (1,200 units: 30 reads), then 4,000 a minute.
  expect(started.filter((value) => value.at === 0)).toHaveLength(30)
  expect(spent(60000)).toBeGreaterThanOrEqual(3960)
})

it('background work also keeps to its own 2,500 units a minute', async () => {
  const { started, take } = harness()
  for (let index = 0; index < 200; index++) void take(`b${index}`, COST['threads.get'], 'backfill')
  await vi.advanceTimersByTimeAsync(120000)
  // A 1,000-unit burst (25 reads), then 2,500 a minute (62 or 63 reads).
  expect(started.filter((value) => value.at === 0)).toHaveLength(25)
  const second = started.filter((value) => value.at >= 60000 && value.at < 120000).length
  expect(second * COST['threads.get']).toBeLessThanOrEqual(2520)
  expect(second * COST['threads.get']).toBeGreaterThanOrEqual(2400)
})

it('serves the most urgent waiting request first: user, then sync, prefetch and the background download', async () => {
  const { lane, started, take } = harness()
  // Empty the bucket, so everything below waits for units.
  await take('drain', QUOTA.burst, 'user')
  void take('backfill', 40, 'backfill')
  void take('prefetch', 120, 'prefetch')
  void take('sync', 2, 'sync')
  void take('user', 120, 'user')
  expect(lane.waiting()).toBe(4)
  await vi.advanceTimersByTimeAsync(10000)
  expect(started.map((value) => value.name)).toEqual(['drain', 'user', 'sync', 'prefetch', 'backfill'])
})

it('limits requests in flight, background ones more tightly, and a released slot lets the next start', async () => {
  const { lane, started, take } = harness()
  const kept = await Promise.all(Array.from({ length: QUOTA.backgroundInFlight }, (_, index) => take(`bg${index}`, 1, 'backfill', { keep: true })))
  void take('bg-waits', 1, 'backfill')
  const user = await Promise.all(Array.from({ length: QUOTA.inFlight - QUOTA.backgroundInFlight }, (_, index) => take(`u${index}`, 1, 'user', { keep: true })))
  void take('user-waits', 1, 'user')
  await vi.advanceTimersByTimeAsync(1000)
  expect(started.map((value) => value.name)).not.toContain('bg-waits')
  expect(started.map((value) => value.name)).not.toContain('user-waits')
  expect(lane.inFlight).toBe(QUOTA.inFlight)
  user[0]!()
  await vi.advanceTimersByTimeAsync(0)
  expect(started.at(-1)!.name).toBe('user-waits')
  // A background slot frees only when background work releases one.
  user[1]!()
  await vi.advanceTimersByTimeAsync(0)
  expect(started.map((value) => value.name)).not.toContain('bg-waits')
  kept[0]!()
  await vi.advanceTimersByTimeAsync(0)
  expect(started.at(-1)!.name).toBe('bg-waits')
})

it('holds every start through a rate-limit cooldown, fails a user request whose wait passes its deadline and cancels cleanly', async () => {
  const { lane, started, take } = harness()
  lane.pause(Date.now() + 30000)
  const waiting = take('after-cooldown', 40, 'user')
  const late = take('deadline', 40, 'user', { deadline: Date.now() + 10000 }).catch((error: unknown) => error)
  const controller = new AbortController()
  const cancelled = take('cancelled', 40, 'backfill', { signal: controller.signal }).catch((error: unknown) => error)
  controller.abort()
  expect(await cancelled).toMatchObject({ code: 'cancelled' })
  // The cooldown already reaches past the deadline: it fails at once, as before.
  expect(await late).toMatchObject({ code: 'provider', message: expect.stringContaining('paused') })
  await vi.advanceTimersByTimeAsync(29999)
  expect(started).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  await waiting
  expect(started).toEqual([{ name: 'after-cooldown', at: 30000 }])
  expect(lane.waiting()).toBe(0)
})

it('runs a batch costing more than a bucket once the bucket is full, never waiting forever', async () => {
  const { started, take } = harness()
  await take('drain', QUOTA.burst, 'user')
  void take('large', 3000, 'user')
  await vi.advanceTimersByTimeAsync(Math.ceil((QUOTA.burst * 60000) / QUOTA.perMinute) + 1)
  expect(started.map((value) => value.name)).toEqual(['drain', 'large'])
})

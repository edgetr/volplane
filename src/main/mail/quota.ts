import { AppError } from '../errors'

// Gmail's limits (developers.google.com/workspace/gmail/api/reference/quota, updated 2026-10-16;
// the production project dates from after 2026-05-01, so the new limits apply): 6,000 quota units
// per user a minute, 1,200,000 per project. Volplane stays well under the per-user limit with
// one token bucket per account: 4,000 units a minute with a 1,200-unit burst, so no 60-second
// window can spend more than 5,200. Work the user didn't ask for (prefetching bodies, the
// background download of list details) also draws on a second bucket of 2,500 a minute with a
// 1,000-unit burst, so it never takes the whole budget from what the user is doing.
export const QUOTA = {
  perMinute: 4000,
  burst: 1200,
  background: { perMinute: 2500, burst: 1000 },
  // Requests in flight at once for an account, and how many of those may be background work.
  inFlight: 8,
  backgroundInFlight: 3
}
// What each call costs, in quota units. A batch request bills each call inside it.
export const COST = {
  'threads.list': 10,
  'threads.get': 40,
  'threads.get.full': 120,
  'messages.list': 5,
  'messages.get': 20,
  'messages.get.full': 60,
  'history.list': 2,
  'attachments.get': 20,
  'messages.modify': 5,
  'messages.batchModify': 50,
  'messages.send': 100,
  'drafts.get': 20,
  'drafts.get.full': 60,
  'drafts.list': 5,
  'drafts.create': 10,
  'drafts.update': 15,
  'drafts.delete': 10,
  'labels.list': 1,
  'labels.create': 5,
  profile: 1,
  'settings.sendAs.list': 1
} as const
export type GmailMethod = keyof typeof COST
// Calls in one batch request. Gmail advises at most 50; 25 list-detail reads (1,000 units) fit in
// either bucket, so a batch never waits for more units than a bucket holds.
export const BATCH_SIZE = 25

// Who is waiting, most urgent first: what the user is looking at or doing (opening a conversation,
// actions, sending, search), incremental sync, prefetching bodies, a Clean start running through
// the Inbox (`bulk`, src/main/mail/clean.ts), then the background download of list details.
export type Priority = 'user' | 'sync' | 'prefetch' | 'bulk' | 'backfill'
const RANK: Record<Priority, number> = { user: 0, sync: 1, prefetch: 2, bulk: 3, backfill: 4 }
export const background = (priority: Priority) => RANK[priority] >= RANK.prefetch

type Waiter = {
  cost: number
  rank: number
  background: boolean
  sequence: number
  deadline: number
  resolve: (release: () => void) => void
  reject: (error: unknown) => void
  done: boolean
}
const paused = () => new AppError('provider', 'Gmail requests are paused. Try refreshing later.')

// One account's quota: the token buckets, the server's cooldown after a rate limit, and the
// requests in flight. A request takes its units when it starts; the most urgent waiting request
// goes first, and nothing behind it starts while it waits for units (so a large background
// batch can't keep a click waiting, and a click can't be overtaken by background work).
export class QuotaLane {
  private tokens = QUOTA.burst
  private backgroundTokens = QUOTA.background.burst
  private at: number
  private queue: Waiter[] = []
  private sequence = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private wakeAt = Infinity
  // The time before which nothing starts: a rate limit or a server-requested pause.
  cooldown = 0
  inFlight = 0
  private backgroundInFlight = 0
  constructor(private now: () => number = () => Date.now()) {
    this.at = now()
  }
  // Units available now, for tests and diagnostics.
  available() {
    this.refill()
    return { tokens: this.tokens, background: this.backgroundTokens }
  }
  waiting() {
    return this.queue.length
  }
  private refill() {
    const now = this.now(),
      elapsed = Math.max(0, now - this.at)
    this.at = now
    this.tokens = Math.min(QUOTA.burst, this.tokens + (elapsed * QUOTA.perMinute) / 60000)
    this.backgroundTokens = Math.min(
      QUOTA.background.burst,
      this.backgroundTokens + (elapsed * QUOTA.background.perMinute) / 60000
    )
  }
  // Waits for the units of one request and a slot to run it in, and resolves with the function
  // that gives the slot back once the response arrived. `deadline` bounds the wait (a cooldown
  // reaching past it fails at once); cancellation ends it.
  acquire(cost: number, priority: Priority, signal: AbortSignal, deadline = Infinity) {
    return new Promise<() => void>((resolve, reject) => {
      if (signal.aborted) return reject(new AppError('cancelled', 'Operation cancelled.'))
      const waiter: Waiter = {
        cost,
        rank: RANK[priority],
        background: background(priority),
        sequence: ++this.sequence,
        deadline,
        done: false,
        resolve: (release) => {
          signal.removeEventListener('abort', abort)
          resolve(release)
        },
        reject: (error) => {
          signal.removeEventListener('abort', abort)
          reject(error)
        }
      }
      const abort = () => {
        if (waiter.done) return
        waiter.done = true
        this.queue = this.queue.filter((value) => value !== waiter)
        waiter.reject(new AppError('cancelled', 'Operation cancelled.'))
        this.pump()
      }
      signal.addEventListener('abort', abort, { once: true })
      this.queue.push(waiter)
      this.queue.sort((a, b) => a.rank - b.rank || a.sequence - b.sequence)
      this.pump()
    })
  }
  // Sets the cooldown no earlier than it already is, and wakes the queue for it.
  pause(until: number) {
    this.cooldown = Math.max(this.cooldown, until)
    this.pump()
  }
  private wake(at: number) {
    if (this.timer && this.wakeAt <= at) return
    if (this.timer) clearTimeout(this.timer)
    this.wakeAt = at
    this.timer = setTimeout(() => {
      this.timer = null
      this.wakeAt = Infinity
      this.pump()
    }, Math.max(0, Math.ceil(at - this.now())))
  }
  private pump() {
    for (;;) {
      this.refill()
      const now = this.now()
      // Waiters past their deadline, or whose deadline the cooldown already passes, fail.
      for (const waiter of [...this.queue])
        if (now >= waiter.deadline || this.cooldown > waiter.deadline) {
          waiter.done = true
          this.queue = this.queue.filter((value) => value !== waiter)
          waiter.reject(paused())
        }
      const head = this.queue[0]
      if (!head) return
      const soonest = Math.min(...this.queue.map((waiter) => waiter.deadline))
      if (this.cooldown > now) return this.wake(Math.min(this.cooldown, soonest))
      if (
        this.inFlight >= QUOTA.inFlight ||
        (head.background && this.backgroundInFlight >= QUOTA.backgroundInFlight)
      ) {
        // A slot frees when a response arrives; only a deadline needs a timer meanwhile.
        if (Number.isFinite(soonest)) this.wake(soonest)
        return
      }
      // A request larger than a bucket runs once the bucket is full.
      const need = Math.min(head.cost, QUOTA.burst),
        needBackground = Math.min(head.cost, QUOTA.background.burst)
      const short = Math.max(
        ((need - this.tokens) * 60000) / QUOTA.perMinute,
        head.background ? ((needBackground - this.backgroundTokens) * 60000) / QUOTA.background.perMinute : 0
      )
      if (short > 0) return this.wake(Math.min(now + short, soonest))
      this.tokens -= need
      if (head.background) this.backgroundTokens -= needBackground
      this.queue.shift()
      head.done = true
      this.inFlight++
      if (head.background) this.backgroundInFlight++
      let released = false
      head.resolve(() => {
        if (released) return
        released = true
        this.inFlight--
        if (head.background) this.backgroundInFlight--
        this.pump()
      })
    }
  }
}

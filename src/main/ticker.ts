// One clock for the main process's periodic work (the timers' one-second check, the mail poll,
// App Nap's deadline check, the update check, coding-task folder cleanup), so the process wakes
// once for everything due instead of once per timer. A job runs every `period` milliseconds (a
// function is read again after each run, so a period can change with what the user is doing);
// jobs due within SLACK of the soonest run with it. Nothing runs when nothing is registered.
// Periods are kept on the monotonic clock (performance.now), so setting the wall clock back or
// forward never stalls or bunches the jobs; a job that compares wall-clock times (a timer's UTC
// deadline) reads Date.now() itself.
export const SLACK = 1000

type Job = { period: number | (() => number); next: number; run: () => void }

export class Ticker {
  private jobs = new Set<Job>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private at = Infinity
  constructor(private now: () => number = () => performance.now()) {}
  // Runs `run` every period, the first time one period from now (or after `first` ms). Returns the
  // function that removes it.
  every(period: number | (() => number), run: () => void, first?: number) {
    const job: Job = { period, run, next: this.now() + (first ?? this.length(period)) }
    this.jobs.add(job)
    this.arm()
    return () => {
      this.jobs.delete(job)
      this.arm()
    }
  }
  // A job's period changed (the user came back): it runs when its new period from its last run (on
  // this clock, `now()`) is due, or at once if that time has passed.
  reschedule(run: () => void, lastRun: number) {
    for (const job of this.jobs) if (job.run === run) job.next = lastRun + this.length(job.period)
    this.arm()
  }
  // The clock periods are measured on, for a job that records when it last ran.
  time() {
    return this.now()
  }
  size() {
    return this.jobs.size
  }
  private length(period: Job['period']) {
    return Math.max(SLACK, typeof period === 'function' ? period() : period)
  }
  private arm() {
    const soonest = Math.min(...[...this.jobs].map((job) => job.next))
    if (this.timer && this.at === soonest) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.at = Infinity
    if (!Number.isFinite(soonest)) return
    this.at = soonest
    this.timer = setTimeout(() => this.fire(), Math.max(0, soonest - this.now()))
    this.timer.unref?.()
  }
  private fire() {
    this.timer = null
    this.at = Infinity
    const now = this.now()
    for (const job of [...this.jobs])
      if (this.jobs.has(job) && job.next <= now + SLACK) {
        job.next = now + this.length(job.period)
        try {
          job.run()
        } catch {
          /* One job's failure never stops the others. */
        }
      }
    this.arm()
  }
}

export const ticker = new Ticker()

// Runs `run` at once, then at most once per `ms`: calls within that time are folded into one run
// at its end, so a burst of changes costs one run at its start and one with the final state.
export function throttled(run: () => void, ms: number) {
  let last = -Infinity
  let timer: ReturnType<typeof setTimeout> | null = null
  const fire = () => {
    timer = null
    last = performance.now()
    run()
  }
  return () => {
    if (timer) return
    const wait = last + ms - performance.now()
    if (wait <= 0) fire()
    else {
      timer = setTimeout(fire, wait)
      timer.unref?.()
    }
  }
}

// The order and the verdicts of the probe window (probe.ts), apart from Electron so that they can be
// checked on their own. One body is prepared at a time, so a slow one is never blamed on another;
// the next is the most recently asked for, a body a window asked about before one main prepares
// ahead (a conversation's other messages, the next conversations), so what the user just opened
// never waits behind a thread's older messages. Verdicts are kept by a hash of the body in memory,
// the least recently used going first past `size`; a host that keeps passes (`passed`, `pass`)
// answers a body that passed in an earlier run of Volplane without preparing it again.
export type Verdict = 'ok' | 'heavy'
// `unknown`: the run said nothing of the body (the window couldn't load, was closed under it, or
// timed out while Volplane was in the background). Answered, never kept: the next ask runs again.
export type Answer = Verdict | 'unknown'
// A body being prepared. `started` resolves once the page has the body and begins on it (the clock
// starts then, not while the window is made or the body is handed over), and rejects when that
// fails. `done` resolves once preparing it returned, and rejects when the renderer went (out of
// memory), or with Interrupted when its window was closed under it. `stop` ends that renderer.
// `fresh`: the window was made for this run, so its code had never run.
export type Run = { started: Promise<unknown>; done: Promise<unknown>; stop: () => void; fresh: boolean }
export class Interrupted extends Error {}
export type ProbeHost<T> = {
  run(input: T): Promise<Run>
  // How long preparing this body may take.
  limit(input: T): number
  // How many times the computer has slept or woken so far.
  sleeps(): number
  // Whether a Volplane window is shown and in front: one in the background may be slowed by the
  // system, so a time limit passed then is no verdict.
  foreground(): boolean
  // Bodies that passed before, kept across restarts. Only passes: a body found heavy may have met
  // a busy moment, and is prepared again in the next run, as it always was.
  passed?(key: string): boolean
  pass?(key: string): void
}
// Asked by a window (`now`), before what main prepares ahead.
type Priority = 'now' | 'ahead'
// A timer that fires this much later than set means the process wasn't running (suspended by the
// system, stopped): no verdict either.
const LATE = 5000
// Bodies prepared ahead past this many waiting are not queued: the window asks for what it opens.
const AHEAD_QUEUE = 64

type Job<T> = {
  key: string
  input: T
  priority: Priority
  stamp: number
  // Run once more because the first run was a fresh window's.
  warm: boolean
  promise: Promise<Answer>
  settle: (answer: Answer) => void
}

export class Probes<T> {
  private readonly verdicts = new Map<string, Verdict>()
  private readonly waiting = new Map<string, Job<T>>()
  private running: Job<T> | null = null
  private stamps = 0
  private stopped = false
  constructor(
    private readonly host: ProbeHost<T>,
    private readonly size = 4096,
    // When the queue has emptied (probe.ts closes the window a while after).
    private readonly idle: () => void = () => {}
  ) {}

  known(key: string): Verdict | undefined {
    const verdict = this.verdicts.get(key)
    if (verdict) {
      this.verdicts.delete(key)
      this.verdicts.set(key, verdict)
      return verdict
    }
    if (!this.host.passed?.(key)) return undefined
    this.keep(key, 'ok')
    return 'ok'
  }
  private keep(key: string, verdict: Verdict) {
    this.verdicts.set(key, verdict)
    while (this.verdicts.size > this.size) this.verdicts.delete(this.verdicts.keys().next().value!)
  }

  // A body a window asked about.
  probe(key: string, input: T): Promise<Answer> {
    return this.queue(key, input, 'now') ?? Promise.resolve('unknown')
  }
  // A body a window may ask about soon: prepared when nothing asked for waits.
  ahead(key: string, input: T) {
    if (this.waiting.size < AHEAD_QUEUE) void this.queue(key, input, 'ahead')
  }

  // Nothing is left to show what waits (the main window closed): it is all answered `unknown`.
  clear() {
    for (const job of this.waiting.values()) job.settle('unknown')
    this.waiting.clear()
  }
  // Quit: nothing more is prepared.
  stop() {
    this.stopped = true
    this.clear()
  }

  private queue(key: string, input: T, priority: Priority): Promise<Answer> | null {
    const known = this.known(key)
    if (known) return Promise.resolve(known)
    if (this.stopped) return null
    const queued = this.waiting.get(key) ?? (this.running?.key === key ? this.running : null)
    if (queued) {
      // Asked again: it moves to the front of its kind, and one prepared ahead becomes asked for.
      if (queued !== this.running && (priority === 'now' || queued.priority === 'ahead')) {
        queued.priority = priority
        queued.stamp = ++this.stamps
      }
      return queued.promise
    }
    let settle!: (answer: Answer) => void
    const promise = new Promise<Answer>((resolve) => (settle = resolve))
    this.waiting.set(key, { key, input, priority, stamp: ++this.stamps, warm: false, promise, settle })
    this.next()
    return promise
  }

  private next() {
    if (this.running || this.stopped) return
    let job: Job<T> | null = null
    for (const candidate of this.waiting.values())
      if (
        !job ||
        (candidate.priority === job.priority ? candidate.stamp > job.stamp : candidate.priority === 'now')
      )
        job = candidate
    if (!job) return this.idle()
    this.waiting.delete(job.key)
    this.running = job
    void this.attempt(job).then((answer) => {
      this.running = null
      if (answer === 'ok' || answer === 'heavy') {
        this.keep(job.key, answer)
        if (answer === 'ok') this.host.pass?.(job.key)
        job.settle(answer)
      } else if (answer === 'unknown' || this.stopped) job.settle('unknown')
      // Run again ahead of what came since: the computer slept, or the window was fresh.
      else this.waiting.set(job.key, { ...answer, stamp: ++this.stamps })
      this.next()
    })
  }

  // The answer of one run, or the job to run again.
  private async attempt(job: Job<T>): Promise<Answer | Job<T>> {
    let run: Run
    try {
      run = await this.host.run(job.input)
      await run.started
    } catch {
      return 'unknown'
    }
    const sleeps = this.host.sleeps(),
      started = Date.now(),
      limit = this.host.limit(job.input)
    let timer: ReturnType<typeof setTimeout> | undefined
    const outcome = await Promise.race([
      run.done.then(
        () => 'finished' as const,
        (error: unknown) => (error instanceof Interrupted ? ('interrupted' as const) : ('gone' as const))
      ),
      new Promise<'late'>((resolve) => (timer = setTimeout(() => resolve('late'), limit)))
    ])
    clearTimeout(timer)
    if (outcome === 'finished') return 'ok'
    if (outcome === 'gone') return 'heavy'
    if (outcome === 'interrupted') return 'unknown'
    run.stop()
    if (this.host.sleeps() !== sleeps || Date.now() - started > limit + LATE) return job
    // A window's first body also pays for its code being read and compiled: once more, warm.
    if (run.fresh && !job.warm) return { ...job, warm: true }
    return this.host.foreground() ? 'heavy' : 'unknown'
  }
}

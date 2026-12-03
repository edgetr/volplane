import type { MailRepository } from '../data/repository'

// Background upkeep of the mail cache (schema 20, repository.ts): first the one-time compaction of
// the messages an earlier build stored, then, at the start and once a day, bodies that aged out
// (`evictBodies`), images, attachments and long-discarded drafts past their age (`upkeep`), and
// free pages given back to the file system (`reclaim`). Each step is one short transaction on the
// main thread and needs no Gmail and no action lock; the steps leave the event loop free between
// them, so windows, sync and actions go on. Quit stops it between steps; the compaction resumes
// from where it reached at the next start.
const FIRST = 5_000,
  BETWEEN = 40,
  DAILY = 24 * 60 * 60_000,
  // Messages a compaction step moves, bodies an eviction step drops, pages a reclaim step frees.
  COMPACT_STEP = 60,
  EVICT_STEP = 200,
  RECLAIM_STEP = 2_048,
  // How often the compaction's progress goes to the windows.
  PROGRESS = 1_000
export class CacheUpkeep {
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private reported = 0
  constructor(
    private repo: MailRepository,
    // The compaction moved on (or finished): the accounts' status says so.
    private progress: () => void,
    private now: () => number = Date.now
  ) {}
  start() {
    this.schedule(FIRST, () => this.compact())
  }
  stop() {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
  private schedule(delay: number, step: () => void) {
    if (this.stopped) return
    this.timer = setTimeout(() => {
      this.timer = null
      if (this.stopped || !this.repo.open) return
      try {
        step()
      } catch (error) {
        // A step that failed is tried again tomorrow; the cache stays readable either way.
        console.error('Cache upkeep failed:', error instanceof Error ? error.message : 'unknown error')
        this.schedule(DAILY, () => this.evict())
      }
    }, delay)
    this.timer.unref?.()
  }
  private compact() {
    const state = this.repo.compact(COMPACT_STEP, this.now())
    const now = Date.now()
    if (!state || now - this.reported >= PROGRESS) {
      this.reported = now
      this.progress()
    }
    if (state) return this.schedule(BETWEEN, () => this.compact())
    this.evict()
  }
  private evict() {
    if (this.repo.evictBodies(EVICT_STEP, this.now())) return this.schedule(BETWEEN, () => this.evict())
    this.repo.upkeep(this.now())
    this.reclaim()
  }
  private reclaim() {
    if (this.repo.reclaim(RECLAIM_STEP) > 0) return this.schedule(BETWEEN, () => this.reclaim())
    this.schedule(DAILY, () => this.evict())
  }
}

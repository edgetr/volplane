import { randomUUID } from 'node:crypto'
import type { CleanStart, MailOperation } from '../../shared/contracts'
import type { MailRepository } from '../../data/repository'
import type { MailProvider } from './provider'
import { LabelHistory, recoverSweep, type MailOperations } from './operations'
import { AppError, GmailNotFound, publicError } from '../errors'

// What a count reads at most (500 messages a page): 500,000 Inbox messages. A larger Inbox is
// cleaned as far as that, and a second Clean start reaches the rest.
const PREVIEW_PAGES = 1000
// How long Start may use a count.
const PREVIEW_AGE = 30 * 60000
type Listed = { messageId: string; threadId: string }
type Run = CleanStart

// Clean start for one account: every Inbox conversation whose Inbox mail is all older than a day
// is archived, the ones Volplane never downloaded included. The count lists them with Gmail's
// search (`in:inbox before:`, less any conversation with Inbox mail since) and Start archives
// exactly what it listed: the set is frozen, so later mail never joins it. The run goes through
// MailOperations' unbounded path (`sweepNext`, `sweepUndoNext`), one batch a step, each step
// taking the action lock at the quota's `bulk` priority, so the user's actions and sync go
// between batches. It survives a restart (it goes on after the first sync), waits out a lost
// connection, stops at a batch Gmail refuses (Resume goes on), and Cancel stops it between
// batches: what is archived stays archived and Undo gives it back.
export class CleanStarts {
  private previews = new Map<string, { before: number; items: Listed[]; at: number }>()
  private loop: Promise<void> | null = null
  private undo: { runId: string; group: string; history: LabelHistory | null; reason?: string } | null = null
  constructor(
    private repo: Pick<
      MailRepository,
      | 'cleanRun'
      | 'saveCleanRun'
      | 'freezeClean'
      | 'cleanCounts'
      | 'cleanBatches'
      | 'saveCleanBatch'
      | 'releaseCleanBatch'
      | 'retakeClean'
      | 'cleanSettled'
      | 'markClean'
    >,
    private accountId: string,
    // Runs a step with the action lock, at `bulk` priority.
    private step: <T>(task: (owner: MailOperations) => Promise<T>) => Promise<T>,
    // Lets a sync run between batches when one is due.
    private between: () => Promise<unknown>,
    private changed: () => void,
    // An Undo finished: conversations it gave back that were never downloaded are listed again.
    private restored: () => void
  ) {
    // What a quit or a crash left of the latest run is set right from its journal before anything
    // else: a batch Gmail confirmed counts, and Undo reaches it.
    try {
      const run = this.current()
      if (run && typeof this.repo.cleanBatches === 'function') {
        recoverSweep(this.repo, this.accountId, run.id)
        this.repo.saveCleanRun(this.counted(run))
      }
    } catch {
      /* The cache is closing; the next step recovers it. */
    }
  }
  // The run with its counts as its messages say now.
  private counted(run: Run): Run {
    const counts = this.repo.cleanCounts(this.accountId, run.id)
    return {
      ...run,
      archived: counts.archived,
      failed: counts.failed,
      undone: counts.undone,
      kept: counts.kept,
      left: run.undo === 'none' ? 0 : counts.left
    }
  }
  current(): Run | null {
    // A stand-in cache without Clean start's tables (some tests) has no run.
    return this.accountId && this.repo.cleanRun ? this.repo.cleanRun(this.accountId) : null
  }
  // Counts what a Clean start before `before` would archive, listing it with Gmail's search, and
  // keeps the list for Start.
  async preview(before: number, gmail: Pick<MailProvider, 'messages'>) {
    const seconds = Math.floor(before / 1000)
    const list = async (q: string) => {
      const found: Listed[] = []
      let token: string | undefined
      for (let pages = 0; pages < PREVIEW_PAGES; pages++) {
        const page = await gmail.messages(q, token)
        for (const message of page.messages) found.push({ messageId: message.id, threadId: message.threadId })
        token = page.nextPageToken
        if (!token) break
      }
      return found
    }
    const old = await list(`in:inbox before:${seconds}`)
    // A conversation with Inbox mail on or after the day isn't older than it.
    const recent = new Set((await list(`in:inbox after:${seconds - 1}`)).map((item) => item.threadId))
    const seen = new Set<string>()
    const items = old.filter((item) => {
      if (recent.has(item.threadId) || seen.has(item.messageId)) return false
      seen.add(item.messageId)
      return true
    })
    const token = randomUUID()
    // One count at a time is kept.
    this.previews.clear()
    this.previews.set(token, { before, items, at: Date.now() })
    return { token, before, conversations: new Set(items.map((item) => item.threadId)).size, messages: items.length }
  }
  start(token: string): Run {
    const preview = this.previews.get(token)
    if (!preview || Date.now() - preview.at > PREVIEW_AGE)
      throw new AppError('invalid', 'Count again before starting.')
    const current = this.current()
    if (current && (busy(current.state) || busy(current.undo)))
      throw new AppError('busy', 'Older mail is already being archived.')
    if (!preview.items.length) throw new AppError('invalid', 'Nothing in the Inbox is older than that.')
    this.previews.delete(token)
    const run: Run = {
      id: randomUUID(),
      accountId: this.accountId,
      before: preview.before,
      createdAt: Date.now(),
      conversations: new Set(preview.items.map((item) => item.threadId)).size,
      messages: preview.items.length,
      archived: 0,
      failed: 0,
      state: 'running',
      undo: 'none',
      undone: 0,
      kept: 0,
      left: 0,
      error: null
    }
    this.repo.freezeClean(run, preview.items)
    this.changed()
    this.kick()
    return run
  }
  control(id: string, action: 'cancel' | 'resume' | 'undo'): Run {
    const run = this.repo.cleanRun(this.accountId, id)
    if (!run) throw new AppError('invalid', 'This archive run is no longer available.')
    let next: Run
    if (action === 'cancel') {
      if (busy(run.state)) next = { ...run, state: 'cancelled' }
      else if (busy(run.undo)) next = { ...run, undo: 'stopped' }
      else return run
    } else if (action === 'resume') {
      if (run.undo === 'none' && ['stopped', 'cancelled', 'waiting'].includes(run.state))
        next = { ...run, state: 'running', error: null }
      else if (['stopped', 'waiting'].includes(run.undo)) next = { ...run, undo: 'running', error: null }
      else if (busy(run.state) || busy(run.undo)) return run
      else throw new AppError('invalid', 'This archive run has finished.')
    } else {
      // Undo stops archiving first; what is archived by then is given back.
      next = { ...run, state: busy(run.state) ? 'cancelled' : run.state, undo: 'running', error: null }
      this.undo = { runId: run.id, group: randomUUID(), history: null }
    }
    this.save(next)
    this.kick()
    return next
  }
  // After a sync: a run waiting for Gmail goes on, and one a restart interrupted resumes.
  resume() {
    const run = this.current()
    if (!run) return
    if (run.state === 'waiting' || run.undo === 'waiting')
      this.save({
        ...run,
        ...(run.state === 'waiting' ? { state: 'running' as const } : {}),
        ...(run.undo === 'waiting' ? { undo: 'running' as const } : {}),
        error: null
      })
    this.kick()
  }
  // Resolves once the steps under way have ended.
  settled() {
    return this.loop ?? Promise.resolve()
  }
  private kick() {
    if (this.loop) return
    const run = this.current()
    if (!run || (run.state !== 'running' && run.undo !== 'running')) return
    this.loop = this.drive().finally(() => {
      this.loop = null
    })
  }
  private save(run: Run) {
    this.repo.saveCleanRun(run)
    this.changed()
  }
  private async drive() {
    for (;;) {
      const run = this.current()
      if (!run) return
      const undoing = run.undo === 'running'
      if (!undoing && run.state !== 'running') return
      // Asked again once the step holds the action lock, and right before Gmail is called: a Cancel
      // or Undo that came while it waited stops it before anything is sent.
      const live = () => {
        const now = this.current()
        return !!now && now.id === run.id && (undoing ? now.undo === 'running' : now.state === 'running')
      }
      let batch: MailOperation | null | typeof STOPPED
      try {
        batch = undoing
          ? await this.step<MailOperation | null | typeof STOPPED>((owner) =>
              live() ? owner.sweepUndoNext(run.id, this.undoGroup(run.id), this.history(run.id), live) : Promise.resolve(STOPPED)
            )
          : await this.step<MailOperation | null | typeof STOPPED>((owner) =>
              live() ? owner.sweepNext(run.id, live) : Promise.resolve(STOPPED)
            )
      } catch (error) {
        const failure = publicError(error)
        const now = this.current()
        if (!now) return
        if (failure.code === 'cancelled') {
          // Quitting leaves the run as it is; the next start goes on with it. A step stopped because
          // the run was turned around while it waited (Cancel, then Undo) goes on with what the run
          // asks for now, which nothing else would start before the next sync.
          if (live()) return
          continue
        }
        // Gmail keeps its change history about a week. Once the run's has expired, Undo can no
        // longer tell which messages changed since, and the same read would fail at every sync:
        // it ends there, and what it didn't give back stays archived and is counted as left.
        if (undoing && error instanceof GmailNotFound && error.resource === 'history') {
          if (now.undo !== 'running') return
          const next = this.counted(now)
          next.undo = 'done'
          next.error = next.left ? HISTORY_GONE : null
          this.undo = null
          this.save(next)
          this.restored()
          return
        }
        // Nothing reached Gmail: the run waits, and goes on after the next sync.
        if (undoing ? now.undo === 'running' : now.state === 'running')
          this.save({ ...now, ...(undoing ? { undo: 'waiting' as const } : { state: 'waiting' as const }), error: failure.message })
        return
      }
      if (batch === STOPPED) continue
      const now = this.current()
      if (!now) return
      const next = this.counted(now)
      if (undoing) {
        // Why Gmail didn't give a message back, for the run's line.
        const reason = batch?.items.find((item) => item.state === 'failed' && !item.preserved?.length)?.error
        if (reason) this.undo = { ...this.undo!, reason }
        if (!batch && now.undo === 'running') {
          next.undo = 'done'
          next.error = next.left ? (this.undo?.reason ?? 'Gmail did not give them back.') : null
          this.undo = null
          this.save(next)
          this.restored()
          return
        }
      } else if (!batch) {
        if (now.state === 'running') next.state = 'done'
      } else if (next.failed > now.failed && now.state === 'running') {
        // Gmail refused a batch: the run stops there, and Resume goes on with the rest.
        next.state = 'stopped'
        next.error = batch.items.find((item) => item.state === 'failed')?.error ?? 'Gmail refused a batch.'
      }
      this.save(next)
      if (!batch) return
      await this.between().catch(() => {})
    }
  }
  private undoGroup(runId: string) {
    if (this.undo?.runId !== runId) this.undo = { runId, group: randomUUID(), history: null }
    return this.undo.group
  }
  // The history an Undo reads, from the earliest change the run made, read on before each step.
  private history(runId: string) {
    this.undoGroup(runId)
    if (this.undo!.history) return this.undo!.history
    const items = this.repo
      .cleanBatches(this.accountId, runId)
      .filter((batch) => !batch.undoOf)
      .flatMap((batch) => batch.items)
    const boundaries = items
      .map((item) => item.confirmedHistory ?? item.preflightHistory)
      .filter((value): value is string => !!value && /^\d+$/.test(value))
      .map((value) => BigInt(value))
    // A change confirmed at a history record is read from the record before it.
    const start = boundaries.length ? boundaries.reduce((a, b) => (a < b ? a : b)) - 1n : 0n
    return (this.undo!.history = new LabelHistory(new Set(items.map((item) => item.messageId)), String(start < 0n ? 0n : start)))
  }
}
const HISTORY_GONE =
  'Gmail no longer has the change history Undo checks, so the rest stays archived.'
const busy = (state: string) => state === 'running' || state === 'waiting'
// A step that found the run cancelled or undone once it held the action lock.
const STOPPED = Symbol('stopped')

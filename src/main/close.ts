import type { TrustedWindow } from './ipc'

type Kind = 'window' | 'quit'
export type CloseStage = 'input' | 'draft'
export type DraftKey = { accountId: string; id: string; revision: number }
type Request = {
  kind: Kind
  token: string
  stage: CloseStage
  // Main waits for the renderer's answer; the deadline runs unless a question is open.
  waiting?: boolean
  timer?: ReturnType<typeof setTimeout>
  // The deadline passed: this token no longer settles anything, the user's answer does.
  expired?: boolean
  // input: the renderer reported text it could not save under this token.
  unsaved?: boolean
  // input: the user chose Discard before the renderer reported under this token.
  discard?: boolean
  // input: main asked the renderer to drop the text it reported (volplane:discard-input).
  dropping?: boolean
}
export type CloseHost = {
  token: () => string
  // Destroys a window whose close finished, after the IPC reply that finished it.
  destroy: (entry: TrustedWindow) => void
  // A quit's request settled or went away; the quit carries on once none is left.
  settled: () => void
  // The quit was cancelled and the app stays open.
  resumed: () => void
  // Asks whether to discard reply text no draft could take. True discards it.
  discard: (entry: TrustedWindow) => Promise<boolean>
  // The window did not answer a stage in time. True closes it anyway; false keeps it open.
  stalled: (entry: TrustedWindow, stage: CloseStage) => Promise<boolean>
  // Discards, through the draft owner, an untouched reply draft made only for dropped text.
  discardDraft: (draft: DraftKey) => Promise<boolean>
  // Quit is stopping services; nothing cancels it any more.
  draining: () => boolean
}
// How long a window has to answer a stage. Longer than the renderer's five-second wait for reply
// drafts still being created, so a slow draft is not mistaken for a stuck window.
export const STAGE_DEADLINE = 10000

// Native Close and Quit never take what the user typed with them. A closing window passes through
// up to two stages, each answered by its renderer with the token it was sent:
//
//   input  The window holds reply text no composer has taken (`input`, from holdInput). It saves
//          that text into its reply drafts, after any still being created, and answers
//          flushedInput. Text left with no draft to go into asks Keep Editing or Discard. Discard
//          asks the window to drop exactly the text it reported (droppedInput answers, listing
//          the reply drafts made only for that text, which go back to the draft owner).
//   draft  The window has a composer (`composerId`). It saves and answers ackComposerClose, or
//          cancelComposerClose when storage refused the save.
//
// A window with neither closes at once. Quit lasts until no window has a stage left; keeping the
// text, or a save that failed, in any window cancels the whole quit. A stage the window does not
// answer within STAGE_DEADLINE asks Keep Open or Close Anyway; its token is dead from then on.
export class CloseHandshake {
  private requests = new Map<number, Request>()
  // The question open for each window, if any.
  private asking = new Map<number, object>()
  constructor(
    private windows: Map<number, TrustedWindow>,
    private host: CloseHost
  ) {}
  holds(entry: TrustedWindow) {
    return !!entry.input || !!entry.composerId
  }
  has(contents: number) {
    return this.requests.has(contents)
  }
  pending(kind?: Kind) {
    return [...this.requests.values()].some((request) => !kind || request.kind === kind)
  }
  stages() {
    return [...this.requests.values()].map((request) => request.stage)
  }
  // While a window saves its typed input, a reply draft still being made for it can take the text.
  collecting(entry: TrustedWindow) {
    return this.requests.get(id(entry))?.stage === 'input'
  }
  request(entry: TrustedWindow, kind: Kind) {
    if (entry.input) this.stage(entry, kind, 'input')
    else if (entry.composerId) this.stage(entry, kind, 'draft')
  }
  flushed(entry: TrustedWindow, token: string, unsaved: boolean) {
    const request = this.answer(entry, token, 'input')
    if (!request || request.dropping) return
    this.answered(request)
    if (!unsaved) return this.advance(entry, request)
    // The user already chose Discard for this window's text; this report is what is left of it.
    if (request.discard) return this.drop(entry, request)
    request.unsaved = true
    this.confirm(entry)
  }
  // The window dropped the text it reported. Drafts made only for that text go back to the draft
  // owner first, so the composer stage cannot save into them; text it still holds asks again.
  dropped(entry: TrustedWindow, token: string, unsaved: boolean, drafts: DraftKey[]) {
    const request = this.answer(entry, token, 'input')
    if (!request?.dropping) return
    request.dropping = false
    this.answered(request)
    void Promise.all(
      drafts.map((draft) =>
        this.host
          .discardDraft(draft)
          .catch(() => false)
          .then((discarded) => {
            if (discarded) this.discarded(draft.id, draft.accountId)
          })
      )
    ).then(() => {
      if (entry.window.isDestroyed() || this.requests.get(id(entry)) !== request) return
      if (!unsaved) return this.advance(entry, request)
      request.unsaved = true
      this.confirm(entry)
    })
  }
  ack(entry: TrustedWindow, token: string) {
    const request = this.answer(entry, token, 'draft')
    if (!request) return
    this.remove(id(entry))
    if (entry.closing) entry.closing.acknowledged = true
    if (request.kind === 'quit') return this.host.settled()
    entry.composerId = undefined
    entry.composerAccountId = undefined
    this.host.destroy(entry)
  }
  cancel(entry: TrustedWindow, token: string) {
    const request = this.answer(entry, token)
    if (!request || this.host.draining()) return
    this.keep(entry, request)
  }
  // A page that loaded again holds none of its old page's text; a composer claim still answers.
  loaded(entry: TrustedWindow) {
    const request = this.requests.get(id(entry))
    if (!request) return
    if (request.stage === 'input') {
      entry.input = false
      return this.advance(entry, request)
    }
    if (entry.composerId) send(entry, 'volplane:close-draft', { id: entry.composerId, token: request.token })
  }
  // A dead renderer holds no unsaved edits; its claims must not block close or quit.
  gone(entry: TrustedWindow) {
    const request = this.requests.get(id(entry))
    this.remove(id(entry))
    this.asking.delete(id(entry))
    entry.closing = undefined
    entry.composerId = undefined
    entry.composerAccountId = undefined
    entry.input = false
    if (request?.kind === 'window') this.host.destroy(entry)
    this.host.settled()
  }
  closed(contents: number) {
    this.remove(contents)
    this.asking.delete(contents)
  }
  // A committed tombstone settles its composer's stage before the draft's identity goes, so late
  // ACKs cannot strand quit. Typed text the window is still saving keeps its own stage.
  discarded(draftId: string, accountId?: string) {
    for (const [contents, entry] of this.windows) {
      if (entry.composerId !== draftId || (accountId && (entry.composerAccountId ?? entry.accountId) && (entry.composerAccountId ?? entry.accountId) !== accountId)) continue
      entry.composerId = undefined
    entry.composerAccountId = undefined
      const request = this.requests.get(contents)
      if (request?.stage === 'input') continue
      this.remove(contents)
      entry.closing = undefined
      if (entry.draftId !== undefined || request?.kind === 'window') this.host.destroy(entry)
    }
    this.host.settled()
  }
  // The window's current request, if this answer is for it and its deadline has not passed.
  private answer(entry: TrustedWindow, token: string, stage?: CloseStage) {
    const request = this.requests.get(id(entry))
    if (request?.token !== token || request.expired || (stage && request.stage !== stage)) return
    return request
  }
  // The typed text is in drafts, or the user chose to discard it: the composer saves next.
  private advance(entry: TrustedWindow, request: Request) {
    if (entry.composerId) return this.stage(entry, request.kind, 'draft')
    this.remove(id(entry))
    entry.closing = { token: request.token, acknowledged: true }
    if (request.kind === 'quit') this.host.settled()
    else this.host.destroy(entry)
  }
  private stage(entry: TrustedWindow, kind: Kind, stage: CloseStage) {
    const token = this.host.token()
    const request: Request = { kind, token, stage }
    this.remove(id(entry))
    this.requests.set(id(entry), request)
    entry.closing = { token, acknowledged: false }
    if (stage === 'input') send(entry, 'volplane:flush-input', { token })
    else send(entry, 'volplane:close-draft', { id: entry.composerId, token })
    this.wait(entry, request)
  }
  // Asks the window to drop the text it reported under this token.
  private drop(entry: TrustedWindow, request: Request) {
    request.unsaved = false
    request.discard = false
    request.dropping = true
    send(entry, 'volplane:discard-input', { token: request.token })
    this.wait(entry, request)
  }
  // Discard unsaved reply? One question per window; its answer decides whichever close the window
  // is in by then. A report still to come under that close's token is dropped when it arrives.
  private confirm(entry: TrustedWindow) {
    this.ask(
      entry,
      (entry) => this.host.discard(entry),
      (discard, current) => {
        if (current?.stage !== 'input' || current.expired) return
        if (!discard) return this.keep(entry, current)
        if (current.unsaved) this.drop(entry, current)
        else current.discard = true
      }
    )
  }
  // The window let its stage's deadline pass: the user keeps it open or closes it anyway.
  private expire(entry: TrustedWindow, request: Request) {
    request.timer = undefined
    // A question already open pauses the deadline; its answer arms it again.
    if (this.requests.get(id(entry)) !== request || this.asking.has(id(entry))) return
    if (this.host.draining()) return
    request.expired = true
    request.waiting = false
    this.ask(
      entry,
      (entry) => this.host.stalled(entry, request.stage),
      (closeAnyway, current) => {
        if (!current) return
        if (closeAnyway) this.abandon(entry, current)
        else this.keep(entry, current)
      }
    )
  }
  private ask(
    entry: TrustedWindow,
    question: (entry: TrustedWindow) => Promise<boolean>,
    decide: (answer: boolean, current: Request | undefined) => void
  ) {
    const contents = id(entry)
    if (this.asking.has(contents) || entry.window.isDestroyed()) return
    const asked = {}
    this.asking.set(contents, asked)
    this.disarm(this.requests.get(contents))
    void question(entry)
      .catch(() => false)
      .then((answer) => {
        if (this.asking.get(contents) !== asked) return
        this.asking.delete(contents)
        if (entry.window.isDestroyed()) return
        decide(answer, this.requests.get(contents))
        // The renderer's deadline runs again once nobody is deciding.
        const current = this.requests.get(contents)
        if (current?.waiting) this.arm(entry, current)
      })
  }
  private wait(entry: TrustedWindow, request: Request) {
    request.waiting = true
    this.arm(entry, request)
  }
  private answered(request: Request) {
    request.waiting = false
    this.disarm(request)
  }
  private arm(entry: TrustedWindow, request: Request) {
    this.disarm(request)
    if (this.asking.has(id(entry)) || request.expired) return
    request.timer = setTimeout(() => this.expire(entry, request), STAGE_DEADLINE)
    request.timer.unref?.()
  }
  private disarm(request: Request | undefined) {
    if (request?.timer) clearTimeout(request.timer)
    if (request) request.timer = undefined
  }
  private remove(contents: number) {
    this.disarm(this.requests.get(contents))
    this.requests.delete(contents)
  }
  // Close Anyway: the window goes, or stops holding up the quit, with whatever it had not saved.
  private abandon(entry: TrustedWindow, request: Request) {
    this.remove(id(entry))
    entry.closing = { token: request.token, acknowledged: true }
    if (request.kind === 'quit') this.host.settled()
    else this.host.destroy(entry)
  }
  private keep(entry: TrustedWindow, request: Request) {
    if (request.kind === 'quit') {
      this.host.resumed()
      for (const contents of [...this.requests.keys()]) this.remove(contents)
      for (const each of this.windows.values()) {
        each.closing = undefined
        resume(each)
      }
      return
    }
    this.remove(id(entry))
    entry.closing = undefined
    resume(entry)
  }
}
const id = (entry: TrustedWindow) => entry.window.webContents.id
function send(entry: TrustedWindow, channel: string, value?: unknown) {
  if (entry.window.isDestroyed()) return
  if (value === undefined) entry.window.webContents.send(channel)
  else entry.window.webContents.send(channel, value)
}
// The window edits again: its composer, and its reply fields.
function resume(entry: TrustedWindow) {
  if (entry.composerId) send(entry, 'volplane:resume-draft', entry.composerId)
  send(entry, 'volplane:resume-input')
}

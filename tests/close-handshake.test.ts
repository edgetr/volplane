// @vitest-environment node
import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
const native = vi.hoisted(() => ({
  handlers: new Map<
    string,
    (event: unknown, input: unknown) => Promise<{ ok: boolean; value?: unknown; error?: { code: string } }>
  >()
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (id: string, callback: (event: unknown, input: unknown) => Promise<{ ok: boolean }>) =>
      native.handlers.set(id, callback),
    removeHandler: (id: string) => native.handlers.delete(id)
  },
  shell: {},
  clipboard: {},
  Menu: {}
}))
import { CloseHandshake, STAGE_DEADLINE } from '../src/main/close'
import { registerIpc, type TrustedWindow } from '../src/main/ipc'
import { DraftView } from '../src/shared/drafts'
import type { BrowserWindow } from 'electron'
import type { MailService } from '../src/main/service'

const TOKEN = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function harness() {
  let next = 0
  const windows = new Map<number, TrustedWindow>()
  const add = (id: number, fields: Partial<TrustedWindow> = {}) => {
    const sent: [string, unknown][] = []
    const entry = {
      window: {
        webContents: { id, send: (channel: string, value: unknown) => sent.push([channel, value]) },
        isDestroyed: () => false
      },
      rendererUrl: 'file:///app/index.html',
      ...fields
    } as unknown as TrustedWindow
    windows.set(id, entry)
    return { entry, sent }
  }
  const answers: ((discard: boolean) => void)[] = []
  const stalls: ((closeAnyway: boolean) => void)[] = []
  const host = {
    token: () => TOKEN(++next),
    destroy: vi.fn(),
    settled: vi.fn(),
    resumed: vi.fn(),
    discard: vi.fn(() => new Promise<boolean>((resolve) => answers.push(resolve))),
    stalled: vi.fn(
      (_entry: TrustedWindow, _stage: string) =>
        new Promise<boolean>((resolve) => stalls.push(resolve))
    ),
    discardDraft: vi.fn(
      async (_draft: { accountId: string; id: string; revision: number }) => true
    ),
    draining: () => false
  }
  return { closer: new CloseHandshake(windows, host), add, host, answers, stalls }
}
// Lets the handshake's promise chains (questions, draft discards) run.
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}
const flushes = (sent: [string, unknown][]) =>
  sent.filter(([channel]) => channel === 'volplane:flush-input').map(([, value]) => value)
const closes = (sent: [string, unknown][]) =>
  sent.filter(([channel]) => channel === 'volplane:close-draft').map(([, value]) => value)
const drops = (sent: [string, unknown][]) =>
  sent.filter(([channel]) => channel === 'volplane:discard-input').map(([, value]) => value)

it('a window holding reply text saves it before closing, then closes without a composer', () => {
  const { closer, add, host } = harness()
  const { entry, sent } = add(1)
  expect(closer.holds(entry)).toBe(false)
  entry.input = true
  expect(closer.holds(entry)).toBe(true)
  closer.request(entry, 'window')
  expect(flushes(sent)).toEqual([{ token: TOKEN(1) }])
  expect(closer.collecting(entry)).toBe(true)
  expect(entry.closing).toEqual({ token: TOKEN(1), acknowledged: false })
  // Only the input stage's own answer settles it.
  closer.ack(entry, TOKEN(1))
  closer.flushed(entry, TOKEN(9), false)
  expect(host.destroy).not.toHaveBeenCalled()
  closer.flushed(entry, TOKEN(1), false)
  expect(host.destroy).toHaveBeenCalledWith(entry)
  expect(closer.has(1)).toBe(false)
  expect(entry.closing?.acknowledged).toBe(true)
})

it('with a composer open too, the composer saves once the typed text is in its drafts', () => {
  const { closer, add, host } = harness()
  const { entry, sent } = add(1, { input: true, composerId: 'composer' })
  closer.request(entry, 'window')
  expect(closes(sent)).toEqual([])
  closer.flushed(entry, TOKEN(1), false)
  expect(closes(sent)).toEqual([{ id: 'composer', token: TOKEN(2) }])
  expect(closer.collecting(entry)).toBe(false)
  expect(entry.closing).toEqual({ token: TOKEN(2), acknowledged: false })
  closer.ack(entry, TOKEN(1))
  expect(host.destroy).not.toHaveBeenCalled()
  closer.ack(entry, TOKEN(2))
  expect(host.destroy).toHaveBeenCalledWith(entry)
  expect(entry.composerId).toBeUndefined()
})

it('text with no draft to go into asks once; Keep Editing leaves the window open and editable', async () => {
  const { closer, add, host, answers } = harness()
  const { entry, sent } = add(1, { input: true })
  closer.request(entry, 'window')
  closer.flushed(entry, TOKEN(1), true)
  closer.flushed(entry, TOKEN(1), true)
  expect(host.discard).toHaveBeenCalledOnce()
  answers[0]!(false)
  await Promise.resolve()
  await Promise.resolve()
  expect(host.destroy).not.toHaveBeenCalled()
  expect(host.resumed).not.toHaveBeenCalled()
  expect(closer.has(1)).toBe(false)
  expect(entry.closing).toBeUndefined()
  expect(sent.at(-1)).toEqual(['volplane:resume-input', undefined])
  // Closing again asks again; Discard drops the text, then closes.
  closer.request(entry, 'window')
  closer.flushed(entry, TOKEN(2), true)
  expect(host.discard).toHaveBeenCalledTimes(2)
  answers[1]!(true)
  await settle()
  expect(drops(sent)).toEqual([{ token: TOKEN(2) }])
  expect(host.destroy).not.toHaveBeenCalled()
  closer.dropped(entry, TOKEN(2), false, [])
  await settle()
  expect(host.destroy).toHaveBeenCalledWith(entry)
})

it('a quit that supersedes a close while it asks keeps one question, which decides the quit', async () => {
  const { closer, add, host, answers } = harness()
  const { entry, sent } = add(1, { input: true })
  closer.request(entry, 'window')
  closer.flushed(entry, TOKEN(1), true)
  closer.request(entry, 'quit')
  expect(flushes(sent)).toEqual([{ token: TOKEN(1) }, { token: TOKEN(2) }])
  closer.flushed(entry, TOKEN(2), true)
  expect(host.discard).toHaveBeenCalledOnce()
  expect(closer.pending('quit')).toBe(true)
  answers[0]!(true)
  await settle()
  // The answer drops what the window reported under the quit's token.
  expect(drops(sent)).toEqual([{ token: TOKEN(2) }])
  closer.dropped(entry, TOKEN(2), false, [])
  await settle()
  expect(host.destroy).not.toHaveBeenCalled()
  expect(closer.pending('quit')).toBe(false)
  expect(host.settled).toHaveBeenCalled()
})

it('quit waits for every window and stage; keeping the reply cancels the whole quit', async () => {
  const { closer, add, host, answers } = harness()
  const main = add(1, { input: true })
  const popup = add(2, { composerId: 'popup', draftId: 'popup' })
  const idle = add(3)
  for (const { entry } of [main, popup, idle])
    if (closer.holds(entry)) closer.request(entry, 'quit')
  expect(closer.stages()).toEqual(['input', 'draft'])
  closer.ack(popup.entry, TOKEN(2))
  expect(host.settled).toHaveBeenCalledTimes(1)
  expect(closer.pending('quit')).toBe(true)
  closer.flushed(main.entry, TOKEN(1), true)
  answers[0]!(false)
  await Promise.resolve()
  await Promise.resolve()
  expect(host.resumed).toHaveBeenCalledOnce()
  expect(closer.pending()).toBe(false)
  expect(popup.sent.at(-2)).toEqual(['volplane:resume-draft', 'popup'])
  expect(main.sent.at(-1)).toEqual(['volplane:resume-input', undefined])
  expect(main.entry.closing).toBeUndefined()
  // The next quit goes through once the reply is saved.
  closer.request(main.entry, 'quit')
  closer.request(popup.entry, 'quit')
  closer.flushed(main.entry, TOKEN(3), false)
  closer.ack(popup.entry, TOKEN(4))
  expect(closer.pending('quit')).toBe(false)
  expect(host.destroy).not.toHaveBeenCalled()
})

it('a composer that cannot save cancels only its own window close', () => {
  const { closer, add, host } = harness()
  const main = add(1, { composerId: 'main' })
  const popup = add(2, { composerId: 'popup', draftId: 'popup' })
  closer.request(main.entry, 'window')
  closer.request(popup.entry, 'window')
  closer.cancel(main.entry, TOKEN(1))
  expect(host.resumed).not.toHaveBeenCalled()
  expect(main.sent.slice(-2)).toEqual([
    ['volplane:resume-draft', 'main'],
    ['volplane:resume-input', undefined]
  ])
  expect(closer.has(1)).toBe(false)
  closer.ack(popup.entry, TOKEN(2))
  expect(host.destroy).toHaveBeenCalledWith(popup.entry)
})

it('a renderer that goes away or a draft discarded mid-close never strands the close', () => {
  const { closer, add, host } = harness()
  const kept = add(1, { input: true, composerId: 'discarded' })
  closer.request(kept.entry, 'window')
  // The discard settles the composer, not the typed text still being saved.
  closer.discarded('discarded')
  expect(host.destroy).not.toHaveBeenCalled()
  expect(kept.entry.composerId).toBeUndefined()
  closer.flushed(kept.entry, TOKEN(1), false)
  expect(closes(kept.sent)).toEqual([])
  expect(host.destroy).toHaveBeenCalledWith(kept.entry)
  const crashed = add(2, { input: true })
  closer.request(crashed.entry, 'window')
  closer.gone(crashed.entry)
  expect(host.destroy).toHaveBeenCalledWith(crashed.entry)
  expect(crashed.entry.input).toBe(false)
  expect(closer.has(2)).toBe(false)
  // A page that loaded again holds none of the old page's text.
  const reloaded = add(3, { input: true, composerId: 'reloaded' })
  closer.request(reloaded.entry, 'window')
  closer.loaded(reloaded.entry)
  expect(closes(reloaded.sent)).toEqual([{ id: 'reloaded', token: TOKEN(4) }])
})

it('Discard drops the reported text before the composer stage; a draft made only for it is discarded', async () => {
  const { closer, add, host, answers } = harness()
  // The reply draft was made and claimed before the quit, but reached the window only later.
  const { entry, sent } = add(1, { input: true, composerId: 'late' })
  closer.request(entry, 'quit')
  closer.flushed(entry, TOKEN(1), true)
  answers[0]!(true)
  await settle()
  // Main asks the window to drop exactly what it reported, and waits for it.
  expect(drops(sent)).toEqual([{ token: TOKEN(1) }])
  expect(closes(sent)).toEqual([])
  expect(closer.pending('quit')).toBe(true)
  // A repeated flush answer does not stand in for the drop.
  closer.flushed(entry, TOKEN(1), false)
  closer.dropped(entry, TOKEN(9), false, [])
  await settle()
  expect(closes(sent)).toEqual([])
  expect(closer.pending('quit')).toBe(true)
  const late = { accountId: 'account', id: 'late', revision: 0 }
  closer.dropped(entry, TOKEN(1), false, [late])
  await settle()
  expect(host.discardDraft).toHaveBeenCalledExactlyOnceWith(late)
  // The discarded draft was the composer claim: no composer stage saves into it.
  expect(closes(sent)).toEqual([])
  expect(entry.composerId).toBeUndefined()
  expect(closer.pending('quit')).toBe(false)
  expect(host.settled).toHaveBeenCalled()
  // The drop is answered once.
  closer.dropped(entry, TOKEN(1), false, [late])
  await settle()
  expect(host.discardDraft).toHaveBeenCalledOnce()
})

it('after a Discard, a draft the owner keeps still gets its composer stage', async () => {
  const { closer, add, host, answers } = harness()
  const { entry, sent } = add(1, { input: true, composerId: 'kept' })
  closer.request(entry, 'window')
  closer.flushed(entry, TOKEN(1), true)
  answers[0]!(true)
  await settle()
  host.discardDraft.mockResolvedValueOnce(false)
  closer.dropped(entry, TOKEN(1), false, [{ accountId: 'account', id: 'kept', revision: 0 }])
  await settle()
  expect(closes(sent)).toEqual([{ id: 'kept', token: TOKEN(2) }])
  expect(host.destroy).not.toHaveBeenCalled()
  closer.ack(entry, TOKEN(2))
  expect(host.destroy).toHaveBeenCalledWith(entry)
})

it('a Discard chosen before a superseding quit reported applies to that report; new text asks again', async () => {
  const { closer, add, host, answers } = harness()
  const { entry, sent } = add(1, { input: true })
  closer.request(entry, 'window')
  closer.flushed(entry, TOKEN(1), true)
  closer.request(entry, 'quit')
  answers[0]!(true)
  await settle()
  expect(drops(sent)).toEqual([])
  // The quit's report is dropped without a second question.
  closer.flushed(entry, TOKEN(2), true)
  expect(host.discard).toHaveBeenCalledOnce()
  expect(drops(sent)).toEqual([{ token: TOKEN(2) }])
  // Text still held after the drop changed since the report: it is the user's, so ask again.
  closer.dropped(entry, TOKEN(2), true, [])
  await settle()
  expect(host.discard).toHaveBeenCalledTimes(2)
  answers[1]!(true)
  await settle()
  expect(drops(sent)).toEqual([{ token: TOKEN(2) }, { token: TOKEN(2) }])
  closer.dropped(entry, TOKEN(2), false, [])
  await settle()
  expect(closer.pending()).toBe(false)
  expect(host.settled).toHaveBeenCalled()
})

it('a stage the window never answers asks Keep Open or Close Anyway; its token is dead after the deadline', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const { closer, add, host, stalls } = harness()
    const main = add(1, { input: true })
    closer.request(main.entry, 'quit')
    vi.advanceTimersByTime(STAGE_DEADLINE - 1)
    expect(host.stalled).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(host.stalled).toHaveBeenCalledExactlyOnceWith(main.entry, 'input')
    // An answer after the deadline no longer settles the stage.
    closer.flushed(main.entry, TOKEN(1), false)
    expect(closer.pending('quit')).toBe(true)
    expect(host.settled).not.toHaveBeenCalled()
    // Keep Open cancels the quit; the window edits again.
    stalls[0]!(false)
    await settle()
    expect(host.resumed).toHaveBeenCalledOnce()
    expect(closer.pending()).toBe(false)
    expect(main.entry.closing).toBeUndefined()
    expect(main.sent.at(-1)).toEqual(['volplane:resume-input', undefined])
    closer.flushed(main.entry, TOKEN(1), false)
    expect(host.settled).not.toHaveBeenCalled()
    // The next quit has its own token and deadline.
    closer.request(main.entry, 'quit')
    expect(flushes(main.sent).at(-1)).toEqual({ token: TOKEN(2) })
    closer.flushed(main.entry, TOKEN(2), false)
    expect(closer.pending('quit')).toBe(false)
    vi.advanceTimersByTime(STAGE_DEADLINE * 2)
    expect(host.stalled).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

it('Close Anyway closes a window whose composer never answered, and lets a quit go on', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const { closer, add, host, stalls } = harness()
    const popup = add(2, { composerId: 'popup', draftId: 'popup' })
    closer.request(popup.entry, 'window')
    vi.advanceTimersByTime(STAGE_DEADLINE)
    expect(host.stalled).toHaveBeenCalledWith(popup.entry, 'draft')
    closer.ack(popup.entry, TOKEN(1))
    closer.cancel(popup.entry, TOKEN(1))
    expect(host.destroy).not.toHaveBeenCalled()
    expect(popup.sent.filter(([channel]) => channel.startsWith('volplane:resume'))).toEqual([])
    stalls[0]!(true)
    await settle()
    expect(host.destroy).toHaveBeenCalledExactlyOnceWith(popup.entry)
    // In a quit, Close Anyway settles that window and the quit carries on.
    const main = add(1, { composerId: 'main' })
    const idle = add(3, { composerId: 'idle' })
    closer.request(main.entry, 'quit')
    closer.request(idle.entry, 'quit')
    closer.ack(idle.entry, TOKEN(3))
    vi.advanceTimersByTime(STAGE_DEADLINE)
    expect(host.stalled).toHaveBeenCalledTimes(2)
    stalls[1]!(true)
    await settle()
    expect(closer.pending('quit')).toBe(false)
    expect(main.entry.closing?.acknowledged).toBe(true)
    expect(host.resumed).not.toHaveBeenCalled()
    expect(host.destroy).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

it('the deadline pauses while the user decides, covers the drop, and ends with the renderer', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const { closer, add, host, answers, stalls } = harness()
    const { entry, sent } = add(1, { input: true })
    closer.request(entry, 'quit')
    closer.flushed(entry, TOKEN(1), true)
    vi.advanceTimersByTime(STAGE_DEADLINE * 3)
    expect(host.stalled).not.toHaveBeenCalled()
    answers[0]!(true)
    await settle()
    expect(drops(sent)).toEqual([{ token: TOKEN(1) }])
    vi.advanceTimersByTime(STAGE_DEADLINE)
    expect(host.stalled).toHaveBeenCalledExactlyOnceWith(entry, 'input')
    // The drop's late answer is rejected; nothing is discarded behind the question.
    closer.dropped(entry, TOKEN(1), false, [{ accountId: 'account', id: 'late', revision: 0 }])
    await settle()
    expect(host.discardDraft).not.toHaveBeenCalled()
    expect(closer.pending('quit')).toBe(true)
    stalls[0]!(false)
    await settle()
    expect(host.resumed).toHaveBeenCalledOnce()
    // A renderer that goes away leaves no deadline behind.
    const crashed = add(2, { composerId: 'crashed' })
    closer.request(crashed.entry, 'quit')
    closer.gone(crashed.entry)
    vi.advanceTimersByTime(STAGE_DEADLINE * 2)
    expect(host.stalled).toHaveBeenCalledOnce()
    expect(closer.pending()).toBe(false)
  } finally {
    vi.useRealTimers()
  }
})

// The IPC boundary: typed-input requests while closing, and drafts created meanwhile.
let cleanup = () => {}
afterEach(() => cleanup())
const draft = (id: string) =>
  DraftView.parse({
    id,
    accountId: 'account',
    mode: 'reply',
    threadId: 'thread',
    inReplyTo: '',
    references: '',
    messageId: `<${id}@invalid>`,
    version: 0,
    revision: 0,
    fields: {
      from: 'owner@example.test',
      to: '',
      cc: '',
      bcc: '',
      subject: '',
      html: '<p></p>',
      text: '',
      format: 'rich',
      attachments: []
    },
    updatedAt: 1,
    providerDraftId: null,
    providerMessageId: null,
    syncedRevision: null,
    state: 'local',
    error: null,
    recoveries: []
  })
function ipc() {
  const main = { url: 'file:///app/index.html' }
  const contents = Object.assign(new EventEmitter(), { id: 4, mainFrame: main })
  const window = { webContents: contents, isDestroyed: () => false } as unknown as BrowserWindow
  const owner: TrustedWindow = { window, rendererUrl: main.url }
  let release!: () => void
  const service = {
    createDraft: vi.fn(
      (input: { mode: string }) =>
        new Promise((resolve) => (release = () => resolve(draft(`created_${input.mode}`))))
    )
  } as unknown as MailService
  const close = {
    quitting: false,
    generation: 0,
    collecting: false,
    flushed: vi.fn(),
    dropped: vi.fn()
  }
  cleanup = registerIpc(
    window,
    main.url,
    service,
    new Map([[contents.id, owner]]),
    undefined,
    {
      ack: () => {},
      cancel: () => {},
      flushed: close.flushed,
      dropped: close.dropped,
      collecting: () => close.collecting,
      isQuitting: () => close.quitting,
      generation: () => close.generation
    }
  )
  const invoke = (method: string, input: unknown) =>
    native.handlers.get(`volplane:${method}`)!({ sender: contents, senderFrame: main }, input)
  return { owner, close, invoke, release: () => release() }
}

it('a reply draft made while a quit collects typed input reaches its window; later ones stay in Drafts', async () => {
  const h = ipc()
  const reply = h.invoke('createDraft', { accountId: 'account', mode: 'reply', threadId: 'thread' })
  await Promise.resolve()
  h.close.quitting = true
  h.close.generation++
  h.close.collecting = true
  h.owner.closing = { token: TOKEN(1), acknowledged: false }
  h.release()
  expect(await reply).toMatchObject({ ok: true, value: { id: 'created_reply' } })
  expect(h.owner.composerId).toBe('created_reply')
  // Admitted before the close, finished after its input stage: no new composer.
  h.close.quitting = false
  h.close.collecting = false
  h.owner.closing = undefined
  const forward = h.invoke('createDraft', {
    accountId: 'account',
    mode: 'forward',
    threadId: 'thread'
  })
  await Promise.resolve()
  h.owner.closing = { token: TOKEN(2), acknowledged: false }
  h.release()
  expect(await forward).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  expect(h.owner.composerId).toBe('created_reply')
})

it('a closing window can still declare and flush typed input, through validated requests only', async () => {
  const h = ipc()
  h.owner.closing = { token: TOKEN(1), acknowledged: false }
  expect(await h.invoke('holdInput', { held: true })).toEqual({ ok: true, value: null })
  expect(h.owner.input).toBe(true)
  expect(await h.invoke('flushedInput', { token: TOKEN(1), unsaved: true })).toEqual({
    ok: true,
    value: null
  })
  expect(h.close.flushed).toHaveBeenCalledWith(h.owner, TOKEN(1), true)
  expect(await h.invoke('holdInput', { held: 'yes' })).toMatchObject({ ok: false })
  expect(await h.invoke('flushedInput', { token: 'not-a-token', unsaved: false })).toMatchObject({
    ok: false
  })
  expect(await h.invoke('holdInput', { held: false, extra: 1 })).toMatchObject({ ok: false })
  expect(h.close.flushed).toHaveBeenCalledOnce()
  // The answer to a Discard: what is still unsaved, and the drafts made only for the dropped text.
  const made = { accountId: 'account', id: 'created_reply', revision: 0 }
  expect(
    await h.invoke('droppedInput', { token: TOKEN(1), unsaved: false, drafts: [made] })
  ).toEqual({ ok: true, value: null })
  expect(h.close.dropped).toHaveBeenCalledWith(h.owner, TOKEN(1), false, [made])
  for (const bad of [
    { token: TOKEN(1), unsaved: false },
    { token: TOKEN(1), unsaved: false, drafts: [{ accountId: 'account', id: 'created_reply' }] },
    { token: TOKEN(1), unsaved: false, drafts: [{ ...made, revision: -1 }] },
    { token: TOKEN(1), unsaved: false, drafts: Array.from({ length: 17 }, () => made) },
    { token: 'not-a-token', unsaved: false, drafts: [] }
  ])
    expect(await h.invoke('droppedInput', bad)).toMatchObject({ ok: false })
  expect(h.close.dropped).toHaveBeenCalledOnce()
  expect(await h.invoke('createDraft', { accountId: 'account', mode: 'new' })).toMatchObject({
    ok: false,
    error: { code: 'busy' }
  })
})

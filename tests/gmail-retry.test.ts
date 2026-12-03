// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
let Gmail: typeof import('../src/main/mail/gmail').Gmail
let GmailReadRejected: typeof import('../src/main/errors').GmailReadRejected
let GmailUnavailable: typeof import('../src/main/errors').GmailUnavailable
const ok = () =>
  new Response(JSON.stringify({ emailAddress: 'boundary@example.invalid', historyId: 'opaque' }))
const limited = (after: string) =>
  new Response(JSON.stringify({ error: { errors: [{ reason: 'rateLimitExceeded' }] } }), {
    status: 403,
    headers: { 'Retry-After': after }
  })
const controllers: AbortController[] = []
const call = (token: () => Promise<string> = async () => 'isolated-boundary') => {
  const controller = new AbortController()
  controllers.push(controller)
  return {
    controller,
    promise: new Gmail(token, controller.signal).profile().catch((error: unknown) => error)
  }
}
beforeEach(async () => {
  vi.resetModules()
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-10-14T01:00:00Z'))
  ;({ Gmail } = await import('../src/main/mail/gmail'))
  ;({ GmailReadRejected, GmailUnavailable } = await import('../src/main/errors'))
})
afterEach(async () => {
  controllers.splice(0).forEach((c) => c.abort())
  await vi.runAllTimersAsync()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
it.each(['30', 'Wed, 14 Oct 2026 01:00:30 GMT'])(
  'honors Retry-After %s as a shared minimum for competing callers',
  async (after) => {
    const starts: number[] = [],
      epoch = Date.now()
    const fetch = vi.fn(async () => {
      starts.push(Date.now() - epoch)
      return starts.length === 1 ? limited(after) : ok()
    })
    vi.stubGlobal('fetch', fetch)
    const first = call()
    await vi.advanceTimersByTimeAsync(500)
    const second = call()
    await vi.advanceTimersByTimeAsync(29499)
    // Requests start as soon as the quota allows (no fixed spacing); the cooldown holds both.
    expect(starts).toEqual([0])
    await vi.advanceTimersByTimeAsync(1500)
    await Promise.all([first.promise, second.promise])
    expect(starts.slice(1).every((n) => n >= 30000)).toBe(true)
  }
)
it('cancels a queued cooldown caller without letting later callers bypass it', async () => {
  const starts: number[] = [],
    epoch = Date.now()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      starts.push(Date.now() - epoch)
      return starts.length === 1 ? limited('30') : ok()
    })
  )
  const first = call()
  await vi.advanceTimersByTimeAsync(500)
  const cancelled = call()
  cancelled.controller.abort()
  expect(await cancelled.promise).toMatchObject({ code: 'cancelled' })
  const later = call()
  await vi.advanceTimersByTimeAsync(29000)
  expect(starts).toEqual([0])
  await vi.advanceTimersByTimeAsync(1001)
  await Promise.all([first.promise, later.promise])
  expect(starts.slice(1).every((n) => n >= 30000)).toBe(true)
})
it('bounds repeated limiting failures while retaining the classified reason', async () => {
  const fetch = vi.fn(async () => limited('0'))
  vi.stubGlobal('fetch', fetch)
  const result = call()
  await vi.runAllTimersAsync()
  expect(fetch).toHaveBeenCalledTimes(7)
  const error = await result.promise
  expect(error).toMatchObject({
    code: 'provider',
    message: expect.stringContaining('rateLimitExceeded')
  })
  expect(error instanceof GmailUnavailable).toBe(false)
})
it.each([
  ['a server error', () => new Response('{}', { status: 503 }), 'provider'],
  [
    'no response',
    () => {
      throw new TypeError('fetch failed')
    },
    'offline'
  ]
])('marks %s that outlasts every retry as unavailable', async (_name, respond, code) => {
  const fetch = vi.fn(async () => respond())
  vi.stubGlobal('fetch', fetch)
  const result = call()
  await vi.runAllTimersAsync()
  const error = await result.promise
  expect(fetch).toHaveBeenCalledTimes(7)
  expect(error).toMatchObject({ code })
  expect(error instanceof GmailUnavailable).toBe(true)
})
it('defers a server minimum beyond the foreground budget without starting another caller early', async () => {
  const fetch = vi.fn(async () => limited('600'))
  vi.stubGlobal('fetch', fetch)
  const first = call()
  await vi.advanceTimersByTimeAsync(500)
  expect(await first.promise).toMatchObject({ code: 'provider' })
  const second = call()
  await vi.advanceTimersByTimeAsync(0)
  expect(await second.promise).toMatchObject({ code: 'provider' })
  expect(fetch).toHaveBeenCalledTimes(1)
})
it.each([
  [400, true, false],
  [422, true, false],
  [403, false, false],
  [408, false, true],
  [501, false, true]
])(
  'marks only a per-resource refusal (HTTP %i) as a rejected read',
  async (status, rejected, unavailable) => {
    const fetch = vi.fn(async () => new Response('{}', { status }))
    vi.stubGlobal('fetch', fetch)
    const result = call()
    await vi.runAllTimersAsync()
    const error = await result.promise
    expect(error).toMatchObject({ code: 'provider' })
    expect(error instanceof GmailReadRejected).toBe(rejected)
    expect(error instanceof GmailUnavailable).toBe(unavailable)
    expect(fetch).toHaveBeenCalledTimes(1)
  }
)
it('drains a cancelled delayed token reservation before a subsequent actual start', async () => {
  let release!: (value: string) => void
  const fetch = vi.fn(async () => ok())
  vi.stubGlobal('fetch', fetch)
  const first = call(
    () =>
      new Promise<string>((resolve) => {
        release = resolve
      })
  )
  const second = call()
  await vi.advanceTimersByTimeAsync(500)
  first.controller.abort()
  expect(await first.promise).toMatchObject({ code: 'cancelled' })
  await vi.advanceTimersByTimeAsync(500)
  await second.promise
  release('cancelled-token')
  await vi.advanceTimersByTimeAsync(500)
  expect(fetch).toHaveBeenCalledTimes(1)
})
// Supplemental: answers and uploads that stall or keep moving, which a live connection can't be
// made to do on demand.
const encoder = new TextEncoder()
// An answer whose headers arrive and whose body then stops after its first chunk.
const stalled = () =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"emailAddress":'))
      }
    })
  )
// An answer whose body arrives in `parts` chunks `every` ms apart.
const trickle = (text: string, parts: number, every: number) => {
  const size = Math.ceil(text.length / parts)
  let at = 0
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (at >= text.length) return controller.close()
        await new Promise((resolve) => setTimeout(resolve, every))
        controller.enqueue(encoder.encode(text.slice(at, (at += size))))
      }
    })
  )
}
it('an answer whose body stalls part way is read again, not passed on as a raw error', async () => {
  const fetch = vi.fn(async () => (fetch.mock.calls.length === 1 ? stalled() : ok()))
  vi.stubGlobal('fetch', fetch)
  const result = call()
  await vi.advanceTimersByTimeAsync(19999)
  expect(fetch).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(40000)
  expect(await result.promise).toEqual({ emailAddress: 'boundary@example.invalid', historyId: 'opaque' })
  expect(fetch).toHaveBeenCalledTimes(2)
})
it('a body that keeps breaking off outlasts the retries as GmailUnavailable', async () => {
  const fetch = vi.fn(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new TypeError('terminated'))
          }
        })
      )
  )
  vi.stubGlobal('fetch', fetch)
  const result = call()
  await vi.runAllTimersAsync()
  const error = await result.promise
  expect(error).toBeInstanceOf(GmailUnavailable)
  expect(error).toMatchObject({ code: 'offline' })
  expect(fetch).toHaveBeenCalledTimes(7)
})
it('a slow answer that keeps arriving is not cut off at 20 seconds', async () => {
  const body = JSON.stringify({ emailAddress: 'boundary@example.invalid', historyId: 'opaque' })
  const fetch = vi.fn(async () => trickle(body, 12, 5000))
  vi.stubGlobal('fetch', fetch)
  const result = call()
  await vi.advanceTimersByTimeAsync(70000)
  expect(await result.promise).toMatchObject({ emailAddress: 'boundary@example.invalid' })
  expect(fetch).toHaveBeenCalledOnce()
})
it('a thread whose answer keeps stalling is skipped by sync while its siblings read, and the cursor advances', async () => {
  const { SyncCoordinator } = await import('../src/main/mail/sync')
  vi.stubGlobal('fetch', vi.fn(async () => stalled()))
  const real = new Gmail(async () => 'isolated-boundary', new AbortController().signal, 'sync_boundary', 'sync')
  const thread = (id: string) => ({
    id,
    messages: [
      { id: `${id}_message`, threadId: id, from: '', to: '', subject: '', date: 1, labels: ['INBOX'], text: '', html: '', attachments: [] }
    ]
  })
  const repo = {
    state: () => ({ cursor: 'opaque', pageToken: 'older', windowSize: 20, lastSync: 1 }),
    threadForMessage: () => undefined,
    hasThread: () => false,
    commit: vi.fn(),
    pending: () => [],
    settle: vi.fn(),
    resetBackfill: vi.fn(),
    queueRead: vi.fn()
  }
  const gmail = {
    profile: vi.fn(),
    list: vi.fn(),
    history: vi.fn(async () => ({
      history: [
        {
          messagesAdded: ['stuck', 'good'].map((id) => ({ message: { id: `${id}_message`, threadId: id, labelIds: ['INBOX'] } })),
          messagesDeleted: [],
          labelsAdded: [],
          labelsRemoved: []
        }
      ],
      historyId: 'next'
    })),
    thread: vi.fn(async (id: string, format: 'full' | 'metadata') =>
      id === 'stuck' ? real.thread(id, format) : thread(id)
    )
  }
  const sync = new SyncCoordinator(
    repo as never,
    gmail as never,
    { id: 'sync_boundary', email: 'boundary@example.invalid', name: 'Boundary' },
    new AbortController().signal,
    () => false
  )
  const done = sync.refresh()
  await vi.runAllTimersAsync()
  await done
  const [, threads, , state, , , , skipped, unanswered] = repo.commit.mock.calls[0]!
  expect(threads.map((t: { id: string }) => t.id)).toEqual(['good'])
  expect(state.cursor).toBe('next')
  expect(skipped).toEqual([])
  expect(unanswered).toEqual(['stuck'])
})
// A fetch that takes the request body as the connection would, one chunk every `every` ms,
// stopping after `upto` chunks when given; then answers, or waits to be aborted.
const uploading = (options: { every: number; upto?: number; answer: boolean }) => {
  const seen: { length: string | undefined; body: string }[] = []
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>
    const entry = { length: headers['Content-Length'], body: '' }
    seen.push(entry)
    const aborted = new Promise<never>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
    })
    const reader = (init.body as ReadableStream<Uint8Array>).getReader()
    const decoder = new TextDecoder()
    for (let taken = 0; options.upto === undefined || taken < options.upto; taken++) {
      await Promise.race([new Promise((resolve) => setTimeout(resolve, options.every)), aborted])
      const { done, value } = await reader.read()
      if (done) break
      entry.body += decoder.decode(value, { stream: true })
    }
    if (!options.answer || options.upto !== undefined) await aborted
    return Response.json({ id: 'sent_message', threadId: 'sent_thread' })
  })
  vi.stubGlobal('fetch', fetch)
  return { fetch, seen }
}
const large = 'A'.repeat(1024 * 1024)
const send = () => {
  const started = vi.fn()
  const promise = new Gmail(async () => 'isolated-boundary', new AbortController().signal)
    .sendMessage(large, null, started)
    .catch((error: unknown) => error)
  return { promise, started }
}
it('a large send that keeps uploading is not cut off at 20 seconds, and goes with its length', async () => {
  // 1 MB in 64 KB chunks, two seconds each: about 34 seconds on the wire.
  const { fetch, seen } = uploading({ every: 2000, answer: true })
  const { promise, started } = send()
  await vi.advanceTimersByTimeAsync(60000)
  expect(await promise).toEqual({ id: 'sent_message', threadId: 'sent_thread' })
  expect(started).toHaveBeenCalledOnce()
  expect(fetch).toHaveBeenCalledOnce()
  const expected = JSON.stringify({ raw: large })
  expect(seen[0]!.body).toBe(expected)
  expect(seen[0]!.length).toBe(String(Buffer.byteLength(expected)))
})
it('an upload that stalls before Gmail has it all fails as not sent, not uncertain, and is never retried', async () => {
  const { GmailNotSubmitted } = await import('../src/main/errors')
  uploading({ every: 100, upto: 3, answer: false })
  const { promise } = send()
  await vi.advanceTimersByTimeAsync(25000)
  const error = await promise
  expect(error).toBeInstanceOf(GmailNotSubmitted)
  await vi.advanceTimersByTimeAsync(120000)
  expect(vi.mocked(fetch)).toHaveBeenCalledOnce()
})
it('an upload Gmail took whole but never answered stays uncertain', async () => {
  uploading({ every: 10, answer: false })
  const { promise } = send()
  // Taken whole, Gmail gets 20 seconds, one more for the megabyte and 32 for what the buffers may
  // still hold before it counts as lost.
  await vi.advanceTimersByTimeAsync(1000 + 20000 + 1000 + 31000)
  let settled = false
  void promise.then(() => (settled = true))
  await Promise.resolve()
  expect(settled).toBe(false)
  await vi.advanceTimersByTimeAsync(2000)
  expect(await promise).toMatchObject({ code: 'uncertain' })
})

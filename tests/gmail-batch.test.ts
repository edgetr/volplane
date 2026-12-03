// @vitest-environment node
// Supplemental: a local fake of Gmail's REST and batch endpoints (fetch is routed to it), so the
// adapter's list, metadata and batch reads run against the wire format without a real mailbox.
// Live Gmail verification needs the owner's sign-in.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { GmailDiagnostic } from '../src/main/mail/gmail'

let Gmail: typeof import('../src/main/mail/gmail').Gmail
let batchParts: typeof import('../src/main/mail/gmail').batchParts
let observe: typeof import('../src/main/mail/gmail').observeGmailRequests
let GmailNotFound: typeof import('../src/main/errors').GmailNotFound
beforeEach(async () => {
  vi.resetModules()
  ;({ Gmail, batchParts, observeGmailRequests: observe } = await import('../src/main/mail/gmail'))
  ;({ GmailNotFound } = await import('../src/main/errors'))
})
afterEach(() => vi.unstubAllGlobals())

const header = (name: string, value: string) => ({ name, value })
// A conversation as Gmail's full format gives it.
const full = (id: string, date: number, mime = 'multipart/alternative') => ({
  id,
  historyId: '99',
  messages: [
    {
      id: `${id}-m`,
      threadId: id,
      labelIds: ['INBOX', 'UNREAD'],
      snippet: `Hello &amp; welcome ${id}`,
      internalDate: String(date),
      sizeEstimate: 2048,
      payload: {
        mimeType: mime,
        headers: [
          header('From', 'Ada <ada@example.invalid>'),
          header('To', 'owner@example.invalid'),
          header('Subject', `Subject ${id}`),
          header('Message-ID', `<${id}@example.invalid>`),
          header('Content-Type', `${mime}; boundary=x`),
          header('X-Private', 'not asked for')
        ],
        parts: [{ partId: '0', mimeType: 'text/plain', body: { data: Buffer.from(`Body ${id}`).toString('base64url'), size: 6 } }]
      }
    }
  ]
})
// What format=metadata gives: only the headers asked for, no parts.
const metadata = (value: ReturnType<typeof full>, asked: string[]) => ({
  ...value,
  messages: value.messages.map((m) => ({
    ...m,
    payload: {
      mimeType: m.payload.mimeType,
      headers: m.payload.headers.filter((h) => asked.map((name) => name.toLowerCase()).includes(h.name.toLowerCase()))
    }
  }))
})

// The fake: an Inbox of `count` conversations, newest first, listed in pages; per-call answers
// can be overridden (a rate limit, a refusal, a deleted conversation).
function fakeGmail(count: number) {
  const threads = new Map(Array.from({ length: count }, (_, index) => [`t${index}`, full(`t${index}`, 10000 - index)]))
  const special = new Map<string, () => { status: number; body: string; headers?: Record<string, string> }>()
  const seen: { method: string; url: string; calls?: string[] }[] = []
  const answer = (path: string, query: URLSearchParams) => {
    const route = /^\/gmail\/v1\/users\/me\/threads(?:\/([^/?]+))?$/.exec(path)
    if (!route) return { status: 404, body: '{}' }
    if (route[1]) {
      const id = decodeURIComponent(route[1])
      const override = special.get(id)
      if (override) return override()
      const thread = threads.get(id)
      if (!thread) return { status: 404, body: JSON.stringify({ error: { code: 404 } }) }
      return {
        status: 200,
        body: JSON.stringify(query.get('format') === 'metadata' ? metadata(thread, query.getAll('metadataHeaders')) : thread)
      }
    }
    const ids = [...threads.keys()]
    const size = Number(query.get('maxResults') ?? 100),
      at = Number(query.get('pageToken') ?? 0)
    const next = at + size < ids.length ? String(at + size) : undefined
    return {
      status: 200,
      body: JSON.stringify({
        threads: ids.slice(at, at + size).map((id) => ({ id, historyId: '1' })),
        resultSizeEstimate: ids.length,
        ...(next ? { nextPageToken: next } : {})
      })
    }
  }
  const fetch = vi.fn(async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input))
    if (url.pathname === '/batch/gmail/v1') {
      const type = (init.headers as Record<string, string>)['Content-Type'] ?? ''
      const boundary = /boundary=(.+)$/.exec(type)![1]!
      const parts = String(init.body).split(`--${boundary}`).slice(1, -1)
      const calls: string[] = []
      const out = 'batch_fake_boundary'
      const body =
        parts
          .map((part) => {
            const id = /Content-ID: <([^>]+)>/.exec(part)![1]!
            const request = /\r\n\r\n(GET (\S+))/.exec(part)!
            const inner = new URL(`https://gmail.googleapis.com${request[2]!}`)
            calls.push(request[2]!)
            const response = answer(inner.pathname, inner.searchParams)
            const headers = Object.entries(response.headers ?? {}).map(([name, value]) => `${name}: ${value}\r\n`).join('')
            return `--${out}\r\nContent-Type: application/http\r\nContent-ID: <response-${id}>\r\n\r\nHTTP/1.1 ${response.status} X\r\nContent-Type: application/json; charset=UTF-8\r\n${headers}\r\n${response.body}\r\n`
          })
          .join('') + `--${out}--\r\n`
      seen.push({ method: 'batch', url: url.pathname, calls })
      return new Response(body, { status: 200, headers: { 'Content-Type': `multipart/mixed; boundary=${out}` } })
    }
    seen.push({ method: init.method ?? 'GET', url: `${url.pathname}${url.search}` })
    const response = answer(url.pathname, url.searchParams)
    return new Response(response.body, { status: response.status })
  })
  vi.stubGlobal('fetch', fetch)
  return { threads, special, seen }
}
const adapter = (priority: 'user' | 'backfill' = 'user') =>
  new Gmail(async () => 'isolated-token', new AbortController().signal, `batch-${Math.random()}`, priority)

it('lists the Inbox or a search a page at a time, with Gmail’s estimate', async () => {
  const fake = fakeGmail(7)
  const gmail = adapter()
  const first = await gmail.list(undefined, { maxResults: 5 })
  expect(first.threads.map((t) => t.id)).toEqual(['t0', 't1', 't2', 't3', 't4'])
  expect(first.resultSizeEstimate).toBe(7)
  const second = await gmail.list(first.nextPageToken, { maxResults: 5 })
  expect(second.threads.map((t) => t.id)).toEqual(['t5', 't6'])
  expect(second.nextPageToken).toBeUndefined()
  await gmail.list(undefined, { q: 'after:1700000000', maxResults: 500 })
  expect(fake.seen.map((value) => value.url)).toEqual([
    '/gmail/v1/users/me/threads?labelIds=INBOX&maxResults=5',
    '/gmail/v1/users/me/threads?labelIds=INBOX&maxResults=5&pageToken=5',
    '/gmail/v1/users/me/threads?q=after%3A1700000000&maxResults=500'
  ])
})

it('reads a conversation’s list details: headers asked for, labels and the snippet, no body', async () => {
  fakeGmail(1)
  const thread = await adapter().thread('t0', 'metadata')
  const message = thread.messages[0]!
  expect(message).toMatchObject({
    from: 'Ada <ada@example.invalid>',
    subject: 'Subject t0',
    rfcMessageId: '<t0@example.invalid>',
    labels: ['INBOX', 'UNREAD'],
    preview: 'Hello & welcome t0',
    text: '',
    html: '',
    attachments: [],
    partial: { attachments: false }
  })
  // The whole read still downloads the body.
  expect((await adapter().thread('t0')).messages[0]).toMatchObject({ text: 'Body t0' })
  expect((await adapter().thread('t0')).messages[0]!.partial).toBeUndefined()
})

it('reads list details in batches of 25, each call billed as a metadata read, and decodes each part', async () => {
  const fake = fakeGmail(30)
  fake.threads.set('files', full('files', 1, 'multipart/mixed'))
  const events: GmailDiagnostic[] = []
  observe((event) => events.push(event))
  const ids = [...fake.threads.keys()]
  // In the background the second batch waits for the background bucket: 1,000 units went at once.
  vi.useFakeTimers()
  const pending = adapter('backfill').threadBatch(ids)
  await vi.runAllTimersAsync()
  const results = await pending
  vi.useRealTimers()
  expect(results.map((value) => value.id)).toEqual(ids)
  expect(results.every((value) => 'thread' in value)).toBe(true)
  const batches = fake.seen.filter((value) => value.method === 'batch')
  expect(batches.map((value) => value.calls!.length)).toEqual([25, 6])
  expect(batches[0]!.calls![0]).toMatch(/^\/gmail\/v1\/users\/me\/threads\/t0\?format=metadata&metadataHeaders=From&metadataHeaders=To/)
  const starts = events.filter((event) => event.event === 'start')
  expect(starts.map((event) => event.cost)).toEqual([1000, 240])
  expect(starts.every((event) => event.priority === 'backfill')).toBe(true)
  const files = results.find((value) => value.id === 'files')!
  expect('thread' in files && files.thread.messages[0]!.partial).toEqual({ attachments: true })
})

it('asks again in a later batch for a call Gmail rate-limited, and answers each call on its own', async () => {
  vi.useFakeTimers()
  try {
    const fake = fakeGmail(4)
    let limited = 0
    fake.special.set('t1', () =>
      limited++ === 0
        ? { status: 429, body: JSON.stringify({ error: { errors: [{ reason: 'rateLimitExceeded' }] } }), headers: { 'Retry-After': '2' } }
        : { status: 200, body: JSON.stringify(metadata(full('t1', 5), ['From', 'Subject'])) }
    )
    fake.special.set('t2', () => ({ status: 404, body: '{}' }))
    fake.special.set('t3', () => ({ status: 200, body: '{"id":"t3","messages":[{"id":"x"}]' }))
    const pending = adapter().threadBatch(['t0', 't1', 't2', 't3'])
    await vi.runAllTimersAsync()
    const results = await pending
    const by = Object.fromEntries(results.map((value) => [value.id, value]))
    expect('thread' in by.t0!).toBe(true)
    expect('thread' in by.t1!).toBe(true)
    expect('error' in by.t2! && by.t2.error).toBeInstanceOf(GmailNotFound)
    expect('error' in by.t3!).toBe(true)
    const batches = fake.seen.filter((value) => value.method === 'batch')
    expect(batches.map((value) => value.calls!.length)).toEqual([4, 1])
  } finally {
    vi.useRealTimers()
  }
})

it('fails the whole read when Google says access expired', async () => {
  const fake = fakeGmail(2)
  fake.special.set('t1', () => ({ status: 401, body: '{}' }))
  await expect(adapter().threadBatch(['t0', 't1'])).rejects.toMatchObject({ code: 'expired' })
})

it('reads a batch answer with either line ending, by Content-ID', () => {
  const text = [
    '--b',
    'Content-Type: application/http',
    'Content-ID: <response-1>',
    '',
    'HTTP/1.1 200 OK',
    'Content-Type: application/json',
    '',
    '{"id":"a"}',
    '--b',
    'Content-ID: <response-0>',
    '',
    'HTTP/1.1 404 Not Found',
    '',
    '{}',
    '--b--'
  ]
  for (const ending of ['\r\n', '\n']) {
    const parts = batchParts('multipart/mixed; boundary=b', text.join(ending))
    expect(parts.get('1')).toMatchObject({ status: 200, body: '{"id":"a"}' })
    expect(parts.get('0')?.status).toBe(404)
  }
  expect(() => batchParts('multipart/mixed', '')).toThrow()
})

it('bills every Gmail call as the quota table does, a read by its format (round 1, 3)', async () => {
  // Every endpoint answers with nothing useful: only what each request was billed at its start
  // matters here.
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
  const billed: [string, number][] = []
  observe((event: GmailDiagnostic) => {
    if (event.event === 'start') billed.push([event.method, event.cost ?? 0])
  })
  const gmail = adapter()
  const calls: [() => Promise<unknown>, string, number][] = [
    [() => gmail.getDraft('d1'), 'drafts.get.full', 60],
    [() => gmail.listDrafts(), 'drafts.list', 5],
    [() => gmail.createDraft('cmF3', null), 'drafts.create', 10],
    [() => gmail.updateDraft('d1', 'cmF3', null), 'drafts.update', 15],
    [() => gmail.deleteDraft('d1'), 'drafts.delete', 10],
    [() => gmail.rawMessage('m1'), 'messages.get.full', 60],
    [() => gmail.messageLabels('m1'), 'messages.get', 20],
    [() => gmail.thread('t1'), 'threads.get.full', 120],
    [() => gmail.thread('t1', 'metadata'), 'threads.get', 40],
    [() => gmail.observeThread('t1', 'metadata'), 'threads.get', 40],
    [() => gmail.list(), 'threads.list', 10],
    [() => gmail.search('from:ada'), 'messages.list', 5],
    [() => gmail.history('1'), 'history.list', 2],
    [() => gmail.profile(), 'profile', 1],
    [() => gmail.labels(), 'labels.list', 1],
    [() => gmail.sendAs(), 'settings.sendAs.list', 1],
    [() => gmail.createLabel('Receipts'), 'labels.create', 5],
    [() => gmail.modifyMessage('m1', { add: ['STARRED'], remove: [] }), 'messages.modify', 5],
    [() => gmail.sendMessage('cmF3', null, () => {}), 'messages.send', 100]
  ]
  for (const [call, method, cost] of calls) {
    billed.length = 0
    await call().catch(() => {})
    expect(billed[0], method).toEqual([method, cost])
  }
})

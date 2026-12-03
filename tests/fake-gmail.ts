// Supplemental: a local fake of the Gmail REST API and its batch endpoint, for driving the real
// Gmail adapter (gmail.ts, its quota lane and batch requests) without a network or a real mailbox.
// It answers what Volplane asks: the profile, thread listings (Inbox, a label, `after:`), message
// listings (`in:inbox`, `before:`, `after:` in seconds), a thread as list details or whole, history
// (paged), batch requests of thread reads and `messages.batchModify`. Synthetic mail only.

export type FakeMessage = {
  id: string
  threadId: string
  from: string
  to: string
  subject: string
  date: number
  labels: string[]
  text: string
  // The HTML part; `<p>text</p>` unless given.
  html?: string
  unsubscribe?: string
  files?: boolean
}
type HistoryRecord = {
  id: number
  messagesAdded?: { message: { id: string; threadId: string; labelIds: string[] } }[]
  messagesDeleted?: { message: { id: string; threadId: string } }[]
  labelsAdded?: { message: { id: string; threadId: string; labelIds: string[] }; labelIds: string[] }[]
  labelsRemoved?: { message: { id: string; threadId: string; labelIds: string[] }; labelIds: string[] }[]
}
export type FakeRequest = { method: string; path: string; query: URLSearchParams; parts?: string[] }

const base64url = (text: string) => Buffer.from(text, 'utf8').toString('base64url')
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const HEADERS = (message: FakeMessage) => [
  { name: 'From', value: message.from },
  { name: 'To', value: message.to },
  { name: 'Subject', value: message.subject },
  { name: 'Date', value: new Date(message.date).toUTCString() },
  { name: 'Message-ID', value: `<${message.id}@fake.invalid>` },
  ...(message.unsubscribe
    ? [
        { name: 'List-Unsubscribe', value: message.unsubscribe },
        { name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' }
      ]
    : []),
  { name: 'Content-Type', value: message.files ? 'multipart/mixed; boundary=x' : 'multipart/alternative; boundary=y' }
]

export class FakeGmail {
  messages = new Map<string, FakeMessage>()
  historyId = 5000
  // History older than this has expired (Gmail answers 404).
  oldestHistory = 5000
  records: HistoryRecord[] = []
  requests: FakeRequest[] = []
  // Thread reads in a batch answered with a rate limit once, as Gmail does under load.
  limitOnce = new Set<string>()
  // batchModify faults: `refuse` answers 400 and changes nothing; `lose` changes the labels and
  // the response never arrives; `unavailable` answers 503 and changes nothing; `hold` waits for the
  // promise before answering.
  batchFault: 'refuse' | 'lose' | 'unavailable' | null = null
  hold: Promise<void> | null = null
  // Calls of batchModify, by how many messages each named.
  batchCalls: number[] = []
  // The profile answers 401, as when access expired; `profileHold` waits for the promise first.
  profileExpired = false
  profileHold: Promise<void> | null = null
  constructor(public email: string) {}
  add(message: FakeMessage, record = false) {
    this.messages.set(message.id, message)
    if (record)
      this.records.push({
        id: ++this.historyId,
        messagesAdded: [{ message: { id: message.id, threadId: message.threadId, labelIds: message.labels } }]
      })
  }
  relabel(id: string, add: string[], remove: string[], record = true) {
    const message = this.messages.get(id)!
    message.labels = [...new Set([...message.labels.filter((label) => !remove.includes(label)), ...add])]
    if (!record) return
    const value = { id: message.id, threadId: message.threadId, labelIds: message.labels }
    this.records.push({
      id: ++this.historyId,
      ...(add.length ? { labelsAdded: [{ message: value, labelIds: add }] } : {}),
      ...(remove.length ? { labelsRemoved: [{ message: value, labelIds: remove }] } : {})
    })
  }
  remove(id: string) {
    const message = this.messages.get(id)!
    this.messages.delete(id)
    this.records.push({ id: ++this.historyId, messagesDeleted: [{ message: { id, threadId: message.threadId } }] })
  }
  // Every thread, newest first by its newest message.
  private threads() {
    const threads = new Map<string, FakeMessage[]>()
    for (const message of this.messages.values())
      threads.set(message.threadId, [...(threads.get(message.threadId) ?? []), message])
    return [...threads.entries()]
      .map(([id, messages]) => ({ id, messages: messages.sort((a, b) => a.date - b.date) }))
      .sort((a, b) => b.messages.at(-1)!.date - a.messages.at(-1)!.date || (a.id < b.id ? -1 : 1))
  }
  private thread(id: string, format: string, headers: string[]) {
    const messages = [...this.messages.values()].filter((message) => message.threadId === id).sort((a, b) => a.date - b.date)
    if (!messages.length) return null
    return {
      id,
      historyId: String(this.historyId),
      messages: messages.map((message) => {
        const all = HEADERS(message)
        const common = {
          id: message.id,
          threadId: message.threadId,
          labelIds: message.labels,
          snippet: message.text.slice(0, 100),
          internalDate: String(message.date),
          sizeEstimate: message.text.length + 500
        }
        if (format === 'metadata') {
          const wanted = new Set(headers.map((name) => name.toLowerCase()))
          return {
            ...common,
            payload: {
              mimeType: message.files ? 'multipart/mixed' : 'multipart/alternative',
              headers: all.filter((header) => wanted.has(header.name.toLowerCase()))
            }
          }
        }
        return {
          ...common,
          payload: {
            mimeType: 'multipart/alternative',
            headers: all,
            parts: [
              { partId: '0', mimeType: 'text/plain', headers: [], body: { data: base64url(message.text), size: message.text.length } },
              { partId: '1', mimeType: 'text/html', headers: [], body: { data: base64url(message.html ?? `<p>${message.text}</p>`), size: (message.html ?? `<p>${message.text}</p>`).length } }
            ]
          }
        }
      })
    }
  }
  private get(path: string, query: URLSearchParams): Response {
    if (path === 'profile')
      return this.profileExpired
        ? json({ error: { code: 401 } }, 401)
        : json({ emailAddress: this.email, historyId: String(this.historyId) })
    if (path === 'threads') {
      const label = query.get('labelIds'),
        q = query.get('q') ?? '',
        spamTrash = query.get('includeSpamTrash') === 'true' || label === 'SPAM' || label === 'TRASH'
      const after = /after:(\d+)/.exec(q)
      const matching = this.threads().filter(
        (thread) =>
          (!label || thread.messages.some((message) => message.labels.includes(label))) &&
          (spamTrash || !thread.messages.some((message) => message.labels.some((value) => value === 'SPAM' || value === 'TRASH'))) &&
          (!after || thread.messages.some((message) => message.date >= Number(after[1]) * 1000))
      )
      const at = Number(query.get('pageToken') ?? 0),
        size = Number(query.get('maxResults') ?? 100)
      return json({
        threads: matching.slice(at, at + size).map((thread) => ({ id: thread.id, snippet: '', historyId: String(this.historyId) })),
        resultSizeEstimate: matching.length,
        ...(at + size < matching.length ? { nextPageToken: String(at + size) } : {})
      })
    }
    const thread = /^threads\/([^/]+)$/.exec(path)
    if (thread) {
      const value = this.thread(decodeURIComponent(thread[1]!), query.get('format') ?? 'full', query.getAll('metadataHeaders'))
      return value ? json(value) : json({ error: { code: 404, message: 'Not Found' } }, 404)
    }
    if (path === 'history') {
      const start = Number(query.get('startHistoryId'))
      if (start < this.oldestHistory) return json({ error: { code: 404, message: 'Requested entity was not found.' } }, 404)
      const after = this.records.filter((record) => record.id > start)
      const at = Number(query.get('pageToken') ?? 0),
        size = Number(query.get('maxResults') ?? 100)
      return json({
        history: after.slice(at, at + size).map((record) => ({ ...record, id: String(record.id) })),
        historyId: String(this.historyId),
        ...(at + size < after.length ? { nextPageToken: String(at + size) } : {})
      })
    }
    if (path === 'messages') {
      const q = query.get('q') ?? ''
      const before = /before:(\d+)/.exec(q),
        after = /after:(\d+)/.exec(q)
      const matching = [...this.messages.values()]
        .filter(
          (message) =>
            (!q.includes('in:inbox') || message.labels.includes('INBOX')) &&
            !message.labels.some((label) => label === 'SPAM' || label === 'TRASH') &&
            (!before || message.date < Number(before[1]) * 1000) &&
            (!after || message.date > Number(after[1]) * 1000)
        )
        .sort((a, b) => b.date - a.date || (a.id < b.id ? -1 : 1))
      const at = Number(query.get('pageToken') ?? 0),
        size = Number(query.get('maxResults') ?? 100)
      return json({
        messages: matching.slice(at, at + size).map((message) => ({ id: message.id, threadId: message.threadId })),
        resultSizeEstimate: matching.length,
        ...(at + size < matching.length ? { nextPageToken: String(at + size) } : {})
      })
    }
    return json({ error: { code: 400, message: `Unexpected ${path}` } }, 400)
  }
  private batch(contentType: string, body: string): Response {
    const boundary = /boundary=([^;]+)/.exec(contentType)?.[1]
    if (!boundary) return json({ error: { code: 400 } }, 400)
    const parts = body.split(`--${boundary}`).slice(1).filter((part) => !part.startsWith('--'))
    if (parts.length > 50) return json({ error: { code: 400, message: 'Too many requests in a batch.' } }, 400)
    const answers: string[] = []
    const paths: string[] = []
    for (const part of parts) {
      const id = /Content-ID:\s*<([^>]*)>/i.exec(part)?.[1] ?? ''
      const line = /\r\n\r\n(GET [^\r\n]+)/.exec(part)?.[1] ?? ''
      const url = new URL(line.slice(4, line.lastIndexOf(' ') > 4 ? line.lastIndexOf(' ') : undefined).trim(), 'https://gmail.googleapis.com')
      const path = url.pathname.replace('/gmail/v1/users/me/', '')
      paths.push(path)
      const threadId = decodeURIComponent(path.replace('threads/', ''))
      let status = 200,
        text: string
      if (this.limitOnce.delete(threadId)) {
        status = 429
        text = JSON.stringify({ error: { code: 429, errors: [{ reason: 'rateLimitExceeded' }] } })
      } else {
        const value = this.answer(path, url.searchParams)
        status = value ? 200 : 404
        text = JSON.stringify(value ?? { error: { code: 404, message: 'Not Found' } })
      }
      answers.push(
        `--batch_fake\r\nContent-Type: application/http\r\nContent-ID: <response-${id}>\r\n\r\nHTTP/1.1 ${status} ${status === 200 ? 'OK' : 'Error'}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${text}\r\n`
      )
    }
    this.requests.at(-1)!.parts = paths
    return new Response(`${answers.join('')}--batch_fake--\r\n`, {
      status: 200,
      headers: { 'Content-Type': 'multipart/mixed; boundary=batch_fake' }
    })
  }
  // A read's JSON body, as the plain endpoint gives it.
  private answer(path: string, query: URLSearchParams) {
    const thread = /^threads\/([^/]+)$/.exec(path)
    return thread ? this.thread(decodeURIComponent(thread[1]!), query.get('format') ?? 'full', query.getAll('metadataHeaders')) : null
  }
  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const method = init.method ?? 'GET'
    if ((init.headers as Record<string, string> | undefined)?.Authorization !== 'Bearer token')
      return json({ error: { code: 401 } }, 401)
    if (url.pathname === '/batch/gmail/v1') {
      this.requests.push({ method, path: 'batch', query: url.searchParams })
      return this.batch((init.headers as Record<string, string>)['Content-Type'] ?? '', String(init.body))
    }
    const path = url.pathname.replace('/gmail/v1/users/me/', '')
    this.requests.push({ method, path, query: url.searchParams })
    if (method === 'POST' && path === 'messages/batchModify') return this.batchModify(String(init.body), init.signal ?? undefined)
    if (path === 'profile' && this.profileHold) await this.profileHold
    return this.get(path, url.searchParams)
  }
  // Gmail's batchModify: each message changed is its own history record; one already as asked
  // records nothing.
  private async batchModify(body: string, signal?: AbortSignal): Promise<Response> {
    const { ids, addLabelIds = [], removeLabelIds = [] } = JSON.parse(body) as {
      ids: string[]
      addLabelIds?: string[]
      removeLabelIds?: string[]
    }
    this.batchCalls.push(ids.length)
    if (ids.length > 1000) return json({ error: { code: 400, message: 'Too many ids.' } }, 400)
    // A request cancelled while held never reaches the mailbox.
    if (this.hold)
      await Promise.race([
        this.hold,
        new Promise<never>((_resolve, reject) => {
          const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          if (signal?.aborted) abort()
          signal?.addEventListener('abort', abort, { once: true })
        })
      ])
    if (this.batchFault === 'refuse') return json({ error: { code: 400, message: 'Invalid id value' } }, 400)
    if (this.batchFault === 'unavailable') return json({ error: { code: 503, message: 'Backend Error' } }, 503)
    for (const id of ids) {
      const message = this.messages.get(id)
      if (!message) continue
      const add = addLabelIds.filter((label) => !message.labels.includes(label)),
        remove = removeLabelIds.filter((label) => message.labels.includes(label))
      if (add.length || remove.length) this.relabel(id, add, remove)
    }
    if (this.batchFault === 'lose') throw new TypeError('fetch failed')
    return new Response(null, { status: 204 })
  }
}

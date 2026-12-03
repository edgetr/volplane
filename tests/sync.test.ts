import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { FIRST_READ, HISTORY_READS, HISTORY_WHOLE, RESYNC_READS, SETTLE_CHUNK, SETTLE_LIMIT, SyncCoordinator } from '../src/main/mail/sync'
import { AppError, GmailNotFound, GmailReadRejected, GmailUnavailable } from '../src/main/errors'
import type { MailRepository } from '../src/data/repository'
import type { Gmail } from '../src/main/mail/gmail'
import type { Thread } from '../src/shared/contracts'

const account = { id: 'boundary_account', email: 'boundary@example.invalid', name: 'Boundary' }
function setup() {
  const state = { cursor: '9007199254740993999', pageToken: 'older', windowSize: 20, lastSync: 1 }
  const repo = {
    state: () => state,
    threadForMessage: () => undefined,
    hasThread: vi.fn((_account: string, _id: string) => false),
    commit: vi.fn(),
    pending: vi.fn((_account: string, _limit: number): string[] => []),
    settle: vi.fn(),
    resetBackfill: vi.fn(),
    queueRead: vi.fn()
  } satisfies Pick<
    MailRepository,
    'state' | 'threadForMessage' | 'hasThread' | 'commit' | 'pending' | 'settle' | 'resetBackfill' | 'queueRead'
  >
  const gmail = {
    profile: vi.fn().mockResolvedValue({ emailAddress: account.email, historyId: 'baseline' }),
    list: vi.fn().mockResolvedValue({ threads: [], nextPageToken: undefined }),
    thread: vi.fn(),
    history: vi.fn()
  } satisfies Pick<Gmail, 'profile' | 'list' | 'thread' | 'history'>
  const controller = new AbortController(),
    waiting = vi.fn(() => false)
  return {
    repo,
    gmail,
    controller,
    waiting,
    sync: new SyncCoordinator(repo, gmail, account, controller.signal, waiting)
  }
}
it('processes all history pages before advancing the opaque cursor', async () => {
  const { sync, gmail, repo } = setup()
  gmail.history
    .mockResolvedValueOnce({ history: [], historyId: 'checkpoint1', nextPageToken: 'next' })
    .mockResolvedValueOnce({ history: [], historyId: 'checkpoint2' })
  await sync.refresh()
  expect(gmail.history.mock.calls).toEqual([
    ['9007199254740993999', undefined, 500],
    ['9007199254740993999', 'next', 500]
  ])
  expect(repo.commit).toHaveBeenCalledOnce()
  expect(repo.commit.mock.calls[0]?.[3].cursor).toBe('checkpoint2')
})
it('keeps the cache/checkpoint unchanged when a later history page fails', async () => {
  const { sync, gmail, repo } = setup()
  gmail.history
    .mockResolvedValueOnce({ history: [], historyId: 'checkpoint1', nextPageToken: 'next' })
    .mockRejectedValueOnce(new AppError('offline', 'Unavailable'))
  await expect(sync.refresh()).rejects.toThrow('Unavailable')
  expect(repo.commit).not.toHaveBeenCalled()
})
it('recovers expired history with a bounded snapshot checkpointed before enumeration', async () => {
  const { sync, gmail, repo } = setup()
  gmail.history.mockRejectedValueOnce(new GmailNotFound('history'))
  await sync.refresh()
  expect(gmail.profile).toHaveBeenCalledOnce()
  expect(gmail.list).toHaveBeenCalledOnce()
  expect(gmail.profile.mock.invocationCallOrder[0]! < gmail.list.mock.invocationCallOrder[0]!).toBe(
    true
  )
  expect(repo.commit.mock.calls[0]?.[3].cursor).toBe('baseline')
  expect(repo.commit.mock.calls[0]?.[4]).toBe(true)
})
it('does not checkpoint a full resync after a cancelled listing', async () => {
  const { sync, repo, controller } = setup()
  controller.abort()
  await expect(sync.full()).rejects.toThrow('cancelled')
  expect(repo.commit).not.toHaveBeenCalled()
  expect(repo.resetBackfill).not.toHaveBeenCalled()
})
it('does not interpret malformed history as expiry or malformed threads as deletion', async () => {
  const { sync, gmail, repo } = setup()
  gmail.history.mockRejectedValueOnce(new AppError('invalid', 'Malformed history'))
  await expect(sync.refresh()).rejects.toThrow('Malformed history')
  expect(gmail.profile).not.toHaveBeenCalled()
  expect(repo.commit).not.toHaveBeenCalled()
  gmail.history.mockResolvedValueOnce({
    history: [
      {
        messagesAdded: [{ message: { id: 'message', threadId: 'thread' } }],
        messagesDeleted: [],
        labelsAdded: [],
        labelsRemoved: []
      }
    ],
    historyId: 'next'
  })
  gmail.thread.mockRejectedValueOnce(new AppError('invalid', 'Malformed membership'))
  repo.hasThread.mockReturnValue(true)
  await sync.refresh()
  // Skipped, not removed: the cached copy stays and the thread is read again later.
  expect(repo.commit.mock.calls[0]?.slice(1, 3)).toEqual([[], []])
  expect(repo.commit.mock.calls[0]?.[7]).toEqual(['thread'])
})
it('settles sibling thread reads before reporting a failed chunk', async () => {
  const { sync, gmail, repo } = setup()
  gmail.list.mockResolvedValueOnce({
    threads: [{ id: 'failed' }, { id: 'pending' }],
    nextPageToken: undefined
  })
  let release!: () => void
  gmail.thread.mockImplementation((id) =>
    id === 'failed'
      ? Promise.reject(new AppError('provider', 'Limited'))
      : new Promise((resolve) => {
          release = () => resolve({ id, messages: [] })
        })
  )
  let settled = false
  const result = sync
    .full()
    .catch((e: unknown) => e)
    .finally(() => {
      settled = true
    })
  await vi.waitFor(() => expect(gmail.thread).toHaveBeenCalledTimes(2))
  expect(settled).toBe(false)
  release()
  expect(await result).toMatchObject({ code: 'provider' })
  expect(repo.commit).not.toHaveBeenCalled()
})

const thread = (id: string, labels = ['INBOX']): Thread => ({
  id,
  messages: [
    {
      id: `${id}_message`,
      threadId: id,
      from: '',
      to: '',
      subject: '',
      date: 1,
      labels,
      text: '',
      html: '',
      attachments: []
    }
  ]
})
const touched = (...ids: string[]) => ({
  history: [
    {
      messagesAdded: ids.map((id) => ({
        message: { id: `${id}_message`, threadId: id, labelIds: ['INBOX'] }
      })),
      messagesDeleted: [],
      labelsAdded: [],
      labelsRemoved: []
    }
  ],
  historyId: 'next'
})
it.each([
  ['a parse failure', () => new z.ZodError([])],
  ['ambiguous structure', () => new AppError('invalid', 'Ambiguous attachment identifiers')],
  ['a hydration 404', () => new GmailNotFound('attachment')],
  ['a refused read', () => new GmailReadRejected(400)],
  ['a stack overflow in decoding', () => new RangeError('Maximum call stack size exceeded')]
])('skips one thread on %s and still advances the cursor', async (_name, failure) => {
  const { sync, gmail, repo } = setup()
  gmail.history.mockResolvedValueOnce(touched('bad', 'good'))
  gmail.thread.mockImplementation(async (id) => {
    if (id === 'bad') throw failure()
    return thread(id)
  })
  await sync.refresh()
  expect(repo.commit).toHaveBeenCalledOnce()
  const [, threads, removed, state, replaceInbox, , , skipped] = repo.commit.mock.calls[0]!
  expect(threads.map((t: Thread) => t.id)).toEqual(['good'])
  expect(removed).toEqual([])
  expect(state.cursor).toBe('next')
  expect(replaceInbox).toBe(false)
  expect(skipped).toEqual(['bad'])
})
it.each([
  ['offline', new AppError('offline', 'Cannot reach Gmail.')],
  ['expired access', new AppError('expired', 'Google access expired.')],
  ['account-wide refusal', new AppError('provider', 'Gmail returned HTTP 403.')],
  ['cancellation', new AppError('cancelled', 'Operation cancelled.')]
])('still stops the sync on %s', async (_name, failure) => {
  const { sync, gmail, repo } = setup()
  gmail.history.mockResolvedValueOnce(touched('thread'))
  gmail.thread.mockRejectedValueOnce(failure)
  await expect(sync.refresh()).rejects.toBe(failure)
  expect(repo.commit).not.toHaveBeenCalled()
  expect(repo.settle).not.toHaveBeenCalled()
})
it('keeps a skipped listing thread out of a full resync without dropping it', async () => {
  const { sync, gmail, repo } = setup()
  gmail.list.mockResolvedValueOnce({ threads: [{ id: 'bad' }, { id: 'good' }] })
  gmail.thread.mockImplementation(async (id) => {
    if (id === 'bad') throw new AppError('invalid', 'Inconsistent membership')
    return thread(id)
  })
  await sync.full()
  const [, threads, removed, state, replaceInbox, , , skipped] = repo.commit.mock.calls[0]!
  expect(threads.map((t: Thread) => t.id)).toEqual(['good'])
  expect(removed).toEqual([])
  expect(state.cursor).toBe('baseline')
  expect(replaceInbox).toBe(true)
  expect(skipped).toEqual(['bad'])
})
it('queues the uncached Inbox conversations a full resync listed but did not read', async () => {
  const { sync, gmail, repo } = setup()
  const ids = Array.from({ length: FIRST_READ + RESYNC_READS + 20 }, (_, index) => `listed${index}`)
  gmail.list.mockResolvedValueOnce({ threads: ids.map((id) => ({ id })) })
  gmail.thread.mockImplementation(async (id) => thread(id))
  // One past the newest read is cached already: the resync queues every cached one itself.
  const cached = ids[FIRST_READ + 3]!
  repo.hasThread.mockImplementation((_account, id) => id === cached)
  await sync.full()
  expect(gmail.thread).toHaveBeenCalledTimes(FIRST_READ)
  const expected = ids.slice(FIRST_READ).filter((id) => id !== cached).slice(0, RESYNC_READS)
  expect(repo.queueRead).toHaveBeenCalledWith(account.id, expected, true)
  expect(repo.queueRead.mock.invocationCallOrder[0]! > repo.commit.mock.invocationCallOrder[0]!).toBe(true)
})
it('queues nothing after a first sync, which reads only its newest conversations', async () => {
  const { sync, gmail, repo } = setup()
  Object.assign(repo.state(), { cursor: null })
  gmail.list.mockResolvedValueOnce({ threads: [{ id: 'first' }], nextPageToken: 'more' })
  gmail.thread.mockImplementation(async (id) => thread(id))
  await sync.full()
  expect(repo.queueRead).not.toHaveBeenCalled()
})
it('reads back unlisted cached threads after an expired-history resync', async () => {
  const { sync, gmail, repo } = setup()
  gmail.history.mockRejectedValueOnce(new GmailNotFound('history'))
  gmail.list.mockResolvedValueOnce({ threads: [{ id: 'listed' }] })
  repo.pending.mockReturnValueOnce(['archived', 'deleted', 'broken', 'unrelated'])
  repo.hasThread.mockImplementation((_account, id) => id !== 'unrelated')
  gmail.thread.mockImplementation(async (id) => {
    if (id === 'deleted') throw new GmailNotFound('thread')
    if (id === 'broken') throw new GmailReadRejected(422)
    return thread(id, id === 'listed' ? ['INBOX'] : [])
  })
  await sync.refresh()
  // The checkpoint commit precedes every read-back.
  expect(repo.commit.mock.calls[0]?.[3].cursor).toBe('baseline')
  expect(repo.commit.mock.invocationCallOrder[0]!).toBeLessThan(
    repo.pending.mock.invocationCallOrder[0]!
  )
  expect(repo.pending).toHaveBeenCalledWith(account.id, SETTLE_LIMIT)
  const [, due, threads, removed, skipped] = repo.settle.mock.calls[0]!
  expect(due).toEqual(['archived', 'deleted', 'broken', 'unrelated'])
  // A fresh copy of an uncached non-inbox thread is not stored; its entry still clears.
  expect(threads.map((t: Thread) => t.id)).toEqual(['archived'])
  expect(removed).toEqual(['deleted'])
  expect(skipped).toEqual(['broken'])
})
it('leaves pending read-backs queued when cancelled mid-pass', async () => {
  const { sync, gmail, repo, controller } = setup()
  gmail.history.mockResolvedValueOnce({ history: [], historyId: 'next' })
  repo.pending.mockReturnValueOnce(['stale'])
  gmail.thread.mockImplementation(async (id) => {
    controller.abort()
    return thread(id)
  })
  await sync.refresh()
  expect(repo.commit).toHaveBeenCalledOnce()
  expect(repo.settle).not.toHaveBeenCalled()
})
const serverError = () =>
  new GmailUnavailable('provider', 'Gmail is temporarily limiting requests (HTTP 503).')
const noResponse = () =>
  new GmailUnavailable('offline', 'Cannot reach Gmail. Check your internet connection.')
it.each([
  ['a persistent server error', serverError],
  ['a read that keeps timing out', noResponse]
])(
  'requeues a queued thread on %s without failing the poll or its chunk-mates',
  async (_name, failure) => {
    const { sync, gmail, repo } = setup()
    gmail.history.mockResolvedValueOnce({ history: [], historyId: 'next' })
    repo.pending.mockReturnValueOnce(['stuck', 'a', 'b', 'c', 'd', 'e'])
    repo.hasThread.mockReturnValue(true)
    gmail.thread.mockImplementation(async (id) => {
      if (id === 'stuck') throw failure()
      return thread(id)
    })
    await sync.refresh()
    // Its siblings answered, so the failure is the thread's own: no profile probe needed.
    expect(gmail.profile).not.toHaveBeenCalled()
    const [first, second] = repo.settle.mock.calls
    expect(first?.[1]).toEqual(['stuck', 'a', 'b', 'c'])
    expect(first?.[2].map((t: Thread) => t.id)).toEqual(['a', 'b', 'c'])
    // Unanswered, not unreadable: the repository decides whether it backs off yet.
    expect(first?.[4]).toEqual([])
    expect(first?.[5]).toEqual(['stuck'])
    expect(second?.[1]).toEqual(['d', 'e'])
  }
)
it('asks Gmail for the profile when a lone queued read keeps failing', async () => {
  const { sync, gmail, repo, controller } = setup()
  gmail.history.mockResolvedValue({ history: [], historyId: 'next' })
  repo.pending.mockReturnValue(['stuck'])
  repo.hasThread.mockReturnValue(true)
  gmail.thread.mockRejectedValue(serverError())
  // Gmail answers the profile: the thread is the problem and is requeued.
  await sync.refresh()
  expect(gmail.profile).toHaveBeenCalledOnce()
  expect(repo.settle.mock.calls[0]?.slice(1)).toEqual([['stuck'], [], [], [], ['stuck']])
  // Next poll, Gmail does not answer: an outage, so the entry stays queued untouched and the
  // poll reports it.
  repo.settle.mockClear()
  const outage = noResponse()
  gmail.profile.mockRejectedValueOnce(outage)
  await expect(new SyncCoordinator(repo, gmail, account, controller.signal).refresh()).rejects.toBe(
    outage
  )
  expect(gmail.profile).toHaveBeenCalledTimes(2)
  expect(repo.settle).not.toHaveBeenCalled()
})
it('fails the poll when no read in a read-back group gets an answer', async () => {
  const { sync, gmail, repo } = setup()
  gmail.history.mockResolvedValueOnce({ history: [], historyId: 'next' })
  repo.pending.mockReturnValueOnce(['a', 'b', 'c', 'd', 'e'])
  gmail.thread.mockRejectedValue(noResponse())
  const outage = noResponse()
  gmail.profile.mockRejectedValueOnce(outage)
  await expect(sync.refresh()).rejects.toBe(outage)
  expect(gmail.thread).toHaveBeenCalledTimes(SETTLE_CHUNK)
  // History sync committed its checkpoint before the read-back pass met the outage.
  expect(repo.commit).toHaveBeenCalledOnce()
  expect(repo.settle).not.toHaveBeenCalled()
})
it('commits read-backs that answered before an account-wide failure ends the pass', async () => {
  const { sync, gmail, repo } = setup()
  gmail.history.mockResolvedValueOnce({ history: [], historyId: 'next' })
  repo.pending.mockReturnValueOnce(['a', 'limited', 'b', 'c', 'later'])
  repo.hasThread.mockReturnValue(true)
  const limited = new AppError('provider', 'Gmail is temporarily limiting requests.')
  gmail.thread.mockImplementation(async (id) => {
    if (id === 'limited') throw limited
    return thread(id)
  })
  await expect(sync.refresh()).rejects.toBe(limited)
  expect(repo.settle).toHaveBeenCalledOnce()
  // The rate-limited entry is not passed as read, so it stays queued without backoff.
  const [, due, threads, , skipped] = repo.settle.mock.calls[0]!
  expect(due).toEqual(['a', 'b', 'c'])
  expect(threads.map((t: Thread) => t.id)).toEqual(['a', 'b', 'c'])
  expect(skipped).toEqual([])
  expect(gmail.thread).not.toHaveBeenCalledWith('later')
})
it('skips a changed thread that keeps failing while its siblings read', async () => {
  const { sync, gmail, repo } = setup()
  gmail.history.mockResolvedValueOnce(touched('stuck', 'good'))
  gmail.thread.mockImplementation(async (id) => {
    if (id === 'stuck') throw serverError()
    return thread(id)
  })
  await sync.refresh()
  expect(gmail.profile).not.toHaveBeenCalled()
  const [, threads, , state, , , , skipped, unanswered] = repo.commit.mock.calls[0]!
  expect(threads.map((t: Thread) => t.id)).toEqual(['good'])
  expect(state.cursor).toBe('next')
  expect(skipped).toEqual([])
  expect(unanswered).toEqual(['stuck'])
})
it('leaves threads that went unanswered in history sync for the next poll', async () => {
  const { sync, gmail, repo } = setup()
  // One read answered, then the connection dropped while the others retried.
  gmail.history.mockResolvedValueOnce(touched('good', 'late', 'later'))
  repo.hasThread.mockReturnValue(true)
  gmail.thread.mockImplementation(async (id) => {
    if (id === 'good') return thread(id)
    throw noResponse()
  })
  // The repository has just queued them as due; this pass reads only the older backlog.
  repo.pending.mockReturnValueOnce(['late', 'backlog', 'later'])
  await sync.refresh()
  expect(repo.commit.mock.calls[0]?.slice(7)).toEqual([[], ['late', 'later']])
  expect(repo.pending).toHaveBeenCalledWith(account.id, SETTLE_LIMIT + 2)
  expect(gmail.thread.mock.calls.map(([id]) => id)).toEqual(['good', 'late', 'later', 'backlog'])
  expect(repo.settle.mock.calls[0]?.[1]).toEqual(['backlog'])
})
it('still aborts the sync when no read in a group gets an answer', async () => {
  const { sync, gmail, repo } = setup()
  gmail.history.mockResolvedValueOnce(touched('a', 'b'))
  gmail.thread.mockRejectedValue(noResponse())
  const outage = noResponse()
  gmail.profile.mockRejectedValueOnce(outage)
  await expect(sync.refresh()).rejects.toBe(outage)
  expect(repo.commit).not.toHaveBeenCalled()
  expect(repo.settle).not.toHaveBeenCalled()
})
it('treats a second group with no answers in one pass as an outage', async () => {
  const { sync, gmail, repo } = setup()
  const ids = Array.from({ length: 8 }, (_, i) => `thread_${i}`)
  gmail.history.mockResolvedValueOnce(touched(...ids))
  const failure = serverError()
  gmail.thread.mockRejectedValue(failure)
  await expect(sync.refresh()).rejects.toBe(failure)
  expect(gmail.profile).toHaveBeenCalledOnce()
  expect(repo.commit).not.toHaveBeenCalled()
})
it('queues an unreadable thread only when it is cached or history shows it in the inbox', async () => {
  const { sync, gmail, repo } = setup()
  const message = (id: string, labelIds?: string[]) => ({
    message: { id: `${id}_message`, threadId: id, ...(labelIds ? { labelIds } : {}) }
  })
  gmail.history.mockResolvedValueOnce({
    history: [
      {
        messagesAdded: [message('sent', ['SENT']), message('chat'), message('arrival', ['INBOX'])],
        messagesDeleted: [],
        labelsAdded: [{ ...message('unarchived'), labelIds: ['INBOX'] }, message('cached')],
        labelsRemoved: [{ ...message('archived', ['STARRED']), labelIds: ['INBOX'] }]
      }
    ],
    historyId: 'next'
  })
  repo.hasThread.mockImplementation((_account, id) => id === 'cached')
  gmail.thread.mockRejectedValue(new z.ZodError([]))
  await sync.refresh()
  const [, threads, removed, state, , , , skipped] = repo.commit.mock.calls[0]!
  expect(threads).toEqual([])
  expect(removed).toEqual([])
  expect(state.cursor).toBe('next')
  // A Sent-only, legacy chat or archived thread refresh would never cache is dropped, not retried.
  expect([...skipped].sort()).toEqual(['arrival', 'cached', 'unarchived'])
})
it('reads back a chunk at a time and yields to a waiting mailbox action', async () => {
  const { sync, gmail, repo, waiting } = setup()
  const due = Array.from({ length: 10 }, (_, i) => `stale_${i}`)
  gmail.history.mockResolvedValue({ history: [], historyId: 'next' })
  repo.pending.mockReturnValue(due)
  gmail.thread.mockImplementation(async (id) => thread(id))
  await sync.refresh()
  expect(repo.settle.mock.calls.map((call) => call[1])).toEqual([
    due.slice(0, SETTLE_CHUNK),
    due.slice(SETTLE_CHUNK, 2 * SETTLE_CHUNK),
    due.slice(2 * SETTLE_CHUNK)
  ])
  repo.settle.mockClear()
  gmail.thread.mockClear()
  // An action arrives while the first chunk is read: the pass commits it and stops.
  gmail.thread.mockImplementation(async (id) => {
    waiting.mockReturnValue(true)
    return thread(id)
  })
  await sync.refresh()
  expect(gmail.thread).toHaveBeenCalledTimes(SETTLE_CHUNK)
  expect(repo.settle).toHaveBeenCalledOnce()
  expect(repo.settle.mock.calls[0]?.[1]).toEqual(due.slice(0, SETTLE_CHUNK))
  // Already waiting: no read-back at all this pass; the queue stays for the next poll.
  repo.settle.mockClear()
  gmail.thread.mockClear()
  await sync.refresh()
  expect(gmail.thread).not.toHaveBeenCalled()
  expect(repo.settle).not.toHaveBeenCalled()
})

it('reads new mail whole and label changes as list details, keeping recent mail outside the Inbox', async () => {
  const { sync, gmail, repo } = setup()
  const now = Date.now()
  gmail.history.mockResolvedValueOnce({
    history: [
      {
        messagesAdded: [
          { message: { id: 'arrival_message', threadId: 'arrival', labelIds: ['INBOX', 'UNREAD'] } },
          { message: { id: 'sent_message', threadId: 'sent', labelIds: ['SENT'] } }
        ],
        messagesDeleted: [],
        labelsAdded: [{ message: { id: 'read_message', threadId: 'read' }, labelIds: ['STARRED'] }],
        labelsRemoved: [{ message: { id: 'old_message', threadId: 'old' }, labelIds: ['UNREAD'] }]
      }
    ],
    historyId: 'next'
  })
  const formats: [string, string | undefined][] = []
  gmail.thread.mockImplementation(async (id: string, format?: string) => {
    formats.push([id, format])
    const value = thread(id, id === 'arrival' ? ['INBOX', 'UNREAD'] : id === 'sent' ? ['SENT'] : [])
    // The archived conversation is years old; the sent one is today's.
    return { ...value, messages: value.messages.map((m) => ({ ...m, date: id === 'old' ? 1 : now })) }
  })
  await sync.refresh()
  expect(Object.fromEntries(formats)).toEqual({ arrival: 'full', sent: 'full', read: 'metadata', old: 'metadata' })
  const [, threads] = repo.commit.mock.calls[0]!
  // Today's sent mail is kept (the background download covers the last 12 months); an old
  // archived conversation nothing cached is not.
  expect(threads.map((t: Thread) => t.id).sort()).toEqual(['arrival', 'read', 'sent'])
})
it('a first sync reads the newest Inbox page; a resync lists every Inbox page and decides the projection', async () => {
  const first = setup()
  first.repo.state = () => ({ cursor: null as unknown as string, pageToken: null as unknown as string, windowSize: 20, lastSync: 0 })
  first.gmail.list.mockResolvedValueOnce({ threads: [{ id: 'a' }, { id: 'b' }], nextPageToken: 'more' })
  first.gmail.thread.mockImplementation(async (id: string) => thread(id))
  await first.sync.full()
  expect(first.gmail.list).toHaveBeenCalledOnce()
  expect(first.gmail.list.mock.calls[0]).toEqual([undefined, { maxResults: 25 }])
  expect(first.gmail.thread.mock.calls.map((call) => call[1])).toEqual(['metadata', 'metadata'])
  expect(first.repo.commit.mock.calls[0]?.[9]).toEqual({ listed: [] })
  expect(first.repo.resetBackfill).toHaveBeenCalledOnce()

  const later = setup()
  later.gmail.list
    .mockResolvedValueOnce({ threads: [{ id: 'a' }, { id: 'gone' }], nextPageToken: 'page2' })
    .mockResolvedValueOnce({ threads: [{ id: 'c' }] })
  later.gmail.thread.mockImplementation(async (id: string) => {
    if (id === 'gone') throw new GmailNotFound('thread')
    return thread(id)
  })
  await later.sync.full()
  expect(later.gmail.list.mock.calls).toEqual([
    [undefined, { maxResults: 500 }],
    ['page2', { maxResults: 500 }]
  ])
  const call = later.repo.commit.mock.calls[0]!
  expect(call[3].cursor).toBe('baseline')
  expect(call[4]).toBe(true)
  // Every listed conversation but the one Gmail just deleted stays in the Inbox.
  expect(call[9]).toEqual({ listed: ['a', 'c'] })
  expect(later.repo.resetBackfill).toHaveBeenCalledOnce()
})
it('reads at most a pass’s worth of a long history, new mail first, and queues the rest for the read-back', async () => {
  const { sync, gmail, repo } = setup()
  // 80 conversations with new mail in the Inbox, then 20 label changes: 15 on cached
  // conversations and five on old ones nothing cached.
  const arrivals = Array.from({ length: 80 }, (_, index) => `new${index}`)
  const cached = new Set(Array.from({ length: 15 }, (_, index) => `cached${index}`))
  const old = Array.from({ length: 5 }, (_, index) => `old${index}`)
  repo.hasThread.mockImplementation((_account, id) => cached.has(id))
  gmail.history.mockResolvedValueOnce({
    history: [
      {
        messagesAdded: arrivals.map((id) => ({ message: { id: `${id}_m`, threadId: id, labelIds: ['INBOX', 'UNREAD'] } })),
        messagesDeleted: [],
        labelsAdded: [...cached, ...old].map((id) => ({ message: { id: `${id}_m`, threadId: id }, labelIds: ['STARRED'] })),
        labelsRemoved: []
      }
    ],
    historyId: 'next'
  })
  const formats = new Map<string, string | undefined>()
  gmail.thread.mockImplementation(async (id: string, format?: string) => {
    formats.set(id, format)
    return thread(id)
  })
  await sync.refresh()
  // Sixty read now: the newest arrivals, the newest ten of them whole.
  expect(formats.size).toBe(HISTORY_READS)
  expect([...formats.keys()].sort()).toEqual(arrivals.slice(20).sort())
  expect([...formats.values()].filter((format) => format === 'full')).toHaveLength(HISTORY_WHOLE)
  expect(formats.get('new79')).toBe('full')
  expect(formats.get('new20')).toBe('metadata')
  // The other twenty arrivals wait in the read-back as Inbox evidence, the cached conversations
  // as label changes; old conversations elsewhere are not queued.
  const queued = repo.queueRead.mock.calls.map(([, ids, inbox]) => [[...ids].sort(), inbox])
  expect(queued).toEqual([
    [arrivals.slice(0, 20).sort(), true],
    [[...cached].sort(), false]
  ])
  // Queued before the cursor moved past them.
  expect(repo.queueRead.mock.invocationCallOrder[0]!).toBeLessThan(repo.commit.mock.invocationCallOrder[0]!)
  expect(repo.commit.mock.calls[0]?.[3].cursor).toBe('next')
})

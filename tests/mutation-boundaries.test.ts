// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { Gmail } from '../src/main/mail/gmail'
import { MailOperations } from '../src/main/mail/operations'
import type { MailRepository } from '../src/data/repository'
import type { MailOperation } from '../src/shared/contracts'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
type Item = MailOperation['items'][number]
// A journaled operation on one thread; every item starts queued unless `item` says otherwise.
function journal(
  id: string,
  messageIds: string[],
  item: Partial<Item> = {},
  extra: Partial<MailOperation> = {}
): MailOperation {
  return {
    id,
    accountId: 'account',
    action: 'star',
    labelId: null,
    createdAt: Date.now(),
    state: 'queued',
    inboxThreadIds: ['thread'],
    undoneBy: null,
    undoOf: null,
    items: messageIds.map((messageId) => ({
      threadId: 'thread',
      messageId,
      before: [],
      delta: { add: ['STARRED'], remove: [] },
      state: 'queued',
      confirmedHistory: null,
      error: null,
      undoable: false,
      ...item
    })),
    ...extra
  }
}
const queuedCancellationFixture = () =>
  journal(
    'cancel_boundary',
    ['first', 'second'],
    { before: ['INBOX'], delta: { add: [], remove: ['INBOX'] } },
    { action: 'archive' }
  )
it('durably cancels a frozen unsubmitted intent without provider calls or resumable items', async () => {
  let persisted = queuedCancellationFixture()
  const before = structuredClone(persisted)
  const repo = {
    operation: () => structuredClone(persisted),
    saveOperation: (value: MailOperation) => {
      persisted = structuredClone(value)
    }
  } as unknown as MailRepository
  const provider = {
    thread: vi.fn(),
    messageLabels: vi.fn(),
    profile: vi.fn(),
    modifyMessage: vi.fn()
  }
  const owner = new MailOperations(repo, provider as unknown as Gmail, 'account')
  expect(owner.cancel(before.id)).toMatchObject({ state: 'cancelled' })
  expect(persisted.items.map((item) => ({ ...item, state: 'queued' }))).toEqual(before.items)
  expect(persisted.items.every((item) => item.state === 'cancelled')).toBe(true)
  expect(owner.cancel(before.id)).toEqual(persisted)
  expect(() => owner.assertActive(before.id)).toThrow('cancelled')
  await expect(owner.execute(before.id)).rejects.toThrow('already submitted')
  await expect(owner.retry(before.id)).rejects.toThrow('cancelled')
  await expect(owner.undo(before.id)).rejects.toThrow('cancelled')
  expect(await owner.reconcile(before.id)).toEqual(persisted)
  for (const method of Object.values(provider)) expect(method).not.toHaveBeenCalled()
})
it('a failed cancellation save retains the original queued caller and durable intent', () => {
  const persisted = queuedCancellationFixture(),
    before = structuredClone(persisted)
  const repo = {
    operation: () => persisted,
    saveOperation: () => {
      throw new Error('disk full')
    }
  } as unknown as MailRepository
  const owner = new MailOperations(repo, {} as Gmail, 'account')
  expect(() => owner.cancel(persisted.id)).toThrow('disk full')
  expect(persisted).toEqual(before)
})
it.each([
  'submitting',
  'uncertain',
  'failed',
  'preflight',
  'receipt',
  'checkpoint',
  'undo',
  'compensation'
])('does not describe entered or partial work as cancelled: %s', (boundary) => {
  const persisted = queuedCancellationFixture()
  if (['submitting', 'uncertain', 'failed'].includes(boundary))
    persisted.items[1]!.state = boundary as (typeof persisted.items)[1]['state']
  if (boundary === 'preflight') persisted.items[1]!.preflightHistory = 'opaque'
  if (boundary === 'receipt') persisted.items[1]!.confirmedResponse = true
  if (boundary === 'checkpoint') persisted.items[1]!.confirmedHistory = 'opaque'
  if (boundary === 'undo') persisted.undoneBy = 'compensation'
  if (boundary === 'compensation') persisted.undoOf = 'original'
  const saveOperation = vi.fn()
  const owner = new MailOperations(
    { operation: () => persisted, saveOperation } as unknown as MailRepository,
    {} as Gmail,
    'account'
  )
  expect(() => owner.cancel(persisted.id)).toThrow()
  expect(saveOperation).not.toHaveBeenCalled()
})
it('reconciles a real-shaped created label without type against its canonical provider list', async () => {
  vi.useFakeTimers()
  const fetch = vi.fn(async (_url: string, init?: RequestInit) =>
    Response.json(
      init?.method === 'POST'
        ? { id: 'Label_created', name: 'Controlled label' }
        : { labels: [{ id: 'Label_created', name: 'Controlled label', type: 'user' }] }
    )
  )
  vi.stubGlobal('fetch', fetch)
  const result = new Gmail(
    async () => 'isolated',
    new AbortController().signal,
    'label_create_shape'
  )
    .createLabel('Controlled label')
    .catch((error) => error)
  await vi.advanceTimersByTimeAsync(1500)
  expect(await result).toEqual({ id: 'Label_created', name: 'Controlled label', type: 'user' })
  expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
})
it.each(['missing', 'different_id', 'different_name', 'read_failure'])(
  'known label creation retains honest recovery without another POST: %s',
  async (fault) => {
    vi.useFakeTimers()
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST')
        return Response.json({
          id: 'created',
          name: fault === 'different_name' ? 'Other' : 'Controlled label'
        })
      if (fault === 'read_failure') return new Response('', { status: 400 })
      return Response.json({
        labels:
          fault === 'missing' ? [] : [{ id: 'different', name: 'Controlled label', type: 'user' }]
      })
    })
    vi.stubGlobal('fetch', fetch)
    const result = new Gmail(
      async () => 'isolated',
      new AbortController().signal,
      'label_fault_' + fault
    )
      .createLabel('Controlled label')
      .catch((error) => error)
    await vi.advanceTimersByTimeAsync(2000)
    expect(await result).toMatchObject({ code: 'provider' })
    expect((await result).message.toLowerCase()).toContain('created')
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  }
)

it('a real-shaped modify success without historyId remains confirmed and resolves only explicit unambiguous history', async () => {
  vi.useFakeTimers()
  const operation = journal('missing_checkpoint', ['first', 'second'])
  let saved = structuredClone(operation)
  const labels = new Map<string, string[]>([
    ['first', []],
    ['second', []]
  ])
  let posts = 0
  const repo = {
    operation: () => structuredClone(saved),
    saveOperation: (value: MailOperation) => {
      saved = structuredClone(value)
    },
    cacheAction: (_account: string, _threads: unknown, _inbox: unknown, value?: MailOperation) => {
      if (value) saved = structuredClone(value)
    }
  } as unknown as MailRepository
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname
      const id = path.includes('first') ? 'first' : 'second'
      if (init?.method === 'POST') {
        expect(saved.items.find((item) => item.messageId === id)?.preflightHistory).toBe(
          'fresh_mailbox'
        )
        posts++
        labels.set(id, ['STARRED'])
        return Response.json({ id, threadId: 'thread', labelIds: ['STARRED'] })
      }
      if (path.endsWith('/history')) {
        expect(saved.items.find((item) => item.messageId === id)?.state).not.toBe('uncertain')
        return Response.json({
          historyId: 'mailbox_after_unrelated',
          history: [...labels]
            .filter(([, value]) => value.length)
            .map(([messageId]) => ({
              id: 'change_' + messageId,
              labelsAdded: [
                { message: { id: messageId, threadId: 'thread' }, labelIds: ['STARRED'] }
              ]
            }))
        })
      }
      if (path.endsWith('/profile'))
        return Response.json({ emailAddress: 'owned@example.com', historyId: 'fresh_mailbox' })
      if (path.includes('/threads/'))
        return Response.json({
          id: 'thread',
          messages: [...labels].map(([messageId, labelIds]) => ({
            id: messageId,
            threadId: 'thread',
            labelIds,
            internalDate: '1',
            payload: { mimeType: 'text/plain', body: { data: '' } }
          }))
        })
      return Response.json({
        id,
        threadId: 'thread',
        labelIds: labels.get(id),
        historyId: 'before_' + id
      })
    })
  )
  const owner = new MailOperations(
    repo,
    new Gmail(async () => 'isolated', new AbortController().signal, 'missing_checkpoint'),
    'account'
  )
  const resultPromise = owner.execute(operation.id)
  await vi.advanceTimersByTimeAsync(10000)
  const result = await resultPromise
  expect(posts).toBe(2)
  expect(result.items.map((item) => [item.state, item.confirmedHistory, item.undoable])).toEqual([
    ['reconciled', 'change_first', true],
    ['reconciled', 'change_second', true]
  ])
})
it('missing modify labels cannot confirm a remove-only mutation', async () => {
  vi.useFakeTimers()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ id: 'message', threadId: 'thread' }))
  )
  const result = new Gmail(
    async () => 'isolated',
    new AbortController().signal,
    'missing_modify_labels'
  )
    .modifyMessage('message', { add: [], remove: ['INBOX'] })
    .catch((error) => error)
  await vi.advanceTimersByTimeAsync(500)
  expect(await result).toBeInstanceOf(Error)
})
it('multi-bit checkpoint scans later pages and rejects interference before the last expected transition', async () => {
  vi.useFakeTimers()
  let page = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json(
        ++page === 1
          ? {
              historyId: 'later',
              nextPageToken: 'remaining',
              history: [
                {
                  id: 'first_event',
                  labelsAdded: [{ message: { id: 'message' }, labelIds: ['destination'] }]
                }
              ]
            }
          : {
              historyId: 'later',
              history: [
                {
                  id: 'interference',
                  labelsRemoved: [{ message: { id: 'message' }, labelIds: ['destination'] }]
                },
                {
                  id: 'last_event',
                  labelsRemoved: [{ message: { id: 'message' }, labelIds: ['INBOX'] }]
                }
              ]
            }
      )
    )
  )
  const result = new Gmail(
    async () => 'isolated',
    new AbortController().signal,
    'multibit_checkpoint'
  )
    .mutationCheckpoint('message', 'before', { add: ['destination'], remove: ['INBOX'] })
    .catch((error) => error)
  await vi.advanceTimersByTimeAsync(2000)
  expect(await result).toMatchObject({ code: 'busy' })
  expect(page).toBe(2)
})
it('a bounded checkpoint scan never accepts a first-page match with unread remaining history', async () => {
  vi.useFakeTimers()
  let calls = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        historyId: 'later',
        nextPageToken: String(++calls),
        history:
          calls === 1
            ? [
                {
                  id: 'event',
                  labelsAdded: [{ message: { id: 'message' }, labelIds: ['STARRED'] }]
                }
              ]
            : []
      })
    )
  )
  const result = new Gmail(
    async () => 'isolated',
    new AbortController().signal,
    'bounded_checkpoint'
  )
    .mutationCheckpoint('message', 'before', { add: ['STARRED'], remove: [] })
    .catch((error) => error)
  await vi.advanceTimersByTimeAsync(15000)
  expect(await result).toMatchObject({ code: 'busy' })
  expect(calls).toBe(20)
})
it.each(['aba', 'missing_labels', 'missing_event_id'])(
  'missing-response checkpoint refuses %s history instead of using a later mailbox cursor',
  async (fault) => {
    vi.useFakeTimers()
    let page = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        page++
        const event = {
          id: fault === 'missing_event_id' ? undefined : 'own_event',
          labelsAdded: [
            {
              message: { id: 'message' },
              labelIds: fault === 'missing_labels' ? undefined : ['STARRED']
            }
          ]
        }
        return Response.json(
          page === 1
            ? {
                historyId: 'later_mailbox',
                history: [event],
                ...(fault === 'aba' ? { nextPageToken: 'second_page' } : {})
              }
            : {
                historyId: 'later_mailbox',
                history: [
                  {
                    id: 'later_event',
                    labelsRemoved: [{ message: { id: 'message' }, labelIds: ['STARRED'] }]
                  }
                ]
              }
        )
      })
    )
    const gmail = new Gmail(
      async () => 'isolated',
      new AbortController().signal,
      'checkpoint_' + fault
    )
    const result = gmail
      .mutationCheckpoint('message', 'before', { add: ['STARRED'], remove: [] })
      .catch((error) => error)
    await vi.advanceTimersByTimeAsync(2000)
    expect(await result).toMatchObject({ code: fault === 'aba' ? 'busy' : 'invalid' })
  }
)
it('never automatically retries an ambiguous POST', async () => {
  vi.useFakeTimers()
  const fetch = vi.fn(async () => {
    throw new TypeError('isolated lost response')
  })
  vi.stubGlobal('fetch', fetch)
  const gmail = new Gmail(async () => 'isolated', new AbortController().signal, 'mutation_fault')
  const result = gmail
    .modifyMessage('message', { add: ['STARRED'], remove: [] })
    .catch((error) => error)
  await vi.advanceTimersByTimeAsync(500)
  expect(await result).toMatchObject({ code: 'uncertain' })
  await vi.advanceTimersByTimeAsync(120000)
  expect(fetch).toHaveBeenCalledTimes(1)
})
it('after-start cancellation remains uncertain in the durable journal and is reconciled without resubmission', async () => {
  const data = new Map<string, MailOperation>()
  const operation = journal(
    'operation',
    ['message'],
    { before: ['INBOX'], delta: { add: [], remove: ['INBOX'] }, state: 'submitting' },
    { action: 'archive', state: 'submitting' }
  )
  data.set(operation.id, operation)
  const repo = {
    operations: () => structuredClone([...data.values()]),
    unresolvedOperations: () => [],
    operation: (_account: string, id: string) => structuredClone(data.get(id)),
    saveOperation: (value: MailOperation) => data.set(value.id, structuredClone(value)),
    cacheAction: vi.fn()
  } as unknown as MailRepository
  const gmail = {
    thread: vi.fn(async () => ({ id: 'thread', messages: [{ id: 'message', labels: [] }] })),
    modifyMessage: vi.fn()
  } as unknown as Gmail
  const owner = new MailOperations(repo, gmail, 'account')
  expect(owner.list()[0]?.items[0]?.state).toBe('submitting')
  operation.items[0]!.state = 'uncertain'
  operation.state = 'uncertain'
  data.set(operation.id, operation)
  const result = await owner.reconcile('operation')
  expect(result.items[0]?.state).toBe('reconciled')
  expect(result.items[0]?.undoable).toBe(false)
  expect(gmail.modifyMessage).not.toHaveBeenCalled()
})
it('incomplete history label events refuse safe undo rather than assuming no conflict', async () => {
  vi.useFakeTimers()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        historyId: 'new',
        history: [
          { id: 'event', labelsAdded: [{ message: { id: 'message', threadId: 'thread' } }] }
        ]
      })
    )
  )
  const gmail = new Gmail(
    async () => 'isolated',
    new AbortController().signal,
    'history_incomplete'
  )
  const result = gmail.touchedLabels('message', 'opaque').catch((error) => error)
  await vi.advanceTimersByTimeAsync(500)
  expect(await result).toMatchObject({ code: 'invalid' })
})
it('a journal list cannot relabel a live delayed submission as restart recovery', async () => {
  const data = new Map<string, MailOperation>()
  const operation = journal('live_operation', ['message'])
  data.set(operation.id, operation)
  const saveOperation = vi.fn((value: MailOperation) => data.set(value.id, structuredClone(value)))
  const repo = {
    operations: () => structuredClone([...data.values()]),
    unresolvedOperations: () => [],
    operation: (_account: string, id: string) => structuredClone(data.get(id)),
    saveOperation,
    cacheAction: vi.fn()
  } as unknown as MailRepository
  let release!: () => void, started!: () => void
  const waiting = new Promise<void>((resolve) => {
    release = resolve
  })
  const start = new Promise<void>((resolve) => {
    started = resolve
  })
  const gmail = {
    profile: async () => ({ emailAddress: 'owned@example.com', historyId: 'before' }),
    messageLabels: async () => ({
      id: 'message',
      threadId: 'thread',
      labelIds: [],
      historyId: 'before'
    }),
    modifyMessage: async (_id: string, _delta: unknown, beforeStart: () => void) => {
      beforeStart()
      started()
      await waiting
      return { id: 'message', threadId: 'thread', labelIds: ['STARRED'], historyId: 'after' }
    },
    thread: async () => ({ id: 'thread', messages: [{ id: 'message', labels: ['STARRED'] }] })
  } as unknown as Gmail
  const owner = new MailOperations(repo, gmail, 'account')
  const executing = owner.execute(operation.id)
  await start
  const writes = saveOperation.mock.calls.length
  expect(owner.list()[0]?.items[0]?.state).toBe('submitting')
  expect(saveOperation).toHaveBeenCalledTimes(writes)
  release()
  expect((await executing).items[0]?.state).toBe('reconciled')
})
it('persists the submission boundary after paced token acquisition, and failed persistence prevents fetch', async () => {
  vi.useFakeTimers()
  const events: string[] = []
  let token!: (value: string) => void
  const tokenWaiting = new Promise<string>((resolve) => {
    token = resolve
  })
  const fetch = vi.fn(async () => {
    events.push('fetch')
    return Response.json({
      id: 'message',
      threadId: 'thread',
      labelIds: ['STARRED'],
      historyId: 'after'
    })
  })
  vi.stubGlobal('fetch', fetch)
  const gmail = new Gmail(() => tokenWaiting, new AbortController().signal, 'before_start_fault')
  const result = gmail
    .modifyMessage('message', { add: ['STARRED'], remove: [] }, () => {
      events.push('persist')
      throw new Error('isolated disk fault')
    })
    .catch((error) => error)
  await vi.advanceTimersByTimeAsync(1000)
  expect(events).toEqual([])
  token('isolated')
  await vi.advanceTimersByTimeAsync(0)
  await result
  expect(events).toEqual(['persist'])
  expect(fetch).not.toHaveBeenCalled()
})

it('uncertain first submission stops later frozen message POSTs and retains their IDs', async () => {
  const operation = journal('partial', ['first', 'second'])
  let saved = structuredClone(operation)
  const repo = {
    operation: () => structuredClone(saved),
    saveOperation: (value: MailOperation) => {
      saved = structuredClone(value)
    },
    cacheAction: vi.fn()
  } as unknown as MailRepository
  const modifyMessage = vi.fn(async (_id: string, _delta: unknown, beforeStart: () => void) => {
    beforeStart()
    const error = new Error('isolated ambiguous response') as Error & { code: string }
    throw error
  })
  const gmail = {
    profile: async () => ({ emailAddress: 'owned@example.com', historyId: 'before' }),
    messageLabels: async (id: string) => ({
      id,
      threadId: 'thread',
      labelIds: [],
      historyId: 'before'
    }),
    modifyMessage,
    thread: async () => ({
      id: 'thread',
      messages: ['first', 'second'].map((id) => ({ id, labels: [] }))
    })
  } as unknown as Gmail
  const result = await new MailOperations(repo, gmail, 'account').execute(operation.id)
  expect(modifyMessage).toHaveBeenCalledTimes(1)
  expect(result.items.map((item) => [item.messageId, item.state])).toEqual([
    ['first', 'uncertain'],
    ['second', 'queued']
  ])
})

it('a failed cache transaction does not save a falsely reconciled journal', async () => {
  let saved = journal(
    'cache_fault',
    ['message'],
    { state: 'confirmed', confirmedHistory: 'after', undoable: true },
    { state: 'confirmed' }
  )
  const repo = {
    operation: () => structuredClone(saved),
    saveOperation: (value: MailOperation) => {
      saved = structuredClone(value)
    },
    cacheAction: () => {
      throw new Error('isolated cache transaction failure')
    }
  } as unknown as MailRepository
  const gmail = {
    thread: async () => ({ id: 'thread', messages: [{ id: 'message', labels: ['STARRED'] }] })
  } as unknown as Gmail
  const result = await new MailOperations(repo, gmail, 'account').reconcile(saved.id)
  expect(result.items[0]?.state).toBe('confirmed')
  expect(saved.items[0]?.state).toBe('confirmed')
  expect(result.items[0]?.error).toBeTruthy()
})

it.each([true, false])(
  'GET-only checkpoint recovery requires durable confirmation proof: %s',
  async (proof) => {
    let saved = journal(
      'checkpoint_restart',
      ['message'],
      {
        state: proof ? 'confirmed' : 'uncertain',
        preflightHistory: 'before',
        ...(proof ? { confirmedResponse: true as const } : {}),
        error: 'History delayed'
      },
      { state: proof ? 'confirmed' : 'uncertain' }
    )
    const repo = {
      operation: () => structuredClone(saved),
      saveOperation: (value: MailOperation) => {
        saved = structuredClone(value)
      },
      cacheAction: (
        _account: string,
        _threads: unknown,
        _inbox: unknown,
        value?: MailOperation
      ) => {
        if (value) saved = structuredClone(value)
      }
    } as unknown as MailRepository
    const mutationCheckpoint = vi.fn(async () => 'explicit_label_event')
    const modifyMessage = vi.fn()
    const gmail = {
      mutationCheckpoint,
      modifyMessage,
      thread: async () => ({ id: 'thread', messages: [{ id: 'message', labels: ['STARRED'] }] })
    } as unknown as Gmail
    const owner = new MailOperations(repo, gmail, 'account')
    await owner.reconcile(saved.id)
    const result = await owner.reconcile(saved.id)
    expect(mutationCheckpoint).toHaveBeenCalledTimes(proof ? 1 : 0)
    expect(result.items[0]?.undoable).toBe(proof)
    expect(result.items[0]?.confirmedHistory).toBe(proof ? 'explicit_label_event' : null)
    expect(modifyMessage).not.toHaveBeenCalled()
  }
)

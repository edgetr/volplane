// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { MailOperations } from '../src/main/mail/operations'
import { AppError, GmailMutationRejected } from '../src/main/errors'
import type { Gmail } from '../src/main/mail/gmail'
import type { MailRepository } from '../src/data/repository'
import { MailOperation, type Thread } from '../src/shared/contracts'

// The bulk action owner over a stand-in journal and a stand-in Gmail that keeps every message's
// labels. Lost responses and rejections are synthetic faults that cannot be produced safely with
// real mail.
const ACCOUNT = 'account'
function mailbox(count: number, messagesPer = 1) {
  const threads = new Map<string, Thread>()
  const labels = new Map<string, string[]>()
  for (let index = 0; index < count; index++) {
    const id = `t${index}`
    threads.set(id, {
      id,
      messages: Array.from({ length: messagesPer }, (_, part) => {
        const messageId = `${id}-m${part}`
        labels.set(messageId, ['INBOX'])
        return {
          id: messageId,
          threadId: id,
          from: 'Ali <ali@example.invalid>',
          to: 'owner@example.invalid',
          subject: id,
          date: index,
          labels: ['INBOX'],
          text: '',
          html: '',
          attachments: []
        }
      })
    })
  }
  const journal = new Map<string, MailOperation>()
  const repo = {
    thread: (_account: string, id: string) => {
      const thread = threads.get(id)
      return thread
        ? {
            ...thread,
            messages: thread.messages.map((message) => ({
              ...message,
              labels: labels.get(message.id)!
            }))
          }
        : null
    },
    inboxIds: (_account: string, ids: string[]) =>
      ids.filter((id) => threads.get(id)?.messages.some((m) => labels.get(m.id)!.includes('INBOX'))),
    cacheAction: () => {},
    saveOperation: (value: MailOperation) => journal.set(value.id, structuredClone(value)),
    saveUndo: (original: MailOperation, undo: MailOperation) => {
      journal.set(original.id, structuredClone(original))
      journal.set(undo.id, structuredClone(undo))
    },
    operation: (_account: string, id: string) => structuredClone(journal.get(id) ?? null),
    operationGroup: (_account: string, group: string) =>
      [...journal.values()].filter((value) => value.group?.id === group).map((value) => structuredClone(value)),
    compensations: (_account: string, ids: string[]) =>
      [...journal.values()].filter((value) => ids.includes(value.undoOf ?? '')).map((value) => structuredClone(value)),
    operations: () => [...journal.values()].reverse(),
    unresolvedOperations: () => []
  } as unknown as MailRepository
  // Faults by message: `lost` changes the labels but the response never arrives; `rejected` is
  // refused with HTTP 400; `unhistoried` succeeds without a history ID, and Gmail's history never
  // shows the change either.
  const faults = { lost: new Set<string>(), rejected: new Set<string>(), unhistoried: new Set<string>() }
  const modified: string[] = []
  const touched = new Map<string, string[]>()
  let history = 0
  const gmail = {
    profile: async () => ({ emailAddress: 'owner@example.invalid', historyId: `p${history}` }),
    messageLabels: async (id: string) => ({
      id,
      threadId: id.split('-')[0]!,
      labelIds: labels.get(id)!,
      historyId: `h${history}`
    }),
    modifyMessage: async (
      id: string,
      delta: { add: string[]; remove: string[] },
      before: () => void
    ) => {
      before()
      if (faults.rejected.has(id)) throw new GmailMutationRejected(400)
      modified.push(id)
      labels.set(id, [
        ...labels.get(id)!.filter((label) => !delta.remove.includes(label)),
        ...delta.add.filter((label) => !labels.get(id)!.includes(label))
      ])
      if (faults.lost.has(id)) throw new Error('socket hang up')
      return {
        id,
        threadId: id.split('-')[0]!,
        labelIds: labels.get(id)!,
        ...(faults.unhistoried.has(id) ? {} : { historyId: `h${++history}` })
      }
    },
    mutationCheckpoint: async () => {
      throw new AppError('invalid', 'Gmail did not provide complete action history. Undo unavailable.')
    },
    // Labels another client changed on a message since a change, as Gmail's history shows them.
    touchedLabels: async (id: string) => touched.get(id) ?? [],
    labels: async () => [{ id: 'Label_X', name: 'Receipts', type: 'user' }],
    thread: async (id: string) => {
      if (unreadable.has(id)) throw new Error('Gmail returned HTTP 500.')
      return repo.thread(ACCOUNT, id)!
    }
  } as unknown as Gmail
  const unreadable = new Set<string>()
  return {
    owner: () => new MailOperations(repo, gmail, ACCOUNT),
    gmail, repo,
    unreadable,
    labels,
    journal,
    faults,
    modified,
    touched,
    ids: [...threads.keys()]
  }
}
const inInbox = (box: ReturnType<typeof mailbox>, ids: string[]) =>
  ids.filter((id) => box.labels.get(`${id}-m0`)!.includes('INBOX'))

it('reads bulk preflight metadata together while keeping safety checks, frozen targets and journal order', async () => {
  const box = mailbox(6)
  const releases = new Map<string, () => void>()
  const original = box.gmail.thread
  const safety: string[] = []
  box.gmail.thread = vi.fn(async (id) => {
    await new Promise<void>((resolve) => releases.set(id, resolve))
    const thread = await original(id)
    // New arrivals while the reads are held never join the action's frozen target set.
    return { ...thread, messages: [...thread.messages, { ...thread.messages[0]!, id: `${id}-new` }] }
  })
  const task = box.owner().prepare(box.ids, 'archive', undefined, undefined, false, undefined, (thread) => { safety.push(thread.id) })
  try {
    expect([...releases.keys()]).toEqual(box.ids.slice(0, 4))
    expect(box.journal.size).toBe(0)
  } finally {
    // Subsequent reads finish immediately, regardless of how the assertion went.
    box.gmail.thread = async (id) => original(id)
    ;[...releases.values()].reverse().forEach((release) => release())
    await task
  }
  const operation = await task
  expect(safety).toEqual(box.ids)
  expect(operation.items.map((item) => item.messageId)).toEqual(box.ids.map((id) => `${id}-m0`))
  expect(box.modified).toEqual([])
})

it('asks Gmail only about the messages an action changes, and Undo reverts those alone', async () => {
  const box = mailbox(1, 12), owner = box.owner()
  for (const id of ['t0-m4', 't0-m11']) box.labels.set(id, ['INBOX', 'UNREAD'])
  const profile = vi.spyOn(box.gmail, 'profile'), read = vi.spyOn(box.gmail, 'messageLabels')
  const operation = await owner.prepare(['t0'], 'read')
  const done = await owner.execute(operation.id)
  expect(read.mock.calls.map(([id]) => id)).toEqual(['t0-m4', 't0-m11'])
  expect(profile).toHaveBeenCalledTimes(2)
  expect(box.modified).toEqual(['t0-m4', 't0-m11'])
  expect(done.state).toBe('reconciled')
  expect(done.items.map((item) => item.state)).toEqual(Array(12).fill('reconciled'))
  expect((await owner.undo(operation.id)).applied).toBe(1)
  expect(box.modified).toEqual(['t0-m4', 't0-m11', 't0-m4', 't0-m11'])
  expect([...box.labels].filter(([, labels]) => labels.includes('UNREAD')).map(([id]) => id)).toEqual(['t0-m4', 't0-m11'])
})

it('reads reconciliation metadata together while keeping a failed conversation separate from answered siblings', async () => {
  const box = mailbox(6), owner = box.owner()
  const operation = await owner.prepare(box.ids, 'archive')
  operation.state = 'confirmed'
  operation.items.forEach((item) => { item.state = 'confirmed' })
  box.repo.saveOperation(operation)
  const original = box.gmail.thread
  const releases = new Map<string, () => void>()
  box.gmail.thread = vi.fn(async (id) => {
    await new Promise<void>((resolve) => releases.set(id, resolve))
    if (id === 't1') throw new Error('conversation unavailable')
    return original(id)
  })
  const task = owner.reconcile(operation.id)
  try {
    expect([...releases.keys()]).toEqual(box.ids.slice(0, 4))
  } finally {
    box.gmail.thread = async (id) => original(id)
    ;[...releases.values()].reverse().forEach((release) => release())
    await task
  }
  const result = await task
  expect(result.items.filter((item) => item.threadId !== 't1').every((item) => item.state === 'reconciled')).toBe(true)
  expect(result.items.find((item) => item.threadId === 't1')).toMatchObject({ state: 'confirmed', error: expect.any(String) })
  expect(box.modified).toEqual([])
})

it('runs a bulk action as one group of batches within 20 conversations and 200 messages, each after the one before', async () => {
  const box = mailbox(45)
  const bulk = await box.owner().bulk(box.ids, 'archive')
  expect(bulk.operations.map((value) => value.items.length)).toEqual([20, 20, 5])
  expect(bulk.operations.map((value) => value.group)).toEqual([0, 1, 2].map((index) => ({ id: bulk.group, index })))
  expect(bulk).toMatchObject({ conversations: 45, applied: 45, failed: 0, unsubmitted: 0, missing: 0, error: null })
  expect(box.modified).toEqual(box.ids.map((id) => `${id}-m0`))
  // Large conversations split on messages too.
  const large = mailbox(5, 150)
  const split = await large.owner().bulk(large.ids, 'archive')
  expect(split.operations.map((value) => value.items.length)).toEqual([150, 150, 150, 150, 150])
})

it('a lost response stops the bulk action even when reconciling finds the change made, and the rest stay unsubmitted', async () => {
  const box = mailbox(45)
  // The seventh conversation of the second batch: its change lands but the response is lost.
  box.faults.lost.add('t26-m0')
  const bulk = await box.owner().bulk(box.ids, 'archive')
  expect(bulk.operations).toHaveLength(2)
  const second = bulk.operations[1]!
  expect(second.items.find((item) => item.messageId === 't26-m0')).toMatchObject({ state: 'reconciled', undoable: false })
  expect(second.items.filter((item) => item.state === 'queued')).toHaveLength(13)
  // Never submitted: the rest of the second batch and the whole third.
  expect(box.modified).toHaveLength(27)
  expect(inInbox(box, box.ids)).toEqual(box.ids.slice(27))
  expect(bulk).toMatchObject({ conversations: 45, applied: 27, failed: 0, unsubmitted: 18 })
  expect(bulk.error).toBeTruthy()
})

it('a rejected change in a later batch stops the rest, counts exactly what changed, and Undo still reverts the batch that worked', async () => {
  const box = mailbox(45)
  box.faults.rejected.add('t22-m0')
  const owner = box.owner()
  const bulk = await owner.bulk(box.ids, 'archive')
  expect(bulk).toMatchObject({ conversations: 45, applied: 39, failed: 1, unsubmitted: 5 })
  expect(bulk.operations).toHaveLength(2)
  expect(inInbox(box, box.ids)).toEqual(['t22', ...box.ids.slice(40)])
  // Undo from the failed batch reverts every batch that changed something, newest first.
  const undone = await owner.undo(bulk.operations[1]!.id)
  expect(undone.operations.map((value) => value.undoOf)).toEqual([
    bulk.operations[1]!.id,
    bulk.operations[0]!.id
  ])
  expect(undone).toMatchObject({ conversations: 39, applied: 39, failed: 0, unsubmitted: 0, error: null })
  expect(inInbox(box, box.ids)).toEqual(box.ids)
  const undos = [...box.journal.values()].filter((value) => value.undoOf)
  expect(undos.map((value) => value.undoOf)).toEqual([bulk.operations[1]!.id, bulk.operations[0]!.id])
  expect(new Set(undos.map((value) => value.group?.id)).size).toBe(1)
  await expect(owner.undo(bulk.operations[0]!.id)).rejects.toThrow('already undone')
})

it('a batch that cannot be prepared stops the rest and leaves nothing waiting to be submitted', async () => {
  const box = mailbox(45)
  box.unreadable.add('t30')
  const ids = [...box.ids.slice(0, 22), 'gone', ...box.ids.slice(22)]
  const bulk = await box.owner().bulk(ids, 'archive')
  expect(bulk).toMatchObject({ conversations: 46, applied: 20, failed: 0, unsubmitted: 25, missing: 1 })
  expect(bulk.operations).toHaveLength(1)
  expect(bulk.error).toBeTruthy()
  expect(inInbox(box, box.ids)).toEqual(box.ids.slice(20))
  expect([...box.journal.values()].filter((value) => value.state === 'queued')).toEqual([])
})

it('Undo says exactly what it reverted across the group when Gmail refuses part of it, and Undo again finishes it', async () => {
  const box = mailbox(21)
  const owner = box.owner()
  const bulk = await owner.bulk(box.ids, 'archive')
  expect(bulk).toMatchObject({ conversations: 21, applied: 21 })
  expect(inInbox(box, box.ids)).toEqual([])
  // Gmail refuses the newest batch's only message; the older batch of 20 is reverted after it.
  box.faults.rejected.add('t20-m0')
  const undone = await owner.undo(bulk.operations[0]!.id)
  expect(undone.operations.map((value) => value.undoOf)).toEqual([
    bulk.operations[1]!.id,
    bulk.operations[0]!.id
  ])
  expect(undone).toMatchObject({ conversations: 21, applied: 20, failed: 1, unsubmitted: 0 })
  expect(undone.error).toContain('400')
  expect(inInbox(box, box.ids)).toEqual(box.ids.slice(0, 20))
  // Undo again retries only what is still archived.
  box.faults.rejected.clear()
  const again = await owner.undo(bulk.operations[1]!.id)
  expect(again.operations.flatMap((value) => value.items.map((item) => item.messageId))).toEqual(['t20-m0'])
  expect(again).toMatchObject({ conversations: 21, applied: 21, failed: 0, unsubmitted: 0, error: null })
  expect(inInbox(box, box.ids)).toEqual(box.ids)
  await expect(owner.undo(bulk.operations[0]!.id)).rejects.toThrow('already undone')
})

it('an Undo that stops at an uncertain batch counts the older batches as not undone yet, and Undo again reaches them', async () => {
  const box = mailbox(45)
  const owner = box.owner()
  const bulk = await owner.bulk(box.ids, 'archive')
  expect(bulk.operations).toHaveLength(3)
  // The newest batch's undo of its second message lands but the response is lost: Undo stops
  // there, before the rest of that batch and the two older ones.
  box.faults.lost.add('t41-m0')
  const undone = await owner.undo(bulk.operations[2]!.id)
  expect(undone.operations).toHaveLength(1)
  expect(undone).toMatchObject({ conversations: 45, applied: 2, failed: 0, unsubmitted: 43 })
  expect(inInbox(box, box.ids)).toEqual(['t40', 't41'])
  box.faults.lost.clear()
  const again = await owner.undo(bulk.operations[2]!.id)
  expect(again.operations.map((value) => value.undoOf)).toEqual(
    [2, 1, 0].map((index) => bulk.operations[index]!.id)
  )
  expect(again.operations[0]!.items.map((item) => item.messageId)).toEqual(['t42-m0', 't43-m0', 't44-m0'])
  expect(again).toMatchObject({ conversations: 45, applied: 45, failed: 0, unsubmitted: 0 })
  expect(inInbox(box, box.ids)).toEqual(box.ids)
})

it('a change Gmail confirmed without a history ID is still undone, by its labels alone', async () => {
  // As found after an interrupted action: two changes confirmed, one of them with no history ID
  // and no history checkpoint, and three refused.
  const box = mailbox(5)
  box.faults.unhistoried.add('t1-m0')
  for (const id of ['t2-m0', 't3-m0', 't4-m0']) box.faults.rejected.add(id)
  const owner = box.owner()
  const bulk = await owner.bulk(box.ids, 'archive')
  expect(bulk).toMatchObject({ conversations: 5, applied: 2, failed: 3 })
  expect(bulk.operations[0]!.items.find((item) => item.messageId === 't1-m0')).toMatchObject({
    state: 'reconciled',
    confirmedResponse: true,
    confirmedHistory: null,
    undoable: false
  })
  expect(inInbox(box, box.ids)).toEqual(['t2', 't3', 't4'])
  const undone = await owner.undo(bulk.operations[0]!.id)
  expect(undone).toMatchObject({ conversations: 2, applied: 2, failed: 0, unsubmitted: 0, error: null })
  expect(inInbox(box, box.ids)).toEqual(box.ids)
  // Without history, a label changed since is left as it is and reported.
  const other = mailbox(2)
  other.faults.unhistoried.add('t1-m0')
  const archived = await other.owner().bulk(other.ids, 'archive')
  other.labels.set('t1-m0', ['INBOX', 'STARRED'])
  other.modified.length = 0
  const kept = await other.owner().undo(archived.operations[0]!.id)
  expect(kept).toMatchObject({ conversations: 2, applied: 1, failed: 1 })
  expect(kept.error).toContain('INBOX')
  expect(other.modified).toEqual(['t0-m0'])
  expect(other.labels.get('t1-m0')).toEqual(['INBOX', 'STARRED'])
})

it('a change Gmail never confirmed is reported by Undo, never skipped or reverted', async () => {
  const box = mailbox(3)
  // Lands, but the response is lost; reconciling sees it made and stops the rest.
  box.faults.lost.add('t1-m0')
  const owner = box.owner()
  const bulk = await owner.bulk(box.ids, 'archive')
  expect(bulk).toMatchObject({ conversations: 3, applied: 2, unsubmitted: 1 })
  box.faults.lost.clear()
  box.modified.length = 0
  const undone = await owner.undo(bulk.operations[0]!.id)
  expect(undone).toMatchObject({ conversations: 2, applied: 1, failed: 1, unsubmitted: 0 })
  expect(undone.error).toContain('cannot be undone automatically')
  expect(box.modified).toEqual(['t0-m0'])
  expect(inInbox(box, box.ids)).toEqual(['t0', 't2'])
})

it('Undo that keeps a label changed since counts that conversation as needing review, names the label, and never repeats the rest', async () => {
  // Moved to a label; another client then changes that label on t0 (Gmail's history shows it).
  const box = mailbox(2)
  const owner = box.owner()
  const moved = await owner.bulk(box.ids, 'move', 'Label_X')
  expect(moved).toMatchObject({ conversations: 2, applied: 2 })
  box.touched.set('t0-m0', ['Label_X'])
  box.modified.length = 0
  const undone = await owner.undo(moved.operations[0]!.id)
  // t1 is undone whole; t0 got its Inbox back and kept the label as the other change left it.
  expect(box.labels.get('t1-m0')).toEqual(['INBOX'])
  expect(box.labels.get('t0-m0')).toEqual(['Label_X', 'INBOX'])
  expect(undone).toMatchObject({ conversations: 2, applied: 1, failed: 1, unsubmitted: 0 })
  expect(undone.error).toContain('Receipts')
  // Undo again has nothing it may redo, and says what still needs review.
  box.modified.length = 0
  await expect(owner.undo(moved.operations[0]!.id)).rejects.toThrow('Receipts')
  expect(box.modified).toEqual([])
  // Without a history ID, the labels alone show the change: the label is already gone.
  const other = mailbox(1)
  other.faults.unhistoried.add('t0-m0')
  const unhistoried = await other.owner().bulk(other.ids, 'move', 'Label_X')
  other.labels.set('t0-m0', [])
  const kept = await other.owner().undo(unhistoried.operations[0]!.id)
  expect(other.labels.get('t0-m0')).toEqual(['INBOX'])
  expect(kept).toMatchObject({ conversations: 1, applied: 0, failed: 1, unsubmitted: 0 })
  expect(kept.error).toContain('Receipts')
})

it('journals a read the window made by itself as silent, through execution, and never an archive', async () => {
  const box = mailbox(2)
  const read = await box.owner().prepare(['t0'], 'read', undefined, undefined, false, undefined, undefined, true)
  expect(box.journal.get(read.id)!.silent).toBe(true)
  const executed = await box.owner().execute(read.id)
  expect(executed.silent).toBe(true)
  expect(MailOperation.parse(box.journal.get(read.id)).silent).toBe(true)
  expect(box.owner().list().find((value) => value.id === read.id)!.silent).toBe(true)
  // Only reads are journaled so; an action of the user's never is.
  const archive = await box.owner().prepare(['t1'], 'archive', undefined, undefined, false, undefined, undefined, true)
  expect(box.journal.get(archive.id)!.silent).toBeUndefined()
})

it('leaves a reply draft out of an action on its conversation, and acts on a conversation of drafts alone', async () => {
  const box = mailbox(2, 2)
  // t0: a message with the user's reply draft beside it. t1: a draft alone, moved to Trash.
  box.labels.set('t0-m1', ['DRAFT'])
  box.labels.set('t1-m0', ['DRAFT', 'TRASH'])
  box.labels.set('t1-m1', ['DRAFT', 'TRASH'])
  const owner = box.owner()
  const archived = await owner.execute((await owner.prepare(['t0'], 'archive')).id)
  expect(archived.items.map((item) => item.messageId)).toEqual(['t0-m0'])
  expect(box.labels.get('t0-m0')).toEqual([])
  expect(box.labels.get('t0-m1')).toEqual(['DRAFT'])
  const restored = await owner.execute((await owner.prepare(['t1'], 'restore')).id)
  expect(restored.items.map((item) => item.messageId)).toEqual(['t1-m0', 't1-m1'])
  expect(box.labels.get('t1-m0')).toEqual(['DRAFT'])
})

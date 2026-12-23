// @vitest-environment node
import { expect, it } from 'vitest'
import { MailOperations } from '../src/main/mail/operations'
import type { Gmail } from '../src/main/mail/gmail'
import type { MailRepository } from '../src/data/repository'
import type { MailOperation, Thread } from '../src/shared/contracts'

const ACCOUNT = 'account'
// Unread conversations, cached, while Gmail is offline: actions queue for reconnect.
function offline() {
  const thread = (id: string): Thread => ({
    id,
    messages: [
      { id: `${id}-m0`, threadId: id, from: 'Ali <ali@example.invalid>', to: 'owner@example.invalid', subject: id,
        date: 1, labels: ['INBOX', 'UNREAD'], text: '', html: '', attachments: [] }
    ]
  })
  const journal = new Map<string, MailOperation>()
  const unresolved = (value: MailOperation) =>
    ['submitting', 'uncertain', 'queued', 'confirmed'].includes(value.state) ||
    value.items.some((item) => ['submitting', 'uncertain', 'queued', 'confirmed', 'failed'].includes(item.state))
  const repo = {
    thread: (_account: string, id: string) => thread(id),
    inboxIds: (_account: string, ids: string[]) => ids,
    state: () => ({ cursor: 'h1' }),
    cacheAction: () => {},
    saveOperation: (value: MailOperation) => journal.set(value.id, structuredClone(value)),
    operation: (_account: string, id: string) => structuredClone(journal.get(id) ?? null),
    operations: () => [...journal.values()].reverse().map((value) => structuredClone(value)),
    unresolvedOperations: () => [...journal.values()].filter(unresolved).map((value) => structuredClone(value))
  } as unknown as MailRepository
  const owner = () => new MailOperations(repo, {} as Gmail, ACCOUNT)
  // What sync replays on reconnect (MailService): the queued, never-submitted offline intentions.
  const replays = () =>
    [...journal.values()].filter((value) => unresolved(value) && value.state === 'queued' && value.replayOnReconnect)
  return { owner, journal, replays }
}

it('Mark unread by hand supersedes a read queued offline by a conversation staying on screen: it is cancelled and never replays', async () => {
  const box = offline()
  // The conversation stayed beside the list: a silent read, queued for reconnect.
  const read = box.owner().queue((await box.owner().prepare(['t0'], 'read', undefined, undefined, true, undefined, undefined, true)).id)
  expect(read.silent).toBe(true)
  expect(box.replays().map((value) => value.id)).toEqual([read.id])
  // U, by hand: no "earlier action on this mail" refusal.
  const unread = box.owner().queue((await box.owner().prepare(['t0'], 'unread', undefined, undefined, true)).id)
  expect(box.journal.get(read.id)!.state).toBe('cancelled')
  expect(box.replays().map((value) => value.id)).toEqual([unread.id])
  // A second read made by staying again supersedes the first the same way.
  const again = offline()
  const first = again.owner().queue((await again.owner().prepare(['t0'], 'read', undefined, undefined, true, undefined, undefined, true)).id)
  const second = again.owner().queue((await again.owner().prepare(['t0'], 'read', undefined, undefined, true, undefined, undefined, true)).id)
  expect(again.journal.get(first.id)!.state).toBe('cancelled')
  expect(again.replays().map((value) => value.id)).toEqual([second.id])
})

it('an action the user queued still owns its label against the next one', async () => {
  const box = offline()
  const read = box.owner().queue((await box.owner().prepare(['t0'], 'read', undefined, undefined, true)).id)
  await expect(box.owner().prepare(['t0'], 'unread', undefined, undefined, true)).rejects.toThrow(/earlier action on this mail/)
  expect(box.journal.get(read.id)!.state).toBe('queued')
  // A read the window would make by itself behind it gives way, and replaces nothing.
  await expect(
    box.owner().prepare(['t0'], 'read', undefined, undefined, true, undefined, undefined, true)
  ).rejects.toThrow(/earlier action on this mail/)
  expect(box.replays().map((value) => value.id)).toEqual([read.id])
})

it('reads the window queued by itself never fill the queue the user’s own actions need offline', async () => {
  const box = offline()
  const silentRead = async (id: string) =>
    box.owner().queue((await box.owner().prepare([id], 'read', undefined, undefined, true, undefined, undefined, true)).id)
  // 22 conversations stayed on screen, one after another: none of their reads is refused, and the
  // oldest give way to the newest.
  const reads = []
  for (let index = 0; index < 22; index++) reads.push(await silentRead(`t${index}`))
  expect(reads.slice(0, 2).map((value) => box.journal.get(value.id)!.state)).toEqual(['cancelled', 'cancelled'])
  expect(box.replays().filter((value) => value.silent)).toHaveLength(20)
  // Archive and Mark unread by hand both queue; the unread supersedes its conversation's read.
  const archive = box.owner().queue((await box.owner().prepare(['t5'], 'archive', undefined, undefined, true)).id)
  const unread = box.owner().queue((await box.owner().prepare(['t3'], 'unread', undefined, undefined, true)).id)
  expect(box.journal.get(reads[3]!.id)!.state).toBe('cancelled')
  const replayed = box.replays().map((value) => value.id)
  expect(replayed).toContain(archive.id)
  expect(replayed).toContain(unread.id)
  expect(replayed).not.toContain(reads[3]!.id)
  // The user's own actions still have their 20 places.
  for (let index = 0; index < 18; index++)
    box.owner().queue((await box.owner().prepare([`u${index}`], 'star', undefined, undefined, true)).id)
  await expect(box.owner().prepare(['u99'], 'star', undefined, undefined, true)).rejects.toThrow(/queue is full/)
})

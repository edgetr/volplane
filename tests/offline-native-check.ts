import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MailRepository } from '../src/data/repository'
import { MailOperations } from '../src/main/mail/operations'
import { GmailMutationRejected } from '../src/main/errors'
import type { Gmail } from '../src/main/mail/gmail'
import type { Thread } from '../src/shared/contracts'

const directory = mkdtempSync(join(tmpdir(), 'volplane-offline-boundaries-'))
const path = join(directory, 'mail.sqlite3')
let repo = new MailRepository(path)
const account = { id: 'offline_owner', email: 'owner@example.invalid', name: 'Boundary' }
repo.setAccount(account)
repo.setAccount({ id: 'other', email: 'other@example.invalid', name: 'Other' })
const attachment = {
  id: 'part',
  filename: 'owned.txt',
  mimeType: 'text/plain',
  size: 5,
  contentId: null,
  available: true
}
const thread: Thread = {
  id: 'thread',
  messages: [
    {
      id: 'message',
      threadId: 'thread',
      from: '',
      to: '',
      date: 1,
      subject: 'Boundary',
      text: 'cached text',
      html: '',
      labels: ['INBOX'],
      attachments: [attachment]
    }
  ]
}
repo.commit(account.id, [thread], [], {
  cursor: 'baseline',
  pageToken: null,
  lastSync: 1,
  windowSize: 20
})
let writes = 0
let labels = ['INBOX', 'concurrent_unrelated']
let touched: string[] = []
let actual = structuredClone(thread)
const provider = {
  profile: async () => ({ historyId: 'prewrite', emailAddress: account.email }),
  messageLabels: async () => ({ threadId: thread.id, labelIds: labels }),
  touchedLabels: async (_id: string, baseline: string) =>
    baseline === 'baseline' && writes > 0 ? ['STARRED'] : touched,
  modifyMessage: async (
    _id: string,
    delta: { add: string[]; remove: string[] },
    before: () => void
  ) => {
    before()
    writes++
    labels = [...new Set([...labels, ...delta.add])].filter(
      (label) => !delta.remove.includes(label)
    )
    actual.messages[0]!.labels = labels
    return { threadId: thread.id, labelIds: labels, historyId: 'confirmed' }
  },
  thread: async () => actual
} as unknown as Gmail
const owner = () => new MailOperations(repo, provider, account.id)
// A bulk action of 25 conversations runs as two batches of one persisted group; after the app
// restarts, Undo from the newest batch, which changed nothing, still reverts the older one.
async function bulkAcrossRestart() {
  const bulkAccount = { id: 'bulk_owner', email: 'bulk@example.invalid', name: 'Bulk' }
  repo.setAccount(bulkAccount)
  const current = new Map<string, string[]>()
  const threads: Thread[] = Array.from({ length: 25 }, (_, index) => {
    const id = `bulk_${index}`
    current.set(`${id}_m`, ['INBOX'])
    return {
      id,
      messages: [{ ...thread.messages[0]!, id: `${id}_m`, threadId: id, attachments: [] }]
    }
  })
  repo.cacheSearch(bulkAccount.id, threads)
  let history = 0
  const gmail = {
    profile: async () => ({ historyId: `p${history}`, emailAddress: bulkAccount.email }),
    messageLabels: async (id: string) => ({
      threadId: id.replace(/_m$/, ''),
      labelIds: current.get(id)!
    }),
    touchedLabels: async () => [],
    modifyMessage: async (id: string, delta: { add: string[]; remove: string[] }, before: () => void) => {
      before()
      // The second batch is refused, so the newest batch changes nothing.
      if (Number(id.split('_')[1]) >= 20) throw new GmailMutationRejected(400)
      current.set(id, [
        ...current.get(id)!.filter((label) => !delta.remove.includes(label)),
        ...delta.add
      ])
      return { threadId: id.replace(/_m$/, ''), labelIds: current.get(id)!, historyId: `h${++history}` }
    },
    thread: async (id: string) => ({
      id,
      messages: threads
        .find((value) => value.id === id)!
        .messages.map((message) => ({ ...message, labels: current.get(message.id)! }))
    })
  } as unknown as Gmail
  const bulkOwner = () => new MailOperations(repo, gmail, bulkAccount.id)
  const bulk = await bulkOwner().bulk(
    threads.map((value) => value.id),
    'archive'
  )
  assert.equal(bulk.operations.length, 2)
  assert.deepEqual([bulk.applied, bulk.failed, bulk.unsubmitted], [20, 5, 0])
  const inbox = () => [...current.values()].filter((labels) => labels.includes('INBOX')).length
  assert.equal(inbox(), 5)
  repo.close()
  repo = new MailRepository(path)
  repo.recoverOperations(bulkAccount.id)
  const [first, second] = bulk.operations
  assert.deepEqual(
    repo.operationGroup(bulkAccount.id, bulk.group).map((value) => value.group?.index).sort(),
    [0, 1]
  )
  const undone = await bulkOwner().undo(second!.id)
  assert.equal(inbox(), 25)
  assert.deepEqual(
    repo
      .operations(bulkAccount.id)
      .filter((value) => value.undoOf)
      .map((value) => value.undoOf),
    [first!.id]
  )
  assert.equal(undone.operations[0]!.undoOf, first!.id)
  assert.deepEqual([undone.conversations, undone.applied, undone.failed, undone.unsubmitted], [20, 20, 0, 0])
  assert.deepEqual(
    repo.compensations(bulkAccount.id, [first!.id, second!.id]).map((value) => value.id),
    [undone.operations[0]!.id]
  )
  await assert.rejects(() => bulkOwner().undo(first!.id), /already undone/)
}
async function run() {
  try {
    const preview = await owner().prepare([thread.id], 'star', undefined, undefined, true)
    assert.equal(preview.replayOnReconnect, undefined)
    assert.equal(writes, 0)
    const queued = owner().queue(preview.id)
    queued.createdAt = Date.now() - 86400000
    repo.saveOperation(queued)
    repo.saveAttachment(account.id, 'message', attachment, Buffer.from('bytes'))
    repo.close()
    repo = new MailRepository(path)
    repo.recoverOperations(account.id)
    assert.equal(repo.operation(account.id, queued.id)?.replayOnReconnect, true)
    assert.equal((await owner().reconcile(queued.id)).state, 'queued')
    await assert.rejects(() => owner().retry(queued.id), /already queued/)
    assert.equal(repo.operation('other', queued.id), null)
    assert.equal(repo.attachment(account.id, 'message', attachment)?.toString(), 'bytes')
    assert.equal(repo.attachment('other', 'message', attachment), null)
    assert.equal(
      repo.attachment(account.id, 'message', { ...attachment, filename: 'changed' }),
      null
    )
    // The window learns which attachments open without Gmail: bytes for the current metadata only.
    assert.deepEqual([...repo.downloadedAttachments(account.id, thread)], ['message/part'])
    assert.equal(repo.downloadedAttachments('other', thread).size, 0)
    const renamed = structuredClone(thread)
    renamed.messages[0]!.attachments[0]!.filename = 'changed'
    assert.equal(repo.downloadedAttachments(account.id, renamed).size, 0)
    // Bytes cached before 1.0.1 kept charsets still open once a read adds the charset.
    const declared = structuredClone(thread)
    declared.messages[0]!.attachments[0]!.charset = 'windows-1254'
    assert.equal(repo.attachment(account.id, 'message', { ...attachment, charset: 'windows-1254' })?.toString(), 'bytes')
    assert.deepEqual([...repo.downloadedAttachments(account.id, declared)], ['message/part'])
    // Full resync keeps queued intents and downloaded bytes; a new arrival stays outside the frozen set.
    actual.messages.push({ ...thread.messages[0]!, id: 'new_arrival' })
    repo.commit(
      account.id,
      [actual],
      [],
      { cursor: 'new_baseline', pageToken: null, lastSync: 2, windowSize: 20 },
      true
    )
    assert.equal(repo.attachment(account.id, 'message', attachment)?.toString(), 'bytes')
    const completed = await owner().execute(queued.id)
    assert.equal(writes, 1)
    assert.deepEqual(labels, ['INBOX', 'concurrent_unrelated', 'STARRED'])
    assert.equal(completed.items.length, 1)
    assert.equal(completed.items[0]!.state, 'reconciled')
    await assert.rejects(() => owner().execute(queued.id), /already submitted/)
    assert.equal(writes, 1)
    const [undone] = (await owner().undo(queued.id)).operations
    assert.equal(undone!.replayOnReconnect, false)
    assert.equal(undone!.queuedHistory, undefined)
    assert.equal(undone!.items[0]!.state, 'reconciled')
    assert.deepEqual(labels, ['INBOX', 'concurrent_unrelated'])
    assert.equal(writes, 2)
    const conflict = owner().queue(
      (await owner().prepare([thread.id], 'archive', undefined, undefined, true)).id
    )
    touched = ['INBOX']
    const rejected = await owner().execute(conflict.id)
    assert.ok(rejected.items.every((item) => item.state === 'failed'))
    assert.match(rejected.items[0]!.error!, /Concurrent changes/)
    assert.equal(writes, 2)
    await assert.rejects(
      () => owner().prepare([thread.id], 'trash', undefined, undefined, true),
      /Only archive/
    )
    touched = []
    const cancelled = owner().queue(
      (await owner().prepare([thread.id], 'read', undefined, undefined, true)).id
    )
    owner().cancel(cancelled.id)
    await assert.rejects(() => owner().execute(cancelled.id), /already submitted/)
    const uncertain = owner().queue(
      (await owner().prepare([thread.id], 'unread', undefined, undefined, true)).id
    )
    uncertain.state = 'submitting'
    uncertain.items[0]!.state = 'submitting'
    repo.saveOperation(uncertain)
    repo.recoverOperations(account.id)
    assert.equal(repo.operation(account.id, uncertain.id)?.state, 'uncertain')
    await assert.rejects(() => owner().execute(uncertain.id), /already submitted/)
    assert.equal(writes, 2)
    await assert.rejects(
      () => owner().prepare([thread.id], 'read', undefined, undefined, true),
      /earlier action on this mail/
    )
    const waiting = owner().queue(
      (await owner().prepare([thread.id], 'star', undefined, undefined, true)).id
    )
    const failedBefore = JSON.stringify(repo.operation(account.id, conflict.id))
    const uncertainBefore = JSON.stringify(repo.operation(account.id, uncertain.id))
    const queuedBefore = JSON.stringify(repo.operation(account.id, waiting.id))
    repo.saveOperation({ ...rejected, id: 'foreign_failure', accountId: 'other' })
    // Failed, queued and uncertain intents stay discoverable past the recent-history window.
    for (let index = 0; index < 101; index++) {
      const preview = await owner().prepare([thread.id], 'archive', undefined, undefined, true)
      owner().cancel(preview.id)
    }
    assert.equal(repo.operations(account.id).length, 100)
    assert.ok(!repo.operations(account.id).some((value) => value.id === conflict.id))
    assert.ok(!owner().list().some((value) => value.id === completed.id))
    repo.close()
    repo = new MailRepository(path)
    repo.recoverOperations(account.id)
    for (const id of [conflict.id, uncertain.id, waiting.id])
      assert.equal(owner().list().filter((value) => value.id === id).length, 1)
    assert.ok(!owner().list().some((value) => value.id === 'foreign_failure'))
    assert.equal(JSON.stringify(repo.operation(account.id, conflict.id)), failedBefore)
    assert.equal(JSON.stringify(repo.operation(account.id, uncertain.id)), uncertainBefore)
    assert.equal(JSON.stringify(repo.operation(account.id, waiting.id)), queuedBefore)
    const replay = repo
      .unresolvedOperations(account.id)
      .filter((value) => value.state === 'queued' && value.replayOnReconnect)
    assert.deepEqual(replay.map((value) => value.id), [waiting.id])
    await assert.rejects(() => owner().execute(conflict.id), /already submitted/)
    await assert.rejects(() => owner().execute(uncertain.id), /already submitted/)
    assert.equal(writes, 2)
    owner().cancel(waiting.id)
    for (let index = 0; index < 20; index++) {
      const id = 'bounded_' + index
      repo.cacheSearch(account.id, [
        {
          ...thread,
          id,
          messages: [{ ...thread.messages[0]!, id: 'message_' + index, threadId: id }]
        }
      ])
      owner().queue((await owner().prepare([id], 'star', undefined, undefined, true)).id)
    }
    await assert.rejects(
      () => owner().prepare([thread.id], 'read', undefined, undefined, true),
      /queue is full/
    )
    await bulkAcrossRestart()
    console.log(
      'PASS: native SQLite offline confirmation/restart/old-intent replay, frozen IDs, concurrent label preservation/conflict, no resubmit, failed/queued/uncertain history retention past 101 cancelled previews, account isolation and successful-history bound, queue bound, account-scoped attachment bytes and full-resync retention, bulk action groups undone whole after a restart.'
    )
  } finally {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
}
void run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

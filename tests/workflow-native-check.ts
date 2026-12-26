import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { MailRepository } from '../src/data/repository'
import { Drafts, draftMime } from '../src/main/mail/drafts'
import { PersonalWorkflow } from '../src/main/mail/workflow'
import { simpleParser } from 'mailparser'
import { type Thread } from '../src/shared/contracts'
const MAX_THREADS = 400
import { defaultWorkflow, type Split } from '../src/shared/workflow'
import { noiseSource } from '../src/shared/noise'

const directory = mkdtempSync(join(tmpdir(), 'volplane-workflow-boundaries-'))
let repo = new MailRepository(join(directory, 'mail.sqlite3'))
const account = { id: 'owner', email: 'owner@example.invalid', name: 'Storage test' }
repo.setAccount(account)
const own = (id: string) => {
  assert.equal(id, account.id)
  return account
}
const workflow = () => new PersonalWorkflow(repo, own, () => {})
const drafts = () =>
  new Drafts(
    repo,
    own,
    () => {
      throw new Error('No provider in storage test.')
    },
    (task) => task(new AbortController().signal),
    () => {}
  )

function checkNoiseLearning(threads: Thread[]) {
  const path = join(directory, 'noise-learning.sqlite3')
  let storage = new MailRepository(path)
  const other = { ...account, id: 'other', email: 'other@example.invalid' }
  const identity = (id: string) => {
    const found = [account, other].find((value) => value.id === id)
    assert.ok(found)
    return found
  }
  const lessonThreads = structuredClone(threads)
  Object.assign(lessonThreads[0]!.messages[0]!, {
    from: 'Sender '.repeat(40), subject: 'Subject '.repeat(40), text: 'Private lesson İ 😀 '.repeat(100)
  })
  for (const current of [account, other]) {
    storage.setAccount(current)
    const cached = structuredClone(lessonThreads)
    if (current.id === other.id) cached[0]!.messages[0]!.text = 'Different account, same message and thread IDs'
    storage.commit(current.id, cached, [], { cursor: '1', pageToken: null, lastSync: 1, windowSize: 400 })
  }
  // Keep this owner alive: correction and Forget Undo are deliberately in-memory receipts.
  let owner = new PersonalWorkflow(storage, identity, () => {})
  const state = (id = account.id) => storage.workflow(id)
  const source = (threadId = 'thread_0', id = account.id) => {
    const snapshot = noiseSource(storage.thread(id, threadId)!)
    assert.ok(snapshot)
    return snapshot
  }
  const unchanged = (action: () => unknown, error: RegExp) => {
    const before = state(), beforeOther = state(other.id)
    assert.throws(action, error)
    assert.deepEqual(state(), before)
    assert.deepEqual(state(other.id), beforeOther)
  }
  // RAISE(FAIL) leaves a trigger's earlier write intact until the repository transaction
  // rolls back. This proves a real SQLite rollback, including the failed write's side effect.
  const rollback = (action: () => unknown) => {
    const db = new Database(path)
    const before = db.prepare('SELECT account_id,data FROM personal_workflow ORDER BY account_id').all()
    db.exec(`
      CREATE TABLE IF NOT EXISTS noise_fault_audit (account_id TEXT NOT NULL);
      CREATE TRIGGER noise_write_fault BEFORE UPDATE ON personal_workflow
      BEGIN
        INSERT INTO noise_fault_audit(account_id) VALUES(NEW.account_id);
        SELECT RAISE(FAIL,'supplemental workflow write failure');
      END;
    `)
    try {
      unchanged(action, /supplemental workflow write failure/)
      assert.deepEqual(db.prepare('SELECT account_id,data FROM personal_workflow ORDER BY account_id').all(), before)
      assert.equal((db.prepare('SELECT count(*) AS count FROM noise_fault_audit').get() as { count: number }).count, 0)
    } finally {
      db.exec('DROP TRIGGER noise_write_fault')
      db.close()
    }
  }
  const later = (action: () => void) => {
    const now = Date.now
    const expired = now() + 10001
    Date.now = () => expired
    try { action() } finally { Date.now = now }
  }
  try {
    assert.equal(state().noiseSorting, false)
    assert.deepEqual(state().noiseFeedback, [])
    const original = source()
    assert.equal(original.from.length, 200)
    assert.equal(original.subject.length, 180)
    assert.equal(original.text.length, 800)
    assert.equal(original.replied, false)
    const startedAt = Date.now()
    const learned = owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'noise',
      source: original, expectedCorrectionRevision: 0 })
    assert.equal(learned.corrections.thread_0, 'noise')
    assert.equal(learned.noiseFeedback.length, 1)
    assert.deepEqual(learned.noiseFeedback[0]!.source, original)
    assert.equal(learned.noiseFeedback[0]!.classification, 'noise')
    assert.equal(learned.noiseFeedback[0]!.correctionRevision, learned.correctionRevisions.thread_0)
    assert.ok(learned.noiseFeedback[0]!.correctedAt >= startedAt && learned.noiseFeedback[0]!.correctedAt <= Date.now())
    assert.equal(learned.topicEpoch, 1)
    const exactLesson = structuredClone(learned.noiseFeedback)
    const otherLearned = owner.correct({ accountId: other.id, threadId: 'thread_0', classification: 'notNoise',
      source: source('thread_0', other.id), expectedCorrectionRevision: 0 })
    assert.equal(otherLearned.noiseFeedback[0]!.source.messageId, original.messageId)
    assert.notDeepEqual(otherLearned.noiseFeedback[0]!.source, original)
    assert.deepEqual(state().noiseFeedback, exactLesson)

    const replied = storage.thread(account.id, 'thread_0')!
    replied.messages.push(
      { ...replied.messages[0]!, id: 'new_incoming', from: 'new-peer@example.invalid', subject: 'A different request',
        text: 'A reply must never rewrite the old lesson.', date: 100, labels: ['INBOX'] },
      { ...replied.messages[0]!, id: 'my_reply', from: account.email, text: 'My answer', date: 101, labels: ['SENT'] }
    )
    storage.commit(account.id, [replied], [], { cursor: '2', pageToken: null, lastSync: 2, windowSize: 400 })
    const current = source()
    assert.equal(current.messageId, 'new_incoming')
    assert.equal(current.replied, true)
    assert.deepEqual(state().noiseFeedback, exactLesson)
    unchanged(() => owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'notNoise', source: original }), /conversation changed/)
    unchanged(() => owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'notNoise',
      source: { ...current, text: 'Unsourced edit' } }), /conversation changed/)
    unchanged(() => owner.correct({ accountId: other.id, threadId: 'thread_0', classification: 'noise', source: current }), /conversation changed/)
    rollback(() => owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'notNoise', source: current }))
    const changed = owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'notNoise', source: current,
      expectedCorrectionRevision: learned.correctionRevisions.thread_0! })
    assert.equal(changed.topicEpoch, learned.topicEpoch + 1)
    assert.equal(changed.noiseFeedback.length, 1)
    assert.equal(changed.noiseFeedback[0]!.classification, 'notNoise')
    assert.deepEqual(changed.noiseFeedback[0]!.source, current)
    rollback(() => owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'default', undo: true,
      expectedCorrectionRevision: changed.correctionRevisions.thread_0! }))
    const undone = owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'default', undo: true,
      expectedCorrectionRevision: changed.correctionRevisions.thread_0! })
    assert.equal(undone.corrections.thread_0, 'noise')
    assert.deepEqual(undone.noiseFeedback, exactLesson)
    assert.equal(undone.topicEpoch, changed.topicEpoch + 1)
    assert.ok(undone.correctionRevisions.thread_0! > changed.correctionRevisions.thread_0!)
    unchanged(() => owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'default', undo: true,
      expectedCorrectionRevision: undone.correctionRevisions.thread_0! }), /no longer be undone/)
    storage.close()
    storage = new MailRepository(path)
    owner = new PersonalWorkflow(storage, identity, () => {})
    assert.deepEqual(state(), undone)
    assert.deepEqual(state().noiseFeedback, exactLesson)
    assert.deepEqual(state(other.id), otherLearned)

    // A failed Forget preserves both the saved example and the active correction receipt.
    const beforeForget = owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'notNoise', source: current })
    rollback(() => owner.forgetNoiseFeedback({ accountId: account.id, revision: beforeForget.revision, threadId: 'thread_0' }))
    const afterFailedForget = owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'default', undo: true,
      expectedCorrectionRevision: beforeForget.correctionRevisions.thread_0! })
    assert.deepEqual(afterFailedForget.noiseFeedback, exactLesson)
    const correction = owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'notNoise', source: current })
    const forgotten = owner.forgetNoiseFeedback({ accountId: account.id, revision: correction.revision, threadId: 'thread_0' })
    assert.deepEqual(forgotten.state.noiseFeedback, [])
    assert.deepEqual(forgotten.state.corrections, correction.corrections)
    assert.ok(forgotten.state.correctionRevisions.thread_0! > correction.correctionRevisions.thread_0!)
    assert.equal(forgotten.state.topicEpoch, correction.topicEpoch + 1)
    unchanged(() => owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'noise', undo: true,
      expectedCorrectionRevision: forgotten.state.correctionRevisions.thread_0! }), /no longer be undone/)
    unchanged(() => owner.restoreNoiseFeedback({ accountId: other.id, token: forgotten.token }), /no longer be undone/)
    rollback(() => owner.restoreNoiseFeedback({ accountId: account.id, token: forgotten.token }))
    const restored = owner.restoreNoiseFeedback({ accountId: account.id, token: forgotten.token })
    assert.deepEqual(restored.noiseFeedback, correction.noiseFeedback)
    assert.deepEqual(restored.corrections, correction.corrections)
    assert.deepEqual(restored.correctionRevisions, forgotten.state.correctionRevisions)
    assert.equal(restored.topicEpoch, forgotten.state.topicEpoch + 1)
    unchanged(() => owner.restoreNoiseFeedback({ accountId: account.id, token: forgotten.token }), /no longer be undone/)
    unchanged(() => owner.forgetNoiseFeedback({ accountId: account.id, revision: restored.revision - 1 }), /settings changed/)

    // Reset all also invalidates a correction Undo whose default choice already removed learning.
    const reset = owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'default' })
    assert.deepEqual(reset.noiseFeedback, [])
    assert.equal(reset.corrections.thread_0, undefined)
    const resetAll = owner.forgetNoiseFeedback({ accountId: account.id, revision: reset.revision })
    assert.equal(resetAll.state.corrections.thread_0, undefined)
    assert.ok(resetAll.state.correctionRevisions.thread_0! > reset.correctionRevisions.thread_0!)
    assert.equal(resetAll.state.topicEpoch, reset.topicEpoch + 1)
    unchanged(() => owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'notNoise', undo: true,
      expectedCorrectionRevision: resetAll.state.correctionRevisions.thread_0! }), /no longer be undone/)
    assert.deepEqual(owner.restoreNoiseFeedback({ accountId: account.id, token: resetAll.token }).noiseFeedback, [])

    // Legacy/programmatic corrections without a supplied snapshot must never infer a lesson.
    const unsourced = owner.correct({ accountId: account.id, threadId: 'thread_1', classification: 'noise' })
    assert.deepEqual(unsourced.noiseFeedback, [])
    owner.correct({ accountId: account.id, threadId: 'thread_1', classification: 'notNoise', source: source('thread_1') })
    const seeded = owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'noise', source: current })
    const single = owner.forgetNoiseFeedback({ accountId: account.id, revision: seeded.revision, threadId: 'thread_1' })
    assert.deepEqual(single.state.noiseFeedback, seeded.noiseFeedback.filter((value) => value.source.threadId !== 'thread_1'))
    assert.deepEqual(single.state.corrections, seeded.corrections)
    assert.equal(single.state.correctionRevisions.thread_0, seeded.correctionRevisions.thread_0)
    assert.deepEqual(owner.restoreNoiseFeedback({ accountId: account.id, token: single.token }).noiseFeedback, seeded.noiseFeedback)
    const superseded = owner.forgetNoiseFeedback({ accountId: account.id, revision: state().revision })
    owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'noise', source: current })
    unchanged(() => owner.restoreNoiseFeedback({ accountId: account.id, token: superseded.token }), /no longer be undone/)
    const expiring = owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'notNoise', source: current })
    later(() => unchanged(() => owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'noise', undo: true,
      expectedCorrectionRevision: expiring.correctionRevisions.thread_0! }), /no longer be undone/))
    const expiredForget = owner.forgetNoiseFeedback({ accountId: account.id, revision: state().revision })
    later(() => unchanged(() => owner.restoreNoiseFeedback({ accountId: account.id, token: expiredForget.token }), /no longer be undone/))

    const final = owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'noise', source: current })
    const switched = owner.saveAutomation({ accountId: account.id, revision: final.revision,
      autoOrganize: false, topicOrganize: false, noiseSorting: true, autoCleanup: false })
    assert.equal(switched.noiseSorting, true)
    assert.equal(switched.autoOrganize, false)
    assert.equal(switched.topicOrganize, false)
    assert.equal(switched.topicEpoch, final.topicEpoch + 1)
    assert.deepEqual(switched.noiseFeedback, final.noiseFeedback)
    const preservedOther = state(other.id)
    storage.close()
    storage = new MailRepository(path)
    owner = new PersonalWorkflow(storage, identity, () => {})
    assert.deepEqual(state(), switched)
    assert.deepEqual(state(other.id), preservedOther)
    unchanged(() => owner.correct({ accountId: account.id, threadId: 'thread_0', classification: 'notNoise', undo: true,
      expectedCorrectionRevision: final.correctionRevisions.thread_0! }), /no longer be undone/)
    unchanged(() => owner.restoreNoiseFeedback({ accountId: account.id, token: expiredForget.token }), /no longer be undone/)
    const disabled = owner.saveAutomation({ accountId: account.id, revision: state().revision,
      autoOrganize: true, topicOrganize: true, noiseSorting: false, autoCleanup: false })
    assert.equal(disabled.noiseSorting, false)
    assert.equal(disabled.topicEpoch, switched.topicEpoch + 1)
    assert.deepEqual(disabled.noiseFeedback, final.noiseFeedback)
    storage.close()
    storage = new MailRepository(path)
    assert.deepEqual(state(), disabled)
    assert.deepEqual(state(other.id), preservedOther)
  } finally {
    storage.close()
  }
}

function checkNoiseMigration() {
  const path = join(directory, 'schema16.sqlite3')
  const storage = new MailRepository(path)
  const settings = [
    { id: 'all-off', autoOrganize: false, topicOrganize: false, effectiveNoise: false },
    { id: 'auto-only', autoOrganize: true, topicOrganize: false, effectiveNoise: false },
    { id: 'topic-only', autoOrganize: false, topicOrganize: true, effectiveNoise: false },
    { id: 'both', autoOrganize: true, topicOrganize: true, effectiveNoise: true },
    { id: 'explicit-off', autoOrganize: true, topicOrganize: true, noiseSorting: false, effectiveNoise: false },
    { id: 'explicit-on', autoOrganize: false, topicOrganize: false, noiseSorting: true, effectiveNoise: true }
  ]
  const expected = new Map<string, ReturnType<MailRepository['workflow']>>()
  for (const current of settings) {
    storage.setAccount({ id: current.id, email: `${current.id}@example.invalid`, name: current.id })
    const saved = storage.editWorkflow(current.id, 0, (value) => {
      value.autoOrganize = current.autoOrganize
      value.topicOrganize = current.topicOrganize
      value.noiseSorting = current.noiseSorting ?? false
      value.topicEpoch = 7
      value.topicSince = 123
      value.corrections = { same_thread: 'noise', another_thread: 'notNoise' }
      value.correctionRevisions = { same_thread: 1, another_thread: 1 }
      value.topics.same_thread = { split: 'noise', manual: false, noise: true, messageId: 'same_message' }
    })
    expected.set(current.id, { ...saved, noiseSorting: current.effectiveNoise, noiseFeedback: [] })
  }
  storage.setAccount({ id: 'fresh', email: 'fresh@example.invalid', name: 'No workflow row' })
  storage.close()
  const raw = new Database(path)
  for (const current of settings) {
    // Remove the new JSON fields as well as lowering user_version: these are actual old rows.
    raw.prepare(current.noiseSorting === undefined
      ? "UPDATE personal_workflow SET data=json_remove(data,'$.noiseSorting','$.noiseFeedback') WHERE account_id=?"
      : "UPDATE personal_workflow SET data=json_remove(data,'$.noiseFeedback') WHERE account_id=?").run(current.id)
    const data = JSON.parse((raw.prepare('SELECT data FROM personal_workflow WHERE account_id=?').get(current.id) as { data: string }).data) as Record<string, unknown>
    assert.equal('noiseFeedback' in data, false)
    assert.equal('noiseSorting' in data, current.noiseSorting !== undefined)
  }
  raw.pragma('user_version = 16')
  raw.close()
  let storedRows: unknown
  for (let open = 0; open < 2; open++) {
    const migrated = new MailRepository(path)
    try {
      for (const current of settings) assert.deepEqual(migrated.workflow(current.id), expected.get(current.id))
      assert.deepEqual(migrated.workflow('fresh'), defaultWorkflow())
      assert.deepEqual(migrated.workflow('not-stored'), defaultWorkflow())
    } finally {
      migrated.close()
    }
    const checked = new Database(path, { readonly: true })
    try {
      assert.equal(checked.pragma('user_version', { simple: true }), 21)
      const rows = checked.prepare('SELECT account_id,data FROM personal_workflow ORDER BY account_id').all() as { account_id: string; data: string }[]
      for (const row of rows) assert.deepEqual(JSON.parse(row.data), expected.get(row.account_id))
      if (open) assert.deepEqual(rows, storedRows)
      storedRows = rows
    } finally {
      checked.close()
    }
  }
}

async function run() {
  try {
    const threads: Thread[] = Array.from({ length: 2 }, (_, index) => ({
      id: `thread_${index}`,
      messages: [
        {
          id: `message_${index}`,
          threadId: `thread_${index}`,
          from: 'peer@example.invalid',
          to: account.email,
          subject: 'Boundary',
          date: index,
          labels: ['INBOX', 'STARRED'],
          text: 'unselected-before\nSelected İ 😀 e\u0301\n\nsecond <script> &lt; &\nunselected-after',
          html: '',
          attachments: [],
          rfcMessageId: `<message_${index}@example.invalid>`
        }
      ]
    }))
    repo.commit(account.id, threads, [], {
      cursor: '1',
      pageToken: null,
      lastSync: 1,
      windowSize: 400
    })
    const first = drafts().create({ accountId: account.id, mode: 'new' })
    let source = drafts().edit({
      accountId: account.id,
      id: first.id,
      revision: first.revision,
      fields: {
        ...first.fields,
        html: '<p>Stale rich body</p>',
        text: 'Hello {{recipient.firstName}}',
        format: 'plain'
      }
    })
    source = drafts().addFiles(
      { accountId: account.id, id: source.id, revision: source.revision },
      [
        {
          filename: 'harmless.txt',
          mimeType: 'text/plain',
          bytes: Buffer.from('Owned harmless file\n')
        }
      ]
    )
    const state = workflow().fromDraft({
      accountId: account.id,
      id: source.id,
      revision: source.revision,
      title: 'Private',
      kind: 'snippet'
    })
    const snippet = state.contents[0]!
    assert.match(snippet.html, /Hello/)
    assert.doesNotMatch(snippet.html, /Stale rich body/)
    let target = drafts().create({ accountId: account.id, mode: 'new' })
    target = drafts().edit({
      accountId: account.id,
      id: target.id,
      revision: target.revision,
      fields: {
        ...target.fields,
        to: 'edited@example.invalid',
        cc: 'copy@example.invalid',
        bcc: 'hidden@example.invalid',
        html: '<p>User edit</p>',
        text: 'User edit'
      }
    })
    const inserted = workflow().insert({
      accountId: account.id,
      id: target.id,
      revision: target.revision,
      contentId: snippet.id,
      variables: { 'recipient.firstName': 'İpek <literal>' }
    })
    assert.equal(inserted.fields.to, target.fields.to)
    assert.equal(inserted.fields.cc, target.fields.cc)
    assert.equal(inserted.fields.bcc, target.fields.bcc)
    assert.match(inserted.fields.html, /İpek &lt;literal&gt;/)
    assert.notEqual(inserted.fields.attachments[0]!.id, source.fields.attachments[0]!.id)
    const insertedFile = repo.draftFile(account.id, target.id, inserted.fields.attachments[0]!.id)!
    assert.equal(insertedFile.bytes.toString(), 'Owned harmless file\n')
    assert.throws(
      () =>
        workflow().insert({
          accountId: account.id,
          id: target.id,
          revision: target.revision,
          contentId: snippet.id,
          variables: {}
        }),
      /Draft changed/
    )
    workflow().select({
      accountId: account.id,
      revision: repo.workflow(account.id).revision,
      id: null
    })
    repo.deleteContent(account.id, snippet.id, repo.workflow(account.id).revision)
    assert.equal(
      repo.draftFile(account.id, target.id, insertedFile.metadata.id)?.bytes.toString(),
      'Owned harmless file\n'
    )
    // Durable signature provenance survives plain/rich edits and reopen; it never deletes user text.
    let signatureSource = drafts().create({ accountId: account.id, mode: 'new' })
    signatureSource = drafts().edit({
      accountId: account.id,
      id: signatureSource.id,
      revision: signatureSource.revision,
      fields: {
        ...signatureSource.fields,
        text: 'Footer',
        html: '<p><a href="https://example.invalid">Footer</a></p>'
      }
    })
    const signatureState = workflow().fromDraft({
      accountId: account.id,
      id: signatureSource.id,
      revision: signatureSource.revision,
      title: 'Personal footer',
      kind: 'signature'
    })
    const signature = signatureState.contents[0]!
    workflow().select({
      accountId: account.id,
      revision: signatureState.revision,
      id: signature.id
    })
    const signed = workflow().applySignature(
      drafts().create({ accountId: account.id, mode: 'new' })
    )
    assert.equal(signed.signatureContentId, signature.id)
    assert.throws(
      () =>
        workflow().insert({
          accountId: account.id,
          id: signed.id,
          revision: signed.revision,
          contentId: signature.id,
          variables: {}
        }),
      /already received/
    )
    const edited = drafts().edit({
      accountId: account.id,
      id: signed.id,
      revision: signed.revision,
      fields: {
        ...signed.fields,
        format: 'plain',
        text: 'My edited footer',
        to: 'peer@example.invalid'
      }
    })
    assert.equal(edited.signatureContentId, signature.id)
    repo.close()
    repo = new MailRepository(join(directory, 'mail.sqlite3'))
    assert.equal(repo.draft(account.id, signed.id).fields.text, 'My edited footer')
    assert.equal(repo.draft(account.id, signed.id).signatureContentId, signature.id)
    // Explicit quote replaces the full source before save; selected markup remains inert.
    const selection = 'Selected İ 😀 e\u0301\n\nsecond <script> &lt; &'
    const quoted = drafts().create(
      { accountId: account.id, mode: 'reply', threadId: 'thread_1', sourceMessageId: 'message_1' },
      selection
    )
    assert.equal(quoted.fields.html.match(/<blockquote>/g)?.length, 1)
    assert.doesNotMatch(quoted.fields.html, /unselected-before|unselected-after|<script>/)
    assert.equal(quoted.inReplyTo, '<message_1@example.invalid>')
    const parsed = await simpleParser(Buffer.from(await draftMime(quoted, repo), 'base64url'), {
      skipImageLinks: true
    })
    assert.match(parsed.text || '', /Selected İ 😀 é/)
    assert.match(parsed.html || '', /&lt;script&gt; &amp;lt; &amp;/)
    assert.doesNotMatch(parsed.text || '', /unselected-before|unselected-after/)
    assert.throws(() => workflow().contact({ accountId: 'other', address: 'peer@example.invalid' }))
    // A later correction in another window may return to the same value. Undo still belongs
    // to the original write, including after restart and after a reset to default.
    const correctionsPath = join(directory, 'corrections.sqlite3')
    let corrections = new MailRepository(correctionsPath)
    const otherAccount = { ...account, id: 'other', email: 'other@example.invalid' }
    for (const current of [account, otherAccount]) {
      corrections.setAccount(current)
      corrections.commit(current.id, threads, [], { cursor: '1', pageToken: null, lastSync: 1, windowSize: 400 })
    }
    const correctionsOwner = (id: string) => new PersonalWorkflow(corrections, () => id === account.id ? account : otherAccount, () => {})
    const firstCorrection = correctionsOwner(account.id).correct({ accountId: account.id, threadId: 'thread_0', classification: 'noise', expectedCorrectionRevision: 0 })
    const staleUndo = { accountId: account.id, threadId: 'thread_0', classification: 'default' as const,
      expectedCorrectionRevision: firstCorrection.correctionRevisions.thread_0! }
    correctionsOwner(account.id).correct({ accountId: account.id, threadId: 'thread_0', classification: 'important' })
    const latestCorrection = correctionsOwner(account.id).correct({ accountId: account.id, threadId: 'thread_0', classification: 'noise' })
    correctionsOwner(otherAccount.id).correct({ accountId: otherAccount.id, threadId: 'thread_0', classification: 'important' })
    corrections.close()
    corrections = new MailRepository(correctionsPath)
    assert.throws(() => correctionsOwner(account.id).correct(staleUndo), /sorted again/)
    assert.equal(corrections.workflow(account.id).corrections.thread_0, 'noise')
    const reset = correctionsOwner(account.id).correct({ ...staleUndo, expectedCorrectionRevision: latestCorrection.correctionRevisions.thread_0! })
    assert.equal(reset.corrections.thread_0, undefined)
    corrections.close()
    corrections = new MailRepository(correctionsPath)
    assert.equal(corrections.workflow(account.id).correctionRevisions.thread_0, reset.correctionRevisions.thread_0)
    assert.throws(() => correctionsOwner(account.id).correct({ accountId: account.id, threadId: 'thread_0', classification: 'noise', expectedCorrectionRevision: 0 }), /sorted again/)
    assert.equal(corrections.workflow(otherAccount.id).corrections.thread_0, 'important')
    corrections.close()
    checkNoiseLearning(threads)
    checkNoiseMigration()
    // Schema 14 caches lose the default "Starred inbox" split only while it is exactly as created;
    // a copy the user changed and the splits they made stay, once, however often it opens.
    const legacyPath = join(directory, 'legacy.sqlite3')
    const legacy = new MailRepository(legacyPath)
    const old: Split = {
      id: 'starred',
      name: 'Starred inbox',
      kind: 'custom',
      from: '',
      subject: '',
      labels: ['STARRED'],
      attachment: false,
      active: true,
      hidden: false
    }
    const stored: Record<string, Split[]> = {
      untouched: [...defaultWorkflow().splits, old, { ...old, id: 'mine', name: 'Clients', labels: ['Label_7'] }],
      renamed: [...defaultWorkflow().splits, { ...old, name: 'Starred' }],
      narrowed: [{ ...old, from: 'peer@example.invalid' }],
      relabelled: [{ ...old, labels: ['STARRED', 'Label_7'] }],
      hidden: [{ ...old, hidden: true }]
    }
    for (const [id, splits] of Object.entries(stored)) {
      legacy.setAccount({ id, email: `${id}@example.invalid`, name: id })
      legacy.editWorkflow(id, 0, (state) => {
        state.splits = splits
        if (id === 'untouched') {
          state.autoOrganize = true
          state.topicOrganize = true
          state.corrections = { old_noise: 'noise', old_not_noise: 'notNoise' }
          state.topics.old_noise = { split: 'noise', manual: false, noise: true, messageId: 'old_message' }
        }
      })
    }
    legacy.close()
    const raw = new Database(legacyPath)
    raw.prepare("UPDATE personal_workflow SET data=json_remove(data,'$.noiseSorting','$.noiseFeedback')").run()
    raw.pragma('user_version = 14')
    raw.close()
    for (let open = 0; open < 2; open++) new MailRepository(legacyPath).close()
    const migrated = new MailRepository(legacyPath)
    assert.deepEqual(
      migrated.workflow('untouched').splits.map((split) => split.id),
      ['important', 'other', 'noise', 'mine']
    )
    assert.equal(migrated.workflow('untouched').revision, 2)
    assert.equal(migrated.workflow('untouched').noiseSorting, true)
    assert.deepEqual(migrated.workflow('untouched').noiseFeedback, [])
    assert.deepEqual(migrated.workflow('untouched').corrections, { old_noise: 'noise', old_not_noise: 'notNoise' })
    assert.deepEqual(migrated.workflow('untouched').topics, {
      old_noise: { split: 'noise', manual: false, noise: true, messageId: 'old_message' }
    })
    for (const id of ['renamed', 'narrowed', 'relabelled', 'hidden']) {
      assert.deepEqual(migrated.workflow(id).splits.filter((split) => split.kind !== 'noise'), stored[id]!.filter((split) => split.kind !== 'noise'))
      assert.equal(migrated.workflow(id).splits.filter((split) => split.kind === 'noise').length, 1)
      assert.equal(migrated.workflow(id).revision, stored[id]!.some((split) => split.kind === 'noise') ? 1 : 2)
    }
    // An account with nothing stored starts with Important, Other and Noise.
    assert.deepEqual(
      migrated.workflow('fresh').splits.map((split) => split.id),
      ['important', 'other', 'noise']
    )
    migrated.close()
    const version = new Database(legacyPath, { readonly: true })
    assert.equal(version.pragma('user_version', { simple: true }), 21)
    version.close()
    // A full schema-15 workflow, including a custom split called noise, keeps every user split.
    // The built-in gets a free ID exactly once and preserves the prior effective Noise setting.
    const noisePath = join(directory, 'before-noise.sqlite3')
    const beforeNoise = new MailRepository(noisePath)
    beforeNoise.setAccount(account)
    const existingSplits: Split[] = [
      ...defaultWorkflow().splits.filter((split) => split.kind !== 'noise'),
      ...Array.from({ length: 28 }, (_, index): Split => ({
        ...old, id: index ? `custom-${index}` : 'noise', name: `Custom ${index}`, labels: []
      }))
    ]
    beforeNoise.editWorkflow(account.id, 0, (state) => {
      state.splits = existingSplits
      state.autoOrganize = true
      state.topicOrganize = true
      state.corrections.thread_0 = 'important'
      state.topics.thread_0 = { split: 'noise', manual: true }
    })
    beforeNoise.close()
    const schema15 = new Database(noisePath)
    schema15.prepare("UPDATE personal_workflow SET data=json_remove(data,'$.correctionRevisions','$.noiseSorting','$.noiseFeedback') WHERE account_id=?").run(account.id)
    schema15.pragma('user_version = 15')
    schema15.close()
    for (let open = 0; open < 2; open++) {
      const upgraded = new MailRepository(noisePath)
      const state = upgraded.workflow(account.id)
      assert.deepEqual(state.splits.slice(0, 30), existingSplits)
      assert.equal(state.splits.length, 31)
      assert.deepEqual(state.splits[30], { ...defaultWorkflow().splits[2], id: 'noise-2' })
      assert.equal(state.revision, 2)
      assert.equal(state.autoOrganize, true)
      assert.equal(state.topicOrganize, true)
      assert.equal(state.noiseSorting, true)
      assert.deepEqual(state.noiseFeedback, [])
      assert.deepEqual(state.corrections, { thread_0: 'important' })
      assert.deepEqual(state.correctionRevisions, {})
      assert.deepEqual(state.topics, { thread_0: { split: 'noise', manual: true } })
      assert.deepEqual(upgraded.workflow('another-account').corrections, {})
      upgraded.close()
    }
    // The Starred tab lists every cached starred conversation, past the 400 a projection holds:
    // the 401 the old split showed from the inbox, those archived since, none in Trash. Trash
    // keeps its newest 400.
    const manyPath = join(directory, 'many.sqlite3')
    const many = new MailRepository(manyPath)
    many.setAccount(account)
    const conversation = (id: string, date: number, labels: string[]): Thread => ({
      id,
      messages: [
        {
          id: `${id}_message`,
          threadId: id,
          from: 'peer@example.invalid',
          to: account.email,
          subject: id,
          date,
          labels,
          text: '',
          html: '',
          attachments: []
        }
      ]
    })
    const inboxStarred = Array.from({ length: MAX_THREADS + 1 }, (_, index) =>
      conversation(`starred_${index}`, 1000 + index, ['INBOX', 'STARRED'])
    )
    const trashed = Array.from({ length: MAX_THREADS + 1 }, (_, index) =>
      conversation(`trashed_${index}`, 5000 + index, ['TRASH'])
    )
    many.commit(
      account.id,
      [
        ...inboxStarred,
        conversation('archived_starred', 3000, ['STARRED']),
        conversation('trashed_starred', 4000, ['TRASH', 'STARRED']),
        ...trashed
      ],
      [],
      { cursor: '1', pageToken: null, lastSync: 1, windowSize: MAX_THREADS }
    )
    // A page at a time, with no cap: every starred conversation is there to page through.
    assert.equal(many.mailbox(account.id, 'STARRED').length, 100)
    assert.equal(many.mailboxCount(account.id, 'STARRED'), MAX_THREADS + 2)
    const starred = many.mailbox(account.id, 'STARRED', { limit: 1000 })
    assert.equal(starred.length, MAX_THREADS + 2)
    assert.equal(starred[0]!.id, 'archived_starred')
    assert.equal(starred.at(-1)!.id, 'starred_0')
    assert.ok(!starred.some((row) => row.id === 'trashed_starred'))
    many.editWorkflow(account.id, 0, (state) => {
      state.splits.push(old)
    })
    const view = new PersonalWorkflow(many, own, () => {}).view(account.id)
    assert.equal(view.splits.find((split) => split.id === 'starred')!.count, MAX_THREADS + 1)
    assert.equal(many.mailbox(account.id, 'TRASH', { limit: 1000 }).length, MAX_THREADS + 2)
    // An owner that keeps its matches between views gives what a new one works out, after every kind
    // of change a split can see, and reads only the facts of what changed.
    const kept = new PersonalWorkflow(many, own, () => {})
    let asked: string[] = []
    const facts = many.facts.bind(many)
    const same = (why: string, options: Parameters<PersonalWorkflow['view']>[1] = {}) => {
      asked = []
      many.facts = (accountId, ids) => (asked.push(...ids), facts(accountId, ids))
      const value = kept.view(account.id, options)
      many.facts = facts
      assert.deepEqual(value, new PersonalWorkflow(many, own, () => {}).view(account.id, options), why)
      return value.splits.find((split) => split.id === 'starred')?.count
    }
    const next = { cursor: '1', pageToken: null, lastSync: 1, windowSize: MAX_THREADS }
    assert.equal(same('first view'), MAX_THREADS + 1)
    assert.equal(asked.length, MAX_THREADS + 1)
    same('nothing changed')
    assert.deepEqual(asked, [])
    many.commit(account.id, [conversation('starred_3', 1003, ['INBOX']), conversation('new', 9000, ['INBOX', 'STARRED', 'UNREAD'])], ['starred_4'], next)
    assert.equal(same('a star removed, new mail and a removal'), MAX_THREADS)
    assert.deepEqual(asked.sort(), ['new', 'starred_3'])
    assert.equal(same('a snoozed conversation', { hidden: ['new'] }), MAX_THREADS - 1)
    many.commit(account.id, [conversation('starred_5', 1005, ['STARRED'])], [], next)
    assert.equal(same('archived'), MAX_THREADS - 1)
    many.commit(account.id, [conversation('starred_5', 1005, ['INBOX', 'STARRED'])], [], next)
    assert.equal(same('back in the Inbox'), MAX_THREADS)
    const revision = () => many.workflow(account.id).revision
    many.editWorkflow(account.id, revision(), (state) => {
      state.splits.find((split) => split.id === 'starred')!.active = false
    })
    assert.equal(same('a split turned off'), undefined)
    many.editWorkflow(account.id, revision(), (state) => {
      state.splits.find((split) => split.id === 'starred')!.active = true
      state.corrections['new'] = 'important'
    })
    assert.equal(same('a split back on and a correction'), MAX_THREADS)
    many.close()
    console.log(
      'Workflow native checks passed: snippet insert preserves edits and file bytes, stale insert rejection, signature provenance, inert selected quote MIME, correction Undo revision/restart/account boundaries, immutable Noise learning with atomic SQLite rollback and Forget/Undo, schema 17 switch migration/reopen, Noise and Starred migrations, and a Starred view past 400.'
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

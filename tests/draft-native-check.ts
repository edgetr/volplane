import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { MailRepository } from '../src/data/repository'
import { Drafts, draftMime } from '../src/main/mail/drafts'
import type { Gmail } from '../src/main/mail/gmail'
import { AppError, GmailMutationRejected, GmailNotFound, GmailNotSubmitted } from '../src/main/errors'
import type { Draft } from '../src/shared/drafts'

const directory = mkdtempSync(join(tmpdir(), 'volplane-draft-boundaries-')),
  path = join(directory, 'mail.sqlite3')
let repo = new MailRepository(path)
const account = { id: 'account', email: 'owner@example.invalid', name: 'Storage boundary' }
repo.setAccount(account)
let remote: { id: string; message: { id: string; threadId: string; raw: string } } | null = null
let count = 0,
  held: Promise<void> | null = null,
  started: () => void = () => {},
  lose = false,
  // The upload ends before Gmail has the whole draft.
  cut = false
// Holds a delete before Gmail applies it, as a crash at that point would.
let deleteGate: Promise<void> | null = null,
  deleteStarted: () => void = () => {},
  deletes = 0
// A write Gmail refuses with this status (nothing changes there), and one whose request never
// arrives (nothing changes there either, but nothing says so).
let refuse: number | null = null,
  drop = false
const provider = {
  profile: async () => ({ emailAddress: account.email }),
  createDraft: async (raw: string) => {
    if (refuse) throw new GmailMutationRejected(refuse)
    if (drop) throw new AppError('uncertain', 'Supplemental request never arrived.')
    count++
    const rewritten = Buffer.from(raw, 'base64url')
      .toString('utf8')
      .replace(/^Message-ID:.*$/m, 'Message-ID: <provider-rewritten@example.invalid>\r')
    remote = {
      id: 'remote_draft',
      message: {
        id: 'contained_' + count,
        threadId: 'thread',
        raw: Buffer.from(rewritten).toString('base64url')
      }
    }
    started()
    if (held) await held
    if (lose) throw new AppError('uncertain', 'Supplemental lost response.')
    return remote
  },
  updateDraft: async (id: string, raw: string) => {
    if (cut) throw new GmailNotSubmitted()
    if (refuse) throw new GmailMutationRejected(refuse)
    count++
    remote = { id, message: { id: 'contained_' + count, threadId: 'thread', raw } }
    started()
    if (held) await held
    if (lose) throw new AppError('uncertain', 'Supplemental lost response.')
    return remote
  },
  getDraft: async () => {
    started()
    if (held) await held
    if (!remote) throw new GmailNotFound('message')
    return remote
  },
  listDrafts: async () => ({ drafts: remote ? [{ id: remote.id }] : [] }),
  deleteDraft: async () => {
    if (refuse) throw new GmailMutationRejected(refuse)
    deleteStarted()
    if (deleteGate) await deleteGate
    deletes++
    remote = null
    started()
    if (held) await held
    if (lose) throw new AppError('uncertain', 'Supplemental lost response.')
  }
} as unknown as Gmail
const owner = () =>
  new Drafts(
    repo,
    (id) => {
      if (id !== account.id) throw new AppError('unauthorized', 'Wrong test account.')
      return account
    },
    () => provider,
    (task) => task(new AbortController().signal),
    () => {}
  )
const edit = (draft: Draft, text: string) =>
  owner().edit({
    accountId: account.id,
    id: draft.id,
    revision: draft.revision,
    fields: { ...draft.fields, text, html: '<p>' + text + '</p>', to: 'peer@example.invalid' }
  })
async function race(task: () => Promise<unknown>, mutation: () => void) {
  let release: () => void = () => {},
    begin: () => void = () => {}
  held = new Promise((resolve) => (release = resolve))
  const didStart = new Promise<void>((resolve) => (begin = resolve))
  started = begin
  const promise = task()
  await didStart
  mutation()
  held = null
  release()
  await promise
  started = () => {}
}
async function run() {
  try {
    const source = (id: string, from: string, date: number, labels: string[] = []) => ({
      id,
      threadId: 'focus_thread',
      from,
      to: account.email,
      subject: 'Focused source',
      date,
      labels,
      text: id,
      html: '<p>' + id + '</p>',
      attachments: [],
      rfcMessageId: '<' + id + '@example.invalid>'
    })
    repo.commit(
      account.id,
      [
        {
          id: 'focus_thread',
          messages: [
            source('older_source', 'older@example.invalid', 1),
            source('latest_source', 'latest@example.invalid', 2),
            source('unsent_source', 'unsent@example.invalid', 3, ['DRAFT'])
          ]
        },
        {
          id: 'other_thread',
          messages: [
            { ...source('foreign_source', 'foreign@example.invalid', 1), threadId: 'other_thread' }
          ]
        }
      ],
      [],
      { cursor: '1', pageToken: null, lastSync: 1, windowSize: 20 }
    )
    const focused = owner().create({
      accountId: account.id,
      mode: 'reply',
      threadId: 'focus_thread',
      sourceMessageId: 'older_source'
    })
    assert.equal(focused.fields.to, 'older@example.invalid')
    assert.equal(focused.inReplyTo, '<older_source@example.invalid>')
    assert.equal(focused.sourceMessageId, 'older_source')
    // A routed reply uses its explicit source snapshot despite colliding provider IDs in the
    // destination. The destination owns fresh local draft/file IDs and only RFC reply headers.
    const personal = { id: 'personal', email: 'personal@example.invalid', name: 'Personal' }
    repo.setAccount(personal)
    repo.cacheSearch(personal.id, [{ id: 'focus_thread', messages: [{ ...source('older_source', 'wrong@example.invalid', 1), to: personal.email }] }], repo.revision())
    const routedOwner = new Drafts(repo, (id) => {
      const value = repo.account(id)
      if (!value) throw new Error('No account')
      return value
    }, () => provider, (task) => task(new AbortController().signal), () => {})
    const route = { account, thread: repo.thread(account.id, 'focus_thread')! }
    const routed = routedOwner.create({ accountId: personal.id, mode: 'reply', threadId: 'focus_thread', sourceMessageId: 'older_source' }, 'Selected quote', route)
    assert.equal(routed.fields.from, personal.email)
    assert.equal(routed.fields.to, 'older@example.invalid')
    assert.equal(routed.inReplyTo, '<older_source@example.invalid>')
    assert.equal(routed.threadId, null)
    assert.equal(routed.sourceThreadId, null)
    assert.equal(routed.sourceMessageId, null)
    assert.equal(routed.fields.text, '\n\n> Selected quote')
    const copied = routedOwner.addFiles({ accountId: personal.id, id: routed.id, revision: routed.revision }, [{ filename: 'source.txt', mimeType: 'text/plain', bytes: Buffer.from('source bytes') }])
    const file = copied.fields.attachments[0]!
    assert.equal(repo.draftFile(personal.id, copied.id, file.id)!.bytes.toString(), 'source bytes')
    assert.equal(repo.draftFile(account.id, copied.id, file.id), null)
    const moved = routedOwner.copy(copied, account.id, [{ filename: file.filename, mimeType: file.mimeType, bytes: repo.draftFile(personal.id, copied.id, file.id)!.bytes }])
    assert.equal(moved.fields.from, account.email)
    assert.notEqual(moved.id, copied.id)
    assert.notEqual(moved.fields.attachments[0]!.id, file.id)
    assert.equal(moved.threadId, null)
    assert.equal(moved.sourceThreadId, null)
    assert.equal(moved.inReplyTo, copied.inReplyTo)
    assert.equal(moved.providerDraftId, null)
    assert.equal(repo.draftFile(account.id, moved.id, moved.fields.attachments[0]!.id)!.bytes.toString(), 'source bytes')
    assert.equal(repo.draftFile(personal.id, copied.id, file.id)!.bytes.toString(), 'source bytes')
    // A quote main gives (a Volplane AI card's) goes in exactly as given, quoted lines included;
    // an empty one quotes nothing.
    const quoted = owner().create(
      { accountId: account.id, mode: 'forward', threadId: 'focus_thread', sourceMessageId: 'older_source' },
      'Older wrote:\n> SECRET-QUOTE <b>\nThanks'
    )
    assert.equal(quoted.fields.text, '\n\n> Older wrote:\n> > SECRET-QUOTE <b>\n> Thanks')
    assert.match(
      quoted.fields.html,
      /^<p><\/p><blockquote><p>Older wrote:<br ?\/?>&gt; SECRET-QUOTE &lt;b&gt;<br ?\/?>Thanks<\/p><\/blockquote>$/
    )
    const unquoted = owner().create(
      { accountId: account.id, mode: 'reply', threadId: 'focus_thread', sourceMessageId: 'older_source' },
      ''
    )
    assert.equal(unquoted.fields.text, '')
    assert.equal(unquoted.fields.html, '<p></p>')
    for (const sourceMessageId of ['foreign_source', 'unsent_source', 'missing_source'])
      assert.throws(() =>
        owner().create({
          accountId: account.id,
          mode: 'reply',
          threadId: 'focus_thread',
          sourceMessageId
        })
      )
    assert.throws(() =>
      owner().create({
        accountId: 'other_account',
        mode: 'reply',
        threadId: 'focus_thread',
        sourceMessageId: 'older_source'
      })
    )
    let draft = owner().create({ accountId: account.id, mode: 'new' })
    draft = edit(draft, 'Unicode Süren 📨')
    draft = owner().addFiles({ accountId: account.id, id: draft.id, revision: draft.revision }, [
      {
        filename: 'actual-bytes.txt',
        mimeType: 'text/plain',
        bytes: Buffer.from('durable bytes\0🙂')
      }
    ])
    const acknowledged = structuredClone(draft),
      bytes = repo.draftFile(account.id, draft.id, draft.fields.attachments[0]!.id)!.bytes
    repo.close()
    repo = new MailRepository(path)
    assert.deepEqual(repo.draft(account.id, draft.id), acknowledged)
    assert.deepEqual(
      repo.draftFile(account.id, draft.id, draft.fields.attachments[0]!.id)!.bytes,
      bytes
    )
    assert.throws(() => repo.draft('other', draft.id))
    const stale = owner().edit({
      accountId: account.id,
      id: draft.id,
      revision: 0,
      fields: { ...draft.fields, text: 'stale window' }
    })
    assert.equal(stale.fields.text, 'Unicode Süren 📨')
    assert.equal(stale.recoveries.at(-1)!.fields.text, 'stale window')
    assert.equal(stale.state, 'conflict')
    draft = owner().resolve({
      accountId: account.id,
      id: draft.id,
      revision: stale.revision,
      version: stale.version
    })
    const uploadRevision = draft.revision
    await race(
      () => owner().upload(account.id, draft.id),
      () => {
        draft = edit(repo.draft(account.id, draft.id), 'acknowledged during create')
      }
    )
    draft = repo.draft(account.id, draft.id)
    assert.equal(draft.fields.text, 'acknowledged during create')
    assert.equal(draft.syncedRevision, uploadRevision)
    assert.equal(draft.state, 'local')
    assert.equal(count, 1)
    await owner().upload(account.id, draft.id)
    await race(
      () => owner().check(account.id, draft.id),
      () => {
        draft = edit(repo.draft(account.id, draft.id), 'acknowledged during check')
      }
    )
    draft = repo.draft(account.id, draft.id)
    assert.equal(draft.fields.text, 'acknowledged during check')
    const v2 = {
      ...draft,
      fields: { ...draft.fields, text: 'remote V2', html: '<p>remote V2</p>' }
    }
    remote!.message.raw = await draftMime(v2, repo)
    remote!.message.id = 'remote_V2'
    const observedV2 = await owner().check(account.id, draft.id)
    remote!.message.raw = await draftMime(
      { ...v2, fields: { ...v2.fields, text: 'remote V3', html: '<p>remote V3</p>' } },
      repo
    )
    remote!.message.id = 'remote_V3'
    const observedV3 = await owner().check(account.id, draft.id)
    assert.equal(observedV3.fields.text, 'acknowledged during check')
    assert.ok(observedV3.recoveries.some((r) => r.fields.text.trim() === 'remote V2'))
    assert.ok(observedV3.recoveries.some((r) => r.fields.text.trim() === 'remote V3'))
    assert.ok(observedV3.recoveries.filter((r) => r.kind === 'gmail').every((r) => !!r.raw))
    assert.throws(() =>
      owner().resolve({
        accountId: account.id,
        id: draft.id,
        revision: observedV2.revision,
        version: observedV2.version
      })
    )
    draft = owner().resolve({
      accountId: account.id,
      id: draft.id,
      revision: observedV3.revision,
      version: observedV3.version
    })
    await owner().upload(account.id, draft.id)
    const beforeDiscard = repo.draft(account.id, draft.id)
    await assert.rejects(
      race(
        () =>
          owner().discard({
            accountId: account.id,
            id: draft.id,
            revision: beforeDiscard.revision
          }),
        () => {
          draft = edit(repo.draft(account.id, draft.id), 'edit during discard preflight')
        }
      )
    )
    assert.equal(repo.draft(account.id, draft.id).fields.text, 'edit during discard preflight')
    draft = repo.draft(account.id, draft.id)
    // Each Save to Gmail keeps only the Gmail copy it replaces, with that copy's attachments:
    // the one before goes, files and all, so a draft saved often doesn't grow with every save.
    const kept = () => repo.draft(account.id, draft.id).recoveries.filter((value) => value.kind === 'baseline')
    const earlier = kept().flatMap((value) => value.fields.attachments.map((file) => file.id))
    assert.ok(earlier.length, 'The copy an earlier save replaced holds its attachment')
    await owner().upload(account.id, draft.id)
    assert.equal(kept().length, 1)
    assert.ok(kept()[0]!.fields.attachments.every((file) => repo.draftFile(account.id, draft.id, file.id)))
    assert.ok(earlier.every((fileId) => !repo.draftFile(account.id, draft.id, fileId)), 'Its files went with it')
    assert.ok(repo.draft(account.id, draft.id).fields.attachments.every((file) => repo.draftFile(account.id, draft.id, file.id)))
    lose = true
    await owner().upload(account.id, draft.id)
    assert.equal(repo.draft(account.id, draft.id).state, 'uncertain')
    lose = false
    await owner().check(account.id, draft.id)
    assert.equal(repo.draft(account.id, draft.id).state, 'synced')
    // An upload cut off before Gmail had the whole draft changed nothing there: an error to save
    // again, never an uncertain result to check.
    cut = true
    await owner().upload(account.id, draft.id)
    cut = false
    assert.equal(repo.draft(account.id, draft.id).state, 'error')
    assert.equal(repo.draft(account.id, draft.id).pending, null)
    await owner().upload(account.id, draft.id)
    assert.equal(repo.draft(account.id, draft.id).state, 'synced')
    draft = repo.draft(account.id, draft.id)
    lose = true
    await owner().discard({ accountId: account.id, id: draft.id, revision: draft.revision })
    lose = false
    assert.equal(repo.draft(account.id, draft.id).state, 'uncertain')
    await owner().check(account.id, draft.id)
    assert.equal(repo.draft(account.id, draft.id).state, 'discarded')
    assert.throws(() => edit(draft, 'cannot resurrect discarded'))
    assert.throws(() =>
      owner().addFiles({ accountId: account.id, id: draft.id, revision: draft.revision }, [
        { filename: 'late', mimeType: 'text/plain', bytes: Buffer.from('late') }
      ])
    )
    let interrupted = owner().create({ accountId: account.id, mode: 'new' })
    interrupted = edit(interrupted, 'interrupted create')
    lose = true
    await owner().upload(account.id, interrupted.id)
    lose = false
    interrupted = edit(repo.draft(account.id, interrupted.id), 'latest local after uncertain')
    const sameIdentity = {
      ...interrupted,
      fields: {
        ...interrupted.fields,
        text: 'remote content diverged',
        html: '<p>remote content diverged</p>'
      }
    }
    remote!.message.raw = await draftMime(sameIdentity, repo)
    const checked = await owner().check(account.id, interrupted.id)
    assert.equal(checked.state, 'conflict')
    assert.equal(checked.fields.text, 'latest local after uncertain')
    assert.ok(checked.recoveries.some((r) => r.fields.text.trim() === 'remote content diverged'))
    const db = new Database(path)
    db.exec(
      "CREATE TRIGGER isolated_draft_save_fault BEFORE UPDATE ON drafts BEGIN SELECT RAISE(ABORT,'supplemental IO failure'); END;"
    )
    assert.throws(() => edit(checked, 'unacknowledged failed edit'))
    assert.equal(repo.draft(account.id, checked.id).fields.text, 'latest local after uncertain')
    db.exec('DROP TRIGGER isolated_draft_save_fault')
    db.close()
    // One owner, as in the app, so upload and discard share the per-draft lane.
    const lanes = owner()
    // A discard that lands after the upload read its snapshot (here while it builds the
    // attachment MIME) wins: the upload stops before Gmail is called.
    let queued = edit(owner().create({ accountId: account.id, mode: 'new' }), 'queued upload')
    queued = owner().addFiles({ accountId: account.id, id: queued.id, revision: queued.revision }, [
      { filename: 'queued.txt', mimeType: 'text/plain', bytes: Buffer.from('queued') }
    ])
    const readFile = repo.draftFile.bind(repo)
    let tombstone: Promise<Draft> | null = null
    repo.draftFile = (accountId, id, fileId) => {
      tombstone ??= lanes.discard({ accountId, id, revision: queued.revision })
      return readFile(accountId, id, fileId)
    }
    const writesBeforeQueued = count
    const queuedUpload = lanes.upload(account.id, queued.id)
    assert.equal((await queuedUpload).state, 'discarded')
    repo.draftFile = readFile
    assert.equal((await tombstone!).state, 'discarded')
    const afterQueued = repo.draft(account.id, queued.id)
    assert.equal(afterQueued.state, 'discarded')
    assert.equal(afterQueued.providerDraftId, null)
    assert.equal(afterQueued.pending, null)
    assert.equal(count, writesBeforeQueued)
    assert.ok(!lanes.list(account.id).some((value) => value.id === queued.id))
    assert.throws(() => repo.saveDraft({ ...afterQueued, state: 'local' }))
    // A discard during an in-flight create waits for it, then deletes the Gmail draft it made.
    const flying = edit(owner().create({ accountId: account.id, mode: 'new' }), 'in-flight create')
    let releaseCreate: () => void = () => {}
    const createEntered = new Promise<void>((resolve) => (started = resolve))
    held = new Promise((resolve) => (releaseCreate = resolve))
    const flyingUpload = lanes.upload(account.id, flying.id)
    await createEntered
    started = () => {}
    assert.equal(repo.draft(account.id, flying.id).state, 'uploading')
    const flyingDiscard = lanes.discard({
      accountId: account.id,
      id: flying.id,
      revision: flying.revision
    })
    held = null
    releaseCreate()
    await flyingUpload
    assert.equal((await flyingDiscard).state, 'discarded')
    assert.equal(repo.draft(account.id, flying.id).state, 'discarded')
    assert.equal(remote, null)
    const deletesAfterFlying = deletes
    assert.equal(
      (await lanes.discard({ accountId: account.id, id: flying.id, revision: flying.revision }))
        .state,
      'discarded'
    )
    assert.equal(deletes, deletesAfterFlying)
    // Supplemental: a tombstone written by another owner while Gmail creates the draft
    // (a stale-window edit first moved it to conflict) removes the draft the upload made.
    const orphan = edit(owner().create({ accountId: account.id, mode: 'new' }), 'orphaned create')
    let releaseOrphan: () => void = () => {}
    const orphanEntered = new Promise<void>((resolve) => (started = resolve))
    held = new Promise((resolve) => (releaseOrphan = resolve))
    const orphanUpload = lanes.upload(account.id, orphan.id)
    await orphanEntered
    started = () => {}
    owner().edit({
      accountId: account.id,
      id: orphan.id,
      revision: orphan.revision - 1,
      fields: { ...orphan.fields, text: 'stale window during create' }
    })
    await owner().discard({ accountId: account.id, id: orphan.id, revision: orphan.revision })
    const deletesBeforeOrphan = deletes
    held = null
    releaseOrphan()
    assert.equal((await orphanUpload).state, 'discarded')
    const afterOrphan = repo.draft(account.id, orphan.id)
    assert.equal(afterOrphan.state, 'discarded')
    assert.equal(afterOrphan.pending, null)
    assert.equal(remote, null)
    assert.equal(deletes, deletesBeforeOrphan + 1)
    // A crash before Gmail receives the delete recovers as uncertain; Check finishes the discard.
    const crashed = edit(owner().create({ accountId: account.id, mode: 'new' }), 'crash in discard')
    await owner().upload(account.id, crashed.id)
    const synced = repo.draft(account.id, crashed.id)
    assert.equal(synced.state, 'synced')
    const deleteEntered = new Promise<void>((resolve) => (deleteStarted = resolve))
    deleteGate = new Promise(() => {})
    void owner()
      .discard({ accountId: account.id, id: crashed.id, revision: synced.revision })
      .catch(() => {})
    await deleteEntered
    deleteGate = null
    deleteStarted = () => {}
    repo.close()
    repo = new MailRepository(path)
    repo.recoverDrafts(account.id)
    assert.equal(repo.draft(account.id, crashed.id).state, 'uncertain')
    assert.ok(remote)
    const finished = await owner().check(account.id, crashed.id)
    assert.equal(finished.state, 'discarded')
    assert.equal(finished.pending, null)
    assert.equal(remote, null)
    assert.ok(!repo.drafts(account.id).some((value) => value.id === crashed.id))
    // Gmail's own drafts join Drafts once each; Trash's and Volplane's own are never adopted; one
    // Gmail no longer has leaves the list unless it was edited here.
    const mime = (subject: string, extra = '') =>
      Buffer.from(
        `From: Owner <${account.email}>\r\nTo: friend@example.invalid\r\nSubject: ${subject}\r\n${extra}Message-ID: <${subject.replace(/\W/g, '')}@example.invalid>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nWritten in ${subject}.\r\n`
      ).toString('base64url')
    const gmailDrafts = new Map<string, { id: string; message: { id: string; threadId: string; raw: string; labelIds: string[] } }>([
      ['web1', { id: 'web1', message: { id: 'wm1', threadId: 'wt1', raw: mime('Web draft'), labelIds: ['DRAFT'] } }],
      ['web2', { id: 'web2', message: { id: 'wm2', threadId: 'wt2', raw: mime('Phone reply', 'In-Reply-To: <orig@example.invalid>\r\n'), labelIds: ['DRAFT'] } }],
      // Gmail writes older drafts' IDs as `s:` and digits.
      ['s:11762053156145956027', { id: 's:11762053156145956027', message: { id: 'wm6', threadId: 'wt6', raw: mime('Older web draft'), labelIds: ['DRAFT'] } }],
      ['trashed', { id: 'trashed', message: { id: 'wm3', threadId: 'wt3', raw: mime('Trashed draft'), labelIds: ['DRAFT', 'TRASH'] } }],
      ['own', { id: 'own', message: { id: 'wm4', threadId: 'wt4', raw: mime('Own draft', 'X-Volplane-Draft-ID: 00000000-0000-4000-8000-000000000000\r\n'), labelIds: ['DRAFT'] } }]
    ])
    let duringGet: ((id: string) => Promise<void>) | null = null
    const adopting = {
      profile: async () => ({ emailAddress: account.email }),
      listDrafts: async () => ({ drafts: [...gmailDrafts.keys()].map((id) => ({ id })) }),
      getDraft: async (id: string) => {
        await duringGet?.(id)
        const found = gmailDrafts.get(id)
        if (!found) throw new GmailNotFound('message')
        return found
      }
    } as unknown as Gmail
    const adopter = new Drafts(repo, () => account, () => adopting, (task) => task(new AbortController().signal), () => {})
    const subjects = (list: Draft[]) => list.filter((value) => value.providerDraftId?.startsWith('web')).map((value) => value.fields.subject).sort()
    // The older ID is adopted too.
    const olderAdopted = async () => (await adopter.adoptGmail(account.id)).some((value) => value.providerDraftId === 's:11762053156145956027' && value.fields.subject === 'Older web draft')
    // Two requests at once share one adoption: no draft is adopted twice.
    const [first, second] = await Promise.all([adopter.adoptGmail(account.id), adopter.adoptGmail(account.id)])
    assert.deepEqual(subjects(first), ['Phone reply', 'Web draft'])
    assert.deepEqual(subjects(second), ['Phone reply', 'Web draft'])
    assert.deepEqual(subjects(await adopter.adoptGmail(account.id)), ['Phone reply', 'Web draft'])
    assert.equal(repo.drafts(account.id).filter((value) => value.providerDraftId === 'web1').length, 1)
    assert.ok(await olderAdopted())
    const reply = repo.drafts(account.id).find((value) => value.providerDraftId === 'web2')!
    assert.equal(reply.mode, 'reply')
    assert.equal(reply.state, 'synced')
    assert.equal(reply.threadId, 'wt2')
    // Edited here, then deleted in Gmail: it stays. Unchanged and deleted in Gmail: it goes.
    edit(reply, 'Changed here')
    gmailDrafts.delete('web1')
    gmailDrafts.delete('web2')
    assert.deepEqual(subjects(await adopter.adoptGmail(account.id)), ['Phone reply'])
    // Deleted in Gmail, but edited here while Gmail was being asked: it stays.
    gmailDrafts.set('web5', { id: 'web5', message: { id: 'wm5', threadId: 'wt5', raw: mime('Laptop draft'), labelIds: ['DRAFT'] } })
    await adopter.adoptGmail(account.id)
    gmailDrafts.delete('web5')
    duringGet = async (id) => {
      if (id !== 'web5') return
      duringGet = null
      edit(repo.drafts(account.id).find((value) => value.providerDraftId === 'web5')!, 'Typed while Gmail answered')
    }
    assert.deepEqual(subjects(await adopter.adoptGmail(account.id)), ['Laptop draft', 'Phone reply'])
    // A first Save to Gmail that Gmail refuses is an error to save again, never an uncertain
    // result: the draft can still be saved, sent, scheduled or discarded.
    remote = null
    let refused = edit(owner().create({ accountId: account.id, mode: 'new' }), 'refused first save')
    refuse = 400
    refused = await owner().upload(account.id, refused.id)
    refuse = null
    assert.equal(refused.state, 'error')
    assert.equal(refused.pending, null)
    assert.equal(refused.providerDraftId, null)
    refused = await owner().upload(account.id, refused.id)
    assert.equal(refused.state, 'synced')
    // A first save whose request never arrived is uncertain until Check finds Gmail has no copy:
    // then the draft is local again, and nothing was retried.
    remote = null
    let dropped = edit(owner().create({ accountId: account.id, mode: 'new' }), 'first save never arrived')
    drop = true
    dropped = await owner().upload(account.id, dropped.id)
    drop = false
    assert.equal(dropped.state, 'uncertain')
    const creates = count
    dropped = await owner().check(account.id, dropped.id)
    assert.equal(dropped.state, 'local')
    assert.equal(dropped.pending, null)
    assert.match(dropped.error ?? '', /no copy/)
    assert.equal(count, creates, 'Check never saves again by itself')
    dropped = await owner().upload(account.id, dropped.id)
    assert.equal(dropped.state, 'synced')
    assert.ok(remote)
    // The Gmail copy deleted elsewhere: Save to Gmail forgets it and stops, and saving again
    // deliberately puts a new copy there.
    remote = null
    dropped = await owner().upload(account.id, dropped.id)
    assert.equal(dropped.state, 'local')
    assert.equal(dropped.providerDraftId, null)
    assert.equal(dropped.baselineRaw, null)
    assert.match(dropped.error ?? '', /no longer has this draft/)
    assert.equal(remote, null, 'Nothing is put back without a second deliberate save')
    dropped = await owner().upload(account.id, dropped.id)
    assert.equal(dropped.state, 'synced')
    assert.equal(dropped.providerDraftId, 'remote_draft')
    // Check finds it deleted: the conflict keeps the local version, and resolving it leaves a
    // local draft with no Gmail copy to ask for.
    remote = null
    dropped = await owner().check(account.id, dropped.id)
    assert.equal(dropped.state, 'conflict')
    assert.equal(dropped.providerDraftId, null)
    dropped = owner().resolve({ accountId: account.id, id: dropped.id, revision: dropped.revision, version: dropped.version })
    assert.equal(dropped.state, 'local')
    dropped = await owner().upload(account.id, dropped.id)
    assert.equal(dropped.state, 'synced')
    // Discarding a draft whose Gmail copy is gone already is a discard, whether the read or the
    // delete answers 404.
    remote = null
    dropped = await owner().discard({ accountId: account.id, id: dropped.id, revision: dropped.revision })
    assert.equal(dropped.state, 'discarded')
    let vanished = edit(owner().create({ accountId: account.id, mode: 'new' }), 'deleted between read and delete')
    vanished = await owner().upload(account.id, vanished.id)
    assert.equal(vanished.state, 'synced')
    refuse = 404
    vanished = await owner().discard({ accountId: account.id, id: vanished.id, revision: vanished.revision })
    refuse = null
    assert.equal(vanished.state, 'discarded')
    remote = null
    console.log(
      'PASS: Electron SQLite draft ACK/body/blob restart and isolation; stale-window preservation; immutable upload revision; held-check no acknowledged overwrite; V2/V3 resolution CAS; discard preflight edit rejection; lost update/create/delete reconciliation; tombstone protection; durable save failure without false ACK; discard wins over queued, in-flight and orphaned uploads and over an interrupted delete; a refused or never-arrived first save and a Gmail copy deleted elsewhere leave a draft that saves and discards.'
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

import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { simpleParser } from 'mailparser'
import { MailRepository } from '../src/data/repository'
import { Drafts, draftMime, parseDraftMime } from '../src/main/mail/drafts'
import { Sends, sendMimeIdentity } from '../src/main/mail/sends'
import type { Gmail } from '../src/main/mail/gmail'
import { GmailMutationRejected, GmailNotFound, GmailNotSubmitted } from '../src/main/errors'
import { AiAccountPolicy } from '../src/main/ai/accounts'

async function run() {
  const directory = mkdtempSync(join(tmpdir(), 'volplane-send-faults-')),
    path = join(directory, 'mail.sqlite3')
  let repo = new MailRepository(path)
  const account = { id: 'boundary', email: 'owner@example.invalid', name: 'Boundary' }
  repo.setAccount(account)
  let submissions = 0,
    identityReads = 0,
    rejection = false,
    authRejection = false,
    notSubmitted = false,
    hold: (() => void) | null = null
  let beforeSubmission: (() => void) | undefined
  const provider = {
    profile: async () => {
      identityReads++
      return { emailAddress: account.email }
    },
    sendAs: async () => [{ sendAsEmail: account.email, isPrimary: true }],
    sendMessage: async (_raw: string, _threadId: string | null, start: () => void) => {
      beforeSubmission?.()
      start()
      submissions++
      if (hold)
        await new Promise<void>((resolve) => {
          hold = resolve
        })
      if (rejection) throw new GmailMutationRejected(400)
      if (authRejection) throw new GmailMutationRejected(401)
      if (notSubmitted) throw new GmailNotSubmitted()
      throw new TypeError('Necessary isolated response loss')
    },
    search: async () => ({ messages: [] }),
    sentCandidates: async () => ({ messages: [] })
  } as unknown as Gmail
  const draftOwner = () =>
    new Drafts(
      repo,
      () => account,
      () => provider,
      (task) => task(new AbortController().signal),
      () => {}
    )
  let laneDrafts = draftOwner()
  const sendOwner = () => {
    laneDrafts = draftOwner()
    return new Sends(
      repo,
      () => account,
      (task) => task(provider),
      () => {},
      (accountId, id, task) => laneDrafts.withSendLane(accountId, id, task)
    )
  }
  let sends = sendOwner()
  const fresh = () => {
    const owner = draftOwner(),
      draft = owner.create({ accountId: account.id, mode: 'new' })
    return owner.edit({
      accountId: account.id,
      id: draft.id,
      revision: draft.revision,
      fields: {
        ...draft.fields,
        to: 'peer@example.invalid, peer@example.invalid',
        cc: 'peer@example.invalid',
        bcc: 'hidden@example.invalid',
        html: '<p>İstanbul <a href="https://example.invalid/safe">link</a></p>',
        text: 'İstanbul link'
      }
    })
  }
  const queue = async (threadId?: string) => {
    let draft = fresh()
    if (threadId)
      draft = repo.saveDraft({
        ...draft,
        threadId,
        inReplyTo: '<parent@example.invalid>',
        references: '<parent@example.invalid>'
      })
    const send = await sends.queue({
      accountId: account.id,
      id: draft.id,
      revision: draft.revision,
      version: draft.version,
      archive: false
    })
    return { draft, send }
  }
  const forceDue = async (id: string) => {
    const op = repo.send(account.id, id)!
    op.deadline = Date.now() - 1
    repo.saveSend(op)
    await (sends as unknown as { submit: (a: string, id: string) => Promise<void> }).submit(
      account.id,
      id
    )
  }
  try {
    // The queue owner itself refuses unresolved variables before freezing MIME.
    {
      const html = '<a href="https://example.invalid/{{ticket}}">Open ticket</a>'
      const draft = fresh(),
        candidate = draftOwner().edit({
          accountId: account.id,
          id: draft.id,
          revision: draft.revision,
          fields: { ...draft.fields, html, text: 'Open ticket' }
        })
      const journals = repo.sends(account.id).length,
        identities = identityReads
      await assert.rejects(
        () =>
          sends.queue({
            accountId: account.id,
            id: candidate.id,
            revision: candidate.revision,
            version: candidate.version,
            archive: false
          }),
        /Resolve snippet variables/
      )
      assert.equal(repo.sends(account.id).length, journals)
      assert.equal(repo.draft(account.id, candidate.id).sendId, null)
      assert.equal(identityReads, identities + 1)
      assert.equal(submissions, 0)
    }
    const fallbackDraft = fresh(),
      fallback = draftOwner().edit({
        accountId: account.id,
        id: fallbackDraft.id,
        revision: fallbackDraft.revision,
        fields: { ...fallbackDraft.fields, html: '<p></p>', text: '{{fallback}}' }
      })
    const beforeFallback = repo.sends(account.id).length
    await assert.rejects(
      () =>
        sends.queue({
          accountId: account.id,
          id: fallback.id,
          revision: fallback.revision,
          version: fallback.version,
          archive: false
        }),
      /Resolve snippet variables/
    )
    assert.equal(repo.sends(account.id).length, beforeFallback)
    assert.equal(repo.draft(account.id, fallback.id).sendId, null)
    assert.equal(submissions, 0)
    for (const format of ['plain', 'rich'] as const) {
      const draft = fresh(),
        candidate = draftOwner().edit({
          accountId: account.id,
          id: draft.id,
          revision: draft.revision,
          fields: {
            ...draft.fields,
            format,
            html: format === 'plain' ? '<p>{{dormant}}</p>' : '<p>Resolved rich body</p>',
            text: format === 'rich' ? '{{dormant}}' : 'Resolved plain body'
          }
        })
      const queued = await sends.queue({
        accountId: account.id,
        id: candidate.id,
        revision: candidate.revision,
        version: candidate.version,
        archive: false
      })
      const parsed = await simpleParser(
        Buffer.from(repo.send(account.id, queued.id)!.raw, 'base64url'),
        { skipImageLinks: true }
      )
      assert.doesNotMatch(parsed.text || '', /dormant/)
      assert.doesNotMatch(parsed.html || '', /dormant/)
      sends.cancel(account.id, queued.id)
      assert.equal(submissions, 0)
    }
    const cidDraft = fresh(),
      bytes = Buffer.from('Harmless isolated MIME boundary bytes')
    let cid = draftOwner().addFiles(
      { accountId: account.id, id: cidDraft.id, revision: cidDraft.revision },
      [
        { filename: 'same.png', mimeType: 'image/png', bytes, contentId: 'imageA@example.invalid' },
        { filename: 'same.png', mimeType: 'image/png', bytes, contentId: 'imageB@example.invalid' },
        {
          filename: 'ordinary.txt',
          mimeType: 'text/plain',
          bytes,
          contentId: 'ordinary@example.invalid',
          contentDisposition: 'attachment'
        }
      ]
    )
    cid = draftOwner().edit({
      accountId: account.id,
      id: cid.id,
      revision: cid.revision,
      fields: {
        ...cid.fields,
        html: '<p><img src="cid:imageA@example.invalid"><img src="cid:imageB@example.invalid"><img src="https://example.invalid/pixel"></p>'
      }
    })
    const cidRaw = await draftMime(cid, repo),
      cidParsed = await parseDraftMime(cidRaw, account.email)
    assert.deepEqual(cidParsed.fields.attachments.map((file) => file.contentId).sort(), [
      'imageA@example.invalid',
      'imageB@example.invalid',
      'ordinary@example.invalid'
    ])
    assert.equal(
      cidParsed.fields.attachments.find((file) => file.filename === 'ordinary.txt')
        ?.contentDisposition,
      'attachment'
    )
    assert.equal(
      cidParsed.fields.attachments.find((file) => file.contentId === 'imageA@example.invalid')
        ?.contentDisposition,
      'inline'
    )
    const cidTree = await simpleParser(Buffer.from(cidRaw, 'base64url'), { skipImageLinks: true })
    assert.equal(
      cidTree.attachments.find((file) => file.cid === 'imageA@example.invalid')?.related,
      true
    )
    const ordinary = cidTree.attachments.find((file) => file.filename === 'ordinary.txt')!
    assert.equal(ordinary.cid, 'ordinary@example.invalid')
    assert.notEqual(ordinary.related, true)
    assert.equal(ordinary.contentDisposition, 'attachment')
    assert.deepEqual(ordinary.content, bytes)
    assert.match(cidParsed.fields.html, /cid:imageA@example.invalid/)
    assert.match(cidParsed.fields.html, /cid:imageB@example.invalid/)
    assert.doesNotMatch(cidParsed.fields.html, /https:/)
    const cidIdentity = await sendMimeIdentity(cidRaw)
    const changedCid = Buffer.from(
      Buffer.from(cidRaw, 'base64url')
        .toString()
        .replaceAll('imageB@example.invalid', 'other@example.invalid')
    ).toString('base64url')
    assert.notEqual((await sendMimeIdentity(changedCid)).identity, cidIdentity.identity)
    // Gmail rewrites Message-ID/Date on send; reconciliation must still match.
    const attemptRecord = async (known: boolean, threadId?: string) => {
      const value = await queue(threadId),
        op = repo.send(account.id, value.send.id)!
      op.state = 'uncertain'
      op.attempts = 1
      op.attemptedAt = Date.now()
      op.priorUncertain = true
      op.providerMessageId = known ? 'observed_send' : null
      op.history = [
        {
          startedAt: op.attemptedAt,
          state: 'uncertain',
          error: null,
          providerMessageId: op.providerMessageId,
          providerThreadId: known ? 'observed_thread' : null
        }
      ]
      repo.saveSend(op)
      return op
    }
    const rewritten = (raw: string) =>
      Buffer.from(
        Buffer.from(raw, 'base64url')
          .toString()
          .replace(/^Message-ID:[^\r\n]*/im, 'Message-ID: <rewritten@provider.invalid>')
          .replace(/^Date:[^\r\n]*/im, 'Date: Thu, 15 Oct 2026 01:00:00 -0700')
      ).toString('base64url')
    const normalRaw = async (op: Awaited<ReturnType<typeof attemptRecord>>, id: string) => ({
      id,
      threadId: op.threadId || 'observed_thread',
      labelIds: ['SENT'],
      internalDate: String(op.attemptedAt),
      raw: rewritten(op.raw)
    })
    const knownRewrite = await attemptRecord(true)
    provider.rawMessage = (id) => normalRaw(knownRewrite, id)
    assert.equal((await sends.reconcile(account.id, knownRewrite.id)).state, 'accepted')
    assert.equal(
      repo.send(account.id, knownRewrite.id)?.providerRfcMessageId,
      '<rewritten@provider.invalid>'
    )
    assert.equal(repo.send(account.id, knownRewrite.id)?.raw, knownRewrite.raw)
    assert.equal(repo.send(account.id, knownRewrite.id)?.confirmation, 'returned-id')
    const lostRewrite = await attemptRecord(false)
    provider.sentCandidates = async () => ({
      messages: [{ id: 'discovered_sent', threadId: 'observed_thread' }]
    })
    provider.rawMessage = (id) => normalRaw(lostRewrite, id)
    assert.equal((await sends.reconcile(account.id, lostRewrite.id)).state, 'accepted')
    assert.equal(repo.send(account.id, lostRewrite.id)?.confirmation, 'send-marker')
    for (const alteration of [
      'reply',
      'references',
      'bcc',
      'whitespace',
      'duplicate',
      'date'
    ] as const) {
      const mismatch = await attemptRecord(true)
      provider.rawMessage = async (id) => {
        const actual = await normalRaw(mismatch, id)
        let raw = Buffer.from(actual.raw, 'base64url').toString()
        if (alteration === 'reply') raw = 'In-Reply-To: <wrong@example.invalid>\r\n' + raw
        if (alteration === 'references') raw = 'References: <wrong@example.invalid>\r\n' + raw
        if (alteration === 'bcc')
          raw = raw.replace('hidden@example.invalid', 'other@example.invalid')
        if (alteration === 'whitespace') raw = raw.replace('<p>', '<p> ')
        if (alteration === 'duplicate') raw = `X-Glide-Send-ID: ${mismatch.id}\r\n` + raw
        if (alteration === 'date') actual.internalDate = String(mismatch.attemptedAt! - 600000)
        actual.raw = Buffer.from(raw).toString('base64url')
        return actual
      }
      await sends.reconcile(account.id, mismatch.id).catch(() => {})
      assert.equal(repo.send(account.id, mismatch.id)?.state, 'uncertain', alteration)
    }
    const wrongThread = await attemptRecord(true, 'requested_thread')
    provider.rawMessage = async (id) => ({
      ...(await normalRaw(wrongThread, id)),
      threadId: 'wrong_thread'
    })
    assert.equal((await sends.reconcile(account.id, wrongThread.id)).state, 'uncertain')
    const duplicate = await attemptRecord(false)
    provider.sentCandidates = async () => ({
      messages: ['copy_a', 'copy_b'].map((id) => ({ id, threadId: 'observed_thread' }))
    })
    provider.rawMessage = (id) => normalRaw(duplicate, id)
    assert.equal((await sends.reconcile(account.id, duplicate.id)).state, 'uncertain')
    assert.equal(repo.send(account.id, duplicate.id)?.matchingMessageIds.length, 2)
    const truncated = await attemptRecord(false)
    provider.sentCandidates = async () => ({
      messages: [{ id: 'one_bounded_match', threadId: 'observed_thread' }],
      nextPageToken: 'more'
    })
    provider.rawMessage = (id) => normalRaw(truncated, id)
    assert.match((await sends.reconcile(account.id, truncated.id)).error!, /incomplete/)
    const olderUnknown = await attemptRecord(true)
    olderUnknown.attempts = 2
    olderUnknown.history.unshift({
      startedAt: olderUnknown.attemptedAt! - 1000,
      state: 'uncertain',
      error: null,
      providerMessageId: null,
      providerThreadId: null
    })
    const dbHistory = new Database(path)
    dbHistory
      .prepare('UPDATE send_operations SET data=? WHERE account_id=? AND id=?')
      .run(JSON.stringify(olderUnknown), account.id, olderUnknown.id)
    dbHistory.close()
    provider.rawMessage = (id) => normalRaw(olderUnknown, id)
    assert.match((await sends.reconcile(account.id, olderUnknown.id)).error!, /another attempted/)
    const storedAttempts = repo.send(account.id, olderUnknown.id)!
    assert.throws(
      () => repo.saveSend({ ...storedAttempts, history: storedAttempts.history.slice(1) }),
      /append-only/
    )
    provider.sentCandidates = async () => ({ messages: [] })
    const fault = await queue(),
      db = new Database(path)
    db.exec(
      `CREATE TRIGGER send_stop_fault BEFORE UPDATE ON drafts WHEN NEW.id='${fault.draft.id}' BEGIN SELECT RAISE(FAIL,'isolated storage failure'); END`
    )
    assert.throws(() => sends.stop())
    sends.resume()
    assert.equal(sends.list(account.id).find((value) => value.id === fault.send.id)?.paused, true)
    assert.equal(submissions, 0)
    db.exec('DROP TRIGGER send_stop_fault')
    db.close()
    sends.cancel(account.id, fault.send.id)
    const generationFault = await queue()
    let enter!: () => void, releaseGeneration!: () => void
    const enteredGeneration = new Promise<void>((resolve) => {
        enter = resolve
      }),
      heldGeneration = new Promise<void>((resolve) => {
        releaseGeneration = resolve
      })
    const originalSendAs = provider.sendAs.bind(provider)
    provider.sendAs = async () => {
      enter()
      await heldGeneration
      return originalSendAs()
    }
    const pendingSubmission = forceDue(generationFault.send.id)
    await enteredGeneration
    const faultDb = new Database(path)
    faultDb.exec(
      `CREATE TRIGGER stop_generation_fault BEFORE UPDATE ON drafts WHEN NEW.id='${generationFault.draft.id}' BEGIN SELECT RAISE(FAIL,'isolated close failure'); END`
    )
    assert.throws(() => sends.stop())
    sends.resume()
    releaseGeneration()
    await pendingSubmission
    assert.equal(submissions, 0)
    assert.equal(repo.send(account.id, generationFault.send.id)?.state, 'failed')
    faultDb.exec('DROP TRIGGER stop_generation_fault')
    faultDb.close()
    provider.sendAs = originalSendAs
    sends.cancel(account.id, generationFault.send.id)
    const first = await queue(),
      immutable = repo.send(account.id, first.send.id)!
    assert.equal(submissions, 0)
    assert.equal(repo.draft(account.id, first.draft.id).sendId, first.send.id)
    const mime = await parseDraftMime(immutable.raw, account.email)
    assert.equal(mime.fields.to, 'peer@example.invalid')
    assert.equal(mime.fields.cc, '')
    assert.equal(mime.fields.bcc, 'hidden@example.invalid')
    assert.match(mime.fields.text, /https:\/\/example.invalid\/safe/)
    assert.throws(() => repo.saveSend({ ...immutable, raw: immutable.raw + 'a' }), /immutable/)
    const stale = draftOwner().edit({
      accountId: account.id,
      id: first.draft.id,
      revision: first.draft.revision,
      fields: { ...first.draft.fields, subject: 'Preserved other-window edit' }
    })
    assert.equal(stale.sendId, first.send.id)
    assert.equal(stale.recoveries.at(-1)?.fields.subject, 'Preserved other-window edit')
    assert.equal(repo.send(account.id, first.send.id)!.raw, immutable.raw)
    sends.cancel(account.id, first.send.id)
    await forceDue(first.send.id)
    assert.equal(submissions, 0)
    const cancelledOnRestart = await queue()
    sends.stop()
    repo.close()
    repo = new MailRepository(path)
    sends = sendOwner()
    sends.recover(account.id)
    assert.equal(repo.send(account.id, cancelledOnRestart.send.id)?.state, 'cancelled')
    assert.equal(repo.draft(account.id, cancelledOnRestart.draft.id).sendId, null)
    const ambiguous = await queue()
    await forceDue(ambiguous.send.id)
    assert.equal(submissions, 1)
    assert.equal(repo.send(account.id, ambiguous.send.id)?.state, 'uncertain')
    await sends.reconcile(account.id, ambiguous.send.id)
    assert.equal(repo.send(account.id, ambiguous.send.id)?.state, 'uncertain')
    assert.match(repo.send(account.id, ambiguous.send.id)!.error!, /search may be delayed/)
    assert.throws(() => sends.cancel(account.id, ambiguous.send.id), /cannot be recalled/)
    await assert.rejects(() =>
      sends.queue({
        accountId: account.id,
        id: ambiguous.draft.id,
        revision: ambiguous.draft.revision,
        version: ambiguous.draft.version,
        archive: false
      })
    )
    sends.stop()
    repo.close()
    repo = new MailRepository(path)
    sends = sendOwner()
    sends.recover(account.id)
    assert.equal(repo.send(account.id, ambiguous.send.id)?.state, 'uncertain')
    assert.equal(submissions, 1)
    const attempted = structuredClone(repo.send(account.id, ambiguous.send.id)!)
    const retry = await sends.retry({
      accountId: account.id,
      id: ambiguous.send.id,
      possibleDuplicate: true
    })
    assert.equal(retry.state, 'delayed')
    const retried = repo.send(account.id, retry.id)!
    for (const key of [
      'raw',
      'sha256',
      'messageId',
      'attempts',
      'attemptedAt',
      'revision'
    ] as const)
      assert.equal(retried[key], attempted[key])
    assert.deepEqual(retried.history, attempted.history)
    sends.cancel(account.id, retry.id)
    assert.equal(repo.send(account.id, retry.id)?.state, 'uncertain')
    assert.equal(repo.draft(account.id, ambiguous.draft.id).sendId, retry.id)
    const legacy = repo.send(account.id, retry.id)!
    legacy.priorUncertain = false
    repo.saveSend(legacy)
    await sends.retry({ accountId: account.id, id: retry.id, possibleDuplicate: true })
    sends.stop()
    sends.resume()
    sends.recover(account.id)
    assert.equal(repo.send(account.id, retry.id)?.state, 'uncertain')
    assert.equal(repo.draft(account.id, ambiguous.draft.id).sendId, retry.id)
    const beforeRejectedRetry = submissions
    await sends.retry({ accountId: account.id, id: retry.id, possibleDuplicate: true })
    rejection = true
    await forceDue(retry.id)
    rejection = false
    assert.equal(repo.send(account.id, retry.id)?.state, 'uncertain')
    assert.equal(repo.draft(account.id, ambiguous.draft.id).sendId, retry.id)
    assert.equal(submissions, beforeRejectedRetry + 1)
    assert.equal(repo.send(account.id, retry.id)?.history[0]?.state, 'uncertain')
    assert.equal(repo.send(account.id, retry.id)?.history[1]?.state, 'rejected')
    await sends.retry({ accountId: account.id, id: retry.id, possibleDuplicate: true })
    const beforePreflightFailure = submissions,
      normalSendAs = provider.sendAs.bind(provider)
    provider.sendAs = async () => {
      throw new Error('isolated identity link failure')
    }
    await forceDue(retry.id)
    provider.sendAs = normalSendAs
    assert.equal(repo.send(account.id, retry.id)?.state, 'uncertain')
    assert.equal(repo.draft(account.id, ambiguous.draft.id).sendId, retry.id)
    assert.equal(submissions, beforePreflightFailure)
    rejection = true
    const rejected = await queue()
    await forceDue(rejected.send.id)
    assert.equal(repo.send(account.id, rejected.send.id)?.state, 'failed')
    assert.equal(submissions, 3)
    rejection = false
    authRejection = true
    const authFailed = await queue()
    await forceDue(authFailed.send.id)
    assert.equal(repo.send(account.id, authFailed.send.id)?.state, 'failed')
    assert.equal(submissions, 4)
    authRejection = false
    // An upload that ended before Gmail had the whole message sent nothing: failed, not uncertain.
    notSubmitted = true
    const cutOff = await queue()
    await forceDue(cutOff.send.id)
    notSubmitted = false
    assert.equal(repo.send(account.id, cutOff.send.id)?.state, 'failed')
    assert.equal(repo.send(account.id, cutOff.send.id)?.priorUncertain, false)
    assert.equal(repo.send(account.id, cutOff.send.id)?.history[0]?.state, 'rejected')
    assert.equal(submissions, 5)
    const durable = await queue(),
      op = repo.send(account.id, durable.send.id)!
    op.state = 'submitting'
    op.attempts = 1
    op.attemptedAt = Date.now()
    repo.saveSend(op)
    sends.stop()
    repo.close()
    repo = new MailRepository(path)
    sends = sendOwner()
    sends.recover(account.id)
    assert.equal(repo.send(account.id, durable.send.id)?.state, 'uncertain')
    assert.equal(submissions, 5)
    assert.equal(repo.sends('other-account').length, 0)
    // The shared per-draft lane drains a held preflight before freeze and rejects later draft operations.
    for (const method of ['check', 'upload', 'discard'] as const) {
      let candidate = fresh()
      const raw = await draftMime(candidate, repo)
      candidate.providerDraftId = 'isolated_remote'
      candidate.providerMessageId = 'isolated_message'
      candidate.baselineRaw = raw
      candidate.syncedRevision = candidate.revision
      candidate.state = 'synced'
      candidate = repo.saveDraft(candidate)
      let release!: () => void, entered!: () => void
      const started = new Promise<void>((resolve) => {
        entered = resolve
      })
      const heldRead = new Promise<void>((resolve) => {
        release = resolve
      })
      let heldOnce = true
      provider.getDraft = async () => {
        if (heldOnce) {
          heldOnce = false
          entered()
          await heldRead
        }
        return {
          id: 'isolated_remote',
          message: { id: 'isolated_message', threadId: 'isolated_thread', raw }
        }
      }
      provider.updateDraft = async () => {
        throw new GmailMutationRejected(400)
      }
      provider.deleteDraft = async () => {}
      const preflight =
        method === 'check'
          ? laneDrafts.check(account.id, candidate.id)
          : method === 'upload'
            ? laneDrafts.upload(account.id, candidate.id)
            : laneDrafts.discard({
                accountId: account.id,
                id: candidate.id,
                revision: candidate.revision
              })
      await started
      const sendRequest = sends
        .queue({
          accountId: account.id,
          id: candidate.id,
          revision: candidate.revision,
          version: candidate.version,
          archive: false
        })
        .then(
          (value) => ({ value }),
          (error) => ({ error })
        )
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(repo.draft(account.id, candidate.id).sendId, null)
      release()
      await preflight
      const outcome = await sendRequest
      if ('value' in outcome) {
        assert.equal(method, 'check')
        const locked = repo.draft(account.id, candidate.id)
        await assert.rejects(async () =>
          laneDrafts.discard({ accountId: account.id, id: candidate.id, revision: locked.revision })
        )
        await assert.rejects(() => laneDrafts.upload(account.id, candidate.id))
        await assert.rejects(() => laneDrafts.check(account.id, candidate.id))
        assert.equal(repo.draft(account.id, candidate.id).sendId, outcome.value.id)
        sends.cancel(account.id, outcome.value.id)
      } else assert.equal(repo.draft(account.id, candidate.id).sendId, null)
    }
    // Supplemental multi-account AI authorization: neither a countdown nor an adapter awaiting
    // its final beforeStart callback may submit after the keys it was approved on change.
    const policy = new AiAccountPolicy(repo)
    const authorized = async () => {
      const draft = fresh()
      return sends.queue({ accountId: account.id, id: draft.id, revision: draft.revision, version: draft.version, archive: false }, undefined, policy.authorization('openrouter', [account.id]))
    }
    const aiDelayed = await authorized()
    assert.ok(!('aiAuthorization' in aiDelayed), 'main-only authorization is omitted from SendView')
    assert.ok(repo.send(account.id, aiDelayed.id)!.aiAuthorization)
    let priorSubmissions = submissions
    policy.configurationChanged([account.id])
    await forceDue(aiDelayed.id)
    assert.equal(submissions, priorSubmissions)
    assert.equal(repo.send(account.id, aiDelayed.id)!.attempts, 0)
    assert.equal(repo.send(account.id, aiDelayed.id)!.state, 'failed')
    sends.cancel(account.id, aiDelayed.id)
    const aiAtBoundary = await authorized()
    beforeSubmission = () => policy.configurationChanged([account.id])
    await forceDue(aiAtBoundary.id)
    beforeSubmission = undefined
    assert.equal(submissions, priorSubmissions)
    assert.equal(repo.send(account.id, aiAtBoundary.id)!.attempts, 0)
    sends.cancel(account.id, aiAtBoundary.id)
    const unrelated = { id: 'unrelated-consent', email: 'other@example.invalid', name: 'Other' }
    repo.setAccount(unrelated)
    const independent = await authorized()
    policy.configurationChanged([unrelated.id])
    priorSubmissions = submissions
    await forceDue(independent.id)
    assert.equal(submissions, priorSubmissions + 1, "another account's key change must not stop this approved send")
    // A draft whose Gmail copy is gone (deleted, or sent from Gmail itself) is not sent by the
    // attempt that finds out: the draft forgets the copy, and a second deliberate Send goes out
    // with nothing to compare or remove.
    let orphan = fresh()
    orphan.providerDraftId = 'deleted_elsewhere'
    orphan.providerMessageId = 'deleted_message'
    orphan.baselineRaw = await draftMime(orphan, repo)
    orphan.syncedRevision = orphan.revision
    orphan.state = 'synced'
    orphan = repo.saveDraft(orphan)
    provider.getDraft = async () => {
      throw new GmailNotFound('message')
    }
    await assert.rejects(
      sends.queue({ accountId: account.id, id: orphan.id, revision: orphan.revision, version: orphan.version, archive: false }),
      /deleted or sent there/
    )
    assert.equal(repo.sends(account.id).filter((value) => value.draftId === orphan.id).length, 0)
    orphan = repo.draft(account.id, orphan.id)
    assert.equal(orphan.providerDraftId, null)
    assert.equal(orphan.state, 'local')
    const orphanSend = await sends.queue({ accountId: account.id, id: orphan.id, revision: orphan.revision, version: orphan.version, archive: false })
    assert.equal(orphanSend.state, 'delayed')
    assert.equal(repo.send(account.id, orphanSend.id)!.draftCleanup, 'none')
    sends.cancel(account.id, orphanSend.id)
    console.log(
      'PASS: Electron SQLite immutable send MIME/journal/lock; raw Bcc/dedup/plain links; stale edit preservation; no pre-delay submission; cancellation and restart; response-loss uncertainty/no blind retry; no-match remains unknown; deliberate retry preserves MIME; known rejection; upload cut off before Gmail had it fails; retry-cancel/restart/rejection/preflight preserves older uncertainty; shared draft lanes; CID roundtrip; storage stop/resume generation; interrupted submission recovery; account isolation; a draft whose Gmail copy is gone stops once, then sends deliberately.'
    )
  } finally {
    sends.stop()
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
}
void run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

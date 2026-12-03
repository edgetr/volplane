// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import type { MailRepository } from '../src/data/repository'
import type { CredentialStore } from '../src/main/auth/credential-store'
import type { GoogleAuth } from '../src/main/auth/oauth'
import { MailService } from '../src/main/service'
import { MailOperations, type MailBulkSafety } from '../src/main/mail/operations'
import { AppError } from '../src/main/errors'
import { MODIFY_SCOPE, type MailBulk, type Thread } from '../src/shared/contracts'
import { defaultWorkflow, type WorkflowState } from '../src/shared/workflow'
import { autoCleanupEligible } from '../src/main/mail/automation'

const provider = vi.hoisted(() => ({ profile: vi.fn(), thread: vi.fn() }))
const services: MailService[] = []
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()))
  vi.clearAllMocks()
})
vi.mock('electron', () => ({ app: {}, dialog: {}, safeStorage: {} }))
vi.mock('../src/main/mail/gmail', () => ({
  Gmail: class {
    profile = provider.profile
    thread = provider.thread
  }
}))

const oldPromo: Thread = {
  id: 'thread-a',
  messages: [
    {
      id: 'message-a',
      threadId: 'thread-a',
      from: 'offers@example.invalid',
      to: 'owner@example.invalid',
      subject: 'Weekly offers',
      date: 1,
      labels: ['INBOX', 'CATEGORY_PROMOTIONS'],
      text: '',
      html: '',
      attachments: []
    }
  ]
}
const state = defaultWorkflow()
const clear = new Set<string>()
const cutoff = 30 * 24 * 60 * 60 * 1000

it('selects only old promotional or social inbox threads', () => {
  expect(autoCleanupEligible(oldPromo, state, clear, cutoff)).toBe(true)
  expect(
    autoCleanupEligible(
      { ...oldPromo, messages: [{ ...oldPromo.messages[0]!, date: cutoff }] },
      state,
      clear,
      cutoff
    )
  ).toBe(false)
  expect(
    autoCleanupEligible(
      { ...oldPromo, messages: [{ ...oldPromo.messages[0]!, labels: ['INBOX'] }] },
      state,
      clear,
      cutoff
    )
  ).toBe(false)
})

it('protects starred, important, sent, draft, trash, spam, locally important, timer and sender-split mail', () => {
  for (const label of ['STARRED', 'IMPORTANT', 'SENT', 'DRAFT', 'TRASH', 'SPAM', 'UNREAD'])
    expect(
      autoCleanupEligible(
        {
          ...oldPromo,
          messages: [{ ...oldPromo.messages[0]!, labels: ['INBOX', 'CATEGORY_PROMOTIONS', label] }]
        },
        state,
        clear,
        cutoff
      )
    ).toBe(false)
  expect(
    autoCleanupEligible(
      oldPromo,
      { ...state, corrections: { [oldPromo.id]: 'important' } },
      clear,
      cutoff
    )
  ).toBe(false)
  expect(autoCleanupEligible(oldPromo, state, new Set([oldPromo.id]), cutoff)).toBe(false)
  const withSenderSplit = {
    ...state,
    splits: [
      ...state.splits,
      {
        id: 'sender',
        name: 'Offers',
        kind: 'custom' as const,
        from: 'offers@example.invalid',
        subject: '',
        labels: [],
        attachment: false,
        active: true,
        hidden: false
      }
    ]
  }
  expect(autoCleanupEligible(oldPromo, withSenderSplit, clear, cutoff)).toBe(false)
})

it('requires every message in a conversation to be inbox, old, read and promotional or social', () => {
  const cases = [
    { ...oldPromo.messages[0]!, id: 'archived-personal', labels: ['CATEGORY_PERSONAL'] },
    {
      ...oldPromo.messages[0]!,
      id: 'recent-archived',
      date: cutoff + 1,
      labels: ['CATEGORY_PERSONAL']
    },
    { ...oldPromo.messages[0]!, id: 'read-personal', labels: ['INBOX', 'CATEGORY_PERSONAL'] },
    {
      ...oldPromo.messages[0]!,
      id: 'unread-promo',
      labels: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS']
    }
  ]
  for (const message of cases)
    expect(
      autoCleanupEligible(
        { ...oldPromo, messages: [oldPromo.messages[0]!, message] },
        state,
        clear,
        cutoff
      )
    ).toBe(false)
})

function cleanupHarness(fresh: Thread = oldPromo) {
  const account = { id: 'automation-account', email: 'owner@example.invalid', name: 'Owner' }
  let workflow: WorkflowState = { ...defaultWorkflow(), autoCleanup: true }
  let cached = [oldPromo]
  let revision = 1
  const repo = {
    sends: () => [],
    schedules: () => [],
    drafts: () => [],
    account: () => account,
    state: () => ({ lastSync: 1, cursor: '1' }),
    inbox: () => [], inboxCounts: () => ({ total: 0, unread: 0 }), backfill: () => [],
    skippedThreads: () => 0, compactionProgress: () => null, opened: () => {},
    revision: () => revision,
    workflow: () => workflow,
    editWorkflow: (_accountId: string, expected: number, edit: (value: WorkflowState) => void) => {
      if (workflow.revision !== expected) throw new Error('Personal settings changed.')
      edit(workflow)
      workflow.revision++
      return workflow
    },
    cleanupCandidates: () => cached,
    thread: (_accountId: string, id: string) => cached.find((value) => value.id === id) ?? null,
    cacheSearch: (_accountId: string, threads: Thread[], expected?: number) => {
      if (expected !== revision) throw new Error('Mailbox changed during preflight.')
      cached = threads
      revision++
    },
    row: () => null
  } as unknown as MailRepository
  const service = new MailService(
    repo,
    {
      client: () => ({}),
      stale: () => false,
      credential: () => ({ account, scope: MODIFY_SCOPE })
    } as unknown as CredentialStore,
    {} as GoogleAuth,
    () => {}
  )
  services.push(service)
  const result: MailBulk = {
    group: 'cleanup-group',
    operations: [{ id: 'cleanup-operation' } as MailBulk['operations'][number]],
    conversations: 1,
    applied: 1,
    failed: 0,
    unsubmitted: 0,
    queued: 0,
    missing: 0,
    error: null
  }
  const bulk = vi.fn(async () => result)
  ;(
    service as unknown as {
      actionTask: (
        accountId: string,
        task: (
          owner: { bulk: typeof bulk },
          gmail: { thread: (id: string) => Promise<Thread> }
        ) => Promise<unknown>
      ) => Promise<unknown>
    }
  ).actionTask = (_accountId, task) => task({ bulk }, { thread: provider.thread })
  provider.thread.mockImplementation(async () => fresh)
  return {
    service,
    repo,
    bulk,
    getWorkflow: () => workflow,
    setWorkflow: (value: WorkflowState) => {
      workflow = value
    },
    getCached: () => cached
  }
}

it('rechecks the opt-in after Gmail preflight and does not trash when it was disabled in flight', async () => {
  let finish!: (thread: Thread) => void
  const pending = new Promise<Thread>((resolve) => {
    finish = resolve
  })
  const harness = cleanupHarness()
  provider.thread.mockReturnValue(pending)
  const task = (
    harness.service as unknown as { autoCleanup: (accountId: string) => Promise<void> }
  ).autoCleanup('automation-account')
  await vi.waitFor(() => expect(provider.thread).toHaveBeenCalledOnce())
  harness.setWorkflow({
    ...harness.getWorkflow(),
    autoCleanup: false,
    revision: harness.getWorkflow().revision + 1
  })
  finish(oldPromo)
  await task
  expect(harness.bulk).not.toHaveBeenCalled()
  expect(harness.getWorkflow().autoCleanupResult?.error).toContain('turned off')
})

it.each(['UNREAD', 'IMPORTANT'])(
  'fresh %s mail blocks the whole conversation from trash',
  async (protectedLabel) => {
    const fresh = {
      ...oldPromo,
      messages: [
        { ...oldPromo.messages[0]!, labels: ['INBOX', protectedLabel, 'CATEGORY_PROMOTIONS'] }
      ]
    }
    const harness = cleanupHarness(fresh)
    await (
      harness.service as unknown as { autoCleanup: (accountId: string) => Promise<void> }
    ).autoCleanup('automation-account')
    expect(harness.getCached()[0]!.messages[0]!.labels).toContain(protectedLabel)
    expect(harness.bulk).not.toHaveBeenCalled()
  }
)

it('persists the journal operation ID and bulk outcome so Settings can offer Undo', async () => {
  const harness = cleanupHarness()
  await (
    harness.service as unknown as { autoCleanup: (accountId: string) => Promise<void> }
  ).autoCleanup('automation-account')
  // Marked automatic, so Z never steps back through what cleanup did on its own.
  expect(harness.bulk).toHaveBeenCalledWith(
    ['thread-a'],
    'trash',
    undefined,
    false,
    expect.any(Function),
    true
  )
  expect(harness.getWorkflow().autoCleanupResult).toMatchObject({
    operationId: 'cleanup-operation',
    group: 'cleanup-group',
    applied: 1,
    failed: 0
  })
})

it('rejects a cleanup action when the live Gmail profile is a different account', async () => {
  const harness = cleanupHarness()
  provider.profile.mockResolvedValue({ emailAddress: 'other@example.invalid' })
  // Use the real action lane, including its live profile check, before any preflight or bulk call.
  delete (harness.service as unknown as { actionTask?: unknown }).actionTask
  await (
    harness.service as unknown as { autoCleanup: (accountId: string) => Promise<void> }
  ).autoCleanup('automation-account')
  expect(harness.bulk).not.toHaveBeenCalled()
  expect(harness.getWorkflow().autoCleanupResult?.error).toContain('identity changed')
})

function operationHarness(providerThread: Thread, messageLabels: string[]) {
  const operations = new Map<string, MailBulk['operations'][number]>()
  let cached = oldPromo
  let liveLabels = messageLabels
  const repo = {
    thread: () => cached,
    inbox: () => [{ id: oldPromo.id }], inboxCounts: () => ({ total: 1, unread: 0 }), backfill: () => [],
    inboxIds: (_accountId: string, ids: string[]) => ids.filter((id) => id === oldPromo.id),
    state: () => ({ cursor: 'history-1' }),
    cacheAction: (_accountId: string, threads: Thread[]) => {
      cached = threads[0]!
    },
    saveOperation: (operation: MailBulk['operations'][number]) => {
      operations.set(operation.id, structuredClone(operation))
    },
    operation: (_accountId: string, id: string) => operations.get(id) ?? null,
    operations: () => [...operations.values()],
    unresolvedOperations: () => [...operations.values()]
  } as unknown as MailRepository
  const gmail = {
    thread: vi.fn(async () => providerThread),
    profile: vi.fn(async () => ({ historyId: 'history-2', emailAddress: 'owner@example.invalid' })),
    messageLabels: vi.fn(async () => ({ threadId: oldPromo.id, labelIds: liveLabels })),
    modifyMessage: vi.fn(
      async (_id: string, delta: { add: string[]; remove: string[] }, onSubmit: () => void) => {
        onSubmit()
        liveLabels = [
          ...new Set([...liveLabels.filter((label) => !delta.remove.includes(label)), ...delta.add])
        ]
        return { threadId: oldPromo.id, labelIds: liveLabels, historyId: 'history-3' }
      }
    )
  }
  const guard: MailBulkSafety = (thread, phase, message) => {
    if (phase === 'applied') return
    const checked = message
      ? {
          ...thread,
          messages: thread.messages.map((value) =>
            value.id === message.id ? { ...value, labels: message.labels } : value
          )
        }
      : thread
    if (!autoCleanupEligible(checked, state, clear, cutoff))
      throw new AppError(
        'cancelled',
        'Automatic cleanup stopped because this conversation changed or is now protected.'
      )
  }
  return { owner: new MailOperations(repo, gmail as never, 'automation-account'), gmail, guard }
}

it('the actual operation owner rechecks freshly read message labels immediately before modify', async () => {
  const currentLabels = ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS']
  const harness = operationHarness(oldPromo, currentLabels)
  const result = await harness.owner.bulk([oldPromo.id], 'trash', undefined, false, harness.guard)
  expect(harness.gmail.messageLabels).toHaveBeenCalledOnce()
  expect(harness.gmail.modifyMessage).not.toHaveBeenCalled()
  expect(result).toMatchObject({ conversations: 1, failed: 1, applied: 0 })
  expect(result.error).toContain('protected')
})

it('the actual operation owner rechecks the full thread before preparing a batch', async () => {
  const personalReply = {
    ...oldPromo.messages[0]!,
    id: 'personal-reply',
    labels: ['CATEGORY_PERSONAL']
  }
  const changedThread = { ...oldPromo, messages: [...oldPromo.messages, personalReply] }
  const harness = operationHarness(changedThread, oldPromo.messages[0]!.labels)
  const result = await harness.owner.bulk([oldPromo.id], 'trash', undefined, false, harness.guard)
  expect(harness.gmail.modifyMessage).not.toHaveBeenCalled()
  expect(result).toMatchObject({ conversations: 1, applied: 0, unsubmitted: 1 })
})

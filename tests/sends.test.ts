import { it, expect } from 'vitest'
import { requests, results } from '../src/shared/contracts'

it('send IPC admits only scoped keys and safe view projections', () => {
  expect(
    requests.queueSend.safeParse({
      accountId: 'account',
      id: 'draft',
      revision: 1,
      version: 2,
      archive: false,
      raw: 'arbitrary MIME'
    }).success
  ).toBe(false)
  expect(requests.retrySend.safeParse({ accountId: 'account', id: 'send' }).success).toBe(false)
  expect(results.queueSend.shape).not.toHaveProperty('raw')
  expect(results.queueSend.shape).not.toHaveProperty('aiAuthorization')
  expect(requests.queueSend.safeParse({ accountId: 'account', id: 'draft', revision: 1, version: 2, archive: false,
    aiAuthorization: { provider: 'openrouter', accountIds: ['account'], configurationRevision: 0, accountRevisions: [{ accountId: 'account', revision: 0 }] }
  }).success).toBe(false)
  expect(requests.saveSchedule.safeParse({ accountId: 'account', kind: 'send', dueAt: Date.now() + 60000, zone: 'UTC', condition: 'always', snooze: false, threadId: null, draftId: 'draft', draftRevision: 1, draftVersion: 2,
    aiAuthorization: { provider: 'openrouter', accountIds: ['account'], configurationRevision: 0, accountRevisions: [{ accountId: 'account', revision: 0 }] }
  }).success).toBe(false)
  expect(
    requests.inlineDraft.safeParse({
      accountId: 'account',
      id: 'draft',
      revision: 1,
      fileId: 'file',
      path: '/private/file'
    }).success
  ).toBe(false)
})

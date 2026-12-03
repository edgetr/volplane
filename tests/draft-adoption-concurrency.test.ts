// @vitest-environment node
// Supplemental: held Gmail draft reads; adoption still uses the real MIME parser and owner.
import { expect, it, vi } from 'vitest'
import { Drafts } from '../src/main/mail/drafts'
import type { MailRepository } from '../src/data/repository'
import type { Gmail } from '../src/main/mail/gmail'
import type { Draft } from '../src/shared/drafts'

it('reads independent Gmail drafts together and adopts them in listing order within the limit', async () => {
  const account = { id: 'owner', email: 'owner@example.invalid', name: 'Owner' }
  const adopted: Draft[] = []
  const repo = {
    drafts: () => adopted,
    draftProviderIds: () => new Set(),
    adoptDraft: (draft: Draft) => { adopted.push(draft) }
  } as unknown as MailRepository
  const releases = new Map<string, () => void>()
  let held = true
  const provider = {
    listDrafts: async () => ({ drafts: Array.from({ length: 55 }, (_, index) => ({ id: `remote${index}` })) }),
    getDraft: vi.fn(async (id: string) => {
      if (held) await new Promise<void>((resolve) => releases.set(id, resolve))
      return { id, message: { id: `m${id}`, threadId: `t${id}`, raw: Buffer.from(
        `From: ${account.email}\r\nTo: friend@example.invalid\r\nSubject: ${id}\r\nContent-Type: text/plain\r\n\r\nBody\r\n`
      ).toString('base64url') } }
    })
  } as unknown as Gmail
  const owner = new Drafts(repo, () => account, () => provider, (task) => task(new AbortController().signal), () => {})
  const task = owner.adoptGmail(account.id)
  expect(owner.adoptGmail(account.id)).toBe(task)
  try {
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect([...releases.keys()]).toEqual(['remote0', 'remote1', 'remote2', 'remote3'])
    expect(adopted).toHaveLength(0)
  } finally {
    held = false
    ;[...releases.values()].reverse().forEach((release) => release())
    await task
  }
  expect(adopted.map((draft) => draft.providerDraftId)).toEqual(
    Array.from({ length: 50 }, (_, index) => `remote${index}`)
  )
  expect(provider.getDraft).toHaveBeenCalledTimes(50)
})

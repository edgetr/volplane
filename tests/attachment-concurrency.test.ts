// @vitest-environment node
// Supplemental fault/timing checks: held downloads, account changes and partial failures.
import { expect, it, vi } from 'vitest'
import { MailService } from '../src/main/service'
import type { MailRepository } from '../src/data/repository'
import type { CredentialStore } from '../src/main/auth/credential-store'
import type { GoogleAuth } from '../src/main/auth/oauth'
import type { Draft } from '../src/shared/drafts'
import { MODIFY_SCOPE, type Message, type Attachment } from '../src/shared/contracts'
import { defaultWorkflow } from '../src/shared/workflow'
import { AiAccountPolicy } from '../src/main/ai/accounts'

vi.mock('electron', () => ({ app: {}, dialog: {}, safeStorage: {} }))

function fixture() {
  const account = { id: 'source', email: 'owner@example.invalid', name: 'Owner' }
  const destination = { id: 'destination', email: 'other@example.invalid', name: 'Owner' }
  const accounts = [account, destination]
  const message: Message = {
    id: 'message', threadId: 'thread', from: 'sender@example.invalid', to: account.email,
    subject: 'Files', date: 1, labels: ['INBOX'], text: 'Original', html: '', preview: 'Original',
    attachments: Array.from({ length: 6 }, (_, index) => ({
      id: `f${index}`, filename: `file-${index}.txt`, mimeType: 'text/plain', size: 1,
      contentId: null, available: true
    }))
  }
  const drafts = new Map<string, Draft>()
  const values = new Map<string, unknown>()
  const added = vi.fn((_accountId: string, id: string, _files: { metadata: Draft['fields']['attachments'][number] }[], change: (draft: Draft) => Draft) => {
    const draft = structuredClone(drafts.get(id)!)
    drafts.set(id, change(draft))
    return structuredClone(drafts.get(id)!)
  })
  const repo = {
    account: (id?: string) => accounts.find((value) => value.id === (id ?? account.id)) ?? null,
    accounts: () => accounts,
    sends: () => [], schedules: () => [], state: () => ({ lastSync: 1 }),
    inboxCounts: () => ({ total: 0, unread: 0 }), revision: () => 0,
    backfill: () => [], skippedThreads: () => 0, compactionProgress: () => null,
    thread: () => ({ id: 'thread', messages: [message] }),
    attachment: () => null, saveAttachment: vi.fn(),
    workflow: () => defaultWorkflow(),
    setting: <T,>(key: string, parse: (value: unknown) => T, fallback: T) => values.has(key) ? parse(values.get(key)) : fallback,
    saveSetting: (key: string, value: unknown) => values.set(key, value),
    saveDraft: (draft: Draft) => { drafts.set(draft.id, structuredClone(draft)); return structuredClone(draft) },
    draft: (_account: string, id: string) => structuredClone(drafts.get(id)!),
    addDraftFiles: added
  } as unknown as MailRepository
  const downloads = new Map<string, { resolve: (bytes: Buffer) => void; reject: (reason: unknown) => void }>()
  const provider = { attachment: vi.fn((_thread: string, _message: string, file: Attachment) =>
    new Promise<Buffer>((resolve, reject) => downloads.set(file.id, { resolve, reject }))) }
  const service = (selected: typeof account) => new MailService(repo, {
    client: () => ({}), stale: () => false,
    credential: () => ({ account: selected, scope: MODIFY_SCOPE })
  } as unknown as CredentialStore, {} as GoogleAuth, () => {}, () => {}, {
    accountId: selected.id, configured: () => true, stale: () => false, canModify: () => true,
    credential: () => ({ account: selected, scope: MODIFY_SCOPE }) as never,
    provider: () => provider as never, connect: async () => selected,
    disconnect: async () => {}, clear: () => {}
  })
  const mail = service(account), target = service(destination)
  const authorization = new AiAccountPolicy(repo).authorization('openrouter', accounts.map((value) => value.id))
  return { account, destination, repo, drafts, added, downloads, provider, mail, target, authorization }
}

const tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

for (const routed of [false, true])
  it(`downloads forward attachments together and adds them atomically in source order (${routed ? 'another' : 'same'} account)`, async () => {
    const h = fixture()
    const task = routed
      ? h.target.createRoutedDraft({ accountId: h.destination.id, mode: 'forward', threadId: 'thread' }, 'Original', h.account.id, h.mail, h.authorization)
      : h.mail.createDraft({ accountId: h.account.id, mode: 'forward', threadId: 'thread' })
    await tick()
    expect(h.provider.attachment).toHaveBeenCalledTimes(4)
    expect(h.added).not.toHaveBeenCalled()
    // The fourth file finishing frees a slot even while the first is still held.
    h.downloads.get('f3')!.resolve(Buffer.from('3'))
    await tick()
    expect(h.provider.attachment).toHaveBeenCalledTimes(5)
    h.downloads.get('f4')!.resolve(Buffer.from('4'))
    await tick()
    h.downloads.get('f5')!.resolve(Buffer.from('5'))
    h.downloads.get('f2')!.resolve(Buffer.from('2'))
    h.downloads.get('f1')!.resolve(Buffer.from('1'))
    h.downloads.get('f0')!.resolve(Buffer.from('0'))
    const draft = await task
    expect(draft.fields.attachments.map((file) => file.filename)).toEqual(
      Array.from({ length: 6 }, (_, index) => `file-${index}.txt`)
    )
    expect(h.added).toHaveBeenCalledOnce()
  })

it('retains the download lifetime through a failure and never attaches a partial batch', async () => {
  const h = fixture()
  let ended = false
  const task = h.target.createRoutedDraft({ accountId: h.destination.id, mode: 'forward', threadId: 'thread' }, 'Original', h.account.id, h.mail, h.authorization)
    .catch((error: Error) => { ended = true; return error })
  await tick()
  h.downloads.get('f0')!.reject(new Error('download failed'))
  await tick()
  expect(ended).toBe(false)
  expect(h.provider.attachment).toHaveBeenCalledTimes(4)
  for (const [id, download] of h.downloads) if (id !== 'f0') download.resolve(Buffer.from('x'))
  expect(await task).toMatchObject({ message: 'download failed' })
  expect(h.added).not.toHaveBeenCalled()
  expect(h.drafts.size).toBe(0)
})

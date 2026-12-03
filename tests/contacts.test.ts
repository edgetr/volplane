// @vitest-environment node
import { expect, it, vi } from 'vitest'
import type { MailRepository } from '../src/data/repository'
import type { CredentialStore } from '../src/main/auth/credential-store'
import type { GoogleAuth } from '../src/main/auth/oauth'
import { MailService } from '../src/main/service'
import { isNoReplyAddress } from '../src/shared/drafts'

vi.mock('electron', () => ({ app: {}, dialog: {}, safeStorage: {}, clipboard: {} }))

it('suggests people, leaving out the account itself and no-reply senders unless their address is typed', () => {
  const account = { id: 'contacts', email: 'Owner@example.invalid', name: 'Owner' }
  const repo = {
    sends: () => [],
    schedules: () => [],
    account: () => account,
    state: () => ({ lastSync: 1 }),
    inbox: () => [],
    revision: () => 0,
    skippedThreads: () => 0, compactionProgress: () => null, opened: () => {},
    contactHeaders: () => [
      'GitHub <noreply@github.example>',
      'owner@example.invalid',
      '"Ada Lovelace" <ada@example.invalid>',
      'Billing <do-not-reply@shop.example>',
      'grace@example.invalid'
    ]
  } as unknown as MailRepository
  const service = new MailService(
    repo,
    { client: () => ({}), stale: () => false, credential: () => null } as unknown as CredentialStore,
    {} as unknown as GoogleAuth,
    () => {}
  )
  const contacts = (query: string) => service.contacts({ accountId: account.id, query })
  expect(contacts('')).toEqual(['"Ada Lovelace" <ada@example.invalid>', 'grace@example.invalid'])
  expect(contacts('git')).toEqual([])
  expect(contacts('noreply')).toEqual(['"GitHub" <noreply@github.example>'])
  expect(contacts('own')).toEqual(['owner@example.invalid'])
  expect(contacts('lovelace')).toEqual(['"Ada Lovelace" <ada@example.invalid>'])
  expect(isNoReplyAddress('no_reply@x.example')).toBe(true)
  expect(isNoReplyAddress('notifications-noreply@x.example')).toBe(true)
  expect(isNoReplyAddress('reply@x.example')).toBe(false)
  expect(isNoReplyAddress('nora@x.example')).toBe(false)
})

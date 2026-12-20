import type { Account } from '../../shared/accounts'
import type { MailProvider } from './provider'
import type { Priority } from './quota'

// Each running mailbox has one fixed identity and its own credential lifetime.
export type MailConnection = {
  accountId: string
  issue?: string
  configured(): boolean
  canModify(): boolean
  credential(): { account: Account; scope: string } | null
  stale(): boolean
  connect(signal: AbortSignal, expected: string | null): Promise<Account>
  disconnect(forgetClient?: boolean): Promise<void>
  clear(): void
  // An access token for Google's profile photo, and the end of the grant at Google when the
  // account is removed (best effort, never rejects). A stand-in connection has neither.
  accessToken?(signal: AbortSignal): Promise<string>
  revoke?(): Promise<void>
  provider(signal: AbortSignal, lifetime: AbortSignal, priority?: Priority | (() => Priority)): MailProvider
}

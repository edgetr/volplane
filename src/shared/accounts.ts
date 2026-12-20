import { z } from 'zod'
import { Id } from './id'

// Volplane reads Gmail only. Accounts stored by 0.4.0 to 0.7.x for Outlook, iCloud Mail or Proton
// Mail are removed at startup (`Accounts.load` in src/main/accounts.ts), so a stored account
// names Gmail or no provider at all.
export const AccountLabel = z.string().trim().min(1).max(40).refine(
  value => !/[\p{C}]/u.test(value), 'Use a label without hidden characters.'
)
export const Account = z.object({
  id: Id,
  email: z.email(),
  name: z.string(),
  provider: z.literal('gmail').optional(),
  label: AccountLabel.optional()
}).strict()
export type Account = z.infer<typeof Account>
// The app setting that marks an account being removed (`Accounts.remove`); a start finishes the
// removal, and signing the account in again clears it. It ends with the account's ID, so the
// repository's deletion of the account takes it in the same commit.
export const removingKey = (id: string) => `removing-account:${id}`

// A small picture of the account's owner as a data URL: the Google profile photo, or one the user
// chose. Main makes it; the window never receives the remote address.
export const AccountPhoto = z.string().max(200000).regex(/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/)
export const AccountSummary = z.object({
  account: Account,
  photo: AccountPhoto.nullable().optional(),
  // The photo is the user's own choice, not Google's (Settings offers Use Google photo).
  photoChosen: z.boolean().optional(),
  personalClient: z.boolean().optional(),
  connection: z.enum(['setup', 'disconnected', 'connecting', 'connected', 'expired', 'error']),
  sync: z.enum(['idle', 'syncing', 'offline', 'error']),
  notice: z.string().nullable(),
  unread: z.number().int().nonnegative(),
  configured: z.boolean(),
  canModify: z.boolean(),
  // The mail cache's revision when this account last changed (Status.revision): All inboxes reads
  // again when another account's sync or background download committed mail.
  revision: z.number().int().nonnegative().optional()
}).strict()
export const AccountsView = z.object({
  accounts: z.array(AccountSummary).max(100),
  selectedAccountId: Id.nullable(),
  // Whether this build has a Google desktop client to sign in with.
  configured: z.boolean(),
  connecting: z.boolean()
}).strict()
export type AccountsView = z.infer<typeof AccountsView>

// What removing an account would lose: work only this computer holds.
export const AccountRemoval = z.object({
  // A send in its Undo delay or on its way: removal waits.
  sending: z.boolean(),
  scheduled: z.number().int().nonnegative(),
  outbox: z.number().int().nonnegative(),
  drafts: z.number().int().nonnegative(),
  clean: z.boolean()
}).strict()
export type AccountRemoval = z.infer<typeof AccountRemoval>

export const ConnectAccount = z.object({
  provider: z.literal('gmail'),
  // Only an explicit change in Settings can replace a connected account's sign-in.
  replaceAccountId: Id.optional(),
  clientHandle: z.uuid().optional()
}).strict()
export type ConnectAccount = z.infer<typeof ConnectAccount>
export const accountRequests = {
  accounts: z.object({}).strict(),
  importGoogleClient: z.object({ path: z.string().min(1).max(32768).optional() }).strict(),
  forgetGoogleClient: z.object({ handle: z.uuid() }).strict(),
  connectAccount: ConnectAccount,
  cancelAccountConnection: z.object({}).strict(),
  selectAccount: z.object({ accountId: Id }).strict(),
  renameAccount: z.object({ accountId: Id, label: AccountLabel }).strict(),
  accountRemoval: z.object({ accountId: Id }).strict(),
  removeAccount: z.object({ accountId: Id }).strict(),
  choosePhoto: z.object({ accountId: Id }).strict(),
  resetPhoto: z.object({ accountId: Id }).strict()
}

export function accountLabelKey(value: string) {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US')
}
export function accountTitle(account: Account) { return account.label || account.email }

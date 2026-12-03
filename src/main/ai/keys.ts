import { z } from 'zod'
import { ProtectedRecord } from '../auth/credential-store'
import { AiEffort, AiProvider, AiReasoning, type AiProviderState } from '../../shared/ai'

// One Keychain-encrypted record holds the user's provider keys. Keys never leave the
// main process; the renderer sees only whether a provider is configured and the last
// four characters of its key.
const KeyRecord = z
  .object({
    key: z.string().min(8).max(512),
    lastFour: z.string().max(4),
    verifiedAt: z.number().int(),
    selectedModel: z.string().max(200).nullable(),
    // The effort level chosen for each model of this provider, under these keys; a model with no
    // entry runs at the provider's default. Read through `effortOf`, which drops a level the model
    // no longer offers.
    efforts: z.record(z.string().min(1).max(200), AiEffort).optional(),
    // One level for the whole provider, as earlier versions kept it: moved to `efforts` for the
    // model selected then (`migrate`), and never written again.
    reasoning: AiReasoning.optional()
  })
  .strict()
export type KeyRecord = z.infer<typeof KeyRecord>
// ChatGPT has no key: its entry marks a profile signed in with ChatGPT (`key` is `PLAN_KEY`, never a
// secret) and holds its model and effort choices; the tokens are `auth/chatgpt.ts`'s own record.
// Records written before ChatGPT was a provider have no entry.
export const PLAN_KEY = 'chatgpt-plan'
const Keys = z
  .object({
    openai: KeyRecord.nullable(),
    anthropic: KeyRecord.nullable(),
    openrouter: KeyRecord.nullable(),
    chatgpt: KeyRecord.nullable().optional()
  })
  .strict()
// One set of keys with its active provider: the shared one every account uses, or an account's own.
const Profile = z.object({ provider: AiProvider.nullable(), keys: Keys }).strict()
export type AiProfile = z.infer<typeof Profile>
// The shared profile's ID; an account's own profile has the account's ID.
export const SHARED = 'shared'
const AiVault = z
  .object({
    provider: AiProvider.nullable(),
    keys: Keys,
    // Mail sharing is allowed per provider, so switching providers never carries it over.
    mailConsent: z.object({ openai: z.boolean(), anthropic: z.boolean(), openrouter: z.boolean() }).strict(),
    // Accounts that use their own keys instead of the shared ones, by account ID.
    accounts: z.record(z.string(), Profile).optional()
  })
  .strict()
export type AiVault = z.infer<typeof AiVault>
// Records written before consent was per provider hold one boolean. Its prompt named the
// provider active at the time, so it carries over to that provider only.
const LegacyVault = AiVault.extend({ mailConsent: z.boolean() })
// Earlier versions kept one effort level per provider. It becomes the level of the model that was
// selected, which `effortOf` drops again if that model doesn't offer it. Returns the same keys
// when none carries the old field.
function moveEfforts(keys: AiProfile['keys']): AiProfile['keys'] {
  if (!Object.values(keys).some((record) => record?.reasoning !== undefined)) return keys
  const move = (record: KeyRecord | null): KeyRecord | null => {
    if (!record || record.reasoning === undefined) return record
    const { reasoning, ...rest } = record
    return reasoning !== 'default' && rest.selectedModel
      ? { ...rest, efforts: { ...rest.efforts, [rest.selectedModel]: reasoning } }
      : rest
  }
  return {
    openai: move(keys.openai),
    anthropic: move(keys.anthropic),
    openrouter: move(keys.openrouter),
    chatgpt: move(keys.chatgpt ?? null)
  }
}
function migrate(stored: AiVault | z.infer<typeof LegacyVault>): AiVault {
  const { mailConsent, provider } = stored
  const granted = (value: AiProvider) => mailConsent && provider === value
  const vault: AiVault =
    typeof mailConsent !== 'boolean'
      ? (stored as AiVault)
      : {
          ...stored,
          mailConsent: { openai: granted('openai'), anthropic: granted('anthropic'), openrouter: granted('openrouter') }
        }
  const keys = moveEfforts(vault.keys)
  const accounts = Object.entries(vault.accounts ?? {}).map(([id, profile]) => [id, moveEfforts(profile.keys)] as const)
  if (keys === vault.keys && accounts.every(([id, moved]) => moved === vault.accounts![id]!.keys)) return vault
  return {
    ...vault,
    keys,
    accounts: Object.fromEntries(accounts.map(([id, moved]) => [id, { ...vault.accounts![id]!, keys: moved }]))
  }
}
const NO_KEYS: AiProfile['keys'] = { openai: null, anthropic: null, openrouter: null, chatgpt: null }
const EMPTY: AiVault = {
  provider: null,
  keys: NO_KEYS,
  mailConsent: { openai: false, anthropic: false, openrouter: false },
  accounts: {}
}
export class AiKeyStore {
  private value: AiVault = EMPTY
  private record: ProtectedRecord<AiVault | z.infer<typeof LegacyVault>>
  private writes: Promise<void> = Promise.resolve()
  constructor(directory: string) {
    this.record = new ProtectedRecord(directory, 'ai-keys.encrypted', z.union([AiVault, LegacyVault]))
  }
  // Writing the empty record at startup proves Keychain access before any key is entered.
  async load() {
    const stored = await this.record.load()
    this.value = stored ? migrate(stored) : EMPTY
    if (stored !== this.value) await this.record.save(this.value)
  }
  vault(): AiVault {
    return this.value
  }
  // The profile an account's requests use: its own when it has one, else the shared one.
  profileOf(accountId: string | null | undefined): string {
    return accountId && accountId !== SHARED && this.value.accounts?.[accountId] ? accountId : SHARED
  }
  profile(id: string): AiProfile {
    if (id === SHARED) return { provider: this.value.provider, keys: this.value.keys }
    return this.value.accounts?.[id] ?? { provider: null, keys: NO_KEYS }
  }
  // Accounts with their own keys.
  ownProfiles(): string[] {
    return Object.keys(this.value.accounts ?? {})
  }
  key(provider: AiProvider, profile = SHARED): KeyRecord | null {
    return this.profile(profile).keys[provider] ?? null
  }
  // The profile's chosen provider, configured or not.
  active(profile = SHARED): AiProvider | null {
    return this.profile(profile).provider
  }
  states(profile = SHARED): AiProviderState[] {
    return AiProvider.options.map((provider) => {
      const record = this.profile(profile).keys[provider]
      return {
        provider,
        configured: !!record,
        lastFour: record?.lastFour ?? null,
        verifiedAt: record?.verifiedAt ?? null
      }
    })
  }
  // Changes one profile; the shared one is the vault's own provider and keys.
  updateProfile(profile: string, change: (current: AiProfile) => AiProfile) {
    return this.update((current) => {
      if (profile === SHARED) {
        const next = change({ provider: current.provider, keys: current.keys })
        return { ...current, provider: next.provider, keys: next.keys }
      }
      const own = current.accounts?.[profile]
      if (!own) throw new Error('This account no longer uses its own keys.')
      return { ...current, accounts: { ...current.accounts, [profile]: change(own) } }
    })
  }
  // An account starts using its own keys (none yet), or goes back to the shared ones, which
  // removes its own from this Mac.
  setOwn(accountId: string, own: boolean) {
    return this.update((current) => {
      const accounts = { ...(current.accounts ?? {}) }
      if (own) accounts[accountId] ??= { provider: null, keys: NO_KEYS }
      else delete accounts[accountId]
      return { ...current, accounts }
    })
  }
  update(change: (current: AiVault) => AiVault) {
    const task = this.writes.then(async () => {
      const next = AiVault.parse(change(this.value))
      await this.record.save(next)
      this.value = next
    })
    this.writes = task.catch(() => {})
    return task
  }
}
export function lastFour(key: string) {
  return key.slice(-4)
}

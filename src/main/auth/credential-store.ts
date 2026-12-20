import { readFile, rename, rm, open, lstat, chmod } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { Account } from '../../shared/contracts'
import { AppError } from '../errors'
import { BUILT_IN_CLIENT } from './google-client'
import { keychain } from './keychain'
import { ownedByUser, syncDirectory } from '../posix'

export const Client = z
  .object({
    client_id: z.string().regex(/^[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/),
    client_secret: z.string().min(1)
  })
  .strict()
export type Client = z.infer<typeof Client>
export const Credential = z
  .object({ account: Account, refreshToken: z.string().min(1), scope: z.string() })
  .strict()
export type Credential = z.infer<typeof Credential>
// `client` is the client the stored grant was issued to. Builds before 0.2.7 read the same shape, and
// took it as the client imported in Settings.
const Vault = z.object({ client: Client.nullable(), credential: Credential.nullable() }).strict()
type Vault = z.infer<typeof Vault>
export class CredentialStore {
  private value: Vault = { client: null, credential: null }
  private file: string
  // 'saved' is selected only for a mailbox explicitly set up with a personal client.
  // Older vaults also contain an issuer, which alone must never override the build's client.
  constructor(private directory: string, private readonly personal?: Client | 'saved') {
    this.file = join(directory, 'google.encrypted')
  }
  private requireEncryption() {
    if (!keychain.available())
      throw new AppError(
        'setup',
        `${keychain.label} encryption is unavailable. Volplane will not store plaintext credentials.`
      )
  }
  async load() {
    this.requireEncryption()
    try {
      this.value = Vault.parse(JSON.parse(keychain.decrypt(await readFile(this.file))))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new AppError(
          'setup',
          `The protected Google credentials could not be unlocked. Check ${keychain.label} access and restart Volplane.`
        )
    }
  }
  client() {
    return this.personal === 'saved' ? this.value.client : this.personal ?? BUILT_IN_CLIENT
  }
  credential() {
    return this.value.credential
  }
  issuer() {
    return this.value.client
  }
  // A grant refreshes only with the client it was issued to. One issued to another client, such as
  // the development client imported in Settings before 0.2.6, needs Reconnect.
  stale() {
    return !!this.value.credential && this.value.client?.client_id !== this.client()?.client_id
  }
  private async persist(next: Vault) {
    this.requireEncryption()
    const buffer = keychain.encrypt(JSON.stringify(Vault.parse(next)))
    // Written as the other protected records are: its own temporary name, flushed, then moved into
    // place with the directory entry flushed too, so a power loss right after a new grant never
    // leaves a half-written file where the only refresh token was.
    const temp = this.file + '.' + randomUUID()
    try {
      const file = await open(temp, 'wx', 0o600)
      try { await file.writeFile(buffer); await file.sync() } finally { await file.close() }
      await rename(temp, this.file)
      this.value = next
      await syncDirectory(this.directory)
    } finally {
      await rm(temp, { force: true })
    }
  }
  // `issuer` is the client the grant was issued to; it stays as it was unless given.
  async setCredential(credential: Credential | null, issuer = this.value.client) {
    await this.persist({ client: issuer, credential })
  }
}

// Separate provider records share the Keychain boundary, never their identities.
// Callers serialize mutations; a successful save means the encrypted replacement
// and directory entry have reached disk. There is no plaintext fallback.
export class ProtectedRecord<T> {
  private file: string
  constructor(private directory: string, name: string, private schema: z.ZodType<T>) {
    if (!/^[a-z-]+\.encrypted$/.test(name)) throw new Error('Invalid protected record name.')
    this.file = join(directory, name)
  }
  private encryption() {
    if (!keychain.available())
      throw new AppError(
        'setup',
        process.platform === 'win32'
          ? 'Windows data protection is unavailable. Sign in to Windows again, then reopen Volplane.'
          : 'macOS Keychain encryption is unavailable. Reopen Volplane after unlocking your Mac.'
      )
  }
  async load(): Promise<T | null> {
    this.encryption()
    try {
      const info = await lstat(this.file)
      if (!info.isFile() || info.isSymbolicLink() || !ownedByUser(info) || info.size > 1024 * 1024)
        throw new Error('Invalid protected file.')
      await chmod(this.file, 0o600)
      return this.schema.parse(JSON.parse(keychain.decrypt(await readFile(this.file))))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw new AppError('setup', `A protected record could not be unlocked. Check ${process.platform === 'win32' ? 'Windows data protection' : 'Keychain'} access and restart Volplane.`)
    }
  }
  async save(value: T) {
    this.encryption()
    const encrypted = keychain.encrypt(JSON.stringify(this.schema.parse(value)))
    const temporary = this.file + '.' + randomUUID()
    try {
      const file = await open(temporary, 'wx', 0o600)
      try { await file.writeFile(encrypted); await file.sync() } finally { await file.close() }
      await rename(temporary, this.file)
      await syncDirectory(this.directory)
    } finally { await rm(temporary, { force: true }) }
  }
}

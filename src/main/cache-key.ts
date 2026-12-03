import { randomBytes } from 'node:crypto'
import { rename } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { MailRepository } from '../data/repository'
import { keychain } from './auth/keychain'
import { ProtectedRecord } from './auth/credential-store'

// The mail cache's key on Windows. Windows Home has no BitLocker, and a cache only the profile's
// folder rights protect would be readable from a copied disk or backup, so Volplane encrypts its
// own cache there (repository.ts) with a random 256-bit key kept like the credentials: in a
// protected record DPAPI encrypts under the user's Windows account. The key is saved before the
// cache first uses it, so a cache is never encrypted with a key that was not kept. macOS keeps no
// key: FileVault protects the cache there.
const Key = z.object({ key: z.string().regex(/^[0-9a-f]{64}$/) }).strict()
const NAME = 'mail-key.encrypted'

export type CacheKeys = {
  // The kept key, null when there is none yet, 'unreadable' when it can't be unlocked any more.
  // Throws only while data protection itself is unavailable, which passes.
  load(): Promise<Buffer | null | 'unreadable'>
  create(): Promise<Buffer>
  setAside(): Promise<void>
}
function keyRecord(directory: string): CacheKeys {
  const record = new ProtectedRecord(directory, NAME, Key)
  return {
    async load() {
      // Data protection unavailable for now throws (as load does then), never reads as a lost key.
      if (!keychain.available()) await record.load()
      try {
        const stored = await record.load()
        return stored ? Buffer.from(stored.key, 'hex') : null
      } catch {
        return 'unreadable'
      }
    },
    async create() {
      const key = randomBytes(32)
      await record.save({ key: key.toString('hex') })
      return key
    },
    setAside: () => setAside(join(directory, NAME))
  }
}
async function setAside(file: string) {
  await rename(file, `${file}.unreadable`).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
}

// The user chose to quit rather than start the cache over.
export class CacheDeclined extends Error {}

// Opens the mail cache: plain on macOS, encrypted with its key on Windows. A key Windows can no
// longer unlock (an administrator's password reset loses DPAPI keys) or a cache that key doesn't
// open is never readable again; after the user agrees (`startOver`), that copy and its key are set
// aside under `.unreadable` and a new cache starts, which downloads the mail again. Drafts not yet
// uploaded stay in the copy set aside.
export async function openMailCache(directory: string, path: string, startOver: () => Promise<boolean>) {
  if (process.platform !== 'win32') return new MailRepository(path)
  return openKeyedCache(path, keyRecord(directory), startOver)
}
export async function openKeyedCache(path: string, keys: CacheKeys, startOver: () => Promise<boolean>) {
  const stored = await keys.load()
  if (stored !== 'unreadable')
    try {
      return new MailRepository(path, stored ?? (await keys.create()))
    } catch (error) {
      if ((error as { code?: string }).code !== 'SQLITE_NOTADB') throw error
    }
  if (!(await startOver())) throw new CacheDeclined()
  for (const file of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) await setAside(file)
  await keys.setAside()
  return new MailRepository(path, await keys.create())
}

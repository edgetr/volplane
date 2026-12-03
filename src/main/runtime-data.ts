import { chmod, lstat, realpath, rename, rm } from 'node:fs/promises'
import { isAbsolute, join, resolve, sep } from 'node:path'
import Database from 'better-sqlite3'
import { hasMode, ownedByUser } from './posix'

// Volplane was named Glide until 2026-10-17. Copy the mail cache once so cached
// mail, drafts, the send journal and schedules survive the rename. Credentials
// stay behind: the Keychain key is per app name, so they cannot be decrypted
// here and Google must be reconnected. The old folder is untouched.
export async function adoptLegacyCache(legacy: string, directory: string) {
  const source = join(legacy, 'mail.sqlite3'),
    target = join(directory, 'mail.sqlite3'),
    temporary = target + '.adopting'
  const missing = (path: string) =>
    lstat(path).then(
      () => false,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return true
        throw error
      }
    )
  if (!(await missing(target)) || (await missing(source))) return false
  const info = await lstat(source)
  if (!info.isFile() || info.isSymbolicLink() || !ownedByUser(info))
    throw new Error('The previous mail cache is not a private regular file.')
  await rm(temporary, { force: true })
  const database = new Database(source, { readonly: true, fileMustExist: true })
  try {
    await database.backup(temporary)
  } finally {
    database.close()
  }
  await chmod(temporary, 0o600)
  await rename(temporary, target)
  return true
}

// Main-only test seam. It changes only the mail-cache owner, never userData,
// CredentialStore, OAuth grants or a renderer/IPC path capability. The test
// caller supplies an already-created private directory outside the checkout.
export async function privateCacheDirectory(value: string, repository: string) {
  const directory = resolve(value),
    root = resolve(repository)
  if (!isAbsolute(value) || directory === root || directory.startsWith(root + sep))
    throw new Error('Test cache must be outside the repository.')
  if ((await realpath(directory)) !== directory)
    throw new Error('Test cache cannot use symbolic links.')
  const info = await lstat(directory)
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    !ownedByUser(info) ||
    !hasMode(info, 0o700)
  )
    throw new Error('Test cache must be an owner-only directory.')
  for (const name of [
    'mail.sqlite3',
    'mail.sqlite3-wal',
    'mail.sqlite3-shm',
    'provider-trace.jsonl',
    'ai-provider-trace.jsonl'
  ]) {
    const file = await lstat(join(directory, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (
      file &&
      (!file.isFile() ||
        file.isSymbolicLink() ||
        !ownedByUser(file) ||
        file.nlink !== 1 ||
        !hasMode(file, 0o600))
    )
      throw new Error('Test cache files must be private regular files.')
  }
  return directory
}

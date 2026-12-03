// @vitest-environment node
import { expect, it } from 'vitest'
import { mkdtemp, chmod, realpath, writeFile, symlink, link, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { privateCacheDirectory } from '../src/main/runtime-data'
// Windows has no POSIX modes, and a file symbolic link there needs Developer Mode; a directory
// junction needs nothing and resolves like a link.
const windows = process.platform === 'win32'
const fileLink = (target: string, path: string) =>
  symlink(target, path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (windows && error.code === 'EPERM') return false
      throw error
    }
  )
it('accepts only an owner-only real outside-repository cache directory and private regular cache files', async () => {
  const parent = await realpath(tmpdir()),
    directory = await mkdtemp(join(parent, 'volplane-cache-boundary-'))
  const alias = directory + '-alias',
    database = join(directory, 'mail.sqlite3')
  try {
    await chmod(directory, 0o700)
    expect(await privateCacheDirectory(directory, '/repo')).toBe(directory)
    await expect(privateCacheDirectory('relative', '/repo')).rejects.toThrow('outside')
    await expect(privateCacheDirectory(directory, directory)).rejects.toThrow('outside')
    if (!windows) {
      await chmod(directory, 0o755)
      await expect(privateCacheDirectory(directory, '/repo')).rejects.toThrow('owner-only')
      await chmod(directory, 0o700)
    }
    await symlink(directory, alias, windows ? 'junction' : undefined)
    await expect(privateCacheDirectory(alias, '/repo')).rejects.toThrow('symbolic')
    await writeFile(database, '', { mode: 0o600 })
    expect(await privateCacheDirectory(directory, '/repo')).toBe(directory)
    if (!windows) {
      await chmod(database, 0o644)
      await expect(privateCacheDirectory(directory, '/repo')).rejects.toThrow('private regular')
      await chmod(database, 0o600)
    }
    await link(database, join(directory, 'hardlink'))
    await expect(privateCacheDirectory(directory, '/repo')).rejects.toThrow('private regular')
    await rm(database)
    if (await fileLink(join(directory, 'hardlink'), database))
      await expect(privateCacheDirectory(directory, '/repo')).rejects.toThrow('private regular')
  } finally {
    await rm(alias, { force: true })
    await rm(directory, { recursive: true, force: true })
  }
})

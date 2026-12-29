import { _electron as electron } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { MailRepository } from '../src/data/repository'

export const launch = (directory: string) => {
  const env = { ...process.env, VOLPLANE_USER_DATA: directory } as Record<string, string>
  delete env.ELECTRON_RUN_AS_NODE
  delete env.VOLPLANE_TEST_CACHE_DIRECTORY
  delete env.VOLPLANE_GOOGLE_CLIENT
  return electron.launch({
    ...(process.env.VOLPLANE_EXECUTABLE
      ? { executablePath: process.env.VOLPLANE_EXECUTABLE, args: ['--use-mock-keychain'] }
      : { args: [resolve('out/main/index.js'), '--use-mock-keychain'] }),
    env
  })
}

export async function openTestCache(directory: string) {
  // Let Windows initialize DPAPI in this empty profile. Chromium's encryption
  // key can be profile-specific, so seed the same disposable cache it created.
  let key: Buffer | undefined
  if (process.platform === 'win32') {
    const app = await launch(directory)
    try {
      await app.firstWindow()
      const bytes = await readFile(join(directory, 'mail-key.encrypted'))
      const value = await app.evaluate(
        ({ safeStorage }, data) => safeStorage.decryptString(Buffer.from(data)),
        Array.from(bytes)
      )
      key = Buffer.from(JSON.parse(value).key, 'hex')
    } finally {
      await app.close()
    }
  }
  return new MailRepository(join(directory, 'mail.sqlite3'), key)
}

import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const state = vi.hoisted(() => ({
  available: true,
  platform: 'darwin' as NodeJS.Platform,
  failDecrypt: false
}))
vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => state.available,
    encryptString: (text: string) => Buffer.from(`safe:${text}`),
    decryptString: (data: Buffer) => {
      const value = data.toString()
      if (state.failDecrypt || !value.startsWith('safe:')) throw new Error('Could not decrypt')
      return value.slice(5)
    }
  }
}))

const originalPlatform = process.platform
Object.defineProperty(process, 'platform', { get: () => state.platform, configurable: true })
afterAll(() => Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true }))

const load = async () => {
  vi.resetModules()
  return import('../src/main/auth/keychain')
}

const scratch = mkdtempSync(join(tmpdir(), 'volplane-keychain-app-test-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

beforeEach(() => {
  Object.assign(state, { available: true, platform: 'darwin', failDecrypt: false })
})

it('uses Electron safeStorage directly on macOS and Windows, with no fallback elsewhere', async () => {
  for (const [platform, label] of [
    ['darwin', 'macOS Keychain'],
    ['win32', 'Windows data protection']
  ] as const) {
    state.platform = platform
    const { keychain } = await load()
    expect(keychain.label).toBe(label)
    expect(keychain.available()).toBe(true)
    const sealed = keychain.encrypt('secret')
    expect(sealed.toString()).toBe('safe:secret')
    expect(keychain.decrypt(sealed)).toBe('secret')
  }

  state.platform = 'darwin'
  state.available = false
  const unavailable = (await load()).keychain
  expect(unavailable.available()).toBe(false)
  expect(() => unavailable.encrypt('secret')).toThrow(/unavailable/)
  expect(() => unavailable.decrypt(Buffer.from('safe:secret'))).toThrow(/unavailable/)

  state.platform = 'linux'
  state.available = true
  const linux = (await load()).keychain
  expect(linux.available()).toBe(false)
  expect(() => linux.encrypt('secret')).toThrow(/unavailable/)
})

it('sets aside undecryptable pre-Developer-ID v10 AI vaults once on macOS releases, leaving corrupt and newer files untouched', async () => {
  const dir = mkdtempSync(join(scratch, 'migrate-'))
  const oldV10 = Buffer.concat([Buffer.from('v10'), Buffer.alloc(32, 0xaa)])
  const current = Buffer.from('safe:{"provider":null}')
  writeFileSync(join(dir, 'ai-keys.encrypted'), oldV10)
  writeFileSync(join(dir, 'chatgpt.encrypted'), current)

  const { migratePreDeveloperIdVaults } = await load()
  let marked = false
  // Non-release builds and Windows never run the macOS helper migration.
  expect(await migratePreDeveloperIdVaults(dir, false, () => { marked = true }, { release: false, platform: 'darwin' })).toBe(false)
  expect(await migratePreDeveloperIdVaults(dir, false, () => { marked = true }, { release: true, platform: 'win32' })).toBe(false)
  expect(marked).toBe(false)
  expect(existsSync(join(dir, 'ai-keys.encrypted'))).toBe(true)

  // On a macOS release with working safeStorage, the old v10 vault is set aside once; the readable one stays.
  expect(await migratePreDeveloperIdVaults(dir, false, () => { marked = true }, { release: true, platform: 'darwin' })).toBe(true)
  expect(marked).toBe(true)
  expect(existsSync(join(dir, 'ai-keys.encrypted'))).toBe(false)
  expect(readFileSync(join(dir, 'ai-keys.encrypted.pre-developer-id')).equals(oldV10)).toBe(true)
  expect(readFileSync(join(dir, 'chatgpt.encrypted')).equals(current)).toBe(true)

  // Subsequent runs with migrated=true never touch a corrupt vault.
  const corrupt = Buffer.from('isolated corrupt AI-vault fault, not credentials')
  writeFileSync(join(dir, 'ai-keys.encrypted'), corrupt)
  expect(await migratePreDeveloperIdVaults(dir, true, () => {}, { release: true, platform: 'darwin' })).toBe(false)
  expect(readFileSync(join(dir, 'ai-keys.encrypted')).equals(corrupt)).toBe(true)
})

it('never moves non-v10 corrupt files or runs when safeStorage cannot round-trip', async () => {
  const dir = mkdtempSync(join(scratch, 'corrupt-'))
  const corrupt = Buffer.from('isolated corrupt AI-vault fault, not credentials')
  writeFileSync(join(dir, 'ai-keys.encrypted'), corrupt)

  const { migratePreDeveloperIdVaults } = await load()
  let marked = false
  expect(await migratePreDeveloperIdVaults(dir, false, () => { marked = true }, { release: true, platform: 'darwin' })).toBe(true)
  expect(marked).toBe(true)
  expect(readFileSync(join(dir, 'ai-keys.encrypted')).equals(corrupt)).toBe(true)

  // When safeStorage fails its probe, nothing is moved and migration is not marked done.
  const lockedDir = mkdtempSync(join(scratch, 'locked-'))
  const oldV10 = Buffer.concat([Buffer.from('v10'), Buffer.alloc(32, 0xbb)])
  writeFileSync(join(lockedDir, 'ai-keys.encrypted'), oldV10)
  state.failDecrypt = true
  let lockedMarked = false
  expect(await migratePreDeveloperIdVaults(lockedDir, false, () => { lockedMarked = true }, { release: true, platform: 'darwin' })).toBe(false)
  expect(lockedMarked).toBe(false)
  expect(readFileSync(join(lockedDir, 'ai-keys.encrypted')).equals(oldV10)).toBe(true)
})

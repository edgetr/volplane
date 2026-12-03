import { app, safeStorage } from 'electron'
import { spawnSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, pbkdf2Sync } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { RELEASE } from './google-client'

// The one way Volplane encrypts what it keeps on disk with the Keychain: Electron's safeStorage
// format (Chromium's "v10": AES-128-CBC under a key derived from the "Volplane Safe Storage"
// password), so every file either path wrote reads with the other.
//
// A release reads that password through its keychain helper (native/keychain/main.swift), never
// itself. Volplane has no Apple Team ID yet, so macOS ties keychain access to a program's exact
// code hash; Volplane's changes with each release and macOS would ask for the password after every
// update, while the helper's stays the same. A development run or a test with the mock keychain
// uses Electron's safeStorage as before, a packaged test build too; a release ignores the mock
// keychain. A packaged build has only the helper: if it refuses (a build re-signed or not hardened,
// one started with any option, the switch for the mock keychain included), or a release has none,
// safeStorage would make a second, unrelated password, since the item it reads moved to the
// helper's, so the keychain is unavailable instead.
//
// On Windows there is no helper: safeStorage protects its key with DPAPI under the user's Windows
// account. No other platform stores credentials yet.
const PREFIX = Buffer.from('v10')
const IV = Buffer.alloc(16, 0x20)
export const keyFrom = (password: Buffer | string) => pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1')
export function seal(key: Buffer, text: string) {
  const cipher = createCipheriv('aes-128-cbc', key, IV)
  return Buffer.concat([PREFIX, cipher.update(text, 'utf8'), cipher.final()])
}
export function unseal(key: Buffer, value: Buffer) {
  if (!value.subarray(0, 3).equals(PREFIX)) throw new Error('Unknown protected format.')
  const decipher = createDecipheriv('aes-128-cbc', key, IV)
  return Buffer.concat([decipher.update(value.subarray(3)), decipher.final()]).toString('utf8')
}

// undefined: not asked yet; null: Electron's safeStorage; false: the helper gave no password (it
// refused, or the keychain did or was locked), which holds until Volplane restarts, as Electron's
// own keychain access does, so a refusal is not asked again for every file.
let key: Buffer | null | false | undefined
function helperKey() {
  if (key !== undefined) return key
  if (process.platform !== 'darwin' || !app.isPackaged) return (key = null)
  // A release never takes the mock keychain, whose password is public: whoever starts it with the
  // switch still gets the helper's password or none.
  if (app.commandLine.hasSwitch('use-mock-keychain') && !RELEASE) return (key = null)
  // The helper answers only a release signed with the Volplane certificate, so any other packaged
  // build (one built from source, or a test build) keeps safeStorage, whose keychain item macOS asks
  // about again after each rebuild. It keeps its data apart from a release's (index.ts).
  if (!RELEASE) return (key = null)
  const helper = join(process.resourcesPath, '..', 'MacOS', 'volplane-keychain')
  if (!existsSync(helper)) return (key = false)
  // Waits, like safeStorage, while macOS asks the user the one time it does. The helper writes the
  // password only down its standard output, and only when the other end is held by this process
  // alone: a 'pipe' here is one end of a socket pair Node made for this call, close-on-exec, which
  // is what it checks (tests/keychain.test.ts runs this call from Electron's Node).
  // It stays in this process's session (no `detached`), which it also checks; every other program
  // Volplane starts runs in one of its own (own-session.ts).
  const ask = () => {
    const result = spawnSync(helper, ['read'], { stdio: ['ignore', 'pipe', 'pipe'] })
    // The helper writes only its own fixed messages there, never the password.
    const note = result.stderr?.toString().trim()
    if (note) console.warn(`Volplane keychain: ${note.slice(0, 300)}`)
    return result
  }
  // Exit 3 can be a channel that looked shared for longer than the helper waits, while Chromium
  // starts its processes at launch: asked once more before the keychain counts as unavailable.
  let result = ask()
  if (result.status === 3) result = ask()
  if (result.status === 0 && result.stdout?.length) return (key = keyFrom(result.stdout))
  return (key = false)
}

export const keychain = {
  // Names the store in what the user reads when it is unavailable.
  label: process.platform === 'win32' ? 'Windows data protection' : 'macOS Keychain',
  available() {
    if (process.platform !== 'darwin' && process.platform !== 'win32') return false
    const value = helperKey()
    return value === false ? false : value ? true : safeStorage.isEncryptionAvailable()
  },
  encrypt(text: string) {
    const value = helperKey()
    if (value === false) throw new Error('Keychain unavailable.')
    return value ? seal(value, text) : safeStorage.encryptString(text)
  },
  decrypt(data: Buffer) {
    const value = helperKey()
    if (value === false) throw new Error('Keychain unavailable.')
    return value ? unseal(value, data) : safeStorage.decryptString(data)
  }
}

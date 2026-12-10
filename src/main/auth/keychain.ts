import { safeStorage } from 'electron'
import { lstat, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'

// The one way Volplane encrypts credentials on disk: Electron's safeStorage (Chromium's "v10":
// AES-128-CBC).
//
// On macOS, official releases are signed with an Apple Developer ID Application certificate, so
// macOS ties Keychain access ("Volplane Safe Storage") to the Team ID and bundle identifier and
// keeps it approved across updates without a separate helper binary. Self-built and development
// copies run as "Volplane Self-Built" ("Volplane Self-Built Safe Storage"), apart from installed
// releases. Releases refuse `--use-mock-keychain` at startup (startup.ts).
//
// On Windows, safeStorage protects its key with DPAPI under the user's Windows account. No other
// platform stores credentials.
export const keychain = {
  // Names the store in what the user reads when it is unavailable.
  label: process.platform === 'win32' ? 'Windows data protection' : 'macOS Keychain',
  available() {
    if (process.platform !== 'darwin' && process.platform !== 'win32') return false
    return safeStorage.isEncryptionAvailable()
  },
  encrypt(text: string) {
    if (!this.available()) throw new Error(`${this.label} unavailable.`)
    return safeStorage.encryptString(text)
  },
  decrypt(data: Buffer) {
    if (!this.available()) throw new Error(`${this.label} unavailable.`)
    return safeStorage.decryptString(data)
  }
}

const V10_PREFIX = Buffer.from('v10')
const PRE_DEVELOPER_ID_VAULTS = ['ai-keys.encrypted', 'chatgpt.encrypted'] as const

function looksLikeV10Ciphertext(bytes: Buffer) {
  return bytes.length >= 19 && bytes.subarray(0, 3).equals(V10_PREFIX) && (bytes.length - 3) % 16 === 0
}

// One-time macOS upgrade from pre–Developer ID releases (<= 1.3.1), which sealed files with the
// old `volplane-keychain` helper's "Volplane Credentials Key" item instead of Electron's
// "Volplane Safe Storage". Accounts recover via Reconnect in Accounts.load(); AI/ChatGPT vaults
// would otherwise lock out Settings > AI permanently. Once safeStorage is verified working, set
// aside any undecryptable v10 AI/ChatGPT vault as `*.pre-developer-id` (never deleting it) and
// mark the profile migrated so subsequent genuine corruption is never masked.
export async function migratePreDeveloperIdVaults(
  directory: string,
  migrated: boolean,
  markMigrated: () => void,
  options: {
    platform?: NodeJS.Platform
    release?: boolean
    now?: () => number
  } = {}
) {
  const platform = options.platform ?? process.platform
  const release = options.release ?? false
  if (migrated || platform !== 'darwin' || !release) return false
  if (!keychain.available()) return false
  try {
    if (keychain.decrypt(keychain.encrypt('volplane-keychain-probe')) !== 'volplane-keychain-probe') return false
  } catch {
    return false
  }
  const now = options.now ?? Date.now
  for (const name of PRE_DEVELOPER_ID_VAULTS) {
    const file = join(directory, name)
    let info
    try {
      info = await lstat(file)
    } catch {
      continue
    }
    if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024) continue
    let bytes: Buffer
    try {
      bytes = await readFile(file)
    } catch {
      continue
    }
    try {
      keychain.decrypt(bytes)
      continue
    } catch {
      // Fall through only for plausible v10 ciphertexts from the old keychain helper.
    }
    if (!looksLikeV10Ciphertext(bytes)) continue
    let backup = join(directory, `${name}.pre-developer-id`)
    try {
      await lstat(backup)
      backup = join(directory, `${name}.pre-developer-id-${now()}`)
    } catch {
      // Backup name is free.
    }
    await rename(file, backup)
  }
  markMigrated()
  return true
}

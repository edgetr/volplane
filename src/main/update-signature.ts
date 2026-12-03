import { createHash, createPublicKey, verify } from 'node:crypto'
import { createReadStream } from 'node:fs'

// Windows updates carry Volplane's own signature (SCOPE_CHANGE, 2026-10-19). The installer isn't
// code-signed, and the SHA-512 in latest.yml comes from the same host as the installer, so each
// release signs the installer's version and hash with an Ed25519 key only the owner holds
// (scripts/release.mjs writes it into latest.yml as volplaneSignature), and the app installs an
// update only when that signature verifies against the public key built into it. macOS needs none:
// Squirrel.Mac installs only an app signed like the one installed.
declare const __VOLPLANE_UPDATE_KEY__: string | null
const PRODUCTION_KEY = 'MCowBQYDK2VwAyEABJ+iGvtdjbnn8OxDBxQdziNUFDWqMwf5maDP+Pl/EKU='
// A local test build may be made with its own key (VOLPLANE_UPDATE_PUBLIC_KEY at build time);
// a release build always has the production key.
export const TEST_UPDATE_KEY = typeof __VOLPLANE_UPDATE_KEY__ !== 'undefined' && !!__VOLPLANE_UPDATE_KEY__
export const UPDATE_KEY =
  (typeof __VOLPLANE_UPDATE_KEY__ !== 'undefined' && __VOLPLANE_UPDATE_KEY__) || PRODUCTION_KEY

// What is signed. scripts/release.mjs writes the same text.
export const signedText = (version: string, sha512: string) => `Volplane update\n${version}\n${sha512}\n`

function sha512(path: string) {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('sha512')
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('base64')))
  })
}
// Whether the downloaded installer is the release the signature names.
export async function verifyUpdate(path: string, version: string, signature: unknown, key = UPDATE_KEY) {
  if (typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) return false
  try {
    const digest = await sha512(path)
    const publicKey = createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' })
    return verify(null, Buffer.from(signedText(version, digest)), publicKey, Buffer.from(signature, 'base64'))
  } catch {
    return false
  }
}

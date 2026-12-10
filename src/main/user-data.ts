import {
  closeSync,
  cpSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeSync
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

// Volplane's folder on Windows is %LOCALAPPDATA%\Volplane. Up to 1.0 it was Electron's default,
// %APPDATA%\Volplane, which is Roaming: a roaming profile copies it to a server at every sign-out,
// and a mail cache of hundreds of MB has no place there. macOS keeps Application Support, and
// VOLPLANE_USER_DATA overrides both.
export function windowsUserData(env: NodeJS.ProcessEnv, name = 'Volplane') {
  return env.LOCALAPPDATA ? join(env.LOCALAPPDATA, name) : null
}

// A build that isn't an official release (one built from source, a development run, a test build)
// keeps its data in a folder of its own: it uses a different Keychain item and Google client from
// a Developer ID–signed release, and must never write over or move an installed release's data.
export const userDataName = (release: boolean) => (release ? 'Volplane' : 'Volplane Self-Built')

// Moving 1.0's folder, built so that an interruption at any point loses nothing: nothing is ever
// deleted that is the only copy of anything.
//
// It runs before `ready` while the app holds its single-instance lock (taken on the Local folder),
// so Chromium's `Local State` (the key data protection wraps for every credential), the cache's key
// record, the credentials and the cache move together and are read only where they now are.
// - One volume (the usual case: both are under the user's profile): each entry is moved by one
//   rename, which happened or not. Nothing is deleted; an interrupted move goes on at the next
//   start from what is still in Roaming (`MIGRATING`).
// - Two volumes (Roaming redirected elsewhere): everything is copied into a folder of its own in
//   Local, every file and folder flushed to disk, then renamed into place. Roaming's originals stay,
//   which takes 1.0's data twice the disk space until then. Only a copy cut short (the app never
//   ran on it) is made again from them, its pieces set aside. Once in place, the copy is the
//   profile from then on (`MIGRATED`, written and flushed before the app can use it): whatever
//   happens at its starts (Start Over, credentials that don't unlock, a reconnect, new drafts),
//   Roaming is never copied over it again. Roaming's originals are deleted, in the background, only
//   on a start after one where the copy opened (the cache without starting over, and an account's
//   credentials unlocked or there are none; `settleUserData`); a copy whose start couldn't open it
//   keeps them for good, for recovery by hand.
// - A Local folder of its own: one with no account that never was a move (a 1.1 start before
//   anything moved) gives way to a Roaming folder with mail or accounts: it is set aside
//   (`Volplane.fresh-<time>`), never deleted, and Roaming's moves in. When both hold accounts,
//   neither is guessed away: Volplane starts on Roaming's, as 1.0 did, and both stay.
// An older Volplane still holding Roaming (its `lockfile` in use, after waiting a while) makes the
// start refuse rather than move files in use.
const MIGRATING = '.migrating-from-roaming'
const MIGRATED = '.migrated-from-roaming'
const COPYING = '.copying-from-roaming'
// Chromium's single-instance lock files, which belong to a running instance and never move.
const LOCKS = new Set(['lockfile', 'SingletonLock', 'SingletonCookie', 'SingletonSocket'])
const OWN = new Set([MIGRATING, MIGRATED, COPYING, `${MIGRATING}.writing`, `${MIGRATED}.writing`])
const FIRST = ['mail.sqlite3-wal', 'mail.sqlite3', 'mail.sqlite3-shm', 'Local State']
const BUSY = ['EBUSY', 'EPERM', 'EACCES']
type Mode = 'rename' | 'copy'
// The move's record in the Local folder once it is the profile: whether a start opened it
// (`verified`), whether one couldn't (`failed`, which keeps Roaming's originals for good), and
// whether Roaming's originals went (`cleaned`).
type Migrated = { mode: Mode; verified?: boolean; failed?: boolean; cleaned?: boolean }

export type UserDataOptions = {
  rename?: (from: string, to: string) => void
  // Whether both folders are on one volume (by default, by their devices).
  sameVolume?: boolean
  // How long an older Volplane may hold Roaming before the start refuses, and how to wait.
  patience?: number
  sleep?: (ms: number) => void
  now?: () => number
}
// What the start runs on: `folder` (Local, or Roaming when both hold accounts), whether to confirm
// the Local copy once it opened (`verify`), whether Roaming's originals may go once it opened again
// (`clean`), or a refusal to start.
export type UserDataPlan = {
  folder: string
  refusal?: string
  verify?: boolean
  clean?: boolean
  note?: string
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
class Busy extends Error {}

// Every byte of `text` into a new file, flushed to disk.
function writeWhole(path: string, text: string) {
  const bytes = Buffer.from(text)
  const file = openSync(path, 'w', 0o600)
  try {
    for (let at = 0; at < bytes.length; ) at += writeSync(file, bytes, at, bytes.length - at)
    fsyncSync(file)
  } finally {
    closeSync(file)
  }
}
// A folder's entries flushed, where the system can (Windows can't open a folder to flush it).
function syncFolder(path: string) {
  let folder: number
  try {
    folder = openSync(path, 'r')
  } catch {
    return
  }
  try {
    fsyncSync(folder)
  } catch {
    // Not supported for folders here.
  } finally {
    closeSync(folder)
  }
}
// A copy's every file flushed to disk, then its folders.
function syncTree(path: string) {
  const info = lstatSync(path)
  if (info.isDirectory()) {
    for (const name of readdirSync(path)) syncTree(join(path, name))
    syncFolder(path)
  } else if (info.isFile()) {
    // Windows flushes a file only through a handle that may write.
    const file = openSync(path, 'r+')
    try {
      fsyncSync(file)
    } finally {
      closeSync(file)
    }
  }
}
function readMark<T>(path: string): T | null {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return null
  }
}
// Written whole, renamed into place and flushed again under its name, which on NTFS also commits
// the rename (Windows can't flush the folder itself).
function writeMark(path: string, value: unknown, rename: (from: string, to: string) => void) {
  writeWhole(`${path}.writing`, JSON.stringify(value))
  rename(`${path}.writing`, path)
  syncFolder(dirname(path))
  const file = openSync(path, 'r+')
  try {
    fsyncSync(file)
  } finally {
    closeSync(file)
  }
}
// A folder's own entries (not lock files or this move's own).
const entries = (folder: string) =>
  existsSync(folder) ? readdirSync(folder).filter((name) => !LOCKS.has(name) && !OWN.has(name)) : []
// Whether a folder holds accounts (their credentials) or mail.
function holds(folder: string) {
  const has = (name: string) => existsSync(join(folder, name))
  const accounts =
    has('google.encrypted') ||
    (has('accounts') && readdirSync(join(folder, 'accounts')).some((name) => entries(join(folder, 'accounts', name)).length))
  const cache = has('mail.sqlite3') && statSync(join(folder, 'mail.sqlite3')).size > 0
  return { accounts, mail: accounts || cache }
}
const ordered = (names: string[]) => [...FIRST.filter((name) => names.includes(name)), ...names.filter((name) => !FIRST.includes(name))]

export function prepareUserData(roaming: string, local: string, options: UserDataOptions = {}): UserDataPlan {
  const rename = options.rename ?? renameSync,
    sleep = options.sleep ?? pause,
    patience = options.patience ?? 15_000,
    now = options.now ?? Date.now
  const retry = <T>(step: () => T): T => {
    for (const deadline = now() + patience; ; ) {
      try {
        return step()
      } catch (error) {
        if (!BUSY.includes((error as NodeJS.ErrnoException).code ?? '')) throw error
        if (now() >= deadline) throw new Busy()
        sleep(250)
      }
    }
  }
  // Local's own entries move into a folder beside it, by rename (one volume): never deleted.
  const setAside = (kind: string, names: string[]) => {
    if (!names.length) return null
    const aside = join(dirname(local), `${basename(local)}.${kind}-${now()}`)
    mkdirSync(aside, { recursive: true, mode: 0o700 })
    for (const name of names) retry(() => rename(join(local, name), join(aside, name)))
    syncFolder(dirname(local))
    return aside
  }
  try {
    const source = holds(roaming)
    const migrated = readMark<Migrated>(join(local, MIGRATED))
    let migrating = readMark<{ mode: Mode }>(join(local, MIGRATING))
    if (migrated) {
      // The profile from then on, whatever its starts met. A copy is confirmed by a start that opens
      // it, and only after that are Roaming's originals deleted, never after a start that couldn't.
      const copy = migrated.mode === 'copy' && !migrated.failed
      return {
        folder: local,
        verify: copy && !migrated.verified,
        clean: copy && !!migrated.verified && !migrated.cleaned && existsSync(roaming)
      }
    }
    if (!migrating) {
      if (!source.mail) return { folder: local }
      const own = holds(local)
      if (own.accounts && source.accounts)
        return {
          folder: roaming,
          note: `Both ${roaming} and ${local} hold accounts; Volplane starts on ${roaming}, and both stay as they are.`
        }
      if (own.accounts) return { folder: local, note: `${roaming} stays as it is: ${local} holds the accounts.` }
    }
    // An older Volplane still running on Roaming holds its lock file.
    const lock = join(roaming, 'lockfile')
    if (existsSync(lock))
      retry(() => {
        const file = openSync(lock, 'r+')
        closeSync(file)
      })
    mkdirSync(local, { recursive: true, mode: 0o700 })
    if (!migrating) {
      setAside('fresh', entries(local))
      let same = options.sameVolume
      if (same === undefined)
        try {
          same = statSync(roaming).dev === statSync(dirname(local)).dev
        } catch {
          same = false
        }
      migrating = { mode: same ? 'rename' : 'copy' }
      writeMark(join(local, MIGRATING), migrating, rename)
    }
    if (migrating.mode === 'rename') {
      for (const name of ordered(entries(roaming))) {
        // Something at that name in Local that this move didn't put there gives way, set aside.
        if (existsSync(join(local, name))) setAside('fresh', [name])
        try {
          retry(() => rename(join(roaming, name), join(local, name)))
        } catch (error) {
          // Not one volume after all, found at the first entry: nothing moved yet, so copy.
          if ((error as NodeJS.ErrnoException).code !== 'EXDEV' || entries(local).length) throw error
          migrating = { mode: 'copy' }
          writeMark(join(local, MIGRATING), migrating, rename)
          break
        }
      }
      syncFolder(local)
    }
    if (migrating.mode === 'copy') {
      const copy = join(local, COPYING)
      // Roaming is untouched in this mode, and the app never ran on a copy cut short (it runs only
      // after `MIGRATED`): it is made again, what an earlier attempt placed set aside.
      rmSync(copy, { recursive: true, force: true })
      setAside('unfinished', entries(local))
      mkdirSync(copy, { mode: 0o700 })
      for (const name of entries(roaming)) retry(() => cpSync(join(roaming, name), join(copy, name), { recursive: true, preserveTimestamps: true }))
      syncTree(copy)
      for (const name of ordered(entries(copy))) rename(join(copy, name), join(local, name))
      rmdirSync(copy)
      syncFolder(local)
    }
    writeMark(join(local, MIGRATED), { mode: migrating.mode, verified: migrating.mode === 'rename' } satisfies Migrated, rename)
    rmSync(join(local, MIGRATING), { force: true })
    if (migrating.mode === 'rename')
      try {
        rmdirSync(roaming)
      } catch {
        // Lock files of a crashed instance, or something new: Roaming stays.
      }
    return { folder: local, verify: migrating.mode === 'copy' }
  } catch (error) {
    if (error instanceof Busy) return { folder: local, refusal: 'Quit the other Volplane, then open Volplane again.' }
    throw error
  }
}

// After a start on the folder: `opened` when the cache opened (without starting over) and an
// account's credentials unlocked or there are none. A copy that opened is confirmed, and on a later
// start that opened too, Roaming's originals go, in the background. A copy its start couldn't open
// stays the profile (the user may reconnect and write in it) and keeps Roaming's originals for good.
export async function settleUserData(plan: UserDataPlan, roaming: string, opened: boolean) {
  const mark = join(plan.folder, MIGRATED)
  const migrated = readMark<Migrated>(mark)
  if (!migrated || migrated.mode !== 'copy' || migrated.failed) return
  if (!opened) {
    if (!migrated.verified) writeMark(mark, { ...migrated, failed: true } satisfies Migrated, renameSync)
    return
  }
  if (plan.verify) writeMark(mark, { ...migrated, verified: true } satisfies Migrated, renameSync)
  if (plan.clean) {
    await rm(roaming, { recursive: true, force: true })
    writeMark(mark, { ...migrated, cleaned: true } satisfies Migrated, renameSync)
  }
}

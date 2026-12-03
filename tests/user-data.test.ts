// Moving Volplane's Windows folder from Roaming to Local AppData (src/main/user-data.ts). The logic
// is file moves, so it runs on both platforms here; a crash, another volume, an older Volplane
// holding its lock file and what reaches the disk are injected through node:fs.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { prepareUserData, settleUserData, userDataName, windowsUserData } from '../src/main/user-data'

let crash: ((operation: string, path: string) => void) | null = null
const removed: string[] = []
const paths = new Map<number, string>()
const flushed = new Set<string>()
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    rmSync: (path: string, options?: import('node:fs').RmOptions) => {
      crash?.('rm', String(path))
      if (fs.existsSync(path)) removed.push(String(path))
      return fs.rmSync(path, options)
    },
    cpSync: (from: string, to: string, options?: import('node:fs').CopySyncOptions) => {
      crash?.('cp', String(from))
      return fs.cpSync(from, to, options)
    },
    openSync: (path: string, ...rest: unknown[]) => {
      crash?.('open', String(path))
      const fd = (fs.openSync as (...args: unknown[]) => number)(path, ...rest)
      paths.set(fd, String(path))
      return fd
    },
    closeSync: (fd: number) => {
      paths.delete(fd)
      return fs.closeSync(fd)
    },
    fsyncSync: (fd: number) => {
      fs.fsyncSync(fd)
      flushed.add(paths.get(fd) ?? '')
    }
  }
})
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return {
    ...fs,
    rm: async (path: string, options?: import('node:fs').RmOptions) => {
      removed.push(String(path))
      return fs.rm(path, options)
    }
  }
})

const roots: string[] = []
afterEach(() => {
  crash = null
  removed.length = 0
  flushed.clear()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const FILES = {
  'mail.sqlite3': 'db',
  'mail.sqlite3-wal': 'wal',
  'mail-key.encrypted': 'key',
  'Local State': 'dpapi',
  'ai-keys.encrypted': 'keys',
  [join('accounts', 'google_1', 'credential.encrypted')]: 'secret',
  [join('accounts', 'google_1', 'grant.encrypted')]: 'grant'
}
function folders() {
  const root = mkdtempSync(join(tmpdir(), 'volplane-user-data-'))
  roots.push(root)
  const from = join(root, 'Roaming', 'Volplane'),
    to = join(root, 'Local', 'Volplane')
  for (const [name, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(from, name)), { recursive: true })
    writeFileSync(join(from, name), text)
  }
  writeFileSync(join(from, 'lockfile'), '')
  // The single-instance lock 1.1 took on its new folder before anything moved.
  mkdirSync(to, { recursive: true })
  writeFileSync(join(to, 'lockfile'), '')
  return { root, from, to }
}
const whole = (folder: string) => {
  for (const [name, text] of Object.entries(FILES)) expect(readFileSync(join(folder, name), 'utf8'), name).toBe(text)
}
// Another volume: a rename out of Roaming fails as Windows fails it.
const across = (from: string) => (source: string, target: string) => {
  if (source.startsWith(from + sep)) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' })
  renameSync(source, target)
}
// What was deleted in a folder, the move's own marks aside.
const under = (folder: string) =>
  removed.filter((path) => (path === folder || path.startsWith(folder + sep)) && !/[\\/]\.(migrat|copying)/.test(path))

it('lives in Local AppData', () => {
  expect(windowsUserData({ LOCALAPPDATA: join('C:', 'Users', 'u', 'AppData', 'Local') })).toBe(join('C:', 'Users', 'u', 'AppData', 'Local', 'Volplane'))
  expect(windowsUserData({})).toBeNull()
  // Anything but a release keeps a folder apart from the installed Volplane's.
  expect(userDataName(true)).toBe('Volplane')
  expect(userDataName(false)).toBe('Volplane Self-Built')
  expect(windowsUserData({ LOCALAPPDATA: 'L' }, userDataName(false))).toBe(join('L', 'Volplane Self-Built'))
})

it('on one volume, moves each entry by one rename and deletes nothing, also when a crash cuts it short', () => {
  const { from, to } = folders()
  // The computer goes off after two entries moved.
  let renames = 0
  const rename = (source: string, target: string) => {
    if (source.startsWith(from + sep) && ++renames === 3) throw Object.assign(new Error('the computer went off'), { code: 'EIO' })
    renameSync(source, target)
  }
  expect(() => prepareUserData(from, to, { sameVolume: true, rename })).toThrow('went off')
  expect(prepareUserData(from, to, { sameVolume: true })).toEqual({ folder: to, verify: false })
  whole(to)
  expect(readdirSync(from)).toEqual(['lockfile'])
  expect(under(from)).toEqual([])
  expect(prepareUserData(from, to, { sameVolume: true })).toEqual({ folder: to, verify: false, clean: false })
})

it('on two volumes, copies and flushes everything and leaves Roaming whole until Local has opened, on a later start', async () => {
  const { from, to } = folders()
  const rename = across(from)
  const plan = prepareUserData(from, to, { rename })
  expect(plan).toEqual({ folder: to, verify: true })
  whole(to)
  whole(from)
  expect(under(from)).toEqual([])
  // Every copied file reached the disk before it was put in place.
  for (const name of Object.keys(FILES)) expect(flushed).toContain(join(to, '.copying-from-roaming', name))
  // Opened: confirmed, and nothing in Roaming goes yet.
  await settleUserData(plan, from, true)
  whole(from)
  // A later start that opened it too: Roaming's originals go, Local stays.
  const later = prepareUserData(from, to, { rename })
  expect(later).toEqual({ folder: to, verify: false, clean: true })
  await settleUserData(later, from, true)
  expect(existsSync(from)).toBe(false)
  whole(to)
  expect(prepareUserData(from, to, { rename })).toEqual({ folder: to, verify: false, clean: false })
})

it('on two volumes, a copy cut short (never run on) is made again from Roaming, which nothing touched', () => {
  const { root, from, to } = folders()
  const rename = across(from)
  // Cut short while the copy was being put in place.
  let placed = 0
  const placing = (source: string, target: string) => {
    if (source.includes('.copying-from-roaming') && ++placed === 3) throw Object.assign(new Error('the computer went off'), { code: 'EIO' })
    rename(source, target)
  }
  expect(() => prepareUserData(from, to, { rename: placing })).toThrow('went off')
  whole(from)
  expect(prepareUserData(from, to, { rename })).toEqual({ folder: to, verify: true })
  whole(to)
  whole(from)
  // What the first attempt had placed is set aside, never deleted.
  const unfinished = readdirSync(dirname(to)).find((name) => name.startsWith('Volplane.unfinished-'))!
  expect(readdirSync(join(root, 'Local', unfinished)).length).toBe(2)
  expect(under(from)).toEqual([])
})

it('a copy its start couldn’t open stays the profile: never set aside or copied over, and Roaming stays for recovery', async () => {
  const { from, to } = folders()
  const rename = across(from)
  const plan = prepareUserData(from, to, { rename })
  // Start Over (or credentials that didn't unlock): the start goes on, on the copy.
  await settleUserData(plan, from, false)
  // The user reconnects and writes a draft there.
  writeFileSync(join(to, 'mail.sqlite3'), 'new cache with a draft')
  writeFileSync(join(to, 'accounts', 'google_1', 'credential.encrypted'), 'reconnected')
  for (let start = 0; start < 3; start++) {
    const next = prepareUserData(from, to, { rename })
    expect(next).toEqual({ folder: to, verify: false, clean: false })
    // Opening it fine later neither confirms it nor deletes Roaming's originals.
    await settleUserData(next, from, true)
  }
  expect(readFileSync(join(to, 'mail.sqlite3'), 'utf8')).toBe('new cache with a draft')
  expect(readFileSync(join(to, 'accounts', 'google_1', 'credential.encrypted'), 'utf8')).toBe('reconnected')
  expect(readdirSync(dirname(to)).filter((name) => name.startsWith('Volplane.'))).toEqual([])
  whole(from)
  expect(under(from)).toEqual([])
})

it('a copy whose first start ended before saying how it went is confirmed by the next that opens it', async () => {
  const { from, to } = folders()
  const rename = across(from)
  prepareUserData(from, to, { rename })
  writeFileSync(join(to, 'mail.sqlite3'), 'used')
  const next = prepareUserData(from, to, { rename })
  expect(next).toEqual({ folder: to, verify: true, clean: false })
  expect(readFileSync(join(to, 'mail.sqlite3'), 'utf8')).toBe('used')
  await settleUserData(next, from, true)
  expect(prepareUserData(from, to, { rename })).toEqual({ folder: to, verify: false, clean: true })
})

it('lost marks (a power cut) never cost data: both folders keep it and the start runs on Roaming', () => {
  const { from, to } = folders()
  prepareUserData(from, to, { rename: across(from) })
  // The disk lost everything written about the move, but not the copy.
  rmSync(join(to, '.migrated-from-roaming'))
  expect(prepareUserData(from, to, { rename: across(from) }).folder).toBe(from)
  whole(from)
  whole(to)
})

it('a fresh Local profile with no account gives way to Roaming’s mail, set aside rather than deleted', () => {
  const { root, from, to } = folders()
  // What a 1.1 start left before anything moved: its own Local State, settings, an empty cache.
  writeFileSync(join(to, 'Local State'), 'fresh')
  writeFileSync(join(to, 'mail.sqlite3'), '')
  mkdirSync(join(to, 'Session Storage'))
  expect(prepareUserData(from, to, { sameVolume: true }).folder).toBe(to)
  whole(to)
  const fresh = readdirSync(dirname(to)).find((name) => name.startsWith('Volplane.fresh-'))!
  expect(readFileSync(join(root, 'Local', fresh, 'Local State'), 'utf8')).toBe('fresh')
  expect(under(to)).toEqual([])
})

it('when both folders hold accounts, neither is guessed away: the start runs on Roaming’s', () => {
  const { from, to } = folders()
  mkdirSync(join(to, 'accounts', 'google_2'), { recursive: true })
  writeFileSync(join(to, 'accounts', 'google_2', 'credential.encrypted'), 'other')
  const plan = prepareUserData(from, to, { sameVolume: true })
  expect(plan.folder).toBe(from)
  expect(plan.note).toMatch(/Both/)
  whole(from)
  expect(readFileSync(join(to, 'accounts', 'google_2', 'credential.encrypted'), 'utf8')).toBe('other')
  // Local with accounts and Roaming with only a cache: Local's, and Roaming stays.
  rmSync(join(from, 'accounts'), { recursive: true })
  expect(prepareUserData(from, to, { sameVolume: true }).folder).toBe(to)
  expect(readFileSync(join(from, 'mail.sqlite3'), 'utf8')).toBe('db')
})

it('refuses to start while an older Volplane holds Roaming, and moves nothing', () => {
  const { from, to } = folders()
  crash = (operation, path) => {
    if (operation === 'open' && path === join(from, 'lockfile')) throw Object.assign(new Error('in use'), { code: 'EBUSY' })
  }
  const plan = prepareUserData(from, to, { sameVolume: true, patience: 0, sleep: () => {} })
  expect(plan.refusal).toMatch(/Quit the other Volplane/)
  whole(from)
  expect(readdirSync(to)).toEqual(['lockfile'])
  crash = null
  expect(prepareUserData(from, to, { sameVolume: true }).folder).toBe(to)
  whole(to)
})

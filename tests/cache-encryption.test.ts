// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MailRepository } from '../src/data/repository'

vi.mock('electron', () => ({ app: {}, safeStorage: {} }))
const { CacheDeclined, openKeyedCache } = await import('../src/main/cache-key')

const dirs: string[] = []
const cache = () => {
  const dir = mkdtempSync(join(tmpdir(), 'volplane-cipher-'))
  dirs.push(dir)
  return join(dir, 'mail.sqlite3')
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const account = { id: 'account_cipher', email: 'cipher-marker-7f3a@example.invalid', name: 'Cipher Marker' }
// Whether the file or its WAL holds the account's address as plain bytes.
const leaks = (path: string) =>
  [path, `${path}-wal`].some((file) => existsSync(file) && readFileSync(file).includes('cipher-marker-7f3a'))

it('a cache opened with a key holds nothing readable, and only that key opens it', () => {
  const path = cache()
  const key = randomBytes(32)
  const repo = new MailRepository(path, key)
  repo.setAccount(account)
  expect(leaks(path)).toBe(false)
  repo.close()
  expect(readFileSync(path).subarray(0, 15).toString('latin1')).not.toBe('SQLite format 3')
  expect(leaks(path)).toBe(false)
  expect(() => new MailRepository(path)).toThrow()
  expect(() => new MailRepository(path, randomBytes(32))).toThrow()
  const again = new MailRepository(path, key)
  expect(again.account()?.email).toBe(account.email)
  // Nothing spills to unencrypted temporary files.
  expect((again as unknown as { db: { pragma(name: string, options: object): unknown } }).db.pragma('temp_store', { simple: true })).toBe(2)
  again.close()
})

it('a plain cache from before is encrypted once with its mail kept', () => {
  const path = cache()
  const plain = new MailRepository(path)
  plain.setAccount(account)
  plain.close()
  expect(leaks(path)).toBe(true)
  const key = randomBytes(32)
  const encrypted = new MailRepository(path, key)
  expect(encrypted.account()?.email).toBe(account.email)
  encrypted.close()
  expect(leaks(path)).toBe(false)
  expect(() => new MailRepository(path)).toThrow()
})

it('without a key the cache is plain SQLite, as on macOS', () => {
  const path = cache()
  const repo = new MailRepository(path)
  repo.setAccount(account)
  repo.close()
  expect(readFileSync(path).subarray(0, 15).toString('latin1')).toBe('SQLite format 3')
})

// Keys kept in memory, as the DPAPI record keeps them on Windows.
const keys = (initial: Buffer | null | 'unreadable') => {
  let stored = initial
  return {
    load: async () => stored,
    create: async () => (stored = randomBytes(32)),
    setAside: async () => {
      stored = null
    }
  }
}

it('a cache whose key Windows can no longer unlock starts over only when the user agrees', async () => {
  const path = cache()
  const old = new MailRepository(path, randomBytes(32))
  old.setAccount(account)
  old.close()
  let asked = 0
  await expect(openKeyedCache(path, keys('unreadable'), async () => (asked++, false))).rejects.toBeInstanceOf(CacheDeclined)
  expect(asked).toBe(1)
  expect(existsSync(path)).toBe(true)
  const repo = await openKeyedCache(path, keys('unreadable'), async () => true)
  expect(repo.account()).toBeNull()
  repo.close()
  expect(readdirSync(join(path, '..'))).toContain('mail.sqlite3.unreadable')
})

it('a cache another key wrote is set aside too, and a lost key never reaches a readable cache', async () => {
  const path = cache()
  const old = new MailRepository(path, randomBytes(32))
  old.setAccount(account)
  old.close()
  // The record is gone (null): a new key is made, which doesn't open the old cache.
  const repo = await openKeyedCache(path, keys(null), async () => true)
  expect(repo.account()).toBeNull()
  repo.close()
  expect(readdirSync(join(path, '..'))).toContain('mail.sqlite3.unreadable')
})

it('a kept key opens its cache without asking', async () => {
  const path = cache()
  const key = randomBytes(32)
  const old = new MailRepository(path, key)
  old.setAccount(account)
  old.close()
  const repo = await openKeyedCache(path, keys(key), async () => {
    throw new Error('asked')
  })
  expect(repo.account()?.email).toBe(account.email)
  repo.close()
})

// Removing an account overwrites what the cache held for it, so a plain (macOS) file and its WAL
// keep none of its mail, in free pages or in the unused space of pages still in use.
// Supplemental: synthetic messages.
const kept = { id: 'account_kept', email: 'kept@example.invalid', name: 'Kept' }
const filled = (repo: MailRepository) => {
  repo.setAccount(account)
  repo.setAccount(kept)
  const state = { cursor: '1', lastSync: 1 }
  const message = (owner: string, marker: string, n: number) => ({
    id: `${owner}-m${n}`,
    threadId: `${owner}-t${n}`,
    from: `${marker} <sender@example.invalid>`,
    to: 'me@example.invalid',
    subject: `${marker} subject ${n}`,
    date: Date.UTC(2026, 9, 1) + n * 60000,
    labels: ['INBOX'],
    text: `${marker} ${'a body long enough to fill pages and overflow them '.repeat(40)} ${n}`,
    preview: `${marker} preview ${n}`,
    html: `<p>${marker}</p>${'<p>padding to spill into overflow pages</p>'.repeat(200)}`,
    attachments: []
  })
  const threads = (owner: string, marker: string) =>
    Array.from({ length: 300 }, (_, n) => ({ id: `${owner}-t${n}`, messages: [message(owner, marker, n)] }))
  repo.commit(account.id, threads(account.id, 'cipher-marker-7f3a'), [], state)
  repo.commit(kept.id, threads(kept.id, 'kept-marker-2b9e'), [], state)
  repo.saveSetting(`note:${account.id}`, 'cipher-marker-7f3a in a setting')
  const db = (repo as unknown as { db: { pragma(name: string, options?: object): unknown } }).db
  db.pragma('wal_checkpoint(TRUNCATE)')
  return db
}
const count = (path: string, marker: string) =>
  [path, `${path}-wal`].reduce((total, file) => {
    if (!existsSync(file)) return total
    const bytes = readFileSync(file)
    let found = 0
    for (let at = bytes.indexOf(marker); at >= 0; at = bytes.indexOf(marker, at + 1)) found++
    return total + found
  }, 0)

it.each([
  ['a plain cache', null],
  ["Windows' encrypted cache", randomBytes(32)]
])('removing an account leaves none of its mail in %s', (_, key) => {
  const path = cache()
  const repo = new MailRepository(path, key ?? undefined)
  const db = filled(repo)
  if (!key) expect(count(path, 'cipher-marker-7f3a')).toBeGreaterThan(2000)
  const secure = db.pragma('secure_delete', { simple: true })
  repo.removeAccount(account.id)
  // Without the rewrite, about 60 stale copies stay in the unused space of pages still in use.
  expect(count(path, 'cipher-marker-7f3a')).toBe(0)
  expect(existsSync(`${path}-wal`) ? readFileSync(`${path}-wal`).length : 0).toBe(0)
  expect(db.pragma('freelist_count', { simple: true })).toBe(0)
  // The other account's mail is untouched, and deletion goes back to the cache's usual setting.
  if (!key) expect(count(path, 'kept-marker-2b9e')).toBeGreaterThan(300)
  expect(repo.thread(kept.id, `${kept.id}-t7`)?.messages[0]?.subject).toBe('kept-marker-2b9e subject 7')
  expect(repo.accounts().map((a) => a.id)).toEqual([kept.id])
  expect(db.pragma('secure_delete', { simple: true })).toBe(secure)
  expect(repo.setting('storage-vacuum', (value) => value === true, false)).toBe(false)
  repo.close()
})

it('a removal with no room to rewrite the cache leaves the rewrite to the next start', () => {
  class Full extends MailRepository {
    protected override freeSpace() {
      return 0
    }
  }
  const path = cache()
  const repo = new Full(path)
  filled(repo)
  repo.removeAccount(account.id)
  expect(count(path, 'cipher-marker-7f3a')).toBeGreaterThan(0)
  expect(repo.setting('storage-vacuum', (value) => value === true, false)).toBe(true)
  repo.close()
  const reopened = new MailRepository(path)
  expect(count(path, 'cipher-marker-7f3a')).toBe(0)
  expect(reopened.setting('storage-vacuum', (value) => value === true, false)).toBe(false)
  expect(reopened.thread(kept.id, `${kept.id}-t7`)?.messages[0]?.subject).toBe('kept-marker-2b9e subject 7')
  reopened.close()
})

it('a disk too full to merge the index still removes the account, and the next start finishes it', () => {
  const path = cache()
  const repo = new MailRepository(path)
  const db = filled(repo) as { pragma(name: string, options?: object): unknown; exec(sql: string): unknown }
  // A full disk refuses the merge (as SQLITE_FULL), after the deletion that may already have
  // removed the account's credentials.
  const exec = db.exec.bind(db)
  db.exec = (sql: string) => {
    if (sql.includes("VALUES('optimize')")) throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' })
    return exec(sql)
  }
  // Accounts marks a removal before deleting its credentials; the deletion's commit takes the mark.
  repo.saveSetting(`removing-account:${account.id}`, true)
  repo.removeAccount(account.id)
  expect(repo.setting(`removing-account:${account.id}`, (value) => value === true, false)).toBe(false)
  expect(repo.accounts().map((a) => a.id)).toEqual([kept.id])
  expect(repo.thread(account.id, `${account.id}-t7`)).toBeFalsy()
  expect(repo.setting('storage-merge', (value) => value === true, false)).toBe(true)
  expect(repo.setting('storage-vacuum', (value) => value === true, false)).toBe(true)
  repo.close()
  const reopened = new MailRepository(path)
  expect(reopened.setting('storage-merge', (value) => value === true, false)).toBe(false)
  expect(reopened.setting('storage-vacuum', (value) => value === true, false)).toBe(false)
  expect(count(path, 'cipher-marker-7f3a')).toBe(0)
  expect(reopened.accounts().map((a) => a.id)).toEqual([kept.id])
  expect(reopened.thread(kept.id, `${kept.id}-t7`)?.messages[0]?.subject).toBe('kept-marker-2b9e subject 7')
  reopened.close()
})

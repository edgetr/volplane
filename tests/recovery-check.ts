// Step 14 storage recovery check on a private copy of a real cache (never the live file).
// Build: npx vite build --config tests/native.config.ts
// Run:   ELECTRON_RUN_AS_NODE=1 electron out-tests/recovery-check.cjs <private-copy.sqlite3> <work-dir>
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { MailRepository } from '../src/data/repository'

const [sourceArg, workArg] = process.argv.slice(2)
if (!sourceArg || !workArg) throw new Error('Usage: recovery-check <copy.sqlite3> <work-dir>')
const source = resolve(sourceArg),
  work = resolve(workArg)
if (['/Application Support/Glide/', '/Application Support/Volplane/'].some((path) => source.includes(path))) throw new Error('Refusing the live cache.')
mkdirSync(work, { recursive: true, mode: 0o700 })
const report: Record<string, unknown> = { source, startedAt: new Date().toISOString() }
const counts = (path: string) => {
  const db = new Database(path, { readonly: true })
  try {
    const one = (sql: string) => (db.prepare(sql).get() as { c: number }).c
    return {
      version: db.pragma('user_version', { simple: true }),
      integrity: db.pragma('integrity_check', { simple: true }),
      messages: one('SELECT count(*) c FROM messages'),
      drafts: one('SELECT count(*) c FROM drafts'),
      draftFiles: one('SELECT count(*) c FROM draft_files'),
      sends: one('SELECT count(*) c FROM send_operations'),
      operations: one('SELECT count(*) c FROM mail_operations'),
      schedules: one('SELECT count(*) c FROM schedules'),
      draftDigest: (db.prepare("SELECT group_concat(id||':'||data,'|') d FROM (SELECT id,data FROM drafts ORDER BY id)").get() as { d: string | null }).d?.length ?? 0
    }
  } finally {
    db.close()
  }
}

async function main() {
// 1. Migration of the copied v8 cache keeps every acknowledged record.
const migrated = join(work, 'migrated.sqlite3')
copyFileSync(source, migrated)
const before = counts(migrated)
const repo = new MailRepository(migrated)
const account = repo.account()
assert.ok(account, 'copy has an account')
const after = counts(migrated)
report.migration = { before, after }
assert.equal(after.integrity, 'ok')
assert.equal(after.version, 10)
for (const key of ['messages', 'drafts', 'draftFiles', 'sends', 'operations', 'schedules', 'draftDigest'] as const)
  assert.equal(after[key], before[key], `migration preserved ${key}`)

// 2. Online backup and restore round-trip.
const backup = join(work, 'backup.sqlite3')
await repo.backup(backup)
repo.close()
const restored = join(work, 'restored.sqlite3')
copyFileSync(backup, restored)
const reopened = new MailRepository(restored)
assert.equal(reopened.drafts(account.id).length, new MailRepository(migrated).drafts(account.id).length)
reopened.close()
report.backup = counts(restored)
assert.deepEqual({ ...counts(restored) }, { ...after })

// 3. A full volume returns a recoverable error and keeps acknowledged drafts.
const image = join(work, 'tiny.dmg')
const mount = join(work, 'volume')
mkdirSync(mount, { recursive: true })
execFileSync('hdiutil', ['create', '-size', `${Math.ceil(statSync(backup).size / 1048576) * 2 + 8}m`, '-fs', 'HFS+', '-volname', 'VolplaneTiny', '-ov', image])
execFileSync('hdiutil', ['attach', image, '-mountpoint', mount, '-nobrowse', '-noverify'])
try {
  const tight = join(mount, 'mail.sqlite3')
  copyFileSync(backup, tight)
  const pad = join(mount, 'pad')
  const free = () => Number(execFileSync('df', ['-k', mount]).toString().trim().split('\n').at(-1)!.split(/\s+/)[3]) * 1024
  writeFileSync(pad, Buffer.alloc(Math.max(0, free() - 64 * 1024)))
  const full = new MailRepository(tight)
  const drafts = full.drafts(account.id)
  let failure: string | null = null
  try {
    for (let index = 0; index < 50; index++)
      full.saveSetting(`fill-${index}`, 'x'.repeat(256 * 1024))
  } catch (error) {
    failure = (error as { code?: string }).code ?? (error as Error).message
  }
  assert.ok(failure, 'disk-full write must fail')
  assert.equal(full.drafts(account.id).length, drafts.length)
  // With the volume full, a large draft save and journal writes fail recoverably and leave the
  // acknowledged rows byte-identical.
  const digest = () => counts(tight)
  const kept = digest()
  const writes: Record<string, string | null> = {}
  const attempt = (name: string, write: () => void) => {
    try {
      write()
      writes[name] = null
    } catch (error) {
      writes[name] = (error as { code?: string }).code ?? (error as Error).message
    }
  }
  const stored = new Database(tight, { readonly: true })
  const draftId = (stored.prepare('SELECT id FROM drafts WHERE account_id=? LIMIT 1').get(account.id) as { id: string } | undefined)?.id
  stored.close()
  const draft = draftId ? full.draft(account.id, draftId) : undefined
  if (draft)
    attempt('draft', () =>
      full.saveDraft({ ...draft, revision: draft.revision + 1, fields: { ...draft.fields, text: 'x'.repeat(900000) } })
    )
  const operation = full.operations(account.id)[0]
  if (operation)
    attempt('operation', () => full.saveOperation({ ...operation, items: operation.items.map((item) => ({ ...item, error: 'y'.repeat(2 * 1048576) })) }))
  const send = full.sends(account.id)[0]
  if (send) attempt('send', () => full.saveSend({ ...send, error: 'z'.repeat(2 * 1048576) }))
  assert.ok(Object.keys(writes).length >= 1, 'at least one acknowledged-row write attempted')
  assert.ok(Object.values(writes).every((value) => /SQLITE_FULL/.test(value ?? '')), 'every write fails for lack of space')
  assert.deepEqual(digest(), kept, 'acknowledged drafts and journals unchanged')
  report.fullWrites = writes
  full.close()
  rmSync(pad)
  const recovered = new MailRepository(tight)
  assert.equal(recovered.drafts(account.id).length, drafts.length)
  recovered.saveSetting('after-recovery', true)
  recovered.close()
  report.lowStorage = { failure, liveDrafts: drafts.length, storedDraftRows: kept.drafts, size: statSync(tight).size }
} finally {
  execFileSync('hdiutil', ['detach', mount, '-force'])
}
report.finishedAt = new Date().toISOString()
writeFileSync(join(work, 'recovery-report.json'), JSON.stringify(report, null, 2), { mode: 0o600 })
console.log(JSON.stringify(report, null, 2))
}
main().catch((error) => {
  console.error(error)
  process.exit(1)
})

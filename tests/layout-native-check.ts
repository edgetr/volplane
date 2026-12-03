import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { MailRepository } from '../src/data/repository'
import type { Message, Thread } from '../src/shared/contracts'

// The cache's stored body layouts (src/main/layouts.ts), on a real SQLite cache: kept per account
// and message, least recently used out past their bound, gone with their message and account, and
// added to a schema-19 cache.
const directory = mkdtempSync(join(tmpdir(), 'volplane-layouts-'))
const path = join(directory, 'mail.sqlite3')
const account = { id: 'owner', email: 'owner@example.invalid', name: 'Owner' }
const other = { id: 'other', email: 'other@example.invalid', name: 'Other' }
const state = { cursor: '1', pageToken: null, lastSync: 1, windowSize: 400 }
const message = (thread: string, id: string): Message => ({
  id,
  threadId: thread,
  from: 'Ada <ada@example.invalid>',
  to: 'Owner <owner@example.invalid>',
  subject: thread,
  date: 1000,
  labels: ['INBOX'],
  text: 'Hello',
  html: '<p>Hello</p>',
  attachments: []
})
const thread = (id: string, ...messages: Message[]): Thread => ({ id, messages })
const layout = (height: number) => JSON.stringify({ height, fit: 1, wide: false, scroll: false, images: [], trackers: [], partial: false, paints: [], colors: null })

try {
  let repo = new MailRepository(path)
  repo.setAccount(account)
  repo.setAccount(other)
  repo.commit(account.id, [thread('t1', message('t1', 'm1'), message('t1', 'm2')), thread('t2', message('t2', 'm3'))], [], state)
  repo.commit(other.id, [thread('t1', message('t1', 'm1'))], [], state)
  assert.equal(repo.saveBodyLayout(account.id, 'm1', 'a', layout(100)), true)
  assert.equal(repo.saveBodyLayout(account.id, 'm1', 'b', layout(200)), true)
  assert.equal(repo.saveBodyLayout(other.id, 'm1', 'a', layout(300)), true)
  // Only for a message the cache holds.
  assert.equal(repo.saveBodyLayout(account.id, 'missing', 'a', layout(1)), false)
  assert.equal(repo.bodyLayout(account.id, 'missing', 'a'), null)
  // Per account, message and key.
  assert.equal(JSON.parse(repo.bodyLayout(account.id, 'm1', 'a')!).height, 100)
  assert.equal(JSON.parse(repo.bodyLayout(account.id, 'm1', 'b')!).height, 200)
  assert.equal(JSON.parse(repo.bodyLayout(other.id, 'm1', 'a')!).height, 300)
  assert.equal(repo.bodyLayout(account.id, 'm2', 'a'), null)
  // Kept across a restart.
  repo.close()
  repo = new MailRepository(path)
  assert.equal(JSON.parse(repo.bodyLayout(account.id, 'm1', 'a')!).height, 100)
  // The least recently used go once the bound is passed; a fresh one stays.
  const db = new Database(path)
  db.prepare("UPDATE body_layouts SET used_at=1 WHERE key='b'").run()
  const size = layout(100).length * 2
  assert.equal(repo.saveBodyLayout(account.id, 'm2', 'x', layout(500)), true)
  // Five of the same size past a bound of four and a half: the oldest goes.
  assert.equal(repo.saveBodyLayout(account.id, 'm2', 'c', layout(400), size * 4.5), true)
  const keys = (db.prepare("SELECT account_id||':'||message_id||':'||key AS k FROM body_layouts ORDER BY k").all() as { k: string }[]).map((row) => row.k)
  assert.ok(!keys.includes('owner:m1:b'), 'the least recently used went')
  assert.ok(keys.includes('owner:m2:c'), 'the new one stays')
  assert.equal(keys.length, 4)
  // One larger than a quarter of the bound isn't kept.
  assert.equal(repo.saveBodyLayout(account.id, 'm3', 'big', layout(1).padEnd(4000, ' '), 4000), false)
  // A conversation leaving the cache takes its messages' layouts.
  repo.commit(account.id, [], ['t2'], state)
  repo.saveBodyLayout(account.id, 'm2', 'd', layout(5))
  repo.commit(account.id, [], ['t1'], state)
  assert.equal(repo.bodyLayout(account.id, 'm1', 'a'), null)
  assert.equal(repo.bodyLayout(account.id, 'm2', 'd'), null)
  assert.equal(JSON.parse(repo.bodyLayout(other.id, 'm1', 'a')!).height, 300)
  // And a removed account all of its own.
  repo.removeAccount(other.id)
  assert.equal((db.prepare('SELECT count(*) AS n FROM body_layouts').get() as { n: number }).n, 0)
  repo.close()
  // A schema-19 cache (Volplane 1.0) gets the table, and the version moves on.
  db.exec('DROP TRIGGER body_layouts_message; DROP TABLE body_layouts')
  db.pragma('user_version = 19')
  db.close()
  repo = new MailRepository(path)
  repo.setAccount(account)
  repo.commit(account.id, [thread('t9', message('t9', 'm9'))], [], state)
  assert.equal(repo.saveBodyLayout(account.id, 'm9', 'a', layout(9)), true)
  repo.close()
  const reopened = new Database(path)
  assert.equal(reopened.pragma('user_version', { simple: true }), 21)
  reopened.close()
  console.log('Layout native checks passed: stored per account, message and key, kept across a restart, least recently used out past the bound, gone with their message and account, added to a schema-19 cache.')
} finally {
  rmSync(directory, { recursive: true, force: true })
}

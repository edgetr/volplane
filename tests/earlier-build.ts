import type Database from 'better-sqlite3'
import { columnsMessage, decompressBody, type StoredColumns } from '../src/data/bodies'

// A cache as a build before schema 20 (Volplane 1.0) kept its messages: each one's JSON in `data`,
// found by the earlier search index (`message_search`), and nothing for the compaction to resume.
// `change` edits a message's JSON as that build would have written it. For checks of migrations.
export function asEarlierBuild(db: Database.Database, change: (message: Record<string, unknown>) => Record<string, unknown> = (m) => m) {
  const dictionaries = new Map<string, Buffer>()
  const dictionary = (account: string, id: number | null) => {
    if (id === null) return undefined
    const key = `${account}/${id}`
    if (!dictionaries.has(key))
      dictionaries.set(key, (db.prepare('SELECT bytes FROM body_dicts WHERE account_id=? AND id=?').get(account, id) as { bytes: Buffer }).bytes)
    return dictionaries.get(key)
  }
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS message_search USING fts5(from_name,subject,body, tokenize='unicode61 remove_diacritics 2');
    CREATE TRIGGER IF NOT EXISTS message_search_delete AFTER DELETE ON messages BEGIN DELETE FROM message_search WHERE rowid=old.rowid; END;`)
  const rows = db.prepare('SELECT rowid,account_id,* FROM messages WHERE labels IS NOT NULL').all() as (StoredColumns & {
    rowid: number
    account_id: string
    body: Buffer | null
    dict: number | null
  })[]
  for (const row of rows) {
    const message = change(columnsMessage(row, row.body ? decompressBody(row.body, dictionary(row.account_id, row.dict)) : null) as Record<string, unknown>)
    db.prepare(
      `UPDATE messages SET data=?,labels=NULL,sender=NULL,recipients=NULL,cc=NULL,reply_to=NULL,subject=NULL,partial=NULL,files=NULL,
       head=NULL,body=NULL,dict=NULL,indexed=NULL WHERE rowid=?`
    ).run(JSON.stringify(message), row.rowid)
    db.prepare('DELETE FROM message_index WHERE rowid=?').run(row.rowid)
    db.prepare('INSERT INTO message_search(rowid,from_name,subject,body) VALUES(?,?,?,?)').run(
      row.rowid,
      message.from,
      message.subject,
      (message.text as string) || (message.preview as string | undefined) || ''
    )
  }
  db.prepare("DELETE FROM app_settings WHERE key='storage-compaction'").run()
}

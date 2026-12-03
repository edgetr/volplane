// Live Step 15 replay: search, read/star/trash/spam, labels, bulk archive + undo, Mark Done (F001-F007).
// Needs two owned inbound threads whose subjects contain "<marker> actions" and "<marker> attachment".
// node tests/live/replay-mail.mjs <private-evidence-dir> <marker> [user-data-dir]
import { _electron as electron } from '@playwright/test'
import { writeFileSync } from 'node:fs'
const [out, marker, data] = process.argv.slice(2)
const results = []
const record = (feature, check, ok, detail = {}) => {
  results.push({ feature, check, ok, ...detail })
  console.log(ok ? 'PASS' : 'FAIL', feature, check, JSON.stringify(detail).slice(0, 200))
}
const app = await electron.launch({ executablePath: 'release/mac-arm64/Volplane.app/Contents/MacOS/Volplane', args: [], env: { ...process.env, ...(data ? { VOLPLANE_USER_DATA: data } : {}) } })
const page = await app.firstWindow()
await page.waitForSelector('[data-thread]')
const accountId = (await page.evaluate(() => window.volplane.snapshot({}))).status.account.id
const rowFor = async (text) => page.evaluate(async (t) => (await window.volplane.snapshot({})).rows.find((r) => r.subject.includes(t))?.id, text)
const labelsOf = async (id) => [...new Set((await page.evaluate(([a, id]) => window.volplane.refreshThread({ accountId: a, id }), [accountId, id])).messages.flatMap((m) => m.labels))]
// Wait until Volplane has confirmed every queued action with Gmail (toast offers Undo/Details or is gone).
const settle = async () => {
  await page.waitForTimeout(400)
  for (let i = 0; i < 80; i++) {
    const toast = (await page.locator('.toast').allInnerTexts()).join(' ')
    const sync = (await page.evaluate(() => window.volplane.snapshot({}))).status.sync
    if (sync !== 'syncing' && (!toast || /Details/.test(toast))) break
    await page.waitForTimeout(250)
  }
  await page.waitForTimeout(500)
}
const palette = async (label) => { await page.keyboard.press('Meta+k'); await page.waitForSelector('[cmdk-input]'); await page.keyboard.type(label); await page.waitForTimeout(300); await page.keyboard.press('Enter'); await settle() }
const openThread = async (id) => { await page.locator(`[data-thread="${id}"]`).click(); await page.waitForSelector('.reader [data-message]'); await page.waitForTimeout(500) }
const back = async () => { await page.keyboard.press('Escape'); await page.waitForSelector('[data-thread]') }

let actions, attachment
for (let i = 0; i < 20 && !(actions && attachment); i++) {
  await page.evaluate(() => window.volplane.refresh({}).catch(() => null))
  for (let w = 0; w < 30 && (await page.evaluate(() => window.volplane.snapshot({}))).status.sync === 'syncing'; w++) await page.waitForTimeout(500)
  actions = await rowFor(`${marker} actions`); attachment = await rowFor(`${marker} attachment`)
  if (!(actions && attachment)) await page.waitForTimeout(3000)
}
record('setup', 'owned inbound threads cached', !!actions && !!attachment, { actions, attachment })
try {

// F007 search: Gmail and downloaded scopes.
await page.locator('[data-thread]').first().focus()
await page.keyboard.press('/'); await page.waitForSelector('input[aria-label="Search mail"]')
await page.keyboard.type(marker); await page.keyboard.press('Enter')
let gmailHits = 0
for (let i = 0; i < 30 && gmailHits < 2; i++) { await page.waitForTimeout(500); gmailHits = await page.locator('[data-thread]').count() }
record('F007', 'Gmail search finds marker threads', gmailHits >= 2, { gmailHits })
const cache = await page.evaluate(([a, q]) => window.volplane.search({ accountId: a, requestId: crypto.randomUUID(), query: q, source: 'cache' }), [accountId, marker])
record('F007', 'downloaded search finds marker threads', cache.rows.length >= 2, { rows: cache.rows.length })
await page.screenshot({ path: `${out}/r1-search.png` })
await page.keyboard.press('Escape'); await page.waitForTimeout(500); await page.keyboard.press('Escape').catch(() => {})
await page.waitForSelector('[data-thread]')

// F002 read/unread, star, trash/restore, spam/not spam on the actions thread (keyboard, provider-verified).
await openThread(actions)
const starredBefore = (await labelsOf(actions)).includes('STARRED')
await page.keyboard.press('s'); await settle()
record('F002', 'S toggles star in Gmail', (await labelsOf(actions)).includes('STARRED') !== starredBefore)
await page.keyboard.press('s'); await settle()
record('F002', 'S again restores star state', (await labelsOf(actions)).includes('STARRED') === starredBefore)
await page.keyboard.press('u'); await settle()
const unread = (await labelsOf(actions)).includes('UNREAD')
await page.keyboard.press('u'); await settle()
record('F002', 'U toggles read state in Gmail', unread !== (await labelsOf(actions)).includes('UNREAD'))
await page.keyboard.press('#'); await settle()
record('F002', '# moves to Trash', (await labelsOf(actions)).includes('TRASH'), { toast: await page.locator('[role="status"]').first().innerText().catch(() => '') })
await page.screenshot({ path: `${out}/r2-trash-toast.png` })
await page.keyboard.press('z'); await settle()
record('F002', 'Z undoes trash', !(await labelsOf(actions)).includes('TRASH') && (await labelsOf(actions)).includes('INBOX'))
await back().catch(() => {}); await openThread(actions)
await page.keyboard.press('!'); await settle()
record('F002', '! marks spam', (await labelsOf(actions)).includes('SPAM'))
await page.keyboard.press('z'); await settle()
record('F002', 'Z undoes spam', !(await labelsOf(actions)).includes('SPAM') && (await labelsOf(actions)).includes('INBOX'))

// F003 labels: create, apply, remove (provider-verified), picker on L.
const name = `Volplane ${marker}`
const label = await page.evaluate(([a, n]) => window.volplane.createLabel({ accountId: a, name: n }), [accountId, name])
const apply = async (action) => { const op = await page.evaluate(([a, t, action, l]) => window.volplane.prepareAction({ accountId: a, threadIds: [t], action, labelId: l }), [accountId, actions, action, label.id]); await page.evaluate(([a, id]) => window.volplane.executeAction({ accountId: a, id }), [accountId, op.id]); await settle() }
await apply('applyLabel')
record('F003', 'apply label', (await labelsOf(actions)).includes(label.id), { label: label.id })
await apply('removeLabel')
record('F003', 'remove label', !(await labelsOf(actions)).includes(label.id))
if (!(await page.locator('.reader').count())) await openThread(actions)
await page.keyboard.press('l'); await page.waitForTimeout(800); await page.screenshot({ path: `${out}/r3-label-picker.png` }); await page.keyboard.press('Escape')
await back()

// F004 multi-select archive and undo.
await page.locator(`[data-thread="${actions}"]`).focus(); await page.keyboard.press('x')
await page.locator(`[data-thread="${attachment}"]`).focus(); await page.keyboard.press('x')
await page.screenshot({ path: `${out}/r4-selection.png` })
await page.keyboard.press('e'); await settle()
const archived = !(await labelsOf(actions)).includes('INBOX') && !(await labelsOf(attachment)).includes('INBOX')
record('F004', 'E archives both selected', archived)
await page.keyboard.press('z'); await settle()
record('F004', 'Z restores both', (await labelsOf(actions)).includes('INBOX') && (await labelsOf(attachment)).includes('INBOX'))

// F001 Mark Done: archive from the reader with E (a counterpart reply later returns it).
await openThread(actions); await page.keyboard.press('e'); await settle()
record('F001', 'E archives the open conversation', !(await labelsOf(actions)).includes('INBOX'))
await page.screenshot({ path: `${out}/r5-after-done.png` })
record('F001', 'reader advances to the next conversation', (await page.locator('.reader').count()) > 0)

// F005/F006 palette and reader keys.
if (await page.locator('.reader').count()) await back()
await palette('Starred'); await page.waitForTimeout(800)
record('F005', 'palette runs a navigation command', (await page.locator('.tab.active, [aria-current="page"]').first().innerText().catch(() => '')).includes('Starred'))
await page.keyboard.press('g'); await page.keyboard.press('i'); await page.waitForTimeout(800)
await openThread(attachment)
await page.keyboard.press('Meta+o'); await page.waitForTimeout(800)
record('F006', '⌘O opens links/dates/attachments for the focused message', (await page.getByRole('dialog').count()) > 0)
await page.screenshot({ path: `${out}/r6-quick-open.png` })
await page.keyboard.press('Escape')

} catch (error) {
  record('run', 'replay completed without an exception', false, { error: String(error).slice(0, 300) })
} finally {
  writeFileSync(`${out}/replay-mail.json`, JSON.stringify({ marker, at: new Date().toISOString(), results }, null, 2), { mode: 0o600 })
  await app.close()
}
console.log(`${results.filter((r) => r.ok).length}/${results.length} passed`)

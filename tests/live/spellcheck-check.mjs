// Live: native macOS spellcheck in the composer (English and Turkish), suggestion replace and undo.
// node tests/live/spellcheck-check.mjs <private-evidence-dir> <user-data-copy>
import { _electron as electron } from '@playwright/test'
import { writeFileSync } from 'node:fs'
const [out, data] = process.argv.slice(2)
const app = await electron.launch({ executablePath: 'release/mac-arm64/Volplane.app/Contents/MacOS/Volplane', args: [], env: { ...process.env, VOLPLANE_USER_DATA: data } })
const page = await app.firstWindow()
await page.waitForSelector('[data-thread]')
await app.evaluate(({ BrowserWindow, Menu }) => {
  globalThis.__items = []
  Menu.prototype.popup = function () { globalThis.__items.push(this.items.map((item) => item.label || item.role || item.type)) }
  const contents = BrowserWindow.getAllWindows().find((w) => w.isVisible()).webContents
  globalThis.__menus = []
  contents.on('context-menu', (_e, p) => globalThis.__menus.push({ word: p.misspelledWord, suggestions: p.dictionarySuggestions, editable: p.isEditable }))
})
const accountId = (await page.evaluate(() => window.volplane.snapshot({}))).status.account.id
const before = new Set((await page.evaluate((a) => window.volplane.drafts({ accountId: a }), accountId)).map((d) => d.id))
await page.locator('[data-thread]').first().focus()
await page.keyboard.press('c'); await page.waitForSelector('.composer .ProseMirror')
await page.locator('.composer .ProseMirror').click()
await page.keyboard.type('This sentense has a typo in the middle of an ordinary English paragraph. ')
await page.keyboard.press('Enter')
await page.keyboard.type('Merhba arkadaşlar, bugün toplantıya katılabilecek misiniz? ')
await page.waitForTimeout(4000)
const results = []
for (const word of ['sentense', 'Merhba']) {
  const box = await page.locator('.composer .ProseMirror').evaluate((root, word) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); let node
    while ((node = walker.nextNode())) { const i = node.textContent.indexOf(word); if (i >= 0) { const r = document.createRange(); r.setStart(node, i + 1); r.setEnd(node, i + 2); const b = r.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 } } }
  }, word)
  await app.evaluate(({ BrowserWindow }, box) => {
    const w = BrowserWindow.getAllWindows().find((w) => w.isVisible()); w.focus()
    for (const type of ['mouseDown', 'mouseUp']) w.webContents.sendInputEvent({ type, x: Math.round(box.x), y: Math.round(box.y), button: 'right', clickCount: 1 })
  }, box); await page.waitForTimeout(2000)
  results.push({ ...(await app.evaluate(() => globalThis.__menus)).at(-1), menu: (await app.evaluate(() => globalThis.__items)).at(-1) })
}
const english = results[0]
let replaced = null, undone = null
const choice = results[1]?.menu?.[0]
if (choice && choice !== 'No guesses') {
  await app.evaluate(({ BrowserWindow }, word) => BrowserWindow.getAllWindows().find((w) => w.isVisible()).webContents.replaceMisspelling(word), choice)
  await page.waitForTimeout(400); replaced = await page.locator('.composer .ProseMirror').innerText()
  await page.keyboard.press('Meta+z'); await page.waitForTimeout(400); undone = await page.locator('.composer .ProseMirror').innerText()
}
await page.screenshot({ path: `${out}/spellcheck-composer.png` })
const created = (await page.evaluate((a) => window.volplane.drafts({ accountId: a }), accountId)).filter((d) => !before.has(d.id))
for (const d of created) await page.evaluate(([a, d]) => window.volplane.discardDraft({ accountId: a, id: d.id, revision: d.revision }), [accountId, d])
writeFileSync(`${out}/spellcheck.json`, JSON.stringify({ results, replaced, undone, discardedDrafts: created.length }, null, 2), { mode: 0o600 })
console.log(JSON.stringify({ results, replaced, undone }))
await app.close()

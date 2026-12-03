// Live, no inference: writing preferences add/edit/remove persist across restarts in Settings (F041);
// composer IME composition commits in place, keeps focus and fires no mail command (F029).
// node tests/live/ai-local-check.mjs <private-evidence-dir> <marker>
import { _electron as electron } from '@playwright/test'
import { writeFileSync } from 'node:fs'
const [out, marker] = process.argv.slice(2)
const results = []
const record = (feature, check, ok, detail = {}) => {
  results.push({ feature, check, ok, ...detail })
  console.log(ok ? 'PASS' : 'FAIL', feature, check, JSON.stringify(detail).slice(0, 200))
}
let app, page, accountId
// Quit must finish promptly; a hang is a finding, not something to wait out.
const close = async () => {
  const pid = app.process().pid
  const done = await Promise.race([app.close().then(() => true), new Promise((r) => setTimeout(() => r(false), 20000))])
  if (!done) {
    record('run', 'quit finished within 20 s', false)
    process.kill(pid, 'SIGKILL')
  }
}
const launch = async () => {
  app = await electron.launch({ executablePath: 'release/mac-arm64/Volplane.app/Contents/MacOS/Volplane', args: [] })
  page = await app.firstWindow()
  await page.waitForSelector('[data-thread]')
  accountId = (await page.evaluate(() => window.volplane.snapshot({}))).status.account.id
}
const preferences = () => page.evaluate((a) => window.volplane.aiPreferences({ accountId: a }), accountId)
const openSection = async () => {
  await page.keyboard.press('Meta+,'); await page.waitForSelector('.settings-nav')
  await page.locator('.settings-nav').getByRole('button', { name: 'AI', exact: true }).click()
  await page.waitForSelector('[aria-label="Writing preferences"]')
}
const text = `${marker} keep replies under five sentences`
try {
  await launch()
  const before = await preferences()
  await openSection()
  await page.getByLabel('New writing preference').fill(text); await page.keyboard.press('Enter'); await page.waitForTimeout(500)
  const added = (await preferences()).find((p) => p.text === text)
  record('F041', 'preference added from Settings', !!added)
  const row = page.locator('.preference-row', { hasText: text })
  await row.getByRole('button', { name: 'Edit' }).click()
  await page.getByLabel('Edit preference').fill(`${text}, edited`); await page.keyboard.press('Enter'); await page.waitForTimeout(500)
  await page.screenshot({ path: `${out}/p1-preferences.png` })
  await close(); await launch()
  const restored = (await preferences()).find((p) => p.id === added?.id)
  record('F041', 'edit persists across restart under the same ID', restored?.text === `${text}, edited`)
  const status = await page.evaluate(() => window.volplane.aiStatus({}))
  record('F041', 'saving preferences makes no AI request', status.request === null)
  await openSection()
  await page.getByRole('button', { name: `Remove ${text}, edited` }).click(); await page.waitForTimeout(500)
  await close(); await launch()
  record('F041', 'removal persists across restart; other preferences untouched', JSON.stringify(await preferences()) === JSON.stringify(before))

  // F029: IME composition in the composer.
  const drafts = new Set((await page.evaluate((a) => window.volplane.drafts({ accountId: a }), accountId)).map((d) => d.id))
  const rowsBefore = (await page.evaluate(() => window.volplane.snapshot({}))).rows.length
  await page.locator('[data-thread]').first().focus(); await page.keyboard.press('c'); await page.waitForSelector('.composer .ProseMirror')
  await page.locator('.composer .ProseMirror').click()
  await page.keyboard.type(`${marker} `)
  const cdp = await page.context().newCDPSession(page)
  for (const step of ['n', 'ni', 'nih', 'niho', 'nihon']) await cdp.send('Input.imeSetComposition', { text: step, selectionStart: step.length, selectionEnd: step.length })
  await cdp.send('Input.insertText', { text: '日本 e#!' })
  await page.waitForTimeout(400)
  const body = await page.locator('.composer .ProseMirror').innerText()
  record('F029', 'IME text commits into the composer, including command letters', body.includes('日本 e#!'), { body: body.slice(0, 80) })
  record('F029', 'focus stays in the editor and no mail command ran', (await page.evaluate(() => !!document.activeElement?.closest('.ProseMirror'))) && (await page.evaluate(() => window.volplane.snapshot({}))).rows.length === rowsBefore)
  await page.screenshot({ path: `${out}/p2-ime-composer.png` })
  await page.keyboard.press('Meta+s'); await page.waitForTimeout(800)
  for (const d of (await page.evaluate((a) => window.volplane.drafts({ accountId: a }), accountId)).filter((d) => !drafts.has(d.id)))
    await page.evaluate(([a, d]) => window.volplane.discardDraft({ accountId: a, id: d.id, revision: d.revision }), [accountId, d])
} catch (error) {
  record('run', 'completed without an exception', false, { error: String(error).slice(0, 300) })
} finally {
  writeFileSync(`${out}/ai-local-check.json`, JSON.stringify({ marker, at: new Date().toISOString(), results }, null, 2), { mode: 0o600 })
  await app?.close().catch(() => {})
}
console.log(`${results.filter((r) => r.ok).length}/${results.length} passed`)

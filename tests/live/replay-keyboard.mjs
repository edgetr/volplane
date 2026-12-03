// Live Step 15 replay: palette, G-sequences and reader message keys (F005, F006).
// node tests/live/replay-keyboard.mjs <private-evidence-dir>
import { _electron as electron } from '@playwright/test'
import { writeFileSync } from 'node:fs'
const out = process.argv[2]
const app = await electron.launch({ executablePath: 'release/mac-arm64/Volplane.app/Contents/MacOS/Volplane', args: [] })
const page = await app.firstWindow(); await page.waitForSelector('[data-thread]')
const results = []
await page.locator('[data-thread]').first().focus()
await page.keyboard.press('Meta+k'); await page.waitForSelector('[cmdk-input]'); await page.keyboard.type('Starred'); await page.waitForTimeout(300); await page.keyboard.press('Enter'); await page.waitForTimeout(1500)
results.push({ feature: 'F005', check: 'palette runs Go to Starred', ok: (await page.locator('[aria-current="page"]').first().innerText().catch(() => '')).includes('Starred') })
await page.screenshot({ path: `${out}/r7-starred-view.png` })
await page.keyboard.press('g'); await page.keyboard.press('i'); await page.waitForTimeout(1200)
results.push({ feature: 'F005', check: 'G I returns to Inbox', ok: (await page.locator('[aria-current="page"]').first().innerText().catch(() => '')).includes('Inbox') })
const multi = await page.evaluate(async () => (await window.volplane.snapshot({})).rows.find((r) => r.count >= 3)?.id)
await page.locator(`[data-thread="${multi}"]`).click(); await page.waitForSelector('.reader [data-message]'); await page.waitForTimeout(800)
const expanded = async () => page.locator('.message:not(.collapsed)').count()
const before = await expanded(); await page.keyboard.press('Shift+o'); await page.waitForTimeout(600); const all = await expanded()
results.push({ feature: 'F006', check: '⇧O expands all messages', ok: all > before, before, all })
await page.keyboard.press('p'); await page.waitForTimeout(400)
results.push({ feature: 'F006', check: 'P moves message focus', ok: await page.evaluate(() => !!document.activeElement?.closest('[data-message]')) })
await page.keyboard.press('Meta+o'); await page.waitForTimeout(800)
results.push({ feature: 'F006', check: '⌘O opens links/dates/attachments', ok: (await page.getByRole('dialog').count()) > 0 })
await page.screenshot({ path: `${out}/r6-quick-open.png` })
await page.keyboard.press('Escape')
writeFileSync(`${out}/replay-keyboard.json`, JSON.stringify(results, null, 2), { mode: 0o600 })
console.log(JSON.stringify(results))
await app.close()

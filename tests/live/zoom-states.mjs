// Live: theme/zoom/density combinations persist across restart; inbox, thread and focus restoration captured (F013).
// node tests/live/zoom-states.mjs <private-evidence-dir> <user-data-dir>  (restores the original settings)
import { _electron as electron } from '@playwright/test'
const [out, data] = process.argv.slice(2)
const launch = () => electron.launch({ executablePath: 'release/mac-arm64/Volplane.app/Contents/MacOS/Volplane', args: [], env: { ...process.env, VOLPLANE_USER_DATA: data } })
let app = await launch(), page = await app.firstWindow()
await page.waitForSelector('[data-thread]')
const base = await page.evaluate(() => window.volplane.settings({}))
for (const [theme, scale, density] of [['light', 150, 'compact'], ['dark', 200, 'comfortable'], ['dark', 100, 'compact']]) {
  await page.evaluate((s) => window.volplane.saveSettings(s), { ...base, theme, textScale: scale, density })
  await app.close(); app = await launch(); page = await app.firstWindow(); await page.waitForSelector('[data-thread]'); await page.waitForTimeout(800)
  const tag = `${theme}-${scale}-${density}`
  await page.screenshot({ path: `${out}/zoom-${tag}-inbox.png` })
  await page.locator('[data-thread]').nth(1).focus(); await page.keyboard.press('Enter'); await page.waitForSelector('.reader [data-message]'); await page.waitForTimeout(1500)
  await page.screenshot({ path: `${out}/zoom-${tag}-thread.png` })
  await page.keyboard.press('Escape'); await page.waitForTimeout(500)
  await page.screenshot({ path: `${out}/zoom-${tag}-focus-restored.png` })
}
await page.evaluate((s) => window.volplane.saveSettings(s), base)
await app.close()

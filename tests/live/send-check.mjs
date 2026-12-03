// Live: compose and send through the real composer to the owned counterpart mailbox.
// node tests/live/send-check.mjs <private-evidence-dir> <marker>
import { _electron as electron } from '@playwright/test'
import { writeFileSync } from 'node:fs'
const [out, marker] = process.argv.slice(2)
const log = (name, value) => writeFileSync(`${out}/${name}`, JSON.stringify(value, null, 2), { mode: 0o600 })
const app = await electron.launch({ executablePath: 'release/mac-arm64/Volplane.app/Contents/MacOS/Volplane', args: [] })
const page = await app.firstWindow()
await page.waitForSelector('[data-thread]')
await page.locator('[data-thread]').first().focus()
await page.keyboard.press('c')
await page.waitForSelector('.composer')
await page.waitForTimeout(800)
await page.keyboard.type('g.egesuren@gmail.com')
await page.locator('.composer input[aria-label="Subject"], .composer [aria-label="Subject"]').first().fill(`${marker} From identity check`)
await page.locator('.composer .ProseMirror').click()
await page.keyboard.type(`${marker} sent from Volplane to verify the authorized From identity.`)
await page.waitForTimeout(1500)
log('11-composer.json', { text: await page.locator('.composer').innerText() })
await page.screenshot({ path: `${out}/11-composer-from.png` })
await page.keyboard.press('Meta+Enter')
await page.waitForTimeout(2000)
await page.screenshot({ path: `${out}/12-undo-countdown.png` })
const accountId = (await page.evaluate(() => window.volplane.snapshot({}))).status.account.id
let sends = []
for (let i = 0; i < 30; i++) {
  await page.waitForTimeout(2000)
  sends = (await page.evaluate((id) => window.volplane.sends({ accountId: id }), accountId)).filter((s) => JSON.stringify(s).includes(marker))
  if (sends.some((s) => ['accepted', 'failed', 'cancelled'].includes(s.state))) break
}
log('13-send-journal.json', sends.map((s) => ({ id: s.id, state: s.state, messageId: s.messageId, confirmation: s.confirmation, attempts: s.attempts })))
await app.close()
console.log(JSON.stringify(sends.map((s) => s.state)))

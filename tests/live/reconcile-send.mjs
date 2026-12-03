// Live: reconcile an interrupted send against Gmail Sent (never resends).
// node tests/live/reconcile-send.mjs <private-evidence-dir> <send-id>
import { _electron as electron } from '@playwright/test'
import { writeFileSync } from 'node:fs'
const [out, id] = process.argv.slice(2)
const app = await electron.launch({ executablePath: 'release/mac-arm64/Volplane.app/Contents/MacOS/Volplane', args: [] })
const page = await app.firstWindow()
await page.waitForSelector('[data-thread]')
const accountId = (await page.evaluate(() => window.volplane.snapshot({}))).status.account.id
const pick = async () => (await page.evaluate((a) => window.volplane.sends({ accountId: a }), accountId)).find((s) => s.id === id)
let s = await pick(); console.log('on launch', s.state, s.error)
if (s.state === 'uncertain') { s = await page.evaluate(([a, i]) => window.volplane.reconcileSend({ accountId: a, id: i }), [accountId, id]); console.log('after reconcile', s.state, s.confirmation, s.error) }
writeFileSync(`${out}/14-send-reconciled.json`, JSON.stringify({ id: s.id, state: s.state, confirmation: s.confirmation, providerMessageId: s.providerMessageId, attempts: s.attempts, messageId: s.messageId, error: s.error }, null, 2), { mode: 0o600 })
await app.close()

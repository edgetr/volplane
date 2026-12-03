// Live, no owner steps: closing Ask AI while an answer is still streaming cancels the request on every
// close path (Escape and the close control), and nothing is re-sent after the close (S12-C03).
// node tests/live/ask-close-check.mjs <private-evidence-dir>
// Preconditions as for ai-byok-check.mjs: the owner's key saved, mail sharing allowed, a free model selected.
import { _electron as electron } from '@playwright/test'
import { writeFileSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
const [out] = process.argv.slice(2)
const results = []
const record = (row, check, ok, detail = {}) => {
  results.push({ row, check, ok: !!ok, ...detail })
  console.log(ok ? 'PASS' : 'FAIL', row, check, JSON.stringify(detail).slice(0, 240))
}
const SPY = readFileSync(resolve('tests/live/ai-spy.cjs'), 'utf8')
const app = await electron.launch({ executablePath: 'release/mac-arm64/Volplane.app/Contents/MacOS/Volplane', args: [] })
const page = await app.firstWindow()
await page.waitForFunction(() => !!window.volplane)
await app.evaluate(SPY)
await page.waitForSelector('[data-thread]')
const call = (method, input) => page.evaluate(([m, i]) => window.volplane[m](i), [method, input])
const status = () => call('aiStatus', {})
const generations = async () => (await app.evaluate(() => globalThis.__requests)).filter((r) => /\/chat\/completions$/.test(r.path)).length
let s = await status()
for (let i = 0; i < 60 && s.modelState !== 'ready'; i++) { await page.waitForTimeout(500); s = await status() }
const free = s.provider === 'openrouter' && (s.selectedModel === 'openrouter/free' || !!s.models.find((m) => m.slug === s.selectedModel)?.free)
record('precondition', 'a free OpenRouter model is selected', s.connection === 'connected' && free, { provider: s.provider, selected: s.selectedModel })
if (s.connection === 'connected' && free) {
  for (const [name, close] of [
    ['Escape', () => page.keyboard.press('Escape')],
    ['close control', () => page.locator('.ask-panel button[aria-label="Close"]').click()]
  ]) {
    await page.keyboard.press('Escape').catch(() => {})
    await page.keyboard.press('Meta+j'); await page.waitForSelector('input[aria-label="Ask AI"]')
    if (await page.locator('.ask-panel button[aria-label="New chat"]:not([disabled])').count()) await page.locator('.ask-panel button[aria-label="New chat"]').click()
    await page.locator('input[aria-label="Ask AI"]').fill('Summarize everything I received this month in detail, message by message.'); await page.keyboard.press('Enter')
    // Wait for text to stream (the free router may take minutes to start); a request that completes first is noted.
    const start = Date.now()
    while (Date.now() - start < 660000) { s = await status(); if (!s.request || s.request.state !== 'streaming' || s.request.text.length > 0) break; await page.waitForTimeout(300) }
    if (s.request?.state !== 'streaming') {
      record('S12-C03', `${name}: the answer ${s.request?.state ?? 'ended'} before it could be closed mid-stream (free-model timing; not exercised)`, false, { state: s.request?.state ?? null })
      continue
    }
    const sent = await generations()
    await close()
    const closed = Date.now()
    while (Date.now() - closed < 30000) { s = await status(); if (!s.request || s.request.state !== 'streaming') break; await page.waitForTimeout(200) }
    await page.waitForTimeout(3000)
    record('S12-C03', `${name}: closing Ask AI mid-stream cancels the request and nothing is re-sent`, s.request?.state === 'cancelled' && (await generations()) === sent && (await page.locator('input[aria-label="Ask AI"]').count()) === 0, { state: s.request?.state ?? null, requestsAfter: (await generations()) - sent })
  }
}
writeFileSync(`${out}/ask-close-check.json`, JSON.stringify({ at: new Date().toISOString(), results }, null, 2), { mode: 0o600 })
await app.close()
const failed = results.filter((r) => !r.ok).length
console.log(`${results.length - failed}/${results.length} passed`)
process.exit(failed ? 1 : 0)

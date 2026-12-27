// Owner-present helper: attaches to the Volplane window that a running live script launched
// (through Chromium's DevToolsActivePort in the user-data directory), opens Settings › AI with
// the named provider selected and the key field focused, so the owner only pastes the key and
// presses Enter. Once the provider has verified the key it exits; the key is all AI needs. It never
// reads, logs or types a key.
// node tests/live/ai-key-entry.mjs <user-data-dir> [provider]   (default provider: openrouter)
import { chromium } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
const [data, provider = 'openrouter'] = process.argv.slice(2)
const LABELS = { openai: 'OpenAI', anthropic: 'Anthropic', openrouter: 'OpenRouter' }
const [port] = readFileSync(join(data, 'DevToolsActivePort'), 'utf8').split('\n')
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port.trim()}`)
const pages = browser.contexts().flatMap((context) => context.pages())
// The main window carries the bridge and the mail layout; composer windows carry only a composer.
let page = null
for (const candidate of pages) {
  const main = await candidate
    .evaluate(() => typeof window.volplane?.aiStatus === 'function' && !!document.querySelector('.settings-nav, [data-thread], .reader, .inbox, nav'))
    .catch(() => false)
  if (main) { page = candidate; break }
}
if (!page) { console.error('No Volplane main window found.'); process.exit(2) }
const status = () => page.evaluate(() => window.volplane.aiStatus({}))
for (let i = 0; i < 4 && (await page.locator('.reader, [role="dialog"], .settings-nav').count()); i++) { await page.keyboard.press('Escape'); await page.waitForTimeout(300) }
await page.keyboard.press('Meta+,'); await page.waitForSelector('.settings-nav')
await page.locator('.settings-nav').getByRole('button', { name: 'AI', exact: true }).click()
await page.waitForSelector('.ai-provider')
await page.locator('.ai-provider .segmented button[aria-pressed]', { hasText: LABELS[provider] }).click(); await page.waitForTimeout(300)
await page.bringToFront()
await page.locator('.ai-provider input[type="password"]').focus()
console.log(`READY key: Settings › AI open with ${LABELS[provider]} selected and the key field focused; paste the key and press Enter`)
let s = await status()
for (let i = 0; i < 180 && !(s.provider === provider && s.connection === 'connected' && s.modelState === 'ready'); i++) { await page.waitForTimeout(5000); s = await status() }
if (!(s.provider === provider && s.connection === 'connected' && s.modelState === 'ready')) { console.error('The key was not verified within 15 minutes.'); process.exit(1) }
console.log(`verified: ${LABELS[provider]} key ending in ${s.providers.find((p) => p.provider === provider)?.lastFour}, ${s.models.length} models`)
process.exit(0)

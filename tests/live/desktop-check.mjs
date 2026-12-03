// Live Step 13 on the packaged build: notifications per preview/badge setting from real incoming mail,
// exactly-once and click-to-thread (click emitted in-process; the real macOS click is an owner check on the
// signed build), print/PDF of selected messages only, From identity, settings persistence and
// light/dark keyboard-focus captures of every settings section.
// node tests/live/desktop-check.mjs <private-evidence-dir> <marker> <print-thread-subject>
// After "READY a" send "<marker> a" from the counterpart; after "READY b" send "<marker> b".
// A trailing "ui" argument reruns only the persistence and capture part.
import { _electron as electron } from '@playwright/test'
import { writeFileSync, existsSync, statSync, unlinkSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
const [out, marker, printSubject, phase = 'all'] = process.argv.slice(2)
const results = []
const record = (criterion, check, ok, detail = {}) => {
  results.push({ criterion, check, ok, ...detail })
  console.log(ok ? 'PASS' : 'FAIL', criterion, check, JSON.stringify(detail).slice(0, 200))
}
const save = (name, value) => writeFileSync(`${out}/${name}`, JSON.stringify(value, null, 2), { mode: 0o600 })
let app, page, accountId, original
const launch = async () => {
  app = await electron.launch({ executablePath: 'release/mac-arm64/Volplane.app/Contents/MacOS/Volplane', args: [] })
  page = await app.firstWindow()
  await page.waitForSelector('[data-thread]')
  accountId = (await page.evaluate(() => window.volplane.snapshot({}))).status.account.id
  await app.evaluate(({ Notification }) => {
    globalThis.__notes = []
    const show = Notification.prototype.show
    Notification.prototype.show = function () {
      globalThis.__notes.push({ title: this.title, body: this.body, at: Date.now() })
      globalThis.__last = this
      return show.call(this)
    }
  })
}
const call = (method, input) => page.evaluate(([m, i]) => window.volplane[m](i), [method, input])
const notes = () => app.evaluate(() => globalThis.__notes)
const badge = () => app.evaluate(({ app }) => app.dock?.getBadge() ?? '')
const refresh = async () => { await call('refresh', {}).catch(() => null); for (let i = 0; i < 40 && (await call('snapshot', {})).status.sync === 'syncing'; i++) await page.waitForTimeout(500) }
const arrival = async (subject) => {
  for (let i = 0; i < 60; i++) {
    await refresh()
    const row = (await call('snapshot', {})).rows.find((r) => r.subject === subject)
    if (row) return row
    await page.waitForTimeout(5000)
  }
  return null
}

try {
  await launch()
  original = await call('settings', {})
  save('d00-settings-original.json', original)
  if (phase === 'all') {

  // S13-C02 variant a: sender preview, badge on.
  await call('saveSettings', { ...original, notifications: true, notificationPreview: 'sender', badge: true })
  await refresh()
  let before = (await notes()).length
  console.log('READY a')
  const a = await arrival(`${marker} a`)
  await page.waitForTimeout(1500)
  let fresh = (await notes()).slice(before)
  record('S13-C02', 'one notification for the new message, sender + subject only', fresh.length === 1 && fresh[0].body === `${marker} a` && !fresh[0].title.includes('@'), { fresh })
  const unread = (await call('snapshot', {})).rows.filter((r) => r.unread).length
  record('S13-C02', 'badge shows the unread inbox count', (await badge()) === String(unread), { badge: await badge(), unread })
  await app.evaluate(() => globalThis.__last.emit('click'))
  await page.waitForSelector('.reader h2'); await page.waitForTimeout(800)
  record('S13-C02', 'click opens the notified conversation', (await page.locator('.reader h2').innerText()).includes(`${marker} a`))
  await page.screenshot({ path: `${out}/d01-opened-from-notification.png` })
  await refresh(); await page.waitForTimeout(1500)
  record('S13-C02', 'a repeated sync does not notify again', (await notes()).length === before + 1)
  await page.keyboard.press('Escape')

  // Variant b: hidden preview, badge off.
  await call('saveSettings', { ...original, notifications: true, notificationPreview: 'hidden', badge: false })
  before = (await notes()).length
  console.log('READY b')
  await arrival(`${marker} b`)
  await page.waitForTimeout(1500)
  fresh = (await notes()).slice(before)
  record('S13-C02', 'hidden preview shows no sender, subject or body', fresh.length === 1 && fresh[0].title === 'New mail' && fresh[0].body === '', { fresh })
  record('S13-C02', 'badge off clears the Dock badge', (await badge()) === '', { badge: await badge() })
  const test = await call('testNotification', {})
  record('S13-C02', 'permission state is reported honestly', typeof test.shown === 'boolean' && (test.shown || !!test.error), test)

  // S13-C03 From identity and print of selected messages only.
  const identities = await call('identities', { accountId })
  record('S13-C03', 'only verified From identities, the account primary first', identities.length >= 1 && identities[0].primary, { identities: identities.map((i) => ({ email: i.email, primary: i.primary })) })
  const printThread = (await call('snapshot', {})).rows.find((r) => r.subject === printSubject)?.id
  const thread = await call('thread', { id: printThread })
  const chosen = [thread.messages[0].id, thread.messages.at(-1).id]
  const skipped = thread.messages.slice(1, -1)
  const pdf = `${out}/d02-selected.pdf`
  if (existsSync(pdf)) unlinkSync(pdf)
  await app.evaluate(({ dialog }, pdf) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: pdf }) }, pdf)
  const printed = await call('printMessages', { accountId, threadId: printThread, messageIds: chosen, pdf: true })
  const text = existsSync(pdf) ? execFileSync('pdftotext', [pdf, '-']).toString() : ''
  const dates = (m) => new Date(m.date).toISOString()
  save('d02-print.json', { printed, bytes: existsSync(pdf) ? statSync(pdf).size : 0, mode: existsSync(pdf) ? (statSync(pdf).mode & 0o777).toString(8) : null, chosen: chosen.length, skipped: skipped.length, messages: thread.messages.map((m) => ({ id: m.id, date: dates(m), chosen: chosen.includes(m.id) })) })
  record('S13-C03', 'PDF is owner-only and holds exactly the selected messages', existsSync(pdf) && (statSync(pdf).mode & 0o077) === 0 && (text.match(/^Date /gm) ?? []).length === chosen.length, { headers: (text.match(/^Date /gm) ?? []).length, of: thread.messages.length })

  }
  // S13-C04/C05 settings persistence and light/dark keyboard captures.
  const changed = { ...original, theme: 'dark', density: 'comfortable', textScale: 125, notificationPreview: 'full', badge: true }
  await call('saveSettings', changed)
  await app.close(); await launch(); await page.waitForTimeout(1200)
  const restored = await call('settings', {})
  record('S13-C04', 'theme, density, zoom and privacy settings persist across restart', JSON.stringify(restored) === JSON.stringify(changed), { restored })
  for (const theme of ['dark', 'light']) {
    await call('saveSettings', { ...changed, theme, textScale: 100 })
    // Settings saved over IPC apply to the renderer on its next load (the Settings UI applies them live).
    await page.reload(); await page.waitForSelector('[data-thread]'); await page.waitForTimeout(500)
    if (!(await page.locator('.settings-nav').count())) await page.keyboard.press('Meta+,')
    await page.waitForSelector('.settings-nav')
    for (const section of ['Account', 'Appearance', 'Notifications', 'Splits', 'Snippets', 'Signatures', 'AI']) {
      const button = page.locator('.settings-nav').getByRole('button', { name: section, exact: true })
      if (!(await button.count())) continue
      await button.focus(); await page.keyboard.press('Enter'); await page.waitForTimeout(300)
      await page.keyboard.press('Tab'); await page.waitForTimeout(150)
      await page.screenshot({ path: `${out}/d10-${theme}-${section.toLowerCase()}.png` })
    }
    for (let i = 0; i < 3 && (await page.locator('.settings-nav').count()); i++) { await page.keyboard.press('Escape'); await page.waitForTimeout(300) }
  }
  const contactThread = (await call('snapshot', {})).rows.find((r) => r.subject === `${marker} a`)?.id
  await page.locator(`[data-thread="${contactThread}"]`).focus(); await page.keyboard.press('Enter')
  await page.waitForSelector('.reader [data-message]'); await page.waitForTimeout(800)
  await page.screenshot({ path: `${out}/d11-light-contact-panel.png` })
  await page.keyboard.press('Escape')
} catch (error) {
  record('run', 'completed without an exception', false, { error: String(error).slice(0, 300) })
} finally {
  if (original) await call('saveSettings', original).catch(() => {})
  save('desktop-check.json', { marker, at: new Date().toISOString(), results })
  await app?.close().catch(() => {})
}
console.log(`${results.filter((r) => r.ok).length}/${results.length} passed`)

// Electron check against a private COPY of the real cache, with no mail credentials.
// VOLPLANE_USER_DATA=<private copy named volplane-noise-*> node tests/live/noise-check.mjs
// No inference or provider writes. Screenshots, if requested, stay in the private copy.
import assert from 'node:assert/strict'
import { _electron as electron } from '@playwright/test'
import { basename, resolve } from 'node:path'
import { chmodSync, realpathSync } from 'node:fs'

const profile = realpathSync(process.env.VOLPLANE_USER_DATA || '')
assert.ok(basename(profile).startsWith('volplane-noise-'), 'Use a private profile copy.')
const env = { ...process.env, VOLPLANE_USER_DATA: profile }
delete env.ELECTRON_RUN_AS_NODE
delete env.VOLPLANE_TEST_CACHE_DIRECTORY
let app, page, accountId, threadId, original
const launch = async () => {
  app = await electron.launch({
    ...(process.env.VOLPLANE_EXECUTABLE
      ? { executablePath: process.env.VOLPLANE_EXECUTABLE, args: [] }
      : { args: [resolve('out/main/index.js')] }),
    env,
    timeout: 20000
  })
  page = await app.firstWindow()
  await page.waitForFunction(() => !!window.volplane)
  await page.waitForSelector('[data-thread]')
}
const workflow = () => page.evaluate((accountId) => window.volplane.workflow({ accountId }), accountId)
// The copied cache can hold unrelated pending timers/sends. Exit this isolated process directly;
// no composer is edited by this check, and every correction has already been acknowledged.
const close = async () => {
  if (!app || app.process().exitCode !== null) return
  const exited = new Promise((done) => app.process().once('exit', done))
  await app.evaluate(({ app }) => app.exit(0)).catch(() => {})
  await exited
}
const inNoise = async () => {
  const view = await workflow()
  const id = view.state.splits.find((split) => split.kind === 'noise').id
  return view.splits.find((split) => split.id === id).rows.some((row) => row.id === threadId)
}
const more = async (label) => {
  await page.locator('.thread-actions').getByRole('button', { name: 'More', exact: true }).click()
  await page.getByRole('menuitem', { name: label, exact: true }).click()
}
const waitCorrection = (value) => page.waitForFunction(async ({ accountId, threadId, value }) => {
  const view = await window.volplane.workflow({ accountId })
  return (view.state.corrections[threadId] ?? 'default') === value
}, { accountId, threadId, value })
const open = async () => {
  await page.locator(`[data-thread="${threadId}"]`).focus()
  await page.keyboard.press('Enter')
  await page.waitForSelector('.thread-view')
}
let stage = 'launch'
try {
  await launch()
  const snapshot = await page.evaluate(() => window.volplane.snapshot({}))
  accountId = snapshot.status.account.id
  threadId = snapshot.rows[0].id
  original = (await workflow()).state.corrections[threadId] ?? 'default'
  stage = 'AI setup from empty Noise'
  await page.getByRole('button', { name: /^Noise(?:\s|$)/ }).first().click()
  stage = 'AI setup button'
  await page.getByRole('button', { name: 'Set up AI sorting' }).click()
  stage = 'AI settings dialog'
  await page.waitForSelector('[aria-label="Mail organization"]')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: /^Inbox(?:\s|$)/ }).first().click()
  stage = 'Move to Noise and keyboard Undo'
  await open()
  await more('Move to Noise')
  await waitCorrection('noise')
  assert.ok(await inNoise())
  await page.keyboard.press('z')
  await waitCorrection(original)
  stage = 'persistence'
  await more('Move to Noise')
  await waitCorrection('noise')
  await close()
  await launch()
  await waitCorrection('noise')
  assert.ok(await inNoise())
  stage = 'Not Noise and Undo'
  await open()
  await more('Not Noise')
  await waitCorrection('notNoise')
  assert.equal(await inNoise(), false)
  await page.locator('.toast').filter({ hasText: 'Conversation sorted' }).getByRole('button', { name: /Undo/ }).click()
  await waitCorrection('noise')
  assert.ok(await inNoise())
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: /^Noise(?:\s|$)/ }).first().click()
  for (const theme of ['light', 'dark']) {
    const settings = await page.evaluate(() => window.volplane.settings({}))
    await page.evaluate((value) => window.volplane.saveSettings(value), { ...settings, theme })
    await page.waitForTimeout(300)
    const file = `${profile}/noise-${theme}.png`
    await page.screenshot({ path: file })
    chmodSync(file, 0o600)
  }
  console.log('PASS: real cached mail, Noise tab, AI setup, correction commands, keyboard/click Undo, restart persistence, light/dark views. No inference or provider writes.')
} catch {
  if (page && !page.isClosed()) {
    await page.screenshot({ path: `${profile}/noise-failure.png` }).catch(() => {})
    chmodSync(`${profile}/noise-failure.png`, 0o600)
  }
  console.error(`FAIL: Noise Electron check at ${stage}. Details withheld to keep mail private.`)
  process.exitCode = 1
} finally {
  if (original && page && !page.isClosed())
    await page.evaluate((input) => window.volplane.correctSplit(input), { accountId, threadId, classification: original }).catch(() => {})
  await close().catch(() => {})
}

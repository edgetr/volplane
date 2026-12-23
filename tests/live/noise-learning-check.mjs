// Private COPY of real downloaded mail, no credentials or provider requests.
// VOLPLANE_USER_DATA=<owner-only volplane-noise-* copy> node tests/live/noise-learning-check.mjs
import assert from 'node:assert/strict'
import { _electron as electron, expect } from '@playwright/test'
import { basename, resolve } from 'node:path'
import { realpathSync } from 'node:fs'

const profile = realpathSync(process.env.VOLPLANE_USER_DATA || '')
assert.ok(basename(profile).startsWith('volplane-noise-'), 'Use a private profile copy.')
const env = { ...process.env, VOLPLANE_USER_DATA: profile }
delete env.ELECTRON_RUN_AS_NODE
delete env.VOLPLANE_TEST_CACHE_DIRECTORY
let app, page, accountId, threadId, snapshot
let stage = 'launch'
const launch = async () => {
  app = await electron.launch({
    ...(process.env.VOLPLANE_EXECUTABLE
      ? { executablePath: process.env.VOLPLANE_EXECUTABLE, args: [] }
      : { args: [resolve('out/main/index.js')] }), env, timeout: 20000
  })
  page = await app.firstWindow()
  await page.waitForFunction(() => !!window.volplane)
  await page.waitForSelector('[data-thread]')
}
const close = async () => {
  if (!app || app.process().exitCode !== null) return
  const exited = new Promise((done) => app.process().once('exit', done))
  await app.evaluate(({ app }) => app.exit(0)).catch(() => {})
  await exited
}
const state = async () => (await page.evaluate((accountId) => window.volplane.workflow({ accountId }), accountId)).state
const example = async () => (await state()).noiseFeedback.find((value) => value.source.threadId === threadId)
const open = async () => {
  await page.locator(`[data-thread="${threadId}"]`).focus()
  await page.keyboard.press('Enter')
  await page.waitForSelector('.thread-view')
}
const correct = async (label, classification) => {
  await page.locator('.thread-actions').getByRole('button', { name: 'More', exact: true }).click()
  await page.getByRole('menuitem', { name: label, exact: true }).click()
  await page.waitForFunction(async ({ accountId, threadId, classification }) =>
    (await window.volplane.workflow({ accountId })).state.corrections[threadId] === classification,
  { accountId, threadId, classification })
}
const settings = async () => {
  stage = 'open Settings shortcut'
  await page.keyboard.press('Meta+,')
  stage = 'select AI Settings section'
  await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: 'AI', exact: true }).click()
  stage = 'learned examples section'
  await page.locator('section.noise-learning').waitFor()
}
try {
  await launch()
  const mailbox = await page.evaluate(() => window.volplane.snapshot({}))
  accountId = mailbox.status.account.id
  threadId = mailbox.rows[0].id
  assert.ok((await page.evaluate(() => window.volplane.aiStatus({}))).providers.every((value) => !value.configured))
  await page.evaluate(({ accountId, threadId }) => window.volplane.correctSplit({ accountId, threadId, classification: 'default' }), { accountId, threadId })
  stage = 'explicit capture and keyboard Undo'
  await open(); await correct('Move to Noise', 'noise')
  assert.equal((await example()).classification, 'noise')
  await page.keyboard.press('z')
  await page.waitForFunction(async ({ accountId, threadId }) =>
    !(await window.volplane.workflow({ accountId })).state.noiseFeedback.some((value) => value.source.threadId === threadId), { accountId, threadId })
  stage = 'restart persistence'
  await correct('Move to Noise', 'noise')
  snapshot = await example()
  await close(); await launch()
  assert.deepEqual(await example(), snapshot)
  stage = 'opposite label and exact Undo'
  await open(); await correct('Not Noise', 'notNoise')
  assert.equal((await example()).classification, 'notNoise')
  await page.locator('.toast').filter({ hasText: 'Conversation sorted' }).getByRole('button', { name: /Undo/ }).click()
  await page.waitForFunction(async ({ accountId, threadId }) =>
    (await window.volplane.workflow({ accountId })).state.noiseFeedback.find((value) => value.source.threadId === threadId)?.classification === 'noise', { accountId, threadId })
  assert.deepEqual(await example(), snapshot)
  await page.keyboard.press('Escape')
  // A local settings write verifies independent persisted flags. No configured key can run AI.
  await page.evaluate(async (accountId) => {
    const { state } = await window.volplane.workflow({ accountId })
    await window.volplane.saveAutomation({ accountId, revision: state.revision,
      autoOrganize: false, topicOrganize: false, noiseSorting: true, autoCleanup: false })
  }, accountId)
  stage = 'independent Noise switch'
  await settings()
  stage = 'locate independent Noise switch'
  const noise = page.getByRole('switch', { name: /^Noise/ })
  await noise.waitFor()
  stage = 'independent switch initial state'
  await expect(noise).toBeChecked()
  await expect(page.getByRole('switch', { name: /^Auto organize/ })).not.toBeChecked()
  stage = 'independent switch disable'
  await noise.click()
  await page.waitForFunction(async (accountId) => !(await window.volplane.workflow({ accountId })).state.noiseSorting, accountId)
  stage = 'independent switch readiness guard'
  await expect(noise).toBeEnabled()
  await expect(noise).not.toBeChecked()
  await noise.click()
  await page.getByText('Connect an AI provider and choose a model above.', { exact: true }).waitFor()
  assert.equal((await state()).noiseSorting, false)
  stage = 'review, Forget and Undo'
  const learned = page.locator('section.noise-learning')
  await learned.locator(`[data-noise-thread="${threadId}"]`).click()
  await learned.getByText('Example forgotten.', { exact: true }).waitFor()
  assert.equal(await example(), undefined)
  assert.equal((await state()).corrections[threadId], 'noise')
  await learned.getByRole('button', { name: 'Undo', exact: true }).click()
  await learned.locator(`[data-noise-thread="${threadId}"]`).waitFor()
  assert.deepEqual(await example(), snapshot)
  await learned.getByRole('button', { name: 'Forget all', exact: true }).click()
  await learned.locator('[data-noise-thread]').first().waitFor({ state: 'detached' })
  assert.equal((await state()).corrections[threadId], 'noise')
  await learned.getByRole('button', { name: 'Undo', exact: true }).click()
  await learned.locator(`[data-noise-thread="${threadId}"]`).waitFor()
  assert.deepEqual(await example(), snapshot)
  stage = 'light and dark layout'
  for (const theme of ['light', 'dark']) {
    await page.evaluate(async (theme) => window.volplane.saveSettings({ ...(await window.volplane.settings({})), theme }), theme)
    assert.ok(await noise.isVisible())
    assert.ok(await learned.locator(`[data-noise-thread="${threadId}"]`).isVisible())
  }
  console.log('PASS: private real-cache Electron journey; explicit learning, keyboard/click Undo, exact snapshots, restart, independent Noise with Auto organize off, provider readiness guard, review/Forget/all/Undo, light/dark layout. No inference or provider writes.')
} catch (error) {
  console.error(`Failure kind: ${error.constructor.name}`)
  console.error(`FAIL: private Noise learning check at ${stage}. Mail and error details withheld.`)
  process.exitCode = 1
} finally { await close().catch(() => {}) }

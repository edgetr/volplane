// Packaged Electron + real electron-updater against an isolated loopback feed.
// npm run package:mac && node tests/live/update-state-check.mjs
// Uses an existing signed ZIP (VOLPLANE_UPDATE_ZIP overrides the release/ default).
// Metadata advertises the next patch only for this check. Never clicks Restart or installs.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron, expect } from '@playwright/test'

const { version } = JSON.parse(await readFile('package.json', 'utf8'))
const parts = version.split('.').map(Number)
const next = `${parts[0]}.${parts[1]}.${parts[2] + 1}`
const zip = resolve(process.env.VOLPLANE_UPDATE_ZIP || `release/Volplane-${version}-arm64-mac.zip`)
const size = (await stat(zip)).size
const sha512 = createHash('sha512').update(await readFile(zip)).digest('base64')
const profile = await mkdtemp(join(tmpdir(), 'volplane-update-state-'))
let releaseZip
const waiting = new Promise((done) => { releaseZip = done })
let downloads = 0
const manifest = `version: ${next}\nfiles:\n  - url: Volplane-test.zip\n    sha512: ${sha512}\n    size: ${size}\npath: Volplane-test.zip\nsha512: ${sha512}\nreleaseDate: '2026-10-23T00:00:00.000Z'\n`
const server = createServer(async (request, response) => {
  if (request.url?.split('?')[0] === '/feed/latest-mac.yml') {
    response.writeHead(200, { 'Content-Type': 'text/yaml' }); response.end(manifest)
  } else if (request.url?.split('?')[0] === '/feed/Volplane-test.zip') {
    downloads++
    await waiting
    response.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': size })
    createReadStream(zip).on('error', () => response.destroy()).pipe(response)
  } else { response.writeHead(404); response.end() }
})
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const env = { ...process.env, VOLPLANE_USER_DATA: profile,
  VOLPLANE_UPDATE_FEED: `http://127.0.0.1:${server.address().port}/feed/` }
delete env.ELECTRON_RUN_AS_NODE
delete env.VOLPLANE_TEST_CACHE_DIRECTORY
let app, page, stage = 'launch'
try {
  app = await electron.launch({
    executablePath: resolve('release/mac-arm64/Volplane.app/Contents/MacOS/Volplane'),
    args: [], env, timeout: 20000
  })
  page = await app.firstWindow()
  await page.waitForFunction(() => !!window.volplane)
  // Isolate electron-updater's own cache too, before any download. A user-data override alone
  // does not redirect its default ~/Library/Caches directory. No owner cache is read or changed.
  await app.evaluate((_, cache) => {
    const load = process.mainModule.require.bind(process.mainModule)
    const { autoUpdater } = load('electron-updater')
    const { DownloadedUpdateHelper } = load('electron-updater/out/DownloadedUpdateHelper')
    autoUpdater.downloadedUpdateHelper = new DownloadedUpdateHelper(cache)
    if (autoUpdater.autoInstallOnAppQuit) throw new Error('Automatic installation must be off.')
  }, join(profile, 'update-cache'))
  stage = 'check and download from Settings'
  await page.keyboard.press('Meta+,')
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await settings.getByRole('button', { name: 'Check for Updates', exact: true }).click()
  await settings.getByText(`${next} is available`, { exact: true }).waitFor()
  await settings.getByRole('button', { name: 'Update', exact: true }).click()
  await settings.getByRole('button', { name: 'Close settings', exact: true }).click()
  stage = 'return to sidebar during download'
  await page.keyboard.press('Meta+Shift+m')
  let drawer = page.getByRole('dialog', { name: 'Navigation' })
  await drawer.getByRole('button', { name: `Downloading Volplane ${next}` }).waitFor()
  releaseZip()
  stage = 'download completion'
  await expect(drawer.getByRole('button', { name: 'Restart to update', exact: true })).toBeVisible({ timeout: 30000 })
  stage = 'delayed restart across views'
  await page.keyboard.press('Escape')
  await page.waitForTimeout(1000)
  await app.evaluate(({ app }) => app.emit('did-become-active'))
  await page.evaluate(() => window.volplane.updateCheck({}))
  await page.keyboard.press('Meta+,')
  await settings.getByRole('button', { name: 'Restart to Update', exact: true }).waitFor()
  await settings.getByText(`${next} is ready to install`, { exact: true }).waitFor()
  await settings.getByRole('button', { name: 'Close settings', exact: true }).click()
  await page.keyboard.press('Meta+Shift+m')
  drawer = page.getByRole('dialog', { name: 'Navigation' })
  await drawer.getByRole('button', { name: 'Restart to update', exact: true }).waitFor()
  assert.equal(downloads, 1)
  assert.equal((await page.evaluate(() => window.volplane.updateStatus({}))).update.state, 'ready')
  console.log('PASS: packaged Settings → sidebar download progress, ready state across views/activation/check, one ZIP download. Isolated loopback feed/cache; no installation, real account or provider calls.')
} catch (error) {
  console.error(`FAIL: packaged update-state check at ${stage}: ${error.message}`)
  process.exitCode = 1
} finally {
  releaseZip()
  if (app && app.process().exitCode === null) {
    const stopped = new Promise((done) => app.process().once('exit', done))
    await app.evaluate(({ app }) => app.exit(0)).catch(() => {})
    await stopped
  }
  server.closeAllConnections()
  await new Promise((done) => server.close(done))
  await rm(profile, { recursive: true, force: true })
}

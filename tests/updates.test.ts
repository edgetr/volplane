// @vitest-environment node
import { EventEmitter } from 'node:events'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
// electron-updater's autoUpdater, as far as Volplane uses it.
const updater = vi.hoisted(() => {
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>()
  const fake = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    allowPrerelease: true,
    allowDowngrade: true,
    disableWebInstaller: false,
    logger: console as unknown,
    requestHeaders: null as unknown,
    // NsisUpdater's: the file quitAndInstall runs.
    installerPath: null as string | null,
    setFeedURL: vi.fn(),
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    quitAndInstall: vi.fn(),
    on(event: string, listener: (...args: unknown[]) => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
      return fake
    },
    emit(event: string, ...args: unknown[]) {
      for (const listener of listeners.get(event) ?? []) listener(...args)
    },
    reset() {
      listeners.clear()
      Object.assign(fake, {
        autoDownload: true,
        autoInstallOnAppQuit: true,
        allowPrerelease: true,
        allowDowngrade: true,
        disableWebInstaller: false,
        logger: console,
        requestHeaders: null,
        installerPath: null
      })
      for (const mock of [
        fake.setFeedURL,
        fake.checkForUpdates,
        fake.downloadUpdate,
        fake.quitAndInstall
      ])
        mock.mockReset()
    }
  }
  return fake
})
// As Node's import() gives it: autoUpdater is a getter, so it is not a named export.
vi.mock('electron-updater', () => ({ default: { autoUpdater: updater } }))
const native = vi.hoisted(() => ({
  handlers: new Map<
    string,
    (
      event: unknown,
      input: unknown
    ) => Promise<{ ok: boolean; value?: unknown; error?: { code: string } }>
  >()
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (id: string, callback: (event: unknown, input: unknown) => Promise<{ ok: boolean }>) =>
      native.handlers.set(id, callback),
    removeHandler: (id: string) => native.handlers.delete(id)
  },
  shell: {},
  clipboard: {},
  Menu: {}
}))
import {
  CHECK_EVERY,
  CHECK_STALE,
  FIRST_CHECK,
  Updates,
  createUpdates,
  dropInstalledDownload,
  releaseNotes,
  updaterCache
} from '../src/main/updates'
import { registerIpc, type TrustedWindow } from '../src/main/ipc'
import { signedText, verifyUpdate } from '../src/main/update-signature'
import { releaseKeeper } from '../src/main/frame'
import type { UpdateStatus } from '../src/shared/updates'
import type { BrowserWindow } from 'electron'
import type { MailService } from '../src/main/service'

beforeEach(() => updater.reset())
afterEach(() => vi.useRealTimers())

function host() {
  let sending = false
  const quits: ((closed: boolean) => void)[] = []
  const published: UpdateStatus[] = []
  const value = {
    sending: vi.fn(() => sending),
    quit: vi.fn(() => new Promise<boolean>((resolve) => quits.push(resolve))),
    publish: vi.fn((status: UpdateStatus) => void published.push(status)),
    relaunch: vi.fn()
  }
  return {
    value,
    quits,
    published,
    sending: (next: boolean) => {
      sending = next
    }
  }
}
type Host = ReturnType<typeof host>
const make = (h: Host, options: Partial<Parameters<typeof createUpdates>[0]> = {}) =>
  createUpdates({
    packaged: true,
    official: true,
    resources: '/Applications/Volplane.app/Contents/Resources',
    feed: undefined,
    version: '0.1.0',
    host: h.value,
    exists: () => true,
    // macOS's updater unless a test says otherwise, on any machine running the tests.
    platform: 'darwin',
    // Never this computer's own updater cache.
    cache: null,
    ...options
  })
const release = (version = '0.2.0', notes: unknown = '<ul><li>Faster search</li></ul>') => ({
  isUpdateAvailable: true,
  updateInfo: { version, releaseNotes: notes, files: [], path: '', sha512: '', releaseDate: '' }
})
// A Windows release as latest.yml names it: the one per-user installer.
const windowsRelease = (info: Record<string, unknown> = {}) => ({
  isUpdateAvailable: true,
  updateInfo: {
    ...release().updateInfo,
    files: [{ url: 'Volplane-Setup.exe', sha512: 'hash', size: 9 }],
    volplaneSignature: 'sig',
    ...info
  }
})
const current = { isUpdateAvailable: false, updateInfo: { version: '0.1.0' } }
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}
// An update downloaded and waiting for Restart to update.
async function ready(h: Host) {
  const updates = await make(h)
  updater.checkForUpdates.mockResolvedValue(release())
  await updates.check(false)
  updater.downloadUpdate.mockResolvedValue([])
  updates.download()
  await settle()
  expect(updates.status().update).toMatchObject({ state: 'ready', waiting: null })
  return updates
}

it('a development build, a build someone else made, or one without an update config, never loads the updater', async () => {
  for (const options of [
    { packaged: false },
    // Built from source without the release flag, a test key or a test feed: it must never
    // fetch the owner's releases, which carry the owner's Google client.
    { official: false },
    { exists: () => false },
    // The local test feed must be https, or http on this Mac; anything else turns updates off.
    { feed: 'http://updates.example.test/feed/' },
    { feed: 'file:///tmp/feed' },
    { feed: 'not a url' }
  ]) {
    const h = host()
    const updates = await make(h, options)
    expect(updates.status()).toEqual({
      current: '0.1.0',
      enabled: false,
      checking: false,
      checkedAt: null,
      update: { state: 'idle' }
    })
    expect(await updates.check(true)).toMatchObject({ update: { state: 'idle' } })
    updates.start()
  }
  expect(updater.checkForUpdates).not.toHaveBeenCalled()
  expect(updater.autoDownload).toBe(true)
})

it('electron-updater downloads and installs nothing on its own, and logs nowhere', async () => {
  await make(host())
  expect(updater).toMatchObject({
    autoDownload: false,
    autoInstallOnAppQuit: false,
    allowPrerelease: false,
    allowDowngrade: false,
    disableWebInstaller: true,
    logger: null,
    // Not the random ID electron-updater stores for each install.
    requestHeaders: { 'x-user-staging-id': 'volplane' }
  })
  expect(updater.setFeedURL).not.toHaveBeenCalled()
  await make(host(), { feed: 'http://127.0.0.1:8123/feed/' })
  expect(updater.setFeedURL).toHaveBeenCalledWith({
    provider: 'generic',
    url: 'http://127.0.0.1:8123/feed/'
  })
})

it('checks quietly about 30 seconds after launch, then every hour', async () => {
  vi.useFakeTimers()
  const updates = await make(host())
  updater.checkForUpdates.mockResolvedValue(current)
  updates.start()
  updates.start()
  await vi.advanceTimersByTimeAsync(FIRST_CHECK - 1)
  expect(updater.checkForUpdates).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(updater.checkForUpdates).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(CHECK_EVERY)
  expect(updater.checkForUpdates).toHaveBeenCalledTimes(2)
  updates.stop()
  await vi.advanceTimersByTimeAsync(CHECK_EVERY)
  expect(updater.checkForUpdates).toHaveBeenCalledTimes(2)
})

it('waking, unlocking or switching to Volplane checks quietly once the last answer is 15 minutes old', async () => {
  vi.useFakeTimers()
  let clock = 1000000
  const h = host()
  const updates = await make(h, { now: () => clock })
  updater.checkForUpdates.mockResolvedValue(current)
  const power = new EventEmitter()
  const app = new EventEmitter()
  updates.start({ power, app })
  const checks = () => updater.checkForUpdates.mock.calls.length
  // Before the check 30 seconds after launch, none of them checks.
  app.emit('did-become-active')
  power.emit('resume')
  await settle()
  expect(checks()).toBe(0)
  await vi.advanceTimersByTimeAsync(FIRST_CHECK)
  expect(checks()).toBe(1)
  // Each of them, once the last answer is 15 minutes old, and not before.
  for (const [source, event] of [
    [power, 'resume'],
    [power, 'unlock-screen'],
    [app, 'did-become-active']
  ] as const) {
    const before = checks()
    clock += CHECK_STALE - 1
    source.emit(event)
    await settle()
    expect([event, checks()]).toEqual([event, before])
    clock += 1
    source.emit(event)
    await settle()
    expect([event, checks()]).toEqual([event, before + 1])
  }
  // A quiet check that failed (no network yet after a wake) shows nothing and leaves one due.
  clock += CHECK_STALE
  updater.checkForUpdates.mockRejectedValueOnce(new Error('net::ERR_INTERNET_DISCONNECTED'))
  power.emit('resume')
  await settle()
  expect(updates.status().update).toEqual({ state: 'idle' })
  expect(h.published.some((status) => status.update.state === 'error')).toBe(false)
  expect(checks()).toBe(5)
  power.emit('unlock-screen')
  await settle()
  expect(checks()).toBe(6)
  // Stopping lets go of the events.
  updates.stop()
  expect(power.listenerCount('resume') + power.listenerCount('unlock-screen')).toBe(0)
  expect(app.listenerCount('did-become-active')).toBe(0)
})

it('a release found becomes available with plain notes; an up-to-date check shows nothing', async () => {
  const h = host()
  const updates = await make(h)
  const answer = deferred<unknown>()
  updater.checkForUpdates.mockReturnValueOnce(answer.promise)
  const checking = updates.check(false)
  // One check at a time: a second request joins the first.
  const joined = updates.check(true)
  expect(h.published.at(-1)).toMatchObject({ checking: true, update: { state: 'idle' } })
  answer.resolve(release('0.2.0', '<h2>What&#39;s new</h2><ul><li>Faster <b>search</b></li></ul>'))
  expect(await checking).toMatchObject({
    checking: false,
    update: { state: 'available', version: '0.2.0', notes: ["What's new", 'Faster search'] }
  })
  await joined
  expect(updater.checkForUpdates).toHaveBeenCalledTimes(1)
  expect(updater.downloadUpdate).not.toHaveBeenCalled()
  updater.checkForUpdates.mockResolvedValueOnce(current)
  const status = await updates.check(false)
  expect(status.update).toEqual({ state: 'idle' })
  expect(status.checkedAt).toEqual(expect.any(Number))
  expect(h.published.at(-1)).toEqual(status)
})

it('a releases repository without a release yet counts as up to date', async () => {
  const updates = await make(host())
  updater.checkForUpdates.mockRejectedValue(
    Object.assign(new Error('No published versions on GitHub'), { code: 'ERR_XML_MISSED_ELEMENT' })
  )
  const status = await updates.check(true)
  expect(status.update).toEqual({ state: 'idle' })
  expect(status.checkedAt).toEqual(expect.any(Number))
})

it('a quiet check that fails changes nothing; one the user asked for shows an error without the feed URL', async () => {
  const h = host()
  const updates = await make(h)
  updater.checkForUpdates.mockRejectedValue(
    new Error(
      'net::ERR_INTERNET_DISCONNECTED https://github.com/edgetr/volplane-releases/releases.atom'
    )
  )
  expect((await updates.check(false)).update).toEqual({ state: 'idle' })
  const status = await updates.check(true)
  expect(status.update).toMatchObject({ state: 'error', retry: 'check', version: null })
  expect(JSON.stringify(h.published)).not.toContain('github')
  // A known update stays known when a later check fails.
  updater.checkForUpdates.mockResolvedValueOnce(release())
  await updates.check(false)
  updater.checkForUpdates.mockRejectedValueOnce(new Error('HttpError: 500'))
  expect((await updates.check(true)).update).toMatchObject({ state: 'available', version: '0.2.0' })
})

it('downloads only on the click, with progress, and ends ready to install', async () => {
  const h = host()
  const updates = await make(h)
  updater.checkForUpdates.mockResolvedValue(release())
  expect(updates.download().update).toEqual({ state: 'idle' })
  await updates.check(false)
  const download = deferred<string[]>()
  updater.downloadUpdate.mockReturnValueOnce(download.promise)
  expect(updates.download().update).toMatchObject({ state: 'downloading', percent: 0 })
  updates.download()
  expect(updater.downloadUpdate).toHaveBeenCalledTimes(1)
  updater.emit('download-progress', { percent: 41.7, transferred: 1, total: 2 })
  updater.emit('download-progress', { percent: 41.9, transferred: 1, total: 2 })
  expect(h.published.filter((status) => status.update.state === 'downloading')).toHaveLength(2)
  expect(updates.status().update).toMatchObject({ state: 'downloading', percent: 41 })
  // No check runs while it downloads.
  await updates.check(true)
  expect(updater.checkForUpdates).toHaveBeenCalledTimes(1)
  download.resolve([])
  await settle()
  expect(updates.status().update).toEqual({
    state: 'ready',
    version: '0.2.0',
    notes: ['Faster search'],
    waiting: null
  })
  expect(updater.quitAndInstall).not.toHaveBeenCalled()
})

it('a failed download keeps its version and the next click tries again', async () => {
  const updates = await make(host())
  updater.checkForUpdates.mockResolvedValue(release())
  await updates.check(false)
  updater.downloadUpdate.mockRejectedValueOnce(
    Object.assign(new Error('sha512 checksum mismatch, expected abc'), {
      code: 'ERR_CHECKSUM_MISMATCH'
    })
  )
  updates.download()
  await settle()
  expect(updates.status().update).toMatchObject({
    state: 'error',
    retry: 'download',
    version: '0.2.0'
  })
  updater.downloadUpdate.mockResolvedValueOnce([])
  updates.download()
  await settle()
  expect(updater.downloadUpdate).toHaveBeenCalledTimes(2)
  expect(updates.status().update).toMatchObject({ state: 'ready', version: '0.2.0' })
})

it('on Windows, only an installer whose signature verifies becomes ready, and one that fails is removed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'volplane-update-'))
  try {
    const file = join(dir, 'Volplane-Setup.exe')
    const seen: unknown[][] = []
    let valid = false
    const h = host()
    const updates = await make(h, {
      platform: 'win32',
      verify: async (...args) => (seen.push(args), valid)
    })
    updater.checkForUpdates.mockResolvedValue(windowsRelease())
    await updates.check(false)
    writeFileSync(file, 'installer')
    updater.downloadUpdate.mockResolvedValue([file])
    updater.installerPath = file
    updates.download()
    await settle()
    await vi.waitFor(() => expect(updates.status().update).toMatchObject({ state: 'error', retry: 'download', version: '0.2.0' }))
    expect(seen).toEqual([[file, '0.2.0', 'sig']])
    expect(existsSync(file)).toBe(false)
    expect(updates.install().update.state).toBe('error')
    writeFileSync(file, 'installer')
    valid = true
    updates.download()
    await vi.waitFor(() => expect(updates.status().update).toMatchObject({ state: 'ready', version: '0.2.0' }))
    // Replaced while it waited: Restart to update checks it again and installs nothing.
    valid = false
    updates.install()
    await vi.waitFor(() => expect(updates.status().update).toMatchObject({ state: 'error', retry: 'download' }))
    expect(h.value.quit).not.toHaveBeenCalled()
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
    expect(existsSync(file)).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('on Windows, a release naming anything but the one installer is never offered, downloaded or run', async () => {
  const h = host()
  const verify = vi.fn(async () => true)
  const updates = await make(h, { platform: 'win32', verify })
  const scr = { url: 'Volplane-Setup.scr', sha512: 'hash', size: 9 }
  const exe = { url: 'Volplane-Setup.exe', sha512: 'hash', size: 9 }
  for (const info of [
    { files: [scr], packages: { x64: { path: 'Volplane-Setup.exe', sha512: 'hash', size: 9 } } },
    { packages: { x64: { path: 'Volplane-Setup.7z', sha512: 'hash', size: 9 } } },
    { files: [scr] },
    { files: [exe, scr] },
    { files: [] },
    { files: [{ ...exe, url: 'a%5CVolplane-Setup.exe' }] },
    { files: [{ ...exe, isAdminRightsRequired: true }] }
  ]) {
    updater.checkForUpdates.mockResolvedValue(windowsRelease(info))
    expect((await updates.check(true)).update).toMatchObject({ state: 'error', retry: 'check' })
    expect(updates.download().update.state).not.toBe('downloading')
    await settle()
  }
  expect(updater.downloadUpdate).not.toHaveBeenCalled()
  // A feed that changed after it was offered: electron-updater returns the file it will run first,
  // and only a lone Volplane-Setup.exe is verified, never a package beside another file.
  const dir = mkdtempSync(join(tmpdir(), 'volplane-update-'))
  try {
    const run = join(dir, 'Volplane-Setup.scr')
    const pack = join(dir, 'package-0.2.0.exe')
    writeFileSync(run, 'payload')
    writeFileSync(pack, 'installer')
    updater.checkForUpdates.mockResolvedValue(windowsRelease())
    await updates.check(true)
    updater.downloadUpdate.mockResolvedValue([run, pack])
    updater.installerPath = run
    updates.download()
    await vi.waitFor(() => expect(updates.status().update).toMatchObject({ state: 'error', retry: 'download' }))
    expect(verify).not.toHaveBeenCalled()
    expect(readdirSync(dir)).toEqual([])
    // Verified, but electron-updater would run another file: Restart to update installs nothing.
    const file = join(dir, 'Volplane-Setup.exe')
    writeFileSync(file, 'installer')
    updater.downloadUpdate.mockResolvedValue([file])
    updates.download()
    await vi.waitFor(() => expect(updates.status().update).toMatchObject({ state: 'ready' }))
    updates.install()
    await vi.waitFor(() => expect(updates.status().update).toMatchObject({ state: 'error', retry: 'download' }))
    expect(h.value.quit).not.toHaveBeenCalled()
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// electron-updater's own NsisUpdater, with only its HTTP transport and the spawn of the installer
// replaced: a latest.yml carrying a web installer package beside another file to run.
it("on Windows, electron-updater's NsisUpdater runs nothing a hostile latest.yml names", async () => {
  const { NsisUpdater } = await vi.importActual<typeof import('electron-updater')>('electron-updater')
  const dir = mkdtempSync(join(tmpdir(), 'volplane-update-'))
  try {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
    const hash = (text: string) => createHash('sha512').update(text).digest('base64')
    const signature = sign(null, Buffer.from(signedText('1.2.0', hash('genuine'))), privateKey).toString('base64')
    const bodies: Record<string, string> = { 'Volplane-Setup.exe': 'genuine', 'Volplane-Setup.scr': 'payload' }
    const feed = (files: string) =>
      `version: 1.2.0\n${files}path: Volplane-Setup.exe\nsha512: ${hash('genuine')}\n` +
      `releaseDate: '2026-11-01T00:00:00.000Z'\nvolplaneSignature: ${signature}\n`
    const hostile = feed(
      `files:\n  - url: Volplane-Setup.scr\n    sha512: ${hash('payload')}\n    size: 7\n` +
        `packages:\n  ${process.arch}:\n    path: Volplane-Setup.exe\n    sha512: ${hash('genuine')}\n    size: 7\n`
    )
    const plain = feed(`files:\n  - url: Volplane-Setup.exe\n    sha512: ${hash('genuine')}\n    size: 7\n`)
    let latest = hostile
    writeFileSync(join(dir, 'app-update.yml'), 'provider: generic\nurl: https://feed.invalid/\nupdaterCacheDirName: volplane-updater\n')
    const downloads: string[] = []
    const engine = (disableWebInstaller: boolean) => {
      const nsis = new NsisUpdater(undefined, {
        version: '1.1.0',
        name: 'Volplane',
        isPackaged: true,
        appUpdateConfigPath: join(dir, 'app-update.yml'),
        userDataPath: dir,
        baseCachePath: dir,
        whenReady: async () => {},
        relaunch: () => {},
        quit: () => {},
        onQuit: () => {}
      })
      const internal = nsis as unknown as Record<string, unknown>
      internal._testOnlyOptions = { platform: 'win32', isUseDifferentialDownload: false }
      internal.httpExecutor = {
        request: async () => latest,
        download: async (url: URL, destination: string) => {
          const name = decodeURIComponent(url.pathname).split('/').pop()!
          downloads.push(name)
          writeFileSync(destination, bodies[name] ?? '')
          return destination
        }
      }
      const spawned = vi.fn(async () => true)
      internal.spawnLog = spawned
      nsis.logger = null
      nsis.autoDownload = false
      nsis.disableWebInstaller = disableWebInstaller
      return { nsis, spawned }
    }
    const verify = (file: string, version: string, signed: unknown) => verifyUpdate(file, version, signed, key)
    // Volplane's own check refuses the feed even with electron-updater's web installer allowed.
    const open = engine(false)
    const h = host()
    const updates = new Updates(open.nsis, h.value, '1.1.0', Date.now, verify)
    expect((await updates.check(true)).update).toMatchObject({ state: 'error', retry: 'check' })
    updates.download()
    await settle()
    expect(updates.status().update.state).not.toBe('ready')
    // With web installers off, electron-updater itself downloads nothing of it.
    const closed = engine(true)
    expect((await closed.nsis.checkForUpdates())?.isUpdateAvailable).toBe(true)
    await expect(closed.nsis.downloadUpdate()).rejects.toMatchObject({ code: 'ERR_UPDATER_WEB_INSTALLER_DISABLED' })
    expect(downloads).toEqual([])
    expect(open.spawned).not.toHaveBeenCalled()
    expect(closed.spawned).not.toHaveBeenCalled()
    // The genuine release alone: the file verified is the file run.
    latest = plain
    const good = engine(true)
    // quitAndInstall then quits Electron's app on the next tick; its install step is what runs.
    good.nsis.quitAndInstall = (silent?: boolean, run?: boolean) => void good.nsis.install(silent, run)
    const g = host()
    const genuine = new Updates(good.nsis, g.value, '1.1.0', Date.now, verify)
    await genuine.check(true)
    genuine.download()
    await vi.waitFor(() => expect(genuine.status().update).toMatchObject({ state: 'ready', version: '1.2.0' }))
    expect(downloads).toEqual(['Volplane-Setup.exe'])
    genuine.install()
    await vi.waitFor(() => expect(g.quits).toHaveLength(1))
    g.quits[0]!(true)
    await vi.waitFor(() => expect(good.spawned).toHaveBeenCalledTimes(1))
    const [path, args] = good.spawned.mock.calls[0] as unknown as [string, string[]]
    expect(path).toBe(join(dir, 'volplane-updater', 'pending', 'Volplane-Setup.exe'))
    expect(args).toEqual(['--updated', '/S', '--force-run'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it("Volplane's update signature binds the installer's bytes and version to the key", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'volplane-update-'))
  try {
    const file = join(dir, 'Volplane-Setup.exe')
    writeFileSync(file, 'installer bytes')
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
    const digest = createHash('sha512').update('installer bytes').digest('base64')
    const signature = sign(null, Buffer.from(signedText('0.2.0', digest)), privateKey).toString('base64')
    expect(await verifyUpdate(file, '0.2.0', signature, key)).toBe(true)
    // Another version, another key, a changed file or no signature never verifies.
    expect(await verifyUpdate(file, '0.2.1', signature, key)).toBe(false)
    expect(await verifyUpdate(file, '0.2.0', signature)).toBe(false)
    expect(await verifyUpdate(file, '0.2.0', undefined, key)).toBe(false)
    writeFileSync(file, 'installer bytes!')
    expect(await verifyUpdate(file, '0.2.0', signature, key)).toBe(false)
    // The release script signs the same text.
    expect(readFileSync('scripts/release.mjs', 'utf8')).toContain('`Volplane update\\n${version}\\n${winSha}\\n`')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('waiting through hours and wake events keeps the downloaded update ready without another download', async () => {
  vi.useFakeTimers()
  const h = host(), updates = await ready(h)
  const power = new EventEmitter(), app = new EventEmitter()
  updates.start({ power, app })
  updater.checkForUpdates.mockRejectedValue(new Error('net::ERR_INTERNET_DISCONNECTED'))
  await vi.advanceTimersByTimeAsync(3 * CHECK_EVERY)
  power.emit('resume'); app.emit('did-become-active')
  updater.emit('error', new Error('A later native updater error'))
  await updates.check(true)
  expect(updates.status().update).toMatchObject({ state: 'ready', version: '0.2.0', waiting: null })
  updates.install()
  await settle()
  h.quits[0]!(false)
  await settle()
  expect(updates.status().update).toMatchObject({ state: 'ready', waiting: null })
  expect(updater.downloadUpdate).toHaveBeenCalledOnce()
  expect(updater.checkForUpdates).toHaveBeenCalledOnce()
  expect(h.value.relaunch).not.toHaveBeenCalled()
  updates.stop()
})

it('Restart to update waits for a send in its Undo delay, then for the Quit handshake', async () => {
  vi.useFakeTimers()
  const h = host()
  const updates = await ready(h)
  h.sending(true)
  expect(updates.install().update).toMatchObject({ state: 'ready', waiting: 'sending' })
  // Clicking again changes nothing.
  updates.install()
  await vi.advanceTimersByTimeAsync(5000)
  expect(h.value.quit).not.toHaveBeenCalled()
  h.sending(false)
  await vi.advanceTimersByTimeAsync(500)
  expect(h.value.quit).toHaveBeenCalledOnce()
  expect(updates.status().update).toMatchObject({ waiting: 'closing' })
  expect(updater.quitAndInstall).not.toHaveBeenCalled()
  expect(updates.installing).toBe(false)
  h.quits[0]!(true)
  await settle()
  expect(updater.quitAndInstall).toHaveBeenCalledOnce()
  expect(updates.installing).toBe(true)
  expect(h.value.relaunch).not.toHaveBeenCalled()
})

it('a window kept open keeps the update ready, and installs nothing', async () => {
  const h = host()
  const updates = await ready(h)
  updates.install()
  await settle()
  expect(h.value.quit).toHaveBeenCalledOnce()
  h.quits[0]!(false)
  await settle()
  expect(updates.status().update).toMatchObject({ state: 'ready', waiting: null })
  expect(updater.quitAndInstall).not.toHaveBeenCalled()
  expect(updates.installing).toBe(false)
  // electron-updater's own errors meanwhile relaunch nothing.
  updater.emit('error', new Error('later'))
  expect(h.value.relaunch).not.toHaveBeenCalled()
  updates.install()
  await settle()
  expect(h.value.quit).toHaveBeenCalledTimes(2)
})

it('an install that fails after the app stopped starts this version again', async () => {
  vi.useFakeTimers()
  const failing = host()
  const updates = await ready(failing)
  updates.install()
  await vi.advanceTimersByTimeAsync(0)
  failing.quits[0]!(true)
  await vi.advanceTimersByTimeAsync(0)
  updater.emit('error', new Error('Code signature at URL did not pass validation'))
  expect(failing.value.relaunch).toHaveBeenCalledOnce()

  updater.reset()
  const thrown = host()
  const second = await ready(thrown)
  updater.quitAndInstall.mockImplementationOnce(() => {
    throw new Error('No update available')
  })
  second.install()
  await vi.advanceTimersByTimeAsync(0)
  thrown.quits[0]!(true)
  await vi.advanceTimersByTimeAsync(0)
  expect(thrown.value.relaunch).toHaveBeenCalledOnce()

  // Squirrel.Mac never answering counts as failing too.
  updater.reset()
  const silent = host()
  const third = await ready(silent)
  third.install()
  await vi.advanceTimersByTimeAsync(0)
  silent.quits[0]!(true)
  await vi.advanceTimersByTimeAsync(119000)
  expect(silent.value.relaunch).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1000)
  expect(silent.value.relaunch).toHaveBeenCalledOnce()
})

it('a plain Quit destroys the keeper at once; Restart to Update keeps it until the installer takes over', () => {
  const keeper = () => {
    let destroyed = false
    return { isDestroyed: () => destroyed, destroy: vi.fn(() => void (destroyed = true)) }
  }
  const plain = keeper()
  releaseKeeper(plain, null)
  expect(plain.destroy).toHaveBeenCalledOnce()

  // Squirrel.Mac fetches and checks the update only after quitAndInstall; the shown keeper keeps
  // macOS from ending Volplane meanwhile, and goes when Squirrel starts closing the windows.
  const installer = new EventEmitter()
  const held = keeper()
  releaseKeeper(held, installer)
  expect(held.destroy).not.toHaveBeenCalled()
  installer.emit('before-quit-for-update')
  expect(held.destroy).toHaveBeenCalledOnce()
  installer.emit('before-quit-for-update')
  expect(held.destroy).toHaveBeenCalledOnce()

  // An install that never comes: the relaunch destroys it.
  const abandoned = keeper()
  const release = releaseKeeper(abandoned, new EventEmitter())
  expect(abandoned.destroy).not.toHaveBeenCalled()
  release()
  release()
  expect(abandoned.destroy).toHaveBeenCalledOnce()
  expect(() => releaseKeeper(null, null)()).not.toThrow()
})

it('release notes reach the window as bounded plain lines', () => {
  expect(
    releaseNotes(
      '<h2>Mail</h2><ul><li>Archive &amp; undo <a href="https://example.test">faster</a></li>' +
        '<li><img src=x onerror="alert(1)">Search finds &lt;b&gt; text</li></ul>' +
        '<script>alert(1)</script><style>li{}</style><p>Fixes‮ for&nbsp;sync<br>Other</p>'
    )
  ).toEqual(['Mail', 'Archive & undo faster', 'Search finds <b> text', 'Fixes for sync', 'Other'])
  expect(
    releaseNotes([
      { version: '0.2.0', note: '<p>One</p>' },
      { version: '0.1.5', note: null }
    ])
  ).toEqual(['One'])
  expect(releaseNotes('## Changes\n- First\n* Second\n1. Third\n\n')).toEqual([
    'Changes',
    'First',
    'Second',
    'Third'
  ])
  const many = releaseNotes(`<ul>${'<li>Item</li>'.repeat(20)}</ul>`)
  expect(many).toHaveLength(8)
  const [long] = releaseNotes(`<p>${'word '.repeat(100)}</p>`)
  expect(long!.length).toBeLessThanOrEqual(160)
  expect(long!.endsWith('…')).toBe(true)
  expect(releaseNotes(undefined)).toEqual([])
  expect(releaseNotes({ note: 'x' })).toEqual([])
})

it('only the main window may ask about updates, with exactly the contract', async () => {
  const main = { url: 'file:///app/index.html' }
  const contents = Object.assign(new EventEmitter(), { id: 4, mainFrame: main })
  const popup = Object.assign(new EventEmitter(), { id: 5, mainFrame: main })
  const window = { webContents: contents, isDestroyed: () => false } as unknown as BrowserWindow
  const composer = { webContents: popup, isDestroyed: () => false } as unknown as BrowserWindow
  const windows = new Map<number, TrustedWindow>([
    [4, { window, rendererUrl: main.url }],
    [5, { window: composer, rendererUrl: main.url, draftId: 'draft', composerId: 'draft' }]
  ])
  const updates = await make(host())
  updater.checkForUpdates.mockResolvedValue(release())
  const cleanup = registerIpc(
    window,
    main.url,
    {} as MailService,
    windows,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    updates
  )
  try {
    const invoke = (sender: EventEmitter, method: string, input: unknown) =>
      native.handlers.get(`volplane:${method}`)!({ sender, senderFrame: main }, input)
    expect(await invoke(contents, 'updateStatus', {})).toMatchObject({
      ok: true,
      value: { enabled: true, update: { state: 'idle' } }
    })
    expect(await invoke(contents, 'updateCheck', {})).toMatchObject({
      ok: true,
      value: { update: { state: 'available', version: '0.2.0' } }
    })
    expect(await invoke(contents, 'updateDownload', { version: '9.9.9' })).toMatchObject({
      ok: false,
      error: { code: 'invalid' }
    })
    for (const method of ['updateStatus', 'updateCheck', 'updateDownload', 'updateInstall'])
      expect(await invoke(popup, method, {})).toMatchObject({
        ok: false,
        error: { code: 'unauthorized' }
      })
    // A subframe of the main window is refused like any other.
    expect(
      await native.handlers.get('volplane:updateStatus')!(
        { sender: contents, senderFrame: { url: main.url } },
        {}
      )
    ).toMatchObject({ ok: false, error: { code: 'unauthorized' } })
    expect(updater.downloadUpdate).not.toHaveBeenCalled()
  } finally {
    cleanup()
  }
})

// The updater's cache after an update installed: the downloaded copy goes once Volplane runs that
// version, the copy the next update is compared against stays, and a newer download stays.
function updaterFolder(files: Record<string, string>) {
  const folder = mkdtempSync(join(tmpdir(), 'volplane-updater-'))
  for (const [name, content] of Object.entries(files)) {
    const path = join(folder, name)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, content)
  }
  return folder
}
const pendingInfo = (fileName: string, content: string) =>
  JSON.stringify({ fileName, sha512: createHash('sha512').update(content).digest('base64'), isAdminRightsRequired: false })

it('drops the downloaded copy of the macOS update Volplane now runs, keeping update.zip and a newer download', async () => {
  const installed = updaterFolder({ 'update.zip': 'zip 1.3.0', 'pending/Volplane-1.3.0-arm64-mac.zip': 'zip 1.3.0', 'pending/update-info.json': pendingInfo('Volplane-1.3.0-arm64-mac.zip', 'zip 1.3.0') })
  const newer = updaterFolder({ 'update.zip': 'zip 1.4.0', 'pending/Volplane-1.4.0-arm64-mac.zip': 'zip 1.4.0', 'pending/update-info.json': pendingInfo('Volplane-1.4.0-arm64-mac.zip', 'zip 1.4.0') })
  try {
    await expect(dropInstalledDownload(installed, '1.3.0', 'darwin')).resolves.toBe(true)
    expect(readdirSync(installed)).toEqual(['update.zip'])
    await expect(dropInstalledDownload(newer, '1.3.0', 'darwin')).resolves.toBe(false)
    expect(existsSync(join(newer, 'pending/Volplane-1.4.0-arm64-mac.zip'))).toBe(true)
    await expect(dropInstalledDownload(installed, '1.3.0', 'darwin')).resolves.toBe(false)
  } finally {
    rmSync(installed, { recursive: true, force: true })
    rmSync(newer, { recursive: true, force: true })
  }
})

it('drops the downloaded Windows installer only when it is the installer the installed version left', async () => {
  const installed = updaterFolder({ 'installer.exe': 'setup 1.3.0', 'pending/Volplane-Setup.exe': 'setup 1.3.0', 'pending/update-info.json': pendingInfo('Volplane-Setup.exe', 'setup 1.3.0') })
  const waiting = updaterFolder({ 'installer.exe': 'setup 1.3.0', 'pending/Volplane-Setup.exe': 'setup 1.4.0', 'pending/update-info.json': pendingInfo('Volplane-Setup.exe', 'setup 1.4.0') })
  const fresh = updaterFolder({ 'pending/Volplane-Setup.exe': 'setup 1.4.0', 'pending/update-info.json': pendingInfo('Volplane-Setup.exe', 'setup 1.4.0') })
  try {
    await expect(dropInstalledDownload(installed, '1.3.0', 'win32')).resolves.toBe(true)
    expect(readdirSync(installed)).toEqual(['installer.exe'])
    await expect(dropInstalledDownload(waiting, '1.3.0', 'win32')).resolves.toBe(false)
    await expect(dropInstalledDownload(fresh, '1.3.0', 'win32')).resolves.toBe(false)
    expect(existsSync(join(waiting, 'pending/Volplane-Setup.exe'))).toBe(true)
  } finally {
    for (const folder of [installed, waiting, fresh]) rmSync(folder, { recursive: true, force: true })
  }
})

it('finds the updater cache app-update.yml names, in each system\'s cache folder', () => {
  const resources = updaterFolder({ 'app-update.yml': 'owner: edgetr\nrepo: volplane-releases\nprovider: github\nupdaterCacheDirName: volplane-updater\n' })
  try {
    expect(updaterCache(resources, 'darwin', {}, '/Users/someone')).toBe(join('/Users/someone', 'Library', 'Caches', 'volplane-updater'))
    expect(updaterCache(resources, 'win32', { LOCALAPPDATA: 'C:\\Users\\someone\\AppData\\Local' }, 'C:\\Users\\someone')).toBe(join('C:\\Users\\someone\\AppData\\Local', 'volplane-updater'))
    expect(updaterCache(join(resources, 'missing'), 'darwin', {}, '/Users/someone')).toBeNull()
  } finally {
    rmSync(resources, { recursive: true, force: true })
  }
})

it('checks only after the updater cache is tidied', async () => {
  vi.useFakeTimers()
  const h = host()
  let tidy!: () => void
  const updates = new Updates(updater as never, h.value, '0.1.0', undefined, undefined, new Promise<void>((resolve) => (tidy = resolve)))
  updater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: false, updateInfo: { version: '0.1.0' } })
  const checked = updates.check(true)
  await vi.advanceTimersByTimeAsync(0)
  expect(updater.checkForUpdates).not.toHaveBeenCalled()
  tidy()
  await checked
  expect(updater.checkForUpdates).toHaveBeenCalledTimes(1)
})

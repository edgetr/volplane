import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import sanitizeHtml from 'sanitize-html'
import type { AppUpdater } from 'electron-updater'
import { shownName } from '../shared/text'
import { verifyUpdate } from './update-signature'
import { ticker } from './ticker'
import {
  UPDATE_NOTE_LENGTH,
  UPDATE_NOTE_LINES,
  UpdateVersion,
  type UpdateState,
  type UpdateStatus
} from '../shared/updates'

// Volplane's own updates, through electron-updater: releases of edgetr/volplane (the
// `publish` entry in package.json, which electron-builder writes into the app as app-update.yml).
// Nothing downloads or installs on its own: a quiet check finds a release, the user's click
// downloads it, and a second click restarts into it once no send is waiting and every window has
// saved what it holds through the app's Quit handshake (close.ts).
export type UpdateEngine = Pick<
  AppUpdater,
  | 'autoDownload'
  | 'autoInstallOnAppQuit'
  | 'allowPrerelease'
  | 'allowDowngrade'
  | 'logger'
  | 'requestHeaders'
  | 'setFeedURL'
  | 'checkForUpdates'
  | 'downloadUpdate'
  | 'quitAndInstall'
  | 'on'
>
export type UpdateHost = {
  // A send is in its Undo delay or on its way to Gmail. Quit would cancel the countdown, so the
  // install waits for it instead.
  sending: () => boolean
  // Runs the app's Quit handshake: true once every window saved what it holds and the services
  // stopped, false when the user kept a window open.
  quit: () => Promise<boolean>
  publish: (status: UpdateStatus) => void
  // The install failed after the app had stopped its services: start this version again.
  relaunch: () => void
}
export const FIRST_CHECK = 30000
export const CHECK_EVERY = 60 * 60000
// Windows: whether a downloaded installer is the release its signature names (update-signature.ts).
export type UpdateVerifier = (file: string, version: string, signature: unknown) => Promise<boolean>
// The Mac waking or unlocking the screen, or Volplane becoming active, checks again once the
// last check that got an answer is this old.
export const CHECK_STALE = 15 * 60000
type Emitter = {
  on(event: string, listener: () => void): unknown
  off(event: string, listener: () => void): unknown
}
// Electron's powerMonitor and app, as index.ts passes them.
export type UpdateEvents = { power: Emitter; app: Emitter }
const WAKES = [
  ['power', 'resume'],
  ['power', 'unlock-screen'],
  ['app', 'did-become-active']
] as const
const SEND_POLL = 500
// Squirrel.Mac fetches the downloaded update from electron-updater's local server, checks its
// code signature against this app's and relaunches. An app still here this long after its services
// stopped relaunches as it is.
const INSTALL_DEADLINE = 120000

export class Updates {
  private update: UpdateState = { state: 'idle' }
  private checking: Promise<void> | null = null
  private checkedAt: number | null = null
  // Removes the check from the app's clock (ticker.ts).
  private every: (() => void) | undefined
  private unwake: (() => void) | undefined
  private launched = false
  private finishing = false
  // The newest release found and the signature its feed carries, and the installer verified with
  // it (Windows), checked again before it runs.
  private signed: { version: string; signature: unknown } | null = null
  private verified: { file: string; version: string; signature: unknown } | null = null
  constructor(
    private engine: UpdateEngine | null,
    private host: UpdateHost,
    private current: string,
    private now: () => number = () => Date.now(),
    private verify?: UpdateVerifier,
    // Tidying the updater's cache (dropInstalledDownload), finished before the first check, so it
    // never meets a download.
    private tidied: Promise<unknown> = Promise.resolve()
  ) {
    engine?.on('download-progress', (progress) => {
      if (this.update.state !== 'downloading') return
      const percent = Math.max(0, Math.min(100, Math.floor(Number(progress.percent) || 0)))
      if (percent === this.update.percent) return
      this.set({ ...this.update, percent })
    })
    // electron-updater reports every failure here as well as through the promise it rejected;
    // only Squirrel.Mac's, after the app stopped for the install, has no promise left to answer.
    engine?.on('error', () => {
      if (this.finishing) this.host.relaunch()
    })
  }
  get installing() {
    return this.finishing
  }
  status(): UpdateStatus {
    return {
      current: this.current,
      enabled: !!this.engine,
      checking: !!this.checking,
      checkedAt: this.checkedAt,
      update: this.update
    }
  }
  // Quietly about 30 seconds after launch, then every hour. App Nap can hold that timer while
  // Volplane is hidden, so waking the Mac, unlocking it or switching to Volplane checks too once
  // the last answer is 15 minutes old; a check that failed (no network yet after a wake) leaves
  // the next one due.
  start(events?: UpdateEvents) {
    if (!this.engine || this.every) return
    this.every = ticker.every(
      CHECK_EVERY,
      () => {
        this.launched = true
        void this.check(false)
      },
      FIRST_CHECK
    )
    if (!events) return
    const due = () => {
      if (!this.launched) return
      if (this.checkedAt !== null && this.now() - this.checkedAt < CHECK_STALE) return
      void this.check(false)
    }
    for (const [source, event] of WAKES) events[source].on(event, due)
    this.unwake = () => {
      for (const [source, event] of WAKES) events[source].off(event, due)
    }
  }
  stop() {
    this.every?.()
    this.unwake?.()
    this.unwake = undefined
  }
  // A check the user asked for reports its failure; a quiet one leaves things as they were.
  async check(asked: boolean) {
    if (!this.engine || ['downloading', 'ready'].includes(this.update.state) || this.finishing)
      return this.status()
    if (!this.checking) {
      this.checking = this.run(asked).finally(() => {
        this.checking = null
        this.publish()
      })
      this.publish()
    }
    await this.checking
    return this.status()
  }
  private async run(asked: boolean) {
    try {
      await this.tidied
      const result = await this.engine!.checkForUpdates()
      if (!this.settles()) return
      this.checkedAt = this.now()
      const version = UpdateVersion.safeParse(result?.updateInfo.version)
      // Windows: a feed naming anything but the one installer is refused before it is offered.
      if (result?.isUpdateAvailable && this.verify && !plainInstaller(result.updateInfo))
        throw Object.assign(new Error('The release names unexpected files.'), { code: 'ERR_UPDATER_UNEXPECTED_FILES' })
      if (result?.isUpdateAvailable && version.success) {
        this.signed = {
          version: version.data,
          signature: (result.updateInfo as { volplaneSignature?: unknown }).volplaneSignature
        }
        this.update = {
          state: 'available',
          version: version.data,
          notes: releaseNotes(result.updateInfo.releaseNotes)
        }
      } else if (result?.isUpdateAvailable) throw new Error('Unreadable release version.')
      else this.update = { state: 'idle' }
    } catch (error) {
      if (!this.settles()) return
      // A releases repository with no release yet, or one still being published.
      if (NO_RELEASE.includes(errorCode(error))) {
        this.checkedAt = this.now()
        this.update = { state: 'idle' }
        return
      }
      if (!asked || this.update.state === 'available') return
      this.update = {
        state: 'error',
        message: failure(error, 'check'),
        retry: 'check',
        version: null,
        notes: []
      }
    }
  }
  // A check that finished after a download began leaves the download alone.
  private settles() {
    return !['downloading', 'ready'].includes(this.update.state) && !this.finishing
  }
  // The user's click on an available update, or on a download that failed.
  download() {
    const update = this.update
    if (!this.engine) return this.status()
    if (update.state === 'error' && update.retry === 'check') {
      void this.check(true)
      return this.status()
    }
    const found =
      update.state === 'available' || (update.state === 'error' && update.version)
        ? { version: update.version!, notes: update.notes }
        : null
    if (!found) return this.status()
    this.set({ state: 'downloading', ...found, percent: 0 })
    this.engine
      .downloadUpdate()
      .then(async (files) => {
        // Windows installs only an installer its signature vouches for; one that fails is removed,
        // so trying again downloads it afresh. electron-updater runs the first file it returns, so
        // that one alone is verified, and anything beside it (a web installer's package) is refused.
        if (this.verify) {
          const [first, ...more] = files ?? []
          const file = first && !more.length && basename(first) === INSTALLER ? first : undefined
          const signature = this.signed?.version === found.version ? this.signed.signature : undefined
          if (!file || !(await this.verify(file, found.version, signature))) {
            for (const path of files ?? []) await rm(path, { force: true }).catch(() => {})
            throw unsigned()
          }
          this.verified = { file, version: found.version, signature }
        }
        this.set({ state: 'ready', ...found, waiting: null })
      })
      .catch((error: unknown) =>
        this.set({
          state: 'error',
          message: failure(error, 'download'),
          retry: 'download',
          ...found
        })
      )
    return this.status()
  }
  // Restart to update: never while a send could still be cancelled by quitting, and only after
  // the Quit handshake saved every window's reply text and drafts. A window kept open keeps the
  // update ready.
  install() {
    const update = this.update
    if (!this.engine || update.state !== 'ready' || update.waiting) return this.status()
    this.set({ ...update, waiting: this.host.sending() ? 'sending' : 'closing' })
    void this.finish()
    return this.status()
  }
  // Windows: the installer that is about to run is the file verified, and still the one its
  // signature vouches for.
  private async intact() {
    const verified = this.verified
    if (!this.verify) return true
    const runs = (this.engine as { installerPath?: unknown } | null)?.installerPath
    return (
      !!verified &&
      runs === verified.file &&
      (await this.verify(verified.file, verified.version, verified.signature))
    )
  }
  private async finish() {
    while (this.host.sending()) await new Promise((resolve) => setTimeout(resolve, SEND_POLL))
    if (this.update.state !== 'ready') return
    if (!(await this.intact())) {
      const update = this.update
      if (this.verified) await rm(this.verified.file, { force: true }).catch(() => {})
      this.verified = null
      this.set({ state: 'error', message: failure(unsigned(), 'download'), retry: 'download', version: update.version, notes: update.notes })
      return
    }
    this.set({ ...this.update, waiting: 'closing' })
    let closed = false
    try {
      closed = await this.host.quit()
    } catch {
      closed = false
    }
    if (!closed) {
      if (this.update.state === 'ready') this.set({ ...this.update, waiting: null })
      return
    }
    this.finishing = true
    setTimeout(() => this.host.relaunch(), INSTALL_DEADLINE)
    // Once more as the last step: services have stopped, so a changed installer starts this
    // version again instead.
    if (!(await this.intact())) return this.host.relaunch()
    try {
      // On Windows the installer runs without its window and opens Volplane again; Squirrel.Mac
      // takes no options.
      this.engine!.quitAndInstall(true, true)
    } catch {
      this.host.relaunch()
    }
  }
  private set(update: UpdateState) {
    this.update = update
    this.publish()
  }
  private publish() {
    this.host.publish(this.status())
  }
}

// The owner of updates for this run. Only a packaged app carrying app-update.yml updates itself,
// and only an official build: a release (VOLPLANE_RELEASE=1), or a test build made with its own
// update key or feed. Anyone else's build from this source never fetches the owner's releases,
// which embed the owner's Google client (docs/agents/google.md).
// VOLPLANE_UPDATE_FEED, for local tests only, points that app at a generic feed (an https URL, or
// http on this Mac) instead of the GitHub releases; a release ignores it (index.ts).
export async function createUpdates(options: {
  packaged: boolean
  official: boolean
  resources: string
  feed: string | undefined
  version: string
  host: UpdateHost
  exists?: (path: string) => boolean
  now?: () => number
  platform?: NodeJS.Platform
  verify?: UpdateVerifier
  // electron-updater's cache folder; found from app-update.yml when not given, none when null.
  cache?: string | null
}) {
  const exists = options.exists ?? existsSync
  const feed = options.feed === undefined ? null : localFeed(options.feed)
  if (
    !options.packaged ||
    !options.official ||
    !exists(join(options.resources, 'app-update.yml')) ||
    (options.feed !== undefined && !feed)
  )
    return new Updates(null, options.host, options.version, options.now)
  // Loaded only here, so a build that never updates never loads it. Node's import() of this
  // CommonJS package names only the exports it can find statically, and autoUpdater is a getter,
  // so it is reached through the module itself (the default export).
  const loaded = (await import('electron-updater')) as typeof import('electron-updater') & {
    default?: typeof import('electron-updater')
  }
  const { autoUpdater } = loaded.default ?? loaded
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false
  autoUpdater.allowPrerelease = false
  autoUpdater.allowDowngrade = false
  // A web installer downloads a package beside the installer it runs; Volplane ships none.
  autoUpdater.disableWebInstaller = true
  // Its log carries release URLs, file paths and raw errors; Volplane keeps none of them.
  autoUpdater.logger = null
  // electron-updater sends a random ID stored per install with every request, for staged
  // rollouts Volplane doesn't use. This value is the same on every Mac.
  autoUpdater.requestHeaders = { 'x-user-staging-id': 'volplane' }
  if (feed) autoUpdater.setFeedURL({ provider: 'generic', url: feed })
  const platform = options.platform ?? process.platform
  const cache = options.cache === undefined ? updaterCache(options.resources, platform) : options.cache
  return new Updates(
    autoUpdater,
    options.host,
    options.version,
    options.now,
    platform === 'win32' ? (options.verify ?? verifyUpdate) : undefined,
    cache ? dropInstalledDownload(cache, options.version, platform).catch(() => false) : undefined
  )
}

// electron-updater's cache folder: the system's cache folder and the name app-update.yml gives.
export function updaterCache(resources: string, platform: NodeJS.Platform, env = process.env, home = homedir()) {
  let name: string | undefined
  try {
    name = /^updaterCacheDirName:\s*['"]?([\w.-]+)['"]?\s*$/m.exec(readFileSync(join(resources, 'app-update.yml'), 'utf8'))?.[1]
  } catch {
    return null
  }
  if (!name) return null
  if (platform === 'darwin') return join(home, 'Library', 'Caches', name)
  if (platform === 'win32') return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), name)
  return null
}
// electron-updater keeps two copies of the update this version came from: the file it downloaded
// (`pending/`, emptied only when a later update arrives) and the copy the next update downloads
// only the changed blocks against (update.zip on macOS; on Windows installer.exe, which the
// installer leaves). Once Volplane runs that version, the downloaded copy is the same file again
// and goes (about 120 MB). An update downloaded and not yet installed is another version, and stays.
export async function dropInstalledDownload(cache: string, version: string, platform: NodeJS.Platform) {
  const pending = join(cache, 'pending')
  let info: { fileName?: unknown; sha512?: unknown }
  try {
    info = JSON.parse(await readFile(join(pending, 'update-info.json'), 'utf8')) as typeof info
  } catch {
    return false
  }
  if (typeof info.fileName !== 'string') return false
  if (platform === 'darwin') {
    if (/^Volplane-(.+)-(?:arm64|x64|universal)-mac\.zip$/.exec(info.fileName)?.[1] !== version) return false
  } else if (platform === 'win32') {
    if (typeof info.sha512 !== 'string' || (await sha512(join(cache, 'installer.exe'))) !== info.sha512) return false
  } else return false
  await rm(pending, { recursive: true, force: true })
  return true
}
// A file's SHA-512 as electron-updater writes it (base64), read in chunks; null if unreadable.
function sha512(path: string) {
  return new Promise<string | null>((resolve) => {
    const hash = createHash('sha512')
    createReadStream(path)
      .on('error', () => resolve(null))
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('base64')))
  })
}
function localFeed(value: string) {
  try {
    const url = new URL(value)
    if (url.username || url.password) return null
    if (url.protocol === 'https:') return url.href
    if (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
      return url.href
  } catch {
    // Not a URL: no feed.
  }
  return null
}

// Windows: the per-user NSIS installer, the only file a Windows release's latest.yml names.
const INSTALLER = 'Volplane-Setup.exe'
// The feed names that installer alone: no web installer package, no second file (electron-updater
// picks among them by extension, falling back to the first), no elevate.exe.
function plainInstaller(info: unknown) {
  const { files, packages } = (info ?? {}) as { files?: unknown; packages?: unknown }
  if (packages != null || !Array.isArray(files) || files.length !== 1) return false
  const file = files[0] as { url?: unknown; isAdminRightsRequired?: unknown } | null
  if (typeof file?.url !== 'string' || file.isAdminRightsRequired != null) return false
  try {
    return decodeURIComponent(new URL(file.url, 'https://feed.invalid/').pathname).split('/').pop() === INSTALLER
  } catch {
    return false
  }
}
const unsigned = () =>
  Object.assign(new Error('The update is not signed by Volplane.'), { code: 'ERR_UPDATER_INVALID_SIGNATURE' })

// Codes of a check that found no release to compare with: none published yet, only drafts or
// prereleases, or the latest still without its macOS update file.
const NO_RELEASE = [
  'ERR_UPDATER_NO_PUBLISHED_VERSIONS',
  'ERR_UPDATER_LATEST_VERSION_NOT_FOUND',
  'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
  'ERR_XML_MISSED_ELEMENT'
]
const errorCode = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : ''
}
// What the hover says. Raw errors carry URLs, paths and response bodies, so none is passed on.
function failure(error: unknown, phase: 'check' | 'download') {
  const text = `${errorCode(error)} ${(error as { message?: unknown } | null)?.message ?? ''}`
  const what = phase === 'check' ? "Couldn't check for updates." : "Couldn't download the update."
  if (
    /net::ERR_|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH/.test(
      text
    )
  )
    return `${what} Check your connection and try again.`
  if (/ERR_CHECKSUM_MISMATCH|ERR_UPDATER_INVALID_SIGNATURE|checksum mismatch/i.test(text))
    return 'The downloaded update was damaged. Try again.'
  return `${what} Try again later.`
}

const BLOCKS = new Set(
  'p div li br hr h1 h2 h3 h4 h5 h6 tr blockquote pre ul ol dl dt dd section table'.split(' ')
)
const NOTE_INPUT = 65536
const unescape = (text: string) =>
  text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
function clip(line: string) {
  if (line.length <= UPDATE_NOTE_LENGTH) return line
  let out = ''
  for (const char of line) {
    if (out.length + char.length > UPDATE_NOTE_LENGTH - 1) break
    out += char
  }
  return `${out.trimEnd()}…`
}
// Release notes as short plain lines: electron-updater gives the GitHub release body as HTML
// (or, from a feed's own notes, text or one note per version). Markup, scripts and styles are
// dropped, each block or list item becomes a line, and the list is bounded.
export function releaseNotes(value: unknown): string[] {
  const sources =
    typeof value === 'string'
      ? [value]
      : Array.isArray(value)
        ? value.map((entry) =>
            typeof (entry as { note?: unknown } | null)?.note === 'string'
              ? (entry as { note: string }).note
              : ''
          )
        : []
  const lines: string[] = []
  for (const source of sources) {
    let text = ''
    const block = (name: string) => {
      if (BLOCKS.has(name)) text += '\n'
    }
    sanitizeHtml(source.slice(0, NOTE_INPUT), {
      allowedTags: [],
      allowedAttributes: {},
      onOpenTag: block,
      onCloseTag: block,
      // The text arrives escaped for HTML; the lines are plain text.
      textFilter: (escaped) => {
        text += unescape(escaped)
        return ''
      }
    })
    for (const raw of text.split('\n')) {
      const line = shownName(raw).replace(/^(?:[-*+•‣◦]|#{1,6}|\d{1,3}[.)])\s+/, '')
      if (!line) continue
      lines.push(clip(line))
      if (lines.length === UPDATE_NOTE_LINES) return lines
    }
  }
  return lines
}

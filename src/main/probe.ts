import { app, BrowserWindow, powerMonitor, powerSaveBlocker, session } from 'electron'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fewTags } from '../shared/html-size'
import { Interrupted, Probes, type Answer, type Run } from './probe-queue'

// Chromium can't be stopped while it parses or sanitizes, and it has inputs that cost it seconds to
// minutes from a few kilobytes of mail; a count of the costs known (src/shared/html-cost.ts) bounds
// only those. So before a window holding the bridge prepares a body that isn't short, this hidden,
// network-blocked, preload-free window prepares it with the reader's own code (src/renderer/probe.ts)
// and main waits at most PROBE_MS, and PER_KB more for each thousand characters, from when the page
// begins on it: a body that took longer, or took the renderer down, is `heavy` and shows as its
// text; its renderer is ended and the next body gets a new window. Main only learns whether the page
// returned. A body that passed in nearly the limit will hold the reader's window about as long once:
// that is the bound. The threat is a small body with a huge cost, so long mail gets its length's
// time (5 MB about 7.5 s; a 1.8 MB newsletter takes about 0.6 s on an Apple Silicon Mac). The limit
// is no verdict when the computer slept or the process stood still meanwhile (the body is prepared
// again), nor when the window was new (once more, in another), nor when no Volplane window was in
// view (the system may slow an app in the background): then it is answered and not kept.
const PROBE_MS = 2500
const PER_KB = 1
// Loading the window, and handing it a body, are not timed against the body but bounded on their own.
const LOAD_MS = 10000
// The window goes this long after its last body, giving back its renderer.
const IDLE_MS = 60000
let window: BrowserWindow | null = null
let ready: Promise<BrowserWindow> | null = null
let idle: ReturnType<typeof setTimeout> | undefined
// The body being prepared: what to do if the renderer goes meanwhile.
let gone: ((error: Error) => void) | null = null
// Set once Quit has saved and stopped everything: a window made while Electron shuts down crashes it.
let stopped = false
let sleeps = 0
let watching = false
// While a body is prepared, macOS's App Nap must not slow Volplane (Chromium's own throttling of a
// hidden window is off: backgroundThrottling).
let awake: number | null = null
// What main's windows are showing: the theme bodies are prepared in, and whether one is in view.
let host = { dark: () => false, foreground: () => true }
export function probeHost(value: typeof host) {
  host = value
}
// The mail cache's record of bodies that passed (the repository's `probe_passes`), so a body that
// passed once isn't prepared again after a restart, and starting Volplane on mail already read
// makes no probe window. Kept by Volplane's version as well as the theme and the body: another
// build prepares mail with other code in another Chromium, so it prepares each body again once.
type PassStore = { passed: (key: string) => boolean; pass: (key: string) => void }
let passes: PassStore | null = null
export function probePasses(store: PassStore | null) {
  passes = store
}
const versioned = (key: string) => createHash('sha256').update(`${app.getVersion()}\u0000${key}`).digest('base64')

function withTimeout<T>(task: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    task,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('The probe window did not load')), ms)
    })
  ]).finally(() => clearTimeout(timer))
}

// Resolves to a loaded window; a failed or hung load discards it so the next body starts clean.
function prober(): Promise<BrowserWindow> {
  if (stopped) return Promise.reject(new Error('Volplane is quitting'))
  if (window && !window.isDestroyed() && ready) return ready
  if (!watching) {
    watching = true
    powerMonitor.on('suspend', () => sleeps++)
    powerMonitor.on('resume', () => sleeps++)
  }
  // Its own files only, as built beside the main window's (the development server's in a dev run).
  const devUrl = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined
  const directory = pathToFileURL(join(__dirname, '../renderer/')).href
  const page = devUrl ? new URL('probe.html', devUrl).href : new URL('probe.html', directory).href
  const devOrigins = devUrl ? [new URL(devUrl).origin, new URL(devUrl).origin.replace(/^http/, 'ws')] : []
  const isolated = session.fromPartition('volplane-probe')
  isolated.webRequest.onBeforeRequest((details, callback) => {
    let origin = ''
    try {
      origin = new URL(details.url).origin
    } catch {
      /* Not a URL: refused. */
    }
    callback({ cancel: !(details.url.startsWith(directory) || /^(data:|about:)/.test(details.url) || devOrigins.includes(origin)) })
  })
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  isolated.setPermissionCheckHandler(() => false)
  const created = new BrowserWindow({
    show: false,
    width: 800,
    height: 200,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
      session: isolated,
      // Hidden, yet it must run at full speed: its time is the verdict.
      backgroundThrottling: false
    }
  })
  created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  created.webContents.on('will-navigate', (event) => event.preventDefault())
  created.webContents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame) event.preventDefault()
  })
  created.webContents.on('will-attach-webview', (event) => event.preventDefault())
  created.webContents.on('render-process-gone', () => {
    if (window !== created) return
    const went = gone
    gone = null
    went?.(new Error('The probe window went'))
    discard()
  })
  window = created
  // Loaded, and its code run once on ordinary mail (`warm`) before any body is timed.
  ready = withTimeout(created.loadURL(page), LOAD_MS)
    .then(() => withTimeout(created.webContents.executeJavaScript('globalThis.warm()'), LOAD_MS))
    .then(() => created)
    .catch((error: unknown) => {
      if (window === created) discard()
      throw error
    })
  return ready
}

const probes = new Probes<{ html: string; dark: boolean }>(
  {
    limit: ({ html }) => PROBE_MS + Math.ceil((html.length / 1000) * PER_KB),
    sleeps: () => sleeps,
    foreground: () => host.foreground(),
    // The cache may be closing or unreadable: the body is then prepared as it would be anyway.
    passed: (key) => {
      try {
        return !!passes?.passed(versioned(key))
      } catch {
        return false
      }
    },
    pass: (key) => {
      try {
        passes?.pass(versioned(key))
      } catch {
        /* Kept in memory for this run all the same. */
      }
    },
    async run({ html, dark }): Promise<Run> {
      clearTimeout(idle)
      const fresh = !window || window.isDestroyed()
      const target = await prober()
      if (awake === null) awake = powerSaveBlocker.start('prevent-app-suspension')
      const started = withTimeout(target.webContents.executeJavaScript(`globalThis.receive(${JSON.stringify(html)})`), LOAD_MS)
      let own: ((error: Error) => void) | null = null
      const done = started.then(
        () =>
          new Promise((resolve, reject) => {
            gone = own = reject
            target.webContents.executeJavaScript(`globalThis.probe(${dark})`).then(resolve, reject)
          }).finally(() => {
            if (gone === own) gone = null
          })
      )
      // Whatever becomes of `done`, its rejection is the queue's to read.
      done.catch(() => {})
      return {
        started,
        done,
        fresh,
        stop: () => {
          if (window !== target) return
          if (!target.isDestroyed()) target.webContents.forcefullyCrashRenderer()
          discard()
        }
      }
    }
  },
  4096,
  () => {
    if (awake !== null) powerSaveBlocker.stop(awake)
    awake = null
    clearTimeout(idle)
    idle = setTimeout(discard, IDLE_MS)
  }
)

// Hashed once per message and body: a conversation handed over again isn't hashed again.
const hashes = new Map<string, string>()
function keyOf(html: string, id?: string) {
  const memo = id === undefined ? undefined : `${id}\u0000${html.length}`
  const found = memo === undefined ? undefined : hashes.get(memo)
  if (found) return found
  const key = createHash('sha256').update(html).digest('base64')
  if (memo !== undefined) {
    hashes.set(memo, key)
    if (hashes.size > 2000) hashes.delete(hashes.keys().next().value!)
  }
  return key
}
// A body is prepared in the windows' theme, which changes what the reader builds of it: each theme
// has its own verdict.
const themed = (key: string, dark: boolean) => `${dark ? 'dark' : 'light'}\u0000${key}`
// Whether a window may prepare this body: short ones at once, others once the probe window has.
export function probeBody(html: string): Promise<Answer> {
  if (fewTags(html)) return Promise.resolve('ok')
  const dark = host.dark()
  return probes.probe(themed(keyOf(html), dark), { html, dark })
}
// Bodies a window may ask about soon (a conversation handed over, the next ones), prepared behind
// what windows ask for so the answer is usually there when they do. `id` names a body for good
// (a message's, with its forwarded ones numbered). Oldest first, so the newest is prepared first.
export function probeBodies(bodies: { id: string; html: string }[]) {
  const dark = host.dark()
  for (const { id, html } of bodies) if (html && !fewTags(html)) probes.ahead(themed(keyOf(html, id), dark), { html, dark })
}

// The main window closed: what waits has no one to show it to, and the window goes.
export function closeProber() {
  probes.clear()
  discard()
}
// Quit: closes the probe window for good.
export function stopProber() {
  stopped = true
  probes.stop()
  discard()
}

function discard() {
  clearTimeout(idle)
  // A body being prepared isn't blamed for the window going.
  const interrupt = gone
  gone = null
  interrupt?.(new Interrupted('The probe window was closed'))
  if (window && !window.isDestroyed()) window.destroy()
  window = null
  ready = null
  if (awake !== null) powerSaveBlocker.stop(awake)
  awake = null
}

// Volplane performance measurement: `npm run perf` (see docs/agents/verification.md).
//
// Drives the real app with Playwright for Electron on macOS and Windows and measures startup,
// memory, view switches, opening conversations, list scrolling and storage, against
//   (empty) a fresh empty profile, and
//   (cache) a cache-only copy of a real cache, when VOLPLANE_PERF_CACHE=<a mail.sqlite3 copy>.
// Nothing is sent anywhere: the profiles are temporary 0700 folders, the app starts with no
// credentials (so it never touches the network or the Keychain; --use-mock-keychain is passed
// anyway) and results are written under the OS temp folder, or VOLPLANE_PERF_OUT, never into
// the checkout.
//
//   npm run perf                       measure and print
//   npm run perf -- --check            also fail (exit 1) when a budget is exceeded
//   npm run perf -- --profiles cache   only one profile (empty, cache)
//   npm run perf -- --help             all options
//
// Environment: VOLPLANE_PERF_CACHE, VOLPLANE_PERF_OUT, VOLPLANE_PERF_BUDGETS (budget file),
// VOLPLANE_EXECUTABLE (a packaged, unhardened app; without it out/main/index.js, `npm run build`).
import { _electron as electron } from '@playwright/test'
import { chmod, copyFile, constants as fsConstants, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir, platform, release, cpus, totalmem, arch } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { parseArgs } from 'node:util'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const { values: options } = parseArgs({
  options: {
    check: { type: 'boolean', default: false },
    strict: { type: 'boolean', default: false },
    profiles: { type: 'string', default: '' },
    runs: { type: 'string', default: '20' },
    launches: { type: 'string', default: '3' },
    'switch-rounds': { type: 'string', default: '4' },
    settle: { type: 'string', default: '5000' },
    idle: { type: 'string', default: '90000' },
    hidden: { type: 'string', default: '70000' },
    budgets: { type: 'string', default: '' },
    json: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false }
  }
})
if (options.help) {
  console.log(`npm run perf -- [options]
  --check             exit 1 when a budget is exceeded (scripts/perf-budgets.json, or --budgets / VOLPLANE_PERF_BUDGETS)
  --strict            with --check, a budgeted metric that could not be measured also fails
  --profiles a,b      empty and/or cache (default: empty, plus cache when VOLPLANE_PERF_CACHE is set)
  --runs N            samples for opening conversations (default 20; at least 5)
  --launches N        launches per profile: the first is cold, the others warm (default 3)
  --switch-rounds N   rounds through Starred, Trash, Done, Reminders and Inbox (default 4)
  --settle MS         wait before each memory reading (default 5000)
  --idle MS           after the session, wait this long untouched and read memory again (default 90000; 0 skips)
  --hidden MS         then hide the window this long (past the one-minute trim) and read memory again (default 70000; 0 skips)
  --json              print only the JSON`)
  process.exit(0)
}
const int = (value, minimum) => Math.max(minimum, Number.parseInt(value, 10) || minimum)
const RUNS = int(options.runs, 5)
const LAUNCHES = int(options.launches, 1)
const ROUNDS = int(options['switch-rounds'], 1)
const SETTLE = int(options.settle, 0)
const IDLE = int(options.idle, 0)
const HIDDEN = int(options.hidden, 0)

const say = (...lines) => { if (!options.json) console.log(...lines) }
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const MB = 1024 * 1024
const mb = (bytes) => +(bytes / MB).toFixed(1)
const round = (value, digits = 1) => +value.toFixed(digits)

// --- statistics --------------------------------------------------------------------------------
const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]
const summary = (values) => {
  const clean = values.filter((value) => typeof value === 'number' && Number.isFinite(value)).sort((a, b) => a - b)
  if (!clean.length) return { n: 0, p50Ms: null, p95Ms: null, maxMs: null }
  return { n: clean.length, p50Ms: round(percentile(clean, 50)), p95Ms: round(percentile(clean, 95)), maxMs: round(clean.at(-1)) }
}
const median = (values) => {
  const clean = values.filter((value) => typeof value === 'number').sort((a, b) => a - b)
  return clean.length ? round(percentile(clean, 50)) : null
}

// --- paths and sizes ----------------------------------------------------------------------------
// Where a real Volplane keeps its profile: a cache copy must never come from there directly.
const liveProfiles = () => {
  const home = homedir()
  const base = platform() === 'win32' ? process.env.APPDATA || join(home, 'AppData', 'Roaming') : platform() === 'darwin' ? join(home, 'Library', 'Application Support') : process.env.XDG_CONFIG_HOME || join(home, '.config')
  return ['Volplane', 'Glide'].map((name) => join(base, name))
}
const inside = (parent, child) => {
  const path = relative(resolve(parent), resolve(child))
  return path === '' || (!!path && !path.startsWith('..') && !isAbsolute(path))
}
const sizeOf = async (path) => {
  let info
  try { info = await lstat(path) } catch { return 0 }
  if (!info.isDirectory()) return info.size
  let total = 0
  let entries = []
  try { entries = await readdir(path) } catch { return 0 }
  for (const name of entries) total += await sizeOf(join(path, name))
  return total
}
const fileSize = async (path) => { try { return (await stat(path)).size } catch { return 0 } }

const outputRoot = resolve(process.env.VOLPLANE_PERF_OUT || join(tmpdir(), 'volplane-perf'))
if (inside(root, outputRoot)) throw new Error(`Results go outside the checkout: VOLPLANE_PERF_OUT is inside ${root}.`)

// --- what runs ----------------------------------------------------------------------------------
const executable = process.env.VOLPLANE_EXECUTABLE ? resolve(process.env.VOLPLANE_EXECUTABLE) : ''
const entry = resolve(root, 'out/main/index.js')
if (!executable && !(await fileSize(entry))) throw new Error('No build: run `npm run build` first (or set VOLPLANE_EXECUTABLE to a packaged, unhardened app).')
const launchOptions = (profile) => {
  const env = { ...process.env, VOLPLANE_USER_DATA: profile }
  // The Electron app must not start as plain Node; the test machine's own client file must not
  // leak into the build under test.
  delete env.ELECTRON_RUN_AS_NODE
  delete env.VOLPLANE_GOOGLE_CLIENT
  return executable
    ? { executablePath: executable, args: ['--use-mock-keychain'], env }
    : { args: [entry, '--use-mock-keychain'], env }
}

const requested = (options.profiles || (process.env.VOLPLANE_PERF_CACHE ? 'empty,cache' : 'empty')).split(',').map((name) => name.trim()).filter(Boolean)
for (const name of requested) if (!['empty', 'cache'].includes(name)) throw new Error(`Unknown profile "${name}": empty or cache.`)
const cacheSource = process.env.VOLPLANE_PERF_CACHE ? resolve(process.env.VOLPLANE_PERF_CACHE) : ''
if (requested.includes('cache')) {
  if (!cacheSource) throw new Error('The cache profile needs VOLPLANE_PERF_CACHE=<path to a mail.sqlite3 copy>.')
  if (!(await fileSize(cacheSource))) throw new Error(`VOLPLANE_PERF_CACHE is not a readable file: ${cacheSource}`)
  if (liveProfiles().some((live) => inside(live, cacheSource))) throw new Error('VOLPLANE_PERF_CACHE is inside a live Volplane profile: make a copy first (sqlite3 -readonly … ".backup").')
}

// --- the page side ------------------------------------------------------------------------------
// Installed before the page's own scripts, so first paint and first row are seen the moment they
// happen. Everything times from the last keydown (the key that ran the command) to two animation
// frames after the DOM shows the result.
const PAGE_SCRIPT = String.raw`(() => {
  if (window.__perf) return
  const perf = (window.__perf = { marks: {}, lastKey: 0, late: document.readyState !== 'loading' && !!document.querySelector('[data-thread]') })
  const wall = () => performance.timeOrigin + performance.now()
  const frames2 = (done) => requestAnimationFrame(() => requestAnimationFrame(done))
  window.addEventListener('keydown', (event) => { perf.lastKey = event.timeStamp }, true)
  let painted = false
  let rowed = false
  const check = () => {
    if (!painted) {
      const rootElement = document.getElementById('root')
      if (rootElement && rootElement.innerText.trim().length > 0) { painted = true; frames2(() => { perf.marks.paint = wall() }) }
    }
    if (!rowed && document.querySelector('[data-thread]')) { rowed = true; frames2(() => { perf.marks.row = wall() }) }
    if (painted && rowed) observer.disconnect()
  }
  const observer = new MutationObserver(check)
  observer.observe(document, { childList: true, subtree: true, characterData: true })
  perf.stop = () => observer.disconnect()
  check()

  // Resolves once ready() holds, two frames after the DOM shows it; null on timeout.
  const until = (ready, timeout = 4000, why) =>
    new Promise((resolve) => {
      // Only a state reached after the key (the last keydown follows arming) counts.
      const armed = performance.now()
      const watch = new MutationObserver(() => test())
      let finished = false
      const finish = (value) => { if (finished) return; finished = true; watch.disconnect(); clearInterval(poll); clearTimeout(limit); resolve(value) }
      const test = () => {
        if (finished || perf.lastKey < armed) return
        let result = null
        try { result = ready() } catch { result = null }
        if (result) frames2(() => finish({ ms: performance.now() - perf.lastKey, ...result }))
      }
      watch.observe(document, { childList: true, subtree: true, attributes: true })
      const poll = setInterval(test, 50)
      const limit = setTimeout(() => finish({ ms: null, timeout: true, state: why ? why() : undefined }), timeout)
      test()
    })
  const label = (item) => (item.getAttribute('aria-label') || item.querySelector('.nav-label')?.textContent || item.textContent || '').trim().replace(/\d+$/, '')
  const sig = () =>
    [...document.querySelectorAll('.list-scroll [data-thread]')].slice(0, 8).map((row) => row.dataset.thread).join('|') +
    (document.querySelector('.empty-state') ? '|empty' : '')
  const navItem = (name) => [...document.querySelectorAll('.nav-item')].find((item) => label(item).toLowerCase().startsWith(name.toLowerCase()))
  perf.hasView = (name) => !!navItem(name)
  perf.activeView = () => { const item = document.querySelector('.nav-item[aria-current="page"]'); return item ? label(item) : null }
  perf.armSwitch = (name) => {
    const before = sig()
    let seen = 0
    return until(() => {
      const item = navItem(name)
      if (!item || item.getAttribute('aria-current') !== 'page') return null
      if (document.querySelector('.empty-state .list-footer, .empty-state .pending-note')) return null
      if (sig() !== before) return { unchanged: false }
      seen ||= performance.now()
      // The list never differed from before (a view that holds the same first rows): not a timing.
      return performance.now() - seen > 700 ? { unchanged: true } : null
    })
  }
  const articles = () => [...document.querySelectorAll('.reader article.message')].map((node) => node.dataset.message).join('|')
  perf.selected = () => document.querySelector('.mail-row.selected')?.dataset.thread ?? null
  perf.armOpen = () => {
    const before = articles()
    const row = perf.selected()
    return until(() => {
      if (!articles() || articles() === before) return null
      const open = [...document.querySelectorAll('.reader article.message.expanded')]
      let partial = false
      for (const message of open) {
        const body = message.querySelector('.message-body')
        if (!body) return null
        if (body.classList.contains('message-partial')) { partial = true; continue }
        // A body main hasn't yet said the window may prepare (src/main/probe.ts) isn't shown yet.
        if (body.querySelector('.mail-body[data-probing]')) return null
        for (const frame of body.querySelectorAll('iframe.mail-body')) if (!frame.hasAttribute('data-revealed')) return null
      }
      return { partial, messages: open.length }
    }, 4000, () => ({
      selectedBefore: row, selected: perf.selected(), articlesBefore: before, articles: articles(),
      expanded: document.querySelectorAll('.reader article.message.expanded').length,
      frames: [...document.querySelectorAll('.reader iframe.mail-body')].map((frame) => frame.hasAttribute('data-revealed')),
      partial: document.querySelectorAll('.reader .message-partial').length
    }))
  }
  // Arms in one call and returns at once; the result is read with perf.pending after the keys, so
  // the key can never arrive before the watching starts.
  perf.begin = (kind, ...args) => { perf.pending = perf[kind](...args); return true }
  perf.armSelector = (selector, absent = false) => until(() => (!!document.querySelector(selector) !== absent ? {} : null), 4000)

  let frames = null
  perf.startFrames = () => {
    frames = { times: [], running: true, long: 0 }
    try { new PerformanceObserver((list) => { frames.long += list.getEntries().length }).observe({ entryTypes: ['longtask'] }) } catch {}
    let last = performance.now()
    const loop = (now) => { if (!frames.running) return; frames.times.push(now - last); last = now; requestAnimationFrame(loop) }
    requestAnimationFrame(loop)
  }
  perf.stopFrames = () => {
    frames.running = false
    const times = frames.times.slice(1).sort((a, b) => a - b)
    const total = times.reduce((sum, value) => sum + value, 0)
    const pick = (p) => times[Math.min(times.length - 1, Math.ceil((p / 100) * times.length) - 1)]
    return {
      frames: times.length,
      durationMs: total,
      fps: times.length ? (times.length / total) * 1000 : 0,
      p50FrameMs: pick(50),
      p95FrameMs: pick(95),
      maxFrameMs: times.at(-1) ?? 0,
      slowFramesPercent: times.length ? (times.filter((value) => value > 33.4).length / times.length) * 100 : 0,
      longTasks: frames.long
    }
  }
})()`

// --- measuring one running app ------------------------------------------------------------------
const mainPage = async (app) => {
  for (let tries = 0; tries < 200; tries++) {
    for (const page of app.windows()) {
      // The keep-alive window (frame.ts) loads no page and runs no script: an evaluate there never
      // answers, so each window gets a moment.
      const ready = await Promise.race([page.evaluate(() => !!window.volplane).catch(() => false), sleep(300).then(() => false)])
      if (ready) return page
    }
    await sleep(50)
  }
  throw new Error('Volplane never opened its window.')
}

async function launch(profile, options_ = {}) {
  const app = await electron.launch(launchOptions(profile))
  await app.context().addInitScript(PAGE_SCRIPT)
  const page = await mainPage(app)
  // The window can open before the script is registered: install it now, and say so.
  const early = await page.evaluate(() => !!window.__perf)
  if (!early) await page.evaluate(PAGE_SCRIPT)
  const startedAt = await app.evaluate(() => Date.now() - process.uptime() * 1000)
  return { app, page, startedAt, early, ...options_ }
}

async function startup(session, expectRows) {
  const { page, startedAt } = session
  const found = await page
    .waitForFunction(
      (rows) => (rows ? !!window.__perf.marks.row : !!window.__perf.marks.paint) && !!window.__perf.marks.paint,
      expectRows,
      { timeout: 90000, polling: 25 }
    )
    .then(() => true, () => false)
  const marks = await page.evaluate(() => window.__perf.marks)
  return {
    firstPaintMs: marks.paint ? round(marks.paint - startedAt) : null,
    firstRowMs: marks.row ? round(marks.row - startedAt) : null,
    // A page script installed after the page began can only bound the time from above.
    precise: session.early,
    completed: found
  }
}

// What the processes really hold. Working sets count the pages every process shares (Electron's
// framework, fonts) once per process; macOS's physical footprint (`footprint`, which counts shared
// memory once over the processes named) and Windows' private bytes don't.
function footprints(pids) {
  if (platform() !== 'darwin' || !pids.length) return null
  const file = join(outputRoot, `footprint-${process.pid}.json`)
  try {
    mkdirSync(outputRoot, { recursive: true, mode: 0o700 })
    execFileSync('footprint', ['-f', 'bytes', '-j', file, ...pids.flatMap((pid) => ['-p', String(pid)])], { stdio: 'ignore' })
    const out = JSON.parse(readFileSync(file, 'utf8'))
    return { totalKB: out['total footprint'] / 1024, byPid: new Map(out.processes.map((entry) => [entry.pid, entry.footprint / 1024])) }
  } catch {
    return null
  } finally {
    rmSync(file, { force: true })
  }
}

async function memory(session) {
  const { app, page } = session
  const processes = await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows().map((window) => ({
      pid: window.webContents.getOSProcessId(),
      visible: window.isVisible() && window.isFocusable(),
      url: window.webContents.getURL()
    }))
    return electronApp.getAppMetrics().map((metric) => ({
      pid: metric.pid,
      type: metric.type,
      name: metric.name ?? metric.serviceName ?? null,
      workingSetKB: metric.memory.workingSetSize,
      privateKB: metric.memory.privateBytes ?? null,
      cpuPercent: metric.cpu.percentCPUUsage,
      window: windows.find((window) => window.pid === metric.pid) ?? null
    }))
  })
  const mainUsage = await app.evaluate(() => process.memoryUsage())
  let heap = null
  let heapAfterGc = null
  try {
    const cdp = await page.context().newCDPSession(page)
    heap = (await cdp.send('Runtime.getHeapUsage')).usedSize
    await cdp.send('HeapProfiler.collectGarbage')
    heapAfterGc = (await cdp.send('Runtime.getHeapUsage')).usedSize
    await cdp.detach()
  } catch {
    heap = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? null)
  }
  const kb = (list) => list.reduce((sum, metric) => sum + metric.workingSetKB, 0)
  const measured = footprints(processes.map((metric) => metric.pid))
  for (const metric of processes) metric.footprintKB = measured?.byPid.get(metric.pid) ?? metric.privateKB
  const privateTotal = processes.every((metric) => metric.privateKB != null) ? processes.reduce((sum, metric) => sum + metric.privateKB, 0) : null
  const footprintKB = measured?.totalKB ?? privateTotal
  const tabs = processes.filter((metric) => metric.type === 'Tab')
  const mainTab = tabs.find((metric) => metric.window?.visible && !metric.window.url.startsWith('about:')) ?? null
  const mbOfKb = (value) => round(value / 1024)
  return {
    processCount: processes.length,
    totalMB: mbOfKb(kb(processes)),
    // macOS: physical footprint, shared memory once; Windows: private bytes.
    footprintMB: footprintKB == null ? null : mbOfKb(footprintKB),
    browserMB: mbOfKb(kb(processes.filter((metric) => metric.type === 'Browser'))),
    mainWindowRendererMB: mainTab ? mbOfKb(mainTab.workingSetKB) : null,
    otherRenderersMB: mbOfKb(kb(tabs) - (mainTab?.workingSetKB ?? 0)),
    gpuMB: mbOfKb(kb(processes.filter((metric) => metric.type === 'GPU'))),
    utilityMB: mbOfKb(kb(processes.filter((metric) => metric.type === 'Utility'))),
    mainRssMB: mb(mainUsage.rss),
    mainHeapUsedMB: mb(mainUsage.heapUsed),
    mainExternalMB: mb(mainUsage.external),
    rendererHeapMB: heap == null ? null : mb(heap),
    rendererHeapAfterGcMB: heapAfterGc == null ? null : mb(heapAfterGc),
    processes: processes.map(({ pid, type, name, workingSetKB, privateKB, footprintKB: own, cpuPercent }) => ({ pid, type, name, workingSetMB: mbOfKb(workingSetKB), privateMB: privateKB == null ? null : mbOfKb(privateKB), footprintMB: own == null ? null : mbOfKb(own), cpuPercent: round(cpuPercent, 2) }))
  }
}

// Working set only (no GC, no waiting): how much each stage of the session added.
async function stageMemory(session) {
  const processes = await session.app.evaluate(({ app }) => app.getAppMetrics().map((metric) => ({ type: metric.type, kb: metric.memory.workingSetSize })))
  const total = processes.reduce((sum, metric) => sum + metric.kb, 0)
  const tabs = processes.filter((metric) => metric.type === 'Tab').map((metric) => metric.kb).sort((a, b) => b - a)
  return { totalMB: round(total / 1024), largestRendererMB: round((tabs[0] ?? 0) / 1024) }
}

// ControlOrMeta is ⌘ on macOS and Ctrl on Windows, as the app reads them.
const press = (page, key) => page.keyboard.press(key)
const sequence = async (page, keys) => { for (const key of keys) await press(page, key) }
// Watches for what the keys cause, presses them, and returns the timing.
async function timed(page, keys, kind, ...args) {
  await page.evaluate(([name, rest]) => window.__perf.begin(name, ...rest), [kind, args])
  await sequence(page, keys)
  return page.evaluate(() => window.__perf.pending)
}

async function focusList(page) {
  await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined))
  await page.locator('.mail-row').first().focus().catch(() => {})
}

async function scroll(session) {
  const { page } = session
  const box = await page.locator('.list-scroll').boundingBox()
  if (!box) return null
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.evaluate(() => window.__perf.startFrames())
  // About 8,000 px down (past the first page of 100 rows) and back, in wheel steps.
  for (let step = 0; step < 80; step++) { await page.mouse.wheel(0, 100); await sleep(10) }
  await sleep(300)
  for (let step = 0; step < 80; step++) { await page.mouse.wheel(0, -100); await sleep(10) }
  await sleep(300)
  const stats = await page.evaluate(() => window.__perf.stopFrames())
  return {
    frames: stats.frames,
    fps: round(stats.fps),
    p50FrameMs: round(stats.p50FrameMs),
    p95FrameMs: round(stats.p95FrameMs),
    maxFrameMs: round(stats.maxFrameMs),
    slowFramesPercent: round(stats.slowFramesPercent),
    longTasks: stats.longTasks
  }
}

// Opening: J moves the cursor and, side by side, the reader shows that conversation at once.
async function openings(session, count) {
  const { page } = session
  await focusList(page)
  const forward = []
  for (let index = 0; index < count; index++) { forward.push(await timed(page, ['j'], 'armOpen')); await sleep(150) }
  const back = []
  for (let index = 0; index < count - 1; index++) { back.push(await timed(page, ['k'], 'armOpen')); await sleep(150) }
  const usable = (list) => list.filter((sample) => sample.ms != null)
  return {
    forward,
    back,
    metrics: {
      new: { ...summary(usable(forward).map((sample) => sample.ms)), timeouts: forward.length - usable(forward).length, partial: usable(forward).filter((sample) => sample.partial).length },
      revisit: { ...summary(usable(back).map((sample) => sample.ms)), timeouts: back.length - usable(back).length, partial: usable(back).filter((sample) => sample.partial).length }
    }
  }
}

const VIEWS = [
  ['Starred', ['g', 's']],
  ['Trash', ['g', 't']],
  ['Done', ['g', 'o']],
  ['Reminders', ['g', 'h']],
  ['Inbox', ['g', 'i']]
]
async function switches(session, rounds) {
  const { page } = session
  const samples = []
  const skipped = new Set()
  await focusList(page)
  for (let round_ = 0; round_ < rounds; round_++) {
    for (const [name, keys] of VIEWS) {
      if (!(await page.evaluate((view) => window.__perf.hasView(view), name))) { skipped.add(name); continue }
      if ((await page.evaluate(() => window.__perf.activeView()))?.toLowerCase().startsWith(name.toLowerCase())) continue
      const sample = await timed(page, keys, 'armSwitch', name)
      samples.push({ view: name, ...sample })
      await sleep(250)
    }
  }
  const timings = samples.filter((sample) => sample.ms != null && !sample.unchanged)
  const byView = {}
  for (const [name] of VIEWS) {
    const own = timings.filter((sample) => sample.view === name)
    if (own.length) byView[name] = summary(own.map((sample) => sample.ms))
  }
  return {
    samples,
    metrics: {
      ...summary(timings.map((sample) => sample.ms)),
      timeouts: samples.filter((sample) => sample.timeout).length,
      unchanged: samples.filter((sample) => sample.unchanged).length,
      skippedViews: [...skipped],
      byView
    }
  }
}

async function surfaces(session) {
  const { page } = session
  const out = {}
  const surface = async (name, keys, selector) => {
    const result = await timed(page, keys, 'armSelector', selector)
    let closing = await timed(page, ['Escape'], 'armSelector', selector, true)
    if (closing.timeout) closing = await timed(page, ['Escape'], 'armSelector', selector, true)
    out[name] = { openMs: result.ms == null ? null : round(result.ms), closeMs: closing.ms == null ? null : round(closing.ms), closed: !closing.timeout }
    await sleep(300)
  }
  await surface('palette', ['ControlOrMeta+k'], '[cmdk-input]')
  await surface('settings', ['ControlOrMeta+,'], '.settings-nav')
  await surface('composer', ['c'], '.composer')
  return out
}

async function storage(profile, bundle) {
  const entries = await readdir(profile).catch(() => [])
  const top = []
  for (const name of entries) top.push([name, await sizeOf(join(profile, name))])
  top.sort((a, b) => b[1] - a[1])
  return {
    cacheBytes: await fileSize(join(profile, 'mail.sqlite3')),
    walBytes: await fileSize(join(profile, 'mail.sqlite3-wal')),
    shmBytes: await fileSize(join(profile, 'mail.sqlite3-shm')),
    userDataBytes: top.reduce((sum, [, size]) => sum + size, 0),
    userDataLargest: top.slice(0, 6).filter(([, size]) => size > MB).map(([name, size]) => ({ name, MB: mb(size) })),
    ...bundle
  }
}

async function bundleSizes() {
  if (!executable) {
    return { bundleKind: 'dev build (out/)', bundleBytes: await sizeOf(join(root, 'out')), asarBytes: null }
  }
  const parts = executable.split(sep)
  const appIndex = parts.findIndex((part) => part.toLowerCase().endsWith('.app'))
  const directory = appIndex >= 0 ? parts.slice(0, appIndex + 1).join(sep) || sep : dirname(executable)
  const asar = appIndex >= 0 ? join(directory, 'Contents', 'Resources', 'app.asar') : join(directory, 'resources', 'app.asar')
  return { bundleKind: 'packaged app', bundlePath: directory, bundleBytes: await sizeOf(directory), asarBytes: await fileSize(asar) }
}

// --- one profile --------------------------------------------------------------------------------
async function measureProfile(name, bundle) {
  const profile = await mkdtemp(join(tmpdir(), `volplane-perf-${name}-`))
  await chmod(profile, 0o700).catch(() => {})
  const notes = []
  try {
    const rows = name === 'cache'
    if (rows) await copyFile(cacheSource, join(profile, 'mail.sqlite3'), fsConstants.COPYFILE_FICLONE)
    const launches = []
    let session = null
    let result = {}
    for (let index = 0; index < LAUNCHES; index++) {
      session = await launch(profile)
      const timing = await startup(session, rows)
      launches.push({ ...timing, kind: index === 0 ? 'cold' : 'warm' })
      say(`  ${name}: launch ${index + 1}/${LAUNCHES} ${index === 0 ? '(cold)' : '(warm)'}  first paint ${timing.firstPaintMs} ms${rows ? `, first row ${timing.firstRowMs} ms` : ''}`)
      if (!timing.completed) notes.push(`launch ${index + 1}: ${rows ? 'no list row appeared' : 'nothing painted'} within 90 s`)
      if (index < LAUNCHES - 1) {
        // A real session outlasts its first row: what a start leaves for the next (stored layouts,
        // bodies the probe window passed) is in place before it closes.
        await sleep(SETTLE)
        await session.app.close().catch(() => {})
        session = null
        await sleep(1500)
      }
    }
    const warm = launches.filter((entry_) => entry_.kind === 'warm')
    result.startup = {
      coldFirstPaintMs: launches[0].firstPaintMs,
      coldFirstRowMs: launches[0].firstRowMs,
      warmFirstPaintMs: median(warm.map((entry_) => entry_.firstPaintMs)),
      warmFirstRowMs: median(warm.map((entry_) => entry_.firstRowMs)),
      preciseTiming: launches.every((entry_) => entry_.precise),
      launches
    }
    // Memory after start is read at the size the window opened at, as a user starts it: resizing
    // first would give the reader a width it never measured and bring the measuring window up.
    await session.page.evaluate(() => window.__perf.stop())
    // A first-run coach mark over the Inbox would take keys.
    if (await session.page.locator('.coach').count()) { await press(session.page, 'Escape'); await sleep(300) }
    await sleep(SETTLE)
    const memoryAfterStartup = await memory(session)
    // The last launch carries the session; the window gets a fixed size first, so the layout
    // (list beside the reader) is the same on every machine.
    await session.app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find((candidate) => candidate.isVisible() && candidate.isFocusable())
      if (window) { window.setContentSize(1400, 900); window.center() }
    })
    await sleep(500)
    result.memory = { afterStartup: memoryAfterStartup }
    if (rows) {
      say(`  ${name}: scrolling, opening ${RUNS} conversations, switching views`)
      const stages = { startup: await stageMemory(session) }
      result.scroll = await scroll(session)
      stages.afterScroll = await stageMemory(session)
      const opened = await openings(session, RUNS)
      result.open = opened.metrics
      stages.afterOpens = await stageMemory(session)
      const switched = await switches(session, ROUNDS)
      result.viewSwitch = switched.metrics
      stages.afterSwitches = await stageMemory(session)
      result.memory.stages = stages
      result.samples = { open: opened.forward, revisit: opened.back, viewSwitch: switched.samples }
    } else {
      notes.push('No mail in this profile: scroll, opening and view switches are measured on the cache profile.')
    }
    result.surfaces = await surfaces(session)
    await sleep(SETTLE)
    result.memory.afterSession = await memory(session)
    // Left alone, as a user leaves it: the hidden helper windows go and caches settle.
    if (IDLE) {
      say(`  ${name}: idle ${Math.round(IDLE / 1000)} s`)
      await sleep(IDLE)
      result.memory.afterIdle = await memory(session)
    }
    // Hidden, as a mail app mostly is: past the minute after which a hidden window is trimmed.
    if (HIDDEN) {
      say(`  ${name}: hidden ${Math.round(HIDDEN / 1000)} s`)
      await session.app.evaluate(({ BrowserWindow }) => {
        for (const window of BrowserWindow.getAllWindows()) if (window.isVisible() && window.isFocusable()) window.hide()
      })
      await sleep(HIDDEN)
      result.memory.whileHidden = await memory(session)
    }
    await session.app.close().catch(() => {})
    session = null
    await sleep(1000)
    result.storage = await storage(profile, bundle)
    result.notes = notes
    return result
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 }).catch(() => {})
  }
}

// --- budgets ------------------------------------------------------------------------------------
const lookup = (object, path) => path.split('.').reduce((value, key) => (value == null ? undefined : value[key]), object)
async function checkBudgets(profiles) {
  const file = resolve(options.budgets || process.env.VOLPLANE_PERF_BUDGETS || join(root, 'scripts', 'perf-budgets.json'))
  const budgets = JSON.parse(await readFile(file, 'utf8'))
  const scale = budgets.platformScale?.[platform()] ?? 1
  const rows = []
  for (const [name, limits] of Object.entries(budgets.limits ?? {})) {
    if (!profiles[name]) { rows.push({ profile: name, status: 'skipped', note: 'profile not measured' }); continue }
    for (const [path, limit] of Object.entries(limits)) {
      const value = lookup(profiles[name], path)
      const allowed = round(limit * scale, 1)
      if (typeof value !== 'number') rows.push({ profile: name, metric: path, limit: allowed, status: options.strict ? 'fail' : 'unmeasured' })
      else rows.push({ profile: name, metric: path, value, limit: allowed, status: value <= allowed ? 'ok' : 'fail' })
    }
  }
  return { file, scale, rows, failed: rows.filter((row) => row.status === 'fail') }
}

// --- report -------------------------------------------------------------------------------------
const f = (value, unit = '') => (value == null ? '—' : `${value}${unit}`)
function table(name, profile) {
  const lines = [`\n== ${name} profile ==`]
  const s = profile.startup
  lines.push(`Start      cold  first paint ${f(s.coldFirstPaintMs, ' ms')}${name === 'cache' ? `, first row ${f(s.coldFirstRowMs, ' ms')}` : ''}`)
  lines.push(`           warm  first paint ${f(s.warmFirstPaintMs, ' ms')}${name === 'cache' ? `, first row ${f(s.warmFirstRowMs, ' ms')}` : ''}${s.preciseTiming ? '' : '  (page script installed late: upper bounds)'}`)
  for (const [label, key] of [['after start', 'afterStartup'], ['after session', 'afterSession'], ['after idle', 'afterIdle'], ['while hidden', 'whileHidden']]) {
    const m = profile.memory[key]
    if (!m) continue
    lines.push(`Memory ${label.padEnd(13)} footprint ${f(m.footprintMB, ' MB')} | working sets ${f(m.totalMB, ' MB')} in ${m.processCount} processes | browser ${f(m.browserMB)} | window renderer ${f(m.mainWindowRendererMB)} | other renderers ${f(m.otherRenderersMB)} | gpu ${f(m.gpuMB)} | utility ${f(m.utilityMB)}`)
    lines.push(`                       main rss ${f(m.mainRssMB)} heap ${f(m.mainHeapUsedMB)} | renderer JS heap ${f(m.rendererHeapMB)} (${f(m.rendererHeapAfterGcMB)} after GC)`)
  }
  if (profile.viewSwitch) {
    const v = profile.viewSwitch
    lines.push(`View switch  p50 ${f(v.p50Ms, ' ms')}  p95 ${f(v.p95Ms, ' ms')}  max ${f(v.maxMs, ' ms')}  (n=${v.n}, ${v.timeouts} timed out, ${v.unchanged} unchanged${v.skippedViews.length ? `, no ${v.skippedViews.join('/')}` : ''})`)
    lines.push(`             ${Object.entries(v.byView).map(([view, stats]) => `${view} ${f(stats.p50Ms)}/${f(stats.p95Ms)}`).join('   ')}  (p50/p95 ms)`)
    const o = profile.open
    lines.push(`Open         new p50 ${f(o.new.p50Ms, ' ms')}  p95 ${f(o.new.p95Ms, ' ms')}  max ${f(o.new.maxMs, ' ms')}  (n=${o.new.n}, ${o.new.partial} body not downloaded)`)
    lines.push(`             revisit p50 ${f(o.revisit.p50Ms, ' ms')}  p95 ${f(o.revisit.p95Ms, ' ms')}  (n=${o.revisit.n})`)
    const sc = profile.scroll
    const stages = profile.memory.stages
    if (stages) lines.push(`Memory growth  ${Object.entries(stages).map(([stage, m]) => `${stage} ${m.totalMB} MB (largest renderer ${m.largestRendererMB})`).join(' → ')}`)
    if (sc) lines.push(`Scroll       ${sc.fps} fps over ${sc.frames} frames | frame p50 ${sc.p50FrameMs} p95 ${sc.p95FrameMs} max ${sc.maxFrameMs} ms | ${sc.slowFramesPercent}% slow (>33 ms) | ${sc.longTasks} long tasks`)
  }
  const ui = profile.surfaces
  lines.push(`Surfaces     ${Object.entries(ui).map(([surface, stats]) => `${surface} open ${f(stats.openMs == null ? null : Math.round(stats.openMs), ' ms')}${stats.closed ? '' : ' (stayed open)'}`).join(' | ')}`)
  const st = profile.storage
  lines.push(`Storage      cache ${mb(st.cacheBytes)} MB + WAL ${mb(st.walBytes)} MB | user data ${mb(st.userDataBytes)} MB | ${st.bundleKind} ${mb(st.bundleBytes)} MB${st.asarBytes ? ` (app.asar ${mb(st.asarBytes)} MB)` : ''}`)
  for (const note of profile.notes) lines.push(`Note         ${note}`)
  return lines.join('\n')
}

// --- run ----------------------------------------------------------------------------------------
const machine = {
  platform: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model ?? null, cores: cpus().length, memoryGiB: Math.round(totalmem() / 2 ** 30),
  node: process.version, electron: (() => { try { return JSON.parse(execFileSync(process.execPath, ['-p', 'JSON.stringify(require("electron/package.json").version)'], { cwd: root }).toString()) } catch { return null } })()
}
const commit = (() => { try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root }).toString().trim() } catch { return null } })()
const report = { startedAt: new Date().toISOString(), commit, build: executable || 'out/main/index.js (dev build)', settings: { runs: RUNS, launches: LAUNCHES, switchRounds: ROUNDS, settleMs: SETTLE, idleMs: IDLE, hiddenMs: HIDDEN }, machine, profiles: {} }

say(`Volplane performance · ${machine.platform} ${machine.arch} · ${commit ?? 'no commit'} · ${executable || 'dev build'}`)
const bundle = await bundleSizes()
for (const name of requested) {
  say(`\nMeasuring the ${name} profile…`)
  report.profiles[name] = await measureProfile(name, bundle)
  say(table(name, report.profiles[name]))
}
let verdict = null
if (options.check) {
  verdict = await checkBudgets(report.profiles)
  report.budgets = verdict
  say(`\n== budgets (${verdict.file}${verdict.scale !== 1 ? `, scaled ×${verdict.scale}` : ''}) ==`)
  for (const row of verdict.rows) say(row.status === 'skipped' ? `  skipped  ${row.profile}: ${row.note}` : `  ${row.status.padEnd(10)} ${row.profile}.${row.metric}  ${row.value ?? '—'} (limit ${row.limit})`)
  say(verdict.failed.length ? `\n${verdict.failed.length} budget(s) exceeded.` : '\nAll budgets met.')
}
await mkdir(outputRoot, { recursive: true, mode: 0o700 })
const stamp = report.startedAt.replace(/[:.]/g, '-')
const file = join(outputRoot, `perf-${stamp}.json`)
await writeFile(file, JSON.stringify(report, null, 2), { mode: 0o600 })
await writeFile(join(outputRoot, 'latest.json'), JSON.stringify(report, null, 2), { mode: 0o600 })
if (options.json) console.log(JSON.stringify(report, null, 2))
else say(`\nResults: ${file}`)
process.exit(verdict?.failed.length ? 1 : 0)

// Measures the built app (out/) on a cache-only profile: cold start to the first list row,
// memory per process (app.getAppMetrics, process.memoryUsage), idle wakeups, and the same with the
// main window closed. Usage: node scripts/perf-runtime.mjs <profile directory> [label]
// The profile must be outside the checkout (VOLPLANE_USER_DATA); results print as JSON.
import { _electron as electron } from '@playwright/test'
import { resolve } from 'node:path'

const [directory, label = 'run'] = process.argv.slice(2)
if (!directory) throw new Error('Usage: node scripts/perf-runtime.mjs <profile directory> [label]')
const env = { ...process.env, VOLPLANE_USER_DATA: resolve(directory) }
delete env.ELECTRON_RUN_AS_NODE
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const metrics = (app) =>
  app.evaluate(async ({ app, webContents }) => {
    // Which page each renderer holds: the app's window, the measuring window (a data: host), or none.
    const pages = new Map(
      webContents.getAllWebContents().map((contents) => {
        const url = contents.getURL()
        return [contents.getOSProcessId(), url.startsWith('data:') ? 'measure' : url ? 'window' : 'blank']
      })
    )
    // Frames in a process of their own (the reader's sandboxed message frames, when isolated).
    for (const contents of webContents.getAllWebContents())
      for (const frame of contents.mainFrame?.framesInSubtree ?? [])
        if (!pages.has(frame.osProcessId)) pages.set(frame.osProcessId, 'frame')
    const list = app.getAppMetrics().map((m) => ({
      type: m.type,
      name: m.name || pages.get(m.pid) || '',
      pid: m.pid,
      mb: Math.round(m.memory.workingSetSize / 1024),
      wakeups: m.cpu.idleWakeupsPerSecond,
      cpu: Math.round(m.cpu.percentCPUUsage * 10) / 10
    }))
    const main = process.memoryUsage()
    const info = await process.getProcessMemoryInfo()
    return {
      mainPrivateMb: Math.round(info.private / 1024),
      mainExternalMb: Math.round(main.external / 1048576),
      processes: list,
      totalMb: list.reduce((sum, m) => sum + m.mb, 0),
      mainHeapMb: Math.round(main.heapUsed / 1048576),
      mainRssMb: Math.round(main.rss / 1048576)
    }
  })

const started = Date.now()
// PERF_ARGS: extra Chromium switches to compare (space-separated).
const extra = (process.env.PERF_ARGS ?? '').split(' ').filter(Boolean)
const app = await electron.launch({ args: [resolve('out/main/index.js'), '--use-mock-keychain', ...extra], env })
const page = await app.firstWindow()
const windowAt = Date.now() - started
await page.waitForSelector('[data-thread]', { timeout: 60000 })
const firstRow = Date.now() - started
// Let startup work settle, then sample twice (getAppMetrics' CPU figures are since the last call).
await sleep(5000)
await metrics(app)
await sleep(10000)
const settled = await metrics(app)
// Past the measuring window's idle time.
await sleep(20000)
await metrics(app)
await sleep(5000)
const idle = await metrics(app)
// Close the main window: Volplane keeps running.
await app.evaluate(({ BrowserWindow }) => {
  for (const window of BrowserWindow.getAllWindows()) if (window.isVisible() && window.webContents.getURL()) window.close()
})
await sleep(15000)
await metrics(app)
await sleep(10000)
const closed = await metrics(app)
// Open it again, as the Dock icon does, and time it to its first row.
const reopening = Date.now()
const [reopened] = await Promise.all([app.waitForEvent('window'), app.evaluate(({ app }) => app.emit('activate'))])
await reopened.waitForSelector('[data-thread]', { timeout: 60000 })
const reopenRow = Date.now() - reopening
await app.evaluate(({ app }) => app.quit()).catch(() => {})
await app.close().catch(() => {})
const brief = (sample) => ({
  ...sample,
  processes: sample.processes.map((m) => `${m.type}${m.name ? ':' + m.name : ''} ${m.mb}MB wake=${m.wakeups} cpu=${m.cpu}`)
})
console.log(JSON.stringify({ label, windowAt, firstRow, reopenRow, settled: brief(settled), idle: brief(idle), closed: brief(closed) }, null, 1))

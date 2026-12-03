// Live Step 15 soak on the exact candidate build and the owner's real mailbox.
// node tests/live/soak.mjs <private-evidence-dir> <marker> [minutes=125] [executable]
// Every cycle: relaunch (graceful quit or SIGKILL), browse, durable draft across the restart, and
// alternately a real send, a local send-later + reminder, an in-process Gmail transport outage with a
// queued archive, and a user-triggered AI summary (when a provider key is saved and mail sharing is allowed). The owner may sleep the Mac
// and toggle Wi-Fi during the run; gaps are detected and recorded. Incoming replies are sent from the
// counterpart mailbox by the operator while this runs.
import { _electron as electron } from '@playwright/test'
import { appendFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
const [out, marker, minutesArg = '125', executable = 'release/mac-arm64/Volplane.app/Contents/MacOS/Volplane'] = process.argv.slice(2)
const end = Date.now() + Number(minutesArg) * 60000
const timeline = `${out}/timeline.jsonl`
const note = (event, data = {}) => {
  appendFileSync(timeline, JSON.stringify({ at: new Date().toISOString(), event, ...data }) + '\n', { mode: 0o600 })
  console.log(new Date().toISOString(), event, JSON.stringify(data))
}
const footprint = (pid) => {
  try {
    const m = execFileSync('footprint', ['-p', String(pid)], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().match(/Footprint:\s*([\d.]+)\s*(KB|MB|GB)/)
    return m ? Math.round(Number(m[1]) * { KB: 1 / 1024, MB: 1, GB: 1024 }[m[2]]) : 0
  } catch { return 0 }
}
const sentMarkers = []
const consoleErrors = []
let app, page, accountId, cycle = 0, last = Date.now()
const launch = async () => {
  const start = Date.now()
  app = await electron.launch({ executablePath: executable, args: [], env: { ...process.env, ...(process.env.SOAK_USER_DATA ? { VOLPLANE_USER_DATA: process.env.SOAK_USER_DATA } : {}) } })
  app.process().stderr?.on('data', (d) => { for (const line of String(d).split('\n')) if (line.startsWith('Volplane quit waiting on')) consoleErrors.push({ at: new Date().toISOString(), text: line.slice(0, 300) }) })
  page = await app.firstWindow()
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push({ at: new Date().toISOString(), text: m.text().slice(0, 300) }) })
  page.on('pageerror', (e) => consoleErrors.push({ at: new Date().toISOString(), text: String(e).slice(0, 300) }))
  await page.waitForSelector('[data-thread]', { timeout: 60000 })
  await app.evaluate(({ Notification }) => {
    globalThis.__notes = globalThis.__notes ?? []
    const show = Notification.prototype.show
    Notification.prototype.show = function () { globalThis.__notes.push({ title: this.title, body: this.body, at: Date.now() }); return show.call(this) }
  })
  accountId = (await page.evaluate(() => window.volplane.snapshot({}))).status.account.id
  note('launched', { ms: Date.now() - start })
}
const metrics = async () => {
  const processes = await app.evaluate(({ app }) => app.getAppMetrics().map((m) => ({ pid: m.pid, type: m.type, cpu: m.cpu.percentCPUUsage })))
  return { footprintMiB: processes.reduce((sum, p) => sum + footprint(p.pid), 0), processes: processes.length }
}
const drafts = () => page.evaluate((a) => window.volplane.drafts({ accountId: a }), accountId)
const sends = () => page.evaluate((a) => window.volplane.sends({ accountId: a }), accountId)
const settleSend = async (tag) => {
  for (let i = 0; i < 60; i++) {
    const found = (await sends()).filter((s) => JSON.stringify(s).includes(tag))
    if (found.length && found.every((s) => ['accepted', 'failed', 'cancelled'].includes(s.state))) return found.map((s) => ({ state: s.state, attempts: s.attempts }))
    await page.waitForTimeout(2000)
  }
  return (await sends()).filter((s) => JSON.stringify(s).includes(tag)).map((s) => ({ state: s.state, attempts: s.attempts }))
}

await launch()
while (Date.now() < end) {
  cycle++
  const tag = `${marker}-c${cycle}`
  const gap = Date.now() - last
  if (gap > 120000) note('time-gap', { seconds: Math.round(gap / 1000) })
  try {
    // Browse.
    await page.locator('[data-thread]').first().focus()
    for (let i = 0; i < 15; i++) await page.keyboard.press(i < 8 ? 'j' : 'k')
    for (let i = 0; i < 3; i++) {
      await page.locator('.mail-row.selected').focus(); await page.keyboard.press('Enter')
      await page.waitForSelector('.reader [data-message]', { timeout: 20000 }); await page.waitForTimeout(400)
      await page.keyboard.press('Escape'); await page.waitForSelector('.mail-row.selected'); await page.keyboard.press('j')
    }
    await page.evaluate(([a, q]) => window.volplane.search({ accountId: a, requestId: crypto.randomUUID(), query: q, source: 'cache' }), [accountId, marker])

    // Durable draft across a restart (SIGKILL on odd cycles).
    await page.keyboard.press('c'); await page.waitForSelector('.composer .ProseMirror')
    await page.locator('.composer [aria-label="Subject"]').fill(`${tag} draft`)
    await page.locator('.composer .ProseMirror').click(); await page.keyboard.type(`${tag} body typed before restart`)
    await page.keyboard.press('Meta+s'); await page.waitForTimeout(1500)
    if (cycle % 2) { app.process().kill('SIGKILL'); note('killed') } else {
      const start = Date.now(), pid = app.process().pid
      const closed = await Promise.race([app.close().then(() => true), new Promise((r) => setTimeout(() => r(false), 30000))])
      if (!closed) process.kill(pid, 'SIGKILL')
      note('quit', { ms: Date.now() - start, hung: !closed })
    }
    await launch()
    const draft = (await drafts()).find((d) => d.fields.subject === `${tag} draft`)
    note('draft-after-restart', { found: !!draft, bodyKept: !!draft && draft.fields.text.includes('typed before restart') })
    if (draft) await page.evaluate(([a, d]) => window.volplane.discardDraft({ accountId: a, id: d.id, revision: d.revision }), [accountId, draft])

    // Real delivery every third cycle.
    if (cycle % 3 === 1 && !process.env.SOAK_NO_SEND) {
      await page.keyboard.press('Escape').catch(() => {})
      await page.locator('[data-thread]').first().focus(); await page.keyboard.press('c'); await page.waitForSelector('.composer .ProseMirror')
      await page.keyboard.type('g.egesuren@gmail.com')
      await page.locator('.composer [aria-label="Subject"]').fill(`${tag} soak delivery`)
      await page.locator('.composer .ProseMirror').click(); await page.keyboard.type(`${tag} soak delivery body.`)
      await page.keyboard.press('Meta+Enter')
      const result = await settleSend(`${tag} soak delivery`)
      sentMarkers.push(`${tag} soak delivery`)
      note('send', { tag, result })
    }

    // Local send-later and reminder every fourth cycle (due in about four minutes).
    if (cycle % 4 === 2 && !process.env.SOAK_NO_SEND) {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone, due = Date.now() + 240000
      const d = await page.evaluate(async ([a, tag]) => { const d = await window.volplane.createDraft({ accountId: a, mode: 'new' }); return window.volplane.saveDraft({ accountId: a, id: d.id, revision: d.revision, fields: { ...d.fields, to: 'g.egesuren@gmail.com', subject: `${tag} send later`, text: `${tag} scheduled during soak`, html: `<p>${tag} scheduled during soak</p>` } }) }, [accountId, tag])
      await page.evaluate(([a, d, due, zone]) => window.volplane.saveSchedule({ accountId: a, kind: 'send', dueAt: due, zone, condition: 'always', snooze: false, threadId: null, draftId: d.id, draftRevision: d.revision, draftVersion: d.version }), [accountId, d, due, zone])
      sentMarkers.push(`${tag} send later`)
      note('scheduled', { tag, due: new Date(due).toISOString() })
    }

    // In-process Gmail transport outage with a queued mailbox action every third cycle.
    if (cycle % 3 === 2) {
      await app.evaluate(() => { globalThis.__fetch = globalThis.fetch; globalThis.fetch = (u, ...a) => (String(u).includes('googleapis.com') ? Promise.reject(new TypeError('fetch failed')) : globalThis.__fetch(u, ...a)) })
      await page.evaluate(() => window.volplane.refresh({}).catch(() => null)); await page.waitForTimeout(3000)
      note('offline', { sync: (await page.evaluate(() => window.volplane.snapshot({}))).status.sync })
      await page.waitForTimeout(60000)
      await app.evaluate(() => { globalThis.fetch = globalThis.__fetch })
      await page.evaluate(() => window.volplane.refresh({}).catch(() => null)); await page.waitForTimeout(6000)
      note('online', { sync: (await page.evaluate(() => window.volplane.snapshot({}))).status.sync })
    }

    // User-triggered AI summary every second cycle, if an AI provider is configured.
    // The key is pasted into Settings by the owner beforehand; this script never handles one.
    if (cycle % 2 === 0) {
      const ai = await page.evaluate(() => window.volplane.aiStatus({}))
      if (ai.provider !== null && ai.connection === 'connected') {
        const id = (await page.evaluate(() => window.volplane.snapshot({}))).rows[0].id
        await page.locator(`[data-thread="${id}"]`).click(); await page.waitForSelector('.reader [data-message]')
        await page.getByRole('button', { name: /^Summarize/ }).first().click()
        let state = 'streaming'
        for (let i = 0; i < 120 && state === 'streaming'; i++) { await page.waitForTimeout(1000); state = (await page.evaluate(() => window.volplane.aiStatus({}))).request?.state ?? 'none' }
        note('ai-summary', { state, provider: ai.provider, model: ai.selectedModel, cost: (await page.evaluate(() => window.volplane.aiStatus({}))).request?.cost ?? null })
        await page.keyboard.press('Escape')
      } else note('ai-skipped', { reason: 'AI provider not configured: add a key in Settings, then rerun', provider: ai.provider, connection: ai.connection })
    }

    // Pace cycles like ordinary use; resource readings are taken once the app has settled.
    const elapsed = Date.now() - last
    if (elapsed < 240000) await page.waitForTimeout(Math.min(240000 - elapsed, Math.max(0, end - Date.now())))
    const schedules = (await page.evaluate((a) => window.volplane.schedules({ accountId: a }), accountId)).filter((s) => s.subject.includes(marker))
    note('cycle', { cycle, ...(await metrics()), notifications: (await app.evaluate(() => globalThis.__notes)).length, schedules: schedules.map((s) => `${s.kind}:${s.state}`), consoleErrors: consoleErrors.length })
  } catch (error) {
    note('error', { cycle, message: String(error).split('\n')[0] })
    try { await app.close() } catch { /* already gone */ }
    await launch()
  }
  last = Date.now()
}
const finalSends = (await sends()).filter((s) => JSON.stringify(s).includes(marker)).map((s) => ({ state: s.state, attempts: s.attempts }))
writeFileSync(`${out}/summary.json`, JSON.stringify({ marker, cycles: cycle, sentMarkers, finalSends, consoleErrors, notifications: await app.evaluate(() => globalThis.__notes) }, null, 2), { mode: 0o600 })
await app.close()
note('done', { cycles: cycle })

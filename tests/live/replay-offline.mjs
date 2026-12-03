// Live Step 15 replay: offline reading/search/draft and a confirmed queued action replayed on reconnect (F016);
// reminder return (F032), local send-later delivery and quit-overdue explicit resume (F033), send outcomes (F036).
// Offline is the main-process transport pointed at a dead proxy (no OS network change). Sends only to the
// owned counterpart. Real System Sleep stays in sleep-timers-check.mjs (owner present).
// node tests/live/replay-offline.mjs <private-evidence-dir> <marker>
// Needs the inbound thread "<marker> attachment" in the inbox.
import { _electron as electron } from '@playwright/test'
import { writeFileSync } from 'node:fs'
const [out, marker] = process.argv.slice(2)
const counterpart = 'g.egesuren@gmail.com'
const results = []
const record = (feature, check, ok, detail = {}) => {
  results.push({ feature, check, ok, ...detail })
  console.log(ok ? 'PASS' : 'FAIL', feature, check, JSON.stringify(detail).slice(0, 200))
}
const offlineEnv = { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '' }
let app, page, accountId
const launch = async (offline) => {
  app = await electron.launch({ executablePath: 'release/mac-arm64/Volplane.app/Contents/MacOS/Volplane', args: [], env: { ...process.env, ...(offline ? offlineEnv : {}) } })
  page = await app.firstWindow()
  await page.waitForSelector('[data-thread]')
  accountId = (await page.evaluate(() => window.volplane.snapshot({}))).status.account.id
}
const status = async () => (await page.evaluate(() => window.volplane.snapshot({}))).status
const idle = async () => { for (let i = 0; i < 60 && ['syncing', 'loading'].includes((await status()).sync); i++) await page.waitForTimeout(500) }
const call = (method, input) => page.evaluate(([m, i]) => window.volplane[m](i), [method, input])
const labelsOf = async (id) => [...new Set((await call('refreshThread', { accountId, id })).messages.flatMap((m) => m.labels))]
const operations = () => call('operations', { accountId })
const started = Date.now()

try {
  // F016 offline: honest status, cached reading and search, durable local draft, confirmed queued action.
  await launch(true)
  for (let i = 0; i < 40 && (await status()).sync !== 'offline'; i++) await page.waitForTimeout(500)
  record('F016', 'app reports offline without fake data', (await status()).sync === 'offline', { sync: (await status()).sync })
  const thread = (await page.evaluate(async (m) => (await window.volplane.snapshot({})).rows.find((r) => r.subject.includes(`${m} attachment`))?.id, marker))
  const cached = await call('search', { accountId, requestId: crypto.randomUUID(), query: marker, source: 'cache' })
  record('F016', 'downloaded search works offline', cached.rows.length >= 1, { rows: cached.rows.length })
  await page.locator(`[data-thread="${thread}"]`).click(); await page.waitForSelector('.reader [data-message]'); await page.waitForTimeout(800)
  record('F016', 'cached conversation opens offline', (await page.locator('.reader').innerText()).includes(marker))
  await page.keyboard.press('s'); await page.waitForTimeout(1500)
  await page.screenshot({ path: `${out}/o1-offline-not-applied.png` })
  const apply = page.locator('.toast').getByRole('button', { name: 'Apply' })
  if (await apply.count()) { await apply.click(); await page.waitForTimeout(1000) }
  const queued = (await operations()).find((o) => o.createdAt >= started && !o.undoOf)
  record('F016', 'keyboard action offline is queued for reconnect', queued?.state === 'queued' && queued.replayOnReconnect === true, { action: queued?.action, state: queued?.state })
  await page.screenshot({ path: `${out}/o2-offline-queued.png` })
  await page.keyboard.press('Escape'); await page.waitForSelector('[data-thread]')
  await page.keyboard.press('c'); await page.waitForSelector('.composer .ProseMirror')
  await page.locator('.composer [aria-label="Subject"]').fill(`${marker} offline draft`)
  await page.locator('.composer .ProseMirror').click(); await page.keyboard.type('Written offline — çğıöşü.')
  await page.keyboard.press('Meta+s'); await page.waitForTimeout(1200)
  await page.screenshot({ path: `${out}/o3-offline-draft.png` })
  await app.close()

  // Reconnect: the queued action replays once, the offline draft is intact.
  await launch(false); await idle()
  let op
  for (let i = 0; i < 40; i++) { op = (await operations()).find((o) => o.id === queued?.id); if (op && !['queued', 'submitting'].includes(op.state)) break; await page.waitForTimeout(1000) }
  const starred = (await labelsOf(thread)).includes('STARRED')
  record('F016', 'queued action replays on reconnect and Gmail reflects it', ['confirmed', 'reconciled'].includes(op?.state) && starred === (queued?.action === 'star'), { state: op?.state, starred })
  const draft = (await call('drafts', { accountId })).find((d) => d.fields.subject === `${marker} offline draft`)
  record('F016', 'offline draft survives restart with Unicode intact', !!draft && draft.fields.text.includes('çğıöşü'))
  if (draft) await call('discardDraft', { accountId, id: draft.id, revision: draft.revision })
  if (op && ['confirmed', 'reconciled'].includes(op.state)) await call('undoAction', { accountId, id: op.id }).catch(() => null)
  await page.waitForTimeout(3000)

  // F032 reminder returns once; F033 send-later delivers while the app runs.
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const due = Date.now() + 45000
  const makeDraft = async (subject) => {
    const d = await call('createDraft', { accountId, mode: 'new' })
    const saved = await call('saveDraft', { accountId, id: d.id, revision: d.revision, fields: { ...d.fields, to: counterpart, subject, text: `${subject} body.`, html: `<p>${subject} body.</p>` } })
    // createDraft claims this window's composer; no composer is mounted for an IPC-made draft.
    await call('releaseComposer', { accountId, id: d.id })
    return saved
  }
  const later = await makeDraft(`${marker} send later`)
  const send = await call('saveSchedule', { accountId, kind: 'send', dueAt: due, zone, condition: 'always', snooze: false, threadId: null, draftId: later.id, draftRevision: later.revision, draftVersion: later.version })
  const reminder = await call('saveSchedule', { accountId, kind: 'reminder', dueAt: due, zone, condition: 'always', snooze: true, threadId: thread, draftId: null, draftRevision: null, draftVersion: null })
  await idle()
  const hidden = !(await page.evaluate(async (t) => (await window.volplane.snapshot({})).rows.some((r) => r.id === t), thread))
  record('F032', 'snoozed conversation leaves the inbox view until due', hidden)
  await page.keyboard.press('Meta+k'); await page.waitForSelector('[cmdk-input]'); await page.keyboard.type('Scheduled'); await page.keyboard.press('Enter'); await page.waitForTimeout(1000)
  await page.screenshot({ path: `${out}/o4-scheduled.png` }); await page.keyboard.press('Escape')
  const mine = async (ids) => (await call('schedules', { accountId })).filter((s) => ids.includes(s.id))
  let states = []
  for (let i = 0; i < 120; i++) { states = await mine([send.id, reminder.id]); if (states.every((s) => ['returned', 'sent', 'failed', 'cancelled'].includes(s.state))) break; await page.waitForTimeout(1000) }
  const byId = Object.fromEntries(states.map((s) => [s.id, s]))
  record('F032', 'reminder returns at its deadline', byId[reminder.id]?.state === 'returned', { state: byId[reminder.id]?.state })
  record('F032', 'returned conversation is back in the inbox', await page.evaluate(async (t) => (await window.volplane.snapshot({})).rows.some((r) => r.id === t), thread))
  record('F033', 'send-later delivers while the app runs', byId[send.id]?.state === 'sent', { state: byId[send.id]?.state, lateMs: byId[send.id]?.handoffAt ? byId[send.id].handoffAt - due : null })

  // F033 overdue: quit before the deadline, relaunch after it, nothing sends until explicit resume.
  const overdueDraft = await makeDraft(`${marker} overdue`)
  const overdueDue = Date.now() + 15000
  const overdue = await call('saveSchedule', { accountId, kind: 'send', dueAt: overdueDue, zone, condition: 'always', snooze: false, threadId: null, draftId: overdueDraft.id, draftRevision: overdueDraft.revision, draftVersion: overdueDraft.version })
  await app.close()
  await new Promise((resolve) => setTimeout(resolve, overdueDue - Date.now() + 10000))
  await launch(false); await idle(); await page.waitForTimeout(3000)
  let [missed] = await mine([overdue.id])
  record('F033', 'missed deadline becomes overdue, not sent', missed?.state === 'overdue', { state: missed?.state })
  await page.keyboard.press('Meta+k'); await page.waitForSelector('[cmdk-input]'); await page.keyboard.type('Scheduled'); await page.keyboard.press('Enter'); await page.waitForTimeout(1000)
  await page.screenshot({ path: `${out}/o5-overdue.png` }); await page.keyboard.press('Escape')
  if (missed?.state === 'overdue') await call('resumeSchedule', { accountId, id: missed.id, generation: missed.generation })
  for (let i = 0; i < 60; i++) { [missed] = await mine([overdue.id]); if (['sent', 'failed', 'cancelled'].includes(missed?.state)) break; await page.waitForTimeout(1000) }
  record('F033', 'explicit resume delivers the overdue message', missed?.state === 'sent', { state: missed?.state })

  // F036 every send from this run reached a final provider outcome exactly once.
  let sends = []
  for (let i = 0; i < 30; i++) { sends = (await call('sends', { accountId })).filter((s) => s.createdAt >= started); if (sends.every((s) => ['accepted', 'failed', 'cancelled'].includes(s.state))) break; await page.waitForTimeout(1000) }
  record('F036', 'each send accepted once, none uncertain or retried', sends.length === 2 && sends.every((s) => s.state === 'accepted' && s.attempts === 1), { sends: sends.map((s) => `${s.subject}:${s.state}:${s.attempts}`) })
} catch (error) {
  record('run', 'replay completed without an exception', false, { error: String(error).slice(0, 300) })
} finally {
  writeFileSync(`${out}/replay-offline.json`, JSON.stringify({ marker, at: new Date().toISOString(), results }, null, 2), { mode: 0o600 })
  await app?.close().catch(() => {})
}
console.log(`${results.filter((r) => r.ok).length}/${results.length} passed`)

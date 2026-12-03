// Live (owner present): reminder + send-later due during a real System Sleep; overdue then explicit resume.
// node tests/live/sleep-timers-check.mjs <private-evidence-dir> <marker> <reminder-thread-subject-marker>
import { _electron as electron } from '@playwright/test'
import { writeFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
const [out, marker, threadMarker] = process.argv.slice(2)
const log = (name, value) => writeFileSync(`${out}/${name}`, JSON.stringify(value, null, 2), { mode: 0o600 })
const say = (text) => console.log(new Date().toISOString(), text)
const app = await electron.launch({ executablePath: 'release/mac-arm64/Volplane.app/Contents/MacOS/Volplane', args: [] })
const page = await app.firstWindow()
await page.waitForSelector('[data-thread]')
const accountId = (await page.evaluate(() => window.volplane.snapshot({}))).status.account.id
const threadId = await page.evaluate(async (m) => (await window.volplane.snapshot({})).rows.find((r) => r.subject.includes(m))?.id, threadMarker)
if (!threadId) throw new Error('Reminder thread not cached')
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
const due = Date.now() + 150000
const draft = await page.evaluate(async ([accountId, marker]) => {
  const d = await window.volplane.createDraft({ accountId, mode: 'new' })
  return window.volplane.saveDraft({ accountId, id: d.id, revision: d.revision, fields: { ...d.fields, to: 'g.egesuren@gmail.com', subject: `${marker} scheduled across sleep`, text: `${marker} local send-later crossing a real System Sleep.`, html: `<p>${marker} local send-later crossing a real System Sleep.</p>` } })
}, [accountId, marker])
const send = await page.evaluate(([accountId, d, due, zone]) => window.volplane.saveSchedule({ accountId, kind: 'send', dueAt: due, zone, condition: 'always', snooze: false, threadId: null, draftId: d.id, draftRevision: d.revision, draftVersion: d.version }), [accountId, draft, due, zone])
const reminder = await page.evaluate(([accountId, threadId, due, zone]) => window.volplane.saveSchedule({ accountId, kind: 'reminder', dueAt: due, zone, condition: 'always', snooze: true, threadId, draftId: null, draftRevision: null, draftVersion: null }), [accountId, threadId, due, zone])
const mine = async () => (await page.evaluate((a) => window.volplane.schedules({ accountId: a }), accountId)).filter((s) => [send.id, reminder.id].includes(s.id)).map((s) => ({ id: s.id, kind: s.kind, state: s.state, dueAt: new Date(s.dueAt).toISOString(), error: s.error, sendId: s.sendId, returnedAt: s.returnedAt }))
log('20-before-sleep.json', { due: new Date(due).toISOString(), zone, schedules: await mine(), draftId: draft.id })
await page.screenshot({ path: `${out}/20-before-sleep.png` })
say(`deadline ${new Date(due).toISOString()} — sleeping now`)
const sleptAt = Date.now()
execFileSync('pmset', ['sleepnow'])
let last = Date.now()
while (true) { await new Promise((r) => setTimeout(r, 2000)); const now = Date.now(); if (now - last > 20000) { say(`woke; gap ${Math.round((now - last) / 1000)}s`); break } last = now; if (now - sleptAt > 1800000) break }
const wokeAt = Date.now()
await page.waitForTimeout(8000)
log('21-after-wake.json', { sleptAt: new Date(sleptAt).toISOString(), wokeAt: new Date(wokeAt).toISOString(), deadlineCrossedDuringSleep: sleptAt < due && wokeAt > due, schedules: await mine(), sends: (await page.evaluate((a) => window.volplane.sends({ accountId: a }), accountId)).filter((s) => JSON.stringify(s).includes(marker)).length })
await page.keyboard.press('Meta+k'); await page.keyboard.type('Scheduled'); await page.keyboard.press('Enter'); await page.waitForTimeout(1200)
await page.screenshot({ path: `${out}/21-overdue-view.png` })
await page.keyboard.press('Escape')
// Explicit resumption after fresh mailbox context.
await page.evaluate(() => window.volplane.refresh({}).catch(() => null)); await page.waitForTimeout(4000)
for (const s of await page.evaluate((a) => window.volplane.schedules({ accountId: a }), accountId))
  if ([send.id, reminder.id].includes(s.id) && s.state === 'overdue') await page.evaluate(([a, s]) => window.volplane.resumeSchedule({ accountId: a, id: s.id, generation: s.generation }), [accountId, s])
let final = []
for (let i = 0; i < 40; i++) { await page.waitForTimeout(2000); final = await mine(); const sends = (await page.evaluate((a) => window.volplane.sends({ accountId: a }), accountId)).filter((s) => JSON.stringify(s).includes(marker)); if (final.every((s) => !['pending', 'checking', 'queued', 'overdue'].includes(s.state)) && sends.every((s) => ['accepted', 'failed', 'cancelled'].includes(s.state))) { log('23-sends.json', sends.map((s) => ({ state: s.state, attempts: s.attempts, confirmation: s.confirmation, messageId: s.messageId }))); break } }
log('22-after-resume.json', { schedules: final })
await page.screenshot({ path: `${out}/22-after-resume.png` })
await app.close()
say('done')

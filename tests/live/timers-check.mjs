// Live Step 09 timers on the packaged build (no System Sleep; see sleep-timers-check.mjs).
// node tests/live/timers-check.mjs <private-evidence-dir> <marker> arm|check|offline
// Needs inbound threads "<marker> timers" and "<marker> once" from the owned counterpart.
// arm: no-reply reminder (native picker) + no-reply scheduled reply on "timers"; unconditional reminder on
//   "once"; a send-later that is edited (-> changed) then cancelled; a send-later delivered for header
//   correlation. Then send a real reply into "timers" from the counterpart before running check.
// check: reply cancels both conditional timers; "once" returned exactly once across a restart, then
//   moved to Someday and removed; delivered send journal recorded; Scheduled tabs captured.
// offline: a deadline passing while Volplane runs offline becomes Overdue; online resume returns it.
import { _electron as electron } from '@playwright/test'
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
const [out, marker, phase] = process.argv.slice(2)
const counterpart = 'g.egesuren@gmail.com'
const stateFile = `${out}/timers-state.json`
const results = []
const record = (criterion, check, ok, detail = {}) => {
  results.push({ criterion, check, ok, ...detail })
  console.log(ok ? 'PASS' : 'FAIL', criterion, check, JSON.stringify(detail).slice(0, 200))
}
const offlineEnv = { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '' }
let app, page, accountId
const launch = async (offline = false) => {
  app = await electron.launch({ executablePath: 'release/mac-arm64/Volplane.app/Contents/MacOS/Volplane', args: [], env: { ...process.env, ...(offline ? offlineEnv : {}) } })
  page = await app.firstWindow()
  await page.waitForSelector('[data-thread]')
  accountId = (await page.evaluate(() => window.volplane.snapshot({}))).status.account.id
}
const call = (method, input) => page.evaluate(([m, i]) => window.volplane[m](i), [method, input])
const status = async () => (await call('snapshot', {})).status
const idle = async () => { for (let i = 0; i < 60 && (await status()).sync === 'syncing'; i++) await page.waitForTimeout(500) }
const refresh = async () => { await call('refresh', {}).catch(() => null); await page.waitForTimeout(500); await idle() }
const schedules = () => call('schedules', { accountId })
const one = async (id) => (await schedules()).find((s) => s.id === id)
const rowFor = async (text) => (await call('snapshot', {})).rows.find((r) => r.subject === text)?.id
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
const palette = async (label) => { await page.keyboard.press('Meta+k'); await page.waitForSelector('[cmdk-input]'); await page.keyboard.type(label); await page.waitForTimeout(300); await page.keyboard.press('Enter'); await page.waitForTimeout(900) }
const tab = async (name, shot) => { await page.locator('.schedule-tabs').getByRole('button', { name: new RegExp(name, 'i') }).click(); await page.waitForTimeout(400); await page.screenshot({ path: `${out}/${shot}` }) }
const draftFor = async (mode, threadId, subject, body) => {
  const d = await call('createDraft', { accountId, mode, ...(threadId ? { threadId } : {}) })
  const saved = await call('saveDraft', { accountId, id: d.id, revision: d.revision, fields: { ...d.fields, ...(mode === 'new' ? { to: counterpart, subject } : {}), text: `${body}\n${d.fields.text}`, html: `<p>${body}</p>${d.fields.html}` } })
  await call('releaseComposer', { accountId, id: d.id })
  return saved
}
const save = (name, value) => writeFileSync(`${out}/${name}`, JSON.stringify(value, null, 2), { mode: 0o600 })

try {
  if (phase === 'arm') {
    await launch(); await refresh()
    const timers = await rowFor(`${marker} timers`), once = await rowFor(`${marker} once`)
    record('setup', 'owned inbound threads cached', !!timers && !!once, { timers, once })
    // Native picker: H on the open conversation, typed time, If no reply, Enter.
    await page.locator(`[data-thread="${timers}"]`).click(); await page.waitForSelector('.reader [data-message]')
    await page.keyboard.press('h'); await page.waitForSelector('input[aria-label="When"]')
    await page.keyboard.type('in 20 minutes')
    await page.getByRole('button', { name: 'If no reply' }).click()
    await page.screenshot({ path: `${out}/t1-picker-no-reply.png` })
    await page.locator('input[aria-label="When"]').press('Enter'); await page.waitForTimeout(1200)
    const conditional = (await schedules()).find((s) => s.threadId === timers && s.kind === 'reminder' && s.state === 'pending')
    record('S09-C01', 'no-reply reminder created from the native picker', conditional?.condition === 'no-reply' && !!conditional.baseline, { zone: conditional?.zone, dueAt: conditional?.dueAt })
    await page.keyboard.press('Escape').catch(() => {})
    const reply = await draftFor('reply', timers, null, `${marker} scheduled reply that a counterpart reply must cancel.`)
    const conditionalSend = await call('saveSchedule', { accountId, kind: 'send', dueAt: Date.now() + 20 * 60000, zone, condition: 'no-reply', snooze: false, threadId: timers, draftId: reply.id, draftRevision: reply.revision, draftVersion: reply.version })
    record('S09-C02', 'no-reply scheduled reply armed with a thread baseline', conditionalSend.state === 'pending' && !!conditionalSend.baseline)
    const returning = await call('saveSchedule', { accountId, kind: 'reminder', dueAt: Date.now() + 70000, zone, condition: 'always', snooze: true, threadId: once, draftId: null, draftRevision: null, draftVersion: null })
    // Edit after scheduling pauses the timer; cancelling it means nothing is ever submitted.
    const edited = await draftFor('new', null, `${marker} edited`, `${marker} edited before its deadline; must never arrive.`)
    const editedTimer = await call('saveSchedule', { accountId, kind: 'send', dueAt: Date.now() + 90000, zone, condition: 'always', snooze: false, threadId: null, draftId: edited.id, draftRevision: edited.revision, draftVersion: edited.version })
    await call('saveDraft', { accountId, id: edited.id, revision: edited.revision, fields: { ...edited.fields, text: `${edited.fields.text} Changed.` } })
    await call('releaseComposer', { accountId, id: edited.id })
    const changed = await one(editedTimer.id)
    record('S09-C02', 'editing the draft pauses its send timer', changed?.state === 'changed', { state: changed?.state })
    const cancelled = await call('cancelSchedule', { accountId, id: changed.id, generation: changed.generation })
    record('S09-C02', 'cancel prevents submission', cancelled.state === 'cancelled' && !cancelled.sendId)
    const delivered = await draftFor('new', null, `${marker} delivered`, `${marker} scheduled delivery for header correlation.`)
    const deliveredTimer = await call('saveSchedule', { accountId, kind: 'send', dueAt: Date.now() + 45000, zone, condition: 'always', snooze: false, threadId: null, draftId: delivered.id, draftRevision: delivered.revision, draftVersion: delivered.version })
    await palette('Scheduled'); await tab('pending', 't2-pending.png'); await page.keyboard.press('Escape')
    let sent
    for (let i = 0; i < 120; i++) { sent = await one(deliveredTimer.id); if (['sent', 'failed', 'cancelled'].includes(sent?.state)) break; await page.waitForTimeout(1000) }
    const journal = (await call('sends', { accountId })).find((s) => s.id === sent?.sendId)
    record('S09-C02', 'due scheduled draft delivered once while running', sent?.state === 'sent' && journal?.state === 'accepted' && journal.attempts === 1, { state: sent?.state, handoffLateMs: sent?.handoffAt - sent?.dueAt })
    let returned
    for (let i = 0; i < 60; i++) { returned = await one(returning.id); if (returned?.state === 'returned') break; await page.waitForTimeout(1000) }
    record('S09-C01', 'unconditional reminder returns at its deadline', returned?.state === 'returned', { returnedAt: returned?.returnedAt })
    save('timers-state.json', { timers, once, conditional: conditional?.id, conditionalSend: conditionalSend.id, returning: returning.id, returnedAt: returned?.returnedAt, delivered: { schedule: deliveredTimer.id, messageId: journal?.messageId, providerMessageId: journal?.providerMessageId, rfc: journal?.providerRfcMessageId, sendId: journal?.id } })
    console.log('Now reply from the counterpart into', `${marker} timers`, 'then run the check phase.')
  }
  if (phase === 'check') {
    const state = JSON.parse(readFileSync(stateFile, 'utf8'))
    await launch(); await refresh()
    let reminder, send
    for (let i = 0; i < 30; i++) { reminder = await one(state.conditional); send = await one(state.conditionalSend); if (reminder?.state === 'cancelled' && send?.state === 'cancelled') break; await refresh(); await page.waitForTimeout(2000) }
    record('S09-C01', 'real reply cancels the no-reply reminder', reminder?.state === 'cancelled', { state: reminder?.state, error: reminder?.error })
    record('S09-C02', 'real reply cancels the no-reply scheduled send before handoff', send?.state === 'cancelled' && !send.handoffAt && !send.sendId, { state: send?.state, error: send?.error })
    // Returned once: a restart neither re-returns nor duplicates it.
    const before = await one(state.returning)
    await app.close(); await launch(); await page.waitForTimeout(3000)
    const after = await one(state.returning)
    record('S09-C01', 'returned reminder stays returned exactly once across restart', before?.state === 'returned' && after?.state === 'returned' && after.returnedAt === state.returnedAt, { returnedAt: after?.returnedAt })
    await palette('Scheduled'); await tab('returned', 't3-returned.png'); await tab('completed', 't4-completed.png'); await page.keyboard.press('Escape')
    const someday = await call('saveSchedule', { accountId, id: after.id, generation: after.generation, kind: 'reminder', dueAt: null, zone, condition: 'always', snooze: true, threadId: state.once, draftId: null, draftRevision: null, draftVersion: null })
    record('S09-C01', 'returned reminder can be edited to Someday', someday.state === 'someday')
    const removed = await call('cancelSchedule', { accountId, id: someday.id, generation: someday.generation })
    record('S09-C01', 'and removed', removed.state === 'cancelled')
    save('timers-delivered.json', state.delivered)
    // Clean up the cancelled reply draft so it is not sent by accident later.
    const leftover = (await call('drafts', { accountId })).filter((d) => d.fields.text.includes(marker))
    for (const d of leftover) await call('discardDraft', { accountId, id: d.id, revision: d.revision }).catch(() => null)
  }
  if (phase === 'offline') {
    await launch(); await refresh()
    const once = await rowFor(`${marker} once`) ?? JSON.parse(readFileSync(stateFile, 'utf8')).once
    // Arming takes a fresh Gmail baseline, so it happens online; the deadline then passes offline.
    const timer = await call('saveSchedule', { accountId, kind: 'reminder', dueAt: Date.now() + 45000, zone, condition: 'always', snooze: false, threadId: once, draftId: null, draftRevision: null, draftVersion: null })
    await app.close()
    await launch(true)
    for (let i = 0; i < 40 && (await status()).sync !== 'offline'; i++) await page.waitForTimeout(500)
    let value
    for (let i = 0; i < 80; i++) { value = await one(timer.id); if (value?.state !== 'pending' && value?.state !== 'checking') break; await page.waitForTimeout(1000) }
    record('S09-C03', 'deadline passing offline becomes Overdue, not returned', value?.state === 'overdue', { state: value?.state, error: value?.error })
    await palette('Scheduled'); await tab('overdue', 't5-offline-overdue.png'); await page.keyboard.press('Escape')
    await app.close(); await launch(); await refresh()
    value = await one(timer.id)
    if (value?.state === 'overdue') await call('resumeSchedule', { accountId, id: value.id, generation: value.generation })
    for (let i = 0; i < 30; i++) { value = await one(timer.id); if (value?.state === 'returned') break; await page.waitForTimeout(1000) }
    record('S09-C03', 'resume after reconnect returns it with fresh mailbox context', value?.state === 'returned' && !!value.finalCheck, { state: value?.state })
  }
} catch (error) {
  record('run', 'completed without an exception', false, { error: String(error).slice(0, 300) })
} finally {
  save(`timers-${phase}.json`, { marker, at: new Date().toISOString(), zone, results })
  await app?.close().catch(() => {})
}
console.log(`${results.filter((r) => r.ok).length}/${results.length} passed`)

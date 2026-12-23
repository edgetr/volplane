// Live Step 15 replay: reply, reply all, forward with original attachments, rich text, local attachment,
// undo send, pop-out and durable draft (F019-F023, F031). Sends only to the owned counterpart mailbox.
// node tests/live/replay-compose.mjs <private-evidence-dir> <marker> <attachment-file>
// The marker must name an inbound thread "<marker> attachment" from the counterpart (with attachments).
import { _electron as electron } from '@playwright/test'
import { writeFileSync } from 'node:fs'
const [out, marker, file] = process.argv.slice(2)
const counterpart = 'g.egesuren@gmail.com'
const results = []
const record = (feature, check, ok, detail = {}) => {
  results.push({ feature, check, ok, ...detail })
  console.log(ok ? 'PASS' : 'FAIL', feature, check, JSON.stringify(detail).slice(0, 200))
}
const launch = () => electron.launch({ executablePath: 'release/mac-arm64/Volplane.app/Contents/MacOS/Volplane', args: [] })
let app = await launch(), page = await app.firstWindow()
await page.waitForSelector('[data-thread]')
const accountId = (await page.evaluate(() => window.volplane.snapshot({}))).status.account.id
const sends = () => page.evaluate((a) => window.volplane.sends({ accountId: a }), accountId)
const started = Date.now()
const seen = new Set()
// The newest send created during this run whose subject matches, not yet attributed to a check.
const sendFor = async (subject, final = ['accepted', 'failed', 'cancelled']) => {
  const pick = async () => (await sends()).find((s) => s.createdAt >= started && !seen.has(s.id) && s.subject.includes(subject))
  for (let i = 0; i < 90; i++) {
    const found = await pick()
    if (found && final.includes(found.state)) { seen.add(found.id); return found }
    await page.waitForTimeout(1000)
  }
  return (await pick()) ?? null
}
const toList = async () => { for (let i = 0; i < 4 && !(await page.locator('[data-thread]').count()); i++) { await page.keyboard.press('Escape'); await page.waitForTimeout(400) } }
const body = async (text) => { await page.locator('.composer .ProseMirror').click(); await page.keyboard.press('End'); await page.keyboard.type(text) }
const thread = await page.evaluate(async (m) => (await window.volplane.snapshot({})).rows.find((r) => r.subject.includes(`${m} attachment`))?.id, marker)
record('setup', 'inbound attachment thread cached', !!thread, { thread })
const openThread = async () => { await page.locator(`[data-thread="${thread}"]`).click(); await page.waitForSelector('.reader [data-message]'); await page.waitForTimeout(600) }

// F019 reply and reply all.
for (const [key, tag] of [['r', `${marker} reply`], ['Shift+R', `${marker} reply-all`]]) {
  await openThread()
  await page.keyboard.press(key); await page.waitForSelector('.composer .ProseMirror')
  await body(`${tag} body.`)
  await page.screenshot({ path: `${out}/c-${tag.split(' ')[1]}.png` })
  await page.keyboard.press('Meta+Enter')
  const sent = await sendFor(`Re: ${marker} attachment`)
  record('F019', `${key === 'r' ? 'reply' : 'reply all'} sent once`, sent?.state === 'accepted' && sent.attempts === 1, { state: sent?.state, attempts: sent?.attempts })
  await toList()
}

// F019/F023 forward including the original attachments.
await openThread()
// Forward the original inbound message (first in the thread), which carries the attachments.
for (let i = 0; i < 12; i++) await page.keyboard.press('p')
await page.keyboard.press('f'); await page.waitForSelector('.composer .ProseMirror')
await page.locator('.composer [aria-label="To"]').fill(counterpart)
await page.keyboard.press('Meta+k'); await page.waitForSelector('[cmdk-input]'); await page.keyboard.type('Include original attachments'); await page.keyboard.press('Enter'); await page.waitForTimeout(1500)
record('F023', 'forward carries the original attachments', (await page.locator('.composer').innerText()).includes('glide-replay.txt'))
await body(`${marker} forward body.`)
await page.screenshot({ path: `${out}/c-forward.png` })
await page.keyboard.press('Meta+Enter')
const forward = await sendFor('Fwd:')
record('F019', 'forward sent once', forward?.state === 'accepted' && forward.attempts === 1, { state: forward?.state })
await toList()

// F022 rich text and F023 local attachment in a new message.
await page.locator('[data-thread]').first().focus()
await page.keyboard.press('c'); await page.waitForSelector('.composer .ProseMirror')
await page.keyboard.type(counterpart)
await page.locator('.composer [aria-label="Subject"]').fill(`${marker} rich`)
await page.locator('.composer .ProseMirror').click()
await page.keyboard.type('Plain then ')
await page.keyboard.press('Meta+b'); await page.keyboard.type('bold words'); await page.keyboard.press('Meta+b')
await page.keyboard.type(' and ')
await page.keyboard.press('Meta+i'); await page.keyboard.type('italic'); await page.keyboard.press('Meta+i')
await page.keyboard.type(` ${marker} rich body.`)
await app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, file)
await page.locator('.composer').getByRole('button', { name: 'Attach' }).click(); await page.waitForTimeout(1500)
const chips = await page.locator('.composer').innerText()
record('F023', 'local file attached in composer', chips.includes(file.split('/').pop()))
await page.screenshot({ path: `${out}/c-rich-attach.png` })
await page.keyboard.press('Meta+Enter')
const rich = await sendFor(`${marker} rich`)
record('F022', 'rich message sent once', rich?.state === 'accepted' && rich.attempts === 1, { state: rich?.state })
await page.keyboard.press('Escape').catch(() => {})

// F031 undo send: submitted to the 10 s delay, then undone; must never reach Gmail.
await page.locator('[data-thread]').first().focus()
await page.keyboard.press('c'); await page.waitForSelector('.composer .ProseMirror')
await page.keyboard.type(counterpart)
await page.locator('.composer [aria-label="Subject"]').fill(`${marker} undo`)
await page.locator('.composer .ProseMirror').click(); await page.keyboard.type(`${marker} undo body must never arrive.`)
await page.keyboard.press('Meta+Enter'); await page.waitForTimeout(1500)
await page.screenshot({ path: `${out}/c-undo-countdown.png` })
await page.locator('[aria-label="Send status"]').getByRole('button', { name: /Undo/ }).first().click()
const undone = await sendFor(`${marker} undo`, ['cancelled', 'accepted', 'failed'])
record('F031', 'undo within delay cancels before Gmail', undone?.state === 'cancelled' && undone.attempts === 0, { state: undone?.state, attempts: undone?.attempts })
const restored = (await page.evaluate((a) => window.volplane.drafts({ accountId: a }), accountId)).find((d) => d.fields.subject === `${marker} undo`)
record('F031', 'undone message returns as an editable draft', !!restored)
if (restored) await page.evaluate(([a, d]) => window.volplane.discardDraft({ accountId: a, id: d.id, revision: d.revision }), [accountId, restored])
await page.keyboard.press('Escape').catch(() => {})

// F020 durable draft across a hard kill; F021 pop-out keeps one draft.
await page.locator('[data-thread]').first().focus()
await page.keyboard.press('c'); await page.waitForSelector('.composer .ProseMirror')
await page.locator('.composer [aria-label="Subject"]').fill(`${marker} durable`)
await page.locator('.composer .ProseMirror').click(); await page.keyboard.type('Typed before a hard kill — çğıöşü.')
await page.keyboard.press('Meta+s'); await page.waitForTimeout(1200)
app.process().kill('SIGKILL')
app = await launch(); page = await app.firstWindow(); await page.waitForSelector('[data-thread]')
const durable = (await page.evaluate((a) => window.volplane.drafts({ accountId: a }), accountId)).find((d) => d.fields.subject === `${marker} durable`)
record('F020', 'acknowledged draft survives SIGKILL with Unicode intact', !!durable && durable.fields.text.includes('çğıöşü'))
if (durable) {
  await page.evaluate(([a, id]) => window.volplane.showDraft({ accountId: a, id }), [accountId, durable.id]).catch(() => null)
  await page.keyboard.press('Meta+k'); await page.waitForSelector('[cmdk-input]'); await page.keyboard.type('Drafts'); await page.keyboard.press('Enter'); await page.waitForTimeout(800)
  await page.getByText(`${marker} durable`).first().click(); await page.waitForSelector('.composer .ProseMirror')
  const windowsBefore = (await app.windows()).length
  await page.keyboard.press('Meta+k'); await page.waitForSelector('[cmdk-input]'); await page.keyboard.type('Open in new window'); await page.keyboard.press('Enter'); await page.waitForTimeout(2500)
  const windows = app.windows()
  record('F021', 'pop-out opens the same draft in its own window', windows.length === windowsBefore + 1)
  const popup = windows.find((w) => w !== page)
  if (popup) {
    await popup.waitForSelector('.ProseMirror'); await popup.locator('.ProseMirror').click(); await popup.keyboard.press('End'); await popup.keyboard.type(' Edited in pop-out.')
    await popup.keyboard.press('Meta+s'); await page.waitForTimeout(1000)
    await popup.screenshot({ path: `${out}/c-popout.png` })
  }
  const copies = (await page.evaluate((a) => window.volplane.drafts({ accountId: a }), accountId)).filter((d) => d.fields.subject === `${marker} durable`)
  record('F021', 'still exactly one draft with the pop-out edit', copies.length === 1 && copies[0].fields.text.includes('Edited in pop-out'), { copies: copies.length })
  for (const d of copies) await page.evaluate(([a, d]) => window.volplane.discardDraft({ accountId: a, id: d.id, revision: d.revision }), [accountId, d]).catch(() => null)
}

writeFileSync(`${out}/replay-compose.json`, JSON.stringify({ marker, at: new Date().toISOString(), results }, null, 2), { mode: 0o600 })
await app.close()
console.log(`${results.filter((r) => r.ok).length}/${results.length} passed`)

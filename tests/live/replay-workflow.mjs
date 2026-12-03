// Live Step 15 replay: splits and local corrections, snippets with variables, signatures, Quick Quote,
// attachment preview and download (F008-F010, F023-F026). Uses the owned inbound thread "<marker> attachment"
// and the "<marker> rich" message sent by replay-compose; creates and removes its own splits/content.
// node tests/live/replay-workflow.mjs <private-evidence-dir> <marker>
import { _electron as electron } from '@playwright/test'
import { writeFileSync, readFileSync, existsSync, unlinkSync } from 'node:fs'
const [out, marker] = process.argv.slice(2)
const results = []
const record = (feature, check, ok, detail = {}) => {
  results.push({ feature, check, ok, ...detail })
  console.log(ok ? 'PASS' : 'FAIL', feature, check, JSON.stringify(detail).slice(0, 200))
}
const app = await electron.launch({ executablePath: 'release/mac-arm64/Volplane.app/Contents/MacOS/Volplane', args: [] })
const page = await app.firstWindow()
await page.waitForSelector('[data-thread]')
const account = (await page.evaluate(() => window.volplane.snapshot({}))).status.account
const accountId = account.id
const workflow = () => page.evaluate((a) => window.volplane.workflow({ accountId: a }), accountId)
const thread = await page.evaluate(async (m) => (await window.volplane.snapshot({})).rows.find((r) => r.subject.includes(`${m} attachment`))?.id, marker)
record('setup', 'owned attachment thread cached', !!thread, { thread })
const drafts = () => page.evaluate((a) => window.volplane.drafts({ accountId: a }), accountId)
const discardNew = async (before) => { for (const d of (await drafts()).filter((d) => !before.has(d.id))) await page.evaluate(([a, d]) => window.volplane.discardDraft({ accountId: a, id: d.id, revision: d.revision }), [accountId, d]) }
const original = await workflow()

try {
  // F008 default splits partition the downloaded inbox.
  const classifications = original.state.splits.filter((split) => ['important', 'other', 'noise'].includes(split.kind))
  const total = classifications.reduce((sum, split) => sum + (original.splits.find((value) => value.id === split.id)?.count ?? 0), 0)
  record('F008', 'Important, Other and Noise cover the downloaded inbox', classifications.length === 3 && total === original.cachedInboxThreads, { classified: total, inbox: original.cachedInboxThreads })

  // F009 custom split by sender + subject.
  const custom = { id: 'replay_split', name: 'Replay', kind: 'custom', from: 'g.egesuren@gmail.com', subject: marker, labels: [], attachment: false, active: true, hidden: false }
  await page.evaluate(([a, r, s]) => window.volplane.saveSplits({ accountId: a, revision: r, splits: s }), [accountId, original.state.revision, [...original.state.splits, custom]])
  let state = await workflow()
  const view = state.splits.find((s) => s.id === 'replay_split')
  record('F009', 'custom split shows only matching marker threads', !!view && view.rows.length >= 1 && view.rows.every((r) => r.subject.includes(marker)), { rows: view?.rows.length })
  await page.evaluate(() => window.volplane.snapshot({}))
  await page.reload(); await page.waitForSelector('[data-thread]')
  await page.getByRole('button', { name: /^Replay/ }).first().click().catch(() => {})
  await page.waitForTimeout(800); await page.screenshot({ path: `${out}/w-custom-split.png` })

  // F010 local correction moves one conversation between Important and Other, then resets.
  if (thread) {
    await page.evaluate(([a, t]) => window.volplane.correctSplit({ accountId: a, threadId: t, classification: 'other' }), [accountId, thread])
    state = await workflow()
    const inOther = state.splits.find((s) => s.id === 'other').rows.some((r) => r.id === thread)
    const inImportant = state.splits.find((s) => s.id === 'important').rows.some((r) => r.id === thread)
    record('F010', 'correction to Other is reflected locally', inOther && !inImportant)
    await page.evaluate(([a, t]) => window.volplane.correctSplit({ accountId: a, threadId: t, classification: 'default' }), [accountId, thread])
    record('F010', 'reset follows Gmail importance again', !(await workflow()).state.corrections[thread])
  }

  // F024 snippet with variables; unresolved variables block sending.
  state = await workflow()
  const snippet = { id: 'replay_snippet', title: 'Replay snippet', text: 'Hello {{name}}, see you {{day}}.', html: '<p>Hello {{name}}, see you {{day}}.</p>', files: [], updatedAt: Date.now(), kind: 'snippet', from: '', newMessage: true, reply: true, forward: true }
  await page.evaluate(([a, r, c]) => window.volplane.saveContent({ accountId: a, revision: r, content: c }), [accountId, state.state.revision, snippet])
  let before = new Set((await drafts()).map((d) => d.id))
  let draft = await page.evaluate(([a]) => window.volplane.createDraft({ accountId: a, mode: 'new' }), [accountId])
  draft = await page.evaluate(([a, d]) => window.volplane.saveDraft({ accountId: a, id: d.id, revision: d.revision, fields: { ...d.fields, to: 'g.egesuren@gmail.com', subject: `${'GLW'} snippet` } }), [accountId, draft])
  const unresolved = await page.evaluate(([a, d]) => window.volplane.insertContent({ accountId: a, id: d.id, revision: d.revision, contentId: 'replay_snippet', variables: {} }), [accountId, draft])
  const blocked = await page.evaluate(([a, d]) => window.volplane.queueSend({ accountId: a, id: d.id, revision: d.revision, version: d.version, archive: false }).then(() => 'queued').catch((e) => String(e)), [accountId, unresolved])
  record('F024', 'unresolved variables block sending', blocked !== 'queued' && /variable/i.test(blocked), { blocked: blocked.slice(0, 120) })
  const fresh = await page.evaluate(([a]) => window.volplane.createDraft({ accountId: a, mode: 'new' }), [accountId])
  const filled = await page.evaluate(([a, d]) => window.volplane.insertContent({ accountId: a, id: d.id, revision: d.revision, contentId: 'replay_snippet', variables: { name: 'Ege', day: 'Monday' } }), [accountId, fresh])
  record('F024', 'snippet inserts with variables filled', filled.fields.text.includes('Hello Ege, see you Monday.'))
  await page.locator('[data-thread]').first().focus(); await page.keyboard.press('c'); await page.waitForSelector('.composer .ProseMirror')
  await page.locator('.composer').getByRole('button', { name: /snippet/i }).first().click().catch(() => {})
  await page.waitForTimeout(800); await page.screenshot({ path: `${out}/w-snippet-picker.png` })
  await page.keyboard.press('Escape').catch(() => {})
  await discardNew(before)

  // F025 signature for the exact From, inserted once, not re-applied on reopen.
  state = await workflow()
  const signature = { id: 'replay_signature', title: 'Replay signature', text: '— Ege (replay)', html: '<p>— Ege (replay)</p>', files: [], updatedAt: Date.now(), kind: 'signature', from: account.email, newMessage: true, reply: true, forward: true }
  await page.evaluate(([a, r, c]) => window.volplane.saveContent({ accountId: a, revision: r, content: c }), [accountId, state.state.revision, signature])
  state = await workflow()
  await page.evaluate(([a, r]) => window.volplane.selectSignature({ accountId: a, revision: r, id: 'replay_signature' }), [accountId, state.state.revision])
  before = new Set((await drafts()).map((d) => d.id))
  const signed = await page.evaluate(([a]) => window.volplane.createDraft({ accountId: a, mode: 'new' }), [accountId])
  const reopened = await page.evaluate(([a, id]) => window.volplane.showDraft({ accountId: a, id }), [accountId, signed.id])
  const count = (text) => (text.match(/Ege \(replay\)/g) ?? []).length
  record('F025', 'signature inserted for the selected From', count(signed.fields.text) === 1)
  record('F025', 'reopening the draft does not re-apply it', count(reopened.fields.text) === 1)
  await discardNew(before)
  state = await workflow()
  await page.evaluate(([a, r]) => window.volplane.selectSignature({ accountId: a, revision: r, id: null }), [accountId, state.state.revision])

  // F023 preview and download of the UTF-8 text file Volplane itself sent in "<marker> rich" (replay-compose);
  // the downloaded bytes must equal the local original exactly.
  const local = `${out}/glr-local-attachment.txt`
  const rich = (await page.evaluate(([a, q]) => window.volplane.search({ accountId: a, requestId: crypto.randomUUID(), query: q, source: 'cache' }), [accountId, `${marker} rich`]).then((r) => r.rows.length ? r : page.evaluate(([a, q]) => window.volplane.search({ accountId: a, requestId: crypto.randomUUID(), query: q, source: 'gmail' }), [accountId, `${marker} rich`]))).rows[0]?.id
  record('setup', 'sent rich thread with local attachment cached', !!rich && existsSync(local), { rich })
  if (rich) {
    await page.locator('[data-thread]').first().focus()
    await page.keyboard.press('/'); await page.waitForSelector('input[aria-label="Search mail"]')
    await page.keyboard.type(`${marker} rich`); await page.keyboard.press('Enter')
    await page.locator(`[data-thread="${rich}"]`).click({ timeout: 15000 }); await page.waitForSelector('.reader [data-message]'); await page.waitForTimeout(1500)
    await page.getByRole('button', { name: 'Preview glr-local-attachment.txt' }).click(); await page.waitForTimeout(1200)
    const previewText = await page.getByRole('dialog').innerText().catch(() => '')
    record('F023', 'text attachment previews with Unicode intact', previewText.includes('Çok satırlı Unicode içerik.'))
    await page.screenshot({ path: `${out}/w-attachment-preview.png` })
    await page.keyboard.press('Escape')
    const target = `${out}/downloaded-glr-local-attachment.txt`
    if (existsSync(target)) unlinkSync(target)
    await app.evaluate(({ dialog }, target) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: target }) }, target)
    await page.getByRole('button', { name: 'Download glr-local-attachment.txt' }).click(); await page.waitForTimeout(2500)
    record('F023', 'download writes the exact bytes to the chosen path', existsSync(target) && readFileSync(target).equals(readFileSync(local)))
    for (let i = 0; i < 3; i++) { await page.keyboard.press('Escape'); await page.waitForTimeout(300) }
    await page.waitForSelector('[data-thread]')
  }

  if (thread) {
    await page.locator(`[data-thread="${thread}"]`).click(); await page.waitForSelector('.reader [data-message]'); await page.waitForTimeout(1500)
    // F026 Quick Quote from a real selection in the isolated reader.
    await app.evaluate(({ Menu }) => { globalThis.__menus = []; Menu.prototype.popup = function () { globalThis.__menus.push(this) } })
    // A real right-click on a real text selection inside the isolated, script-free message frame.
    const frame = page.frames().filter((f) => f !== page.mainFrame()).at(-1)
    const at = await frame.evaluate(() => {
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
      let node
      while ((node = walk.nextNode()) && !node.data.includes('owned replay thread'));
      const range = document.createRange(); range.selectNodeContents(node)
      getSelection().removeAllRanges(); getSelection().addRange(range)
      const b = range.getBoundingClientRect()
      return { x: b.x + 10, y: b.y + b.height / 2 }
    })
    const box = await (await frame.frameElement()).boundingBox()
    await page.mouse.click(box.x + at.x, box.y + at.y, { button: 'right' })
    await page.waitForTimeout(800)
    before = new Set((await drafts()).map((d) => d.id))
    const labels = await app.evaluate(() => { const menu = globalThis.__menus.at(-1); const item = menu?.items.find((i) => /Quick Quote/i.test(i.label)); item?.click(); return menu?.items.map((i) => `${i.label}:${i.enabled}`) ?? [] })
    await page.waitForTimeout(1500)
    const quoted = (await drafts()).find((d) => !before.has(d.id))
    record('F026', 'Quick Quote menu offered for the selection', labels.some((l) => /Quick Quote.*:true/.test(l)), { labels })
    record('F026', 'Quick Quote opens a reply quoting only the selection', !!quoted && /owned replay thread/.test(quoted.fields.text) && !/reply body/.test(quoted.fields.text), { mode: quoted?.mode })
    await page.screenshot({ path: `${out}/w-quick-quote.png` })
    await discardNew(before)
  }
} finally {
  const now = await workflow()
  await page.evaluate(([a, r, s]) => window.volplane.saveSplits({ accountId: a, revision: r, splits: s }), [accountId, now.state.revision, original.state.splits]).catch(() => {})
  for (const id of ['replay_snippet', 'replay_signature']) {
    const latest = await workflow()
    await page.evaluate(([a, r, id]) => window.volplane.deleteContent({ accountId: a, revision: r, id }), [accountId, latest.state.revision, id]).catch(() => {})
  }
  writeFileSync(`${out}/replay-workflow.json`, JSON.stringify({ marker, at: new Date().toISOString(), results, cleanup: (await workflow()).state.splits.map((s) => s.id) }, null, 2), { mode: 0o600 })
  await app.close()
  console.log(`${results.filter((r) => r.ok).length}/${results.length} passed`)
}

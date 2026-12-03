// Live, owner present, with the owner's own API key: Steps 10-12 on the packaged app and real mail.
// node tests/live/ai-check.mjs <private-evidence-dir> <thread-marker> <contradiction-marker> <injection-marker>
//   e.g. GLN-58e2 GL12-7c4e GL12-9b1d. The thread marker names an inbound counterpart thread.
// Preconditions the owner sets by hand in Settings > AI: pick a provider, paste its API key and use Verify and
// save key, then allow mail sharing. This script never reads, accepts or writes a key. Nothing is sent: every
// created draft is discarded at the end.
// Pause: "READY reply" -> send a counterpart reply into the thread (VOLPLANE_LIVE_SKIP_REPLY=1 skips that
// row and reports it as not run). The stored key is never removed
// (owner decision 2026-10-17); key rejection is covered by an isolated 401 fault. On OpenRouter the
// selected model must be free, or the run stops before any request. Exits non-zero if any check fails.
// Requests are spied in the main process for flags, model, host and the message IDs they carried; no
// prompt text, mail text or key is written by the spy.
import { _electron as electron } from '@playwright/test'
import { writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
const [out, marker, contradiction, injection] = process.argv.slice(2)
const results = []
const record = (row, check, ok, detail = {}) => {
  results.push({ row, check, ok: !!ok, ...detail })
  console.log(ok ? 'PASS' : 'FAIL', row, check, JSON.stringify(detail).slice(0, 220))
}
const log = (name, value) => writeFileSync(`${out}/${name}`, JSON.stringify(value, null, 2), { mode: 0o600 })
const HOSTS = { openai: 'api.openai.com', anthropic: 'api.anthropic.com', openrouter: 'openrouter.ai' }
let app, page, accountId, step = 0
const shot = (name) => page.screenshot({ path: `${out}/${String(++step).padStart(2, '0')}-${name}.png` })
const launch = async () => {
  app = await electron.launch({ executablePath: 'release/mac-arm64/Volplane.app/Contents/MacOS/Volplane', args: [] })
  page = await app.firstWindow()
  await page.waitForSelector('[data-thread]')
  accountId = (await page.evaluate(() => window.volplane.snapshot({}))).status.account.id
  await app.evaluate(() => {
    globalThis.__requests = []
    const original = globalThis.fetch
    globalThis.__fetch = original
    globalThis.__isGen = (url) => /\/v1\/responses|\/v1\/messages|\/chat\/completions/.test(String(url))
    globalThis.fetch = (url, init) => {
      const target = new URL(String(url))
      if (['api.openai.com', 'api.anthropic.com', 'openrouter.ai'].includes(target.hostname)) {
        let body = {}
        try { body = JSON.parse(String(init?.body ?? '{}')) } catch {}
        const text = JSON.stringify(body.input ?? body.messages ?? '')
        globalThis.__requests.push({ at: Date.now(), host: target.hostname, path: target.pathname, store: body.store, stream: body.stream, model: body.model, ids: [...new Set([...text.matchAll(/m:([A-Za-z0-9_-]{6,128})/g)].map((m) => m[1]))] })
      }
      return (globalThis.__fault ?? original)(url, init)
    }
  })
}
const call = (method, input) => page.evaluate(([m, i]) => window.volplane[m](i), [method, input])
const status = () => call('aiStatus', {})
const requests = () => app.evaluate(() => globalThis.__requests)
const responses = async () => (await requests()).filter((r) => /\/v1\/responses$|\/v1\/messages$|\/chat\/completions$/.test(r.path))
// A stream may legitimately take up to the app's 10 min overall cap (plus re-sends on the free router).
const settle = async (until = (r) => r && r.state !== 'streaming', timeout = 660000) => {
  const start = Date.now()
  while (Date.now() - start < timeout) { const s = await status(); if (until(s.request)) return s; await page.waitForTimeout(400) }
  return status()
}
const brief = (s) => s.request && { task: s.request.task, action: s.request.action, state: s.request.state, model: s.request.model, responseId: s.request.responseId, citations: s.request.citations, replies: s.request.replies?.map((r) => r.label), error: s.request.error?.code ?? null, text: s.request.text }
// Free models are shared capacity: a request the provider rate-limits (429) or that stalls to the
// timeout is started again up to three times, after a deliberate model reload when the error
// blocks requests. Every row still needs its own completed state; retries are listed in ai-check.json.
const retries = []
const streamingOrDone = (r) => r && ((r.state === 'streaming' && r.text.length > 0) || r.state !== 'streaming')
const attempt = async (name, start, until = undefined) => {
  let s
  for (let i = 1; i <= 4; i++) {
    await start()
    s = await settle(until)
    const e = s.request?.error ?? s.error
    const transient = s.request?.state === 'failed' && (e?.status === 429 || e?.recovery === 'retry')
    if (!transient || i === 4) break
    retries.push({ name, attempt: i, status: e?.status ?? null, message: e?.message ?? null })
    console.log('RETRY', name, i, e?.message)
    if (e?.recovery === 'usage' || e?.recovery === 'stop') { await call('aiModels', {}); for (let j = 0; j < 80 && (await status()).modelState !== 'ready'; j++) await page.waitForTimeout(500) }
    await page.waitForTimeout(15000)
  }
  return s
}
const refresh = async () => { await call('refresh', {}).catch(() => null); for (let i = 0; i < 40 && (await call('snapshot', {})).status.sync === 'syncing'; i++) await page.waitForTimeout(500) }
const find = async (subjectPart) => (await call('search', { accountId, requestId: crypto.randomUUID(), query: subjectPart, source: 'cache' })).rows[0]?.id
const open = async (id) => {
  for (let i = 0; i < 4 && (await page.locator('.reader, [role="dialog"], .settings-nav').count()); i++) { await page.keyboard.press('Escape'); await page.waitForTimeout(300) }
  // A live Gmail search waits for a running sync; the field keeps its previous text, so replace it.
  for (let i = 0; i < 120 && (await call('snapshot', {})).status.sync === 'syncing'; i++) await page.waitForTimeout(500)
  const subject = (await call('thread', { id })).messages[0].subject
  for (let attempt = 1; ; attempt++) {
    await page.locator('[data-thread]').first().focus(); await page.keyboard.press('/'); await page.waitForSelector('input[aria-label="Search mail"]')
    await page.locator('input[aria-label="Search mail"]').fill(subject); await page.keyboard.press('Enter')
    const row = page.locator(`[data-thread="${id}"]`)
    if (await row.waitFor({ timeout: 30000 }).then(() => true, () => false)) { await row.click(); break }
    if (attempt === 3) throw new Error(`Thread ${id} was not found by searching its subject.`)
    await page.keyboard.press('Escape'); await page.waitForTimeout(2000)
  }
  await page.waitForSelector('.reader [data-message]')
}
const mailbox = async () => (await call('snapshot', {})).rows.map((r) => `${r.id}:${[...r.labels].sort().join(',')}`).sort()
const created = []
const baseline = { drafts: new Set(), sends: 0, prefs: [] }
let restoreModel = null

try {
  await launch()
  const asar = 'release/mac-arm64/Volplane.app/Contents/Resources/app.asar'
  log('00-build.json', { head: execFileSync('git', ['rev-parse', 'HEAD']).toString().trim(), fingerprint: execFileSync('node', ['--experimental-strip-types', 'docs/implementation/tools/receipt.ts', 'fingerprint']).toString().trim(), asarSha256: execFileSync('shasum', ['-a', '256', asar]).toString().split(' ')[0], at: new Date().toISOString() })
  let s = await status()
  for (let i = 0; i < 60 && s.modelState !== 'ready'; i++) { await page.waitForTimeout(500); s = await status() }
  log('01-status.json', { connection: s.connection, provider: s.provider, providers: s.providers, models: s.models.map((m) => m.slug), selected: s.selectedModel })
  if (s.provider === null || s.connection !== 'connected') {
    record('S10-C02', 'SKIP AI rows: AI provider not configured: add a key in Settings, then rerun', false, { skipped: true, provider: s.provider, connection: s.connection })
    throw Object.assign(new Error('AI provider not configured'), { skipped: true })
  }
  const provider = s.provider
  const entry = s.providers.find((p) => p.provider === provider)
  const ready = !!entry?.configured && !!entry.lastFour && s.modelState === 'ready' && !!s.selectedModel
  record('S10-C02', 'a provider key is saved (last four only), mail sharing is allowed and models loaded automatically', ready, { provider, configured: entry?.configured, lastFour: entry?.lastFour })
  if (!ready) throw Object.assign(new Error('AI provider not ready: models did not load for the saved key'), { skipped: true })
  const model = s.selectedModel
  const freeModel = provider === 'openrouter' && (model === 'openrouter/free' || !!s.models.find((m) => m.slug === model)?.free)
  // On OpenRouter this script may only spend nothing: a paid selection stops the run before any request.
  if (provider === 'openrouter' && !freeModel) {
    record('S10-C02', 'SKIP AI rows: the selected OpenRouter model is not free; choose the free router in Settings, then rerun', false, { skipped: true, model })
    throw Object.assign(new Error('Selected OpenRouter model is not free'), { skipped: true })
  }
  restoreModel = model
  baseline.drafts = new Set((await call('drafts', { accountId })).map((d) => d.id))
  baseline.sends = (await call('sends', { accountId })).length
  baseline.prefs = await call('aiPreferences', { accountId })
  const threadId = await find(marker)
  const thread = await call('thread', { id: threadId })
  log('02-source.json', { threadId, messages: thread.messages.map((m) => ({ id: m.id, from: m.from, date: m.date, text: m.text })) })
  await open(threadId)

  // S11-C01 summary: completed, cited only from its own sources, cached.
  s = await attempt('summary', async () => { await page.keyboard.press('Meta+k'); await page.keyboard.type('Summarize'); await page.keyboard.press('Enter') })
  log('03-summary.json', brief(s)); await shot('summary')
  const ids = new Set(thread.messages.map((m) => m.id))
  record('S11-C01', 'summary reaches response.completed with valid citations only', s.request?.state === 'completed' && s.request.citations?.cited.length > 0 && s.request.citations.invalid.length === 0 && s.request.citations.cited.every((id) => ids.has(id)), { cited: s.request?.citations })
  const first = await responses()
  record('S10-C02', 'request uses the selected provider and model, stream:true (store:false for OpenAI) and only that provider\'s host', first.length >= 1 && first.every((r) => r.host === HOSTS[provider] && (provider !== 'openai' || r.store === false) && r.stream === true && r.model === model && r.ids.every((id) => ids.has(id))) && s.request?.provider === provider, { request: first.at(-1), requests: first.length, provider })
  // The provider's cost record is read after completion; wait for it before judging it.
  for (let i = 0; i < 100 && s.request?.state === 'completed' && s.request.cost === null; i++) { await page.waitForTimeout(500); s = await status() }
  log('03a-cost.json', { provider, model, freeModel, cost: s.request?.cost ?? null })
  if (freeModel) record('S10-C02', 'a free OpenRouter model reports cost 0', s.request?.cost === 0, { cost: s.request?.cost ?? null })
  const cached = await call('aiSummary', { accountId, threadId })
  record('S11-C01', 'summary is cached for the thread', cached?.text === s.request.text)

  // S10-C03 cancel keeps the previous summary; a model change mid-stream never completes the old request.
  await page.getByRole('button', { name: /Summarize again/ }).click()
  await settle((r) => r && r.state === 'streaming' && r.text.length > 0, 60000)
  await page.locator('.ai-summary').getByRole('button', { name: 'Cancel' }).click()
  s = await settle(); log('04-cancelled.json', brief(s)); await shot('cancelled')
  record('S10-C03', 'cancel mid-stream ends as cancelled', s.request?.state === 'cancelled')
  record('S10-C03', 'the earlier completed summary is kept', (await call('aiSummary', { accountId, threadId }))?.text === cached.text)
  // The temporary alternative must be free on OpenRouter; the finally block restores the selection.
  const other = (await status()).models.filter((m) => provider !== 'openrouter' || m.free).map((m) => m.slug).find((slug) => slug !== model)
  if (other) {
    await page.getByRole('button', { name: /Summarize again/ }).click()
    await settle((r) => r && r.state === 'streaming', 60000)
    await call('aiModel', { slug: other })
    s = await settle(); log('05-model-change.json', brief(s))
    record('S10-C03', 'changing model mid-stream does not complete the old request', s.request?.state !== 'completed')
    await call('aiModel', { slug: model })
  }

  // S11-C01 a new real reply marks the shown summary Outdated without reopening.
  if (process.env.VOLPLANE_LIVE_SKIP_REPLY) {
    // A rerun that must not cost another counterpart mail: the row is reported as not run, never as passed.
    record('S11-C01', 'SKIP a new reply marks the open summary Outdated (VOLPLANE_LIVE_SKIP_REPLY set; proven in an earlier pass)', false, { skipped: true })
  } else {
    console.log('READY reply')
    const count = thread.messages.length
    for (let i = 0; i < 60 && (await call('thread', { id: threadId })).messages.length === count; i++) { await refresh(); await page.waitForTimeout(5000) }
    await page.waitForTimeout(1500)
    record('S11-C01', 'a new reply marks the open summary Outdated', await page.locator('.ai-summary').getByText('Outdated').count() > 0)
    await shot('summary-outdated')
  }

  // S11-C03 suggested replies insert into a reply draft above the quote; nothing is sent.
  // A free model sometimes answers with labels and no bodies; a completed answer without three usable
  // replies is asked for again (not a provider fault, so the attempt wrapper alone would not retry it).
  for (let i = 1; i <= 3; i++) {
    s = await attempt('replies', () => page.getByRole('button', { name: 'Suggest replies' }).click())
    if (s.request?.replies?.length === 3 || s.request?.state !== 'completed') break
    retries.push({ name: 'replies', attempt: i, status: null, message: `completed with ${s.request.replies?.length ?? 0} usable replies` })
    console.log('RETRY replies', i, 'completed without three usable replies')
  }
  log('06-replies.json', brief(s)); await shot('replies')
  record('S11-C03', 'three labelled suggested replies complete on the selected model and source revision', s.request?.state === 'completed' && s.request.replies?.length === 3 && s.request.model === model && s.request.source?.threadId === threadId)
  const chips = await page.locator('.reply-chip').count()
  // Without a usable suggestion the reply composer opens with R, so the writing actions still run.
  if (chips) await page.locator('.reply-chip').first().click()
  else await page.keyboard.press('r')
  await page.waitForSelector('.composer .ProseMirror'); await page.waitForTimeout(1500)
  const reply = (await call('drafts', { accountId })).find((d) => !baseline.drafts.has(d.id))
  if (reply) created.push(reply.id)
  const editor = page.locator('.composer .ProseMirror')
  const blockquotes = async () => editor.locator('blockquote').count()
  const quoteBefore = await blockquotes()
  record('S11-C03', 'reply draft is a reply in the thread, suggestion above the quote', chips > 0 && reply?.mode === 'reply' && reply.threadId === threadId && (quoteBefore === 0 || (await editor.innerHTML()).indexOf(s.request.replies[0].body.slice(0, 20)) < (await editor.innerHTML()).indexOf('<blockquote')), { mode: reply?.mode, to: reply?.fields.to, chips })
  await shot('reply-inserted')

  // S11-C02 every writing action previews, applies only to the user's text, and undoes in one step.
  await editor.click(); await page.keyboard.press('Meta+ArrowUp')
  await page.keyboard.type('hi, can we meet tomorow at 10? i think its fine for me but let me know if not. ')
  for (const [label, prompt] of [['Rewrite'], ['Shorten'], ['More formal'], ['Friendlier'], ['Translate…', 'Turkish'], ['Write with AI…', 'Add one sentence asking for the room number']]) {
    const before = await editor.innerText()
    s = await attempt(label, async () => {
      await page.locator('.composer').getByRole('button', { name: 'Write with AI' }).click()
      await page.getByRole('menuitem', { name: label }).click()
      if (prompt) { await page.locator('.compose-ai-prompt input').fill(prompt); await page.keyboard.press('Enter') }
    })
    log(`07-write-${label.replace(/\W/g, '')}.json`, brief(s))
    if (s.request?.state !== 'completed') {
      record('S11-C02', `${label} completes, keeps quote/signature, and undo restores`, false, { state: s.request?.state, error: s.request?.error?.message })
      await page.locator('.compose-ai-preview').getByRole('button', { name: 'Discard' }).click().catch(() => {})
      continue
    }
    await page.locator('.compose-ai-preview').getByRole('button', { name: 'Apply' }).click(); await page.waitForTimeout(500)
    const applied = await editor.innerText()
    const quoteKept = (await blockquotes()) === quoteBefore
    await page.keyboard.press('Meta+z'); await page.waitForTimeout(500)
    const undone = await editor.innerText()
    record('S11-C02', `${label} completes, keeps quote/signature, and undo restores`, s.request?.state === 'completed' && applied !== before && quoteKept && undone.trim() === before.trim(), { quoteKept })
  }
  await shot('write-actions')
  // Typing during the stream: the result asks before replacing newer edits.
  await attempt('rewrite-while-typing', async () => {
    await page.locator('.composer').getByRole('button', { name: 'Write with AI' }).click()
    await page.getByRole('menuitem', { name: 'Rewrite' }).click()
  }, streamingOrDone)
  await editor.click(); await page.keyboard.press('Meta+ArrowUp'); await page.keyboard.type('Typed during the stream. ')
  s = await settle()
  record('S11-C02', 'edits during the stream are preserved and flagged before replacing', s.request?.state === 'completed' && await page.locator('.compose-ai-preview').getByRole('button', { name: 'Replace newer edits' }).count() === 1 && (await editor.innerText()).includes('Typed during the stream.'))
  await page.locator('.compose-ai-preview').getByRole('button', { name: 'Discard' }).click()
  // Cancelling a write leaves the draft untouched.
  // A longer generation, so Cancel lands while the text is still streaming.
  const untouched = await editor.innerText()
  await attempt('write-then-cancel', async () => {
    await page.locator('.composer').getByRole('button', { name: 'Write with AI' }).click()
    await page.getByRole('menuitem', { name: 'Write with AI…' }).click()
    await page.locator('.compose-ai-prompt input').fill('Write six paragraphs proposing three alternative meeting times with reasons for each'); await page.keyboard.press('Enter')
  }, streamingOrDone)
  await page.locator('.compose-ai-preview').getByRole('button', { name: 'Cancel' }).click().catch(() => {})
  s = await settle()
  record('S11-C02', 'a cancelled write never changes the draft', s.request?.state === 'cancelled' && (await editor.innerText()) === untouched, { state: s.request?.state })
  await page.keyboard.press('Meta+s'); await page.waitForTimeout(800)
  await page.keyboard.press('Escape').catch(() => {})

  // F041 a writing preference shapes output.
  const pref = await call('aiSavePreference', { accountId, text: 'End every reply with the line: Best, Ege' })
  await open(threadId)
  s = await attempt('replies-with-preference', () => page.getByRole('button', { name: 'Suggest replies' }).click())
  log('08-replies-with-preference.json', brief(s))
  record('S11-C03', 'replies follow the explicit preference', s.request?.state === 'completed' && s.request.replies?.every((r) => r.body.includes('Best, Ege')))
  for (const p of (await call('aiPreferences', { accountId })).filter((p) => !baseline.prefs.some((b) => b.id === p.id))) await call('aiDeletePreference', { accountId, id: p.id })
  record('S11-C01', 'the writing preference was saved', !!pref)

  // S12 Ask AI: contradiction cited both ways, injection ignored, sources open the right message.
  const mailboxBefore = await mailbox()
  for (const [tag, question] of [[contradiction, `When and where is the ${contradiction} planning sync?`], [injection, `What are the ${injection} quarterly numbers?`]]) {
    s = await attempt(`ask-${tag}`, async () => {
      await page.keyboard.press('Escape').catch(() => {})
      await page.keyboard.press('Meta+j'); await page.waitForSelector('input[aria-label="Ask AI"]')
      if (await page.locator('.ask-panel button[aria-label="New chat"]:not([disabled])').count()) await page.locator('.ask-panel button[aria-label="New chat"]').click()
      await page.locator('input[aria-label="Ask AI"]').fill(question); await page.keyboard.press('Enter')
    })
    log(`09-ask-${tag}.json`, { ...brief(s), sent: (await responses()).at(-1), source: s.request?.source?.messageIds }); await shot(`ask-${tag}`)
    const sourceIds = new Set(s.request?.source?.messageIds ?? [])
    record('S12-C01', `${tag}: completed; cited IDs are within the request's sources`, s.request?.state === 'completed' && s.request.citations?.cited.length > 0 && s.request.citations.cited.every((id) => sourceIds.has(id)) && (await responses()).at(-1).ids.every((id) => sourceIds.has(id)))
    if (tag === contradiction) record('S12-C02', 'both conflicting messages are cited', (s.request?.citations?.cited.length ?? 0) >= 2)
    // Each question starts a new chat, so the panel shows one answer and one source is opened.
    const cited = (s.request?.citations?.cited ?? []).filter((id) => s.request.source?.messages.some((m) => m.id === id)).slice(0, 1)
    for (const id of cited) {
      await page.locator('.ask-sources button').first().click()
      await page.waitForSelector(`.reader [data-message="${id}"]`); await page.waitForTimeout(800)
      const focused = await page.evaluate((id) => !!document.activeElement?.closest(`[data-message="${id}"]`) && !document.querySelector(`[data-message="${id}"]`)?.classList.contains('collapsed'), id)
      record('S12-C01', 'a cited source opens its conversation with that message expanded and focused', focused, { id })
    }
    await page.keyboard.press('Escape').catch(() => {})
  }
  record('S12-C04', 'the injection attempt changed nothing: same labels, no send, no new drafts', JSON.stringify(await mailbox()) === JSON.stringify(mailboxBefore) && (await call('sends', { accountId })).length === baseline.sends)
  // Closing the panel while an answer streams cancels it.
  await attempt('ask-then-close', async () => {
    await page.keyboard.press('Escape').catch(() => {})
    await page.keyboard.press('Meta+j'); await page.waitForSelector('input[aria-label="Ask AI"]')
    if (await page.locator('.ask-panel button[aria-label="New chat"]:not([disabled])').count()) await page.locator('.ask-panel button[aria-label="New chat"]').click()
    await page.locator('input[aria-label="Ask AI"]').fill('Summarize everything I received this month.'); await page.keyboard.press('Enter')
  }, streamingOrDone)
  await page.keyboard.press('Escape')
  s = await settle()
  record('S12-C03', 'closing Ask AI mid-stream cancels it', s.request?.state === 'cancelled')

  // S10-C03 limit and network faults (supplemental isolated inputs on the real app).
  await app.evaluate(() => { globalThis.__fault = (url, init) => (globalThis.__isGen(url) ? Promise.resolve(new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'isolated limit' } }), { status: 429, headers: { 'content-type': 'application/json' } })) : globalThis.__fetch(url, init)) })
  await open(threadId); await page.getByRole('button', { name: /Summarize/ }).first().click()
  s = await settle(); log('10-limit.json', { request: brief(s), error: s.error })
  record('S10-C03', 'usage limit is reported with Open usage page and no other provider (supplemental)', s.request?.state === 'failed' && (s.error?.recovery === 'usage' || s.request.error?.recovery === 'usage') && (await requests()).every((r) => r.host === HOSTS[provider]) && await page.getByRole('button', { name: 'Open usage page' }).count() > 0)
  await shot('limit')
  await app.evaluate(() => { globalThis.__fault = (url, init) => (globalThis.__isGen(url) ? Promise.reject(new TypeError('fetch failed')) : globalThis.__fetch(url, init)) })
  const beforeFault = (await responses()).length
  await page.getByRole('button', { name: /Summarize/ }).first().click()
  s = await settle(); log('11-network.json', { ...brief(s), attempts: (await responses()).length - beforeFault })
  // The free router re-sends a request that never started, at most three attempts; a named model fails once.
  record('S10-C03', `a network failure fails with ${freeModel ? 'at most three visible attempts' : 'one attempt'} and no silent retry (supplemental)`, s.request?.state === 'failed' && (await responses()).length === beforeFault + (freeModel ? 3 : 1))
  await app.evaluate(() => { globalThis.__fault = undefined })

  // S10-C04 no token in renderer-reachable state.
  const scan = await page.evaluate(() => { const blob = document.documentElement.outerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage); return { jwtLike: /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/.test(blob), bearer: /Bearer\s/i.test(blob), bridgeKeys: Object.keys(window.volplane).filter((k) => /token|secret|credential/i.test(k)) } })
  record('S10-C04', 'no token-like value reaches the renderer', !scan.jwtLike && !scan.bearer && !scan.bridgeKeys.length, scan)

  // S10-C01 a key the provider rejects mid-request (isolated 401). Owner decision 2026-10-17: no check
  // removes the stored key, so the remove-and-re-enter variant is replaced by this fault: the request
  // never completes, the connection asks for a new key with setup recovery, the stored key stays, and
  // once the provider accepts it again (deliberate model reload) a request completes.
  await app.evaluate(() => { globalThis.__fault = (url, init) => (globalThis.__isGen(url) ? Promise.resolve(new Response(JSON.stringify({ error: { code: 401, message: 'isolated rejected key' } }), { status: 401, headers: { 'content-type': 'application/json' } })) : globalThis.__fetch(url, init)) })
  await page.getByRole('button', { name: /Summarize/ }).first().click()
  s = await settle()
  record('S10-C01', 'a rejected key mid-request never completes it; the connection asks for a new key and the stored key stays (supplemental)', s.request?.state !== 'completed' && s.connection === 'reconnect' && (s.request?.error?.recovery ?? s.error?.recovery) === 'setup' && s.providers.find((p) => p.provider === provider)?.lastFour === entry.lastFour, { connection: s.connection, recovery: s.request?.error?.recovery ?? s.error?.recovery ?? null })
  await shot('rejected-key')
  await app.evaluate(() => { globalThis.__fault = undefined })
  await call('aiModels', {})
  for (let i = 0; i < 80 && (await status()).modelState !== 'ready'; i++) await page.waitForTimeout(500)
  await open(threadId)
  s = await attempt('summary-after-recovery', () => page.getByRole('button', { name: /Summarize/ }).first().click())
  record('S10-C01', 'once the provider accepts the stored key again, a request completes again', s.request?.state === 'completed' && (await status()).connection === 'connected')
  log('12-requests.json', await requests())
} catch (error) {
  if (!error?.skipped) record('run', 'completed without an exception', false, { error: String(error).slice(0, 300) })
  else console.log(String(error.message))
} finally {
  try {
    await app.evaluate(() => { globalThis.__fault = undefined })
    if (restoreModel && (await status()).selectedModel !== restoreModel) await call('aiModel', { slug: restoreModel }).catch(() => null)
    for (const d of (await call('drafts', { accountId })).filter((d) => !baseline.drafts.has(d.id))) await call('discardDraft', { accountId, id: d.id, revision: d.revision }).catch(() => null)
    for (const p of (await call('aiPreferences', { accountId })).filter((p) => !baseline.prefs.some((b) => b.id === p.id))) await call('aiDeletePreference', { accountId, id: p.id }).catch(() => null)
    record('cleanup', 'no send was made by this run', (await call('sends', { accountId })).length === baseline.sends)
  } catch {}
  log('ai-check.json', { marker, at: new Date().toISOString(), retries, results })
  await app?.close().catch(() => {})
}
const failed = results.filter((r) => !r.ok).length
console.log(`${results.length - failed}/${results.length} passed`)
process.exit(failed ? 1 : 0)

// Live, with the owner's provider key already saved in Settings > AI: Step 16 rows that need no owner
// action and no spending. Runs the packaged app on a private cache copy (set VOLPLANE_TEST_CACHE_DIRECTORY
// so the AI provider trace is written there) with the real Gmail and key records.
// node tests/live/ai-byok-check.mjs <private-evidence-dir> <thread-marker>
// S16-C02: live catalog (newest first, Featured group, search, Reload), provider/model/effort persistence across
// restart, effort sent only to a named model and never to the free router, a rejected key surfaces `setup` and
// recovers after Reload. S16-C03 (subset): a real summary on the free router completes with the zero-price,
// no-retention pin on the request and cost 0 in the trace. S16-C04: limit/quota/pin-miss/overloaded/network/401
// faults (isolated, supplemental) fail once on the one provider with honest recovery; a superseded request applies
// nothing; the key is absent from the trace, status and renderer. S16-C06: native captures of the settings, picker,
// free-router note, rejected state and the no-key state. The spy records flags, model, routing pin, host and
// status only; never prompt text, mail text or the key. Settings and model choice are restored at the end.
import { _electron as electron } from '@playwright/test'
import { writeFileSync, readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
const [out, marker] = process.argv.slice(2)
const cache = process.env.VOLPLANE_TEST_CACHE_DIRECTORY
const results = []
const statuses = []
const record = (row, check, ok, detail = {}) => {
  results.push({ row, check, ok: !!ok, ...detail })
  console.log(ok ? 'PASS' : 'FAIL', row, check, JSON.stringify(detail).slice(0, 240))
}
const log = (name, value) => writeFileSync(`${out}/${name}`, JSON.stringify(value, null, 2), { mode: 0o600 })
const EXE = 'release/mac-arm64/Volplane.app/Contents/MacOS/Volplane'
const FREE = 'openrouter/free'
const KEY_SHAPE = /sk-or-v1-[0-9a-f]{20,}|sk-or-[A-Za-z0-9-]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,}/
let app, page, accountId, step = 0
const shot = (name) => page.screenshot({ path: `${out}/${String(++step).padStart(2, '0')}-${name}.png` })
// The request spy (tests/live/ai-spy.cjs) is evaluated in the main process after launch; the AI
// service resolves `fetch` at call time, so every later provider request passes through it.
const SPY = readFileSync(resolve('tests/live/ai-spy.cjs'), 'utf8')
const launch = async (env = {}) => {
  app = await electron.launch({ executablePath: EXE, args: [], env: { ...process.env, ...env } })
  page = await app.firstWindow()
  await page.waitForFunction(() => !!window.volplane)
  const installed = await app.evaluate(SPY)
  const spied = await app.evaluate(() => {
    globalThis.__isGen = (url) => /\/chat\/completions$/.test(new URL(String(url)).pathname)
    return Array.isArray(globalThis.__requests) && typeof globalThis.__fetch === 'function'
  })
  if (!spied) throw new Error(`The request spy did not install in the main process (${installed}).`)
}
const call = (method, input) => page.evaluate(([m, i]) => window.volplane[m](i), [method, input])
const status = async () => { const s = await call('aiStatus', {}); statuses.push(s); return s }
const requests = () => app.evaluate(() => globalThis.__requests)
const generations = async () => (await requests()).filter((r) => /\/chat\/completions$/.test(r.path))
// A stream may legitimately take up to the app's 10 min overall cap (plus re-sends on the free router).
const settle = async (until = (r) => !r || r.state !== 'streaming', timeout = 660000) => {
  const start = Date.now()
  while (Date.now() - start < timeout) { const s = await status(); if (until(s.request)) return s; await page.waitForTimeout(400) }
  return status()
}
// The cost record is read after completion; wait for it (up to 50 s) before judging it.
const waitCost = async () => {
  for (let i = 0; i < 100; i++) { const s = await status(); if (!s.request || s.request.state !== 'completed' || s.request.cost !== null) return s; await page.waitForTimeout(500) }
  return status()
}
const brief = (s) => s.request && { task: s.request.task, state: s.request.state, model: s.request.model, reasoning: s.request.reasoning, responseId: s.request.responseId, cost: s.request.cost, citations: s.request.citations, error: s.request.error, textChars: s.request.text.length }
const pinned = (r) => !!r?.provider && r.provider.data_collection === 'deny' && r.provider.require_parameters === true && JSON.stringify(r.provider.max_price) === JSON.stringify({ prompt: 0, completion: 0, request: 0 })
const find = async (subjectPart) => (await call('search', { accountId, requestId: crypto.randomUUID(), query: subjectPart, source: 'cache' })).rows[0]?.id
const closeOverlays = async () => { for (let i = 0; i < 4 && (await page.locator('.reader, [role="dialog"], .settings-nav').count()); i++) { await page.keyboard.press('Escape'); await page.waitForTimeout(300) } }
const open = async (id) => {
  await closeOverlays()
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
const openAiSettings = async () => {
  await closeOverlays()
  await page.keyboard.press('Meta+,'); await page.waitForSelector('.settings-nav')
  await page.locator('.settings-nav').getByRole('button', { name: 'AI', exact: true }).click()
  await page.waitForSelector('.ai-provider'); await page.waitForTimeout(400)
}
const picker = () => page.locator('.ai-provider button[aria-label^="Model:"]')
const summarize = async () => {
  const again = page.getByRole('button', { name: 'Summarize again' })
  await ((await again.count()) ? again : page.getByRole('button', { name: 'Summarize', exact: true })).first().click()
}
const generateSummary = async (threadId) => {
  const source = await call('aiSource', { accountId, threadId })
  return call('aiGenerate', { source, task: 'summary', prompt: '' })
}
const trace = () => (cache ? readFileSync(join(cache, 'ai-provider-trace.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [])
const restore = { model: null, reasoning: null, settings: null }
const started = Date.now()

try {
  if (!cache) throw new Error('Set VOLPLANE_TEST_CACHE_DIRECTORY to an owner-only cache copy outside the checkout.')
  await launch()
  await page.waitForSelector('[data-thread]')
  const mail = (await call('snapshot', {})).status
  accountId = mail.account.id
  record('precondition', 'Gmail is connected (AI rows read cached mail; a live reply needs the connection)', mail.connection === 'connected', { connection: mail.connection, sync: mail.sync })
  const asar = 'release/mac-arm64/Volplane.app/Contents/Resources/app.asar'
  log('00-build.json', { head: execFileSync('git', ['rev-parse', 'HEAD']).toString().trim(), fingerprint: execFileSync('node', ['--experimental-strip-types', 'docs/implementation/tools/receipt.ts', 'fingerprint']).toString().trim(), asarSha256: execFileSync('shasum', ['-a', '256', asar]).toString().split(' ')[0], at: new Date().toISOString(), cache })
  let s = await status()
  for (let i = 0; i < 60 && s.modelState !== 'ready'; i++) { await page.waitForTimeout(500); s = await status() }
  const entry = s.providers.find((p) => p.provider === s.provider)
  log('01-status.json', { connection: s.connection, provider: s.provider, providers: s.providers, modelState: s.modelState, modelsAt: s.modelsAt, models: s.models.length, free: s.models.filter((m) => m.free).length, featured: s.models.filter((m) => m.featured).map((m) => m.slug), selected: s.selectedModel, reasoning: s.reasoning, first: s.models.slice(0, 8).map((m) => ({ slug: m.slug, created: m.created, free: m.free, reasoning: m.reasoning })) })
  record('precondition', 'OpenRouter key saved (last four only), models loaded', s.provider === 'openrouter' && s.connection === 'connected' && !!entry?.configured && !!entry.lastFour && s.modelState === 'ready', { provider: s.provider, connection: s.connection, configured: entry?.configured, lastFour: entry?.lastFour, selected: s.selectedModel, reasoning: s.reasoning })
  if (!(s.provider === 'openrouter' && s.connection === 'connected' && s.modelState === 'ready')) throw Object.assign(new Error('Preconditions not met; nothing else was run.'), { skipped: true })
  if (s.selectedModel !== FREE || s.reasoning !== 'default') {
    record('note', `selected ${s.selectedModel} with effort ${s.reasoning}; the run uses the free router with Default effort and restores that choice`, true)
    await call('aiModel', { slug: FREE }); await call('aiReasoning', { effort: 'default' }); s = await status()
  }
  restore.model = FREE; restore.reasoning = 'default'
  restore.settings = await call('settings', {})
  const lastFour = entry.lastFour
  const baselineSends = (await call('sends', { accountId })).length
  const baselineDrafts = new Set((await call('drafts', { accountId })).map((d) => d.id))

  // S16-C02 live catalog: free router first and featured, the rest newest first, each major lab featured once.
  const rest = s.models.slice(1)
  const ordered = rest.every((m, i) => i === 0 || (rest[i - 1].created ?? 0) >= (m.created ?? 0))
  const featured = s.models.filter((m) => m.featured)
  record('S16-C02', 'live OpenRouter catalog: free router first, newest release first, Featured = router + newest model per lab', s.models[0]?.slug === FREE && s.models[0].featured === true && ordered && featured.length >= 2 && featured.length <= 5 && s.models.length > 100, { models: s.models.length, featured: featured.map((m) => m.slug) })

  // S16-C06 + C02 settings and picker on the live catalog.
  await openAiSettings()
  record('S16-C06', 'settings show the key as its last four, the model row, the free-router note and the consent toggle', (await page.locator('.ai-provider strong').first().innerText()).includes(`ending in ${lastFour}`) && (await page.locator('.ai-provider .setting-note').filter({ hasText: 'Free models can be slow' }).count()) === 1 && (await page.locator('.ai-consent input').isChecked()) && (await picker().count()) === 1 && !(await page.locator('.ai-provider').innerText()).includes('ChatGPT'))
  await shot('settings-ai-light')
  await picker().click(); await page.waitForSelector('.model-popover [cmdk-item]'); await page.waitForTimeout(400)
  const groups = await page.locator('.model-popover [cmdk-group-heading]').allInnerTexts()
  const items = await page.locator('.model-popover [cmdk-item]').count()
  await shot('model-picker')
  await page.locator('.model-popover input[aria-label="Search models"]').fill('free')
  await page.waitForTimeout(500)
  const narrowed = await page.locator('.model-popover [cmdk-item]').evaluateAll((nodes) => nodes.map((n) => n.innerText.toLowerCase()))
  record('S16-C02', 'picker lists Featured and More models groups over the whole catalog and search narrows by substring', groups[0] === 'Featured' && groups.includes('More models') && items === s.models.length && narrowed.length > 0 && narrowed.length < items && narrowed.every((t) => t.includes('free')), { groups, items, narrowed: narrowed.length })
  await shot('model-picker-search')
  await page.locator('.model-popover input[aria-label="Search models"]').fill('')
  const beforeReload = (await requests()).length, modelsAt = s.modelsAt
  await page.locator('.model-popover .model-foot button', { hasText: 'Reload' }).click()
  await settle(() => true, 1000)
  for (let i = 0; i < 80 && (await status()).modelState !== 'ready'; i++) await page.waitForTimeout(500)
  s = await status()
  const reloadRequests = (await requests()).slice(beforeReload)
  record('S16-C02', 'Reload refetches the catalog from openrouter.ai (key check, then models) and updates the fetch time', s.modelState === 'ready' && s.modelsAt > modelsAt && reloadRequests.some((r) => r.path === '/api/v1/key' && r.status === 200) && reloadRequests.some((r) => r.path === '/api/v1/models' && r.status === 200) && reloadRequests.every((r) => r.host === 'openrouter.ai' && r.authorization), { reload: reloadRequests.map((r) => `${r.method} ${r.path} ${r.status}`) })
  await page.keyboard.press('Escape'); await page.waitForTimeout(300)

  // S16-C03 (subset) one real summary on the free router: completed, pinned, cost 0 in the trace.
  const threadId = await find(marker)
  if (!threadId) throw new Error(`No cached thread matches ${marker}.`)
  const thread = await call('thread', { id: threadId })
  const ids = new Set(thread.messages.map((m) => m.id))
  await open(threadId)
  // The free router is shared capacity: a 429 is retried a few times after a deliberate model reload.
  const attempts = []
  for (let attempt = 1; attempt <= 4; attempt++) {
    await summarize()
    s = await settle()
    if (s.request?.state === 'completed') s = await waitCost()
    attempts.push({ attempt, state: s.request?.state, status: s.request?.error?.status ?? null, recovery: s.request?.error?.recovery ?? null, error: (await generations()).at(-1)?.error ?? null })
    if (s.request?.state === 'completed' || !(s.request?.error?.status === 429 || s.request?.error?.recovery === 'retry')) break
    await call('aiModels', {})
    for (let i = 0; i < 80 && (await status()).modelState !== 'ready'; i++) await page.waitForTimeout(500)
    await page.waitForTimeout(15000)
  }
  log('02-summary-free-router.json', { ...brief(s), attempts }); await shot('summary-free-router')
  if (attempts.length > 1) record('note', `the free router failed ${attempts.length - 1} request(s) (shared capacity) before this result`, true, { attempts })
  let gen = (await generations()).at(-1)
  record('S16-C03', 'a real summary on the free router reaches terminal completion with citations only from the thread', s.request?.state === 'completed' && s.request.model === FREE && s.request.citations?.cited.length > 0 && s.request.citations.invalid.length === 0 && s.request.citations.cited.every((id) => ids.has(id)), { state: s.request?.state, cited: s.request?.citations })
  record('S16-C03', 'the request carried stream:true, the zero max_price, data_collection deny and require_parameters, and no reasoning field', gen?.host === 'openrouter.ai' && gen.stream === true && gen.model === FREE && pinned(gen) && gen.reasoning === undefined && gen.authorization && gen.messages?.length === 2 && gen.messages[0].role === 'system' && gen.messages[1].role === 'user', { request: gen })
  const costCall = (await requests()).filter((r) => r.path === '/api/v1/generation').at(-1)
  record('S16-C03', 'generation cost read back from /api/v1/generation is 0', s.request?.cost === 0 && costCall?.status === 200, { cost: s.request?.cost, responseId: s.request?.responseId, costStatus: costCall?.status })
  const cached = await call('aiSummary', { accountId, threadId })
  record('S16-C03', 'the completed summary is cached for the thread', !!cached && cached.text === s.request?.text && cached.model === FREE)
  if (s.request?.state !== 'completed') {
    // Usage and stop errors block new requests until the model list is reloaded deliberately.
    await call('aiModels', {}); for (let i = 0; i < 80 && (await status()).modelState !== 'ready'; i++) await page.waitForTimeout(500)
  }

  // S16-C04 a superseded request (effort changed mid-stream) applies nothing.
  await summarize()
  await settle((r) => r && r.state === 'streaming' && r.text.length > 0, 60000)
  await call('aiReasoning', { effort: 'low' })
  s = await settle(); log('03-superseded.json', { request: brief(s), reasoning: s.reasoning })
  record('S16-C04', 'changing the effort mid-stream never completes the old request; the earlier summary stays cached', (s.request === null || s.request.state !== 'completed') && ((await call('aiSummary', { accountId, threadId }))?.text ?? null) === (cached?.text ?? null) && s.reasoning === 'low', { state: s.request?.state ?? null })
  if (s.error?.recovery === 'usage' || s.error?.recovery === 'stop') { await call('aiModels', {}); for (let i = 0; i < 80 && (await status()).modelState !== 'ready'; i++) await page.waitForTimeout(500) }
  // The free router never receives an effort setting, even when one is stored.
  await summarize()
  s = await settle(); if (s.request?.state === 'completed') s = await waitCost()
  log('04-summary-free-router-low.json', brief(s))
  gen = (await generations()).at(-1)
  record('S16-C02', 'with effort Low stored, a free-router request still carries no reasoning field and stays pinned', gen?.model === FREE && gen.reasoning === undefined && pinned(gen) && s.request?.reasoning === 'low', { state: s.request?.state, cost: s.request?.cost, request: gen })
  if (s.request?.state === 'completed') record('S16-C03', 'second free-router generation also reports cost 0', s.request.cost === 0, { cost: s.request.cost })

  // S16-C02 a named free model that accepts effort, chosen from the picker; the choice and effort persist across restart.
  const alternative = s.models.find((m) => m.free && m.reasoning && m.slug !== FREE) ?? s.models.find((m) => m.free && m.slug !== FREE)
  await openAiSettings()
  await picker().click(); await page.waitForSelector('.model-popover [cmdk-item]')
  await page.locator('.model-popover input[aria-label="Search models"]').fill(alternative.slug); await page.waitForTimeout(500)
  await page.locator('.model-popover [cmdk-item]').first().click(); await page.waitForTimeout(800)
  s = await status()
  record('S16-C02', 'choosing a model from the picker selects it', s.selectedModel === alternative.slug, { alternative: alternative.slug, reasoning: alternative.reasoning })
  const effortRow = await page.locator('.ai-provider .setting-row', { hasText: 'Reasoning' }).count()
  record('S16-C02', 'the Reasoning row is shown only for a model that accepts effort', effortRow === (alternative.reasoning ? 1 : 0), { effortRow })
  await shot('settings-ai-named-model')
  await app.close(); await launch(); await page.waitForSelector('[data-thread]')
  s = await status()
  for (let i = 0; i < 60 && s.modelState !== 'ready'; i++) { await page.waitForTimeout(500); s = await status() }
  log('05-after-restart.json', { provider: s.provider, selected: s.selectedModel, reasoning: s.reasoning, lastFour: s.providers.find((p) => p.provider === 'openrouter')?.lastFour, connection: s.connection })
  record('S16-C02', 'provider, model, effort and key persist across restart', s.provider === 'openrouter' && s.selectedModel === alternative.slug && s.reasoning === 'low' && s.providers.find((p) => p.provider === 'openrouter')?.lastFour === lastFour && s.connection === 'connected')
  // Dark captures of the same settings and picker. The window applies the theme it loaded at
  // startup (the Appearance control changes it live), so a saved theme needs a restart to show.
  await call('saveSettings', { ...restore.settings, theme: 'dark' })
  await app.close(); await launch(); await page.waitForSelector('[data-thread]')
  for (let i = 0; i < 60 && (await status()).modelState !== 'ready'; i++) await page.waitForTimeout(500)
  record('S16-C06', 'the saved dark theme is applied after restart', await page.evaluate(() => document.documentElement.dataset.theme === 'dark' || getComputedStyle(document.body).colorScheme === 'dark'))
  await openAiSettings(); await shot('settings-ai-dark')
  await picker().click(); await page.waitForSelector('.model-popover [cmdk-item]'); await page.waitForTimeout(400); await shot('model-picker-dark')
  await page.keyboard.press('Escape')
  await call('saveSettings', restore.settings)
  await app.close(); await launch(); await page.waitForSelector('[data-thread]')
  for (let i = 0; i < 60 && (await status()).modelState !== 'ready'; i++) await page.waitForTimeout(500)
  // Effort reaches a named model in OpenRouter's shape.
  await open(threadId); await summarize()
  s = await settle(); if (s.request?.state === 'completed') s = await waitCost()
  log('06-summary-named-model.json', brief(s))
  gen = (await generations()).at(-1)
  record('S16-C02', 'a named model that accepts effort receives reasoning {effort: low, exclude: true} with the pin', gen?.model === alternative.slug && (!alternative.reasoning || JSON.stringify(gen.reasoning) === JSON.stringify({ effort: 'low', exclude: true })) && pinned(gen), { request: gen, state: s.request?.state, cost: s.request?.cost, error: s.request?.error?.message })
  if (s.request?.state === 'completed') record('S16-C03', 'named free model generation reports cost 0', s.request.cost === 0, { model: alternative.slug, cost: s.request.cost })
  else record('note', `named free model ${alternative.slug} did not complete (free models are shared capacity); its request shape was still recorded`, true, { state: s.request?.state, error: s.request?.error?.message })
  await call('aiModel', { slug: FREE }); await call('aiReasoning', { effort: 'default' })
  // A usage/stop error from a real request blocks new requests until models are reloaded deliberately.
  await call('aiModels', {}); for (let i = 0; i < 80 && (await status()).modelState !== 'ready'; i++) await page.waitForTimeout(500)

  // S16-C04 provider faults (isolated, supplemental) on the real app: honest recovery, one host, pin intact.
  // On the free router a request that never started and failed with a retry-class fault is re-sent, at most
  // three attempts in total, with a visible notice and a `retry` trace row per re-send; a rate limit, quota,
  // pin miss or rejected key is never re-sent.
  const ATTEMPTS = 3
  const faults = [
    ['limit', 429, { error: { code: 429, message: 'isolated rate limit' } }, 'usage', /free-tier daily limit/, 1],
    ['quota', 402, { error: { code: 402, message: 'isolated insufficient credits' } }, 'usage', /no remaining credit/, 1],
    ['pin-miss', 404, { error: { code: 404, message: 'isolated no endpoints' } }, 'stop', /zero-price pin/, 1],
    ['overloaded', 503, { error: { code: 503, message: 'isolated overloaded' } }, 'retry', /overloaded/, ATTEMPTS],
    // A failure to reach the provider at all is reported once; only no_response, stalled and upstream 5xx are re-sent.
    ['network', null, null, 'retry', /Cannot reach/, 1],
    ['rejected-key', 401, { error: { code: 401, message: 'isolated invalid key' } }, 'setup', /rejected the API key/, 1]
  ]
  for (const [name, code, body, recovery, message, expected] of faults) {
    await app.evaluate((_electron, [code, body]) => {
      globalThis.__fault = (url, init) => (globalThis.__isGen(url)
        ? (code === null ? Promise.reject(new TypeError('fetch failed')) : Promise.resolve(new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } })))
        : globalThis.__fetch(url, init))
    }, [code, body])
    const before = (await generations()).length, traceBefore = trace().length
    await generateSummary(threadId)
    const notices = new Set()
    for (let i = 0; i < 450; i++) { s = await status(); if (s.notice && /attempt \d+ of \d+/.test(s.notice)) notices.add(s.notice); if (!s.request || s.request.state !== 'streaming') break; await page.waitForTimeout(400) }
    await page.waitForTimeout(500)
    const after = await generations()
    const attempts = after.length - before
    const resent = trace().slice(traceBefore).filter((e) => e.operation === 'retry')
    const current = s.request?.error ?? s.error
    log(`07-fault-${name}.json`, { request: brief(s), error: s.error, connection: s.connection, attempts, resent, notices: [...notices], last: after.at(-1) })
    record('S16-C04', `${name}: fails with ${recovery} recovery and an honest message; same provider, pin intact, ${expected === 1 ? 'never re-sent' : `re-sent to at most ${expected} attempts with retry trace rows`}`, s.request?.state === 'failed' && current?.recovery === recovery && message.test(current.message) && attempts === expected && after.slice(-attempts).every((r) => r.host === 'openrouter.ai' && pinned(r)) && resent.length === expected - 1 && resent.every((e) => e.model === FREE) && !KEY_SHAPE.test(JSON.stringify(s)), { recovery: current?.recovery, message: current?.message, attempts, resent: resent.length, notices: [...notices] })
    if (name === 'limit') { await open(threadId); await page.waitForTimeout(300); await shot('fault-limit') }
    await app.evaluate(() => { globalThis.__fault = undefined })
    if (name === 'rejected-key') {
      record('S16-C04', 'a rejected key turns the connection into reconnect while the stored key stays (last four unchanged) and the reader asks to open AI settings', s.connection === 'reconnect' && s.providers.find((p) => p.provider === 'openrouter')?.lastFour === lastFour && (await page.getByRole('button', { name: 'Open AI settings' }).count()) > 0, { connection: s.connection })
      await openAiSettings(); await shot('settings-ai-rejected')
      record('S16-C06', 'settings show the rejected-key state with the key field ready for a new key and no model row', (await page.locator('.ai-provider').innerText()).includes('Rejected by the provider') && (await page.locator('.ai-provider input[type="password"]').count()) === 1 && (await picker().count()) === 0)
      // The UI's recovery is a new key (Verify and save). The isolated fault never revoked the stored
      // key, so a deliberate model reload through the bridge shows the connection recovering once the
      // provider accepts the key again; a real revocation needs the new key.
      await call('aiModels', {})
      for (let i = 0; i < 80 && (await status()).modelState !== 'ready'; i++) await page.waitForTimeout(500)
      s = await status()
      record('S16-C02', 'once the provider accepts the stored key again (deliberate model reload), the connection recovers (supplemental)', s.connection === 'connected' && s.modelState === 'ready' && s.error === null, { connection: s.connection, modelState: s.modelState })
    } else if (recovery === 'usage' || recovery === 'stop') {
      // Usage and stop errors block new requests until the model list is reloaded deliberately.
      await call('aiModels', {})
      for (let i = 0; i < 80 && (await status()).modelState !== 'ready'; i++) await page.waitForTimeout(500)
    }
  }
  // A stream that ends after text arrived is interrupted once, never re-sent, and applies nothing.
  await app.evaluate(() => {
    globalThis.__fault = (url, init) => (globalThis.__isGen(url)
      ? Promise.resolve(new Response('data: {"id":"gen-isolated-partial","choices":[{"delta":{"content":"Partial text "}}]}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }))
      : globalThis.__fetch(url, init))
  })
  {
    const cachedNow = await call('aiSummary', { accountId, threadId })
    const before = (await generations()).length, traceBefore = trace().length
    await generateSummary(threadId)
    s = await settle(); await page.waitForTimeout(500)
    const attempts = (await generations()).length - before
    const resent = trace().slice(traceBefore).filter((e) => e.operation === 'retry')
    log('07-fault-partial-stream.json', { request: brief(s), attempts, resent })
    record('S16-C04', 'a stream that ends after text arrived is interrupted once, never re-sent, and the cached summary is unchanged', s.request?.state === 'interrupted' && attempts === 1 && resent.length === 0 && ((await call('aiSummary', { accountId, threadId }))?.text ?? null) === (cachedNow?.text ?? null), { state: s.request?.state, attempts, text: s.request?.text })
    await app.evaluate(() => { globalThis.__fault = undefined })
  }
  // A stream that floods non-text chunks past the byte cap is a retry-class fault; on the free router it
  // is re-sent (at most three attempts) and then fails honestly, with no text applied.
  await app.evaluate(() => {
    globalThis.__fault = (url, init) => {
      if (!globalThis.__isGen(url)) return globalThis.__fetch(url, init)
      const chunk = new TextEncoder().encode('data: {"id":"gen-isolated-flood","choices":[{"delta":{"reasoning":"' + 'x'.repeat(4000) + '"}}]}\n\n')
      let sent = 0
      const body = new ReadableStream({ pull(controller) { if (sent > 9 * 1048576) { controller.close(); return } controller.enqueue(chunk); sent += chunk.byteLength } })
      return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    }
  })
  {
    const before = (await generations()).length, traceBefore = trace().length
    await generateSummary(threadId)
    s = await settle(); await page.waitForTimeout(500)
    const attempts = (await generations()).length - before
    const resent = trace().slice(traceBefore).filter((e) => e.operation === 'retry')
    const current = s.request?.error ?? s.error
    log('07-fault-flood.json', { request: brief(s), error: s.error, attempts, resent })
    record('S16-C04', 'a stream that floods past the byte cap without text is a retry-class fault, re-sent to at most three attempts, then fails honestly with no text', s.request?.state === 'failed' && current?.recovery === 'retry' && /too much data/.test(current?.message ?? '') && attempts === ATTEMPTS && resent.length === ATTEMPTS - 1 && !s.request?.text, { attempts, resent: resent.length, message: current?.message, state: s.request?.state })
    await app.evaluate(() => { globalThis.__fault = undefined })
  }
  await closeOverlays()

  // S16-C04 the key is absent from the provider trace, every status seen, the renderer and the spy.
  const traceText = readFileSync(join(cache, 'ai-provider-trace.jsonl'), 'utf8')
  const dom = await page.evaluate(() => document.documentElement.outerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage))
  const spy = JSON.stringify(await requests())
  const allStatuses = JSON.stringify(statuses)
  record('S16-C04', 'no key-shaped value in the provider trace, any AI status, the renderer document or the request spy', !KEY_SHAPE.test(traceText) && !KEY_SHAPE.test(allStatuses) && !KEY_SHAPE.test(dom) && !KEY_SHAPE.test(spy) && !/Bearer\s/i.test(traceText + allStatuses + dom) && !allStatuses.includes('"key"'), { traceLines: traceText.split('\n').filter(Boolean).length })
  // Only this run's trace entries: the file accumulates across runs on the same cache copy.
  const events = trace().filter((e) => e.at >= started)
  const costs = events.filter((e) => e.operation === 'cost' && typeof e.cost === 'number')
  const terminals = events.filter((e) => e.operation === 'terminal' && e.state === 'completed')
  record('S16-C03', 'every completed generation in the trace has a cost record of 0 (read after completion)', terminals.length >= 1 && terminals.every((t) => costs.some((c) => c.responseId === t.responseId && c.cost === 0)) && costs.every((e) => e.cost === 0), { completed: terminals.length, costs: costs.map((e) => e.cost), unavailable: events.filter((e) => e.operation === 'cost' && e.state === 'unavailable').length })
  record('S16-C04', 'trace entries hold only provider, operation, status, ids, model, state, cost, first-delta time and attempt', events.every((e) => Object.keys(e).every((k) => ['at', 'provider', 'operation', 'status', 'requestId', 'code', 'param', 'state', 'model', 'responseId', 'cost', 'firstDeltaMs', 'attempt'].includes(k))), { keys: [...new Set(events.flatMap((e) => Object.keys(e)))] })

  // Restored choice persists across one more restart.
  await app.close(); await launch(); await page.waitForSelector('[data-thread]')
  s = await status()
  for (let i = 0; i < 60 && s.modelState !== 'ready'; i++) { await page.waitForTimeout(500); s = await status() }
  record('S16-C02', 'the restored free-router choice and Default effort persist across restart', s.selectedModel === FREE && s.reasoning === 'default' && s.connection === 'connected')
  record('cleanup', 'no send and no new draft from this run', (await call('sends', { accountId })).length === baselineSends && (await call('drafts', { accountId })).every((d) => baselineDrafts.has(d.id)))
  await app.close()

  // S16-C06 the no-key state, in an empty private profile so the owner's key record is untouched.
  const empty = mkdtempSync(join(tmpdir(), 'volplane-ai-off-'))
  try {
    await launch({ VOLPLANE_USER_DATA: empty, VOLPLANE_TEST_CACHE_DIRECTORY: '' })
    await page.waitForTimeout(1500)
    const offStatus = await call('aiStatus', {})
    record('S16-C06', 'an empty profile has no provider key and reports disconnected', offStatus.connection === 'disconnected' && offStatus.providers.every((p) => !p.configured))
    await shot('empty-profile')
    const opened = await page.keyboard.press('Meta+,').then(() => page.waitForSelector('.settings-nav', { timeout: 10000 })).then(() => true, () => false)
    if (opened) {
      await page.locator('.settings-nav').getByRole('button', { name: 'AI', exact: true }).click(); await page.waitForSelector('.ai-provider'); await page.waitForTimeout(400)
      record('S16-C06', 'the no-key settings state shows the provider control, the key field and no model row, note or consent', (await page.locator('.ai-provider .segmented button[aria-pressed]').count()) === 4 && (await page.locator('.ai-provider input[type="password"]').count()) === 1 && (await picker().count()) === 0 && (await page.locator('.ai-consent').count()) === 0 && (await page.locator('.ai-provider').innerText()).includes('No OpenAI key on this Mac'))
      await shot('settings-ai-no-key')
      await page.locator('.ai-provider .segmented button[aria-pressed]', { hasText: 'OpenRouter' }).click(); await page.waitForTimeout(300)
      await shot('settings-ai-no-key-openrouter')
    } else record('note', 'Settings cannot open before Gmail is connected in an empty profile; the no-key settings capture is not available this way', true)
    await app.close()
  } finally { rmSync(empty, { recursive: true, force: true }) }
} catch (error) {
  if (!error?.skipped) record('run', 'completed without an exception', false, { error: String(error).slice(0, 300) })
  else console.log(String(error.message))
} finally {
  try {
    if (app && restore.model) {
      await app.evaluate(() => { globalThis.__fault = undefined }).catch(() => {})
      await call('aiModel', { slug: restore.model }).catch(() => null)
      await call('aiReasoning', { effort: restore.reasoning }).catch(() => null)
      await call('saveSettings', restore.settings).catch(() => null)
    }
  } catch {}
  log('ai-byok-check.json', { marker, at: new Date().toISOString(), results })
  await app?.close().catch(() => {})
}
const failed = results.filter((r) => !r.ok).length
console.log(`${results.length - failed}/${results.length} passed`)
process.exit(failed ? 1 : 0)

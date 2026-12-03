// Live check of Volplane AI's tools and cards on the packaged app, a private profile copy and the
// owner's OpenRouter key on the zero-price free router. Nothing is spent and nothing is approved
// unless main's stored proposal is exactly the allowed one:
//   read     a Gmail search through the tools (and whether the free router routes to a model that calls them)
//   send     one send card to the verified counterpart with an opaque marker, sent by clicking Send
//   archive  one GLN-/GLT-/GLR- test conversation archived from a card and undone
//   remind   one reminder on such a conversation set from a card and cancelled
// node tests/live/ai-agent-check.mjs <private-evidence-dir> <marker> [phases...]
// Env: VOLPLANE_USER_DATA and VOLPLANE_TEST_CACHE_DIRECTORY set to the same owner-only profile copy,
// ELECTRON_RUN_AS_NODE unset. Logs states, counts and IDs only; never mail text, prompts or the key.
import { _electron as electron } from '@playwright/test'
import { chmodSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [out, marker, ...phases] = process.argv.slice(2)
const profile = process.env.VOLPLANE_USER_DATA
const EXE = 'release/mac-arm64/Volplane.app/Contents/MacOS/Volplane'
// The connected development mailbox's address (CLAUDE.local.md); never committed.
const FROM = process.env.VOLPLANE_DEV_ADDRESS
if (!FROM) throw new Error('Set VOLPLANE_DEV_ADDRESS to the connected development mailbox.')
const TO = 'g.egesuren@gmail.com'
const TEST_SUBJECT = /^GL[NTR]-/
const results = []
const record = (phase, check, ok, detail = {}) => {
  results.push({ phase, check, ok: !!ok, ...detail })
  console.log(ok ? 'PASS' : 'FAIL', phase, check, JSON.stringify(detail).slice(0, 300))
}
let app,
  page,
  accountId,
  step = 0
const shot = async (name) => {
  const path = join(out, `${String(++step).padStart(2, '0')}-${name}.png`)
  await page.screenshot({ path })
  chmodSync(path, 0o600)
}
const call = (method, input) => page.evaluate(([m, i]) => window.volplane[m](i), [method, input])
const trace = () =>
  readFileSync(join(profile, 'ai-provider-trace.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))

async function launch() {
  app = await electron.launch({ executablePath: EXE, args: [], env: { ...process.env } })
  page = await app.firstWindow()
  await page.waitForFunction(() => !!window.volplane)
  await page.waitForSelector('[data-thread]', { timeout: 60000 })
  await app.evaluate(({ app }) => app.focus({ steal: true }))
}
// The free router, free, with mail sharing allowed; otherwise nothing is asked.
async function ready() {
  let s = await call('aiStatus', {})
  for (let i = 0; i < 60 && s.modelState !== 'ready'; i++) {
    await page.waitForTimeout(500)
    s = await call('aiStatus', {})
  }
  const model = s.models.find((value) => value.slug === s.selectedModel)
  const ok =
    s.provider === 'openrouter' &&
    s.selectedModel === 'openrouter/free' &&
    model?.free === true &&
    s.connection === 'connected'
  record('precondition', 'the free router is selected and free', ok, {
    provider: s.provider,
    selected: s.selectedModel,
    free: model?.free
  })
  if (!ok) throw new Error('Not on the free router; stopped before any AI request.')
}
async function askPanel() {
  if (!(await page.locator('aside.ask-panel[data-state="open"]').count())) {
    await page.locator('[data-thread]').first().focus()
    await page.keyboard.press('Meta+j')
    await page.waitForSelector('aside.ask-panel[data-state="open"]')
  }
  const fresh = page.getByRole('button', { name: 'New chat' })
  if (await fresh.isEnabled()) await fresh.click()
}
// Asks in the panel and waits for the answer; returns the request as main finished it.
async function ask(question) {
  await askPanel()
  const before = (await call('aiStatus', {})).request?.id
  const field = page.getByRole('textbox', { name: 'Ask AI' })
  await field.fill(question)
  await field.press('Enter')
  const start = Date.now()
  for (;;) {
    const s = await call('aiStatus', {})
    if (
      s.request &&
      s.request.id !== before &&
      s.request.task === 'ask' &&
      s.request.state !== 'streaming'
    )
      return s.request
    if (Date.now() - start > 900000) throw new Error('No answer within 15 minutes.')
    await page.waitForTimeout(500)
  }
}
const cards = (request) => (request.events ?? []).filter((event) => event.type === 'proposal')
const tools = (request) => (request.events ?? []).filter((event) => event.type === 'tool')
// The stored chat's view of a card, which is what the panel draws.
async function storedCard(request, id) {
  const chat = await call('aiChat', { accountId, id: null })
  const turn = chat?.turns.find((value) => value.request.id === request.id)
  return {
    chat: chat?.id,
    card: turn?.request.events?.find((event) => event.type === 'proposal' && event.id === id)
  }
}
const cardElement = (id) => page.locator(`[data-card="${id}"]`)
// Asks until the answer carries one card that passes `allowed`, or gives up after three answers.
async function askForCard(phase, question, allowed) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const request = await ask(question)
    const found = cards(request)
    record(phase, `answer ${attempt}`, true, {
      state: request.state,
      tools: request.tools,
      toolLines: tools(request).map((event) => ({ tool: event.tool, state: event.state })),
      cards: found.map((event) => ({ kind: event.proposal.kind, tool: event.tool }))
    })
    const card =
      request.state === 'completed' ? found.find((event) => allowed(event.proposal)) : null
    if (card) return { request, card }
  }
  return { request: null, card: null }
}
async function waitFor(check, timeout = 120000) {
  const start = Date.now()
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() - start > timeout) return null
    await page.waitForTimeout(700)
  }
}

async function read() {
  const request = await ask('Search Gmail for GLN-58e2 and tell me what those messages are.')
  const lines = tools(request)
  record(
    'read',
    'the answer completed after tool calls, shown as quiet lines',
    request.state === 'completed' && lines.length > 0,
    {
      state: request.state,
      tools: request.tools,
      lines: lines.map((event) => ({
        tool: event.tool,
        state: event.state,
        label: event.label.replace(/".*"/, '"…"')
      })),
      toolSources: request.source?.messages.filter((value) => value.reason === 'tool').length,
      cited: request.citations?.cited.length
    }
  )
  await shot('read-answer')
  const rounds = trace().filter((row) => row.operation === 'round')
  record(
    'read',
    'the free router routed to models that called tools',
    rounds.some((row) => row.tools && row.calls > 0),
    {
      rounds: rounds.map((row) => ({
        round: row.round,
        calls: row.calls,
        tools: row.tools,
        routed: row.routed
      }))
    }
  )
}

async function send() {
  const identities = await call('identities', { accountId })
  record(
    'send',
    'Gmail lists the From address as the primary identity',
    identities.some((value) => value.email === FROM && value.primary),
    {
      identities: identities.map((value) => value.email)
    }
  )
  const allowed = (proposal) =>
    proposal.kind === 'message' &&
    proposal.intent === 'send' &&
    proposal.mode === 'new' &&
    proposal.from === FROM &&
    proposal.to.length === 1 &&
    proposal.to[0].address.toLowerCase() === TO &&
    !proposal.cc.length &&
    !proposal.bcc.length &&
    !proposal.attachments.length &&
    proposal.body.includes(marker)
  const { request, card } = await askForCard(
    'send',
    `Can you send a message to ${TO} and write 'Hi ${marker}'`,
    allowed
  )
  record(
    'send',
    'a send card for the counterpart only, From the connected address, with the marker',
    !!card
  )
  if (!card) return
  const stored = await storedCard(request, card.id)
  record(
    'send',
    'the stored card matches and waits',
    stored.card?.state === 'pending' && allowed(stored.card.proposal),
    { state: stored.card?.state }
  )
  const element = cardElement(card.id)
  await element.scrollIntoViewIfNeeded()
  await shot('send-card')
  const sendsBefore = (await call('sends', { accountId })).length
  await element.getByRole('button', { name: /^Send/ }).click()
  const approved = await waitFor(async () => {
    const now = await storedCard(request, card.id)
    return now.card && now.card.state !== 'approving' && now.card.state !== 'pending'
      ? now.card
      : null
  })
  record(
    'send',
    'clicking Send approved the card once and queued one send',
    approved?.state === 'approved' && !!approved.outcome?.sendId,
    {
      state: approved?.state,
      message: approved?.outcome?.message
    }
  )
  await shot('send-delay')
  const delivered = await waitFor(async () => {
    const list = await call('sends', { accountId })
    const value = list.find((item) => item.id === approved?.outcome?.sendId)
    // "Uncertain" is also the state while the send owner verifies Sent; wait for its verdict.
    return value &&
      (['accepted', 'failed', 'cancelled'].includes(value.state) ||
        (value.state === 'uncertain' && !/Verifying/.test(value.error ?? '')))
      ? value
      : null
  }, 120000)
  record(
    'send',
    'the send owner sent it after its Undo delay and Gmail accepted it',
    delivered?.state === 'accepted',
    {
      state: delivered?.state,
      to: delivered?.to,
      sendsBefore,
      sendsAfter: (await call('sends', { accountId })).length
    }
  )
  await shot('send-sent')
  // A second approval, from main directly as a second window would, sends nothing more.
  const again = await call('aiDecide', {
    accountId,
    chat: stored.chat,
    turn: request.id,
    proposal: card.id,
    decision: 'approve'
  })
  const count = (await call('sends', { accountId })).filter(
    (item) => item.draftId === approved?.outcome?.draftId
  ).length
  record(
    'send',
    'approving the same card again sends nothing',
    again.state === 'approved' && count === 1,
    { count }
  )
}

// Checks a send this run left uncertain (the app closed while it verified Sent) against Gmail's
// Sent mail. A check, never a resend.
async function reconcile() {
  const list = await call('sends', { accountId })
  const open = list.filter(
    (value) => value.state === 'uncertain' && value.createdAt > Date.now() - 6 * 3600000
  )
  record('reconcile', 'one uncertain send from this run', open.length === 1, { count: open.length })
  if (open.length !== 1) return
  const checked = await call('reconcileSend', { accountId, id: open[0].id })
  record('reconcile', 'Gmail Sent confirms it was sent once', checked.state === 'accepted', {
    state: checked.state,
    confirmation: checked.confirmation,
    matches: checked.matchingMessageIds.length
  })
}

async function archive() {
  const rows = (await call('snapshot', {})).rows
  const target = rows.find((row) => TEST_SUBJECT.test(row.subject))
  record('archive', 'a GLN-/GLT-/GLR- test conversation is in the inbox', !!target, {
    subject: target?.subject.slice(0, 12)
  })
  if (!target) return
  const allowed = (proposal) =>
    proposal.kind === 'mailbox' &&
    proposal.action === 'archive' &&
    proposal.threads.length === 1 &&
    proposal.threads[0].id === target.id &&
    TEST_SUBJECT.test(proposal.threads[0].subject)
  const { request, card } = await askForCard(
    'archive',
    `Archive the conversation with the subject "${target.subject}". Only that one.`,
    allowed
  )
  record('archive', 'a card to archive exactly that conversation', !!card)
  if (!card) return
  const element = cardElement(card.id)
  await element.scrollIntoViewIfNeeded()
  await shot('archive-card')
  await element.getByRole('button', { name: /^Archive/ }).click()
  const approved = await waitFor(async () => {
    const now = await storedCard(request, card.id)
    return now.card?.state === 'approved' || now.card?.state === 'failed' ? now.card : null
  })
  const gone = await waitFor(
    async () => !(await call('snapshot', {})).rows.some((row) => row.id === target.id),
    60000
  )
  record(
    'archive',
    'approving archived it through the operation journal',
    approved?.state === 'approved' && approved.outcome?.operations?.length === 1 && !!gone,
    {
      state: approved?.state,
      operations: approved?.outcome?.operations?.length
    }
  )
  await shot('archive-done')
  await element.getByRole('button', { name: 'Undo' }).click()
  const undone = await waitFor(
    async () => (await storedCard(request, card.id)).card?.state === 'undone'
  )
  const back = await waitFor(
    async () => (await call('snapshot', {})).rows.some((row) => row.id === target.id),
    60000
  )
  record('archive', 'one Undo put it back in the inbox', !!undone && !!back)
  await shot('archive-undone')
}

async function remind() {
  const rows = (await call('snapshot', {})).rows
  const target = rows.find((row) => TEST_SUBJECT.test(row.subject))
  if (!target) return record('remind', 'a test conversation is in the inbox', false)
  const allowed = (proposal) =>
    proposal.kind === 'reminder' && proposal.threadId === target.id && proposal.dueAt > Date.now()
  const { request, card } = await askForCard(
    'remind',
    `Remind me about the conversation "${target.subject}" tomorrow at 09:00.`,
    allowed
  )
  record('remind', 'a reminder card for that conversation', !!card, {
    condition: card?.proposal.condition
  })
  if (!card) return
  const element = cardElement(card.id)
  await element.scrollIntoViewIfNeeded()
  await shot('remind-card')
  const before = (await call('schedules', { accountId })).length
  await element.getByRole('button', { name: /^Set reminder/ }).click()
  const approved = await waitFor(async () => {
    const now = await storedCard(request, card.id)
    return now.card?.state === 'approved' || now.card?.state === 'failed' ? now.card : null
  })
  const timer = (await call('schedules', { accountId })).find(
    (value) => value.id === approved?.outcome?.schedule?.id
  )
  record(
    'remind',
    'approving set one reminder through the schedules owner',
    approved?.state === 'approved' && timer?.kind === 'reminder' && timer.threadId === target.id,
    {
      state: approved?.state,
      timer: timer?.state,
      before
    }
  )
  await element.getByRole('button', { name: 'Undo' }).click()
  const cancelled = await waitFor(async () => {
    const value = (await call('schedules', { accountId })).find((item) => item.id === timer?.id)
    return value?.state === 'cancelled' ? value : null
  })
  record(
    'remind',
    'Undo cancelled the reminder',
    !!cancelled && (await storedCard(request, card.id)).card?.state === 'undone'
  )
  await shot('remind-undone')
}

try {
  if (!out || !marker || !profile || !process.env.VOLPLANE_TEST_CACHE_DIRECTORY)
    throw new Error('Usage: see the header.')
  await launch()
  const mail = (await call('snapshot', {})).status
  accountId = mail.account.id
  record(
    'precondition',
    'the profile copy is connected as the development mailbox',
    mail.connection === 'connected' && mail.account.email === FROM,
    {
      connection: mail.connection
    }
  )
  if (mail.account.email !== FROM) throw new Error('Wrong mailbox; stopped.')
  await ready()
  for (const phase of phases.length ? phases : ['read', 'send', 'archive', 'remind'])
    await { read, send, reconcile, archive, remind }[phase]()
  // Both themes of the panel with its cards.
  await page.evaluate(() => (document.documentElement.dataset.theme = 'dark'))
  await page.waitForTimeout(600)
  await shot('panel-dark')
} catch (error) {
  record('error', String(error?.message ?? error).slice(0, 300), false)
} finally {
  writeFileSync(join(out, 'results.json'), JSON.stringify(results, null, 2), { mode: 0o600 })
  await app?.close().catch(() => {})
  console.log(
    `${results.filter((row) => row.ok).length}/${results.length} passed; files: ${readdirSync(out).length}`
  )
}

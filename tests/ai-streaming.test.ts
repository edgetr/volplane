import { sharedKeys } from './ai-bridge-stub'
// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AiService } from '../src/main/ai/service'
import { STREAM_PACING } from '../src/main/ai/sse'
import type { AiKeyStore, AiVault } from '../src/main/ai/keys'
import type { AiFetch } from '../src/main/ai/errors'
import type { MailRepository } from '../src/data/repository'
import { withAiStore } from './ai-store-stub'
import type { AiSource, AiStatus } from '../src/shared/ai'

// Progress while a request streams: reasoning per provider, the watchdogs that reasoning keeps
// alive, and how often status reaches the windows. Provider streams are synthetic SSE.
const source: AiSource = {
  accountId: 'isolated-account',
  threadId: 'isolated-thread',
  revision: 'a'.repeat(64),
  messageIds: ['isolated-source'],
  messages: [{ id: 'isolated-source', threadId: 'isolated-thread', from: '', subject: '', date: 0 }],
  subject: '',
  context: null
}
const KEYS = {
  openrouter: 'sk-or-isolated-secret-key-value-1234',
  anthropic: 'sk-ant-isolated-secret-key-value-5678',
  openai: 'sk-isolated-secret-key-value-9012'
} as const
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const catalogs = {
  openrouter: { data: [{ id: 'free/model:free', name: 'Free', pricing: { prompt: '0', completion: '0' } }] },
  anthropic: { data: [{ id: 'claude-isolated', display_name: 'Claude Isolated', created_at: '2026-01-01T00:00:00Z' }] },
  openai: { data: [{ id: 'gpt-6-astra', created: 1 }] }
}
// A stream the test writes to: each entry is an SSE event or a pause.
type Step = string | { wait: number }
const scripted = (steps: Step[]) =>
  new Response(
    new ReadableStream<Uint8Array>({
      async start(controller) {
        const encode = (text: string) => controller.enqueue(new TextEncoder().encode(text))
        for (const step of steps) {
          if (typeof step === 'string') encode(`data: ${step}\n\n`)
          else await new Promise((resolve) => setTimeout(resolve, step.wait))
        }
        // Left open: only the provider's terminal event ends a stream.
      }
    }),
    { headers: { 'Content-Type': 'text/event-stream' } }
  )
async function harness(
  provider: keyof typeof KEYS,
  streams: (signal?: AbortSignal) => Response,
  model?: string
) {
  let vault: AiVault = {
    provider: null,
    keys: { openai: null, anthropic: null, openrouter: null },
    mailConsent: { openai: false, anthropic: false, openrouter: false }
  }
  const store = sharedKeys({
    vault: () => vault,
    key: (name: keyof AiVault['keys']) => vault.keys[name],
    states: () =>
      (['openai', 'anthropic', 'openrouter'] as const).map((name) => ({
        provider: name,
        configured: !!vault.keys[name],
        lastFour: vault.keys[name]?.lastFour ?? null,
        verifiedAt: vault.keys[name]?.verifiedAt ?? null
      })),
    update: async (change: (value: AiVault) => AiVault) => {
      vault = change(vault)
    }
  }) as unknown as AiKeyStore
  const request = vi.fn(async (url: Parameters<AiFetch>[0], init?: Parameters<AiFetch>[1]) => {
    const route = String(url)
    if (route.endsWith('/key')) return json({ data: {} })
    if (/\/models(\?limit=100)?$/.test(route)) return json(catalogs[provider])
    if (route.includes('/generation?id=')) return json({ data: { total_cost: 0 } })
    return streams(init?.signal ?? undefined)
  }) as unknown as AiFetch
  const statuses: AiStatus[] = []
  const service = new AiService(
    store,
    withAiStore({ account: () => ({ id: 'isolated-account' }) } as unknown as MailRepository),
    // Status objects are sent over IPC as copies; keep one per push.
    (status) => statuses.push(structuredClone(status)),
    async () => {},
    request
  )
  vi.spyOn(service, 'source').mockReturnValue({ source, text: 'isolated mail' })
  await service.setKey(provider, KEYS[provider])
  if (model) await service.model(model)
  return { service, statuses }
}
const settle = async (service: AiService, limit = 3000) => {
  const until = Date.now() + limit
  while (service.status().request?.state === 'streaming' && Date.now() < until)
    await new Promise((resolve) => setTimeout(resolve, 10))
  return service.status().request!
}
const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
  JSON.stringify({ id: 'gen-1', choices: [{ delta, finish_reason: finish }] })

const T0 = 1_800_000_000_000
const saved = { ...STREAM_PACING }
beforeEach(() => Object.assign(STREAM_PACING, { start: 60, idle: 60, thinking: 400 }))
afterEach(() => Object.assign(STREAM_PACING, saved))

it('OpenRouter reasoning shows as progress while the model thinks and never joins the answer or the cache', async () => {
  const { service, statuses } = await harness('openrouter', () =>
    scripted([
      chunk({ role: 'assistant', content: '', reasoning: 'Reading the ' }),
      { wait: 30 },
      chunk({ content: '', reasoning: 'thread.' }),
      { wait: 30 },
      chunk({ content: '', reasoning_details: [{ type: 'reasoning.text', text: ' Dates first.' }] }),
      chunk({ content: '', reasoning_details: [{ type: 'reasoning.encrypted', data: 'opaque' }] }),
      { wait: 30 },
      chunk({ content: '- **Moved** to Friday [m:isolated-source]' }),
      chunk({}, 'stop'),
      '[DONE]'
    ])
  )
  service.generate({ source, task: 'summary', prompt: '' })
  const done = await settle(service)
  expect(done).toMatchObject({ state: 'completed', text: '- **Moved** to Friday [m:isolated-source]' })
  expect(done.thinking).toBe('Reading the thread. Dates first.')
  expect(done.thinkingStartedAt).toBeGreaterThanOrEqual(done.startedAt)
  expect(done.thinkingEndedAt).toBeGreaterThanOrEqual(done.thinkingStartedAt!)
  // While it thought, the windows saw the reasoning and no answer text.
  const thinking = statuses.map((status) => status.request).filter((request) => request?.thinking && !request.text)
  expect(thinking.length).toBeGreaterThan(0)
  expect(thinking.every((request) => request!.thinkingEndedAt === undefined)).toBe(true)
  // The cached summary is the answer only.
  const cached = service.summary({ accountId: source.accountId, threadId: source.threadId! })
  expect(cached?.text).toBe(done.text)
  // One completion time on both, so the window can tell this request wrote the cached summary.
  expect(cached?.completedAt).toBe(done.completedAt)
  await service.stop()
})

it('an OpenAI reasoning item marks thinking without text and may stay silent longer than the idle watchdog', async () => {
  const run = async (silence: number) => {
    const { service } = await harness('openai', () =>
      scripted([
        '{"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}',
        '{"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning","id":"rs_1"}}',
        { wait: silence },
        '{"type":"response.output_item.done","output_index":0,"item":{"type":"reasoning","id":"rs_1"}}',
        '{"type":"response.output_text.delta","delta":"Done"}',
        '{"type":"response.completed","response":{"id":"resp_1","status":"completed"}}'
      ])
    )
    service.generate({ source, task: 'summary', prompt: 'isolated' })
    const done = await settle(service)
    await service.stop()
    return done
  }
  // Longer than `idle` (60) but within `thinking` (400): the model is working, not stalled.
  expect(await run(150)).toMatchObject({ state: 'completed', text: 'Done', thinking: '' })
  // Past the thinking allowance the stream is stalled.
  expect(await run(600)).toMatchObject({ state: 'failed', error: { code: 'stalled', recovery: 'retry' } })
})

// A provider stream the test feeds one event at a time; a cancel ends it, as it does for fetch.
const wire = () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const response = (signal?: AbortSignal) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start: (value) => {
          controller = value
          signal?.addEventListener('abort', () => value.error(signal.reason))
        }
      }),
      { headers: { 'Content-Type': 'text/event-stream' } }
    )
  const send = (delta: Record<string, unknown>, finish: string | null = null) =>
    controller.enqueue(new TextEncoder().encode(`data: ${chunk(delta, finish)}\n\n`))
  return { response, send, end: () => controller.close() }
}

it('progress reaches the windows at most ten times a second; first text and the end go at once', async () => {
  const stream = wire()
  const { service, statuses } = await harness('openrouter', stream.response, 'free/model:free')
  vi.useFakeTimers({ now: T0 })
  Object.assign(STREAM_PACING, { start: 5000, idle: 5000 })
  try {
    service.generate({ source, task: 'summary', prompt: 'isolated' })
    await vi.advanceTimersByTimeAsync(40)
    const before = statuses.length
    const pushes = () => statuses.slice(before)
    // The first text goes out without waiting out the throttle window.
    stream.send({ content: 'x' })
    await vi.advanceTimersByTimeAsync(0)
    expect(pushes().map((status) => status.request?.text)).toEqual(['x'])
    // Text inside the window waits for one trailing update 100 ms after the last push.
    await vi.advanceTimersByTimeAsync(10)
    stream.send({ content: 'y' })
    await vi.advanceTimersByTimeAsync(50)
    stream.send({ content: 'z' })
    await vi.advanceTimersByTimeAsync(39)
    expect(pushes()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(pushes().map((status) => status.request?.text)).toEqual(['x', 'xyz'])
    // Completion is pushed at once, ahead of a trailing update still pending, which never follows.
    await vi.advanceTimersByTimeAsync(10)
    stream.send({ content: '!' })
    stream.send({}, 'stop')
    stream.end()
    await vi.advanceTimersByTimeAsync(0)
    expect(pushes().at(-1)?.request).toMatchObject({ state: 'completed', text: 'xyz!' })
    const settled = pushes().length
    await vi.advanceTimersByTimeAsync(1000)
    expect(pushes()).toHaveLength(settled)
    expect(pushes().filter((status) => status.request?.state === 'streaming')).toHaveLength(2)
  } finally {
    await service.stop()
    vi.useRealTimers()
  }
})

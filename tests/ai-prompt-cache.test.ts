// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { streamAnthropic } from '../src/main/ai/anthropic'
import { streamOpenRouter } from '../src/main/ai/openrouter'
import { observeAiRequests, type AiFetch, type AiTrace } from '../src/main/ai/errors'
import type { AiTurn, ToolRequest } from '../src/main/ai/sse'

// Prompt caching on Claude: where the breakpoints sit, that there are never more than four, and
// that consecutive requests repeat the cached prefix byte for byte. Streams are synthetic SSE.
const sse = (events: string[]) =>
  new Response(events.map((event) => `data: ${event}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' }
  })
const EPHEMERAL = { type: 'ephemeral' }
const tools = (choice: ToolRequest['choice']): ToolRequest => ({
  specs: [
    { name: 'search_mail', description: 'Search.', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
    { name: 'read_thread', description: 'Read.', parameters: { type: 'object', properties: { id: { type: 'string' } } } }
  ],
  choice
})
function capture(events: () => string[]) {
  const bodies: Record<string, unknown>[] = []
  const raw: string[] = []
  const request = vi.fn(async (_url: Parameters<AiFetch>[0], init?: RequestInit) => {
    raw.push(String(init?.body))
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    return sse(events())
  }) as unknown as AiFetch
  return { bodies, raw, request }
}
const output = () => ({ text: vi.fn(), reasoning: vi.fn(), tool: vi.fn() })
const signal = () => new AbortController().signal
const answered = () => [
  '{"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":3,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":1}}}',
  '{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
  '{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Friday."}}',
  '{"type":"content_block_stop","index":0}',
  '{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}',
  '{"type":"message_stop"}'
]
const searched = () => [
  '{"type":"message_start","message":{"id":"msg_2"}}',
  '{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
  '{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-1"}}',
  '{"type":"content_block_stop","index":0}',
  '{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"search_mail","input":{}}}',
  '{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":\\"invoice\\"}"}}',
  '{"type":"content_block_stop","index":1}',
  '{"type":"message_delta","delta":{"stop_reason":"tool_use"}}',
  '{"type":"message_stop"}'
]
// Every cache_control marker in a request body, by its JSON path.
function breakpoints(value: unknown, path = ''): string[] {
  if (!value || typeof value !== 'object') return []
  if (Array.isArray(value)) return value.flatMap((item, index) => breakpoints(item, `${path}[${index}]`))
  return Object.entries(value).flatMap(([key, item]) =>
    key === 'cache_control' ? [path] : breakpoints(item, path ? `${path}.${key}` : key)
  )
}
// The request as Claude renders it for the cache (tools, system, then the first `turns` messages),
// without its markers: a marker is not part of the prefix, so a moved one is not a difference.
function prefix(body: Record<string, unknown>, turns: number) {
  const strip = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(strip)
      : value && typeof value === 'object'
        ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'cache_control').map(([key, item]) => [key, strip(item)]))
        : value
  return JSON.stringify(strip({ model: body.model, tools: body.tools, system: body.system, messages: (body.messages as unknown[]).slice(0, turns) }))
}
afterEach(() => observeAiRequests(() => {}))

it('a one-shot request marks only its instructions: the mail in its own prompt is never written to the cache', async () => {
  const { bodies, raw, request } = capture(answered)
  const input: AiTurn[] = [{ role: 'user', content: 'Selected conversation: …' }]
  await streamAnthropic('sk-ant-isolated', 'claude-isolated', 'default', 'Summarize.', input, signal(), output(), request)
  await streamAnthropic('sk-ant-isolated', 'claude-isolated', 'default', 'Summarize.', input, signal(), output(), request)
  expect(bodies[0]!.system).toEqual([{ type: 'text', text: 'Summarize.', cache_control: EPHEMERAL }])
  expect(bodies[0]!.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Selected conversation: …' }] }])
  expect(breakpoints(bodies[0])).toEqual(['system[0]'])
  expect(bodies[0]).not.toHaveProperty('cache_control')
  // The same request twice is the same bytes twice.
  expect(raw[1]).toBe(raw[0])
})

it('an Ask AI chat caches tools and instructions, its earlier turns and, while tools may be called, each round', async () => {
  const history: AiTurn[] = [
    { role: 'user', content: 'Who sent the invoice?' },
    { role: 'assistant', content: 'Ali did [m:m3]' }
  ]
  const question: AiTurn = { role: 'user', content: 'Today is … The mail: … When is it due?' }
  let round = 0
  const { bodies, request } = capture(() => (round++ === 0 ? searched() : answered()))
  const first = await streamAnthropic('sk-ant-isolated', 'claude-isolated', 'default', 'You are Volplane AI.', [...history, question], signal(), output(), request, tools('auto'))
  const rounds: AiTurn[] = [
    ...history,
    question,
    { role: 'assistant', content: '', calls: first.calls, native: first.native },
    { role: 'tool', results: [{ id: 'toolu_1', name: 'search_mail', content: '{"results":[]}' }] }
  ]
  await streamAnthropic('sk-ant-isolated', 'claude-isolated', 'default', 'You are Volplane AI.', rounds, signal(), output(), request, tools('auto'))
  // The last round may not call tools: nothing reads its end back, so it is not marked.
  await streamAnthropic('sk-ant-isolated', 'claude-isolated', 'default', 'You are Volplane AI.', rounds, signal(), output(), request, tools('none'))
  expect(breakpoints(bodies[0])).toEqual(['system[0]', 'messages[1].content[0]', 'messages[2].content[0]'])
  expect(breakpoints(bodies[1])).toEqual(['system[0]', 'messages[1].content[0]', 'messages[4].content[0]'])
  expect(breakpoints(bodies[2])).toEqual(['system[0]', 'messages[1].content[0]'])
  for (const body of bodies) {
    expect(breakpoints(body).length).toBeLessThanOrEqual(4)
    expect(body).not.toHaveProperty('cache_control')
  }
  expect((bodies[0]!.messages as unknown[])[1]).toEqual({
    role: 'assistant',
    content: [{ type: 'text', text: 'Ali did [m:m3]', cache_control: EPHEMERAL }]
  })
  expect((bodies[1]!.messages as unknown[])[4]).toEqual({
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '{"results":[]}', cache_control: EPHEMERAL }]
  })
  // Round two repeats round one's whole prompt as its prefix, up to the breakpoint round one wrote.
  expect(prefix(bodies[1]!, 3)).toBe(prefix(bodies[0]!, 3))
  expect(prefix(bodies[2]!, 5)).toBe(prefix(bodies[1]!, 5))
  // The assistant's own blocks go back as Claude sent them, thinking and signature first, unmarked.
  expect((bodies[1]!.messages as { content: unknown }[])[3]!.content).toEqual([
    { type: 'thinking', thinking: '', signature: 'sig-1' },
    { type: 'tool_use', id: 'toolu_1', name: 'search_mail', input: { query: 'invoice' } }
  ])
  expect(first.native).toEqual((bodies[1]!.messages as { content: unknown }[])[3]!.content)
})

it('the next question in a chat reads its earlier turns back: the breakpoint moves to the end of the longer history', async () => {
  const { bodies, request } = capture(answered)
  const earlier: AiTurn[] = [
    { role: 'user', content: 'Who sent the invoice?' },
    { role: 'assistant', content: 'Ali did [m:m3]' }
  ]
  await streamAnthropic('sk-ant-isolated', 'claude-isolated', 'default', 'You are Volplane AI.', [...earlier, { role: 'user', content: 'Mail … When is it due?' }], signal(), output(), request)
  const next: AiTurn[] = [...earlier, { role: 'user', content: 'When is it due?' }, { role: 'assistant', content: 'Friday [m:m4]' }]
  await streamAnthropic('sk-ant-isolated', 'claude-isolated', 'default', 'You are Volplane AI.', [...next, { role: 'user', content: 'Mail … Who pays it?' }], signal(), output(), request)
  expect(breakpoints(bodies[0])).toEqual(['system[0]', 'messages[1].content[0]'])
  expect(breakpoints(bodies[1])).toEqual(['system[0]', 'messages[3].content[0]'])
  // The second request's prefix holds the first's, up to the breakpoint the first wrote.
  expect(prefix(bodies[1]!, 2)).toBe(prefix(bodies[0]!, 2))
})

it('Claude’s token counts, cache writes and reads included, are traced as numbers after the stream', async () => {
  const events: AiTrace[] = []
  observeAiRequests((event) => events.push(event))
  const { request } = capture(() => [
    '{"type":"message_start","message":{"id":"msg_9","usage":{"input_tokens":12,"cache_creation_input_tokens":0,"cache_read_input_tokens":5400,"output_tokens":1}}}',
    '{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    '{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Friday."}}',
    '{"type":"content_block_stop","index":0}',
    '{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":12,"cache_creation_input_tokens":30,"cache_read_input_tokens":5400,"output_tokens":7}}',
    '{"type":"message_stop"}'
  ])
  await streamAnthropic('sk-ant-isolated', 'claude-isolated', 'default', 'rules', [{ role: 'user', content: 'When?' }], signal(), output(), request)
  expect(events.find((event) => event.operation === 'usage')).toMatchObject({
    provider: 'anthropic',
    responseId: 'msg_9',
    usage: { input: 12, cacheWrite: 30, cacheRead: 5400, output: 7 }
  })
  expect(JSON.stringify(events)).not.toContain('sk-ant')
})

it('OpenRouter marks the instructions for a Claude model only; other models get them as plain text', async () => {
  const chunks = () => ['{"id":"gen-1","choices":[{"delta":{"content":"Friday."},"finish_reason":"stop"}]}', '[DONE]']
  const { bodies, raw, request } = capture(chunks)
  const input: AiTurn[] = [{ role: 'user', content: 'When?' }]
  for (const model of ['anthropic/claude-haiku-5.5', 'anthropic/claude-haiku-5.5', 'openai/gpt-6.1-sol'])
    await streamOpenRouter('sk-or-isolated', model, false, 'default', 'You are Volplane AI.', input, signal(), output(), request, tools('auto'))
  expect((bodies[0]!.messages as unknown[])[0]).toEqual({
    role: 'system',
    content: [{ type: 'text', text: 'You are Volplane AI.', cache_control: EPHEMERAL }]
  })
  expect(breakpoints(bodies[0])).toEqual(['messages[0].content[0]'])
  expect(raw[1]).toBe(raw[0])
  expect((bodies[2]!.messages as unknown[])[0]).toEqual({ role: 'system', content: 'You are Volplane AI.' })
  expect(breakpoints(bodies[2])).toEqual([])
})

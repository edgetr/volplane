// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { streamResponse } from '../src/main/ai/responses'
import { streamAnthropic } from '../src/main/ai/anthropic'
import { streamOpenRouter } from '../src/main/ai/openrouter'
import type { AiFetch } from '../src/main/ai/errors'
import type { AiTurn, ToolRequest } from '../src/main/ai/sse'

// Tool calls in each provider's own stream and the shape their results go back in. Streams are
// synthetic SSE; the live check covers a real free model.
const sse = (events: string[]) =>
  new Response(events.map((event) => `data: ${event}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' }
  })
const json = (value: unknown, status: number) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const tools: ToolRequest = {
  specs: [
    {
      name: 'search_mail',
      description: 'Search.',
      parameters: { type: 'object', properties: { query: { type: 'string' } } }
    }
  ],
  choice: 'auto'
}
function capture(response: () => Response) {
  const bodies: Record<string, unknown>[] = []
  const request = vi.fn(async (_url: Parameters<AiFetch>[0], init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    return response()
  }) as unknown as AiFetch
  return { bodies, request }
}
const output = () => ({ text: vi.fn(), reasoning: vi.fn(), tool: vi.fn() })
const signal = () => new AbortController().signal
// A follow-up round: the question, the assistant's tool call and the tool's result.
const round = (native?: unknown): AiTurn[] => [
  { role: 'user', content: 'Find the invoice' },
  {
    role: 'assistant',
    content: 'Looking.',
    calls: [{ id: 'call_1', name: 'search_mail', arguments: '{"query":"invoice"}' }],
    ...(native ? { native } : {})
  },
  { role: 'tool', results: [{ id: 'call_1', name: 'search_mail', content: '{"results":[]}' }] }
]

it('OpenAI streams function calls as output items and takes their results as function_call_output', async () => {
  const { bodies, request } = capture(() =>
    sse([
      '{"type":"response.output_text.delta","delta":"Looking."}',
      '{"type":"response.output_item.added","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"search_mail","arguments":""}}',
      '{"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"query\\":"}',
      '{"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"\\"invoice\\"}"}',
      '{"type":"response.output_item.done","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"search_mail","arguments":"{\\"query\\":\\"invoice\\"}"}}',
      '{"type":"response.completed","response":{"id":"resp_1","status":"completed"}}'
    ])
  )
  const out = output()
  const outcome = await streamResponse(
    'sk-isolated',
    'gpt-6.1-sol',
    'default',
    'rules',
    [{ role: 'user', content: 'Find the invoice' }],
    signal(),
    out,
    request,
    tools
  )
  expect(outcome).toMatchObject({
    state: 'completed',
    calls: [{ id: 'call_1', name: 'search_mail', arguments: '{"query":"invoice"}' }]
  })
  expect(out.tool).toHaveBeenCalledWith('search_mail')
  expect(bodies[0]).toMatchObject({
    tools: [{ type: 'function', name: 'search_mail', description: 'Search.', strict: false }],
    tool_choice: 'auto',
    store: false
  })
  await streamResponse(
    'sk-isolated',
    'gpt-6.1-sol',
    'default',
    'rules',
    round(),
    signal(),
    output(),
    request,
    { ...tools, choice: 'none' }
  )
  expect(bodies[1]!.input).toEqual([
    { role: 'user', content: 'Find the invoice' },
    { role: 'assistant', content: 'Looking.' },
    {
      type: 'function_call',
      call_id: 'call_1',
      name: 'search_mail',
      arguments: '{"query":"invoice"}'
    },
    { type: 'function_call_output', call_id: 'call_1', output: '{"results":[]}' }
  ])
  expect(bodies[1]!.tool_choice).toBe('none')
})

it('Claude streams tool_use blocks with input_json_delta and gets the turn back whole, thinking and signature included', async () => {
  const { bodies, request } = capture(() =>
    sse([
      '{"type":"message_start","message":{"id":"msg_1"}}',
      '{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
      '{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Search first."}}',
      '{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-1"}}',
      '{"type":"content_block_stop","index":0}',
      '{"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
      '{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Looking."}}',
      '{"type":"content_block_stop","index":1}',
      '{"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"search_mail","input":{}}}',
      '{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":"}}',
      '{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\\"invoice\\"}"}}',
      '{"type":"content_block_stop","index":2}',
      '{"type":"message_delta","delta":{"stop_reason":"tool_use"}}',
      '{"type":"message_stop"}'
    ])
  )
  const out = output()
  const outcome = await streamAnthropic(
    'sk-ant-isolated',
    'claude-isolated',
    'default',
    'rules',
    [{ role: 'user', content: 'Find the invoice' }],
    signal(),
    out,
    request,
    tools
  )
  expect(outcome.calls).toEqual([
    { id: 'toolu_1', name: 'search_mail', arguments: '{"query":"invoice"}' }
  ])
  expect(outcome.native).toEqual([
    { type: 'thinking', thinking: 'Search first.', signature: 'sig-1' },
    { type: 'text', text: 'Looking.' },
    { type: 'tool_use', id: 'toolu_1', name: 'search_mail', input: { query: 'invoice' } }
  ])
  expect(out.text).toHaveBeenCalledWith('Looking.')
  expect(bodies[0]).toMatchObject({
    tools: [{ name: 'search_mail', description: 'Search.', input_schema: { type: 'object' } }],
    tool_choice: { type: 'auto' }
  })
  await streamAnthropic(
    'sk-ant-isolated',
    'claude-isolated',
    'default',
    'rules',
    round(outcome.native),
    signal(),
    output(),
    request,
    tools
  )
  // The round may call tools again, so the conversation's end is a cache breakpoint.
  expect(bodies[1]!.messages).toEqual([
    { role: 'user', content: [{ type: 'text', text: 'Find the invoice' }] },
    { role: 'assistant', content: outcome.native },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '{"results":[]}', cache_control: { type: 'ephemeral' } }]
    }
  ])
})

it('OpenRouter joins streamed tool_calls by index, keeps reasoning details for the turn and answers with tool messages', async () => {
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
    JSON.stringify({
      id: 'gen-1',
      model: 'free/model:free',
      choices: [{ delta, finish_reason: finish }]
    })
  const { bodies, request } = capture(() =>
    sse([
      chunk({
        reasoning_details: [{ type: 'reasoning.text', text: 'Search ', index: 0, format: 'x' }]
      }),
      chunk({
        reasoning_details: [{ type: 'reasoning.text', text: 'first.', index: 0, signature: 's1' }]
      }),
      chunk({
        tool_calls: [
          {
            index: 0,
            id: 'call_a',
            type: 'function',
            function: { name: 'search_mail', arguments: '' }
          }
        ]
      }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '{"query":' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '"invoice"}' } }] }),
      chunk({}, 'tool_calls'),
      JSON.stringify({ choices: [], usage: { prompt_tokens: 735 } }),
      '[DONE]'
    ])
  )
  const out = output()
  const outcome = await streamOpenRouter(
    'sk-or-isolated',
    'openrouter/free',
    true,
    'default',
    'rules',
    [{ role: 'user', content: 'Find' }],
    signal(),
    out,
    request,
    tools
  )
  expect(outcome).toMatchObject({
    state: 'completed',
    routed: 'free/model:free',
    inputTokens: 735,
    calls: [{ id: 'call_a', name: 'search_mail', arguments: '{"query":"invoice"}' }],
    native: [
      { type: 'reasoning.text', text: 'Search first.', index: 0, format: 'x', signature: 's1' }
    ]
  })
  expect(out.tool).toHaveBeenCalledOnce()
  expect(bodies[0]).toMatchObject({
    tools: [{ type: 'function', function: { name: 'search_mail', description: 'Search.' } }],
    tool_choice: 'auto',
    provider: {
      data_collection: 'deny',
      require_parameters: true,
      max_price: { prompt: 0, completion: 0, request: 0 }
    }
  })
  await streamOpenRouter(
    'sk-or-isolated',
    'openrouter/free',
    true,
    'default',
    'rules',
    round(outcome.native),
    signal(),
    output(),
    request,
    tools
  )
  expect((bodies[1]!.messages as unknown[]).slice(1)).toEqual([
    { role: 'user', content: 'Find the invoice' },
    {
      role: 'assistant',
      content: 'Looking.',
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'search_mail', arguments: '{"query":"invoice"}' }
        }
      ],
      reasoning_details: outcome.native
    },
    { role: 'tool', tool_call_id: 'call_1', content: '{"results":[]}' }
  ])
})

it('OpenRouter says when no endpoint for the model takes tools, and only then', async () => {
  const refused = capture(() =>
    json({ error: { code: 404, message: 'No endpoints found that support tool use.' } }, 404)
  )
  await expect(
    streamOpenRouter(
      'sk-or-isolated',
      'openrouter/free',
      true,
      'default',
      'rules',
      [{ role: 'user', content: 'Hi' }],
      signal(),
      output(),
      refused.request,
      tools
    )
  ).rejects.toMatchObject({ detail: { code: 'tools_unsupported' } })
  // Without tools the same refusal is the provider's own error.
  await expect(
    streamOpenRouter(
      'sk-or-isolated',
      'openrouter/free',
      true,
      'default',
      'rules',
      [{ role: 'user', content: 'Hi' }],
      signal(),
      output(),
      refused.request
    )
  ).rejects.toMatchObject({ detail: { recovery: 'stop' } })
  expect(refused.bodies[1]!.tools).toBeUndefined()
})

it('a tool call with a malformed ID fails the round on every provider instead of leaving a call without a result', async () => {
  const claude = (id: string) =>
    capture(() =>
      sse([
        '{"type":"message_start","message":{"id":"msg_1"}}',
        '{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"search_mail","input":{}}}',
        '{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}',
        '{"type":"content_block_stop","index":0}',
        `{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":${JSON.stringify(id)},"name":"search_mail","input":{}}}`,
        '{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{}"}}',
        '{"type":"content_block_stop","index":1}',
        '{"type":"message_delta","delta":{"stop_reason":"tool_use"}}',
        '{"type":"message_stop"}'
      ])
    ).request
  for (const id of ['', 'toolu bad', 'x'.repeat(201)])
    await expect(
      streamAnthropic('sk-ant-isolated', 'claude-isolated', 'default', 'rules', round(), signal(), output(), claude(id), tools)
    ).rejects.toMatchObject({ detail: { code: 'invalid_tool_call' } })
  const openai = capture(() =>
    sse([
      '{"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"","name":"search_mail","arguments":"{}"}}',
      '{"type":"response.completed","response":{"id":"resp_1","status":"completed"}}'
    ])
  )
  await expect(
    streamResponse('sk-isolated', 'gpt-6.1-sol', 'default', 'rules', round(), signal(), output(), openai.request, tools)
  ).rejects.toMatchObject({ detail: { code: 'invalid_tool_call' } })
})

it('OpenRouter takes a round of tool calls that ends with Anthropic\'s own tool_use reason', async () => {
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
    JSON.stringify({ id: 'gen-2', model: 'anthropic/claude-haiku-5.5', choices: [{ delta, finish_reason: finish }] })
  const { request } = capture(() =>
    sse([
      chunk({ tool_calls: [{ index: 0, id: 'call_b', type: 'function', function: { name: 'search_mail', arguments: '{"query":"x"}' } }] }),
      chunk({}, 'tool_use'),
      '[DONE]'
    ])
  )
  const outcome = await streamOpenRouter('sk-or-isolated', 'anthropic/claude-haiku-5.5', false, 'medium', 'rules', [{ role: 'user', content: 'Find' }], signal(), output(), request, tools)
  expect(outcome).toMatchObject({ state: 'completed', calls: [{ id: 'call_b', name: 'search_mail' }] })
})

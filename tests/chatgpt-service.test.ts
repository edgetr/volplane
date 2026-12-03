// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
vi.mock('electron', () => ({
  app: {},
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString()
  }
}))
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AiService } from '../src/main/ai/service'
import { AiKeyStore, PLAN_KEY } from '../src/main/ai/keys'
import { AiProviderError, type AiFetch } from '../src/main/ai/errors'
import { chatGptModels, streamResponse } from '../src/main/ai/responses'
import type { ChatGptAuth } from '../src/main/auth/chatgpt'
import type { MailRepository } from '../src/data/repository'
import type { ToolRequest } from '../src/main/ai/sse'
import { withAiStore } from './ai-store-stub'

// ChatGPT as the fourth provider: its model list, the Responses request on the plan (namespaced
// tools, `store: false`, none of the fields the plan refuses), and the service resolving the
// signed-in account's access token for each request. Synthetic responses; a live request needs the
// owner's ChatGPT sign-in.
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const sse = (events: string[]) =>
  new Response(events.map((event) => `data: ${event}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' }
  })
const catalog = {
  models: [
    { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list' },
    { slug: 'gpt-internal', display_name: 'Internal', visibility: 'hide' },
    { slug: 'gpt-6.1-luna', display_name: 'GPT-6.1 Luna', visibility: 'list' }
  ]
}
const tools: ToolRequest = {
  specs: [{ name: 'search_mail', description: 'Search.', parameters: { type: 'object', properties: { query: { type: 'string' } } } }],
  choice: 'auto'
}
const output = () => ({ text: vi.fn(), reasoning: vi.fn(), tool: vi.fn() })
const FORBIDDEN = [
  'background', 'conversation', 'max_output_tokens', 'max_tool_calls', 'metadata', 'moderation', 'multi_agent', 'prompt',
  'prompt_cache_retention', 'safety_identifier', 'temperature', 'top_logprobs', 'top_p', 'truncation', 'user', 'previous_response_id'
]

it('lists the models ChatGPT shows apps, in its own order', async () => {
  const request = vi.fn(async () => json(catalog)) as unknown as AiFetch
  const models = await chatGptModels('access-1', request, new AbortController().signal)
  expect(models.map((model) => [model.slug, model.name])).toEqual([
    ['gpt-6.2-sol', 'GPT-6.2 Sol'],
    ['gpt-6.1-luna', 'GPT-6.1 Luna']
  ])
  expect(vi.mocked(request).mock.calls[0]![0]).toBe('https://api.openai.com/v1/models')
  expect((vi.mocked(request).mock.calls[0]![1] as RequestInit).headers).toEqual({ Authorization: 'Bearer access-1' })
})

it('sends the plan request with namespaced tools and none of the refused fields, and returns calls with their namespace', async () => {
  const bodies: Record<string, unknown>[] = []
  const request = vi.fn(async (_url: Parameters<AiFetch>[0], init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    return sse([
      '{"type":"response.output_item.added","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"search_mail","namespace":"volplane","arguments":""}}',
      '{"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"search_mail","namespace":"volplane","arguments":"{\\"query\\":\\"invoice\\"}"}}',
      '{"type":"response.completed","response":{"id":"resp_1","status":"completed"}}'
    ])
  }) as unknown as AiFetch
  const out = output()
  const outcome = await streamResponse('access-1', 'gpt-6.2-sol', 'high', 'rules', [{ role: 'user', content: 'Find it' }], new AbortController().signal, out, request, tools, 'chatgpt')
  expect(outcome).toMatchObject({ state: 'completed', calls: [{ id: 'call_1', name: 'search_mail', arguments: '{"query":"invoice"}' }] })
  expect(out.tool).toHaveBeenCalledWith('search_mail')
  const body = bodies[0]!
  expect(body).toMatchObject({
    model: 'gpt-6.2-sol',
    instructions: 'rules',
    input: [{ role: 'user', content: 'Find it' }],
    store: false,
    stream: true,
    tool_choice: 'auto',
    reasoning: { effort: 'high' },
    tools: [
      {
        type: 'namespace',
        name: 'volplane',
        tools: [{ type: 'function', name: 'search_mail', description: 'Search.', strict: false }]
      }
    ]
  })
  for (const field of FORBIDDEN) expect(body).not.toHaveProperty(field)
  expect(JSON.stringify(body.input)).not.toContain('"system"')
  // The next round sends the call back in its namespace with its result.
  await streamResponse(
    'access-1', 'gpt-6.2-sol', 'default', 'rules',
    [
      { role: 'user', content: 'Find it' },
      { role: 'assistant', content: '', calls: outcome.calls, native: outcome.native },
      { role: 'tool', results: [{ id: 'call_1', name: 'search_mail', content: '[]' }] }
    ],
    new AbortController().signal, output(), request, { ...tools, choice: 'none' }, 'chatgpt'
  )
  expect(bodies[1]!.input).toEqual([
    { role: 'user', content: 'Find it' },
    { type: 'function_call', call_id: 'call_1', name: 'search_mail', namespace: 'volplane', arguments: '{"query":"invoice"}' },
    { type: 'function_call_output', call_id: 'call_1', output: '[]' }
  ])
})

it('fails a plan request that hits its usage limit mid-stream as usage, after the text so far', async () => {
  const request = vi.fn(async () =>
    sse([
      '{"type":"response.output_text.delta","delta":"Part"}',
      '{"type":"response.failed","response":{"id":"resp_1","status":"failed","error":{"code":"subscription_sharing_usage_limit_exceeded","message":"limit"}}}'
    ])
  ) as unknown as AiFetch
  const out = output()
  const failure = streamResponse('access-1', 'gpt-6.2-sol', 'default', 'rules', [{ role: 'user', content: 'Hi' }], new AbortController().signal, out, request, undefined, 'chatgpt')
  await expect(failure).rejects.toBeInstanceOf(AiProviderError)
  await failure.catch((error: AiProviderError) => expect(error.detail).toMatchObject({ recovery: 'usage', code: 'subscription_sharing_usage_limit_exceeded' }))
  expect(out.text).toHaveBeenCalledWith('Part')
})

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'volplane-chatgpt-service-'))
})
afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})
function harness(token: () => Promise<string>) {
  const requests: { url: string; init?: RequestInit }[] = []
  const request = vi.fn(async (url: Parameters<AiFetch>[0], init?: RequestInit) => {
    requests.push({ url: String(url), init })
    return json(catalog)
  }) as unknown as AiFetch
  const chatgpt = {
    connection: vi.fn(() => null),
    connect: vi.fn(async () => 'person@example.com'),
    token: vi.fn(token),
    account: vi.fn(() => 'person@example.com'),
    cancel: vi.fn(),
    disconnect: vi.fn(async () => true),
    stop: vi.fn(async () => {})
  }
  const store = new AiKeyStore(directory)
  const repo = withAiStore({ account: () => ({ id: 'isolated-account' }) } as unknown as MailRepository)
  const service = new AiService(store, repo, () => {}, async () => {}, request, undefined, undefined, null, undefined, chatgpt as unknown as ChatGptAuth)
  return { service, store, chatgpt, requests }
}

it('signs in with ChatGPT, lists its models with the access token, and keeps no token with the API keys', async () => {
  const { service, store, chatgpt, requests } = harness(async () => 'access-1')
  await store.load()
  const status = await service.connectChatGpt()
  expect(chatgpt.connect).toHaveBeenCalledWith('shared')
  expect(requests[0]).toMatchObject({ url: 'https://api.openai.com/v1/models', init: { headers: { Authorization: 'Bearer access-1' } } })
  expect(status).toMatchObject({ connection: 'connected', provider: 'chatgpt', selectedModel: 'gpt-6.2-sol', notice: "You're using your ChatGPT plan." })
  expect(status.providers.find((value) => value.provider === 'chatgpt')).toMatchObject({ configured: true, account: 'person@example.com' })
  expect(store.key('chatgpt')).toMatchObject({ key: PLAN_KEY, lastFour: '' })
  expect(await readFile(join(directory, 'ai-keys.encrypted'), 'utf8')).not.toContain('access-1')
  await expect(service.setKey('chatgpt', 'sk-anything-at-all-123456')).rejects.toThrow('takes no key')
  // Sign out revokes and deletes the tokens, and the provider goes with them.
  const out = await service.removeKey('chatgpt')
  expect(chatgpt.disconnect).toHaveBeenCalledWith('shared', 2)
  expect(out).toMatchObject({ connection: 'disconnected', provider: null, notice: expect.stringContaining('Signed out of ChatGPT') })
})

it('shows Reconnect once the ChatGPT sign-in has ended, and a cancelled sign-in changes nothing', async () => {
  let ended = false
  const { service, store, chatgpt } = harness(async () => {
    if (ended)
      throw new AiProviderError({ message: 'Your ChatGPT sign-in has ended.', code: 'invalid_grant', param: null, status: 400, requestId: null, recovery: 'setup' })
    return 'access-1'
  })
  await store.load()
  await service.connectChatGpt()
  ended = true
  const status = await service.modelsRefresh()
  expect(status).toMatchObject({ provider: 'chatgpt', connection: 'reconnect', error: { recovery: 'setup' } })
  chatgpt.connect.mockRejectedValueOnce(
    new AiProviderError({ message: 'ChatGPT sign-in was cancelled.', code: 'cancelled', param: null, status: null, requestId: null, recovery: 'stop' })
  )
  await expect(service.connectChatGpt()).resolves.toMatchObject({ provider: 'chatgpt' })
})

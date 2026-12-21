// @vitest-environment node
import { expect, it, vi } from 'vitest'
// Plain-text stand-in for Keychain encryption, so the stored vault can be read back.
vi.mock('electron', () => ({ app: {},
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString()
  }
}))
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AiService } from '../src/main/ai/service'
import { AiKeyStore } from '../src/main/ai/keys'
import { adapters } from '../src/main/ai/providers'
import { listedEfforts } from '../src/main/ai/anthropic'
import { openRouterReasoning } from '../src/main/ai/openrouter'
import type { AiFetch } from '../src/main/ai/errors'
import type { MailRepository } from '../src/data/repository'
import { anthropicReasoning, effortOf, openAiReasoning, type AiModel, type AiSource } from '../src/shared/ai'
import { withAiStore } from './ai-store-stub'

// Reasoning levels per model: where each provider's levels come from, what a request carries, and
// how the choice is kept per provider and model. Provider traffic is synthetic; the model pages
// and list shapes it follows are in src/shared/ai.ts.
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const signal = () => new AbortController().signal
const output = () => ({ text: vi.fn(), reasoning: vi.fn(), tool: vi.fn() })
const levels = (...names: string[]) => ({ levels: names as never })

it('OpenAI levels come from the model family, as its model pages list them', () => {
  expect(openAiReasoning('gpt-6.1-sol')).toEqual({ levels: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'medium' })
  expect(openAiReasoning('gpt-6-astra')?.levels).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  expect(openAiReasoning('gpt-6-luna')).toEqual({ levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], default: 'medium' })
  expect(openAiReasoning('gpt-5.5-2026-06-01')?.levels).toEqual(['none', 'low', 'medium', 'high', 'xhigh'])
  expect(openAiReasoning('gpt-5.4-mini')).toEqual({ levels: ['none', 'low', 'medium', 'high', 'xhigh'], default: 'none' })
  expect(openAiReasoning('gpt-5.1')?.levels).toEqual(['none', 'low', 'medium', 'high'])
  expect(openAiReasoning('gpt-5-mini')?.levels).toEqual(['minimal', 'low', 'medium', 'high'])
  expect(openAiReasoning('o3')?.levels).toEqual(['low', 'medium', 'high'])
  // No levels: models that don't reason, run at one level, or belong to a family not listed.
  for (const id of ['gpt-4.1', 'gpt-4o', 'gpt-5-chat-latest', 'gpt-5-pro', 'o3-pro', 'o1-mini', 'gpt-9-unheard-of'])
    expect(openAiReasoning(id)).toBeUndefined()
})

it('Claude levels are read from the Models API, with the family giving the default and standing in when the list has none', () => {
  const listed = (supported: Record<string, boolean>) => ({
    effort: {
      supported: Object.values(supported).some(Boolean),
      low: { supported: !!supported.low },
      medium: { supported: !!supported.medium },
      high: { supported: !!supported.high },
      xhigh: supported.xhigh === undefined ? null : { supported: supported.xhigh },
      max: { supported: !!supported.max }
    }
  })
  expect(listedEfforts(listed({ low: true, medium: true, high: true, max: true }))).toEqual(['low', 'medium', 'high', 'max'])
  expect(listedEfforts(listed({}))).toEqual([])
  expect(listedEfforts(undefined)).toBeUndefined()
  expect(listedEfforts({ effort: 'yes' })).toBeUndefined()
  expect(anthropicReasoning('claude-opus-4-6', ['low', 'medium', 'high', 'max'])).toEqual({ levels: ['low', 'medium', 'high', 'max'], default: 'high' })
  expect(anthropicReasoning('claude-haiku-5-5', [])).toBeUndefined()
  expect(anthropicReasoning('claude-opus-5-5')).toEqual({ levels: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'medium' })
  expect(anthropicReasoning('claude-sonnet-5-5')?.default).toBe('high')
  for (const id of ['claude-opus-5-6', 'claude-sonnet-5-6'])
    expect(anthropicReasoning(id)).toEqual({ levels: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'medium' })
  expect(anthropicReasoning('claude-opus-4-6')?.levels).toEqual(['low', 'medium', 'high', 'max'])
  expect(anthropicReasoning('claude-opus-4-5-20251101')?.levels).toEqual(['low', 'medium', 'high'])
  // Models that take no effort setting.
  for (const id of ['claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'claude-sonnet-4-5', 'claude-3-7-sonnet-latest'])
    expect(anthropicReasoning(id)).toBeUndefined()
})

it('OpenRouter offers a model its own listed efforts, and nothing to a model that lists no reasoning', () => {
  // Listed highest first; offered lowest first, with the model's own default.
  expect(openRouterReasoning({ supported_efforts: ['high', 'medium', 'low', 'minimal'], default_effort: 'medium' }, ['reasoning'])).toEqual({
    levels: ['minimal', 'low', 'medium', 'high'],
    default: 'medium'
  })
  // A mandatory reasoner cannot be switched off.
  expect(openRouterReasoning({ supported_efforts: ['xhigh', 'high', 'none'], mandatory: true }, undefined)?.levels).toEqual(['high', 'xhigh'])
  // No allowlist: the levels every reasoning model maps.
  expect(openRouterReasoning({ supported_efforts: null, supports_max_tokens: true }, ['reasoning'])?.levels).toEqual(['low', 'medium', 'high'])
  expect(openRouterReasoning(undefined, ['reasoning', 'tools'])?.levels).toEqual(['low', 'medium', 'high'])
  expect(openRouterReasoning(undefined, ['tools'])).toBeUndefined()
  expect(openRouterReasoning(undefined, undefined)).toBeUndefined()
  expect(openRouterReasoning('nonsense', ['tools'])).toBeUndefined()
  expect(openRouterReasoning({ supported_efforts: [] }, ['reasoning'])).toBeUndefined()
})

it('the level run is the one chosen for the model, or the default when it is not offered', () => {
  const model = { reasoning: levels('low', 'medium') }
  expect(effortOf('medium', model)).toBe('medium')
  expect(effortOf('high', model)).toBe('default')
  expect(effortOf('default', model)).toBe('default')
  expect(effortOf(undefined, model)).toBe('default')
  expect(effortOf('low', {})).toBe('default')
  expect(effortOf('low', undefined)).toBe('default')
})

it('model lists carry each model\'s levels from the provider\'s own data', async () => {
  const openai = (await adapters.openai.models('sk-x', (async () =>
    json({ data: [{ id: 'gpt-6.1-sol', created: 3 }, { id: 'gpt-4.1', created: 2 }, { id: 'gpt-5-mini', created: 1 }] })) as AiFetch, signal())) as AiModel[]
  expect(openai.find((model) => model.slug === 'gpt-6.1-sol')?.reasoning?.levels).toContain('xhigh')
  expect(openai.find((model) => model.slug === 'gpt-5-mini')?.reasoning?.levels).toContain('minimal')
  expect(openai.find((model) => model.slug === 'gpt-4.1')?.reasoning).toBeUndefined()

  const capable = { effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true }, xhigh: { supported: false }, max: { supported: true } } }
  const claude = await adapters.anthropic.models('sk-ant-x', (async () =>
    json({
      data: [
        { id: 'claude-listed', created_at: '2026-03-01T00:00:00Z', capabilities: capable, max_tokens: 96000 },
        { id: 'claude-haiku-4-5', created_at: '2026-02-01T00:00:00Z', capabilities: { effort: { supported: false } } },
        { id: 'claude-opus-5-5', created_at: '2026-01-01T00:00:00Z' }
      ]
    })) as AiFetch, signal())
  expect(claude.find((model) => model.slug === 'claude-listed')?.reasoning).toEqual({ levels: ['low', 'medium', 'high', 'max'] })
  expect(claude.find((model) => model.slug === 'claude-haiku-4-5')?.reasoning).toBeUndefined()
  expect(claude.find((model) => model.slug === 'claude-opus-5-5')?.reasoning).toMatchObject({ default: 'medium' })
  expect(claude.find((model) => model.slug === 'claude-listed')?.output).toBe(96000)
  expect(claude.find((model) => model.slug === 'claude-opus-5-5')?.output).toBeUndefined()

  const router = await adapters.openrouter.models('sk-or-x', (async (url: Parameters<AiFetch>[0]) =>
    String(url).endsWith('/key')
      ? json({ data: {} })
      : json({
          data: [
            { id: 'a/own', supported_parameters: ['reasoning'], reasoning: { supported_efforts: ['high', 'low'], default_effort: 'low', mandatory: false } },
            { id: 'a/plain', supported_parameters: ['reasoning'] },
            { id: 'a/none', supported_parameters: ['tools'] }
          ]
        })) as AiFetch, signal())
  expect(router.find((model) => model.slug === 'a/own')?.reasoning).toEqual({ levels: ['low', 'high'], default: 'low' })
  expect(router.find((model) => model.slug === 'a/plain')?.reasoning?.levels).toEqual(['low', 'medium', 'high'])
  expect(router.find((model) => model.slug === 'a/none')?.reasoning).toBeUndefined()
  expect(router.find((model) => model.slug === 'openrouter/free')?.reasoning).toBeUndefined()
})

// What each adapter puts on the wire for a stored level.
async function body(provider: 'openai' | 'anthropic' | 'openrouter', model: string, models: AiModel[], effort: Parameters<(typeof adapters)['openai']['stream']>[3]) {
  const sent: Record<string, unknown>[] = []
  const request = (async (_url: Parameters<AiFetch>[0], init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    return json({ error: { message: 'stop here' } }, 400)
  }) as AiFetch
  await adapters[provider]
    .stream('sk-x', model, models, effort, 'rules', [{ role: 'user', content: 'Hi' }], signal(), output(), request)
    .catch(() => {})
  return sent[0]!
}
const listing = (slug: string, ...names: string[]): AiModel[] => [{ slug, name: slug, reasoning: levels(...names) }]

it('OpenAI sends reasoning.effort only for a level the model lists', async () => {
  const models = listing('gpt-6.1-sol', 'low', 'medium', 'high', 'xhigh', 'max')
  expect((await body('openai', 'gpt-6.1-sol', models, 'xhigh')).reasoning).toEqual({ effort: 'xhigh' })
  expect((await body('openai', 'gpt-6.1-sol', models, 'default')).reasoning).toBeUndefined()
  // `none` is not a level of this model, and a model that lists none is sent none.
  expect((await body('openai', 'gpt-6.1-sol', models, 'none')).reasoning).toBeUndefined()
  expect((await body('openai', 'gpt-4.1', [{ slug: 'gpt-4.1', name: 'gpt-4.1' }], 'high')).reasoning).toBeUndefined()
  expect((await body('openai', 'gpt-5-mini', listing('gpt-5-mini', 'minimal', 'low', 'medium', 'high'), 'minimal')).reasoning).toEqual({ effort: 'minimal' })
})

it('Anthropic sends output_config.effort only for a level the model lists', async () => {
  const models = listing('claude-opus-4-6', 'low', 'medium', 'high', 'max')
  const max = await body('anthropic', 'claude-opus-4-6', models, 'max')
  expect(max.output_config).toEqual({ effort: 'max' })
  // A request asks for all the model allows, at every level: what the list says, else the family's.
  expect(max.max_tokens).toBe(128000)
  expect((await body('anthropic', 'claude-opus-4-6', models, 'high')).max_tokens).toBe(128000)
  expect((await body('anthropic', 'claude-haiku-5-5', [{ slug: 'claude-haiku-5-5', name: 'Haiku', output: 96000 }], 'default')).max_tokens).toBe(96000)
  expect((await body('anthropic', 'claude-haiku-4-5', [], 'default')).max_tokens).toBe(64000)
  expect((await body('anthropic', 'claude-opus-4-1', [], 'default')).max_tokens).toBe(32000)
  expect((await body('anthropic', 'claude-opus-4-6', models, 'xhigh')).output_config).toBeUndefined()
  expect((await body('anthropic', 'claude-opus-4-6', models, 'default')).output_config).toBeUndefined()
  expect((await body('anthropic', 'claude-haiku-4-5', [{ slug: 'claude-haiku-4-5', name: 'Haiku' }], 'high')).output_config).toBeUndefined()
})

it('OpenRouter sends reasoning.effort only to a named model that lists the level', async () => {
  const models = [...listing('vendor/model', 'minimal', 'low', 'high'), { slug: 'openrouter/free', name: 'Free', free: true }]
  expect((await body('openrouter', 'vendor/model', models, 'minimal')).reasoning).toEqual({ effort: 'minimal' })
  expect((await body('openrouter', 'vendor/model', models, 'medium')).reasoning).toBeUndefined()
  expect((await body('openrouter', 'vendor/model', models, 'default')).reasoning).toBeUndefined()
  expect((await body('openrouter', 'openrouter/free', models, 'low')).reasoning).toBeUndefined()
})

// The service keeps the choice per provider and model under the keys of the account.
const source: AiSource = {
  accountId: 'isolated-account',
  threadId: 'isolated-thread',
  revision: 'a'.repeat(64),
  messageIds: ['isolated-source'],
  messages: [{ id: 'isolated-source', threadId: 'isolated-thread', from: '', subject: '', date: 0 }],
  subject: '',
  context: null
}
const OPENAI_KEY = 'sk-isolated-secret-key-value-9012'
const flush = () => new Promise((resolve) => setTimeout(resolve, 20))
async function withService(run: (context: { service: AiService; store: AiKeyStore; bodies: Record<string, unknown>[]; directory: string }) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'volplane-ai-reasoning-'))
  try {
    const store = new AiKeyStore(directory)
    await store.load()
    const bodies: Record<string, unknown>[] = []
    const request = vi.fn(async (url: Parameters<AiFetch>[0], init?: RequestInit) => {
      const route = String(url)
      if (route.endsWith('/v1/models'))
        return json({ data: [{ id: 'gpt-6.1-sol', created: 3 }, { id: 'gpt-5-mini', created: 2 }, { id: 'gpt-4.1', created: 1 }] })
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response(
        ['{"type":"response.output_text.delta","delta":"Hello"}', '{"type":"response.completed","response":{"id":"r1","status":"completed"}}']
          .map((event) => `data: ${event}\n\n`)
          .join(''),
        { headers: { 'Content-Type': 'text/event-stream' } }
      )
    }) as unknown as AiFetch
    const service = new AiService(store, withAiStore({ account: () => ({ id: 'isolated-account' }) } as unknown as MailRepository), () => {}, async () => {}, request)
    vi.spyOn(service, 'source').mockReturnValue({ source, text: 'isolated mail' })
    await service.setKey('openai', OPENAI_KEY)
    // A new key starts on the inexpensive -mini model.
    expect(service.status().selectedModel).toBe('gpt-5-mini')
    await service.model('gpt-6.1-sol')
    try {
      await run({ service, store, bodies, directory })
    } finally {
      await service.stop()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

it('each model keeps its own level, which switching models shows and a request carries', async () => {
  await withService(async ({ service, store, bodies }) => {
    expect(service.status()).toMatchObject({ selectedModel: 'gpt-6.1-sol', reasoning: 'default' })
    expect(service.status().models.find((model) => model.slug === 'gpt-6.1-sol')?.reasoning?.levels).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(await service.reasoning('xhigh')).toMatchObject({ reasoning: 'xhigh' })
    expect(store.key('openai')?.efforts).toEqual({ 'gpt-6.1-sol': 'xhigh' })

    service.generate({ source, prompt: 'isolated', task: 'summary' })
    await flush()
    expect(service.status().request).toMatchObject({ state: 'completed', model: 'gpt-6.1-sol', reasoning: 'xhigh' })
    expect(bodies[0]!.reasoning).toEqual({ effort: 'xhigh' })

    // Another model starts at its own default, and its choice never reaches the first.
    expect(await service.model('gpt-5-mini')).toMatchObject({ reasoning: 'default' })
    expect(await service.reasoning('minimal')).toMatchObject({ reasoning: 'minimal' })
    expect(store.key('openai')?.efforts).toEqual({ 'gpt-6.1-sol': 'xhigh', 'gpt-5-mini': 'minimal' })
    expect(await service.model('gpt-6.1-sol')).toMatchObject({ reasoning: 'xhigh' })

    // Default clears the choice.
    expect(await service.reasoning('default')).toMatchObject({ reasoning: 'default' })
    expect(store.key('openai')?.efforts).toEqual({ 'gpt-5-mini': 'minimal' })
    service.generate({ source, prompt: 'isolated', task: 'summary' })
    await flush()
    expect(bodies[1]!.reasoning).toBeUndefined()

    // The key entered again keeps each model's level.
    await service.setKey('openai', OPENAI_KEY)
    expect(store.key('openai')?.efforts).toEqual({ 'gpt-5-mini': 'minimal' })
  })
})

it('a level the model does not list is refused, and one it no longer lists runs as the default', async () => {
  await withService(async ({ service, store, bodies }) => {
    // `none` and `minimal` are other models' levels.
    await expect(service.reasoning('none')).rejects.toThrow('does not offer that level')
    await expect(service.reasoning('minimal')).rejects.toThrow('does not offer that level')
    await expect(service.reasoning('low', undefined, 'gpt-4.1')).rejects.toThrow('does not offer that level')
    await expect(service.reasoning('low', undefined, 'gone-model')).rejects.toThrow('currently available model')
    expect(store.key('openai')?.efforts ?? {}).toEqual({})
    // A stored level the model dropped: shown and sent as the default.
    await store.updateProfile('shared', (current) => ({
      ...current,
      keys: { ...current.keys, openai: { ...current.keys.openai!, efforts: { 'gpt-6.1-sol': 'minimal' } } }
    }))
    expect(service.status()).toMatchObject({ selectedModel: 'gpt-6.1-sol', reasoning: 'default' })
    service.generate({ source, prompt: 'isolated', task: 'summary' })
    await flush()
    expect(service.status().request).toMatchObject({ state: 'completed', reasoning: 'default' })
    expect(bodies[0]!.reasoning).toBeUndefined()
  })
})

it('the one level an earlier version kept per provider moves to the model selected then', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'volplane-ai-reasoning-vault-'))
  try {
    const file = join(directory, 'ai-keys.encrypted')
    const record = (selectedModel: string, reasoning: string) => ({ key: OPENAI_KEY, lastFour: '9012', verifiedAt: 1, selectedModel, reasoning })
    const legacy = {
      provider: 'openai',
      keys: { openai: record('gpt-6.1-sol', 'high'), anthropic: record('claude-x', 'default'), openrouter: null },
      mailConsent: { openai: true, anthropic: false, openrouter: false },
      accounts: { work: { provider: 'openai', keys: { openai: record('gpt-5-mini', 'low'), anthropic: null, openrouter: null } } }
    }
    await writeFile(file, JSON.stringify(legacy), { mode: 0o600 })
    const store = new AiKeyStore(directory)
    await store.load()
    expect(store.key('openai')).toEqual({ key: OPENAI_KEY, lastFour: '9012', verifiedAt: 1, selectedModel: 'gpt-6.1-sol', efforts: { 'gpt-6.1-sol': 'high' } })
    // `default` was nothing to keep.
    expect(store.key('anthropic')).toEqual({ key: OPENAI_KEY, lastFour: '9012', verifiedAt: 1, selectedModel: 'claude-x' })
    expect(store.key('openai', 'work')?.efforts).toEqual({ 'gpt-5-mini': 'low' })
    // Written back, so the old field never applies again.
    expect(JSON.stringify(JSON.parse(await readFile(file, 'utf8')))).not.toContain('"reasoning"')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

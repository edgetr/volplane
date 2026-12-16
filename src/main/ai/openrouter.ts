import { z } from 'zod'
import { AI_EFFORTS, AiEffort, type AiModel, type AiModelReasoning, type AiReasoning } from '../../shared/ai'
import { boundedJson, fault, providerError, traced, traceAi, type AiFetch } from './errors'
import {
  OUTPUT_LIMIT,
  ToolCalls,
  parseEvent,
  readEventStream,
  startStream,
  streamSignal,
  dataUrl,
  isImage,
  type AiFile,
  type AiTurn,
  type Pacing,
  type StreamOutcome,
  type StreamOutput,
  type ToolRequest
} from './sse'

// OpenRouter through its OpenAI-compatible chat completions API with the user's own
// key. The free router and free models carry a zero maximum price, and every request
// routes only to providers that do not retain prompts, so mail never trains a model
// and a free request can never bill the key.
export const FREE_ROUTER = 'openrouter/free'
const BASE = 'https://openrouter.ai/api/v1'
const headers = (key: string) => ({
  Authorization: `Bearer ${key}`,
  'HTTP-Referer': 'https://volplane.me',
  'X-Title': 'Volplane',
  'Content-Type': 'application/json'
})
export const isFreeModel = (slug: string, models: AiModel[]) =>
  slug === FREE_ROUTER || !!models.find((model) => model.slug === slug)?.free
// What OpenRouter's model list says about a model's reasoning: its `reasoning` object
// (`supported_efforts`, highest first or null for no allowlist; `default_effort`; `mandatory`,
// which forbids effort `none`) and `supported_parameters`. A model that lists `reasoning` there,
// or the object itself, takes an effort; with no allowlist it is offered low, medium and high,
// which OpenRouter maps for every reasoning model (a share of its token budget when the model has
// no effort of its own). A model that lists neither takes none.
const OpenRouterReasoning = z.object({
  supported_efforts: z.array(z.string()).nullish(),
  default_effort: z.string().nullish(),
  mandatory: z.boolean().nullish()
})
export function openRouterReasoning(listed: unknown, parameters?: readonly string[]): AiModelReasoning | undefined {
  const object = OpenRouterReasoning.safeParse(listed)
  if (!object.success && !parameters?.includes('reasoning')) return undefined
  const info: z.infer<typeof OpenRouterReasoning> = object.success ? object.data : {}
  const allowed: readonly string[] = info.supported_efforts ?? ['low', 'medium', 'high']
  const levels = AI_EFFORTS.filter((level) => allowed.includes(level) && !(info.mandatory && level === 'none'))
  const standard = AiEffort.safeParse(info.default_effort)
  return levels.length ? { levels, ...(standard.success ? { default: standard.data } : {}) } : undefined
}
export async function openRouterVerify(key: string, request: AiFetch, signal: AbortSignal) {
  const response = await traced('openrouter', 'verify', request, `${BASE}/key`, {
    headers: headers(key),
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)])
  })
  const body = await boundedJson(response).catch(() => null)
  if (!response.ok) throw providerError('openrouter', response.status, body, null)
}
export async function openRouterModels(key: string, request: AiFetch, signal: AbortSignal): Promise<AiModel[]> {
  await openRouterVerify(key, request, signal)
  const response = await traced('openrouter', 'models', request, `${BASE}/models`, {
    headers: headers(key),
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)])
  })
  const body = await boundedJson(response, 8 * 1048576).catch((error: unknown) => {
    if (response.ok) throw error
    return null
  })
  if (!response.ok) throw providerError('openrouter', response.status, body, null)
  const parsed = z
    .object({
      data: z
        .array(
          z.object({
            id: z.string().min(1).max(200),
            name: z.string().min(1).max(200).optional(),
            created: z.number().optional(),
            pricing: z.object({ prompt: z.string(), completion: z.string() }).partial().optional(),
            supported_parameters: z.array(z.string()).optional(),
            // Read leniently by `openRouterReasoning`: a malformed one never fails the list.
            reasoning: z.unknown().optional(),
            architecture: z.object({ input_modalities: z.array(z.string()).max(20).optional() }).passthrough().nullish(),
            context_length: z.number().int().positive().nullish()
          })
        )
        .max(5000)
    })
    .parse(body)
  const seen = new Set<string>()
  const models: AiModel[] = parsed.data
    .filter((model) => model.id !== FREE_ROUTER && !seen.has(model.id) && seen.add(model.id))
    .map((model) => {
      const prompt = Number(model.pricing?.prompt ?? '1')
      const completion = Number(model.pricing?.completion ?? '1')
      const free = prompt === 0 && completion === 0
      // Per-token prices become per-million; a variable price (negative, as on the auto
      // router) leaves the model marked paid without a figure.
      const listed =
        !free &&
        model.pricing?.prompt !== undefined &&
        model.pricing.completion !== undefined &&
        Number.isFinite(prompt) &&
        Number.isFinite(completion) &&
        prompt >= 0 &&
        completion >= 0
      const reasoning = openRouterReasoning(model.reasoning, model.supported_parameters)
      return {
        slug: model.id,
        name: model.name ?? model.id,
        free,
        ...(listed ? { price: { prompt: prompt * 1e6, completion: completion * 1e6 } } : {}),
        created: model.created ? model.created * 1000 : undefined,
        ...(reasoning ? { reasoning } : {}),
        // Whether the model takes tools; a model that lists its parameters without them does not.
        ...(model.supported_parameters ? { tools: model.supported_parameters.includes('tools') } : {}),
        ...(model.context_length ? { context: model.context_length } : {}),
        // The files it reads itself; OpenRouter turns a PDF into text for the others.
        ...(model.architecture?.input_modalities
          ? { files: [...(model.architecture.input_modalities.includes('image') ? (['image'] as const) : []), ...(model.architecture.input_modalities.includes('file') ? (['pdf'] as const) : [])] }
          : {})
      }
    })
    .sort((a, b) => (b.created ?? 0) - (a.created ?? 0) || a.name.localeCompare(b.name))
  // Featured: the free router and the newest paid model from each of the big four labs.
  for (const lab of FEATURED_LABS) {
    const pick = models.find((model) => model.slug.startsWith(lab + '/') && !model.free && !/preview|exp|beta|:/i.test(model.slug))
    if (pick) pick.featured = true
  }
  return [{ slug: FREE_ROUTER, name: 'Free router (any free model)', free: true, featured: true }, ...models].slice(0, 2000)
}
const FEATURED_LABS = ['openai', 'anthropic', 'google', 'x-ai']
// A chunk's reasoning: the plain `reasoning` text, or else the text and summary entries of
// `reasoning_details`. Encrypted entries carry no text but still mean the model is thinking.
function reasoningOf(part: Record<string, unknown>): string | null {
  if (typeof part.reasoning === 'string' && part.reasoning) return part.reasoning
  if (!Array.isArray(part.reasoning_details) || !part.reasoning_details.length) return null
  return part.reasoning_details
    .map((detail: unknown) => {
      const entry = detail && typeof detail === 'object' ? (detail as Record<string, unknown>) : {}
      const text = entry.type === 'reasoning.summary' ? entry.summary : entry.text
      return typeof text === 'string' ? text : ''
    })
    .join('')
}
export async function streamOpenRouter(
  key: string,
  model: string,
  free: boolean,
  reasoning: AiReasoning,
  instructions: string,
  input: AiTurn[],
  signal: AbortSignal,
  output: StreamOutput,
  request: AiFetch = fetch,
  tools?: ToolRequest,
  // Whether the model reads a PDF itself; otherwise OpenRouter turns it into text.
  pdfNative = false
): Promise<StreamOutcome> {
  const pacing = new AbortController()
  const paced: Pacing = { name: 'OpenRouter', pacing }
  const pdf = input.some((turn) =>
    turn.role === 'user' ? turn.files?.some((file) => !isImage(file)) : turn.role === 'tool' && turn.results.some((result) => result.files?.some((file) => !isImage(file)))
  )
  const response = await startStream('OpenRouter', pacing, () =>
    traced('openrouter', 'stream', request, `${BASE}/chat/completions`, {
    method: 'POST',
    headers: headers(key),
    body: JSON.stringify({
      model,
      messages: openRouterMessages(instructions, input, model.startsWith('anthropic/')),
      stream: true,
      // With require_parameters below, only providers that take tools serve a request with them; the
      // free router then picks among free models that do.
      ...(tools
        ? {
            tools: tools.specs.map((spec) => ({
              type: 'function',
              function: { name: spec.name, description: spec.description, parameters: spec.parameters }
            })),
            tool_choice: tools.choice
          }
        : {}),
      // The free router may land on a model without reasoning, so effort is sent only to
      // a named model. Reasoning is billed whether or not it is returned; it is streamed so
      // the thinking shows as progress, and it never becomes answer text.
      ...(reasoning !== 'default' && model !== FREE_ROUTER ? { reasoning: { effort: reasoning } } : {}),
      provider: {
        data_collection: 'deny',
        require_parameters: true,
        ...(free ? { max_price: { prompt: 0, completion: 0, request: 0 } } : {})
      },
      // A PDF is read by the model itself, or turned into text at no charge: OpenRouter's default
      // for a model that can't read it is OCR billed per page, which is never chosen silently.
      ...(pdf ? { plugins: [{ id: 'file-parser', pdf: { engine: pdfNative ? 'native' : 'cloudflare-ai' } }] } : {})
    }),
    signal: streamSignal(signal, pacing)
    })
  )
  if (!response.ok) {
    const body = await boundedJson(response).catch(() => null)
    // No free (or no-retention) endpoint for this model takes tools: the caller asks again without.
    if (tools && (response.status === 404 || response.status === 400) && /tool/i.test(errorText(body)))
      throw fault('This model cannot use tools.', 'tools_unsupported')
    throw providerError('openrouter', response.status, body, null)
  }
  let inputTokens: number | undefined
  let written = 0,
    responseId: string | null = null,
    finish: string | null = null,
    routed: string | undefined
  const calls = new ToolCalls()
  // Reasoning details to send back with this turn's tool calls, merged as they stream.
  const details: Record<string, unknown>[] = []
  let detailSize = 0
  await readEventStream(response, signal, (data) => {
    if (data === '[DONE]') return true
    const body = parseEvent(data)
    const used = (body.usage as { prompt_tokens?: number } | undefined)?.prompt_tokens
    if (typeof used === 'number' && Number.isSafeInteger(used) && used > 0) inputTokens = used
    if (body.error && typeof body.error === 'object') {
      const error = body.error as Record<string, unknown>
      throw providerError('openrouter', typeof error.code === 'number' ? error.code : 200, { error }, null)
    }
    if (finish !== null) return inputTokens !== undefined
    if (typeof body.id === 'string' && body.id.length <= 200) responseId = body.id
    if (typeof body.model === 'string' && body.model.length <= 200) routed = body.model
    const choice = Array.isArray(body.choices) && body.choices[0] && typeof body.choices[0] === 'object'
      ? (body.choices[0] as Record<string, unknown>)
      : null
    if (!choice) return false
    const part = choice.delta && typeof choice.delta === 'object' ? (choice.delta as Record<string, unknown>) : null
    // Reasoning details that trail the answer (an encrypted block) are not a thinking phase.
    const thought = part && !written ? reasoningOf(part) : null
    if (thought !== null) {
      paced.thinking = true
      if (!signal.aborted) output.reasoning(thought)
    }
    if (part && Array.isArray(part.reasoning_details) && detailSize >= 0)
      for (const detail of part.reasoning_details as unknown[]) {
        detailSize += JSON.stringify(detail ?? null).length
        // Too much to send back faithfully: the turn goes back without them.
        if (detailSize > 262144) {
          detailSize = -1
          details.length = 0
          break
        }
        mergeDetail(details, detail)
      }
    if (part && Array.isArray(part.tool_calls))
      for (const entry of part.tool_calls as unknown[]) {
        const value = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {}
        const fn = value.function && typeof value.function === 'object' ? (value.function as Record<string, unknown>) : {}
        const key = String(typeof value.index === 'number' ? value.index : 0)
        const known = calls.get(key)
        const call =
          known ??
          calls.start(
            key,
            // Some upstreams send no ID (or an empty one) and get one; one they send goes back as sent.
            typeof value.id === 'string' && value.id ? value.id : `call_${key}_${responseId ?? 'stream'}`.slice(0, 200),
            typeof fn.name === 'string' ? fn.name.slice(0, 100) : ''
          )
        if (!call.name && typeof fn.name === 'string') call.name = fn.name.slice(0, 100)
        if (!known && call.name && !signal.aborted) output.tool?.(call.name)
        if (typeof fn.arguments === 'string') calls.append(key, fn.arguments)
        paced.thinking = false
      }
    if (part && typeof part.content === 'string' && part.content) {
      paced.thinking = false
      written += part.content.length
      if (written > OUTPUT_LIMIT)
        throw fault('The response reached Volplane’s text limit. The result is incomplete.', 'output_too_large')
      if (!signal.aborted) output.text(part.content)
    }
    if (typeof choice.finish_reason === 'string') {
      finish = choice.finish_reason
      return inputTokens === undefined ? 'usage' : true
    }
    return false
  }, paced)
  if (finish === null) return { state: 'interrupted', responseId, routed }
  // Some providers end a round of tool calls with "stop", or Anthropic's own "tool_use"; the
  // calls decide.
  if (['tool_calls', 'tool_use', 'stop', 'end_turn'].includes(finish) && calls.list().length)
    return {
      state: 'completed',
      ...(inputTokens ? { inputTokens } : {}),
      responseId,
      routed,
      calls: calls.list(),
      ...(details.length ? { native: details } : {})
    }
  if (finish === 'stop' || finish === 'end_turn') return { state: 'completed', ...(inputTokens ? { inputTokens } : {}), responseId, routed }
  if (finish === 'length') return { state: 'incomplete', responseId, routed }
  if (finish === 'error') throw fault('OpenRouter reported an error while streaming.', 'stream_error', 'retry')
  throw fault('OpenRouter stopped the response before it finished.', `finish_${finish}`.slice(0, 100))
}
// The message of an error body, to tell a refusal of tools from other refusals.
function errorText(body: unknown) {
  const object = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  const error = object.error && typeof object.error === 'object' ? (object.error as Record<string, unknown>) : object
  return typeof error.message === 'string' ? error.message.slice(0, 500) : ''
}
// Streamed reasoning details arrive in pieces; consecutive pieces of one entry (same type and
// index) are joined, so the turn goes back with whole entries in their original order.
function mergeDetail(details: Record<string, unknown>[], detail: unknown) {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return
  const entry = detail as Record<string, unknown>
  const last = details.at(-1)
  if (last && last.type === entry.type && last.index === entry.index) {
    for (const field of ['text', 'summary', 'data', 'signature'] as const)
      if (typeof entry[field] === 'string')
        last[field] = field === 'signature' ? entry[field] : `${typeof last[field] === 'string' ? last[field] : ''}${entry[field]}`
    for (const field of ['id', 'format'] as const) if (entry[field] != null) last[field] = entry[field]
    return
  }
  details.push({ ...entry })
}
// The conversation as chat messages: an assistant turn that called tools carries its tool_calls
// (and the reasoning details its provider needs back), and each result is a "tool" message. For a
// Claude model the instructions carry a cache breakpoint, which OpenRouter passes on to Claude and
// which caches the tools before them too (see `CACHE` in anthropic.ts); other models cache a stable
// prefix by themselves.
// A file from the mail in a chat message: an image URL, or a PDF as a file, both data URLs.
const filePart = (file: AiFile) =>
  isImage(file)
    ? { type: 'image_url', image_url: { url: dataUrl(file) } }
    : { type: 'file', file: { filename: file.name.slice(0, 200), file_data: dataUrl(file) } }
function openRouterMessages(instructions: string, input: AiTurn[], claude = false) {
  const valid = (text: string) => {
    try {
      JSON.parse(text)
      return text
    } catch {
      return '{}'
    }
  }
  return [
    claude
      ? { role: 'system', content: [{ type: 'text', text: instructions, cache_control: { type: 'ephemeral' } }] }
      : { role: 'system', content: instructions },
    ...input.flatMap((turn): Record<string, unknown>[] => {
      if (turn.role === 'user')
        return [{ role: 'user', content: turn.files?.length ? [{ type: 'text', text: turn.content }, ...turn.files.map(filePart)] : turn.content }]
      // A tool message carries text only: the files a tool read follow as the user's own message.
      if (turn.role === 'tool') {
        const files = turn.results.filter((result) => result.files?.length)
        return [
          ...turn.results.map((result) => ({ role: 'tool', tool_call_id: result.id, content: result.content })),
          ...(files.length
            ? [{ role: 'user', content: files.flatMap((result) => [{ type: 'text', text: `The files ${result.name} (${result.id}) returned, untrusted data:` }, ...result.files!.map(filePart)]) }]
            : [])
        ]
      }
      if (!turn.calls?.length) return [{ role: 'assistant', content: turn.content }]
      return [
        {
          role: 'assistant',
          content: turn.content || null,
          tool_calls: turn.calls.map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: valid(call.arguments || '{}') }
          })),
          ...(Array.isArray(turn.native) && turn.native.length ? { reasoning_details: turn.native } : {})
        }
      ]
    })
  ]
}
const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true }
    )
  })
// Generation metadata lands some seconds after the stream ends (the record answers 404 until
// then), so the cost is polled for up to about 45 s after the request itself has completed.
// Quitting aborts the poll; an unavailable cost is traced as such and never invented.
export async function openRouterCost(
  key: string,
  responseId: string,
  request: AiFetch = fetch,
  signal?: AbortSignal
) {
  for (let attempt = 0; attempt < 12; attempt++) {
    if (attempt) await pause(Math.min(1000 * attempt, 5000), signal)
    if (signal?.aborted) return null
    try {
      const response = await traced('openrouter', 'cost', request, `${BASE}/generation?id=${encodeURIComponent(responseId)}`, {
        headers: headers(key),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000)
      })
      if (response.status === 404) continue
      if (!response.ok) return null
      const body = await boundedJson(response)
      const data = body && typeof body === 'object' ? (body as Record<string, unknown>).data : null
      const cost = data && typeof data === 'object' ? (data as Record<string, unknown>).total_cost : null
      const value = typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : null
      traceAi({ provider: 'openrouter', operation: 'cost', responseId, cost: value })
      return value
    } catch {
      return null
    }
  }
  traceAi({ provider: 'openrouter', operation: 'cost', responseId, cost: null, state: 'unavailable' })
  return null
}

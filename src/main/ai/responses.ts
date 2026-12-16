import { z } from 'zod'
import { openAiReasoning, type AiModel, type AiReasoning } from '../../shared/ai'
import { boundedJson, fault, providerError, traced, type AiFetch } from './errors'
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
export type { AiTurn, StreamOutcome } from './sse'

// OpenAI through the Responses API with the user's own key. Only `response.completed`
// is success; `[DONE]` and EOF are not. A reasoning model announces a `reasoning` output
// item while it thinks; its text arrives only as reasoning summaries, which are not
// requested, so the phase is reported without text. Tools are function tools; a call streams as a
// `function_call` output item whose arguments arrive as deltas, and its result goes back as a
// `function_call_output` item with the same call ID. Nothing is stored at OpenAI (`store: false`),
// so each round sends the whole conversation, the earlier calls and their outputs included.
// The same adapter serves the ChatGPT plan (`route: 'chatgpt'`, the signed-in account's access token
// in place of a key): there the function tools go as one namespace, and no field the plan refuses
// (see docs/agents/ai-providers.md) is ever sent.
const CHAT_MODEL = /^(gpt-|o\d|chatgpt-)/
const NOT_CHAT = /(audio|realtime|transcri|tts|image|embedding|moderation|instruct|search|codex|dall-e|whisper|sora)/
// Reasoning models take encrypted reasoning items back with a round's tool outputs; an older chat
// model rejects the request that asks for them. An effort level goes only to a model that lists
// it (`openAiReasoning`); a model's reasoning item can still be returned at the default.
const REASONING = /^(gpt-[5-9]|gpt-\d{2}|o\d)/
// "gpt-6.1-sol" sorts above "gpt-6-astra" above "gpt-5.6-luna"; the o-series after them.
export const openAiVersion = (id: string) => {
  const match = /^gpt-(\d+(?:\.\d+)?)/.exec(id)
  if (match) return Number(match[1])
  const o = /^o(\d+)/.exec(id)
  return o ? Number(o[1]) / 100 : 0
}
export async function openAiModels(key: string, request: AiFetch, signal: AbortSignal): Promise<AiModel[]> {
  const response = await traced('openai', 'models', request, 'https://api.openai.com/v1/models', {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)])
  })
  const body = await boundedJson(response, 4 * 1048576).catch((error: unknown) => {
    if (response.ok) throw error
    return null
  })
  if (!response.ok) throw providerError('openai', response.status, body, response.headers.get('x-request-id'))
  const parsed = z
    .object({
      data: z.array(z.object({ id: z.string().min(1).max(200), created: z.number().optional() })).max(5000)
    })
    .parse(body)
  const seen = new Set<string>()
  const models = parsed.data
    .filter((model) => CHAT_MODEL.test(model.id) && !NOT_CHAT.test(model.id) && !seen.has(model.id) && seen.add(model.id))
    .sort(
      (a, b) =>
        openAiVersion(b.id) - openAiVersion(a.id) || (b.created ?? 0) - (a.created ?? 0) || a.id.localeCompare(b.id)
    )
    .slice(0, 500)
    .map((model) => {
      // The list carries ids only, so a model's levels come from its family (`openAiReasoning`).
      const reasoning = openAiReasoning(model.id)
      return {
        slug: model.id,
        name: model.id,
        created: model.created ? model.created * 1000 : undefined,
        ...(reasoning ? { reasoning } : {})
      }
    })
  // The newest family's plain ids lead; dated snapshots stay in the full list.
  let featured = 0
  for (const model of models) {
    if (featured >= 4) break
    if (!/-\d{4}-\d{2}-\d{2}$/.test(model.slug)) {
      ;(model as AiModel).featured = true
      featured++
    }
  }
  return models
}
// ChatGPT plan models, with the signed-in account's access token: the ones ChatGPT lists for apps
// (`visibility: "list"`), in its own order, by `slug`. Their effort levels come from the same family
// table as OpenAI's.
export async function chatGptModels(token: string, request: AiFetch, signal: AbortSignal): Promise<AiModel[]> {
  const response = await traced('chatgpt', 'models', request, 'https://api.openai.com/v1/models', {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)])
  })
  const body = await boundedJson(response, 4 * 1048576).catch((error: unknown) => {
    if (response.ok) throw error
    return null
  })
  if (!response.ok) throw providerError('chatgpt', response.status, body, response.headers.get('x-request-id'))
  const parsed = z
    .object({
      models: z
        .array(
          z.object({
            slug: z.string().min(1).max(200),
            display_name: z.string().max(200).nullish(),
            visibility: z.string().max(40).nullish(),
            context_window: z.number().int().positive().nullish()
          })
        )
        .max(2000)
    })
    .parse(body)
  const seen = new Set<string>()
  return parsed.models
    .filter((model) => model.visibility === 'list' && !seen.has(model.slug) && seen.add(model.slug))
    .slice(0, 500)
    .map((model) => {
      const reasoning = openAiReasoning(model.slug)
      return { slug: model.slug, name: model.display_name?.trim() || model.slug, ...(model.context_window ? { context: model.context_window } : {}), ...(reasoning ? { reasoning } : {}) }
    })
}
// ChatGPT takes function tools grouped in a namespace; its calls name the function and, apart, the
// namespace, which goes back with the call in the next round.
export const TOOL_NAMESPACE = 'volplane'
export type ResponsesRoute = 'openai' | 'chatgpt'
export async function streamResponse(
  key: string,
  model: string,
  reasoning: AiReasoning,
  instructions: string,
  input: AiTurn[],
  signal: AbortSignal,
  output: StreamOutput,
  request: AiFetch = fetch,
  tools?: ToolRequest,
  route: ResponsesRoute = 'openai'
): Promise<StreamOutcome> {
  const name = route === 'chatgpt' ? 'ChatGPT' : 'OpenAI'
  const namespace = route === 'chatgpt' ? TOOL_NAMESPACE : undefined
  const functions = tools?.specs.map((spec) => ({
    type: 'function',
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    strict: false
  }))
  const pacing = new AbortController()
  const paced: Pacing = { name, pacing }
  const response = await startStream(name, pacing, () =>
    traced(route, 'stream', request, 'https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        instructions,
        // Input message items; earlier answers are assistant messages, tool calls and their results
        // function call items.
        input: responseItems(input, namespace),
        store: false,
        stream: true,
        // Reasoning items come back with their encrypted content, so a round of tool calls can send
        // them back with its outputs without OpenAI storing anything.
        ...(tools && REASONING.test(model) ? { include: ['reasoning.encrypted_content'] } : {}),
        ...(tools
          ? {
              tools: namespace
                ? [{ type: 'namespace', name: namespace, description: 'Volplane mail tools.', tools: functions }]
                : functions,
              tool_choice: tools.choice
            }
          : {}),
        // `reasoning.effort`, only a level the model's family takes (none for chat and older models).
        ...(reasoning !== 'default' && openAiReasoning(model)?.levels.includes(reasoning)
          ? { reasoning: { effort: reasoning } }
          : {})
      }),
      signal: streamSignal(signal, pacing)
    })
  )
  const requestId = response.headers.get('x-request-id')
  if (!response.ok)
    throw providerError(route, response.status, await boundedJson(response).catch(() => null), requestId)
  let written = 0,
    outcome: StreamOutcome | null = null
  const calls = new ToolCalls()
  // The round's output items in order, as a tool round sends them back (see `responseItems`).
  const order: ResponsesOutput = []
  const place = (body: Record<string, unknown>, entry: ResponsesOutput[number]) => {
    if (typeof body.output_index === 'number' && body.output_index >= 0 && body.output_index < 64)
      order[body.output_index] = entry
    else order.push(entry)
  }
  const item = (body: Record<string, unknown>) =>
    body.item && typeof body.item === 'object' ? (body.item as Record<string, unknown>) : null
  const text = (value: unknown) => (typeof value === 'string' ? value : '')
  const ended = await readEventStream(response, signal, (data) => {
    if (data === '[DONE]') return false
    const body = parseEvent(data)
    if (body.type === 'response.output_text.delta') {
      if (typeof body.delta !== 'string') throw new Error('Invalid delta')
      paced.thinking = false
      written += body.delta.length
      if (written > OUTPUT_LIMIT)
        throw fault('The response reached Volplane’s text limit. The result is incomplete.', 'output_too_large')
      if (!signal.aborted) output.text(body.delta)
      return false
    }
    // A function call item announces its name and call ID; its arguments follow as deltas and are
    // final in the item's done event.
    const call = item(body)
    if (
      (body.type === 'response.output_item.added' || body.type === 'response.output_item.done') &&
      call?.type === 'function_call'
    ) {
      if (typeof call.id !== 'string' || typeof call.call_id !== 'string' || typeof call.name !== 'string')
        throw new Error('Invalid function call')
      const started = !calls.get(call.id)
      // A namespaced call may also come back qualified ("volplane.search_mail").
      const called = namespace && call.name.startsWith(`${namespace}.`) ? call.name.slice(namespace.length + 1) : call.name
      calls.start(call.id, call.call_id, called.slice(0, 100))
      if (body.type === 'response.output_item.done') {
        calls.set(call.id, text(call.arguments))
        place(body, { type: 'function_call', callId: call.call_id })
      }
      paced.thinking = false
      if (started && !signal.aborted) output.tool?.(called)
      return false
    }
    if (body.type === 'response.function_call_arguments.delta' && typeof body.item_id === 'string') {
      calls.append(body.item_id, text(body.delta))
      return false
    }
    if (body.type === 'response.function_call_arguments.done' && typeof body.item_id === 'string') {
      calls.set(body.item_id, text(body.arguments))
      return false
    }
    if (body.type === 'response.output_item.added' && item(body)?.type === 'reasoning') {
      paced.thinking = true
      if (!signal.aborted) output.reasoning('')
      return false
    }
    if (body.type === 'response.output_item.done' && item(body)?.type === 'reasoning') {
      paced.thinking = false
      const reasoning = item(body)!
      if (typeof reasoning.id === 'string')
        place(body, {
          type: 'reasoning',
          item: {
            type: 'reasoning',
            id: reasoning.id,
            summary: Array.isArray(reasoning.summary) ? reasoning.summary : [],
            ...(typeof reasoning.encrypted_content === 'string'
              ? { encrypted_content: reasoning.encrypted_content }
              : {}),
            ...(Array.isArray(reasoning.content) ? { content: reasoning.content } : {})
          }
        })
      return false
    }
    if (body.type === 'response.output_item.done' && item(body)?.type === 'message') {
      place(body, { type: 'message' })
      return false
    }
    if (body.type === 'response.reasoning_summary_text.delta' || body.type === 'response.reasoning_text.delta') {
      if (typeof body.delta === 'string' && !signal.aborted) output.reasoning(body.delta)
      return false
    }
    if (body.type === 'response.completed' || body.type === 'response.failed' || body.type === 'response.incomplete') {
      const result =
        body.response && typeof body.response === 'object' ? (body.response as Record<string, unknown>) : null
      if (!result || typeof result.id !== 'string' || result.id.length > 200)
        throw new Error('Invalid terminal response')
      if (body.type === 'response.failed') throw providerError(route, 200, { error: result.error }, requestId)
      if (body.type === 'response.completed' && result.status !== 'completed')
        throw new Error('Conflicting response status')
      const listed = calls.list()
      const inputTokens = (result.usage as {input_tokens?: number} | undefined)?.input_tokens
      outcome = {
        ...(typeof inputTokens === 'number' && Number.isSafeInteger(inputTokens) && inputTokens > 0 ? { inputTokens } : {}),
        state: body.type === 'response.completed' ? 'completed' : 'incomplete',
        responseId: result.id,
        calls: listed,
        ...(listed.length ? { native: order.filter(Boolean) } : {})
      }
      return true
    }
    if (body.type === 'error') throw providerError(route, 200, { error: body }, requestId)
    return false
  }, paced)
  return ended === 'terminal' && outcome ? outcome : { state: 'interrupted', responseId: null }
}

// A tool round's output items in the order OpenAI returned them: its reasoning items (sent back
// whole, as reasoning models require with function call outputs), and where its answer text and
// each function call stood.
type ResponsesOutput = (
  | { type: 'reasoning'; item: Record<string, unknown> }
  | { type: 'message' }
  | { type: 'function_call'; callId: string }
)[]
// The conversation as Responses input items. An assistant turn that called tools goes back as its
// output items in their order, reasoning items included; function calls without their item IDs.
// A file from the mail as OpenAI reads it: an input image, or a PDF as an input file.
const filePart = (file: AiFile) =>
  isImage(file)
    ? { type: 'input_image', image_url: dataUrl(file) }
    : { type: 'input_file', filename: file.name.slice(0, 200), file_data: dataUrl(file) }
function responseItems(input: AiTurn[], namespace?: string) {
  return input.flatMap((turn): Record<string, unknown>[] => {
    if (turn.role === 'user')
      return [{ role: 'user', content: turn.files?.length ? [...turn.files.map(filePart), { type: 'input_text', text: turn.content }] : turn.content }]
    // Files a tool read follow its result as the user's own input, each named by its call.
    if (turn.role === 'tool') {
      const files = turn.results.filter((result) => result.files?.length)
      return [
        ...turn.results.map((result) => ({ type: 'function_call_output', call_id: result.id, output: result.content })),
        ...(files.length
          ? [{ role: 'user', content: files.flatMap((result) => [{ type: 'input_text', text: `The files ${result.name} (${result.id}) returned, untrusted data:` }, ...result.files!.map(filePart)]) }]
          : [])
      ]
    }
    const message = turn.content || !turn.calls?.length ? [{ role: 'assistant', content: turn.content }] : []
    const calls = new Map(
      (turn.calls ?? []).map((call) => [
        call.id,
        { type: 'function_call', call_id: call.id, name: call.name, ...(namespace ? { namespace } : {}), arguments: call.arguments }
      ])
    )
    const items: Record<string, unknown>[] = []
    let texted = false
    for (const entry of Array.isArray(turn.native) ? (turn.native as ResponsesOutput) : []) {
      if (entry.type === 'reasoning') items.push(entry.item)
      else if (entry.type === 'message' && !texted) {
        items.push(...message)
        texted = true
      } else if (entry.type === 'function_call' && calls.has(entry.callId)) {
        if (!texted) items.push(...message)
        texted = true
        items.push(calls.get(entry.callId)!)
        calls.delete(entry.callId)
      }
    }
    return [...items, ...(texted ? [] : message), ...calls.values()]
  })
}

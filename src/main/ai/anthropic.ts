import { z } from 'zod'
import { anthropicOutput, anthropicReasoning, type AiEffort, type AiModel, type AiReasoning } from '../../shared/ai'
import { boundedJson, fault, providerError, traceAi, traced, type AiFetch } from './errors'
import {
  OUTPUT_LIMIT,
  ToolCalls,
  parseEvent,
  readEventStream,
  startStream,
  streamSignal,
  isImage,
  type AiFile,
  type AiTurn,
  type Pacing,
  type StreamOutcome,
  type StreamOutput,
  type ToolRequest
} from './sse'

// Anthropic through the Messages API with the user's own key. Success is `message_stop`
// after a `message_delta` whose stop reason is a natural end of turn. Models that think
// stream a `thinking` block first; its text is empty unless thinking display is on, so the
// block start alone marks the phase. A tool call is a `tool_use` block whose input streams as
// `input_json_delta` and ends the turn with stop reason `tool_use`; its result goes back in the next
// user turn as a `tool_result` block. The assistant turn that called tools is sent back with all of
// its blocks in order, thinking blocks and their signatures included, as Claude requires.
const VERSION = '2023-06-01'
// Prompt caching. Claude renders tools, then system, then messages, and reads a prefix it has seen
// in the last five minutes from cache at a tenth of the input price or less; writing one costs a
// quarter more. Breakpoints, three at most of the four allowed:
// - the instructions, which also caches the tools before them: both are the same for every request
//   of a kind (dates, what is on screen and mail go in the user's turn, never in them);
// - the end of a chat's earlier turns, read back by its next question;
// - in a round that may call tools, the end of the conversation, read back by the next round.
// A one-shot request's own prompt is never marked. A prefix below the model's minimum (512 tokens
// on the newest models, up to 4,096 on older ones) is silently not cached and costs nothing extra.
const CACHE = { type: 'ephemeral' } as const
const headers = (key: string) => ({
  'x-api-key': key,
  'anthropic-version': VERSION,
  'Content-Type': 'application/json'
})
const Support = z.object({ supported: z.boolean() }).nullish()
const EffortCapability = z.object({
  effort: z.object({ supported: z.boolean(), low: Support, medium: Support, high: Support, xhigh: Support, max: Support })
})
// The effort levels the Models API says a model takes (`capabilities.effort`), lowest first; none
// when it says the model takes no effort setting, undefined when the list carries no capabilities
// (the family table in `anthropicReasoning` answers then).
export function listedEfforts(capabilities: unknown): AiEffort[] | undefined {
  const parsed = EffortCapability.safeParse(capabilities)
  if (!parsed.success) return undefined
  const { effort } = parsed.data
  return effort.supported ? (['low', 'medium', 'high', 'xhigh', 'max'] as const).filter((level) => effort[level]?.supported) : []
}
// The files the Models API says a model reads (`image_input`, `pdf_input`); nothing when it says
// nothing, and `fileInputs` decides.
const FileCapability = z.object({ image_input: z.object({ supported: z.boolean() }), pdf_input: z.object({ supported: z.boolean() }) })
function listedFiles(capabilities: unknown): { files?: ('image' | 'pdf')[] } {
  const parsed = FileCapability.safeParse(capabilities)
  if (!parsed.success) return {}
  return { files: [...(parsed.data.image_input.supported ? (['image'] as const) : []), ...(parsed.data.pdf_input.supported ? (['pdf'] as const) : [])] }
}
export async function anthropicModels(key: string, request: AiFetch, signal: AbortSignal): Promise<AiModel[]> {
  const response = await traced('anthropic', 'models', request, 'https://api.anthropic.com/v1/models?limit=100', {
    headers: headers(key),
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)])
  })
  const body = await boundedJson(response, 1048576).catch((error: unknown) => {
    if (response.ok) throw error
    return null
  })
  if (!response.ok) throw providerError('anthropic', response.status, body, response.headers.get('request-id'))
  const parsed = z
    .object({
      data: z
        .array(
          z.object({
            id: z.string().min(1).max(200),
            display_name: z.string().min(1).max(200).optional(),
            created_at: z.string().optional(),
            capabilities: z.unknown().optional(),
            max_tokens: z.number().int().positive().nullish(),
            max_input_tokens: z.number().int().positive().nullish()
          })
        )
        .max(500)
    })
    .parse(body)
  const seen = new Set<string>()
  return parsed.data
    .filter((model) => !seen.has(model.id) && seen.add(model.id))
    .sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
    .slice(0, 500)
    .map((model, index) => {
      const reasoning = anthropicReasoning(model.id, listedEfforts(model.capabilities))
      return {
        slug: model.id,
        name: model.display_name ?? model.id,
        created: model.created_at ? Date.parse(model.created_at) || undefined : undefined,
        // The newest four releases lead the picker.
        featured: index < 4,
        ...(reasoning ? { reasoning } : {}),
        ...(model.max_tokens ? { output: model.max_tokens } : {}),
        ...(model.max_input_tokens ? { context: model.max_input_tokens } : {}),
        ...listedFiles(model.capabilities)
      }
    })
}
export async function streamAnthropic(
  key: string,
  model: string,
  reasoning: AiReasoning,
  instructions: string,
  input: AiTurn[],
  signal: AbortSignal,
  output: StreamOutput,
  request: AiFetch = fetch,
  tools?: ToolRequest,
  // The model's own output maximum; none is set lower.
  maxTokens = anthropicOutput(model)
): Promise<StreamOutcome> {
  const pacing = new AbortController()
  const paced: Pacing = { name: 'Anthropic', pacing }
  const response = await startStream('Anthropic', pacing, () =>
    traced('anthropic', 'stream', request, 'https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: headers(key),
      // Effort is a top-level output_config setting; `default` leaves it to the model. Turns
      // alternate user and assistant, starting and ending with the user.
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        system: [{ type: 'text', text: instructions, cache_control: CACHE }],
        messages: anthropicMessages(input, tools?.choice === 'auto'),
        stream: true,
        ...(tools
          ? {
              tools: tools.specs.map((spec) => ({
                name: spec.name,
                description: spec.description,
                input_schema: spec.parameters
              })),
              tool_choice: { type: tools.choice }
            }
          : {}),
        ...(reasoning !== 'default' ? { output_config: { effort: reasoning } } : {})
      }),
      signal: streamSignal(signal, pacing)
    })
  )
  const requestId = response.headers.get('request-id')
  if (!response.ok)
    throw providerError('anthropic', response.status, await boundedJson(response).catch(() => null), requestId)
  let written = 0,
    responseId: string | null = null,
    stopReason: string | null = null
  // Token counts as Claude reports them: `input` is only the part read at full price, after the
  // cache's writes and reads. Traced as numbers only.
  const usage = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }
  const count = (value: unknown) => {
    const part = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
    const read = (field: string) => (typeof part[field] === 'number' && Number.isFinite(part[field]) ? part[field] : null)
    usage.input = read('input_tokens') ?? usage.input
    usage.cacheWrite = read('cache_creation_input_tokens') ?? usage.cacheWrite
    usage.cacheRead = read('cache_read_input_tokens') ?? usage.cacheRead
    usage.output = read('output_tokens') ?? usage.output
  }
  const calls = new ToolCalls()
  // The assistant turn's content blocks by index, for sending back with its tool results.
  const blocks: Record<string, unknown>[] = []
  const ended = await readEventStream(response, signal, (data) => {
    const body = parseEvent(data)
    switch (body.type) {
      case 'message_start': {
        const message = body.message && typeof body.message === 'object' ? (body.message as Record<string, unknown>) : null
        if (message && typeof message.id === 'string' && message.id.length <= 200) responseId = message.id
        count(message?.usage)
        return false
      }
      case 'content_block_start': {
        const block =
          body.content_block && typeof body.content_block === 'object'
            ? (body.content_block as Record<string, unknown>)
            : null
        const index = typeof body.index === 'number' ? body.index : blocks.length
        if (block?.type === 'thinking' || block?.type === 'redacted_thinking') {
          paced.thinking = true
          if (!signal.aborted) output.reasoning(typeof block.thinking === 'string' ? block.thinking : '')
          blocks[index] =
            block.type === 'thinking'
              ? { type: 'thinking', thinking: typeof block.thinking === 'string' ? block.thinking : '', signature: typeof block.signature === 'string' ? block.signature : '' }
              : { type: 'redacted_thinking', data: typeof block.data === 'string' ? block.data : '' }
        } else if (block?.type === 'tool_use') {
          if (typeof block.id !== 'string' || typeof block.name !== 'string') throw new Error('Invalid tool use')
          calls.start(String(index), block.id, block.name.slice(0, 100))
          blocks[index] = { type: 'tool_use', id: block.id, name: block.name, input: {} }
          paced.thinking = false
          if (!signal.aborted) output.tool?.(block.name)
        } else if (block?.type === 'text') blocks[index] = { type: 'text', text: typeof block.text === 'string' ? block.text : '' }
        return false
      }
      case 'content_block_delta': {
        const part = body.delta && typeof body.delta === 'object' ? (body.delta as Record<string, unknown>) : null
        const block = typeof body.index === 'number' ? blocks[body.index] : undefined
        if (part?.type === 'text_delta') {
          if (typeof part.text !== 'string') throw new Error('Invalid delta')
          paced.thinking = false
          written += part.text.length
          if (written > OUTPUT_LIMIT)
            throw fault('The response reached Volplane’s text limit. The result is incomplete.', 'output_too_large')
          if (block?.type === 'text') block.text = `${block.text as string}${part.text}`
          if (!signal.aborted) output.text(part.text)
        } else if (part?.type === 'thinking_delta' && typeof part.thinking === 'string') {
          if (block?.type === 'thinking') block.thinking = `${block.thinking as string}${part.thinking}`
          if (!signal.aborted) output.reasoning(part.thinking)
        } else if (part?.type === 'signature_delta' && typeof part.signature === 'string') {
          if (block?.type === 'thinking') block.signature = `${block.signature as string}${part.signature}`
        } else if (part?.type === 'input_json_delta' && typeof part.partial_json === 'string')
          calls.append(String(body.index), part.partial_json)
        return false
      }
      case 'content_block_stop': {
        paced.thinking = false
        const block = typeof body.index === 'number' ? blocks[body.index] : undefined
        const call = calls.get(String(body.index))
        if (block?.type === 'tool_use' && call) block.input = parsedInput(call.arguments)
        return false
      }
      case 'message_delta': {
        const part = body.delta && typeof body.delta === 'object' ? (body.delta as Record<string, unknown>) : null
        if (part && typeof part.stop_reason === 'string') stopReason = part.stop_reason
        // Its usage is cumulative and replaces message_start's.
        count(body.usage)
        return false
      }
      case 'message_stop':
        return true
      case 'error':
        throw providerError('anthropic', 200, body, requestId)
      default:
        return false
    }
  }, paced)
  const inputTokens = usage.input + usage.cacheWrite + usage.cacheRead
  traceAi({ provider: 'anthropic', operation: 'usage', responseId, usage })
  if (ended !== 'terminal') return { state: 'interrupted', responseId }
  if (stopReason === 'refusal') throw fault('Anthropic declined to answer this request.', 'refusal')
  // The answer was cut off: by the output limit, or by the model's context window filling up.
  if (stopReason === 'max_tokens' || stopReason === 'model_context_window_exceeded')
    return { state: 'incomplete', responseId }
  if (stopReason === 'tool_use' && calls.list().length)
    return {
      state: 'completed',
      ...(inputTokens ? { inputTokens } : {}),
      responseId,
      calls: calls.list(),
      // Claude refuses empty text blocks sent back.
      native: blocks.filter((block) => block && !(block.type === 'text' && !block.text))
    }
  if (stopReason === 'end_turn' || stopReason === 'stop_sequence') return { state: 'completed', ...(inputTokens ? { inputTokens } : {}), responseId }
  throw new Error('Conflicting stop reason')
}
// A tool call's input as the object Claude wrote; arguments that are not a JSON object go back as
// an empty one (the call itself is answered with an error).
function parsedInput(text: string) {
  try {
    const value: unknown = JSON.parse(text || '{}')
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}
// The conversation as Messages turns: text as a text block, an assistant turn that called tools
// with its content blocks, and tool results as a user turn of tool_result blocks. The turn before
// the question (the end of a chat's earlier turns) carries a cache breakpoint, and so does the last
// turn when `tail` is set. Text goes as a block either way, so a turn is the same bytes in the next
// request, where its breakpoint has moved on.
// A file from the mail as Claude reads it: an image block, or a PDF as a document block.
const fileBlock = (file: AiFile) =>
  isImage(file)
    ? { type: 'image', source: { type: 'base64', media_type: file.mimeType, data: file.data } }
    : { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: file.data }, title: file.name.slice(0, 200) }
function anthropicMessages(input: AiTurn[], tail = false) {
  const question = input.findLastIndex((turn) => turn.role === 'user')
  // Claude refuses an empty text block; empty text stays a string, as before.
  const text = (content: string) => (content ? [{ type: 'text', text: content }] : content)
  const messages = input.map((turn): { role: string; content: unknown } => {
    // Files go before the words about them, as Claude's docs advise.
    if (turn.role === 'user')
      return { role: 'user', content: turn.files?.length ? [...turn.files.map(fileBlock), ...(turn.content ? [{ type: 'text', text: turn.content }] : [])] : text(turn.content) }
    if (turn.role === 'tool')
      return {
        role: 'user',
        content: turn.results.map((result) => ({
          type: 'tool_result',
          tool_use_id: result.id,
          content: result.files?.length ? [{ type: 'text', text: result.content }, ...result.files.map(fileBlock)] : result.content
        }))
      }
    if (!turn.calls?.length) return { role: 'assistant', content: text(turn.content) }
    const native = Array.isArray(turn.native) ? (turn.native as Record<string, unknown>[]) : null
    return {
      role: 'assistant',
      content: native ?? [
        ...(turn.content ? [{ type: 'text', text: turn.content }] : []),
        ...turn.calls.map((call) => ({ type: 'tool_use', id: call.id, name: call.name, input: parsedInput(call.arguments) }))
      ]
    }
  })
  return messages.map((message, index) =>
    index === question - 1 || (tail && index === messages.length - 1) ? cached(message) : message
  )
}
// A turn with a breakpoint on its last block that can carry one (not a thinking block). The blocks
// are copied: an assistant turn's own blocks go back unmarked in later rounds.
function cached(message: { role: string; content: unknown }) {
  if (!Array.isArray(message.content)) return message
  const blocks = [...(message.content as Record<string, unknown>[])]
  const at = blocks.findLastIndex((block) => block.type !== 'thinking' && block.type !== 'redacted_thinking')
  if (at < 0) return message
  blocks[at] = { ...blocks[at], cache_control: CACHE }
  return { ...message, content: blocks }
}

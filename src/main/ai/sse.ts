import { fault, type AiProviderError } from './errors'

// How long a streamed answer may take. Shared free models queue for a while before the
// first token and then produce slowly, so the limits are on starting and on silence, not
// on the whole answer: a slow stream that keeps sending is allowed to finish. The start
// deadline runs from the moment the stream opens to its first event; keepalive comments
// (": OPENROUTER PROCESSING") are transport liveness, not progress, so they do not extend
// it; after the first event any bytes reset the silence watchdog, keepalives included, as
// OpenRouter sends them while a model thinks without returning its reasoning. Any event
// counts as activity, reasoning included: a model that streams its thinking
// for minutes is never silent. One that thinks without streaming the text (OpenAI without
// reasoning summaries, Claude with omitted thinking) announces it, and while it does the
// silence allowance is `thinking` instead of `idle`. Tests shorten these.
export const STREAM_PACING = { start: 90000, idle: 60000, thinking: 300000, overall: 600000 }
// `thinking` is set by the adapter while the provider has announced a reasoning phase.
export type Pacing = { name: string; pacing: AbortController; thinking?: boolean }
// What a provider stream reports as it goes. `reasoning` carries thinking text, or '' when the
// provider only announces that the model is thinking; it is progress, never part of the answer.
// `tool` names a tool call the model started writing.
export type StreamOutput = {
  text: (delta: string) => void
  reasoning: (delta: string) => void
  tool?: (name: string) => void
}
// A tool the model may call: a name, what it does and a JSON schema for its arguments.
export type ToolSpec = { name: string; description: string; parameters: Record<string, unknown> }
// Tools offered with one request; `none` lets the model see them but not call one (the last round).
export type ToolRequest = { specs: ToolSpec[]; choice: 'auto' | 'none' }
// A call the model made, with its arguments as the JSON text it wrote.
export type ToolCall = { id: string; name: string; arguments: string }
// The conversation sent to a provider: earlier user and assistant turns, ending with the user's or
// with the results of the assistant's tool calls. An assistant turn that called tools carries the
// calls and, opaquely, what its provider needs back with them in the same request (Claude's
// thinking blocks, OpenRouter's reasoning details); it never leaves this request.
// A file that goes to the provider whole, base64: an image or a PDF from the user's mail.
export type AiFile = { name: string; mimeType: string; data: string }
export type AiTurn =
  | { role: 'user'; content: string; files?: AiFile[] }
  | { role: 'assistant'; content: string; calls?: ToolCall[]; native?: unknown }
  | { role: 'tool'; results: { id: string; name: string; content: string; files?: AiFile[] }[] }
// Where a file goes in each provider's shape: Claude takes an image or a document block, OpenAI an
// input image or file, chat completions an image URL or a file, each as a data URL or base64.
export const isImage = (file: AiFile) => file.mimeType.startsWith('image/')
export const dataUrl = (file: AiFile) => `data:${file.mimeType};base64,${file.data}`
// How a stream ended. `calls` holds the tool calls of a completed round that asked for tools.
export type StreamOutcome = {
  inputTokens?: number
  state: 'completed' | 'incomplete' | 'interrupted'
  responseId: string | null
  calls?: ToolCall[]
  native?: unknown
  // The model the provider actually used, when it says (OpenRouter's routers).
  routed?: string
}
// Bounds on what one round's tool calls may carry.
export const TOOL_CALLS = { perRound: 8, argumentCharacters: 32768 }
// A call ID as it goes back to the provider with the call's result: printable, without spaces, at
// most 200 characters, exactly as the provider sent it.
const CALL_ID = /^[\x21-\x7e]{1,200}$/
// Collects one round's tool calls as they stream, keyed by the provider's own index or ID. A call
// with a malformed ID or no name fails the round for every provider alike, so a turn never goes
// back with a call that has no result (or a result without its call).
export class ToolCalls {
  private calls = new Map<string, ToolCall>()
  start(key: string, id: string, name: string) {
    if (this.calls.has(key)) return this.calls.get(key)!
    if (this.calls.size >= TOOL_CALLS.perRound * 2)
      throw fault('The model asked for too many tools at once.', 'too_many_tools')
    const call = { id, name, arguments: '' }
    this.calls.set(key, call)
    return call
  }
  get(key: string) {
    return this.calls.get(key)
  }
  append(key: string, delta: string) {
    const call = this.calls.get(key)
    if (!call) return
    call.arguments += delta
    if (call.arguments.length > TOOL_CALLS.argumentCharacters)
      throw fault('A tool call was larger than Volplane accepts.', 'tool_call_too_large')
  }
  set(key: string, text: string) {
    const call = this.calls.get(key)
    if (!call) return
    if (text.length > TOOL_CALLS.argumentCharacters)
      throw fault('A tool call was larger than Volplane accepts.', 'tool_call_too_large')
    call.arguments = text
  }
  list() {
    const calls = [...this.calls.values()]
    if (calls.some((call) => !CALL_ID.test(call.id) || !call.name))
      throw fault('The model sent a tool call Volplane cannot answer. Try again.', 'invalid_tool_call', 'retry')
    return calls
  }
}
const seconds = (ms: number) => `${Math.round(ms / 1000)} seconds`
export const noResponse = (name: string) =>
  fault(`${name} did not start answering within ${seconds(STREAM_PACING.start)}. Try again.`, 'no_response', 'retry')
const stalled = (name: string, ms: number) =>
  fault(`${name} stopped sending for ${seconds(ms)}. Try again.`, 'stalled', 'retry')
// Resolves with the promise or, after `ms`, aborts the pacing controller and throws `error`.
export function withDeadline<T>(promise: Promise<T>, ms: number, error: AiProviderError, pacing: AbortController) {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        pacing.abort(error)
        reject(error)
      }, ms)
    })
  ]).finally(() => clearTimeout(timer))
}
// The signal a streaming request is sent with: the user's cancel, the pacing watchdog and
// an overall cap. A fetch that fails because the watchdog fired reports the watchdog's fault.
export function streamSignal(signal: AbortSignal, pacing: AbortController) {
  return AbortSignal.any([signal, pacing.signal, AbortSignal.timeout(STREAM_PACING.overall)])
}
export async function startStream(name: string, pacing: AbortController, request: () => Promise<Response>) {
  try {
    return await withDeadline(request(), STREAM_PACING.start, noResponse(name), pacing)
  } catch (error) {
    throw pacing.signal.aborted ? pacing.signal.reason : error
  }
}
// A bounded SSE reader that is independent of transport chunk boundaries. It hands
// each event's joined data lines to the handler; the handler returns true once it has
// seen the provider's terminal event. EOF without that event is an interrupted stream.
export async function readEventStream(
  response: Response,
  signal: AbortSignal,
  onEvent: (data: string, event: string | null) => boolean | 'usage',
  paced?: Pacing
): Promise<'terminal' | 'eof'> {
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream'))
    throw fault('The provider did not return a response stream.', 'invalid_stream', 'retry')
  const reader = response.body.getReader(),
    decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = '',
    total = 0,
    terminal = false,
    started = false
  // Some providers send usage just after the final choice. A missing
  // accounting packet must never stall a completed answer.
  let usageBy: number | undefined
  const block = (text: string) => {
    let event: string | null = null
    const data: string[] = []
    for (const line of text.split('\n')) {
      if (line.startsWith(':')) continue
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
    }
    if (!data.length) return
    started = true
    const result = onEvent(data.join('\n'), event)
    if (result === 'usage') usageBy ??= Date.now() + 250
    else if (result) terminal = true
  }
  const startBy = Date.now() + STREAM_PACING.start
  const next = () => {
    if (usageBy !== undefined) {
      const left = usageBy - Date.now()
      const end = { done: true as const, value: undefined }
      if (left <= 0) return Promise.resolve(end)
      let timer: ReturnType<typeof setTimeout>
      return Promise.race([
        reader.read().catch(() => end),
        new Promise<typeof end>(resolve => { timer = setTimeout(() => resolve(end), left) })
      ]).finally(() => clearTimeout(timer))
    }
    if (!paced) return reader.read()
    if (!started)
      return withDeadline(reader.read(), Math.max(0, startBy - Date.now()), noResponse(paced.name), paced.pacing)
    const quiet = paced.thinking ? STREAM_PACING.thinking : STREAM_PACING.idle
    return withDeadline(reader.read(), quiet, stalled(paced.name, quiet), paced.pacing)
  }
  try {
    while (!terminal) {
      if (signal.aborted) throw fault('The request was cancelled.', 'cancelled')
      const part = await next().catch((error: unknown) => {
        throw paced?.pacing.signal.aborted ? paced.pacing.signal.reason : error
      })
      if (part.done) break
      total += part.value.byteLength
      // Reasoning models stream their thinking as chunks that carry no text, so a long answer can
      // run to several megabytes of events; the cap bounds memory and time, and a stream that hits it
      // is retry-class so the free router re-rolls the model.
      if (total > 8388608)
        throw fault('The provider sent too much data before finishing. Try again.', 'stream_too_large', 'retry')
      buffer += decoder.decode(part.value, { stream: true }).replace(/\r\n/g, '\n')
      buffer = buffer.replace(/\r\n/g, '\n')
      let end: number
      while (!terminal && (end = buffer.indexOf('\n\n')) !== -1) {
        block(buffer.slice(0, end))
        buffer = buffer.slice(end + 2)
      }
      if (buffer.length > 262144) throw fault('The provider sent an oversized stream event.', 'event_too_large')
    }
    return terminal ? 'terminal' : 'eof'
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
export function parseEvent(data: string): Record<string, unknown> {
  const value: unknown = JSON.parse(data)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid event')
  return value as Record<string, unknown>
}
export const OUTPUT_LIMIT = 65536

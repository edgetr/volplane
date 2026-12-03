import type { AiError, AiProvider } from '../../shared/ai'

export const PROVIDER_NAMES: Record<AiProvider, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  openrouter: 'OpenRouter',
  chatgpt: 'ChatGPT'
}
// The provider trace carries status, ids, model, state, cost and token counts. Never a key, never mail.
export type AiTrace = {
  at: number
  provider?: AiProvider
  operation: 'verify' | 'models' | 'stream' | 'cost' | 'usage' | 'terminal' | 'retry' | 'round' | 'token' | 'revoke'
  // An agent round: its number, how many tool calls it made, whether tools were offered and the
  // model a router chose. Tool names and arguments are never traced.
  round?: number
  calls?: number
  tools?: boolean
  routed?: string
  attempt?: number
  // Milliseconds from the attempt's start to the first text delta and the first reasoning event,
  // for stall diagnosis.
  firstDeltaMs?: number | null
  firstThoughtMs?: number | null
  status?: number
  requestId?: string | null
  code?: string | null
  param?: string | null
  state?: string
  model?: string
  responseId?: string | null
  cost?: number | null
  // Claude's token counts for one request: `input` at full price, `cacheWrite` written to and
  // `cacheRead` read from the prompt cache, and `output`.
  usage?: { input: number; cacheWrite: number; cacheRead: number; output: number }
}
let observer: ((event: AiTrace) => void) | undefined
export function observeAiRequests(value: (event: AiTrace) => void) {
  observer = value
}
export function traceAi(event: Omit<AiTrace, 'at'>) {
  observer?.({ at: Date.now(), ...event })
}
export type AiFetch = typeof fetch
export const safeCode = (value: unknown, max = 100) =>
  typeof value === 'string' && /^[a-zA-Z0-9_.:-]+$/.test(value) ? value.slice(0, max) : null
export class AiProviderError extends Error {
  constructor(public detail: AiError) {
    super(detail.message)
  }
}
export function aiError(error: unknown): AiError {
  if (error instanceof AiProviderError) return error.detail
  if (error instanceof Error && error.name === 'TimeoutError')
    return { message: 'The AI provider took too long to finish. Try again.', code: 'timeout', param: null, status: null, requestId: null, recovery: 'retry' }
  return {
    message: 'Cannot reach the AI provider. Check your connection and try again.',
    code: null,
    param: null,
    status: null,
    requestId: null,
    recovery: 'retry'
  }
}
export function fault(message: string, code: string, recovery: AiError['recovery'] = 'stop') {
  return new AiProviderError({ message, code, param: null, status: null, requestId: null, recovery })
}
// Maps a provider's HTTP failure to one of four recoveries. The message names the provider
// and what to do; it never echoes the key or the request body.
export function providerError(
  provider: AiProvider,
  status: number,
  body: unknown,
  requestId: string | null
): AiProviderError {
  const name = PROVIDER_NAMES[provider]
  const object = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  const nested =
    object.error && typeof object.error === 'object' ? (object.error as Record<string, unknown>) : object
  const code =
    safeCode(nested.code) ??
    safeCode(nested.type) ??
    safeCode(typeof object.error === 'string' ? object.error : null)
  // ChatGPT may refuse a request before the stream opens with `{ "detail": "..." }`.
  const text =
    typeof nested.message === 'string' ? nested.message : typeof object.detail === 'string' ? object.detail : ''
  let message = `${name} returned HTTP ${status}. Try again later.`,
    recovery: AiError['recovery'] = 'retry'
  const plan = provider === 'chatgpt' ? chatGptError(status, code, safeCode(nested.param, 200)) : null
  if (plan) ({ message, recovery } = plan)
  else if (status === 401 || code === 'invalid_api_key' || code === 'authentication_error') {
    message = `${name} rejected the API key.`
    recovery = 'setup'
  } else if (status === 403 || code === 'permission_error') {
    message = `${name} does not allow this key to use the selected model.`
    recovery = 'stop'
  } else if (status === 402 || code === 'insufficient_quota') {
    message = `${name} reports no remaining credit for this key. Add credit on the provider's site.`
    recovery = 'usage'
  } else if (status === 429 || code === 'rate_limit_error' || code === 'rate_limit_exceeded') {
    message =
      provider === 'openrouter'
        ? 'OpenRouter rate limit or free-tier daily limit reached. Try again later or choose another model.'
        : `${name} rate limit reached. Try again in a moment.`
    recovery = 'usage'
  } else if (provider === 'openrouter' && status === 404) {
    message =
      'No provider matches the no-retention, zero-price pin for this model. Choose another model.'
    recovery = 'stop'
  } else if (status === 404 || code === 'not_found_error' || code === 'model_not_found') {
    message = `${name} does not offer the selected model. Reload models and choose another.`
    recovery = 'stop'
  } else if (status === 400 || status === 422 || code === 'invalid_request_error') {
    message = `${name} rejected this request format. The request was stopped.`
    recovery = 'stop'
  } else if (status === 529 || code === 'overloaded_error' || status >= 500) {
    message = `${name} is overloaded right now. Try again in a moment.`
    recovery = 'retry'
  }
  if (text && recovery === 'stop' && text.length <= 300 && !/key|token|bearer/i.test(text))
    message = `${message} ${name} said: ${text}`
  const param = safeCode(nested.param, 200)
  traceAi({
    provider,
    operation: 'terminal',
    status,
    code,
    param,
    requestId: safeCode(requestId, 200),
    state: 'provider_error'
  })
  return new AiProviderError({
    message,
    code,
    param,
    status,
    requestId: safeCode(requestId, 200),
    recovery
  })
}
// The ChatGPT plan's own refusals (developers.openai.com/siwc/token-sharing-open-source/errors-and-
// recovery). A usage limit, before or during a stream, points to Manage usage and never falls back to
// a key. Codes may carry a prefix, so they are matched by their ending.
function chatGptError(status: number, code: string | null, param: string | null) {
  const is = (value: string) => !!code && code.endsWith(value)
  if (is('usage_limit_exceeded'))
    return { message: 'ChatGPT usage limit reached. Review your plan or this app\'s limit in ChatGPT settings.', recovery: 'usage' as const }
  if (is('user_not_eligible'))
    return { message: 'This ChatGPT account can\'t use its plan in Volplane.', recovery: 'stop' as const }
  if (is('usage_unavailable') || is('user_unavailable') || status === 503)
    return { message: 'ChatGPT can\'t check plan usage right now. Try again in a moment.', recovery: 'retry' as const }
  if (is('unsupported_capability'))
    return { message: `ChatGPT doesn't support part of this request${param ? ` (${param})` : ''}. The request was stopped.`, recovery: 'stop' as const }
  if (is('route_not_supported'))
    return { message: 'ChatGPT doesn\'t offer this request to Volplane. The request was stopped.', recovery: 'stop' as const }
  if (is('invalid_user') || is('scope_not_authorized') || is('invalid_authorization_context') || status === 401)
    return { message: 'Your ChatGPT sign-in has ended. Continue with ChatGPT to sign in again.', recovery: 'setup' as const }
  if (status === 403)
    return { message: 'ChatGPT refused this request for this account or region.', recovery: 'stop' as const }
  if (status === 429)
    return { message: 'ChatGPT is limiting requests right now. Try again in a moment.', recovery: 'retry' as const }
  return null
}
export async function boundedJson(response: Response, limit = 262144): Promise<unknown> {
  if (!response.body) throw fault('The provider returned an empty response.', 'invalid_response', 'retry')
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      length += part.value.byteLength
      if (length > limit) throw fault('The provider returned too much data.', 'response_too_large')
      chunks.push(part.value)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
// Performs a provider request and records only its outcome in the trace.
export async function traced(
  provider: AiProvider,
  operation: AiTrace['operation'],
  request: AiFetch,
  url: string,
  init: RequestInit
) {
  const response = await request(url, { ...init, redirect: 'error' })
  traceAi({
    provider,
    operation,
    status: response.status,
    requestId: safeCode(
      response.headers.get('x-request-id') ?? response.headers.get('request-id'),
      200
    )
  })
  return response
}

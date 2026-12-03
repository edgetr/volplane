// Main-process request spy for the live AI checks. A script evaluates this file's text in the
// packaged app's main process (app.evaluate) after launch; the AI service resolves `fetch` at
// call time, so every later provider request passes through the spy.
// It records, per provider request: time, host, path, method, whether a Bearer or x-api-key
// header was present (never its value), the model, stream/store flags, the OpenRouter routing
// pin, the reasoning parameter, the role and length of each message, the `m:<id>` message IDs
// the prompt referenced, the response status and, for a failed generation, the provider's short
// error message. Never the prompt, the mail text or the key. `globalThis.__fault`, when set by
// a script, replaces the provider call for an isolated fault; the real fetch stays at
// `globalThis.__fetch`.
;(() => {
  if (globalThis.__fetch) return 'already installed'
  const original = globalThis.fetch
  const HOSTS = new Set(['api.openai.com', 'api.anthropic.com', 'openrouter.ai'])
  globalThis.__requests = []
  globalThis.__fetch = original
  let depth = 0
  globalThis.fetch = (url, init) => {
    let target
    try { target = new URL(String(url)) } catch { return original(url, init) }
    if (!HOSTS.has(target.hostname) || depth > 0) return original(url, init)
    let body = {}
    try { body = JSON.parse(String(init?.body ?? '{}')) } catch {}
    const headers = init?.headers ?? {}
    const authorization = Object.entries(headers).some(([name, value]) => /^(authorization|x-api-key)$/i.test(name) && typeof value === 'string' && value.length > 8)
    const text = JSON.stringify(body.input ?? body.messages ?? '')
    const entry = {
      at: Date.now(), host: target.hostname, path: target.pathname, method: init?.method ?? 'GET', authorization,
      store: body.store, stream: body.stream, model: body.model, provider: body.provider ?? null,
      reasoning: 'reasoning' in body ? body.reasoning : undefined,
      messages: Array.isArray(body.messages) ? body.messages.map((m) => ({ role: m.role, chars: String(m.content ?? '').length })) : undefined,
      ids: [...new Set([...text.matchAll(/m:([A-Za-z0-9_-]{6,128})/g)].map((m) => m[1]))],
      status: null
    }
    globalThis.__requests.push(entry)
    let result
    if (globalThis.__fault) {
      depth++
      try { result = globalThis.__fault(url, init) } finally { depth-- }
    } else result = original(url, init)
    return Promise.resolve(result).then(async (response) => {
      entry.status = response.status
      if (response.status >= 400 && /\/chat\/completions$|\/v1\/responses$|\/v1\/messages$/.test(target.pathname)) {
        try {
          const error = JSON.parse(await response.clone().text())
          const message = error?.error?.message ?? error?.error
          if (typeof message === 'string') entry.error = message.slice(0, 200)
          const meta = error?.error?.metadata
          if (meta && typeof meta === 'object') entry.errorMeta = JSON.stringify(meta).slice(0, 200)
        } catch {}
      }
      return response
    })
  }
  return 'installed'
})()

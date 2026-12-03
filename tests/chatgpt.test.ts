// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
// Plain-text stand-in for Keychain encryption, so the record can be read back.
vi.mock('electron', () => ({
  app: {},
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString()
  }
}))
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatGptAuth, OPENAI, PLAN_SCOPE, SCOPES, verifyIdToken } from '../src/main/auth/chatgpt'
import { AiProviderError, providerError, type AiFetch } from '../src/main/ai/errors'

// Sign in with ChatGPT against a stand-in for OpenAI's endpoints: dynamic registration, PKCE, the
// issued client kept before the code is spent, scope checks, serialized rotating refresh and
// revocation. Supplemental: a real sign-in needs the owner's ChatGPT account in the browser.
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
function idToken(claims: Record<string, unknown>, key = privateKey) {
  const head = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' })
  const body = b64({
    iss: OPENAI.issuer,
    sub: 'user-1',
    email: 'person@example.com',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...claims
  })
  return `${head}.${body}.${sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url')}`
}
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'volplane-chatgpt-'))
})
afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

type Exchange = { fields: URLSearchParams; registered: unknown }
// OpenAI's endpoints. `token` answers each token request; the browser follows the authorize URL to
// the loopback callback with `callback` added.
function openai(options: {
  token: (fields: URLSearchParams, nonce: string | null) => Response | Promise<Response>
  callback?: (authorize: URL) => Record<string, string>
  revoke?: () => Response
}) {
  const exchanges: Exchange[] = []
  const authorizations: URL[] = []
  const revocations: URLSearchParams[] = []
  let nonce: string | null = null
  let auth: ChatGptAuth
  const request = vi.fn(async (url: Parameters<AiFetch>[0], init?: RequestInit) => {
    const href = String(url)
    if (href === OPENAI.jwks) return json({ keys: [jwk] })
    const fields = new URLSearchParams(String(init?.body))
    if (href === OPENAI.revoke) {
      revocations.push(fields)
      return options.revoke?.() ?? new Response(null, { status: 200 })
    }
    if (href === OPENAI.token) {
      exchanges.push({ fields, registered: structuredClone(auth.connection('shared')) })
      return options.token(fields, nonce)
    }
    throw new Error(`Unexpected request ${href}`)
  }) as unknown as AiFetch
  const browser = async (href: string) => {
    const url = new URL(href)
    authorizations.push(url)
    nonce = url.searchParams.get('nonce')
    const back = new URL(url.searchParams.get('redirect_uri')!)
    back.searchParams.set('state', url.searchParams.get('state')!)
    for (const [key, value] of Object.entries(options.callback?.(url) ?? { code: 'code-1', client_id: 'oaiapp_1' }))
      back.searchParams.set(key, value)
    // The browser lands on the callback after Volplane opened it.
    setTimeout(() => void fetch(back).then((response) => response.body?.cancel()), 0)
  }
  auth = new ChatGptAuth(directory, browser, request)
  return { auth, request, exchanges, authorizations, revocations }
}
const granted = (fields: URLSearchParams, nonce: string | null, extra: Record<string, unknown> = {}) =>
  json({
    access_token: `access-${fields.get('grant_type')}`,
    refresh_token: 'refresh-1',
    id_token: idToken({ aud: fields.get('client_id'), nonce }),
    token_type: 'Bearer',
    expires_in: 3600,
    scope: SCOPES,
    ...extra
  })

it('registers dynamically, keeps the issued client before the code is spent, and signs in with PKCE', async () => {
  const { auth, exchanges, authorizations } = openai({ token: (fields, nonce) => granted(fields, nonce) })
  await auth.load()
  expect(await auth.connect('shared')).toBe('person@example.com')
  const url = authorizations[0]!
  expect(url.origin + url.pathname).toBe(OPENAI.authorize)
  const parameters = Object.fromEntries(url.searchParams)
  expect(parameters).toMatchObject({
    client_id: 'dynamic_agent_client',
    agent_name_hint: 'Volplane',
    response_type: 'code',
    scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
    resource: 'https://api.openai.com/v1',
    code_challenge_method: 'S256'
  })
  expect(parameters.ext_agent_host_id).toMatch(/^urn:uuid:[0-9a-f-]{36}$/)
  expect(parameters.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/)
  expect(parameters.state!.length).toBeGreaterThan(30)
  expect(parameters.nonce!.length).toBeGreaterThan(30)
  expect(parameters).not.toHaveProperty('id_token_hint')
  // The registration was stored before the exchange, without tokens.
  expect(exchanges[0]!.registered).toMatchObject({ clientId: 'oaiapp_1', tokens: null })
  const fields = Object.fromEntries(exchanges[0]!.fields)
  expect(fields).toEqual({
    grant_type: 'authorization_code',
    client_id: 'oaiapp_1',
    code: 'code-1',
    code_verifier: expect.any(String),
    redirect_uri: parameters.redirect_uri,
    resource: 'https://api.openai.com/v1'
  })
  expect(createHash('sha256').update(fields.code_verifier!).digest('base64url')).toBe(parameters.code_challenge)
  expect(auth.account('shared')).toBe('person@example.com')
  expect(await auth.token('shared', new AbortController().signal)).toBe('access-authorization_code')
  // The tokens are in the protected record (plain here), never the dynamic client ID.
  const stored = JSON.parse(await readFile(join(directory, 'chatgpt.encrypted'), 'utf8'))
  expect(stored.connections.shared).toMatchObject({ clientId: 'oaiapp_1', subject: 'user-1', tokens: { refresh: 'refresh-1' } })
  expect(JSON.stringify(stored)).not.toContain('dynamic_agent_client')
})

it('keeps AI off without the plan scope, and asks for consent on the same registration next time', async () => {
  let scope = 'openid profile email offline_access resource.invoke'
  const { auth, authorizations, revocations } = openai({
    token: (fields, nonce) => granted(fields, nonce, { scope }),
    callback: (url): Record<string, string> =>
      url.searchParams.get('client_id') === 'oaiapp_1' ? { code: 'code-2' } : { code: 'code-1', client_id: 'oaiapp_1' }
  })
  await auth.load()
  await expect(auth.connect('shared')).rejects.toMatchObject({ detail: { code: 'plan_scope_missing', recovery: 'setup' } })
  expect(auth.account('shared')).toBeNull()
  await expect(auth.token('shared', new AbortController().signal)).rejects.toBeInstanceOf(AiProviderError)
  await vi.waitFor(() => expect(revocations).toHaveLength(1))
  scope = SCOPES
  await auth.connect('shared')
  const again = Object.fromEntries(authorizations[1]!.searchParams)
  expect(again).toMatchObject({ client_id: 'oaiapp_1', prompt: 'consent' })
  expect(again).not.toHaveProperty('agent_name_hint')
  expect(auth.account('shared')).toBe('person@example.com')
})

it('refuses a callback naming another client when signing in again, and keeps the saved sign-in', async () => {
  let other = false
  const { auth, authorizations } = openai({
    token: (fields, nonce) => granted(fields, nonce),
    callback: () => ({ code: 'code', client_id: other ? 'oaiapp_other' : 'oaiapp_1' })
  })
  await auth.load()
  await auth.connect('shared')
  other = true
  await expect(auth.connect('shared')).rejects.toMatchObject({ detail: { code: 'invalid_registration' } })
  expect(Object.fromEntries(authorizations[1]!.searchParams)).toMatchObject({
    client_id: 'oaiapp_1',
    login_hint: 'person@example.com',
    id_token_hint: expect.any(String)
  })
  expect(auth.connection('shared')).toMatchObject({ clientId: 'oaiapp_1', tokens: { refresh: 'refresh-1' } })
})

it('refreshes once for concurrent requests and replaces the rotating refresh token, scopes and expiry together', async () => {
  let refreshes = 0
  const { auth, exchanges } = openai({
    token: (fields, nonce) =>
      fields.get('grant_type') === 'refresh_token'
        ? json({
            access_token: `access-refreshed-${++refreshes}`,
            refresh_token: `refresh-${refreshes + 1}`,
            token_type: 'bearer',
            expires_in: 3600,
            scope: SCOPES
          })
        : granted(fields, nonce, { expires_in: 30 })
  })
  await auth.load()
  await auth.connect('shared')
  const signal = new AbortController().signal
  const tokens = await Promise.all([auth.token('shared', signal), auth.token('shared', signal), auth.token('shared', signal)])
  expect(tokens).toEqual(['access-refreshed-1', 'access-refreshed-1', 'access-refreshed-1'])
  expect(refreshes).toBe(1)
  expect(Object.fromEntries(exchanges[1]!.fields)).toEqual({
    grant_type: 'refresh_token',
    client_id: 'oaiapp_1',
    refresh_token: 'refresh-1',
    resource: 'https://api.openai.com/v1'
  })
  const connection = auth.connection('shared')!
  expect(connection.tokens).toMatchObject({ access: 'access-refreshed-1', refresh: 'refresh-2', scope: SCOPES })
  expect(connection.tokens!.expiresAt).toBeGreaterThan(Date.now() + 3000000)
  // The fresh token serves later requests without another refresh.
  expect(await auth.token('shared', signal)).toBe('access-refreshed-1')
  expect(refreshes).toBe(1)
})

it('keeps the rotated refresh token when the new ID token cannot be checked', async () => {
  const { auth } = openai({
    token: (fields, nonce) =>
      fields.get('grant_type') === 'refresh_token'
        ? json({
            access_token: 'access-refreshed',
            refresh_token: 'refresh-2',
            id_token: 'not.a.token',
            token_type: 'bearer',
            expires_in: 3600,
            scope: SCOPES
          })
        : granted(fields, nonce, { expires_in: 30 })
  })
  await auth.load()
  await auth.connect('shared')
  expect(await auth.token('shared', new AbortController().signal)).toBe('access-refreshed')
  // The old refresh token is spent: the new one is kept, with the identity already on record.
  expect(auth.connection('shared')).toMatchObject({ subject: 'user-1', email: 'person@example.com', tokens: { refresh: 'refresh-2' } })
})

it('keeps the sign-in when a refresh cannot reach OpenAI, and asks to sign in again when the refresh token is refused', async () => {
  let mode: 'offline' | 'refused' = 'offline'
  const { auth } = openai({
    token: (fields, nonce) => {
      if (fields.get('grant_type') === 'authorization_code') return granted(fields, nonce, { expires_in: 30 })
      if (mode === 'offline') throw new TypeError('fetch failed')
      return json({ error: 'invalid_grant', error_description: 'Refresh token reused' }, 400)
    }
  })
  await auth.load()
  await auth.connect('shared')
  const signal = new AbortController().signal
  await expect(auth.token('shared', signal)).rejects.toMatchObject({ detail: { recovery: 'retry' } })
  expect(auth.connection('shared')!.tokens).toMatchObject({ refresh: 'refresh-1' })
  mode = 'refused'
  await expect(auth.token('shared', signal)).rejects.toMatchObject({ detail: { code: 'invalid_grant', recovery: 'setup' } })
  // The registration and identity stay for signing in again; the tokens are gone.
  expect(auth.connection('shared')).toMatchObject({ clientId: 'oaiapp_1', email: 'person@example.com', tokens: null })
  expect(auth.account('shared')).toBeNull()
})

it('signs out by revoking the refresh token and deleting the sign-in, and says when OpenAI did not confirm it', async () => {
  let status = 200
  const { auth, revocations } = openai({
    token: (fields, nonce) => granted(fields, nonce),
    revoke: () => new Response(null, { status })
  })
  await auth.load()
  await auth.connect('shared')
  expect(await auth.disconnect('shared')).toBe(true)
  expect(Object.fromEntries(revocations[0]!)).toEqual({
    token: 'refresh-1',
    token_type_hint: 'refresh_token',
    client_id: 'oaiapp_1'
  })
  expect(auth.connection('shared')).toBeNull()
  await auth.connect('shared')
  status = 503
  expect(await auth.disconnect('shared')).toBe(false)
  expect(auth.connection('shared')).toBeNull()
})

it('keeps each key profile signed in separately', async () => {
  const { auth } = openai({ token: (fields, nonce) => granted(fields, nonce) })
  await auth.load()
  await auth.connect('shared')
  expect(auth.account('account-2')).toBeNull()
  await expect(auth.token('account-2', new AbortController().signal)).rejects.toMatchObject({ detail: { recovery: 'setup' } })
  await auth.disconnect('account-2')
  expect(auth.account('shared')).toBe('person@example.com')
})

it('verifies the ID token signature, issuer, audience, expiry and nonce', () => {
  const now = Date.now()
  expect(verifyIdToken(idToken({ aud: 'oaiapp_1', nonce: 'n' }), [jwk], 'oaiapp_1', 'n', now)).toEqual({
    subject: 'user-1',
    email: 'person@example.com'
  })
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
  expect(() => verifyIdToken(idToken({ aud: 'oaiapp_1', nonce: 'n' }, other), [jwk], 'oaiapp_1', 'n', now)).toThrow()
  expect(() => verifyIdToken(idToken({ aud: 'oaiapp_2', nonce: 'n' }), [jwk], 'oaiapp_1', 'n', now)).toThrow()
  expect(() => verifyIdToken(idToken({ aud: 'oaiapp_1', nonce: 'm' }), [jwk], 'oaiapp_1', 'n', now)).toThrow()
  expect(() => verifyIdToken(idToken({ aud: 'oaiapp_1', iss: 'https://example.com' }), [jwk], 'oaiapp_1', null, now)).toThrow()
  expect(() =>
    verifyIdToken(idToken({ aud: 'oaiapp_1', exp: Math.floor(now / 1000) - 60 }), [jwk], 'oaiapp_1', null, now)
  ).toThrow()
})

it('maps the ChatGPT plan errors, a usage limit to Manage usage and an ended sign-in to Reconnect', () => {
  expect(providerError('chatgpt', 429, { error: { code: 'subscription_sharing_usage_limit_exceeded' } }, null).detail).toMatchObject({
    recovery: 'usage',
    message: expect.stringContaining('usage limit')
  })
  // Mid-stream, as `response.failed`.
  expect(providerError('chatgpt', 200, { error: { code: 'subscription_sharing_usage_limit_exceeded' } }, null).detail.recovery).toBe('usage')
  expect(providerError('chatgpt', 403, { error: { code: 'subscription_sharing_user_not_eligible' } }, null).detail.recovery).toBe('stop')
  expect(providerError('chatgpt', 503, { error: { code: 'subscription_sharing_usage_unavailable' } }, null).detail.recovery).toBe('retry')
  expect(providerError('chatgpt', 401, { detail: 'Unauthorized' }, null).detail).toMatchObject({ recovery: 'setup', message: expect.not.stringContaining('API key') })
  expect(
    providerError('chatgpt', 400, { error: { code: 'subscription_sharing_unsupported_capability', param: 'tools' } }, null).detail
  ).toMatchObject({ recovery: 'stop', message: expect.stringContaining('(tools)') })
  expect(PLAN_SCOPE).toBe('chatgpt.tokens.use.direct')
})

import type { Server } from 'node:http'
import { createHash, createPublicKey, randomBytes, randomUUID, verify, type JsonWebKey } from 'node:crypto'
import { z } from 'zod'
import { ProtectedRecord } from './credential-store'
import { listenLoopback } from './loopback'
import { matchesState } from './oauth'
import { AiProviderError, boundedJson, safeCode, traceAi, type AiFetch } from '../ai/errors'
import type { AiError } from '../../shared/ai'

// Sign in with ChatGPT, for AI on the user's ChatGPT plan (OpenAI's token sharing for open-source
// projects, developers.openai.com/siwc/token-sharing-open-source). The first sign-in registers
// Volplane dynamically (`dynamic_agent_client`); the callback names the client ID OpenAI issued,
// which is saved before the code is exchanged and used from then on. Tokens live in their own
// protected record, `chatgpt.encrypted`, apart from the API keys and from Google's credentials,
// and never leave the main process, a log, a trace or an error's text.
export const OPENAI = {
  issuer: 'https://auth.openai.com',
  authorize: 'https://auth.openai.com/api/accounts/authorize',
  token: 'https://auth.openai.com/api/accounts/oauth/token',
  revoke: 'https://auth.openai.com/api/accounts/oauth/revoke',
  jwks: 'https://auth.openai.com/.well-known/jwks.json',
  resource: 'https://api.openai.com/v1',
  usage: 'https://chatgpt.com/settings/usage'
} as const
// The scope that lets requests use the ChatGPT plan. Without it AI stays off.
export const PLAN_SCOPE = 'chatgpt.tokens.use.direct'
export const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`
const DYNAMIC = 'dynamic_agent_client'
const AGENT_NAME = 'Volplane'
// The loopback redirect: only its port may change between sign-ins, never the host or path.
const CALLBACK = '/auth/callback'
const PORT = 1455
const SIGN_IN_TIME = 300000
// A refresh starts once the access token has less than this left.
const EARLY = 60000
// Refresh codes that mean the refresh token can't be used again: sign in again.
const TERMINAL = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused'
])

const Token = z.string().min(1).max(65536)
const ClientId = z
  .string()
  .regex(/^[A-Za-z0-9_.-]{1,200}$/)
  .refine((value) => value !== DYNAMIC)
const Tokens = z
  .object({ access: Token, refresh: Token, scope: z.string().max(4000), expiresAt: z.number() })
  .strict()
export type ChatGptTokens = z.infer<typeof Tokens>
// One sign-in, for one key profile (the shared keys or an account's own). `clientId` is the
// registration OpenAI issued; it stays after a sign-in expires so signing in again reuses it.
const Connection = z
  .object({
    clientId: ClientId,
    subject: z.string().min(1).max(300).nullable(),
    email: z.string().max(320).nullable(),
    // The last ID token, sent as `id_token_hint` when signing in again (it may have expired).
    idToken: Token.nullable(),
    tokens: Tokens.nullable()
  })
  .strict()
export type ChatGptConnection = z.infer<typeof Connection>
const Vault = z
  .object({
    // Stable and distinct per computer (`ext_agent_host_id`).
    hostId: z.string().regex(/^urn:uuid:[0-9a-f-]{36}$/),
    connections: z.record(z.string().min(1).max(200), Connection)
  })
  .strict()
type Vault = z.infer<typeof Vault>

function error(message: string, code: string, recovery: AiError['recovery'], status: number | null = null) {
  return new AiProviderError({ message, code, param: null, status, requestId: null, recovery })
}
const signInAgain = (code: string) =>
  error('Your ChatGPT sign-in has ended. Continue with ChatGPT to sign in again.', code, 'setup')
const noPlan = () =>
  error(
    'ChatGPT did not allow Volplane to use your plan, so AI is off. Continue with ChatGPT and allow it.',
    'plan_scope_missing',
    'setup'
  )
const scopes = (scope: string) => scope.split(/\s+/).filter(Boolean)

const TokenResponse = z.object({
  access_token: Token,
  refresh_token: Token.optional(),
  id_token: Token.optional(),
  token_type: z.string().max(40),
  expires_in: z.number().positive().max(864000),
  scope: z.string().max(4000).optional()
})
type TokenResponse = z.infer<typeof TokenResponse>

const segment = (value: string) => Buffer.from(value, 'base64url')
// The ID token's claims once its RS256 signature checks against OpenAI's published keys, it was
// issued by OpenAI to this client, it hasn't expired, and it carries this sign-in's nonce.
export function verifyIdToken(
  idToken: string,
  keys: JsonWebKey[],
  clientId: string,
  nonce: string | null,
  now = Date.now()
): { subject: string; email: string | null } {
  const parts = idToken.split('.')
  if (parts.length !== 3) throw new Error('Malformed ID token')
  const header = JSON.parse(segment(parts[0]!).toString('utf8')) as Record<string, unknown>
  const claims = JSON.parse(segment(parts[1]!).toString('utf8')) as Record<string, unknown>
  if (header.alg !== 'RS256') throw new Error('Unexpected ID token algorithm')
  const candidates = keys.filter(
    (key) => key.kty === 'RSA' && (header.kid === undefined || key.kid === header.kid) && (!key.use || key.use === 'sig')
  )
  const signed = candidates.some((key) => {
    try {
      return verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key, format: 'jwk' }), segment(parts[2]!))
    } catch {
      return false
    }
  })
  if (!signed) throw new Error('ID token signature does not verify')
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (
    claims.iss !== OPENAI.issuer ||
    !audience.includes(clientId) ||
    (audience.length > 1 && claims.azp !== clientId) ||
    typeof claims.exp !== 'number' ||
    claims.exp * 1000 < now - 5000 ||
    (typeof claims.iat === 'number' && claims.iat * 1000 > now + 300000) ||
    typeof claims.sub !== 'string' ||
    !claims.sub.trim() ||
    claims.sub.length > 300 ||
    (nonce !== null && claims.nonce !== nonce)
  )
    throw new Error('ID token claims do not match')
  // An address OpenAI hasn't verified is not shown as the account's.
  const email = claims.email_verified !== false && typeof claims.email === 'string' ? claims.email.slice(0, 320) : null
  return { subject: claims.sub, email }
}

export class ChatGptAuth {
  private value: Vault = { hostId: `urn:uuid:${randomUUID()}`, connections: {} }
  private record: ProtectedRecord<Vault>
  private writes: Promise<void> = Promise.resolve()
  // One sign-in at a time; a new one ends the one before it.
  private signIn: { profile: string; controller: AbortController } | null = null
  // Refreshes run one at a time per profile, since each spends the refresh token it uses.
  private refreshes = new Map<string, Promise<string>>()
  // Profiles whose last sign-in came back without the plan scope; the next one asks for consent.
  private consent = new Set<string>()
  private keys: { at: number; keys: JsonWebKey[] } | null = null
  private lifetime = new AbortController()
  constructor(
    directory: string,
    private openBrowser: (url: string) => Promise<void>,
    private request: AiFetch = (input, init) => fetch(input, init)
  ) {
    this.record = new ProtectedRecord(directory, 'chatgpt.encrypted', Vault)
  }
  async load() {
    const stored = await this.record.load()
    if (stored) this.value = stored
    else await this.record.save(this.value)
  }
  connection(profile: string): ChatGptConnection | null {
    return this.value.connections[profile] ?? null
  }
  // The account signed in for a profile, while its tokens are there.
  account(profile: string) {
    const connection = this.connection(profile)
    return connection?.tokens ? (connection.email ?? 'ChatGPT account') : null
  }
  signingIn(profile?: string) {
    return !!this.signIn && (profile === undefined || this.signIn.profile === profile)
  }
  private save(change: (current: Vault) => Vault) {
    const task = this.writes.then(async () => {
      const next = Vault.parse(change(this.value))
      await this.record.save(next)
      this.value = next
    })
    this.writes = task.catch(() => {})
    return task
  }
  private setConnection(profile: string, change: (current: ChatGptConnection | null) => ChatGptConnection | null) {
    return this.save((current) => {
      const connections = { ...current.connections }
      const next = change(connections[profile] ?? null)
      if (next) connections[profile] = next
      else delete connections[profile]
      return { ...current, connections }
    })
  }
  private async post(url: string, fields: Record<string, string>, signal: AbortSignal) {
    return this.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(fields).toString(),
      signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
      redirect: 'error'
    })
  }
  // Exchanges a code or a refresh token. A refusal's code comes back on the error; neither the
  // body's text nor anything sent is kept.
  private async exchange(fields: Record<string, string>, signal: AbortSignal): Promise<TokenResponse> {
    const response = await this.post(OPENAI.token, { ...fields, resource: OPENAI.resource }, signal)
    const requestId = safeCode(response.headers.get('x-request-id'), 200)
    traceAi({ provider: 'chatgpt', operation: 'token', status: response.status, requestId })
    const body = await boundedJson(response).catch((cause: unknown) => {
      if (response.ok) throw cause
      return null
    })
    if (!response.ok) {
      const object = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
      const nested = object.error && typeof object.error === 'object' ? (object.error as Record<string, unknown>) : object
      const code = safeCode(typeof object.error === 'string' ? object.error : null) ?? safeCode(nested.code) ?? null
      throw new AiProviderError({
        message: `ChatGPT returned HTTP ${response.status}. Try again later.`,
        code,
        param: null,
        status: response.status,
        requestId,
        recovery: response.status >= 500 || response.status === 429 ? 'retry' : 'setup'
      })
    }
    const parsed = TokenResponse.parse(body)
    if (parsed.token_type.toLowerCase() !== 'bearer') throw new Error('Unsupported token type')
    return parsed
  }
  private async jwks(signal: AbortSignal): Promise<JsonWebKey[]> {
    if (this.keys && Date.now() - this.keys.at < 3600000) return this.keys.keys
    const response = await this.request(OPENAI.jwks, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      redirect: 'error'
    })
    if (!response.ok) throw new Error('OpenAI keys unavailable')
    const parsed = z
      .object({ keys: z.array(z.record(z.string(), z.unknown())).min(1).max(50) })
      .parse(await boundedJson(response))
    this.keys = { at: Date.now(), keys: parsed.keys as JsonWebKey[] }
    return this.keys.keys
  }
  private async identity(idToken: string, clientId: string, nonce: string | null, signal: AbortSignal) {
    let keys: JsonWebKey[]
    try {
      keys = await this.jwks(signal)
    } catch {
      throw error('ChatGPT could not be reached to check the sign-in. Try again.', 'verification_unavailable', 'retry')
    }
    try {
      return verifyIdToken(idToken, keys, clientId, nonce)
    } catch {
      // A key OpenAI rotated in since the list was read: read it again once.
      this.keys = null
      try {
        return verifyIdToken(idToken, await this.jwks(signal), clientId, nonce)
      } catch {
        throw error('ChatGPT returned a sign-in Volplane could not verify. Try again.', 'invalid_identity', 'setup')
      }
    }
  }
  // Signs in for a profile in the browser and keeps its tokens. Resolves with the account's email.
  async connect(profile: string): Promise<string> {
    this.cancel()
    const controller = new AbortController()
    const attempt = { profile, controller }
    this.signIn = attempt
    try {
      return await this.authorize(profile, AbortSignal.any([controller.signal, this.lifetime.signal]))
    } finally {
      if (this.signIn === attempt) this.signIn = null
    }
  }
  cancel() {
    this.signIn?.controller.abort()
    this.signIn = null
  }
  private async authorize(profile: string, signal: AbortSignal): Promise<string> {
    const known = this.connection(profile)
    const state = randomBytes(32).toString('base64url')
    const nonce = randomBytes(32).toString('base64url')
    const verifier = randomBytes(48).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    let server: Server | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let used = false
    let resolve!: (value: { code: string; clientId: string; redirect: string }) => void
    let reject!: (cause: Error) => void
    const callback = new Promise<{ code: string; clientId: string; redirect: string }>((yes, no) => {
      resolve = yes
      reject = no
    })
    void callback.catch(() => {})
    const cancelled = () => reject(error('ChatGPT sign-in was cancelled.', 'cancelled', 'stop'))
    signal.addEventListener('abort', cancelled, { once: true })
    try {
      let redirect = ''
      const handle = (url: URL, res: import('node:http').ServerResponse) => {
        const state_ = url.searchParams.getAll('state')
        if (used || signal.aborted || state_.length !== 1 || !matchesState(state_[0]!, state)) {
          res.writeHead(400)
          res.end('This sign-in has expired. Return to Volplane.')
          return
        }
        used = true
        if (url.searchParams.has('error')) {
          const code = safeCode(url.searchParams.get('error')) ?? 'authorization_failed'
          res.end('Sign-in stopped. Return to Volplane.')
          reject(
            error(
              code === 'access_denied' ? 'ChatGPT sign-in was declined.' : 'ChatGPT could not sign Volplane in. Try again.',
              code,
              'stop'
            )
          )
          return
        }
        const code = url.searchParams.getAll('code')
        const issued = url.searchParams.getAll('client_id')
        // A first sign-in must name the client OpenAI issued; signing in again may leave it out,
        // and one that names another client is refused.
        const clientId = issued[0] ?? known?.clientId
        if (
          code.length !== 1 ||
          !code[0] ||
          code[0].length > 4096 ||
          issued.length > 1 ||
          !clientId ||
          !ClientId.safeParse(clientId).success ||
          (known && clientId !== known.clientId)
        ) {
          res.writeHead(400)
          res.end('ChatGPT returned an incomplete sign-in. Return to Volplane and try again.')
          reject(error('ChatGPT returned an incomplete sign-in. Try again.', 'invalid_registration', 'retry'))
          return
        }
        res.end('Signed in. Return to Volplane.')
        resolve({ code: code[0], clientId, redirect })
      }
      const loopback = await listenLoopback(CALLBACK, handle, PORT)
        .catch(() => listenLoopback(CALLBACK, handle))
        .catch(() => {
          throw error('Volplane could not start the sign-in. Try again.', 'callback_unavailable', 'retry')
        })
      server = loopback.server
      redirect = loopback.redirect
      timer = setTimeout(() => {
        used = true
        reject(error('ChatGPT sign-in timed out. Try again.', 'timeout', 'retry'))
      }, SIGN_IN_TIME)
      const url = new URL(OPENAI.authorize)
      const parameters: Record<string, string> = {
        client_id: known?.clientId ?? DYNAMIC,
        ...(known ? {} : { agent_name_hint: AGENT_NAME }),
        ext_agent_host_id: this.value.hostId,
        response_type: 'code',
        redirect_uri: redirect,
        scope: SCOPES,
        resource: OPENAI.resource,
        state,
        nonce,
        code_challenge_method: 'S256',
        code_challenge: challenge,
        ...(known?.idToken ? { id_token_hint: known.idToken } : {}),
        ...(known?.email ? { login_hint: known.email } : {}),
        ...(this.consent.has(profile) ? { prompt: 'consent' } : {})
      }
      for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value)
      // The ID token hint is optional (`login_hint` names the account too); one that would make the
      // address longer than Windows hands a browser whole is left out.
      if (url.href.length > 2000) url.searchParams.delete('id_token_hint')
      if (!signal.aborted) await this.openBrowser(url.href)
      const result = await callback
      server.close()
      server.closeAllConnections()
      // The issued registration is kept before the code is spent, so a failed exchange never
      // loses it: signing in again reuses it.
      if (!known)
        await this.setConnection(profile, (current) =>
          current ?? { clientId: result.clientId, subject: null, email: null, idToken: null, tokens: null }
        )
      if (signal.aborted) throw error('ChatGPT sign-in was cancelled.', 'cancelled', 'stop')
      const token = await this.exchange(
        {
          grant_type: 'authorization_code',
          client_id: result.clientId,
          code: result.code,
          code_verifier: verifier,
          redirect_uri: result.redirect
        },
        signal
      ).catch((cause: unknown) => {
        if (cause instanceof AiProviderError)
          // OpenAI's reason (a short code such as invalid_grant) and status, so a failure can be told apart.
          throw error(
            `ChatGPT did not complete the sign-in (${[cause.detail.code, cause.detail.status && `HTTP ${cause.detail.status}`].filter(Boolean).join(', ') || 'no answer'}). Try again.`,
            cause.detail.code ?? 'exchange_failed',
            'retry',
            cause.detail.status
          )
        throw cause
      })
      if (!token.refresh_token || !token.id_token)
        throw error('ChatGPT returned an incomplete sign-in. Try again.', 'invalid_response', 'retry')
      const who = await this.identity(token.id_token, result.clientId, nonce, signal)
      const granted = token.scope ?? ''
      if (!scopes(granted).includes(PLAN_SCOPE)) {
        this.consent.add(profile)
        void this.revoke(result.clientId, token.refresh_token)
        throw noPlan()
      }
      if (signal.aborted) throw error('ChatGPT sign-in was cancelled.', 'cancelled', 'stop')
      this.consent.delete(profile)
      await this.refreshes.get(profile)?.catch(() => {})
      await this.setConnection(profile, () => ({
        clientId: result.clientId,
        subject: who.subject,
        email: who.email,
        idToken: token.id_token!,
        tokens: {
          access: token.access_token,
          refresh: token.refresh_token!,
          scope: granted,
          expiresAt: Date.now() + token.expires_in * 1000
        }
      }))
      return who.email ?? 'ChatGPT account'
    } finally {
      used = true
      clearTimeout(timer)
      signal.removeEventListener('abort', cancelled)
      server?.close()
      server?.closeAllConnections()
    }
  }
  // A current access token for a profile, refreshed first when it is about to expire.
  async token(profile: string, signal: AbortSignal): Promise<string> {
    const running = this.refreshes.get(profile)
    if (running) return this.settle(running, signal)
    const connection = this.connection(profile)
    if (!connection?.tokens) throw signInAgain('not_connected')
    if (!scopes(connection.tokens.scope).includes(PLAN_SCOPE)) throw noPlan()
    if (connection.tokens.expiresAt > Date.now() + EARLY) return connection.tokens.access
    const job = this.refresh(profile, connection).finally(() => {
      if (this.refreshes.get(profile) === job) this.refreshes.delete(profile)
    })
    this.refreshes.set(profile, job)
    return this.settle(job, signal)
  }
  private async settle(job: Promise<string>, signal: AbortSignal) {
    const token = await job
    if (signal.aborted) throw error('The request was cancelled.', 'cancelled', 'stop')
    return token
  }
  // Spends the refresh token once. The new access token, refresh token, scopes and expiry replace
  // the old ones together. A failure to reach OpenAI keeps the sign-in; a refusal that ends the
  // refresh token asks to sign in again.
  private async refresh(profile: string, connection: ChatGptConnection): Promise<string> {
    const tokens = connection.tokens!
    let token: TokenResponse
    try {
      token = await this.exchange(
        { grant_type: 'refresh_token', client_id: connection.clientId, refresh_token: tokens.refresh },
        this.lifetime.signal
      )
    } catch (cause) {
      const detail = cause instanceof AiProviderError ? cause.detail : null
      if (detail && detail.recovery === 'setup' && (TERMINAL.has(detail.code ?? '') || detail.status === 401 || detail.code === 'invalid_client')) {
        // An unknown client means the registration is gone: the next sign-in registers again.
        await this.setConnection(profile, (current) =>
          current?.clientId !== connection.clientId
            ? current
            : detail.code === 'invalid_client'
              ? null
              : { ...current, tokens: null }
        ).catch(() => {})
        throw signInAgain(detail.code ?? 'refresh_rejected')
      }
      throw error('ChatGPT could not be reached to renew the sign-in. Try again.', detail?.code ?? 'refresh_unavailable', 'retry', detail?.status ?? null)
    }
    const granted = token.scope ?? tokens.scope
    const next: ChatGptTokens = {
      access: token.access_token,
      refresh: token.refresh_token ?? tokens.refresh,
      scope: granted,
      expiresAt: Date.now() + token.expires_in * 1000
    }
    // The old refresh token is spent once this answer arrives, so the new tokens are saved before
    // anything else can fail. Kept in memory even when the disk refuses the write, so the rotated
    // refresh token is never lost while Volplane runs; the next save writes it.
    const persist = async (who: { subject: string | null; email: string | null }, idToken?: string) => {
      const replaced = (current: Vault): Vault => {
        const latest = current.connections[profile]
        if (!latest || latest.clientId !== connection.clientId) return current
        return {
          ...current,
          connections: {
            ...current.connections,
            [profile]: { ...latest, ...who, idToken: idToken ?? latest.idToken, tokens: next }
          }
        }
      }
      await this.save(replaced).catch(() => {
        this.value = replaced(this.value)
      })
    }
    await persist({ subject: connection.subject, email: connection.email })
    if (token.id_token) {
      // Checking the new ID token needs OpenAI's signing keys; when they can't be fetched the
      // identity already on record stays, and only a verified different account signs out.
      const verified = await this.identity(token.id_token, connection.clientId, null, this.lifetime.signal).catch(() => null)
      if (verified) {
        if (connection.subject && verified.subject !== connection.subject) {
          await this.setConnection(profile, (current) => (current ? { ...current, tokens: null } : current)).catch(() => {})
          throw signInAgain('wrong_account')
        }
        await persist(verified, token.id_token)
      }
    }
    if (!scopes(granted).includes(PLAN_SCOPE)) throw noPlan()
    return next.access
  }
  private async revoke(clientId: string, refresh: string, attempts = 2) {
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const response = await this.post(
          OPENAI.revoke,
          { token: refresh, token_type_hint: 'refresh_token', client_id: clientId },
          AbortSignal.timeout(5000)
        )
        await response.body?.cancel().catch(() => {})
        traceAi({ provider: 'chatgpt', operation: 'revoke', status: response.status })
        if (response.ok) return true
        if (response.status < 500) return false
      } catch {
        /* Tried once more. */
      }
    }
    return false
  }
  // Signs a profile out: its tokens are revoked at OpenAI and deleted here. Resolves with whether
  // OpenAI confirmed the revocation; the tokens are gone from this computer either way.
  async disconnect(profile: string, attempts = 2): Promise<boolean> {
    if (this.signIn?.profile === profile) this.cancel()
    await this.refreshes.get(profile)?.catch(() => {})
    const connection = this.connection(profile)
    if (!connection) return true
    const revoked = connection.tokens ? await this.revoke(connection.clientId, connection.tokens.refresh, attempts) : true
    await this.setConnection(profile, () => null)
    return revoked
  }
  async stop() {
    this.cancel()
    this.lifetime.abort()
    await Promise.allSettled([...this.refreshes.values()])
    await this.writes
  }
}

import type { Server } from 'node:http'
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import {
  READ_SCOPE,
  MODIFY_SCOPE,
  SCOPES,
  type Account
} from '../../shared/contracts'
import type { Client, CredentialStore, Credential } from './credential-store'
import { AppError } from '../errors'
import { listenLoopback } from './loopback'
import { RELEASE } from './google-client'

// Development builds may pin the mailbox for a session; release builds never do.
export const devMailbox = () =>
  RELEASE ? null : process.env.VOLPLANE_DEV_MAILBOX?.trim().toLowerCase() || null

export function matchesState(actual: string | null, expected: string): boolean {
  if (!actual) return false
  const a = Buffer.from(actual),
    b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}
export function assertMailScope(scope: string, requireModify = false) {
  const scopes = scope.split(/\s+/)
  const allowed = new Set<string>([
    ...SCOPES,
    READ_SCOPE,
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/userinfo.profile'
  ])
  if (
    !(scopes.includes(READ_SCOPE) || scopes.includes(MODIFY_SCOPE)) ||
    (requireModify && !scopes.includes(MODIFY_SCOPE)) ||
    scopes.some((s) => !allowed.has(s))
  )
    throw new AppError(
      'unauthorized',
      'Google did not grant the supported Gmail permission. Reconnect Google.'
    )
}
const Token = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
  refresh_token: z.string().optional(),
  scope: z.string().optional(),
  token_type: z.string()
})
type Token = z.infer<typeof Token>
async function tokenRequest(
  client: Client,
  data: Record<string, string>,
  signal: AbortSignal
): Promise<Token> {
  let response: Response
  try {
    response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: client.client_id,
        client_secret: client.client_secret,
        ...data
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(20000)])
    })
  } catch {
    if (signal.aborted) throw new AppError('cancelled', 'Google connection cancelled.')
    throw new AppError('offline', 'Cannot reach Google. Check your internet connection.')
  }
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null)
    const parsed = z.object({ error: z.string() }).safeParse(body)
    if (parsed.success && parsed.data.error === 'invalid_grant')
      throw new AppError(
        'expired',
        'Google authorization expired or was revoked. Reconnect your account.'
      )
    throw new AppError(
      'provider',
      `Google token exchange returned HTTP ${response.status}. Check the Desktop OAuth client configuration.`
    )
  }
  const token = Token.parse(await response.json())
  if (token.token_type.toLowerCase() !== 'bearer')
    throw new AppError('unauthorized', 'Unsupported Google token type.')
  return token
}
// The returned identity must be one verified address that is also the Gmail mailbox,
// and the account this install already holds, if any.
export async function verifyIdentity(
  accessToken: string,
  signal: AbortSignal,
  expected: string | null = null
): Promise<Account> {
  const timeout = () => AbortSignal.any([signal, AbortSignal.timeout(20000)])
  const headers = { Authorization: `Bearer ${accessToken}` }
  const [identity, profile] = await Promise.all([
    fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers, signal: timeout() }),
    fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', { headers, signal: timeout() })
  ])
  if (profile.status === 403) {
    const problem = await profile.json().catch(() => null)
    if (problem?.error?.errors?.[0]?.reason === 'accessNotConfigured' ||
        problem?.error?.details?.some?.((item: { reason?: string }) => item?.reason === 'SERVICE_DISABLED'))
      throw new AppError('setup', 'Enable the Gmail API in your Google project, wait a minute, then sign in again.')
  }
  if (!identity.ok || !profile.ok)
    throw new AppError(
      'unauthorized',
      'Google could not verify your identity and Gmail access. Check institutional access policies.'
    )
  const user = z
    .object({
      sub: z.string().regex(/^\d+$/),
      email: z.email(),
      email_verified: z.boolean(),
      name: z.string().optional()
    })
    .parse(await identity.json())
  const mail = z.object({ emailAddress: z.email() }).parse(await profile.json())
  const email = user.email.toLowerCase()
  if (!user.email_verified || mail.emailAddress.toLowerCase() !== email)
    throw new AppError('unauthorized', 'Google could not verify this Gmail address. Choose another account.')
  if (expected && email !== expected.toLowerCase())
    throw new AppError('unauthorized', `Choose ${expected} and reconnect.`)
  return { id: `google_${user.sub}`, email: user.email, name: user.name ?? user.email }
}
// Ends a grant at Google (the refresh token and every access token made from it) when an account is
// removed. Best effort: offline or refused, the grant stays listed in the Google Account until the
// user removes it there, and removal never waits on more than a few seconds. The token goes in the
// request body only.
export async function revokeGrant(refreshToken: string, request: typeof fetch = fetch): Promise<void> {
  try {
    await request('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: refreshToken }),
      signal: AbortSignal.timeout(5000)
    })
  } catch {
    /* Not reachable now. */
  }
}
export class GoogleAuth {
  private access: { token: string; expires: number } | null = null
  private refreshPromise: Promise<string> | null = null
  constructor(
    private store: CredentialStore,
    private openBrowser: (url: string) => Promise<void>
  ) {}
  clear() {
    this.access = null
  }
  async revoke() {
    const credential = this.store.credential()
    if (credential) await revokeGrant(credential.refreshToken)
  }
  // `expected` is the mailbox this install already caches; a first connection accepts any account.
  async connect(signal: AbortSignal, expected: string | null = null) {
    const client = this.store.client()
    const previousCredential = this.store.credential(),
      previousIssuer = this.store.issuer()
    if (!client) throw new AppError('setup', 'This build has no Google desktop client and can’t sign in.')
    const mailbox = devMailbox() ?? expected
    const state = randomBytes(32).toString('base64url')
    const verifier = randomBytes(48).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    let server: Server | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let abort: (() => void) | undefined
    try {
      let resolveCode!: (code: string) => void, rejectCode!: (error: Error) => void
      const codePromise = new Promise<string>((resolve, reject) => {
        resolveCode = resolve
        rejectCode = reject
      })
      // Consume rejection even if launch/listen fails before awaiting the code.
      void codePromise.catch(() => {})
      const loopback = await listenLoopback('/callback', (url, res) => {
        if (
          url.searchParams.getAll('state').length !== 1 ||
          !matchesState(url.searchParams.get('state'), state)
        ) {
          res.writeHead(400)
          res.end('Invalid authorization state.')
          return
        }
        if (url.searchParams.has('error')) {
          res.end('Google connection cancelled. Return to Volplane.')
          rejectCode(url.searchParams.get('error') === 'client_user_mismatch'
            ? new AppError('unauthorized', 'Sign in with the Google account that created this personal project.')
            : new AppError('cancelled', 'Google permission was declined.'))
          return
        }
        const code = url.searchParams.get('code')
        if (!code || url.searchParams.getAll('code').length !== 1) {
          res.writeHead(400)
          res.end('Invalid authorization response.')
          return
        }
        res.end('Authorization received. Return to Volplane to finish connecting.')
        resolveCode(code)
      }).catch(() => {
        throw new AppError('setup', 'Cannot start the local Google callback.')
      })
      server = loopback.server
      const redirect = loopback.redirect
      abort = () => rejectCode(new AppError('cancelled', 'Google connection cancelled.'))
      signal.addEventListener('abort', abort, { once: true })
      timer = setTimeout(
        () =>
          rejectCode(new AppError('cancelled', 'Google sign-in timed out. Try connecting again.')),
        600000
      )
      if (signal.aborted) abort()
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth')
      const parameters = {
        client_id: client.client_id,
        redirect_uri: redirect,
        response_type: 'code',
        scope: SCOPES.join(' '),
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        access_type: 'offline',
        prompt: 'consent',
        ...(mailbox ? { login_hint: mailbox } : {})
      }
      Object.entries(parameters).forEach(([k, v]) => url.searchParams.set(k, v))
      await this.openBrowser(url.href)
      const code = await codePromise
      server.close()
      const token = await tokenRequest(
        client,
        { grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier },
        signal
      )
      assertMailScope(token.scope ?? '', true)
      const account = await verifyIdentity(token.access_token, signal, mailbox)
      if (!token.refresh_token)
        throw new AppError(
          'unauthorized',
          'Google did not return offline access. Reconnect and grant permission again.'
        )
      if (signal.aborted) throw new AppError('cancelled', 'Google connection cancelled.')
      const credential: Credential = {
        account,
        refreshToken: token.refresh_token,
        scope: token.scope!
      }
      await this.store.setCredential(credential, client)
      // Cancellation may arrive while the protected file is being written. Await
      // that write, then restore the previous grant before reporting cancellation.
      if (signal.aborted) {
        await this.store.setCredential(previousCredential, previousIssuer)
        throw new AppError('cancelled', 'Google connection cancelled.')
      }
      this.access = { token: token.access_token, expires: Date.now() + token.expires_in * 1000 }
      return account
    } finally {
      clearTimeout(timer)
      if (abort) signal.removeEventListener('abort', abort)
      server?.close()
    }
  }
  async token(signal: AbortSignal): Promise<string> {
    if (this.access && this.access.expires > Date.now() + 60000) return this.access.token
    if (this.refreshPromise) return this.refreshPromise
    const client = this.store.client(),
      credential = this.store.credential()
    if (!client || !credential || this.store.stale())
      throw new AppError('expired', 'Reconnect Google to refresh your inbox.')
    this.refreshPromise = (async () => {
      assertMailScope(credential.scope)
      const token = await tokenRequest(
        client,
        { grant_type: 'refresh_token', refresh_token: credential.refreshToken },
        signal
      )
      if (token.scope)
        assertMailScope(token.scope, credential.scope.split(/\s+/).includes(MODIFY_SCOPE))
      if (signal.aborted) throw new AppError('cancelled', 'Operation cancelled.')
      if (token.refresh_token)
        await this.store.setCredential({ ...credential, refreshToken: token.refresh_token })
      this.access = { token: token.access_token, expires: Date.now() + token.expires_in * 1000 }
      return token.access_token
    })().finally(() => {
      this.refreshPromise = null
    })
    return this.refreshPromise
  }
}

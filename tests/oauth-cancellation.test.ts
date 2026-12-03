// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { get } from 'node:http'
import { GoogleAuth } from '../src/main/auth/oauth'
import type { Credential, CredentialStore } from '../src/main/auth/credential-store'
import { READ_SCOPE, MODIFY_SCOPE } from '../src/shared/contracts'

const MAILBOX = 'owner@example.test'

vi.mock('electron', () => ({ app: {}, safeStorage: {} }))
afterEach(() => vi.unstubAllGlobals())

it.each([false, true])(
  'cancellation during credential persistence restores the previous grant (existing=%s)',
  async (existing) => {
    const previous: Credential | null = existing
      ? {
          account: { id: 'google_123', email: MAILBOX, name: 'Boundary' },
          refreshToken: 'previous-isolated-token',
          scope: READ_SCOPE
        }
      : null
    let credential = previous
    let writeStarted!: () => void, finishWrite!: () => void
    const started = new Promise<void>((resolve) => {
      writeStarted = resolve
    })
    const delayed = new Promise<void>((resolve) => {
      finishWrite = resolve
    })
    const setCredential = vi.fn(async (next: Credential | null) => {
      if (next?.refreshToken === 'new-isolated-token') {
        writeStarted()
        await delayed
      }
      credential = next
    })
    const store = {
      client: () => ({
        client_id: 'isolated.apps.googleusercontent.com',
        client_secret: 'isolated'
      }),
      credential: () => credential,
      issuer: () => null,
      setCredential
    } as unknown as CredentialStore
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === 'https://oauth2.googleapis.com/token')
          return Response.json({
            access_token: 'isolated-access',
            expires_in: 3600,
            refresh_token: 'new-isolated-token',
            scope: MODIFY_SCOPE,
            token_type: 'Bearer'
          })
        if (url === 'https://openidconnect.googleapis.com/v1/userinfo')
          return Response.json({ sub: '123', email: MAILBOX, email_verified: true })
        if (url === 'https://gmail.googleapis.com/gmail/v1/users/me/profile')
          return Response.json({ emailAddress: MAILBOX })
        throw new Error('Unexpected isolated request')
      })
    )
    const auth = new GoogleAuth(store, async (url) => {
      const consent = new URL(url)
      const callback = new URL(consent.searchParams.get('redirect_uri')!)
      callback.searchParams.set('state', consent.searchParams.get('state')!)
      callback.searchParams.set('code', 'isolated-code')
      await new Promise<void>((resolve, reject) => {
        get(callback, (response) => {
          response.resume()
          response.on('end', resolve)
        }).on('error', reject)
      })
    })
    const controller = new AbortController()
    const task = auth.connect(controller.signal)
    const outcome = expect(task).rejects.toMatchObject({ code: 'cancelled' })
    await started
    controller.abort()
    finishWrite()
    await outcome
    expect(credential).toEqual(previous)
    expect(setCredential).toHaveBeenCalledTimes(2)
  }
)

// A first connection hints no mailbox and asks for gmail.modify alone; a reconnect must
// return the mailbox this install already holds.
it.each([
  [null, 'owner@example.test', true],
  ['owner@example.test', 'owner@example.test', true],
  ['owner@example.test', 'other@example.test', false]
])('consent request and identity check (cached=%s, returned=%s)', async (cached, returned, ok) => {
  let credential: Credential | null = null
  const store = {
    client: () => ({ client_id: 'isolated.apps.googleusercontent.com', client_secret: 'isolated' }),
    credential: () => credential,
    issuer: () => null,
    setCredential: vi.fn(async (next: Credential | null) => {
      credential = next
    })
  } as unknown as CredentialStore
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === 'https://oauth2.googleapis.com/token')
        return Response.json({
          access_token: 'isolated-access',
          expires_in: 3600,
          refresh_token: 'isolated-token',
          scope: `openid ${MODIFY_SCOPE}`,
          token_type: 'Bearer'
        })
      if (url === 'https://openidconnect.googleapis.com/v1/userinfo')
        return Response.json({ sub: '123', email: returned, email_verified: true })
      if (url === 'https://gmail.googleapis.com/gmail/v1/users/me/profile')
        return Response.json({ emailAddress: returned })
      throw new Error('Unexpected isolated request')
    })
  )
  let consent!: URL
  const auth = new GoogleAuth(store, async (url) => {
    consent = new URL(url)
    const callback = new URL(consent.searchParams.get('redirect_uri')!)
    callback.searchParams.set('state', consent.searchParams.get('state')!)
    callback.searchParams.set('code', 'isolated-code')
    await new Promise<void>((resolve, reject) => {
      get(callback, (response) => {
        response.resume()
        response.on('end', resolve)
      }).on('error', reject)
    })
  })
  const task = auth.connect(new AbortController().signal, cached)
  if (ok) await expect(task).resolves.toMatchObject({ email: returned })
  else await expect(task).rejects.toMatchObject({ code: 'unauthorized' })
  expect(consent.searchParams.get('scope')).toBe(`openid email profile ${MODIFY_SCOPE}`)
  expect(consent.searchParams.get('login_hint')).toBe(cached)
  expect(credential === null).toBe(!ok)
})

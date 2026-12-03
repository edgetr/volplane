// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
let Gmail: typeof import('../src/main/mail/gmail').Gmail
let GoogleAuth: typeof import('../src/main/auth/oauth').GoogleAuth
let READ_SCOPE: typeof import('../src/shared/contracts').READ_SCOPE
const controllers: AbortController[] = []
const ok = () =>
  new Response(JSON.stringify({ emailAddress: 'boundary@example.invalid', historyId: 'opaque' }))
const limited = (seconds: number) =>
  new Response(JSON.stringify({ error: { errors: [{ reason: 'rateLimitExceeded' }] } }), {
    status: 403,
    headers: { 'Retry-After': String(seconds) }
  })
beforeEach(async () => {
  vi.resetModules()
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-10-14T02:00:00Z'))
  ;({ Gmail } = await import('../src/main/mail/gmail'))
  ;({ GoogleAuth } = await import('../src/main/auth/oauth'))
  ;({ READ_SCOPE } = await import('../src/shared/contracts'))
})
afterEach(async () => {
  controllers.splice(0).forEach((c) => c.abort())
  await vi.runAllTimersAsync()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
const controller = () => {
  const c = new AbortController()
  controllers.push(c)
  return c
}
it('refreshes through the actual GoogleAuth owner after a cooldown outlives the captured token', async () => {
  const epoch = Date.now(),
    expires = epoch + 70000,
    starts: { elapsed: number; authorization: string }[] = []
  const store = {
    client: () => ({ client_id: 'isolated', client_secret: 'isolated' }),
    stale: () => false,
    credential: () => ({
      account: { id: 'isolated-boundary', email: 'boundary@example.invalid' },
      refreshToken: 'isolated',
      scope: READ_SCOPE
    }),
    setCredential: async () => {}
  }
  const auth = new GoogleAuth(store as never, async () => {})
  ;(auth as unknown as { access: unknown }).access = { token: 'old', expires }
  const c = controller()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, init) => {
      if (String(url) === 'https://oauth2.googleapis.com/token')
        return new Response(
          JSON.stringify({
            access_token: 'fresh',
            expires_in: 3600,
            token_type: 'Bearer',
            scope: READ_SCOPE
          })
        )
      starts.push({ elapsed: Date.now() - epoch, authorization: init.headers.Authorization })
      if (starts.length === 1) return limited(90)
      if (Date.now() >= expires && init.headers.Authorization === 'Bearer old')
        return new Response('{}', { status: 401 })
      return ok()
    })
  )
  const result = new Gmail(() => auth.token(c.signal), c.signal).profile().then(
    (value) => ({ value }),
    (error) => ({ error })
  )
  await vi.runAllTimersAsync()
  expect(await result).toMatchObject({ value: { emailAddress: 'boundary@example.invalid' } })
  expect(starts).toEqual([
    { elapsed: 0, authorization: 'Bearer old' },
    { elapsed: 90000, authorization: 'Bearer fresh' }
  ])
})
it('discards a token when an in-flight response extends cooldown during acquisition', async () => {
  const epoch = Date.now(),
    starts: { elapsed: number; authorization: string }[] = []
  let finishFirst!: (response: Response) => void, finishToken!: (token: string) => void
  let tokenCalls = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, init) => {
      starts.push({ elapsed: Date.now() - epoch, authorization: init.headers.Authorization })
      return starts.length === 1
        ? new Promise<Response>((resolve) => {
            finishFirst = resolve
          })
        : ok()
    })
  )
  const a = controller(),
    b = controller()
  const first = new Gmail(async () => 'first', a.signal).profile()
  const second = new Gmail(
    async () =>
      ++tokenCalls === 1
        ? new Promise<string>((resolve) => {
            finishToken = resolve
          })
        : 'current',
    b.signal
  ).profile()
  await vi.advanceTimersByTimeAsync(1000)
  finishFirst(limited(90))
  await vi.advanceTimersByTimeAsync(0)
  await vi.advanceTimersByTimeAsync(70000)
  finishToken('expired-during-cooldown')
  await vi.runAllTimersAsync()
  await Promise.all([first, second])
  expect(starts.every((s) => s.authorization !== 'Bearer expired-during-cooldown')).toBe(true)
  expect(starts.slice(1).every((s) => s.elapsed >= 91000)).toBe(true)
  expect(tokenCalls).toBe(2)
})
it('expires a delayed token reservation at the bounded queue deadline and releases the lane', async () => {
  let finishToken!: (token: string) => void
  const fetch = vi.fn(async () => ok())
  vi.stubGlobal('fetch', fetch)
  const a = controller(),
    b = controller()
  const delayed = new Gmail(
    () =>
      new Promise<string>((resolve) => {
        finishToken = resolve
      }),
    a.signal
  )
    .profile()
    .catch((error) => error)
  await vi.advanceTimersByTimeAsync(120001)
  finishToken('late')
  await vi.advanceTimersByTimeAsync(0)
  expect(await delayed).toMatchObject({ code: 'provider' })
  expect(fetch).not.toHaveBeenCalled()
  const later = new Gmail(async () => 'current', b.signal).profile()
  await vi.runAllTimersAsync()
  await later
  expect(fetch).toHaveBeenCalledTimes(1)
})

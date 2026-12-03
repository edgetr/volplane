// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { AccountPhotos, googlePhotoUrl } from '../src/main/account-photos'

const JPEG = 'data:image/jpeg;base64,/9j/AAAA'
const store = () => {
  const values = new Map<string, unknown>()
  return {
    values,
    setting<T>(key: string, parse: (value: unknown) => T, fallback: T) { return values.has(key) ? parse(values.get(key)) : fallback },
    saveSetting: (key: string, value: unknown) => values.set(key, value)
  }
}
const answer = (userinfo: unknown, image: Response = new Response(new Uint8Array([1, 2, 3]), { status: 200 })) =>
  vi.fn(async (input: RequestInfo | URL) =>
    String(input).startsWith('https://openidconnect.googleapis.com') ? Response.json(userinfo) : image.clone()) as unknown as typeof fetch

it('asks Google for a small square and refuses addresses that are not Google images', () => {
  expect(googlePhotoUrl('https://lh3.googleusercontent.com/a/ACg8ocK=s96-c')).toBe('https://lh3.googleusercontent.com/a/ACg8ocK=s128-c')
  expect(googlePhotoUrl('https://lh3.googleusercontent.com/-x/AAAA/photo.jpg')).toBe('https://lh3.googleusercontent.com/-x/AAAA/photo.jpg')
  expect(googlePhotoUrl('https://lh3.googleusercontent.com/-x/AAAA/s96-c/photo.jpg')).toBe('https://lh3.googleusercontent.com/-x/AAAA/s128-c/photo.jpg')
  // Google's stand-in for an account with no photo is no photo.
  expect(googlePhotoUrl('https://lh3.googleusercontent.com/a/default-user=s96-c')).toBeNull()
  expect(googlePhotoUrl('http://lh3.googleusercontent.com/a/x=s96-c')).toBeNull()
  expect(googlePhotoUrl('https://evil.example/a/x=s96-c')).toBeNull()
  expect(googlePhotoUrl('https://notgoogleusercontent.com/a/x')).toBeNull()
  expect(googlePhotoUrl(undefined)).toBeNull()
})

it('reads the Google profile photo with the access token, keeps it as a data URL and shows it', async () => {
  const repo = store()
  const request = answer({ picture: 'https://lh3.googleusercontent.com/a/ACg8ocK=s96-c' })
  const photos = new AccountPhotos(repo, () => JPEG, request)
  expect(photos.photo('a')).toBeNull()
  expect(photos.due('a')).toBe(true)
  expect(await photos.refresh('a', async () => 'token')).toBe(true)
  expect(photos.photo('a')).toBe(JPEG)
  expect(photos.chosen('a')).toBe(false)
  expect(request).toHaveBeenCalledWith('https://openidconnect.googleapis.com/v1/userinfo', expect.objectContaining({ headers: { Authorization: 'Bearer token' } }))
  // The image host gets no credentials, and the address is the one at a small size.
  const image = vi.mocked(request).mock.calls[1]!
  expect(image[0]).toBe('https://lh3.googleusercontent.com/a/ACg8ocK=s128-c')
  expect(JSON.stringify(image[1])).not.toContain('Bearer')
  // At most once a day.
  expect(photos.due('a')).toBe(false)
  expect(photos.due('a', Date.now() + 25 * 60 * 60 * 1000)).toBe(true)
  // It survives a restart: the record is in the cache.
  expect(new AccountPhotos(repo, () => null).photo('a')).toBe(JPEG)
})

it('a photo the user chose wins over Google\'s, and Use Google photo goes back', async () => {
  const chosen = 'data:image/png;base64,iVBORw0KGgo='
  const photos = new AccountPhotos(store(), (bytes) => (bytes.length === 3 ? JPEG : bytes.length === 1 ? chosen : null), answer({ picture: 'https://lh3.googleusercontent.com/a/x=s96-c' }))
  await photos.refresh('a', async () => 'token')
  expect(photos.choose('a', Buffer.from([1]))).toBe(true)
  expect(photos.photo('a')).toBe(chosen)
  expect(photos.chosen('a')).toBe(true)
  // A later daily read does not replace it.
  expect(await photos.refresh('a', async () => 'token')).toBe(false)
  expect(photos.photo('a')).toBe(chosen)
  photos.choose('a', null)
  expect(photos.chosen('a')).toBe(false)
  expect(photos.photo('a')).toBe(JPEG)
})

it('a file that is no image is refused and changes nothing', () => {
  const photos = new AccountPhotos(store(), () => null)
  expect(photos.choose('a', Buffer.from('not an image'))).toBe(false)
  expect(photos.photo('a')).toBeNull()
})

it('an account with no Google photo, or a failed read, keeps the letter', async () => {
  const none = new AccountPhotos(store(), () => JPEG, answer({ name: 'No Photo' }))
  expect(await none.refresh('a', async () => 'token')).toBe(false)
  expect(none.photo('a')).toBeNull()
  // Answered, so not asked again today.
  expect(none.due('a')).toBe(false)
  const offline = new AccountPhotos(store(), () => JPEG, vi.fn(async () => { throw new Error('offline') }) as unknown as typeof fetch)
  expect(await offline.refresh('a', async () => 'token')).toBe(false)
  expect(offline.photo('a')).toBeNull()
  // Not answered, so it is asked again once the short wait is over (not for a day).
  expect(offline.due('a')).toBe(false)
  expect(offline.due('a', Date.now() + 16 * 60 * 1000)).toBe(true)
  const refused = new AccountPhotos(store(), () => JPEG, vi.fn(async () => new Response('no', { status: 401 })) as unknown as typeof fetch)
  expect(await refused.refresh('a', async () => 'token')).toBe(false)
})

it('a photo read still on its way when the account is removed is never stored', async () => {
  const repo = store()
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  const request = vi.fn(async (input: RequestInfo | URL) => {
    await held
    return String(input).startsWith('https://openidconnect.googleapis.com') ? Response.json({ picture: 'https://lh3.googleusercontent.com/a/x=s96-c' }) : new Response(new Uint8Array([1]))
  }) as unknown as typeof fetch
  const photos = new AccountPhotos(repo, () => JPEG, request)
  const reading = photos.refresh('a', async () => 'token')
  photos.forget('a')
  release()
  expect(await reading).toBe(false)
  expect(repo.values.size).toBe(0)
  expect(photos.photo('a')).toBeNull()
})

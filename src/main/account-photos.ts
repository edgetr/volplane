import { z } from 'zod'
import { AccountPhoto } from '../shared/accounts'
import type { MailRepository } from '../data/repository'

// Each account's photo: the Google profile photo, read with the `profile` scope Volplane already
// has, or one the user chose, which wins. Both are kept as small data URLs in the cache beside the
// account (`account-photo:<id>`, which removing the account deletes with the rest), and the window
// only ever receives the data URL, never Google's address.
const Stored = z.object({ google: AccountPhoto.nullable(), chosen: AccountPhoto.nullable(), checkedAt: z.number() }).strict()
type Stored = z.infer<typeof Stored>
const EMPTY: Stored = { google: null, chosen: null, checkedAt: 0 }
const DAY = 24 * 60 * 60 * 1000
// Another try after a failed read (offline, a token Google refused) waits this long.
const RETRY = 15 * 60 * 1000
const LIMIT = 1_000_000
const key = (id: string) => `account-photo:${id}`

// Google's photo address at a size we keep: `=s96-c` on the newer addresses, `/s96-c/` on older ones.
// Anything that is not an https address on Google's image hosts, and Google's stand-in for an
// account with no photo, is no photo.
export function googlePhotoUrl(value: string | undefined, size = 128): string | null {
  if (!value) return null
  let url: URL
  try { url = new URL(value) } catch { return null }
  if (url.protocol !== 'https:' || !/(?:^|\.)googleusercontent\.com$/.test(url.hostname)) return null
  if (url.pathname.includes('default-user')) return null
  url.pathname = url.pathname
    .replace(/=s\d+(-[a-z0-9-]*)?$/, (_, rest: string | undefined) => `=s${size}${rest ?? '-c'}`)
    .replace(/\/s\d+(-[a-z0-9-]*)?\//, (_, rest: string | undefined) => `/s${size}${rest ?? '-c'}/`)
  url.search = ''
  url.hash = ''
  return url.href
}

export class AccountPhotos {
  private values = new Map<string, Stored>()
  private tried = new Map<string, number>()
  // Bumped when an account goes, so a read still on its way never stores a photo for it.
  private generations = new Map<string, number>()
  constructor(
    private repo: Pick<MailRepository, 'setting' | 'saveSetting'>,
    // Squares an image to a small data URL (photo-image.ts); null when it is no image.
    private square: (bytes: Buffer) => string | null,
    private request: typeof fetch = fetch
  ) {}
  private read(id: string): Stored {
    let value = this.values.get(id)
    if (!value) {
      try { value = this.repo.setting(key(id), (stored) => Stored.parse(stored), EMPTY) } catch { value = EMPTY }
      this.values.set(id, value)
    }
    return value
  }
  private write(id: string, value: Stored) {
    this.repo.saveSetting(key(id), value)
    this.values.set(id, value)
  }
  photo(id: string): string | null {
    const value = this.read(id)
    return value.chosen ?? value.google
  }
  chosen(id: string) {
    return !!this.read(id).chosen
  }
  // The account is gone with its setting (`removeAccount`); this drops what is held in memory.
  forget(id: string) {
    this.values.delete(id)
    this.tried.delete(id)
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1)
  }
  // The user's own photo, from the bytes of an image file; null goes back to Google's.
  choose(id: string, bytes: Buffer | null): boolean {
    const current = this.read(id)
    if (!bytes) {
      this.write(id, { ...current, chosen: null })
      return true
    }
    const data = this.square(bytes)
    if (!data || !AccountPhoto.safeParse(data).success) return false
    this.write(id, { ...current, chosen: data })
    return true
  }
  // Google's photo is read when an account connects and then at most once a day.
  due(id: string, now = Date.now()) {
    return now - this.read(id).checkedAt >= DAY && now - (this.tried.get(id) ?? 0) >= RETRY
  }
  // Reads the Google profile photo with an access token: OpenID userinfo names the picture, then
  // its address is fetched at a small size. True when what the window shows changed.
  async refresh(id: string, token: (signal: AbortSignal) => Promise<string>): Promise<boolean> {
    const generation = this.generations.get(id) ?? 0
    this.tried.set(id, Date.now())
    const signal = AbortSignal.timeout(20000)
    try {
      const bearer = await token(signal)
      const identity = await this.request('https://openidconnect.googleapis.com/v1/userinfo', {
        headers: { Authorization: `Bearer ${bearer}` },
        signal
      })
      if (!identity.ok) return false
      const profile = z.object({ picture: z.string().optional() }).safeParse(await identity.json())
      const url = googlePhotoUrl(profile.success ? profile.data.picture : undefined)
      let data: string | null = null
      if (url) {
        // No credentials go to the image host: the address is public.
        const response = await this.request(url, { headers: { Accept: 'image/jpeg,image/png' }, signal })
        if (!response.ok || Number(response.headers.get('content-length') ?? 0) > LIMIT) return false
        // Redirects stay on Google's image hosts.
        if (response.url && googlePhotoUrl(response.url) === null) return false
        const bytes = Buffer.from(await response.arrayBuffer())
        if (bytes.length > LIMIT) return false
        data = this.square(bytes)
        if (!data) return false
      }
      if ((this.generations.get(id) ?? 0) !== generation) return false
      const current = this.read(id)
      this.write(id, { ...current, google: data, checkedAt: Date.now() })
      return !current.chosen && current.google !== data
    } catch {
      // Offline or refused: the photo stays as it was and the next try is later.
      return false
    }
  }
}

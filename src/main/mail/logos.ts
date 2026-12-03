import { createHash } from 'node:crypto'
import dns from 'node:dns'
import { domainToASCII } from 'node:url'
import { automatedSender, type CachedLogo, type MailRepository } from '../../data/repository'
import { SENDER_LOGO_DAYS, SenderDomain, type SenderLogo } from '../../shared/contracts'
import { imageSize, imageType } from './attachments'
import { fetchVetted, Refused, type FetchOptions } from './remote-images'
import { svgWithinBudget } from './svg'

// Brand logos beside senders, looked up once per sender domain and kept in the cache for a week
// (`sender_logos`, shared by every account: a domain's public logo is no account's mail). Its BIMI
// logo first (the TXT record default._bimi.<domain>, an SVG over https), and only for mail a list or
// a machine sent, the domain's own icon at fixed paths (/favicon.ico, /apple-touch-icon.png). Both
// go over the remote images' vetted path: public addresses only, no cookies, referrer or
// credentials, a generic browser User-Agent, at most three redirects each checked again. The
// window shows a logo only as an <img> data URL, so an SVG runs nothing. A lookup tells the
// sender's domain (and the DNS resolver) that this computer received its mail, as an image would:
// none is made while offline, for Trash or Spam, for mail whose From failed DMARC at Gmail, for
// freemail domains or the account's own, or for a domain only quoted or forwarded mail names (only
// a message's own From counts).

export const LOGO_DAYS = SENDER_LOGO_DAYS
const BIMI_BYTES = 64_000
const ICON_BYTES = 200_000
// An icon larger than this many pixels is no icon.
const ICON_PIXELS = 4_000_000
const DNS_WAIT = 4000
const LOOKUP_WAIT = 15000
// How long a request waits for lookups before answering with what is decided; the rest are
// `pending` and asked about again by the window.
const ANSWER_WAIT = 2500
const CONCURRENT = 4

// Mailbox providers whose addresses belong to people, by their registrable domain's first label.
const FREEMAIL = new Set([
  'gmail', 'googlemail', 'outlook', 'hotmail', 'live', 'msn', 'passport', 'yahoo', 'ymail', 'rocketmail',
  'icloud', 'me', 'mac', 'aol', 'aim', 'proton', 'protonmail', 'pm', 'gmx', 'web', 'mail', 'email', 'yandex',
  'ya', 'zoho', 'zohomail', 'fastmail', 'fastmail.fm', 'hey', 'tutanota', 'tuta', 'tutamail', 'qq', '163', '126',
  'sina', 'naver', 'daum', 'hanmail', 'rediffmail', 'libero', 'virgilio', 'orange', 'wanadoo', 'free',
  'laposte', 't-online', 'freenet', 'seznam', 'wp', 'o2', 'interia', 'onet', 'btinternet', 'sky', 'comcast',
  'verizon', 'att', 'sbcglobal', 'bellsouth', 'cox', 'charter', 'earthlink', 'juno', 'optonline', 'shaw',
  'rogers', 'telus', 'bigpond', 'optusnet', 'mailbox', 'posteo', 'runbox', 'disroot', 'skiff', 'duck',
  'hushmail', 'lycos', 'inbox', 'rambler', 'ukr', 'bk', 'list', 'internet'
])
const SECOND_LEVEL = /^(?:co|com|net|org|gov|edu|ac|or|ne|go|gen|ltd|plc|sch|nic|mil|biz|info|gob|gv)$/
// The registrable part of a domain, by a small rule: its last two labels, or three under a
// country's second level (example.co.uk, example.com.tr).
export function registrable(domain: string) {
  const labels = domain.split('.')
  if (labels.length <= 2) return domain
  const take = labels.at(-1)!.length === 2 && SECOND_LEVEL.test(labels.at(-2)!) ? 3 : 2
  return labels.slice(-take).join('.')
}
export const freemail = (domain: string) => FREEMAIL.has(registrable(domain).split('.')[0]!)
// The domain of an address, as DNS writes it (lowercase, IDN in punycode), or null.
export function senderDomain(address: string): string | null {
  const at = address.lastIndexOf('@')
  if (at < 1) return null
  const domain = domainToASCII(address.slice(at + 1).trim().replace(/\.$/, '').toLowerCase())
  return SenderDomain.safeParse(domain).success ? domain : null
}

// The logo a BIMI record (RFC draft, "v=BIMI1; l=<https URL>") points to: its URL, `null` when the
// domain declines to publish one (an empty l=), and undefined when there is no usable record.
export function bimiLocation(records: string[][]): string | null | undefined {
  const found = records.map((chunks) => chunks.join('')).filter((text) => /^\s*v\s*=\s*BIMI1\s*(?:;|$)/.test(text))
  if (found.length !== 1) return undefined
  const tags = new Map<string, string>()
  for (const part of found[0]!.split(';')) {
    const at = part.indexOf('=')
    if (at > 0) tags.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim())
  }
  const location = tags.get('l')
  if (location === undefined) return undefined
  if (!location) return null
  const first = location.split(',')[0]!.trim()
  try {
    const url = new URL(first)
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined
  } catch {
    return undefined
  }
}

// An icon file's largest picture: a PNG it carries as itself, or the icon whole (its pictures
// drawn from bitmaps), with that picture's size. Null for anything else.
export function iconPicture(bytes: Buffer): { mimeType: SenderLogo['mimeType']; bytes: Buffer; width: number; height: number } | null {
  if (bytes.length < 22 || bytes.readUInt16LE(0) !== 0 || bytes.readUInt16LE(2) !== 1) return null
  const count = bytes.readUInt16LE(4)
  if (!count || count > 64 || 6 + count * 16 > bytes.length) return null
  let best: { width: number; height: number; size: number; offset: number } | null = null
  for (let index = 0; index < count; index++) {
    const at = 6 + index * 16
    const entry = {
      width: bytes[at] || 256,
      height: bytes[at + 1] || 256,
      size: bytes.readUInt32LE(at + 8),
      offset: bytes.readUInt32LE(at + 12)
    }
    if (!entry.size || entry.offset + entry.size > bytes.length) return null
    if (!best || entry.width * entry.height > best.width * best.height) best = entry
  }
  if (!best) return null
  const picture = bytes.subarray(best.offset, best.offset + best.size)
  if (imageType(picture) === 'image/png') {
    const size = imageSize(picture, 'image/png')
    return size ? { mimeType: 'image/png', bytes: Buffer.from(picture), ...size } : null
  }
  return { mimeType: 'image/x-icon', bytes, width: best.width, height: best.height }
}
// A fetched icon as the window may show it: a raster image larger than 16px each way, within its
// pixels.
export function iconImage(bytes: Buffer, declared: string) {
  const icon = iconPicture(bytes)
  if (icon) return icon.width > 16 && icon.height > 16 && icon.width * icon.height <= ICON_PIXELS ? icon : null
  // Raster only: an SVG logo is a BIMI logo's alone.
  const type = imageType(bytes, declared)
  if (!type || type === 'image/svg+xml') return null
  const size = imageSize(bytes, type)
  return size && size.width > 16 && size.height > 16 && size.width * size.height <= ICON_PIXELS
    ? { mimeType: type, bytes, ...size }
    : null
}

// Why a lookup ended without a logo: may work later (`retry`), or decided.
class Undecided extends Error {}
export type TxtResolver = (name: string) => Promise<string[][]>
const systemTxt: TxtResolver = (name) => dns.promises.resolveTxt(name)
export type LogoOptions = {
  fetch?: FetchOptions
  txt?: TxtResolver
  // Whether the computer is online; Electron's own answer by default.
  online?: () => boolean | Promise<boolean>
  now?: () => number
  answerWait?: number
}
async function systemOnline() {
  try {
    const { net } = await import('electron')
    return typeof net?.isOnline === 'function' ? net.isOnline() : true
  } catch {
    return true
  }
}
function within<T>(task: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    task,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Undecided()), ms)
    })
  ]).finally(() => clearTimeout(timer))
}

// One mail's sender, as the window shows it: its domain, and whether a list or a machine sent it
// (which lets the domain's own icon show).
type Want = { domain: string; bulk: boolean }

export class SenderLogos {
  private running = new Map<string, Promise<void>>()
  private active = 0
  private waiting: (() => void)[] = []
  constructor(
    private repo: Pick<MailRepository, 'senderLogo' | 'saveSenderLogo'>,
    private options: LogoOptions = {}
  ) {}
  private now() {
    return this.options.now?.() ?? Date.now()
  }
  private fresh(logo: CachedLogo | null) {
    return !!logo && this.now() - logo.checkedAt < LOGO_DAYS * 86400000
  }
  // Whether this cached state decides a sender: a logo or none for it, with nothing left to try.
  private decides(logo: CachedLogo | null, bulk: boolean) {
    return this.fresh(logo) && (logo!.status !== 'nobimi' || !bulk)
  }
  // The logo the window shows for a sender, from the cache: a BIMI logo for any mail, the
  // domain's own icon only for list or machine mail.
  private shown(logo: CachedLogo | null, bulk: boolean): SenderLogo['mimeType'] | null {
    if (!logo || !('bytes' in logo) || (logo.status === 'icon' && !bulk)) return null
    // A logo cached before SVGs were bounded is held to the same bound.
    if (logo.mimeType === 'image/svg+xml' && !this.bounded(logo.bytes)) return null
    return logo.mimeType as SenderLogo['mimeType']
  }
  private readonly boundedLogos = new Map<string, boolean>()
  private bounded(bytes: Buffer) {
    const key = createHash('sha256').update(bytes).digest('base64')
    let within = this.boundedLogos.get(key)
    if (within === undefined) {
      within = svgWithinBudget(bytes, true)
      this.boundedLogos.set(key, within)
      if (this.boundedLogos.size > 512) this.boundedLogos.delete(this.boundedLogos.keys().next().value!)
    }
    return within
  }
  // Each sender's domain with a logo to show, the logos, and the domains not decided yet. Lookups
  // run only while online, at most four at once; one already under way is joined.
  async logos(wants: (Want | null)[]): Promise<{ items: { domain: string | null; pending?: true }[]; logos: SenderLogo[] }> {
    const byDomain = new Map<string, boolean>()
    for (const want of wants) if (want) byDomain.set(want.domain, (byDomain.get(want.domain) ?? false) || want.bulk)
    const online = await (this.options.online ?? systemOnline)()
    const lookups: Promise<void>[] = []
    let showing = false
    for (const [domain, bulk] of byDomain) {
      const cached = this.repo.senderLogo(domain)
      if (this.shown(cached, bulk)) showing = true
      if (this.decides(cached, bulk) || !online) continue
      const lookup = this.lookup(domain, bulk).catch(() => {})
      // A stale logo shows until its lookup replaces it, so its refresh runs on unawaited.
      if (!this.shown(cached, bulk)) lookups.push(lookup)
    }
    // The answer waits for lookups only while it has no logo to show at all (a new sender's first
    // mail): a list's rows get the logos already known at once, and the new ones when asked again.
    if (lookups.length && !showing)
      await Promise.race([
        Promise.allSettled(lookups),
        new Promise((resolve) => setTimeout(resolve, this.options.answerWait ?? ANSWER_WAIT))
      ])
    const logos = new Map<string, SenderLogo>()
    const items = wants.map((want) => {
      if (!want) return { domain: null }
      const cached = this.repo.senderLogo(want.domain)
      // A stale logo shows until a lookup replaces it.
      const pending = this.decides(cached, want.bulk) ? {} : { pending: true as const }
      const type = this.shown(cached, want.bulk)
      if (!type || !cached || !('bytes' in cached)) return { domain: null, ...pending }
      logos.set(want.domain, { domain: want.domain, mimeType: type, content: cached.bytes.toString('base64') })
      return { domain: want.domain, ...pending }
    })
    return { items, logos: [...logos.values()] }
  }
  private lookup(domain: string, bulk: boolean): Promise<void> {
    const key = `${domain}\u0000${bulk}`
    const running = this.running.get(key)
    if (running) return running
    const task = this.slot(() => this.look(domain, bulk)).finally(() => this.running.delete(key))
    this.running.set(key, task)
    return task
  }
  private async slot<T>(task: () => Promise<T>) {
    if (this.active >= CONCURRENT) await new Promise<void>((resolve) => this.waiting.push(resolve))
    else this.active++
    try {
      return await task()
    } finally {
      const next = this.waiting.shift()
      if (next) next()
      else this.active--
    }
  }
  // Looks a domain up and keeps what it found. One that may work later keeps what the cache had.
  private async look(domain: string, bulk: boolean) {
    const signal = AbortSignal.timeout(LOOKUP_WAIT)
    const cached = this.repo.senderLogo(domain)
    try {
      const bimi = this.fresh(cached) && cached!.status === 'nobimi' ? undefined : await this.bimi(domain, signal)
      if (bimi) return this.repo.saveSenderLogo(domain, { status: 'bimi', ...bimi, checkedAt: this.now() })
      // A domain that declines BIMI (an empty l=) gets no icon either.
      if (bimi === null || !bulk) return this.repo.saveSenderLogo(domain, { status: bimi === null ? 'none' : 'nobimi', checkedAt: this.now() })
      const icon = await this.icon(domain, signal)
      this.repo.saveSenderLogo(domain, icon ? { status: 'icon', ...icon, checkedAt: this.now() } : { status: 'none', checkedAt: this.now() })
    } catch {
      // Offline, a timeout, a server error: asked again later.
    }
  }
  // The domain's BIMI logo (its own record, else its registrable domain's), `null` when it declines
  // one, undefined when it has none. Throws Undecided for what may work later.
  private async bimi(domain: string, signal: AbortSignal) {
    for (const name of [...new Set([domain, registrable(domain)])]) {
      let records: string[][]
      try {
        records = await within((this.options.txt ?? systemTxt)(`default._bimi.${name}`), DNS_WAIT)
      } catch (error) {
        const code = (error as { code?: string }).code
        if (code === 'ENOTFOUND' || code === 'ENODATA' || code === 'NXDOMAIN') continue
        throw new Undecided()
      }
      const location = bimiLocation(records)
      if (location === undefined) continue
      if (location === null) return null
      const logo = await this.get(location, BIMI_BYTES, 'image/svg+xml', signal)
      if (!logo?.body || imageType(logo.body, logo.type.split(';')[0]!.trim()) !== 'image/svg+xml' || !svgWithinBudget(logo.body, true))
        return undefined
      return { mimeType: 'image/svg+xml', bytes: logo.body }
    }
    return undefined
  }
  // The domain's own icon at its fixed paths (its registrable domain's too), one larger than 16px.
  private async icon(domain: string, signal: AbortSignal) {
    for (const host of [...new Set([domain, registrable(domain)])])
      for (const path of ['/favicon.ico', '/apple-touch-icon.png']) {
        const answer = await this.get(`https://${host}${path}`, ICON_BYTES, 'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5', signal)
        const icon = answer?.body && iconImage(answer.body, answer.type.split(';')[0]!.trim())
        if (icon) return { mimeType: icon.mimeType, bytes: icon.bytes }
      }
    return null
  }
  // A GET over the vetted path, https on every hop: its answer, or null when it is refused for good
  // (no such file, not allowed, a redirect to plain http); Undecided when it may answer later.
  private async get(url: string, limit: number, accept: string, signal: AbortSignal) {
    try {
      return await fetchVetted(url, signal, limit, this.options.fetch, { accept, secure: true })
    } catch (error) {
      if (error instanceof Refused && !error.retry) return null
      throw new Undecided()
    }
  }
}

// What the window asks a sender's logo for: the domain of the mail's own From, and whether a list
// or a machine sent it; null for mail that never gets a logo.
export function wantedLogo(
  facts: { sender: string | null; bulk: boolean; dmarc?: 'pass' | 'fail'; junk: boolean } | null,
  own: ReadonlySet<string>
): Want | null {
  if (!facts?.sender || facts.junk || facts.dmarc === 'fail') return null
  const domain = senderDomain(facts.sender)
  if (!domain || freemail(domain)) return null
  const owned = new Set([...own].flatMap((address) => {
    const value = senderDomain(address)
    return value ? [registrable(value)] : []
  }))
  if (owned.has(registrable(domain))) return null
  return { domain, bulk: facts.bulk || automatedSender(facts.sender) }
}

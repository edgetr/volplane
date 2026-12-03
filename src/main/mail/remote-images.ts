import { createHash } from 'node:crypto'
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import tls from 'node:tls'
import zlib from 'node:zlib'
import type { CachedImage } from '../../data/repository'
import type { RemoteImage } from '../../shared/contracts'
import {
  BACKGROUND_ELEMENTS,
  REMOTE_IMAGE_COUNT,
  backgroundAttributeUrl,
  remoteImageUrl,
  srcsetCandidate,
  styleUrls
} from '../../shared/remote-images'
import { darkOnClear, imageSize, imageType, withinPixels } from './attachments'
import { readTags } from './html-tags'
import { svgWithinBudget } from './svg'

// Remote images load automatically, through main: the message frame itself never makes a network
// request and keeps its deny-all CSP. Main reads the image URLs from the message it holds (never
// from the window), drops tracking pixels and known open trackers before any request, fetches the
// rest without cookies, referrer or credentials over a path that refuses private networks, checks
// that what came back is an image, and keeps it in the account's cache so reopening the message
// asks nothing again. The window gets data URLs. The sender can still see the address and the time
// of the first opening.

// Per image, per message, and in time.
export const IMAGE_BYTES = 10_000_000
export const MESSAGE_BYTES = 40_000_000
// Decoded size, which bytes don't bound: per image (by its header) and per message.
export const IMAGE_PIXELS = 25_000_000
export const MESSAGE_PIXELS = 150_000_000
const HOP_TIMEOUT = 10_000
const IMAGE_TIMEOUT = 20_000
const MESSAGE_TIMEOUT = 60_000
const DNS_TIMEOUT = 5_000
const REDIRECTS = 3
const PER_MESSAGE = 4
const GLOBAL = 6
// Messages whose allowances are kept between requests: the ones asked about lately.
const LEDGERS = 64

// ---- What a message names ----

// The images a message's bodies name (`named`: every <img> source, srcset candidate, video poster,
// background attribute, and url() in a style or style sheet), and of those the ones main lets the
// window ask for (`allowed`). Which images a body shows is decided by Chromium, laying out the
// reader's own document in the measuring window (src/main/measure.ts); this is a coarse guard
// behind it: an image named only by <img> elements each declared 2px or less, or hidden by their
// own inline display:none or visibility:hidden, is never fetched. Read in time linear in the HTML.
// A length is a few characters once the spaces around it are gone; a longer value is no size (and
// is never matched whole: a long run of spaces inside it would cost its square).
const pixels = (value: string | undefined) => {
  const trimmed = value?.trim() ?? ''
  const match = trimmed.length > 64 ? null : /^([\d.]+)\s*(?:px)?$/i.exec(trimmed)
  return match ? Number(match[1]) : null
}
// A style without its comments, each found once (an unclosed one runs to the end, as CSS reads it).
const uncommented = (style: string) => {
  let kept = '',
    at = 0
  for (;;) {
    const start = style.indexOf('/*', at)
    if (start < 0) return kept + style.slice(at)
    kept += style.slice(at, start)
    const end = style.indexOf('*/', start + 2)
    if (end < 0) return kept
    at = end + 2
  }
}
// A property's last declaration in an inline style, comments and !important dropped.
const declared = (style: string, property: 'width' | 'height' | 'display' | 'visibility') => {
  let found: string | undefined
  for (const part of uncommented(style).split(';')) {
    const colon = part.indexOf(':')
    if (colon > 0 && part.slice(0, colon).trim().toLowerCase() === property)
      found = part.slice(colon + 1).replace(/!\s*important\s*$/i, '').trim().toLowerCase()
  }
  return found
}
export function messageImages(htmls: string[]) {
  const named = new Set<string>(),
    allowed = new Set<string>()
  const name = (value: string | null | undefined, allow: boolean) => {
    const url = remoteImageUrl(value)
    if (!url || named.size >= 5000) return
    named.add(url)
    if (allow) allowed.add(url)
  }
  for (const html of htmls) {
    if (!html) continue
    let sheet: string[] | null = null
    readTags(html, {
      open(tag, attributes) {
        const style = attributes.style ?? ''
        if (tag === 'img') {
          const width = pixels(attributes.width ?? declared(style, 'width')),
            height = pixels(attributes.height ?? declared(style, 'height'))
          const tiny = (width !== null && width <= 2) || (height !== null && height <= 2)
          const source = attributes.src?.trim() ? attributes.src : srcsetCandidate(attributes.srcset)
          const hidden = declared(style, 'display') === 'none' || declared(style, 'visibility') === 'hidden'
          name(source, !tiny && !hidden)
        }
        if (tag === 'video') name(attributes.poster, true)
        if (BACKGROUND_ELEMENTS.has(tag)) name(backgroundAttributeUrl(attributes.background), true)
        for (const url of styleUrls(style)) name(url.value, true)
        if (tag === 'style') sheet = []
      },
      close(tag) {
        if (tag !== 'style' || !sheet) return
        for (const url of styleUrls(sheet.join('').slice(0, 2_000_000))) name(url.value, true)
        sheet = null
      },
      text(text) {
        if (sheet && sheet.length < 100_000) sheet.push(text)
      }
    })
    if (sheet) for (const url of styleUrls((sheet as string[]).join('').slice(0, 2_000_000))) name(url.value, true)
  }
  return { allowed, named }
}

// Known email open-tracking endpoints, written for Volplane from how each service's open pixel
// is addressed. A URL here is never requested, whatever its size.
const TRACKERS: { host?: RegExp; path?: RegExp }[] = [
  // Mailchimp and Mandrill.
  { host: /(^|\.)list-manage\d*\.com$/, path: /^\/track\/open/ },
  { host: /(^|\.)mandrillapp\.com$/, path: /^\/track\/open/ },
  // SendGrid, also on a sender's own link-branding domain.
  { path: /^\/wf\/open\b/ },
  // Mailgun (and Substack, which sends through it) on its email.* tracking hosts.
  { host: /^email\./, path: /^\/o\/[\w-]{8,}/ },
  // Amazon SES.
  { host: /(^|\.)awstrack\.me$/, path: /^\/I0\// },
  // HubSpot.
  { host: /(^|\.)(hubspot|hubspotemail|hubspotlinks|hubspotstarter|hs-sites|hubspotfree)\.(com|net)$/, path: /^\/(e1t\/o|e2t\/to|e3t\/to|Cto|__ptq\.gif)/ },
  { host: /^track\.hubspot\.com$/ },
  // Salesforce Marketing Cloud (ExactTarget) and Pardot.
  { path: /\/open\.aspx$/i },
  { host: /(^|\.)exct\.net$/ },
  { host: /(^|\.)pardot\.com$/, path: /\/(open|pixel)/i },
  // Marketo.
  { path: /^\/trk$/, host: /(^|\.)(mktoweb|mkt\d+)\.com$/ },
  { host: /(^|\.)mktotracking\.com$/ },
  // Constant Contact, Campaign Monitor, Brevo (Sendinblue), Mailjet, Postmark, Customer.io.
  { host: /(^|\.)rs6\.net$/, path: /^\/on\.jsp/ },
  { host: /(^|\.)(createsend\d*|cmail\d+)\.com$/, path: /\/(o\.gif|t\/[^/]*-o-)/ },
  { path: /^\/tr\/op\// },
  { host: /(^|\.)mjt\.lu$/, path: /^\/oo\// },
  { host: /(^|\.)pstmrk\.it$/, path: /^\/open/ },
  { host: /(^|\.)customer\.io$/, path: /^\/e\/o\// },
  { path: /^\/e\/o\/[\w-]{16,}/ },
  // Klaviyo, ConvertKit, Intercom, Iterable.
  { host: /^trk\.klaviyo(mail)?\.com$/ },
  { host: /^open\.convertkit-mail\d*\.com$/ },
  { host: /(^|\.)(intercom-mail|intercom)\.(com|io)$/, path: /^\/(via\/)?o\b/ },
  { host: /(^|\.)iterable\.com$/, path: /\/e\/eo/ },
  // Sales and Gmail-extension trackers.
  { host: /(^|\.)mailtrack\.io$/ },
  { host: /(^|\.)mltrk\.io$/ },
  { host: /(^|\.)yesware\.com$/, path: /^\/t\// },
  { host: /^mailfoogae\.appspot\.com$/ },
  { host: /^r\.superhuman\.com$/ },
  { host: /(^|\.)mixmax\.com$/, path: /^\/(api\/track|t\/)/ },
  { host: /^track\.mixmax\.com$/ },
  { host: /(^|\.)mailstat\.us$/ },
  { host: /(^|\.)bl-1\.com$/ },
  { host: /(^|\.)contactmonkey\.com$/, path: /tracker/ },
  { host: /(^|\.)mailtag\.io$/ },
  { host: /(^|\.)saleshandy\.com$/, path: /open/i },
  { host: /(^|\.)close\.(io|com)$/, path: /^\/email_opened\// },
  { host: /(^|\.)salesloft\.com$/, path: /^\/(t|o)\// },
  { host: /(^|\.)outreach\.io$/, path: /^\/api\/t\// },
  { host: /(^|\.)gmass\.(co|us)$/ },
  { host: /(^|\.)getnotify\.com$/ },
  { host: /(^|\.)lemlist\.com$/, path: /track/ },
  { host: /(^|\.)woodpecker\.co$/ },
  { host: /(^|\.)snov\.io$/, path: /track/ },
  { host: /(^|\.)polymail\.io$/, path: /track|\/t\// },
  { host: /(^|\.)frontapp\.com$/, path: /^\/api\/1\/noauth\/t\// },
  // Social networks' and notification senders' own open beacons.
  { host: /(^|\.)linkedin\.com$/, path: /^\/emimp\// },
  { host: /(^|\.)(facebook|facebookmail)\.com$/, path: /^\/email_open_log_pic\.php/ },
  { host: /(^|\.)(twitter|x)\.com$/, path: /^\/scribe\/ibis/ },
  { host: /(^|\.)quora\.com$/, path: /^\/qemail\/mark_read/ },
  { host: /(^|\.)medium\.com$/, path: /^\/_\/stat/ },
  { host: /^notifications\.googleapis\.com$/, path: /^\/email\/t\// },
  // Common open-pixel paths on any host.
  { path: /\/(track|tracking|trk)\/(open|opens|o)\b/i },
  { path: /\/(trackopen|track-open|open-track|email-open|emailopen|mail-open)\b/i },
  { path: /\/(open|opened|pixel|tracking|tracker|track|beacon|1x1|openrate)\.(gif|png|jpe?g|php|aspx|jsp)$/i },
  { host: /^(pixel|pixels|tracking|tracker|opens?track)\./ }
]
export function trackerUrl(value: string) {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  const path = url.pathname
  return TRACKERS.some((rule) => (!rule.host || rule.host.test(host)) && (!rule.path || rule.path.test(path)))
}

// ---- Addresses ----

function v4(text: string) {
  const parts = text.split('.').map(Number)
  return (((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0) as number
}
// Not a public IPv4 address: this network, private, CGNAT, loopback, link-local, IETF and
// documentation ranges, 6to4 relay, benchmarking, multicast, reserved and broadcast.
const PRIVATE_V4: [number, number][] = [
  [0x00000000, 8],
  [0x0a000000, 8],
  [0x64400000, 10],
  [0x7f000000, 8],
  [0xa9fe0000, 16],
  [0xac100000, 12],
  [0xc0000000, 24],
  [0xc0000200, 24],
  [0xc0586300, 24],
  [0xc0a80000, 16],
  [0xc6120000, 15],
  [0xc6336400, 24],
  [0xcb007100, 24],
  [0xe0000000, 4],
  [0xf0000000, 4]
]
const publicV4 = (address: number) =>
  !PRIVATE_V4.some(([base, bits]) => address >>> (32 - bits) === base >>> (32 - bits))
function v6Groups(text: string): number[] | null {
  let value = text.toLowerCase()
  if (value.includes('%')) return null
  const colon = value.lastIndexOf(':')
  const tail = value.slice(colon + 1)
  if (tail.includes('.')) {
    if (isIP(tail) !== 4) return null
    const address = v4(tail)
    value = `${value.slice(0, colon + 1)}${(address >>> 16).toString(16)}:${(address & 0xffff).toString(16)}`
  }
  const halves = value.split('::')
  if (halves.length > 2) return null
  const read = (half: string) => (half ? half.split(':').map((group) => Number.parseInt(group, 16)) : [])
  const head = read(halves[0]!),
    rest = halves.length === 2 ? read(halves[1]!) : []
  const groups = halves.length === 2 ? [...head, ...Array<number>(8 - head.length - rest.length).fill(0), ...rest] : head
  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : null
}
// A public IPv6 address: global unicast (2000::/3) outside the IETF, documentation, 6to4-of-private
// and SRv6 blocks, or a NAT64 or IPv4-mapped form of a public IPv4 address. Unique-local,
// link-local, site-local, multicast, loopback, unspecified and IPv4-compatible are not.
function publicV6(groups: number[]) {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number]
  const embedded = ((g6 << 16) | g7) >>> 0
  if (!g0 && !g1 && !g2 && !g3 && !g4) {
    if (g5 === 0xffff) return publicV4(embedded)
    return false
  }
  if (g0 === 0x64 && g1 === 0xff9b) return !g2 && !g3 && !g4 && !g5 && publicV4(embedded)
  if ((g0 & 0xe000) !== 0x2000) return false
  if (g0 === 0x2001 && g1 < 0x0200) return false
  if (g0 === 0x2001 && g1 === 0x0db8) return false
  if (g0 === 0x2002) return publicV4(((g1 << 16) | g2) >>> 0)
  if (g0 === 0x3fff && g1 < 0x1000) return false
  if (g0 === 0x5f00) return false
  return true
}
export function publicAddress(address: string) {
  const family = isIP(address)
  if (family === 4) return publicV4(v4(address))
  if (family === 6) {
    const groups = v6Groups(address)
    return !!groups && publicV6(groups)
  }
  return false
}

// ---- Fetching ----

// Why an image didn't load: may load later (`retry`), a tracker (`blocked`), or refused; with the
// bytes it read before it was refused (an answer larger than its allowance, read until it was).
export class Refused extends Error {
  constructor(
    readonly retry: boolean,
    readonly blocked = false,
    readonly consumed = 0
  ) {
    super(blocked ? 'blocked' : retry ? 'unavailable' : 'refused')
  }
}
const refused = () => new Refused(false)
const unavailable = () => new Refused(true)

// A browser's request, as one from no particular browser: no cookies, no referrer, no credentials.
function userAgent() {
  const chrome = (process.versions.chrome ?? '140').split('.')[0]
  const system =
    process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64' : 'Macintosh; Intel Mac OS X 10_15_7'
  return `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome}.0.0.0 Safari/537.36`
}
const ACCEPT = 'image/webp,image/png,image/jpeg,image/gif,image/svg+xml;q=0.9,*/*;q=0.1'

function after<T>(task: Promise<T>, ms: number, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stop: (() => void) | undefined
  return Promise.race([
    task,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(unavailable()), ms)
      stop = () => reject(unavailable())
      signal.addEventListener('abort', stop, { once: true })
    })
  ]).finally(() => {
    clearTimeout(timer)
    if (stop) signal.removeEventListener('abort', stop)
  })
}

export type Resolver = (hostname: string) => Promise<{ address: string; family: number }[]>
const systemResolver: Resolver = (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true })
// How a fetch resolves names and which addresses it may reach; tests give a resolver for their own
// names and allow their local server for exactly those, with shorter waits.
export type FetchOptions = {
  resolve?: Resolver
  allow?: (address: string, host: string) => boolean
  hopTimeout?: number
  imageTimeout?: number
  // The system's proxy rules for a URL (Chromium's format); Electron's own resolution by default.
  proxy?: (url: string) => Promise<string>
  // Certificates trusted beyond the system's, for tests' own servers.
  authorities?: string[]
}
const publicOnly = (address: string) => publicAddress(address)

// Where a URL's host may be reached: every address it resolves to is public (the first is the one
// connected to), or the request is refused. Names only a local network resolves aren't looked up.
export async function vettedAddress(
  url: URL,
  resolve: Resolver,
  signal: AbortSignal,
  allow: (address: string, host: string) => boolean = publicOnly
) {
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (isIP(host)) {
    if (!allow(host, host)) throw refused()
    return { address: host, family: isIP(host) }
  }
  if (!host.includes('.') || /\.(local|localhost|internal|lan|home\.arpa|localdomain)$/.test(host)) throw refused()
  let answers: { address: string; family: number }[]
  try {
    answers = await after(resolve(host), DNS_TIMEOUT, signal)
  } catch {
    throw unavailable()
  }
  if (!answers.length) throw unavailable()
  if (answers.some((answer) => !allow(answer.address, host))) throw refused()
  return answers[0]!
}
// Ports a web image could be served from: the defaults, and none below 1024 besides them.
export function allowedUrl(url: URL) {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
  return port === 80 || port === 443 || (port >= 1024 && port <= 65535)
}

// One answer: its status, where it redirects, its type and body, and the bytes read off the wire.
export type Hop = { status: number; location?: string; type: string; body?: Buffer; read: number }
type Address = { address: string; family: number }
// An HTTP proxy the system names for a URL, or none.
export type Proxy = { host: string; port: number } | null

// The certificates TLS trusts: Node's own roots and the system's (the Keychain on macOS, the
// certificate store on Windows), so a network that inspects TLS with a root the system trusts
// still loads images. Read once, on the first secure request.
let authorities: string[] | null | undefined
function certificateAuthorities() {
  if (authorities !== undefined) return authorities ?? undefined
  try {
    authorities = [...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])]
  } catch {
    authorities = null
  }
  return authorities ?? undefined
}
// The context TLS checks a secure request's certificate in, made once from those certificates: one
// made per request (`ca` on each) holds about a megabyte that is never given back. Only the trust
// list is shared; every request still makes its own connection and session.
let context: tls.SecureContext | null | undefined
function trustedContext() {
  if (context !== undefined) return context ?? undefined
  const ca = certificateAuthorities()
  try {
    context = ca ? tls.createSecureContext({ ca }) : null
  } catch {
    context = null
  }
  return context ?? undefined
}

// The first proxy Chromium's resolution names that this path speaks (an HTTP proxy, "PROXY
// host:port"), DIRECT as none. SOCKS and HTTPS proxies aren't spoken: a request then goes direct.
export function parseProxy(rules: string): Proxy {
  for (const entry of rules.split(';')) {
    const [kind = '', where = ''] = entry.trim().split(/\s+/, 2)
    if (kind.toUpperCase() === 'DIRECT') return null
    if (kind.toUpperCase() !== 'PROXY') continue
    const match = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(where)
    const port = Number(match?.[2])
    if (match && port > 0 && port < 65536) return { host: match[1]!, port }
  }
  return null
}
async function systemProxy(url: string) {
  try {
    const { session } = await import('electron')
    return (await session?.defaultSession?.resolveProxy(url)) ?? 'DIRECT'
  } catch {
    return 'DIRECT'
  }
}

// The vetted address as a URL authority writes it: IPv6 in brackets.
const authority = (address: Address, port: number) =>
  `${address.family === 6 ? `[${address.address}]` : address.address}:${port}`

// A tunnel to the vetted address through an HTTP proxy (CONNECT to the address itself, so the proxy
// resolves nothing the request goes to).
function tunnel(proxy: NonNullable<Proxy>, target: string, signal: AbortSignal, timeout: number) {
  return new Promise<import('node:net').Socket>((resolve, reject) => {
    const connect = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: target,
      agent: false,
      signal,
      timeout,
      headers: { Host: target, 'User-Agent': userAgent() }
    })
    connect.on('connect', (response, socket) => {
      if (response.statusCode === 200) resolve(socket)
      else {
        socket.destroy()
        reject(unavailable())
      }
    })
    connect.on('timeout', () => connect.destroy(unavailable()))
    connect.on('error', () => reject(unavailable()))
    connect.end()
  })
}

// What a request sends besides a GET for an image: its method and form body, what it accepts,
// `discard`, an answer whose body is never read (a successful one included), and `secure`, https on
// every hop: a redirect to plain http fails the request before it is made.
type Send = { method?: 'GET' | 'POST'; body?: Buffer; type?: string; accept?: string; discard?: boolean; secure?: boolean }

// One request to a vetted address, directly or through the system's HTTP proxy (CONNECT for https,
// an absolute URL naming the address for http), read up to `limit` bytes as sent (decompressed
// below).
async function request(
  url: URL,
  address: Address,
  limit: number,
  signal: AbortSignal,
  timeout = HOP_TIMEOUT,
  proxy: Proxy = null,
  extraAuthorities: string[] = [],
  send: Send = {}
) {
  const secure = url.protocol === 'https:'
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const port = Number(url.port) || (secure ? 443 : 80)
  const ca = secure ? certificateAuthorities() : undefined
  const trusted = ca && extraAuthorities.length ? [...ca, ...extraAuthorities] : extraAuthorities.length ? [...tls.rootCertificates, ...extraAuthorities] : ca
  // The shared context when the list is the usual one; a list with more (a check's own authority)
  // is passed whole, as before.
  const shared = secure && ca && !extraAuthorities.length ? trustedContext() : undefined
  const trust = shared ? { secureContext: shared } : trusted ? { ca: trusted } : {}
  const headers: Record<string, string> = {
    'User-Agent': userAgent(),
    Accept: send.accept ?? ACCEPT,
    'Accept-Encoding': 'gzip, deflate, br',
    ...(send.body ? { 'Content-Type': send.type ?? 'application/octet-stream', 'Content-Length': String(send.body.length) } : {})
  }
  const path = `${url.pathname}${url.search}`
  let options: http.RequestOptions | https.RequestOptions
  let client: typeof http | typeof https = secure ? https : http
  if (proxy && secure) {
    const socket = await tunnel(proxy, authority(address, port), signal, timeout)
    client = http
    options = {
      host,
      port,
      path,
      headers: { ...headers, Host: url.host },
      // `host` names the URL's own host for the certificate check: without it an IP literal (no
      // SNI) would be checked against the proxy's name.
      createConnection: () =>
        tls.connect({ socket, host, servername: isIP(host) ? undefined : host, ...trust, ALPNProtocols: ['http/1.1'] })
    }
  } else if (proxy)
    options = {
      host: proxy.host,
      port: proxy.port,
      path: `http://${authority(address, port)}${path}`,
      headers: { ...headers, Host: url.host }
    }
  else
    options = {
      protocol: url.protocol,
      hostname: host,
      port,
      path,
      headers,
      // https.request hands these to tls.connect, which takes `secureContext` (Node's types leave it out).
      ...(secure ? (trust as https.RequestOptions) : {}),
      // The vetted address, whatever the name resolves to now: no second lookup to rebind.
      lookup: ((_name: string, lookup: { all?: boolean }, callback: (...args: unknown[]) => void) => {
        if (lookup?.all) callback(null, [{ address: address.address, family: address.family }])
        else callback(null, address.address, address.family)
      }) as never
    }
  // Bytes of the answer read so far, charged to the message however the request ends.
  let size = 0
  return new Promise<Hop>((resolve, reject) => {
    const outgoing = client.request(
      // A tunnelled request takes its socket from createConnection, which Node uses only without an
      // agent; every other request gets a fresh agent, so no connection is shared.
      { ...options, method: send.method ?? 'GET', ...('createConnection' in options ? {} : { agent: false }), signal, timeout },
      (response) => {
        const status = response.statusCode ?? 0
        const type = String(response.headers['content-type'] ?? '')
        // A body never wanted (a redirect's, an error's) isn't read at all.
        if (status >= 300 && status < 400) {
          response.destroy()
          resolve({ status, type, location: response.headers.location, read: 0 })
          return
        }
        if (send.discard || (status !== 200 && status !== 203)) {
          response.destroy()
          resolve({ status, type, read: 0 })
          return
        }
        const declared = Number(response.headers['content-length'])
        if (Number.isFinite(declared) && declared > limit) {
          response.destroy()
          reject(refused())
          return
        }
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > limit) {
            response.destroy()
            reject(new Refused(false, false, size))
            return
          }
          chunks.push(chunk)
        })
        response.on('end', () => {
          const encoding = String(response.headers['content-encoding'] ?? '').trim().toLowerCase()
          const body = Buffer.concat(chunks)
          type Inflate = (input: Buffer, options: { maxOutputLength: number }, done: (error: Error | null, output: Buffer) => void) => void
          const inflate: Inflate | null =
            encoding === 'gzip' || encoding === 'x-gzip'
              ? zlib.gunzip
              : encoding === 'deflate'
                ? zlib.inflate
                : encoding === 'br'
                  ? zlib.brotliDecompress
                  : null
          if (!inflate || !encoding || encoding === 'identity') {
            resolve({ status, type, body, read: size })
            return
          }
          inflate(body, { maxOutputLength: limit }, (error, output) => {
            if (error) reject(new Refused(false, false, size))
            else resolve({ status, type, body: output, read: size })
          })
        })
        response.on('error', () => reject(new Refused(true, false, size)))
      }
    )
    outgoing.on('timeout', () => outgoing.destroy(new Refused(true, false, size)))
    outgoing.on('error', (error) =>
      reject(error instanceof Refused ? new Refused(error.retry, error.blocked, Math.max(error.consumed, size)) : new Refused(true, false, size))
    )
    outgoing.end(send.body)
  })
}

// A request over the vetted path: each hop's address vetted, at most three redirects (each to
// http(s) and checked again, trackers included), no cookies, referrer or credentials. A POST keeps
// its method and body through 307 and 308 and continues as a GET after 301, 302 and 303, as
// browsers do. Resolves with the final answer: a 2xx (its body unless `discard`), or throws Refused
// (`retry` for what may work later: no answer, 429, a server error).
export async function fetchVetted(
  value: string,
  signal: AbortSignal,
  limit: number,
  options: FetchOptions = {},
  send: Send = {}
): Promise<Hop> {
  const resolve = options.resolve ?? systemResolver
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(options.imageTimeout ?? IMAGE_TIMEOUT)])
  let url = new URL(value),
    method = send
  try {
    for (let hop = 0; hop <= REDIRECTS; hop++) {
      if (!allowedUrl(url) || (send.secure && url.protocol !== 'https:')) throw refused()
      if (hop && trackerUrl(url.href)) throw new Refused(false, true)
      const address = await vettedAddress(url, resolve, deadline, options.allow)
      if (deadline.aborted) throw unavailable()
      let rules: string
      try {
        rules = await after((options.proxy ?? systemProxy)(url.href), DNS_TIMEOUT, deadline)
      } catch {
        throw unavailable()
      }
      const answer = await request(url, address, limit, deadline, options.hopTimeout, parseProxy(rules), options.authorities, method)
      if (answer.status >= 300 && answer.status < 400) {
        if (!answer.location || hop === REDIRECTS || ![301, 302, 303, 307, 308].includes(answer.status)) throw refused()
        try {
          url = new URL(answer.location, url)
        } catch {
          throw refused()
        }
        if (method.method === 'POST' && ![307, 308].includes(answer.status))
          method = { ...method, method: 'GET', body: undefined }
        continue
      }
      if (answer.status === 429 || answer.status >= 500) throw unavailable()
      if (answer.status < 200 || answer.status >= 300) throw refused()
      return answer
    }
    throw refused()
  } catch (error) {
    if (error instanceof Refused) throw error
    throw unavailable()
  }
}

// A fetched image, and the bytes its answers took off the wire (`read`, its allowance's charge).
export type Fetched = { mimeType: NonNullable<ReturnType<typeof imageType>>; bytes: Buffer; width?: number; height?: number; read?: number }
// A remote image: each hop's address vetted, at most three redirects (each to http(s) and checked
// again, trackers included), a 200 whose bytes are an image. One that decodes to at most 2×2 is a
// tracking pixel.
export async function fetchImage(
  value: string,
  signal: AbortSignal,
  limit = IMAGE_BYTES,
  options: FetchOptions = {}
): Promise<Fetched> {
  const resolve = options.resolve ?? systemResolver
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(options.imageTimeout ?? IMAGE_TIMEOUT)])
  // Bytes the image's answer took off the wire: a refusal after reading it still costs them, so the
  // message's allowance pays for refused answers too. (Redirects and errors aren't read.)
  let read = 0
  const fail = (retry: boolean, blocked = false) => new Refused(retry, blocked, read)
  let url = new URL(value)
  try {
    for (let hop = 0; hop <= REDIRECTS; hop++) {
      if (!allowedUrl(url)) throw fail(false)
      if (hop && trackerUrl(url.href)) throw fail(false, true)
      const address = await vettedAddress(url, resolve, deadline, options.allow)
      if (deadline.aborted) throw fail(true)
      // Asked like DNS: within its time and the request's own, or as something to try again later.
      let rules: string
      try {
        rules = await after((options.proxy ?? systemProxy)(url.href), DNS_TIMEOUT, deadline)
      } catch {
        throw fail(true)
      }
      const proxy = parseProxy(rules)
      const answer = await request(url, address, limit, deadline, options.hopTimeout, proxy, options.authorities)
      read = answer.read
      if (answer.status >= 300 && answer.status < 400) {
        if (!answer.location || hop === REDIRECTS || ![301, 302, 303, 307, 308].includes(answer.status)) throw fail(false)
        try {
          url = new URL(answer.location, url)
        } catch {
          throw fail(false)
        }
        continue
      }
      if (answer.status === 429 || answer.status >= 500) throw fail(true)
      if (!answer.body) throw fail(false)
      const type = imageType(answer.body, answer.type.split(';')[0]!.trim())
      if (!type) throw fail(false)
      const size = imageSize(answer.body, type)
      if (size && size.width <= 2 && size.height <= 2) throw fail(false, true)
      if (!withinPixels(size, type, IMAGE_PIXELS)) throw fail(false)
      return { mimeType: type, bytes: answer.body, read, ...(size ?? {}) }
    }
    throw fail(false)
  } catch (error) {
    // A request's own failure carries what it read.
    if (error instanceof Refused) throw error
    throw fail(true)
  }
}

// At most `size` tasks at once, in the order they ask; a finished task hands its place on. A task
// still waiting when its signal aborts leaves the queue and fails as something to try again.
function limiter(size: number) {
  let running = 0
  const waiting: (() => void)[] = []
  return async <T>(task: () => Promise<T>, signal?: AbortSignal) => {
    if (running >= size) {
      if (signal?.aborted) throw unavailable()
      await new Promise<void>((resolve, reject) => {
        const turn = () => {
          signal?.removeEventListener('abort', leave)
          resolve()
        }
        const leave = () => {
          const at = waiting.indexOf(turn)
          if (at >= 0) waiting.splice(at, 1)
          reject(unavailable())
        }
        waiting.push(turn)
        signal?.addEventListener('abort', leave, { once: true })
      })
    } else running++
    try {
      return await task()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else running--
    }
  }
}

// ---- The owner ----

export type ImageCache = {
  remoteImage(accountId: string, url: string): CachedImage | null
  saveRemoteImage(accountId: string, url: string, image: CachedImage): void
  shadeRemoteImage(accountId: string, url: string, darkOnClear: boolean): void
}
type Analyze = (bytes: Buffer, type: Fetched['mimeType']) => Promise<boolean>
// What one message has taken of its allowances across its requests: bytes it has spent for good
// (`spent`) and bytes its fetches under way hold until they end (`reserved`; `settled` is told when
// one does), pixels it may still take, the images it has loaded or begun fetching (`named`, at most
// REMOTE_IMAGE_COUNT), those it has paid for (`paid`), its asks under way by image, and its four
// fetch slots.
type Ledger = {
  spent: number
  reserved: number
  settled: Set<() => void>
  pixels: number
  named: Set<string>
  paid: Set<string>
  running: Map<string, Promise<RemoteImage | undefined>>
  local: ReturnType<typeof limiter>
}

export class RemoteImages {
  private readonly global = limiter(GLOBAL)
  // One fetch per account and URL at a time, shared by whoever asks meanwhile.
  private readonly running = new Map<string, Promise<CachedImage | Refused>>()
  constructor(
    private readonly cache: ImageCache,
    private readonly fetcher: (url: string, signal: AbortSignal, limit: number) => Promise<Fetched> = fetchImage,
    // Whether an image is dark marks on a transparent ground, found once and kept with it.
    private readonly analyze: Analyze = darkOnClear
  ) {}

  // The remote images of a message's bodies that the window shows (`wanted`, as the window names
  // them), by URL, in document order. Only URLs the bodies themselves name are fetched, never one
  // a part of the message carries itself (`owned`: its Content-Location). `message` names the
  // message within its account: its allowances hold across every request for it.
  async images(
    accountId: string,
    htmls: string[],
    wanted: string[],
    signal: AbortSignal,
    owned: ReadonlySet<string> = new Set(),
    // Only what the cache already holds, with no request: an image not cached is left out of the
    // answer (to be asked for once the window finds it drawn).
    cachedOnly = false,
    message = ''
  ): Promise<RemoteImage[]> {
    const { allowed, named } = this.decided(htmls)
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(MESSAGE_TIMEOUT)])
    const requested = [...new Set(wanted)]
    const results = new Map<string, RemoteImage>()
    const queue: string[] = []
    for (const url of requested) {
      if (!named.has(url) || owned.has(url)) results.set(url, { url, status: 'failed', retry: false })
      else if (trackerUrl(url) || !allowed.has(url)) results.set(url, { url, status: 'blocked' })
      else if (queue.length >= REMOTE_IMAGE_COUNT) {
        if (!cachedOnly) results.set(url, { url, status: 'failed', retry: false })
      } else queue.push(url)
    }
    const ledger = this.ledger(accountId, message, htmls)
    const refusal = (url: string): RemoteImage => ({ url, status: 'failed', retry: false })
    // Refused only for now: what this message has under way may leave room once it settles.
    const later = (url: string): RemoteImage => ({ url, status: 'failed', retry: true })
    // Whether `bytes` fit this message's allowance beside what its fetches under way have reserved:
    // `now`, `never` (what it has spent alone leaves no room) or `later` (only reservations stand in
    // the way, and the wait for them to settle ended with the request). Waits while they may.
    const room = async (bytes: number) => {
      for (;;) {
        if (bytes > MESSAGE_BYTES - ledger.spent) return 'never'
        if (bytes <= MESSAGE_BYTES - ledger.spent - ledger.reserved) return 'now'
        if (!ledger.reserved || deadline.aborted) return 'later'
        await new Promise<void>((resolve) => {
          const done = () => {
            ledger.settled.delete(done)
            deadline.removeEventListener('abort', done)
            resolve()
          }
          ledger.settled.add(done)
          deadline.addEventListener('abort', done, { once: true })
        })
      }
    }
    // An image given to the window: paid for once per message, in bytes (`bytes`, those not already
    // charged as read), pixels and its place among the message's images; given again for nothing.
    // Checked and charged at once after any wait, so asks running together never share a remainder.
    const grant = async (url: string, image: Extract<CachedImage, { status: 'loaded' }>, bytes: number): Promise<RemoteImage> => {
      if (!ledger.paid.has(url)) {
        const fits = await room(bytes)
        if (!ledger.paid.has(url)) {
          const area = image.width && image.height ? image.width * image.height : 0
          if (!ledger.named.has(url) && ledger.named.size >= REMOTE_IMAGE_COUNT) return refusal(url)
          if (fits === 'never' || area > ledger.pixels) return refusal(url)
          if (fits === 'later' || bytes > MESSAGE_BYTES - ledger.spent - ledger.reserved) return later(url)
          ledger.named.add(url)
          ledger.spent += bytes
          ledger.pixels -= area
          ledger.paid.add(url)
        }
      }
      return {
        url,
        status: 'loaded',
        mimeType: image.mimeType,
        content: image.bytes.toString('base64'),
        ...(image.width && image.height ? { width: image.width, height: image.height } : {}),
        ...(image.darkOnClear ? { darkOnClear: true as const } : {})
      }
    }
    const settled = (url: string, image: CachedImage | Refused): RemoteImage =>
      image instanceof Refused
        ? image.blocked
          ? { url, status: 'blocked' }
          : { url, status: 'failed', retry: image.retry }
        : image.status === 'blocked'
          ? { url, status: 'blocked' }
          : { url, status: 'failed', retry: false }
    const one = async (url: string): Promise<RemoteImage | undefined> => {
      // Past this message's time, a later look may load it.
      if (deadline.aborted) return later(url)
      const cached = await this.cached(accountId, url)
      if (cached) return cached.status === 'loaded' ? grant(url, cached, cached.bytes.length) : settled(url, cached)
      if (cachedOnly) return undefined
      // Past this message's images or what it has spent nothing more loads; room a fetch under way
      // holds is waited for, so a whole image's allowance is reserved where the message has it.
      if (!ledger.named.has(url) && ledger.named.size >= REMOTE_IMAGE_COUNT) return refusal(url)
      const wanted = Math.min(IMAGE_BYTES, MESSAGE_BYTES - ledger.spent)
      if (wanted <= 0) return refusal(url)
      const fits = await room(wanted)
      if (fits === 'later') return later(url)
      const reserved = Math.min(IMAGE_BYTES, MESSAGE_BYTES - ledger.spent - ledger.reserved)
      if (reserved <= 0) return ledger.reserved ? later(url) : refusal(url)
      ledger.named.add(url)
      ledger.reserved += reserved
      let read = 0
      let answer: Awaited<ReturnType<RemoteImages['fetch']>>
      try {
        answer = await this.fetch(accountId, url, reserved, deadline)
        read = answer.read
      } finally {
        // What this fetch read off the wire is spent, kept or refused; the rest comes back.
        ledger.reserved -= reserved
        ledger.spent += Math.min(read, reserved)
        for (const waiting of [...ledger.settled]) waiting()
      }
      const { outcome, fetched } = answer
      if (outcome instanceof Refused || outcome.status !== 'loaded') return settled(url, outcome)
      // Another message's fetch of the same image: charged here only as returned.
      return grant(url, outcome, fetched ? 0 : outcome.bytes.length)
    }
    await Promise.all(
      queue.map(async (url) => {
        // The same image already being asked for this message (another request of its): that answer.
        const key = `${cachedOnly ? 'cached' : 'fetch'}\u0000${url}`
        let task = ledger.running.get(key)
        if (!task) {
          task = ledger.local(() => one(url), deadline).catch((): RemoteImage => ({ url, status: 'failed', retry: true }))
          ledger.running.set(key, task)
          void task.finally(() => ledger.running.delete(key))
        }
        const result = await task
        if (result) results.set(url, result)
      })
    )
    return requested.flatMap((url) => {
      const result = results.get(url)
      return result ? [result] : cachedOnly ? [] : [{ url, status: 'failed' as const, retry: true }]
    })
  }

  // What each message has taken of its allowances, by account, message and the bodies it has
  // (another version of it starts again), for the messages asked about lately.
  private readonly ledgers = new Map<string, Ledger>()
  private ledger(accountId: string, message: string, htmls: string[]) {
    const version = createHash('sha256').update(htmls.join('\u0000')).digest('hex')
    const key = `${accountId}\u0000${message}\u0000${version}`
    const found = this.ledgers.get(key)
    if (found) {
      this.ledgers.delete(key)
      this.ledgers.set(key, found)
      return found
    }
    const ledger: Ledger = {
      spent: 0,
      reserved: 0,
      settled: new Set(),
      pixels: MESSAGE_PIXELS,
      named: new Set(),
      paid: new Set(),
      running: new Map(),
      local: limiter(PER_MESSAGE)
    }
    this.ledgers.set(key, ledger)
    // The least recently asked message with nothing under way goes.
    if (this.ledgers.size > LEDGERS)
      for (const [old, kept] of this.ledgers)
        if (!kept.running.size) {
          this.ledgers.delete(old)
          break
        }
    return ledger
  }

  // What a message's bodies allow, kept for the messages asked about lately: a reader asks again as
  // images arrive, a quote opens or the computer comes back online.
  private readonly decisions = new Map<string, ReturnType<typeof messageImages>>()
  private decided(htmls: string[]) {
    const key = htmls.join('\u0000')
    const known = this.decisions.get(key)
    if (known) return known
    const decision = messageImages(htmls)
    this.decisions.set(key, decision)
    if (this.decisions.size > 16) this.decisions.delete(this.decisions.keys().next().value!)
    return decision
  }

  // The image as the cache holds it, its shade found once if it predates that.
  private async cached(accountId: string, url: string) {
    const cached = this.cache.remoteImage(accountId, url)
    // An SVG cached before SVGs were bounded is held to the same bound.
    if (cached?.status === 'loaded' && cached.mimeType === 'image/svg+xml' && !svgWithinBudget(cached.bytes)) return undefined
    if (cached?.status === 'loaded' && cached.darkOnClear === undefined) {
      const darkOnClear = await this.analyze(cached.bytes, cached.mimeType)
      this.cache.shadeRemoteImage(accountId, url, darkOnClear)
      return { ...cached, darkOnClear }
    }
    return cached
  }

  // A fetch of the image within `limit` bytes, or the one already running for it (`fetched`
  // false: its bytes aren't this caller's).
  private async fetch(accountId: string, url: string, limit: number, signal: AbortSignal) {
    const key = `${accountId}\n${url}`
    const running = this.running.get(key)
    if (running) return { outcome: await running, fetched: false, read: 0 }
    // Bytes read off the wire, however the fetch ends (a refused answer read whole counts too).
    let read = 0
    const task = this.global(async (): Promise<CachedImage | Refused> => {
      if (signal.aborted) return unavailable()
      try {
        const { read: wire, ...fetched } = await this.fetcher(url, signal, limit)
        read = Math.max(wire ?? 0, fetched.bytes.length)
        const image: CachedImage = { status: 'loaded', ...fetched, darkOnClear: await this.analyze(fetched.bytes, fetched.mimeType) }
        this.cache.saveRemoteImage(accountId, url, image)
        return image
      } catch (error) {
        const outcome = error instanceof Refused ? error : unavailable()
        read = outcome.consumed
        // A tracking pixel or an answer that is no image is never asked again; one that may
        // load later (offline, a timeout, a server error) is, and one larger than this message's
        // remaining allowance may fit another time.
        if (!outcome.retry && !signal.aborted && (outcome.blocked || limit >= IMAGE_BYTES))
          this.cache.saveRemoteImage(accountId, url, outcome.blocked ? { status: 'blocked' } : { status: 'failed' })
        return outcome
      }
    }, signal)
      .catch((error: unknown) => (error instanceof Refused ? error : unavailable()))
      .finally(() => this.running.delete(key))
    this.running.set(key, task)
    return { outcome: await task, fetched: true, read }
  }
}

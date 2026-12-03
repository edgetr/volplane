// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createSecureServer } from 'node:https'
import { connect as netConnect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { CachedLogo } from '../src/data/repository'
import { bulkMail, decodeMetadataThread, dmarc } from '../src/main/mail/gmail'
import { automatedSender } from '../src/data/repository'
import {
  bimiLocation,
  freemail,
  iconImage,
  iconPicture,
  registrable,
  senderDomain,
  SenderLogos,
  wantedLogo,
  LOGO_DAYS
} from '../src/main/mail/logos'
import { publicAddress, type FetchOptions } from '../src/main/mail/remote-images'

// A PNG of the given size (one grey row repeated), and an icon file carrying it.
function png(width: number, height: number) {
  const crc = (bytes: Buffer) => {
    let value = ~0
    for (const byte of bytes) {
      value ^= byte
      for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (0xedb88320 & -(value & 1))
    }
    return ~value >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const sum = Buffer.alloc(4)
    sum.writeUInt32BE(crc(body))
    return Buffer.concat([length, body, sum])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 0
  const rows = Buffer.concat(Array.from({ length: height }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(width, 128)])))
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0))
  ])
}
function ico(...pictures: { size: number; data: Buffer }[]) {
  const head = Buffer.alloc(6)
  head.writeUInt16LE(0, 0)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(pictures.length, 4)
  let offset = 6 + pictures.length * 16
  const entries = pictures.map(({ size, data }) => {
    const entry = Buffer.alloc(16)
    entry[0] = size >= 256 ? 0 : size
    entry[1] = size >= 256 ? 0 : size
    entry.writeUInt16LE(1, 4)
    entry.writeUInt16LE(32, 6)
    entry.writeUInt32LE(data.length, 8)
    entry.writeUInt32LE(offset, 12)
    offset += data.length
    return entry
  })
  return Buffer.concat([head, ...entries, ...pictures.map((picture) => picture.data)])
}
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>Brand</title><rect width="10" height="10" fill="#5a4bd6"/></svg>'

describe('what a logo is looked up for', () => {
  it('reads a BIMI record', () => {
    expect(bimiLocation([['v=BIMI1; l=https://brand.example/logo.svg; a=']])).toBe('https://brand.example/logo.svg')
    // A record split into strings is one record.
    expect(bimiLocation([['v=BIMI1; l=https://brand.ex', 'ample/logo.svg']])).toBe('https://brand.example/logo.svg')
    // An empty l= declines a logo; a missing one, http, two records or none at all is no record.
    expect(bimiLocation([['v=BIMI1; l=;']])).toBeNull()
    expect(bimiLocation([['v=BIMI1; a=https://brand.example/vmc.pem']])).toBeUndefined()
    expect(bimiLocation([['v=BIMI1; l=http://brand.example/logo.svg']])).toBeUndefined()
    expect(bimiLocation([['v=BIMI1; l=https://a.example/a.svg'], ['v=BIMI1; l=https://b.example/b.svg']])).toBeUndefined()
    expect(bimiLocation([['v=spf1 -all']])).toBeUndefined()
    expect(bimiLocation([])).toBeUndefined()
  })
  it('names sender domains as DNS writes them', () => {
    expect(senderDomain('News <news@Mail.Brand.Example.>')).toBeNull()
    expect(senderDomain('news@Mail.Brand.Example.')).toBe('mail.brand.example')
    expect(senderDomain('a@bücher.example')).toBe('xn--bcher-kva.example')
    expect(senderDomain('nobody')).toBeNull()
    expect(registrable('mail.brand.example')).toBe('brand.example')
    expect(registrable('news.brand.co.uk')).toBe('brand.co.uk')
    expect(registrable('shop.example.com.tr')).toBe('example.com.tr')
    for (const domain of ['gmail.com', 'outlook.com', 'yahoo.co.uk', 'hotmail.de', 'icloud.com', 'proton.me']) expect(freemail(domain)).toBe(true)
    expect(freemail('brand.example')).toBe(false)
  })
  it('gives a logo only to a brand’s own mail', () => {
    const own = new Set(['owner@work.example', 'owner@gmail.com'])
    const facts = (sender: string, extra: Partial<{ bulk: boolean; dmarc: 'pass' | 'fail'; junk: boolean }> = {}) => ({
      sender,
      bulk: false,
      junk: false,
      ...extra
    })
    expect(wantedLogo(facts('ceo@brand.example'), own)).toEqual({ domain: 'brand.example', bulk: false })
    expect(wantedLogo(facts('news@brand.example', { bulk: true }), own)).toEqual({ domain: 'brand.example', bulk: true })
    // A no-reply or notifications address counts as a machine's mail.
    expect(wantedLogo(facts('no-reply@brand.example'), own)).toEqual({ domain: 'brand.example', bulk: true })
    expect(wantedLogo(facts('notifications@brand.example'), own)!.bulk).toBe(true)
    // Business words alone are no evidence of a machine: people write from hello@, team@, info@.
    for (const person of ['hello@studio.example', 'team@studio.example', 'info@studio.example', 'support@studio.example', 'news@studio.example'])
      expect(wantedLogo(facts(person), own)).toEqual({ domain: 'studio.example', bulk: false })
    // Never freemail, the account's own domains, Trash or Spam, or mail that failed DMARC at Gmail.
    expect(wantedLogo(facts('friend@gmail.com', { bulk: true }), own)).toBeNull()
    expect(wantedLogo(facts('colleague@mail.work.example', { bulk: true }), own)).toBeNull()
    expect(wantedLogo(facts('news@brand.example', { bulk: true, junk: true }), own)).toBeNull()
    expect(wantedLogo(facts('news@brand.example', { bulk: true, dmarc: 'fail' }), own)).toBeNull()
    expect(wantedLogo(facts('news@brand.example', { bulk: true, dmarc: 'pass' }), own)).not.toBeNull()
    expect(wantedLogo(null, own)).toBeNull()
  })
  it('calls only unambiguous addresses automated', () => {
    for (const address of ['no-reply@a.example', 'noreply@a.example', 'jobalerts-noreply@a.example', 'do_not_reply@a.example', 'donotreply@a.example', 'notifications@a.example', 'notification+x@a.example', 'notify@updates.a.example', 'mailer-daemon@a.example', 'bounces+1234@a.example', 'bounce@a.example', 'postmaster@a.example'])
      expect([address, automatedSender(address)]).toEqual([address, true])
    for (const address of ['hello@a.example', 'team@a.example', 'info@a.example', 'support@a.example', 'news@a.example', 'billing@a.example', 'ada@a.example', 'noreplyhelp.ada@a.example'])
      expect([address, automatedSender(address)]).toEqual([address, false])
  })
  it('reads list, machine and DMARC headers from Gmail', () => {
    const header = (values: Record<string, string>) => (name: string) => values[name] ?? ''
    expect(bulkMail(header({ 'list-id': '<news.brand.example>' }))).toBe(true)
    expect(bulkMail(header({ precedence: 'Bulk' }))).toBe(true)
    expect(bulkMail(header({ 'auto-submitted': 'auto-generated' }))).toBe(true)
    expect(bulkMail(header({ 'auto-submitted': 'no' }))).toBe(false)
    expect(bulkMail(header({}))).toBe(false)
    // A bulk sender's own headers: Gmail's feedback loop ID, Exchange's auto-response suppression,
    // and the sending services' own.
    expect(bulkMail(header({ 'feedback-id': '1:campaign:brand:esp' }))).toBe(true)
    expect(bulkMail(header({ 'x-auto-response-suppress': 'OOF, AutoReply' }))).toBe(true)
    for (const name of ['x-ses-outgoing', 'x-sg-eid', 'x-mailgun-sid', 'x-mc-user', 'x-mandrill-user', 'x-csa-complaints'])
      expect([name, bulkMail(header({ [name]: 'value' }))]).toEqual([name, true])
    expect(dmarc(header({ 'authentication-results': 'mx.google.com; dkim=pass; spf=pass; dmarc=pass (p=REJECT) header.from=brand.example' }))).toEqual({ dmarc: 'pass' })
    expect(dmarc(header({ 'authentication-results': 'mx.google.com; dmarc=fail (p=NONE) header.from=bank.example' }))).toEqual({ dmarc: 'fail' })
    // Only Gmail's own result counts, never one the sender wrote.
    expect(dmarc(header({ 'authentication-results': 'evil.example; dmarc=pass header.from=bank.example' }))).toEqual({})
    const thread = decodeMetadataThread({
      id: 't1',
      messages: [
        {
          id: 'm1',
          threadId: 't1',
          labelIds: ['INBOX'],
          internalDate: '1',
          payload: {
            headers: [
              { name: 'From', value: 'News <news@brand.example>' },
              { name: 'List-Id', value: '<news.brand.example>' },
              { name: 'Authentication-Results', value: 'mx.google.com; dmarc=pass header.from=brand.example' },
              { name: 'Authentication-Results', value: 'mx.google.com; dmarc=fail' }
            ]
          }
        }
      ]
    })
    expect(thread.messages[0]).toMatchObject({ bulk: true, dmarc: 'pass' })
  })
  it('reads icons larger than 16px', () => {
    const big = iconPicture(ico({ size: 16, data: png(16, 16) }, { size: 32, data: png(32, 32) }))
    expect(big).toMatchObject({ mimeType: 'image/png', width: 32, height: 32 })
    expect(iconImage(ico({ size: 16, data: png(16, 16) }), 'image/x-icon')).toBeNull()
    // An icon drawn from bitmaps stays an icon file.
    expect(iconImage(ico({ size: 48, data: Buffer.alloc(200, 1) }), 'image/x-icon')).toMatchObject({ mimeType: 'image/x-icon', width: 48 })
    expect(iconImage(png(16, 16), 'image/png')).toBeNull()
    expect(iconImage(png(180, 180), 'image/png')).toMatchObject({ mimeType: 'image/png', width: 180 })
    expect(iconImage(Buffer.from('<html>not found</html>'), 'text/html')).toBeNull()
    // A broken directory is no icon.
    expect(iconPicture(Buffer.concat([ico({ size: 32, data: png(32, 32) }).subarray(0, 30)]))).toBeNull()
  })
})

// The lookups, against local servers only: every name resolves to this computer through a local
// HTTP proxy, which tunnels each https request (whatever port it names) to one local https server
// whose certificate is made here with openssl (which the Windows test machine may lack).
const openssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore', windowsHide: true })
    return true
  } catch {
    return false
  }
})()
describe.runIf(openssl)('looking logos up', () => {
  let secure: Server, proxy: Server
  let securePort = 0,
    proxyPort = 0,
    certificate = ''
  const seen: string[] = []
  const routes = new Map<string, (request: IncomingMessage, response: ServerResponse) => void>()
  const tunnels: import('node:stream').Duplex[] = []
  // Requests the proxy was asked to send in plain http (it answers them with an SVG).
  const plain: string[] = []
  const NAMES = ['brand.test', 'mail.brand.test', 'shop.test', 'tiny.test', 'quiet.test', 'private.test', 'slow.test', 'plain.test']
  beforeAll(async () => {
    const directory = mkdtempSync(join(tmpdir(), 'volplane-logo-test-'))
    try {
      execFileSync(
        'openssl',
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem'), '-days', '1', '-subj', '/CN=brand.test', '-addext', `subjectAltName=${NAMES.map((name) => `DNS:${name}`).join(',')}`],
        { stdio: 'ignore', windowsHide: true }
      )
      certificate = readFileSync(join(directory, 'cert.pem'), 'utf8')
      secure = createSecureServer({ key: readFileSync(join(directory, 'key.pem')), cert: certificate }, (request, response) => {
        const key = `${request.headers.host}${request.url}`
        seen.push(key)
        const route = routes.get(key)
        if (route) route(request, response)
        else response.writeHead(404).end()
      })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
    proxy = createServer((request, response) => {
      plain.push(`${request.method} ${request.url}`)
      response.writeHead(200, { 'content-type': 'image/svg+xml' }).end(SVG)
    })
    proxy.on('connect', (_request, client, head) => {
      tunnels.push(client)
      const upstream = netConnect(securePort, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        upstream.write(head)
        upstream.pipe(client)
        client.pipe(upstream)
      })
      upstream.on('error', () => client.destroy())
      client.on('error', () => upstream.destroy())
    })
    const listen = (server: Server) =>
      new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)))
    securePort = await listen(secure)
    proxyPort = await listen(proxy)
  })
  afterAll(() => {
    for (const socket of tunnels) socket.destroy()
    for (const server of [secure, proxy]) {
      server?.close()
      server?.closeAllConnections()
    }
  })
  const fetch: () => FetchOptions = () => ({
    resolve: async (host) => (host === 'private.test' ? [{ address: '10.0.0.5', family: 4 }] : NAMES.includes(host) ? [{ address: '127.0.0.1', family: 4 }] : []),
    allow: (address, host) => (NAMES.includes(host) && host !== 'private.test' && address === '127.0.0.1') || publicAddress(address),
    proxy: async () => `PROXY 127.0.0.1:${proxyPort}`,
    authorities: [certificate],
    hopTimeout: 2000,
    imageTimeout: 4000
  })
  const send =
    (status: number, body: Buffer | string, headers: Record<string, string> = {}) =>
    (_: IncomingMessage, response: ServerResponse) =>
      response.writeHead(status, headers).end(body)
  // The cache: a map by domain, as the repository keeps it.
  function owner(options: { txt?: Record<string, string[][] | Error>; online?: boolean; now?: () => number } = {}) {
    const cache = new Map<string, CachedLogo>()
    const asked: string[] = []
    const logos = new SenderLogos(
      { senderLogo: (domain) => cache.get(domain) ?? null, saveSenderLogo: (domain, logo) => void cache.set(domain, logo) },
      {
        fetch: fetch(),
        txt: async (name) => {
          asked.push(name)
          const answer = options.txt?.[name]
          if (answer instanceof Error) throw answer
          if (!answer) throw Object.assign(new Error('none'), { code: 'ENOTFOUND' })
          return answer
        },
        online: () => options.online ?? true,
        now: options.now,
        answerWait: 8000
      }
    )
    return { logos, cache, asked }
  }

  it('shows a BIMI logo, looked up once per domain', async () => {
    routes.set('brand.test/logo.svg', send(200, SVG, { 'content-type': 'image/svg+xml', 'set-cookie': 'id=1' }))
    const { logos, cache, asked } = owner({ txt: { 'default._bimi.brand.test': [['v=BIMI1; l=https://brand.test/logo.svg']] } })
    seen.length = 0
    const first = await logos.logos([{ domain: 'brand.test', bulk: false }, null, { domain: 'brand.test', bulk: true }])
    expect(first.items).toEqual([{ domain: 'brand.test' }, { domain: null }, { domain: 'brand.test' }])
    expect(first.logos).toEqual([{ domain: 'brand.test', mimeType: 'image/svg+xml', content: Buffer.from(SVG).toString('base64') }])
    expect(cache.get('brand.test')).toMatchObject({ status: 'bimi', mimeType: 'image/svg+xml' })
    expect(seen).toEqual(['brand.test/logo.svg'])
    // From the cache from then on: no DNS, no request.
    await logos.logos([{ domain: 'brand.test', bulk: true }])
    expect(asked).toEqual(['default._bimi.brand.test'])
    expect(seen).toEqual(['brand.test/logo.svg'])
  })

  it('looks for a subdomain’s logo at its registrable domain', async () => {
    const { logos, asked } = owner({ txt: { 'default._bimi.brand.test': [['v=BIMI1; l=https://brand.test/logo.svg']] } })
    const answer = await logos.logos([{ domain: 'mail.brand.test', bulk: false }])
    expect(answer.items).toEqual([{ domain: 'mail.brand.test' }])
    expect(asked).toEqual(['default._bimi.mail.brand.test', 'default._bimi.brand.test'])
  })

  it('takes a domain’s own icon for list and machine mail only', async () => {
    routes.set('shop.test/favicon.ico', send(200, ico({ size: 16, data: png(16, 16) }, { size: 48, data: png(48, 48) }), { 'content-type': 'image/x-icon' }))
    const { logos, cache } = owner()
    seen.length = 0
    // A person's mail: no BIMI logo, and the icon isn't looked for.
    const person = await logos.logos([{ domain: 'shop.test', bulk: false }])
    expect(person.items).toEqual([{ domain: null }])
    expect(seen).toEqual([])
    expect(cache.get('shop.test')).toMatchObject({ status: 'nobimi' })
    // Its newsletter gets the icon (its largest picture, a PNG); the person still gets none.
    const newsletter = await logos.logos([{ domain: 'shop.test', bulk: true }, { domain: 'shop.test', bulk: false }])
    expect(newsletter.items).toEqual([{ domain: 'shop.test' }, { domain: null }])
    expect(newsletter.logos[0]).toMatchObject({ domain: 'shop.test', mimeType: 'image/png' })
    expect(seen).toEqual(['shop.test/favicon.ico'])
    expect(cache.get('shop.test')).toMatchObject({ status: 'icon' })
  })

  it('refuses icons of 16px and less, and remembers that a domain has none for a week', async () => {
    routes.set('tiny.test/favicon.ico', send(200, ico({ size: 16, data: png(16, 16) }), { 'content-type': 'image/x-icon' }))
    routes.set('tiny.test/apple-touch-icon.png', send(200, png(16, 16), { 'content-type': 'image/png' }))
    let now = 1_000_000
    const { logos, cache, asked } = owner({ now: () => now })
    seen.length = 0
    expect((await logos.logos([{ domain: 'tiny.test', bulk: true }])).items).toEqual([{ domain: null }])
    expect(seen).toEqual(['tiny.test/favicon.ico', 'tiny.test/apple-touch-icon.png'])
    expect(cache.get('tiny.test')).toMatchObject({ status: 'none' })
    await logos.logos([{ domain: 'tiny.test', bulk: true }])
    expect(seen).toHaveLength(2)
    expect(asked).toHaveLength(1)
    // A week later it is looked up again.
    now += LOGO_DAYS * 86400000 + 1
    await logos.logos([{ domain: 'tiny.test', bulk: true }])
    expect(asked).toHaveLength(2)
    expect(seen).toHaveLength(4)
  })

  it('takes nothing from a private address, and keeps a declined BIMI from becoming an icon', async () => {
    routes.set('quiet.test/favicon.ico', send(200, png(64, 64), { 'content-type': 'image/png' }))
    const { logos, cache } = owner({
      txt: {
        'default._bimi.private.test': [['v=BIMI1; l=https://private.test/logo.svg']],
        'default._bimi.quiet.test': [['v=BIMI1; l=']]
      }
    })
    seen.length = 0
    const answer = await logos.logos([{ domain: 'private.test', bulk: false }, { domain: 'quiet.test', bulk: true }])
    expect(answer.items).toEqual([{ domain: null }, { domain: null }])
    // The private address is refused before any request; the declined domain is never asked for its icon.
    expect(seen).toEqual([])
    expect(cache.get('quiet.test')).toMatchObject({ status: 'none' })
  })

  it('answers the logos it has at once while lookups run on', async () => {
    let now = 1_000_000
    const cache = new Map<string, CachedLogo>()
    let looked = 0
    const logos = new SenderLogos(
      { senderLogo: (domain) => cache.get(domain) ?? null, saveSenderLogo: (domain, logo) => void cache.set(domain, logo) },
      // A lookup that doesn't come back while the request is answered.
      { fetch: fetch(), txt: () => (looked++, new Promise(() => {})), online: () => true, now: () => now, answerWait: 8000 }
    )
    cache.set('brand.test', { status: 'bimi', mimeType: 'image/svg+xml', bytes: Buffer.from(SVG), checkedAt: now })
    now += LOGO_DAYS * 86400000 + 1
    const answer = await Promise.race([
      logos.logos([{ domain: 'brand.test', bulk: false }]),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000))
    ])
    expect(answer?.items).toEqual([{ domain: 'brand.test', pending: true }])
    expect(answer?.logos).toEqual([{ domain: 'brand.test', mimeType: 'image/svg+xml', content: Buffer.from(SVG).toString('base64') }])
    expect(looked).toBe(1)
    // A sender never seen beside it doesn't hold the known logo back either.
    const mixed = await Promise.race([
      logos.logos([{ domain: 'brand.test', bulk: false }, { domain: 'shop.test', bulk: false }]),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000))
    ])
    expect(mixed?.items).toEqual([{ domain: 'brand.test', pending: true }, { domain: null, pending: true }])
  })

  it('looks nothing up offline, and asks again for what may answer later', async () => {
    const offline = owner({ online: false, txt: { 'default._bimi.brand.test': [['v=BIMI1; l=https://brand.test/logo.svg']] } })
    const answer = await offline.logos.logos([{ domain: 'brand.test', bulk: true }])
    expect(answer.items).toEqual([{ domain: null, pending: true }])
    expect(offline.asked).toEqual([])
    expect(offline.cache.size).toBe(0)
    // A DNS failure that may pass (a timeout) is not remembered either.
    const failing = owner({ txt: { 'default._bimi.slow.test': Object.assign(new Error('timeout'), { code: 'ETIMEOUT' }) } })
    const failed = await failing.logos.logos([{ domain: 'slow.test', bulk: true }])
    expect(failed.items).toEqual([{ domain: null, pending: true }])
    expect(failing.cache.size).toBe(0)
  })

  it('never takes a logo or icon from plain http, redirected or not', async () => {
    routes.set('brand.test/down.svg', send(302, '', { location: 'http://brand.test/logo.svg' }))
    routes.set('shop.test/favicon.ico', send(301, '', { location: 'http://shop.test/favicon.ico' }))
    routes.set('shop.test/apple-touch-icon.png', send(404, ''))
    const { logos, cache } = owner({ txt: { 'default._bimi.brand.test': [['v=BIMI1; l=https://brand.test/down.svg']] } })
    plain.length = 0
    const answer = await logos.logos([{ domain: 'brand.test', bulk: false }, { domain: 'shop.test', bulk: true }])
    expect(answer.items).toEqual([{ domain: null }, { domain: null }])
    expect(plain).toEqual([])
    expect(cache.get('brand.test')).toMatchObject({ status: 'nobimi' })
  })

  it('refuses an answer that is no SVG for a BIMI logo', async () => {
    routes.set('plain.test/logo.svg', send(200, '<html><script>alert(1)</script></html>', { 'content-type': 'image/svg+xml' }))
    const { logos, cache } = owner({ txt: { 'default._bimi.plain.test': [['v=BIMI1; l=https://plain.test/logo.svg']] } })
    expect((await logos.logos([{ domain: 'plain.test', bulk: false }])).items).toEqual([{ domain: null }])
    expect(cache.get('plain.test')).toMatchObject({ status: 'nobimi' })
  })
})

// @vitest-environment node
// Supplemental: synthetic message bodies, addresses and a local HTTP server stand in for remote
// images; the live check fetches real newsletters' images in the app. No real mail.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createSecureServer } from 'node:https'
import tls from 'node:tls'
import { connect as netConnect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
vi.mock('electron', () => ({}))
import {
  Refused,
  RemoteImages,
  allowedUrl,
  fetchImage,
  messageImages,
  parseProxy,
  publicAddress,
  trackerUrl,
  vettedAddress,
  type Fetched,
  type FetchOptions
} from '../src/main/mail/remote-images'
import type { CachedImage } from '../src/data/repository'
import { requests, results, type RemoteImage } from '../src/shared/contracts'

// A 3×2 PNG and a 1×1 GIF, as their headers read.
const png = (width = 3, height = 2) => {
  const bytes = Buffer.alloc(33)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}
const pixel = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')

describe('trackers', () => {
  it('knows email open-tracking endpoints', () => {
    for (const url of [
      'https://us12.list-manage.com/track/open.php?u=1&id=2&e=3',
      'https://u123.ct.sendgrid.net/wf/open?upn=abc',
      'https://links.example.com/wf/open?upn=abc',
      'https://email.mg.substack.com/o/eJxNkMtuwzAMBL8mPhqS9fRBhxza3yhoibKFypIhyXH79',
      'https://a1b2.r.us-east-1.awstrack.me/I0/0100018f/abc',
      'https://t.hubspotemail.net/e2t/to/abc',
      'https://track.hubspot.com/__ptq.gif?a=1',
      'https://click.e.example.com/open.aspx?ffcb10-abc',
      'https://r20.rs6.net/on.jsp?a=1',
      'https://mailtrack.io/trace/mail/abc.png',
      'https://t.yesware.com/t/abc/def.png',
      'https://mailfoogae.appspot.com/t?sender=abc',
      'https://r.superhuman.com/abc.gif',
      'https://email.mixmax.com/api/track/v2/abc',
      'https://www.linkedin.com/emimp/ip_abc.gif',
      'https://www.facebook.com/email_open_log_pic.php?mid=1',
      'https://www.quora.com/qemail/mark_read?ct=1',
      'https://example.com/track/open?id=1',
      'https://news.example.com/pixel.gif?u=1',
      'https://pixel.example.com/a.gif'
    ])
      expect(trackerUrl(url), url).toBe(true)
    for (const url of [
      'https://cdn.example.com/hero.jpg',
      'https://mcusercontent.com/abc/images/logo.png',
      'https://gallery.mailchimp.com/abc/images/banner.png',
      'https://www.linkedin.com/media/abc.png',
      'https://ci3.googleusercontent.com/proxy/abc',
      'https://substackcdn.com/image/fetch/abc.png',
      'https://email.example.com/images/logo.png'
    ])
      expect(trackerUrl(url), url).toBe(false)
  })
})

describe('addresses', () => {
  it('refuses private, local and reserved IPv4 addresses', () => {
    for (const address of [
      '0.0.0.0',
      '10.1.2.3',
      '100.64.0.1',
      '100.127.255.255',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.8',
      '192.0.2.1',
      '192.88.99.1',
      '192.168.1.1',
      '198.18.0.1',
      '198.19.255.255',
      '198.51.100.1',
      '203.0.113.9',
      '224.0.0.1',
      '239.255.255.250',
      '240.0.0.1',
      '255.255.255.255'
    ])
      expect(publicAddress(address), address).toBe(false)
    for (const address of [
      '8.8.8.8',
      '1.1.1.1',
      '100.63.255.255',
      '100.128.0.0',
      '172.15.255.255',
      '172.32.0.0',
      '192.169.0.1',
      '198.20.0.1',
      '223.255.255.255'
    ])
      expect(publicAddress(address), address).toBe(true)
  })

  it('refuses private IPv6 and IPv4 hidden inside IPv6', () => {
    for (const address of [
      '::',
      '::1',
      'fe80::1',
      'fc00::1',
      'fd12:3456::1',
      'fec0::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:10.0.0.1',
      '::ffff:169.254.169.254',
      '::127.0.0.1',
      '64:ff9b::10.0.0.1',
      '64:ff9b:1::1',
      '2002:7f00:1::1',
      '2002:c0a8:101::1',
      '2001::1',
      '2001:0:4136:e378::1',
      '2001:db8::1',
      '2001:10::1',
      '100::1',
      '3fff::1',
      '5f00::1',
      'fe80::1%en0'
    ])
      expect(publicAddress(address), address).toBe(false)
    for (const address of [
      '2606:4700:4700::1111',
      '2001:4860:4860::8888',
      '::ffff:8.8.8.8',
      '64:ff9b::8.8.8.8',
      '2002:808:808::1'
    ])
      expect(publicAddress(address), address).toBe(true)
    expect(publicAddress('not an address')).toBe(false)
  })

  it('resolves names itself and connects only where every answer is public', async () => {
    const signal = new AbortController().signal
    const resolver = (answers: Record<string, string[]>) => async (host: string) =>
      (answers[host] ?? []).map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
    const resolve = resolver({
      'ok.test': ['93.184.216.34'],
      'mixed.test': ['93.184.216.34', '10.0.0.1'],
      'rebind.test': ['127.0.0.1'],
      'v6.test': ['::ffff:192.168.0.1']
    })
    expect(await vettedAddress(new URL('https://ok.test/a'), resolve, signal)).toEqual({
      address: '93.184.216.34',
      family: 4
    })
    for (const url of [
      'https://mixed.test/a',
      'https://rebind.test/a',
      'https://v6.test/a',
      'http://127.0.0.1/a',
      'http://[::1]/a',
      'http://0x7f.1/a',
      'http://localhost/a',
      'http://intranet/a',
      'http://printer.local/a',
      'http://169.254.169.254/latest/meta-data'
    ])
      await expect(vettedAddress(new URL(url), resolve, signal), url).rejects.toMatchObject({
        retry: false
      })
    // No answer is a lookup that may work later, not a refusal.
    await expect(
      vettedAddress(new URL('https://missing.test/a'), resolve, signal)
    ).rejects.toMatchObject({ retry: true })
    expect(allowedUrl(new URL('https://a.test:8443/x'))).toBe(true)
    expect(allowedUrl(new URL('http://a.test:22/x'))).toBe(false)
    expect(allowedUrl(new URL('http://a.test:25/x'))).toBe(false)
  })
})

describe('fetching', () => {
  let server: Server
  let port = 0
  const seen: IncomingMessage[] = []
  const routes = new Map<string, (request: IncomingMessage, response: ServerResponse) => void>()
  beforeAll(async () => {
    server = createServer((request, response) => {
      seen.push(request)
      const route = routes.get(request.url ?? '')
      if (route) route(request, response)
      else response.writeHead(404).end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))
  // img.test reaches the local server; every other name, and the address itself, is checked as
  // in the app.
  const options: FetchOptions = {
    resolve: async (host) =>
      host === 'img.test'
        ? [{ address: '127.0.0.1', family: 4 }]
        : host === 'private.test'
          ? [{ address: '10.0.0.5', family: 4 }]
          : [],
    allow: (address, host) =>
      (host === 'img.test' && address === '127.0.0.1') || publicAddress(address),
    hopTimeout: 400,
    imageTimeout: 1500
  }
  const get = (path: string, limit?: number) =>
    fetchImage(`http://img.test:${port}${path}`, new AbortController().signal, limit, options)
  const send =
    (status: number, body: Buffer | string, headers: Record<string, string> = {}) =>
    (_: IncomingMessage, response: ServerResponse) =>
      response.writeHead(status, headers).end(body)

  it('fetches an image without cookies, referrer or a telling user agent', async () => {
    routes.set('/a.png', send(200, png(), { 'content-type': 'image/png', 'set-cookie': 'id=1' }))
    const image = await get('/a.png')
    expect(image).toMatchObject({ mimeType: 'image/png', width: 3, height: 2 })
    const request = seen.at(-1)!
    expect(request.headers.cookie).toBeUndefined()
    expect(request.headers.referer).toBeUndefined()
    expect(request.headers.authorization).toBeUndefined()
    expect(request.headers['user-agent']).toMatch(
      /^Mozilla\/5\.0 .* Chrome\/\d+\.0\.0\.0 Safari\/537\.36$/
    )
    expect(request.headers['user-agent']).not.toMatch(/volplane|electron/i)
    // A second fetch sends no cookie back either.
    await get('/a.png')
    expect(seen.at(-1)!.headers.cookie).toBeUndefined()
  })

  it('checks what came back: an image, within the limit, not a tracking pixel', async () => {
    routes.set('/page', send(200, '<html>not an image</html>', { 'content-type': 'image/png' }))
    routes.set('/pixel.gif', send(200, pixel, { 'content-type': 'image/gif' }))
    routes.set(
      '/big',
      send(200, Buffer.concat([png(), Buffer.alloc(2000)]), { 'content-type': 'image/png' })
    )
    routes.set('/chunked', (_request, response) => {
      response.writeHead(200, { 'content-type': 'image/png' })
      response.write(png())
      response.end(Buffer.alloc(5000))
    })
    routes.set(
      '/logo.svg.gz',
      send(200, gzipSync('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"></svg>'), {
        'content-type': 'image/svg+xml',
        'content-encoding': 'gzip'
      })
    )
    routes.set(
      '/bomb',
      send(200, gzipSync(Buffer.alloc(5_000_000)), {
        'content-type': 'image/png',
        'content-encoding': 'gzip'
      })
    )
    await expect(get('/page')).rejects.toMatchObject({ retry: false, blocked: false })
    await expect(get('/pixel.gif')).rejects.toMatchObject({ blocked: true })
    await expect(get('/big', 1000)).rejects.toMatchObject({ retry: false })
    await expect(get('/chunked', 1000)).rejects.toMatchObject({ retry: false })
    expect(await get('/logo.svg.gz')).toMatchObject({
      mimeType: 'image/svg+xml',
      width: 40,
      height: 20
    })
    await expect(get('/bomb', 100_000)).rejects.toMatchObject({ retry: false })
  })

  it('refuses an image whose header claims more pixels than any mail needs', async () => {
    routes.set('/huge.png', send(200, Buffer.concat([png(8192, 8192), Buffer.alloc(8196)]), { 'content-type': 'image/png' }))
    routes.set('/headless.png', send(200, Buffer.from('89504e470d0a1a0a', 'hex'), { 'content-type': 'image/png' }))
    await expect(get('/huge.png')).rejects.toMatchObject({ retry: false, blocked: false })
    await expect(get('/headless.png')).rejects.toMatchObject({ retry: false })
  })

  it('gives up on a proxy resolution that never answers, within the request’s time', async () => {
    routes.set('/b.png', send(200, png(), { 'content-type': 'image/png' }))
    const started = Date.now()
    await expect(
      fetchImage(`http://img.test:${port}/b.png`, new AbortController().signal, undefined, {
        ...options,
        imageTimeout: 100,
        proxy: () => new Promise<string>(() => {})
      })
    ).rejects.toMatchObject({ retry: true })
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('follows at most three redirects, each checked again', async () => {
    const to = (location: string) => send(302, '', { location })
    routes.set('/r1', to('/r2'))
    routes.set('/r2', to(`http://img.test:${port}/r3`))
    routes.set('/r3', to('/a.png'))
    routes.set('/r0', to('/r1'))
    routes.set('/loopback', to(`http://127.0.0.1:${port}/a.png`))
    routes.set('/private', to(`http://private.test:${port}/a.png`))
    routes.set('/scheme', to('file:///etc/passwd'))
    routes.set('/tracker', to(`http://img.test:${port}/track/open?id=1`))
    expect(await get('/r1')).toMatchObject({ mimeType: 'image/png' })
    await expect(get('/r0')).rejects.toMatchObject({ retry: false })
    const before = seen.length
    await expect(get('/loopback')).rejects.toMatchObject({ retry: false })
    await expect(get('/private')).rejects.toMatchObject({ retry: false })
    await expect(get('/scheme')).rejects.toMatchObject({ retry: false })
    await expect(get('/tracker')).rejects.toMatchObject({ blocked: true })
    // Only the four first hops reached the server; none of their targets did.
    expect(seen.slice(before).map((request) => request.url)).toEqual([
      '/loopback',
      '/private',
      '/scheme',
      '/tracker'
    ])
  })

  it('remembers a pixel that decoded to 1×1 and an answer that was no image, so neither is asked again', async () => {
    const entries = new Map<string, CachedImage>()
    const store = {
      remoteImage: (accountId: string, url: string) => entries.get(`${accountId} ${url}`) ?? null,
      saveRemoteImage: (accountId: string, url: string, image: CachedImage) =>
        void entries.set(`${accountId} ${url}`, image),
      shadeRemoteImage: () => {}
    }
    routes.set('/spacer-a.gif', send(200, pixel, { 'content-type': 'image/gif' }))
    routes.set('/broken.png', send(200, 'nope', { 'content-type': 'image/png' }))
    routes.set('/down.png', send(503, ''))
    const owner = new RemoteImages(store, (url, signal, limit) =>
      fetchImage(url, signal, limit, options)
    )
    const urls = ['/spacer-a.gif', '/broken.png', '/down.png'].map(
      (path) => `http://img.test:${port}${path}`
    )
    const html = urls.map((url) => `<img src="${url}" width="20" height="20">`).join('')
    const first = await owner.images('acct', [html], urls, new AbortController().signal)
    expect(first.map((entry) => entry.status)).toEqual(['blocked', 'failed', 'failed'])
    expect(first[2]).toMatchObject({ retry: true })
    const before = seen.length
    const second = await owner.images('acct', [html], urls, new AbortController().signal)
    expect(second.map((entry) => entry.status)).toEqual(['blocked', 'failed', 'failed'])
    expect(seen.slice(before).map((request) => request.url)).toEqual(['/down.png'])
  })

  it('charges a refused answer the bytes it read, whatever refused it after reading', async () => {
    routes.set('/text', send(200, Buffer.alloc(5000, 'a'), { 'content-type': 'image/png' }))
    routes.set('/spacer.gif', send(200, pixel, { 'content-type': 'image/gif' }))
    routes.set('/tall.png', send(200, Buffer.concat([png(8192, 8192), Buffer.alloc(4000)]), { 'content-type': 'image/png' }))
    routes.set('/moved', send(302, Buffer.alloc(3000), { location: '/text' }))
    await expect(get('/text')).rejects.toMatchObject({ retry: false, consumed: 5000 })
    await expect(get('/spacer.gif')).rejects.toMatchObject({ blocked: true, consumed: pixel.length })
    await expect(get('/tall.png')).rejects.toMatchObject({ retry: false, consumed: 4033 })
    // A redirect's own body isn't read; the answer it leads to is.
    await expect(get('/moved')).rejects.toMatchObject({ consumed: 5000 })
  })

  it('holds a message to 40 MB of answers read, refused ones included', async () => {
    // Eight 9 MB answers that are no image: each is read whole before it is refused. The server
    // sends headers first and the body only to a client still listening, so what it writes is
    // what was read.
    let written = 0
    routes.set('/junk', (_request, response) => {
      response.writeHead(200, { 'content-type': 'image/png', 'content-length': String(9_000_000) })
      response.flushHeaders()
      setTimeout(() => {
        if (response.destroyed || response.socket?.destroyed) return
        let left = 9_000_000
        const pump = () => {
          while (left > 0) {
            const chunk = Math.min(65_536, left)
            left -= chunk
            written += chunk
            if (!response.write(Buffer.alloc(chunk))) return void response.once('drain', pump)
          }
          response.end()
        }
        response.on('close', () => (left = 0))
        pump()
      }, 30)
    })
    const entries = new Map<string, CachedImage>()
    const store = {
      remoteImage: (accountId: string, url: string) => entries.get(`${accountId} ${url}`) ?? null,
      saveRemoteImage: (accountId: string, url: string, image: CachedImage) => void entries.set(`${accountId} ${url}`, image),
      shadeRemoteImage: () => {}
    }
    const owner = new RemoteImages(store, (url, signal, limit) => fetchImage(url, signal, limit, { ...options, hopTimeout: 2000, imageTimeout: 8000 }))
    const urls = Array.from({ length: 8 }, (_, at) => `http://img.test:${port}/junk?${at}`)
    for (const url of urls) routes.set(new URL(url).pathname + new URL(url).search, routes.get('/junk')!)
    const answer = await owner.images('acct', [urls.map((url) => `<img src="${url}">`).join('')], urls, new AbortController().signal)
    expect(answer.every((entry) => entry.status === 'failed')).toBe(true)
    expect(written).toBeLessThanOrEqual(40_000_000)
  }, 20_000)

  it('gives up on a server that is slow or failing, as something to try again later', async () => {
    routes.set('/hang', () => {})
    routes.set('/slow', (_request, response) => {
      response.writeHead(200, { 'content-type': 'image/png' })
      const timer = setInterval(() => response.write(Buffer.alloc(10)), 300)
      response.on('close', () => clearInterval(timer))
    })
    routes.set('/error', send(503, ''))
    routes.set('/limited', send(429, ''))
    routes.set('/gone', send(410, ''))
    const started = Date.now()
    await expect(get('/hang')).rejects.toMatchObject({ retry: true })
    await expect(get('/slow')).rejects.toMatchObject({ retry: true })
    expect(Date.now() - started).toBeLessThan(5000)
    await expect(get('/error')).rejects.toMatchObject({ retry: true })
    await expect(get('/limited')).rejects.toMatchObject({ retry: true })
    await expect(get('/gone')).rejects.toMatchObject({ retry: false })
  })
})

describe('the system proxy', () => {
  it('reads the first HTTP proxy Chromium names, or none', () => {
    expect(parseProxy('DIRECT')).toBeNull()
    expect(parseProxy('PROXY proxy.corp:8080; DIRECT')).toEqual({ host: 'proxy.corp', port: 8080 })
    expect(parseProxy('SOCKS5 socks.corp:1080; PROXY 10.0.0.2:3128')).toEqual({ host: '10.0.0.2', port: 3128 })
    expect(parseProxy('HTTPS secure.corp:443')).toBeNull()
    expect(parseProxy('PROXY [fd00::1]:3128')).toEqual({ host: 'fd00::1', port: 3128 })
    expect(parseProxy('PROXY nope')).toBeNull()
  })

  // A local proxy in front of local servers: absolute-form for http, CONNECT for https. The https
  // server's certificate is made here with openssl, which the Windows test machine may lack.
  const openssl = (() => {
    try {
      execFileSync('openssl', ['version'], { stdio: 'ignore', windowsHide: true })
      return true
    } catch {
      return false
    }
  })()
  let proxy: Server, target: Server, secure: Server, byName: Server, byAddress: Server
  let proxyPort = 0,
    targetPort = 0,
    securePort = 0,
    byNamePort = 0,
    byAddressPort = 0,
    certificate = '',
    nameCertificate = '',
    addressCertificate = ''
  const seen: string[] = []
  const tunnels: import('node:stream').Duplex[] = []
  beforeAll(async () => {
    const respond = (_request: IncomingMessage, response: ServerResponse) =>
      response.writeHead(200, { 'content-type': 'image/png' }).end(png())
    target = createServer(respond)
    proxy = createServer((request, response) => {
      seen.push(`${request.method} ${request.url} host=${request.headers.host}`)
      const url = new URL(request.url!)
      httpRequest({ host: url.hostname, port: url.port, path: `${url.pathname}${url.search}`, headers: request.headers }, (answer) => {
        response.writeHead(answer.statusCode!, answer.headers)
        answer.pipe(response)
      }).end()
    })
    proxy.on('connect', (request, client, head) => {
      seen.push(`CONNECT ${request.url}`)
      tunnels.push(client)
      const [host, port] = request.url!.split(':')
      const upstream = netConnect(Number(port), host, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        upstream.write(head)
        upstream.pipe(client)
        client.pipe(upstream)
      })
      upstream.on('error', () => client.destroy())
      client.on('error', () => upstream.destroy())
    })
    const listen = (server: Server) => new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)))
    proxyPort = await listen(proxy)
    targetPort = await listen(target)
    if (openssl) {
      const directory = mkdtempSync(join(tmpdir(), 'volplane-proxy-test-'))
      // A server whose certificate names only `subject`, and that certificate.
      const serve = async (name: string, subject: string) => {
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(directory, `${name}.key`), '-out', join(directory, `${name}.pem`), '-days', '1', '-subj', `/CN=${name}`, '-addext', `subjectAltName=${subject}`], { stdio: 'ignore', windowsHide: true })
        const cert = readFileSync(join(directory, `${name}.pem`), 'utf8')
        const server = createSecureServer({ key: readFileSync(join(directory, `${name}.key`)), cert }, respond)
        return { server, cert, port: await listen(server) }
      }
      try {
        ;({ server: secure, cert: certificate, port: securePort } = await serve('img.test', 'DNS:img.test'))
        // The proxy's own name, and the address an https URL may name itself.
        ;({ server: byName, cert: nameCertificate, port: byNamePort } = await serve('localhost', 'DNS:localhost'))
        ;({ server: byAddress, cert: addressCertificate, port: byAddressPort } = await serve('address', 'IP:127.0.0.1'))
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    }
  })
  afterAll(() => {
    for (const socket of tunnels) socket.destroy()
    for (const server of [proxy, target, secure, byName, byAddress]) {
      server?.close()
      server?.closeAllConnections()
    }
  })
  const options = (extra: FetchOptions = {}): FetchOptions => ({
    resolve: async (host) => (host === 'img.test' ? [{ address: '127.0.0.1', family: 4 }] : host === 'private.test' ? [{ address: '10.0.0.5', family: 4 }] : []),
    allow: (address, host) => (host === 'img.test' && address === '127.0.0.1') || publicAddress(address),
    proxy: async () => `PROXY 127.0.0.1:${proxyPort}`,
    hopTimeout: 1000,
    imageTimeout: 3000,
    ...extra
  })

  it('sends http through the proxy, naming the address it vetted', async () => {
    seen.length = 0
    expect(await fetchImage(`http://img.test:${targetPort}/a.png`, new AbortController().signal, undefined, options())).toMatchObject({ mimeType: 'image/png' })
    expect(seen).toEqual([`GET http://127.0.0.1:${targetPort}/a.png host=img.test:${targetPort}`])
    // The target is vetted before the proxy hears of it.
    await expect(fetchImage(`http://private.test:${targetPort}/a.png`, new AbortController().signal, undefined, options())).rejects.toMatchObject({ retry: false })
    expect(seen).toHaveLength(1)
  })

  it.runIf(openssl)('tunnels https through the proxy to the vetted address, checking the certificate', async () => {
    seen.length = 0
    expect(
      await fetchImage(`https://img.test:${securePort}/a.png`, new AbortController().signal, undefined, options({ authorities: [certificate] }))
    ).toMatchObject({ mimeType: 'image/png', width: 3, height: 2 })
    expect(seen).toEqual([`CONNECT 127.0.0.1:${securePort}`])
    // A certificate no trusted root vouches for fails, as something a later look may load.
    await expect(fetchImage(`https://img.test:${securePort}/a.png`, new AbortController().signal, undefined, options())).rejects.toMatchObject({ retry: true })
    // The trusted roots are one TLS context made once, not one per request (each holds about a
    // megabyte it never gives back); the check is the same.
    const made = vi.spyOn(tls, 'createSecureContext')
    try {
      for (let index = 0; index < 3; index++)
        await expect(fetchImage(`https://img.test:${securePort}/a.png`, new AbortController().signal, undefined, options())).rejects.toMatchObject({ retry: true })
      expect(made).not.toHaveBeenCalled()
    } finally {
      made.mockRestore()
    }
  })

  it.runIf(openssl)('checks an address URL’s certificate against that address, not the proxy’s name', async () => {
    // The proxy named `localhost`: a tunnel it ends itself with a certificate for its own name.
    const named = (extra: FetchOptions) =>
      options({ proxy: async () => `PROXY localhost:${proxyPort}`, allow: (address) => address === '127.0.0.1', ...extra })
    const signal = new AbortController().signal
    await expect(fetchImage(`https://127.0.0.1:${byNamePort}/a.png`, signal, undefined, named({ authorities: [nameCertificate] }))).rejects.toMatchObject({ retry: true })
    expect(await fetchImage(`https://127.0.0.1:${byAddressPort}/a.png`, signal, undefined, named({ authorities: [addressCertificate] }))).toMatchObject({ mimeType: 'image/png' })
  })
})

// What the message names, and main's coarse guard behind the measuring window (which decides what
// the reader shows): never the window's own list, never a pixel or an image its own style hides.
describe('what a message names', () => {
  it('reads <img> sources, srcset, posters, background attributes and style images, entities decoded', () => {
    const html = `<style>.hero{background:url("https://cdn.test/bg.png")} .x{background:url(data:image/png;base64,AAAA)}</style>
       <div class="hero">x</div>
       <img src="https://cdn.test/a.png?x=1&amp;y=2&copy=3" width="600">
       <img srcset="https://cdn.test/s1.png 1x, https://cdn.test/s2.png 2x, https://cdn.test/s3.png 3x">
       <img src="cid:part1"><img src="/relative.png"><img src="javascript:alert(1)">
       <video poster="https://cdn.test/poster.jpg"></video>
       <table background="https://cdn.test/table.jpg"><tr><td style="background-image:url('https://cdn.test/cell.png')">x</td></tr></table>`
    const { named, allowed } = messageImages([html])
    const expected = ['https://cdn.test/bg.png', 'https://cdn.test/a.png?x=1&y=2&copy=3', 'https://cdn.test/s2.png', 'https://cdn.test/poster.jpg', 'https://cdn.test/table.jpg', 'https://cdn.test/cell.png']
    expect([...named].sort()).toEqual([...expected].sort())
    expect([...allowed].sort()).toEqual([...expected].sort())
  })

  it('refuses images whose every use is pixel-sized or hidden on the image itself, and allows the rest', () => {
    const html = `<img src="https://t.test/1.gif" width="1" height="1"><img src="https://t.test/2.gif" style="width:2px;height:2px">
       <img src="https://t.test/line.gif" width="600" height="1"><img src="https://t.test/none.png" style="width:300px;display:none">
       <img src="https://t.test/invisible.png" style="visibility:hidden !important"><img src="https://cdn.test/shown-later.png" style="display:none;display:block">
       <img src="https://cdn.test/both.png" width="1" height="1"><img src="https://cdn.test/both.png" width="300" height="200">
       <div style="display:none"><img src="https://cdn.test/wrapped.png"></div><img src="https://cdn.test/commented.png" style="display:/**/none">`
    const { named, allowed } = messageImages([html, '<p style="background:url(https://cdn.test/forwarded.png)">x</p>'])
    expect(named.size).toBe(10)
    // A wrapper hiding it, or a stylesheet rule: the measuring window decides.
    expect([...allowed].sort()).toEqual(['https://cdn.test/both.png', 'https://cdn.test/forwarded.png', 'https://cdn.test/shown-later.png', 'https://cdn.test/wrapped.png'].sort())
    expect([...allowed]).not.toContain('https://cdn.test/commented.png')
  })

  it('reads hostile markup in time linear in its length', () => {
    const started = performance.now()
    messageImages([`${'<div>'.repeat(100000)}${'</span>'.repeat(300000)}<style>${'a{background:url(https://cdn.test/x.png)}'.repeat(20000)}</style>`])
    expect(performance.now() - started).toBeLessThan(2000)
  })
})

describe('the owner', () => {
  const cache = () => {
    const entries = new Map<string, CachedImage>()
    return {
      entries,
      remoteImage: (accountId: string, url: string) => entries.get(`${accountId} ${url}`) ?? null,
      saveRemoteImage: (accountId: string, url: string, image: CachedImage) =>
        void entries.set(`${accountId} ${url}`, image),
      shadeRemoteImage: (accountId: string, url: string, darkOnClear: boolean) => {
        const image = entries.get(`${accountId} ${url}`)
        if (image?.status === 'loaded') entries.set(`${accountId} ${url}`, { ...image, darkOnClear })
      }
    }
  }
  const image: Fetched = { mimeType: 'image/png', bytes: png(300, 200), width: 300, height: 200 }
  const signal = () => new AbortController().signal

  it('fetches only what the message names, never trackers, and answers in the order asked', async () => {
    const store = cache()
    const fetcher = vi.fn(async (_url: string) => image)
    const owner = new RemoteImages(store, fetcher)
    const html = `<img src="https://cdn.test/hero.png" width="600"><img src="https://cdn.test/1x1.gif" width="1" height="1">
      <img src="https://us1.list-manage.com/track/open.php?u=1" width="600" height="300"><img src="https://cdn.test/hidden.png" style="display:none">`
    const answer = await owner.images(
      'acct',
      [html],
      [
        'https://cdn.test/hero.png',
        'https://cdn.test/1x1.gif',
        'https://us1.list-manage.com/track/open.php?u=1',
        'https://cdn.test/hidden.png',
        'https://evil.test/not-in-message.png'
      ],
      signal()
    )
    expect(answer.map((entry) => [entry.url, entry.status])).toEqual([
      ['https://cdn.test/hero.png', 'loaded'],
      ['https://cdn.test/1x1.gif', 'blocked'],
      ['https://us1.list-manage.com/track/open.php?u=1', 'blocked'],
      ['https://cdn.test/hidden.png', 'blocked'],
      ['https://evil.test/not-in-message.png', 'failed']
    ])
    expect(fetcher.mock.calls.map((call) => call[0])).toEqual(['https://cdn.test/hero.png'])
    expect(answer[0]).toMatchObject({
      mimeType: 'image/png',
      width: 300,
      height: 200,
      content: image.bytes.toString('base64')
    })
  })

  it('keeps each account’s images, so reopening asks nothing; one fetch for concurrent asks', async () => {
    const store = cache()
    let release = () => {}
    const fetcher = vi.fn(() => new Promise<Fetched>((resolve) => (release = () => resolve(image))))
    const owner = new RemoteImages(store, fetcher)
    const html = '<img src="https://cdn.test/a.png">'
    const first = owner.images('one', [html], ['https://cdn.test/a.png'], signal())
    const second = owner.images('one', [html], ['https://cdn.test/a.png'], signal())
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1))
    release()
    expect((await first)[0]!.status).toBe('loaded')
    expect((await second)[0]!.status).toBe('loaded')
    expect(
      (await owner.images('one', [html], ['https://cdn.test/a.png'], signal()))[0]!.status
    ).toBe('loaded')
    expect(fetcher).toHaveBeenCalledTimes(1)
    // Another account asks for itself.
    const other = owner.images('two', [html], ['https://cdn.test/a.png'], signal())
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2))
    release()
    await other
  })

  it('answers from its cache alone when asked to, fetching nothing and leaving out what it doesn’t hold', async () => {
    const store = cache()
    const fetcher = vi.fn(async (_url: string) => image)
    const owner = new RemoteImages(store, fetcher)
    const html = '<img src="https://cdn.test/held.png"><img src="https://cdn.test/new.png"><img src="https://cdn.test/1x1.gif" width="1" height="1">'
    await owner.images('acct', [html], ['https://cdn.test/held.png'], signal())
    expect(fetcher).toHaveBeenCalledTimes(1)
    const answer = await owner.images('acct', [html], ['https://cdn.test/held.png', 'https://cdn.test/new.png', 'https://cdn.test/1x1.gif'], signal(), new Set(), true)
    expect(answer.map((entry) => [entry.url, entry.status])).toEqual([
      ['https://cdn.test/held.png', 'loaded'],
      ['https://cdn.test/1x1.gif', 'blocked']
    ])
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('takes any failure it doesn’t know as one that may load later, and remembers none', async () => {
    const store = cache()
    const outcomes: Record<string, () => Promise<Fetched>> = {
      'https://cdn.test/thrown.gif': () =>
        Promise.reject(Object.assign(new Error('blocked'), { retry: false, blocked: true })),
      'https://cdn.test/offline.png': () => Promise.reject(new Error('ENOTFOUND'))
    }
    const fetcher = vi.fn((url: string) => outcomes[url]!())
    const owner = new RemoteImages(store, fetcher)
    const html = '<img src="https://cdn.test/thrown.gif"><img src="https://cdn.test/offline.png">'
    const urls = ['https://cdn.test/thrown.gif', 'https://cdn.test/offline.png']
    const answer = await owner.images('acct', [html], urls, signal())
    // Errors that aren't the owner's own read as "may load later".
    expect(answer.map((entry) => entry.status)).toEqual(['failed', 'failed'])
    expect(answer[1]).toMatchObject({ retry: true })
    expect(store.entries.size).toBe(0)
    await owner.images('acct', [html], urls, signal())
    expect(fetcher).toHaveBeenCalledTimes(4)
  })

  it('caches a tracking pixel found by its decoded size and never fetches it again', async () => {
    const store = cache()
    const fetcher = vi.fn((url: string) =>
      fetchImage(url, new AbortController().signal, undefined, {
        resolve: async () => [],
        allow: () => true
      })
    )
    const owner = new RemoteImages(store, fetcher)
    // The resolver finds nothing: a retryable failure, not cached.
    const html = '<img src="https://cdn.test/x.png">'
    expect(
      (await owner.images('acct', [html], ['https://cdn.test/x.png'], signal()))[0]
    ).toMatchObject({ status: 'failed', retry: true })
    expect(store.entries.size).toBe(0)
    store.saveRemoteImage('acct', 'https://cdn.test/x.png', { status: 'blocked' })
    expect(
      (await owner.images('acct', [html], ['https://cdn.test/x.png'], signal()))[0]
    ).toMatchObject({ status: 'blocked' })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('says which images are dark marks on a clear ground, once, and keeps it with the image', async () => {
    const store = cache()
    const analyze = vi.fn(async () => true)
    const owner = new RemoteImages(store, async () => image, analyze)
    const html = '<img src="https://cdn.test/logo.png"><img src="https://cdn.test/old.png">'
    // An image cached before it was asked is asked once, then kept.
    store.saveRemoteImage('acct', 'https://cdn.test/old.png', { status: 'loaded', mimeType: 'image/png', bytes: image.bytes })
    const urls = ['https://cdn.test/logo.png', 'https://cdn.test/old.png']
    const first = await owner.images('acct', [html], urls, signal())
    expect(first.map((entry) => entry.status === 'loaded' && entry.darkOnClear)).toEqual([true, true])
    await owner.images('acct', [html], urls, signal())
    expect(analyze).toHaveBeenCalledTimes(2)
    expect(store.remoteImage('acct', 'https://cdn.test/old.png')).toMatchObject({ darkOnClear: true })
  })

  it('never fetches an image a part of the message carries, whatever URL names it', async () => {
    const fetcher = vi.fn(async () => image)
    const owner = new RemoteImages(cache(), fetcher)
    const html = '<img src="https://cdn.test/part.png"><p style="background:url(https://cdn.test/part.png)">x</p>'
    const answer = await owner.images('acct', [html], ['https://cdn.test/part.png'], signal(), new Set(['https://cdn.test/part.png']))
    expect(answer.map((entry) => entry.status)).toEqual(['failed'])
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('reserves the message’s allowance before each fetch, so concurrent fetches read at most 40 MB', async () => {
    let read = 0
    const size = 9_000_000
    const fetcher = vi.fn(async (_url: string, _signal: AbortSignal, limit: number) => {
      await new Promise((resolve) => setTimeout(resolve, 2))
      // Read as a stream would: up to the limit, then refused.
      if (size > limit) {
        read += limit
        throw new Refused(false, false, limit)
      }
      read += size
      return { mimeType: 'image/png' as const, bytes: Buffer.alloc(size), width: 10, height: 10 }
    })
    const owner = new RemoteImages(cache(), fetcher, async () => false)
    const urls = Array.from({ length: 12 }, (_, at) => `https://cdn.test/${at}.png`)
    const answer = await owner.images('acct', [urls.map((url) => `<img src="${url}">`).join('')], urls, signal())
    const returned = answer.reduce((sum, entry) => sum + (entry.status === 'loaded' ? entry.content.length * 0.75 : 0), 0)
    expect(read).toBeLessThanOrEqual(40_000_000)
    expect(returned).toBeLessThanOrEqual(40_000_000)
    expect(answer.filter((entry) => entry.status === 'loaded')).toHaveLength(4)
  })

  it('holds a message to its allowances across requests and concurrent callers, paying once per image', async () => {
    let read = 0
    const size = 9_000_000
    const fetcher = vi.fn(async (_url: string, _signal: AbortSignal, limit: number) => {
      await new Promise((resolve) => setTimeout(resolve, 2))
      if (size > limit) {
        read += limit
        throw new Refused(false, false, limit)
      }
      read += size
      return { mimeType: 'image/png' as const, bytes: Buffer.alloc(size), width: 3000, height: 3000 }
    })
    const owner = new RemoteImages(cache(), fetcher, async () => false)
    const urls = Array.from({ length: 16 }, (_, at) => `https://cdn.test/${at}.png`)
    const html = urls.map((url) => `<img src="${url}">`).join('')
    const loaded = (answer: RemoteImage[]) => answer.filter((entry) => entry.status === 'loaded').map((entry) => entry.url)
    const bytes = (answers: RemoteImage[][]) =>
      answers.flat().reduce((sum, entry) => sum + (entry.status === 'loaded' ? entry.content.length * 0.75 : 0), 0)
    // A first batch, then a second as a quote opens: four 9 MB images in all, not eight.
    const first = await owner.images('acct', [html], urls.slice(0, 4), signal(), new Set(), false, 't\u0000m')
    const second = await owner.images('acct', [html], urls.slice(4, 8), signal(), new Set(), false, 't\u0000m')
    expect(loaded(first)).toHaveLength(4)
    expect(loaded(second)).toEqual([])
    expect(read).toBeLessThanOrEqual(40_000_000)
    expect(bytes([first, second])).toBeLessThanOrEqual(40_000_000)
    // Asked again (the width changed), the images it has are given again for nothing.
    expect(loaded(await owner.images('acct', [html], urls.slice(0, 4), signal(), new Set(), false, 't\u0000m'))).toEqual(urls.slice(0, 4))
    // Two requests at once for another message share its allowance: four in all between them.
    read = 0
    const together = await Promise.all([
      owner.images('acct', [html], urls.slice(8, 12), signal(), new Set(), false, 't\u0000other'),
      owner.images('acct', [html], urls.slice(12, 16), signal(), new Set(), false, 't\u0000other')
    ])
    expect(loaded(together[0]!).length + loaded(together[1]!).length).toBe(4)
    expect(read).toBeLessThanOrEqual(40_000_000)
    expect(bytes(together)).toBeLessThanOrEqual(40_000_000)
    // Cached images count too: a third message given the first four from the cache has paid for them.
    const cachedFirst = await owner.images('acct', [html], urls.slice(0, 4), signal(), new Set(), true, 't\u0000third')
    expect(loaded(cachedFirst)).toHaveLength(4)
    expect(loaded(await owner.images('acct', [html], urls.slice(8, 12), signal(), new Set(), false, 't\u0000third'))).toEqual([])
    // Pixels too: 9 megapixels each, 150 a message, across requests.
    const wide = new RemoteImages(cache(), async () => ({ mimeType: 'image/png' as const, bytes: Buffer.alloc(10), width: 5000, height: 4000 }), async () => false)
    const pictures = await Promise.all([0, 1].map((half) => wide.images('acct', [html], urls.slice(half * 8, half * 8 + 8), signal(), new Set(), false, 't\u0000m')))
    expect(loaded(pictures[0]!).length + loaded(pictures[1]!).length).toBe(7)
  })

  it('waits for fetches under way to settle instead of refusing what fits once they do', async () => {
    // Four 5 MB downloads under way reserve the message's whole 40 MB; a cached 6 MB image asked
    // next fits what they will spend (26 MB in all), so it waits for them rather than being refused.
    const store = cache()
    const releases = new Map<string, () => void>()
    const fetcher = vi.fn(
      (url: string) =>
        new Promise<Fetched>((resolve) =>
          releases.set(url, () => resolve({ mimeType: 'image/png', bytes: Buffer.alloc(5_000_000), width: 10, height: 10 }))
        )
    )
    const owner = new RemoteImages(store, fetcher, async () => false)
    const downloads = Array.from({ length: 4 }, (_, at) => `https://cdn.test/d${at}.png`)
    const held = 'https://cdn.test/held.png'
    store.saveRemoteImage('acct', held, { status: 'loaded', mimeType: 'image/png', bytes: Buffer.alloc(6_000_000), width: 10, height: 10, darkOnClear: false })
    const html = [...downloads, held].map((url) => `<img src="${url}">`).join('')
    const answer = owner.images('acct', [html], [...downloads, held], signal(), new Set(), false, 't\u0000m')
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(4))
    for (const url of downloads) {
      releases.get(url)!()
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect((await answer).map((entry) => entry.status)).toEqual(['loaded', 'loaded', 'loaded', 'loaded', 'loaded'])
    // A wait cut short by the request's end is a refusal for now only. (Three downloads that never
    // end hold 30 MB; the held image waits beside them.)
    const fresh = cache()
    fresh.saveRemoteImage('acct', held, { status: 'loaded', mimeType: 'image/png', bytes: Buffer.alloc(12_000_000), width: 10, height: 10, darkOnClear: false })
    const hung = (_url: string, abort: AbortSignal) =>
      new Promise<Fetched>((_resolve, reject) => abort.addEventListener('abort', () => reject(new Error('aborted'))))
    const stuck = new RemoteImages(fresh, hung, async () => false)
    const controller = new AbortController()
    const waiting = stuck.images('acct', [html], [...downloads.slice(0, 3), held], controller.signal, new Set(), false, 't\u0000m')
    await new Promise((resolve) => setTimeout(resolve, 20))
    controller.abort()
    const cut = await waiting
    expect(cut.at(-1)).toMatchObject({ url: held, status: 'failed', retry: true })
  })

  it('holds a message to 150 megapixels, whatever its bytes', async () => {
    const big: Fetched = { mimeType: 'image/png', bytes: png(5000, 4000), width: 5000, height: 4000 }
    const owner = new RemoteImages(cache(), async () => big, async () => false)
    const urls = Array.from({ length: 10 }, (_, at) => `https://cdn.test/${at}.png`)
    const answer = await owner.images('acct', [urls.map((url) => `<img src="${url}">`).join('')], urls, signal())
    expect(answer.filter((entry) => entry.status === 'loaded')).toHaveLength(7)
  })

  it('stops waiting for a slot when its request is cancelled', async () => {
    // Six fetches that only end when cancelled hold every slot.
    const hung = (_url: string, abort: AbortSignal) =>
      new Promise<Fetched>((_resolve, reject) => abort.addEventListener('abort', () => reject(new Error('aborted'))))
    const owner = new RemoteImages(cache(), hung, async () => false)
    const holders = Array.from({ length: 6 }, () => new AbortController())
    const held = holders.map((controller, at) =>
      owner.images('acct', [`<img src="https://cdn.test/h${at}.png">`], [`https://cdn.test/h${at}.png`], controller.signal)
    )
    const waiting = new AbortController()
    const late = owner.images('acct', ['<img src="https://cdn.test/late.png">'], ['https://cdn.test/late.png'], waiting.signal)
    setTimeout(() => waiting.abort(), 20)
    const started = Date.now()
    expect((await late)[0]).toMatchObject({ status: 'failed', retry: true })
    expect(Date.now() - started).toBeLessThan(1000)
    for (const controller of holders) controller.abort()
    await Promise.all(held)
  })

  it('fetches at most four images of a message and six in all at once', async () => {
    let now = 0,
      most = 0
    const fetcher = vi.fn(async () => {
      most = Math.max(most, ++now)
      await new Promise((resolve) => setTimeout(resolve, 5))
      now--
      return image
    })
    const owner = new RemoteImages(cache(), fetcher)
    const urls = (prefix: string) =>
      Array.from({ length: 12 }, (_, at) => `https://cdn.test/${prefix}${at}.png`)
    const html = (list: string[]) => list.map((url) => `<img src="${url}">`).join('')
    await owner.images('acct', [html(urls('a'))], urls('a'), signal())
    expect(most).toBe(4)
    most = 0
    await Promise.all(
      ['b', 'c', 'd'].map((prefix) =>
        owner.images('acct', [html(urls(prefix))], urls(prefix), signal())
      )
    )
    expect(most).toBe(6)
    expect(fetcher).toHaveBeenCalledTimes(48)
  })

  it('holds a message to 100 images and 40 MB', async () => {
    const store = cache()
    const big: Fetched = {
      mimeType: 'image/png',
      bytes: Buffer.alloc(9_000_000),
      width: 10,
      height: 10
    }
    const fetcher = vi.fn(async (_url: string, _signal: AbortSignal, limit: number) => {
      if (limit < big.bytes.length) throw Object.assign(new Error('refused'), { retry: false })
      return big
    })
    const owner = new RemoteImages(store, fetcher)
    const urls = Array.from({ length: 120 }, (_, at) => `https://cdn.test/${at}.png`)
    const answer = await owner.images(
      'acct',
      [urls.map((url) => `<img src="${url}">`).join('')],
      urls,
      signal()
    )
    expect(answer).toHaveLength(120)
    expect(answer.filter((entry) => entry.status === 'loaded')).toHaveLength(4)
    expect(answer.slice(100).every((entry) => entry.status === 'failed' && !entry.retry)).toBe(true)
    expect(fetcher.mock.calls.length).toBeLessThanOrEqual(100)
    const loaded = answer
      .filter((entry) => entry.status === 'loaded')
      .reduce(
        (sum, entry) => sum + (entry.status === 'loaded' ? entry.content.length * 0.75 : 0),
        0
      )
    expect(loaded).toBeLessThanOrEqual(40_000_000)
  })
})

describe('the bridge', () => {
  it('takes only an account-qualified message and a bounded list of URLs', () => {
    const valid = {
      accountId: 'a',
      threadId: 't',
      messageId: 'm',
      urls: ['https://cdn.test/a.png']
    }
    expect(requests.remoteImages.safeParse(valid).success).toBe(true)
    for (const input of [
      { ...valid, urls: Array.from({ length: 301 }, () => 'https://cdn.test/a.png') },
      { ...valid, urls: [`https://cdn.test/${'a'.repeat(5000)}`] },
      { ...valid, urls: [''] },
      { ...valid, html: '<img src="https://cdn.test/a.png">' },
      { threadId: 't', messageId: 'm', urls: [] }
    ])
      expect(requests.remoteImages.safeParse(input).success).toBe(false)
    expect(
      results.remoteImages.safeParse({
        images: [{ url: 'https://a.test/x', status: 'loaded', mimeType: 'text/html', content: 'x' }]
      }).success
    ).toBe(false)
    expect(
      results.remoteImages.safeParse({
        images: [{ url: 'https://a.test/x', status: 'blocked', content: 'x' }]
      }).success
    ).toBe(false)
    expect(
      results.remoteImages.safeParse({
        images: [{ url: 'https://a.test/x', status: 'failed', retry: true }]
      }).success
    ).toBe(true)
  })
})

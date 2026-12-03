// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createSecureServer } from 'node:https'
import { connect as netConnect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { oneClick } from '../src/main/mail/unsubscribe'
import { publicAddress, type FetchOptions } from '../src/main/mail/remote-images'
import { unsubscribeLinks, unsubscribeMethod } from '../src/shared/unsubscribe'

describe('how a message is unsubscribed from', () => {
  const method = (list: string, post?: string) => unsubscribeMethod({ unsubscribe: { list, ...(post ? { post } : {}) } })
  it('reads the links of List-Unsubscribe', () => {
    expect(unsubscribeLinks('<mailto:leave@list.example?subject=unsubscribe>, <https://list.example/u/1>')).toEqual([
      'mailto:leave@list.example?subject=unsubscribe',
      'https://list.example/u/1'
    ])
    // Other schemes and links with credentials are never acted on.
    expect(unsubscribeLinks('<javascript:alert(1)>, <ftp://list.example/u>, <https://user:pw@list.example/u>')).toEqual([])
    expect(unsubscribeLinks('https://list.example/u/1')).toEqual([])
  })
  it('prefers one-click, then a mailto:, then the browser', () => {
    expect(method('<mailto:leave@list.example>, <https://list.example/u/1>', 'List-Unsubscribe=One-Click')).toEqual({
      kind: 'oneClick',
      url: 'https://list.example/u/1'
    })
    // Without RFC 8058's post header, a mailto: goes first.
    expect(method('<https://list.example/u/1>, <mailto:leave@list.example>')).toEqual({ kind: 'mailto', url: 'mailto:leave@list.example' })
    expect(method('<https://list.example/u/1>')).toEqual({ kind: 'browser', url: 'https://list.example/u/1' })
    // One-click needs https: an http link with the post header opens in the browser.
    expect(method('<http://list.example/u/1>', 'List-Unsubscribe=One-Click')).toEqual({ kind: 'browser', url: 'http://list.example/u/1' })
    expect(method('<https://list.example/u/1>', 'List-Unsubscribe=Other')).toEqual({ kind: 'browser', url: 'https://list.example/u/1' })
    expect(method('nothing usable')).toBeNull()
    expect(unsubscribeMethod({})).toBeNull()
  })
})

// One-click against a local server only: every name resolves to this computer through a local
// proxy, which tunnels to one local https server (a certificate made here with openssl, which the
// Windows test machine may lack).
const openssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore', windowsHide: true })
    return true
  } catch {
    return false
  }
})()
describe.runIf(openssl)('one-click unsubscribe', () => {
  let secure: Server, proxy: Server
  let securePort = 0,
    proxyPort = 0,
    certificate = ''
  const seen: { method: string; url: string; headers: IncomingMessage['headers']; body: string }[] = []
  const routes = new Map<string, (request: IncomingMessage, response: ServerResponse) => void>()
  const tunnels: import('node:stream').Duplex[] = []
  // Requests the proxy was asked to send in plain http (it answers them as a sender would).
  const plain: string[] = []
  beforeAll(async () => {
    const directory = mkdtempSync(join(tmpdir(), 'volplane-unsubscribe-test-'))
    try {
      execFileSync(
        'openssl',
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem'), '-days', '1', '-subj', '/CN=list.test', '-addext', 'subjectAltName=DNS:list.test,DNS:private.test'],
        { stdio: 'ignore', windowsHide: true }
      )
      certificate = readFileSync(join(directory, 'cert.pem'), 'utf8')
      secure = createSecureServer({ key: readFileSync(join(directory, 'key.pem')), cert: certificate }, (request, response) => {
        const chunks: Buffer[] = []
        request.on('data', (chunk: Buffer) => chunks.push(chunk))
        request.on('end', () => {
          seen.push({ method: request.method!, url: request.url!, headers: request.headers, body: Buffer.concat(chunks).toString() })
          const route = routes.get(request.url!)
          if (route) route(request, response)
          else response.writeHead(404).end()
        })
      })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
    proxy = createServer((request, response) => {
      plain.push(`${request.method} ${request.url}`)
      response.writeHead(200).end()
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
  const options = (): FetchOptions => ({
    resolve: async (host) => (host === 'private.test' ? [{ address: '192.168.1.4', family: 4 }] : host === 'list.test' ? [{ address: '127.0.0.1', family: 4 }] : []),
    allow: (address, host) => (host === 'list.test' && address === '127.0.0.1') || publicAddress(address),
    proxy: async () => `PROXY 127.0.0.1:${proxyPort}`,
    authorities: [certificate],
    hopTimeout: 2000,
    imageTimeout: 4000
  })
  const signal = () => new AbortController().signal

  it('posts RFC 8058’s body, with no cookies, referrer or telling user agent, and ignores the answer', async () => {
    routes.set('/u/1', (_request, response) => response.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'id=1' }).end('<html>Thanks</html>'))
    seen.length = 0
    await oneClick('https://list.test/u/1', signal(), options())
    expect(seen).toHaveLength(1)
    const request = seen[0]!
    expect(request.method).toBe('POST')
    expect(request.body).toBe('List-Unsubscribe=One-Click')
    expect(request.headers['content-type']).toBe('application/x-www-form-urlencoded')
    expect(request.headers.cookie).toBeUndefined()
    expect(request.headers.referer).toBeUndefined()
    expect(request.headers['user-agent']).not.toMatch(/volplane|electron/i)
  })

  it('follows redirects as browsers do, each checked again', async () => {
    routes.set('/keep', (_request, response) => response.writeHead(307, { location: '/done' }).end())
    routes.set('/see', (_request, response) => response.writeHead(303, { location: '/done' }).end())
    routes.set('/done', (_request, response) => response.writeHead(204).end())
    routes.set('/away', (_request, response) => response.writeHead(302, { location: 'https://private.test/done' }).end())
    seen.length = 0
    await oneClick('https://list.test/keep', signal(), options())
    expect(seen.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['POST', '/keep', 'List-Unsubscribe=One-Click'],
      ['POST', '/done', 'List-Unsubscribe=One-Click']
    ])
    seen.length = 0
    await oneClick('https://list.test/see', signal(), options())
    expect(seen.map(({ method, url }) => [method, url])).toEqual([
      ['POST', '/see'],
      ['GET', '/done']
    ])
    // A redirect to a private address is refused before it is made.
    seen.length = 0
    await expect(oneClick('https://list.test/away', signal(), options())).rejects.toMatchObject({ retry: false })
    expect(seen.map(({ url }) => url)).toEqual(['/away'])
  })

  it('never goes on in plain http after a redirect', async () => {
    routes.set('/down', (_request, response) => response.writeHead(307, { location: 'http://list.test/plain' }).end())
    routes.set('/down-get', (_request, response) => response.writeHead(303, { location: 'http://list.test/plain' }).end())
    plain.length = 0
    await expect(oneClick('https://list.test/down', signal(), options())).rejects.toMatchObject({ retry: false })
    await expect(oneClick('https://list.test/down-get', signal(), options())).rejects.toMatchObject({ retry: false })
    expect(plain).toEqual([])
  })

  it('reports a refusal, a server error, and never posts to a private address or over http', async () => {
    routes.set('/gone', (_request, response) => response.writeHead(410).end())
    routes.set('/busy', (_request, response) => response.writeHead(503).end())
    seen.length = 0
    await expect(oneClick('https://list.test/gone', signal(), options())).rejects.toMatchObject({ retry: false })
    await expect(oneClick('https://list.test/busy', signal(), options())).rejects.toMatchObject({ retry: true })
    expect(seen).toHaveLength(2)
    await expect(oneClick('https://private.test/u', signal(), options())).rejects.toMatchObject({ retry: false })
    await expect(oneClick('http://list.test/u/1', signal(), options())).rejects.toMatchObject({ retry: false })
    expect(seen).toHaveLength(2)
  })
})

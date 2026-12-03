import { createServer, type Server, type ServerResponse } from 'node:http'

export type Loopback = { server: Server; redirect: string }

// One-path 127.0.0.1 callback listener used by Google authorization.
export async function listenLoopback(
  path: string,
  handle: (url: URL, res: ServerResponse) => void,
  port = 0
): Promise<Loopback> {
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
    const address = server.address()
    const port = address && typeof address === 'object' ? address.port : 0
    const target = req.url ?? ''
    let url: URL | null = null
    if (
      req.method === 'GET' &&
      req.headers.host === `127.0.0.1:${port}` &&
      target.startsWith('/') &&
      !target.startsWith('//') &&
      target.length <= 8192
    ) {
      try {
        url = new URL(target, 'http://127.0.0.1')
      } catch {
        url = null
      }
    }
    if (!url) {
      res.writeHead(400)
      res.end('Invalid callback.')
      return
    }
    if (url.pathname !== path) {
      res.writeHead(404)
      res.end('Not found.')
      return
    }
    handle(url, res)
  })
  server.maxHeadersCount = 30
  server.requestTimeout = 10000
  server.headersTimeout = 10000
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('Cannot start the local callback.')
  }
  return { server, redirect: `http://127.0.0.1:${address.port}${path}` }
}

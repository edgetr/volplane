// @vitest-environment node
// Supplemental: synthetic messages and a cache stand-in for printing the images the reader already
// loaded. No real mail.
import { expect, it, vi } from 'vitest'
vi.mock('electron', () => ({}))
import { printDocument, printImages } from '../src/main/desktop'
import { heavyForParser, htmlText } from '../src/main/mail/html-tags'
import type { CachedImage } from '../src/data/repository'
import type { Message } from '../src/shared/contracts'

const message = (html: string): Message => ({
  id: 'm',
  threadId: 't',
  from: 'News <news@example.invalid>',
  to: 'owner@example.invalid',
  subject: 'News',
  date: 0,
  labels: [],
  text: '',
  html,
  attachments: []
})
const png = Buffer.from('89504e470d0a1a0a', 'hex')

it('prints the images the reader already loaded, and asks the network for nothing', () => {
  const cache = new Map<string, CachedImage>([
    ['https://cdn.test/hero.png', { status: 'loaded', mimeType: 'image/png', bytes: png }],
    ['https://cdn.test/dark-logo.png', { status: 'loaded', mimeType: 'image/png', bytes: png }],
    ['https://cdn.test/pixel.gif', { status: 'loaded', mimeType: 'image/gif', bytes: png }],
    ['https://cdn.test/blocked.gif', { status: 'blocked' }]
  ])
  const remoteImage = vi.fn((_account: string, url: string) => cache.get(url) ?? null)
  const html =
    '<style>@media (prefers-color-scheme:dark){.dark{display:block!important}}</style>' +
    '<img src="https://cdn.test/hero.png" alt="Hero" width="600" height="200" onerror="x()">' +
    '<div class="dark" style="display:none"><img src="https://cdn.test/dark-logo.png" alt="Dark"></div>' +
    '<img src="https://cdn.test/pixel.gif" width="1" height="1"><img src="https://cdn.test/blocked.gif" alt="B">' +
    '<img src="https://cdn.test/not-loaded.png" alt="Later"><img src="https://us1.list-manage.com/track/open.php?u=1">'
  const images = printImages({ remoteImage }, 'account', [message(html)])
  // What the reader loaded (it showed the dark logo in the dark theme): never the pixel or a tracker.
  expect([...images.keys()]).toEqual(['https://cdn.test/hero.png', 'https://cdn.test/dark-logo.png'])
  // Only the cache is read, for what main's guard allows.
  expect(remoteImage.mock.calls.map((call) => call[1])).toEqual([
    'https://cdn.test/hero.png',
    'https://cdn.test/dark-logo.png',
    'https://cdn.test/blocked.gif',
    'https://cdn.test/not-loaded.png'
  ])
  const printed = printDocument('News', [message(html)], images)
  expect(printed).toContain('<img src="data:image/png;base64,iVBORw0KGgo=" alt="Hero" width="600" height="200" />')
  expect(printed).not.toMatch(/cdn\.test|list-manage|onerror|alt="Later"/)
  expect(printed).toContain("img-src data:")
  // Without images, none show, as before.
  expect(printDocument('News', [message(html)])).not.toContain('<img')
})

it('prints mail nested too deep for the sanitizer’s parser as its text, in linear time', () => {
  const hostile = `${'<div>'.repeat(200000)}<style>p{}</style>Deep &amp; done`
  const started = performance.now()
  const printed = printDocument('Deep', [message(hostile)])
  expect(performance.now() - started).toBeLessThan(1500)
  expect(printed).toContain('<pre>Deep &#38; done</pre>')
  expect(heavyForParser(hostile)).toBe(true)
  expect(heavyForParser(`${'<div>'.repeat(3000)}${'</span>'.repeat(20000)}`)).toBe(true)
  expect(heavyForParser('<table><tr><td>x</td></tr></table>'.repeat(5000))).toBe(false)
  expect(htmlText('<head><title>T</title></head><p>One</p><script>x()</script><p>Two&nbsp;&lt;3</p>')).toBe('One\nTwo <3')
})

it('prints and reads for AI mail of a thousand nested <iframe> as its text', async () => {
  const { mailText } = await import('../src/main/ai/context')
  const hostile = `<p>Before</p>${'<iframe>'.repeat(1000)}After`
  expect(heavyForParser(hostile)).toBe(true)
  expect(heavyForParser(`<p>x</p>${'<iframe src="https://a.test"></iframe>'.repeat(3)}`)).toBe(false)
  expect(printDocument('Frames', [message(hostile)])).toContain('<pre>Before')
  expect(mailText(message(hostile)).text).toContain('Before')
})

it('prints a link only as a whole address, never one that would read as a file on the page', () => {
  const page = printDocument('News', [
    message('<a href="//evil.test/share/x">one</a><a href="/etc/hosts">two</a><a href="x.html">three</a><a href="https://example.invalid/a">four</a><a href="mailto:a@example.invalid">five</a>')
  ])
  expect(page).not.toMatch(/evil\.test|etc\/hosts|x\.html/)
  expect(page).toContain('<a>one</a><a>two</a><a>three</a><a href="https://example.invalid/a">four</a><a href="mailto:a@example.invalid">five</a>')
})

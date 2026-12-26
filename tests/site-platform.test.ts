import { expect, it } from 'vitest'
import { runInNewContext } from 'node:vm'
import theme from '../site/theme.js?raw'

// Every page runs theme.js before paint, including the home and download pages.
// Use a new document to keep the page's event handlers out of the next case.
it.each([
  ['MacIntel', 'Macintosh', 0, 'mac'],
  ['Win32', 'Windows NT 10.0', 0, 'windows'],
  ['Linux x86_64', 'X11; Linux', 0, 'linux'],
  ['Linux armv8l', 'Linux; Android', 5, 'phone'],
  ['MacIntel', 'Macintosh', 5, 'phone'],
  ['iPhone', 'iPhone', 5, 'phone']
])('chooses a download or phone handoff for %s (%s, %i touch points)', (platform, userAgent, maxTouchPoints, expected) => {
  const page = document.implementation.createHTMLDocument()
  runInNewContext(theme, { document: page, navigator: { platform, userAgent, maxTouchPoints } })
  const { device, os } = page.documentElement.dataset
  expect(device ?? os).toBe(expected)
  if (device) expect(os).toBeUndefined()
})

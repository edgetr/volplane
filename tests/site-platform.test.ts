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

it('keeps a selectable address when sharing is denied and retires the error on cancellation', async () => {
  const page = document.implementation.createHTMLDocument()
  page.head.innerHTML = '<link href="https://example.invalid/flight.css">'
  page.body.innerHTML = '<button data-share hidden>Share link</button>'
  const button = page.querySelector('button')!
  let requests = 0
  let finish!: (error: unknown) => void
  const navigator = {
    userAgent: 'iPhone',
    share: () => new Promise((_resolve, reject) => { requests++; finish = reject })
  }
  runInNewContext(theme, { document: page, navigator })
  page.dispatchEvent(new Event('DOMContentLoaded'))
  button.click()
  button.click()
  expect(requests).toBe(1)
  finish(new Error('private diagnostic'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  const status = page.querySelector('[role=status]')!
  expect(status.textContent).toContain('volplane.me/download')
  expect(status.textContent).not.toContain('private diagnostic')
  button.click()
  finish(new DOMException('cancelled', 'AbortError'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(requests).toBe(2)
  expect(status.textContent).toBe('')
  expect(button.hasAttribute('aria-disabled')).toBe(false)
})

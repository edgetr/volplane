import { expect, it } from 'vitest'
import { runInNewContext } from 'node:vm'
import theme from '../site/theme.js?raw'
import home from '../site/home.js?raw'
import landingPage from '../site/index.html?raw'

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

function demo(hash = '') {
  const page = new DOMParser().parseFromString(landingPage, 'text/html')
  const events = new EventTarget()
  const location = { hash }
  const pushed: string[] = []
  for (const section of page.querySelectorAll('section')) section.scrollIntoView = () => {}
  runInNewContext(home, {
    document: page,
    matchMedia: () => ({ matches: true }),
    IntersectionObserver: class { observe() {} },
    addEventListener: events.addEventListener.bind(events),
    location,
    history: {
      pushState(_state: unknown, _title: string, next: string) {
        pushed.push(next)
        location.hash = next
      }
    },
    innerHeight: 800,
    setTimeout: () => {}
  })
  const navigate = (next: string) => {
    location.hash = next
    events.dispatchEvent(new Event('hashchange'))
  }
  return { page, pushed, navigate }
}

it('links demo tabs by click and keyboard, restores links and resets without writing more history', () => {
  const { page, pushed, navigate } = demo('#sorted')
  const tab = (name: string) => page.querySelector<HTMLButtonElement>(`[data-wf-tab="${name}"], [data-split-tab="${name}"]`)!
  const selected = (name: string) => tab(name).getAttribute('aria-selected')
  expect(selected('splits')).toBe('true')
  tab('ask').click()
  tab('ask').click()
  tab('other').click()
  tab('other').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
  expect(selected('waiting')).toBe('true')
  navigate('#inbox-other')
  expect(selected('other')).toBe('true')
  navigate('#splits')
  expect(selected('splits')).toBe('true')
  navigate('')
  expect(selected('priority')).toBe('true')
  expect(selected('ask')).toBe('true')
  expect(pushed).toEqual(['#ask', '#inbox-other', '#inbox-waiting'])
  expect(demo('#inbox-waiting').page.querySelector('[data-split-list="waiting"]')?.hasAttribute('hidden')).toBe(false)
})

it('keeps mailbox Undo separate from stopping a send in the demo', () => {
  const { page } = demo()
  const panel = page.querySelector<HTMLElement>('[data-wf-panel="undo"]')!
  const undo = panel.querySelector<HTMLButtonElement>('[data-undo-btn]')!
  page.querySelector<HTMLButtonElement>('[data-wf-tab="undo"]')!.click()
  page.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', bubbles: true }))
  expect(undo.disabled).toBe(false)
  undo.click()
  expect(undo.disabled).toBe(true)
  expect(panel.querySelector('.sending')?.classList.contains('undone')).toBe(true)
})

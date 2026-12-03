// Supplemental: synthetic messages in the shapes the owner's cache showed broken. No real mail.
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ANCHOR_KEEP, FrameAnchor, MessageBoundary, MessageCard } from '../src/renderer/Reader'
import { READER_SANDBOX, readerTemplate } from '../src/renderer/mail-document'
import type { Bridge, Message } from '../src/shared/contracts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const message: Message = {
  id: 'message',
  threadId: 'thread',
  from: 'Ada <ada@example.invalid>',
  to: 'owner@example.invalid',
  subject: 'Notes',
  date: 1,
  labels: [],
  text: '',
  html: '<p>Hello</p>',
  attachments: []
}
const file = (id: string, extra: Partial<Message['attachments'][number]> = {}) => ({
  id,
  filename: `${id}.png`,
  mimeType: 'image/png',
  size: 1000,
  contentId: null,
  available: true,
  ...extra
})
let observed: (() => void)[] = []
// The measuring window, for these checks: every image the measured document numbers counts as drawn
// unless it declares itself pixel-sized (the real window is checked in the desktop checks).
const measuring = (colors: unknown = null) =>
  vi.fn(async (input: { html: string }) => {
    const measured = new DOMParser().parseFromString(input.html, 'text/html')
    const images = new Set<number>()
    for (const img of measured.querySelectorAll('img[data-vp-image]'))
      if (!(Number(img.getAttribute('width') || 9) <= 2 || Number(img.getAttribute('height') || 9) <= 2)) images.add(Number(img.getAttribute('data-vp-image')))
    for (const element of measured.querySelectorAll('body [style]'))
      for (const match of (element.getAttribute('style') ?? '').matchAll(/image\.volplane\.invalid\/(\d+)/g)) images.add(Number(match[1]))
    return { height: 100, fit: 1, wide: false, scroll: false, images: [...images], trackers: [], partial: false, paints: [], colors }
  })
function mount(current: Message, bridge: Partial<Bridge> = {}) {
  observed = []
  // The frame's width, which jsdom doesn't lay out: what the reader measures at.
  if (!vi.isMockFunction(Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'clientWidth')?.get))
    vi.spyOn(HTMLIFrameElement.prototype, 'clientWidth', 'get').mockImplementation(() => 552)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        observed.push(callback)
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  const calls = {
    previewAttachment: vi.fn(async () => ({ kind: 'image' as const, mimeType: 'image/png' as const, content: 'iVBORw0KGgo=', width: 20, height: 10 })),
    bindReader: vi.fn(() => new Promise<never>(() => {})),
    measureMessage: vi.fn(() => new Promise<never>(() => {})),
    remoteImages: vi.fn(async () => ({ images: [] })),
    openInvite: vi.fn(async () => null),
    openLink: vi.fn(async () => null),
    ...bridge
  }
  window.volplane = {
    downloadAttachment: async () => ({ saved: false, filename: null }),
    releaseReader: async () => null,
    ...calls
  } as unknown as Bridge
  const card = (shown: Message, connected: boolean) => (
    <MessageCard
      message={shown}
      accountId="account"
      accountEmail="owner@example.invalid"
      dark={false}
      expanded
      active={false}
      onFocus={() => {}}
      onToggle={() => {}}
      connected={connected}
    />
  )
  const { rerender } = render(card(current, true))
  return { ...calls, rerender: (shown: Message, connected = true) => rerender(card(shown, connected)) }
}

it('shows images the body names inline only, whatever type they declare, past twelve of them', async () => {
  const inline = Array.from({ length: 14 }, (_, index) =>
    file(`i${index}`, { contentId: `img${index}`, mimeType: index ? 'image/png' : 'application/octet-stream' })
  )
  const calls = mount({
    ...message,
    html: inline.map((_, index) => `<img src="cid:img${index}">`).join('') + '<img src="named.jpg">',
    attachments: [...inline, file('named', { filename: 'named.jpg', mimeType: 'image/jpg' }), file('kept', { contentId: 'kept', filename: 'kept.pdf', mimeType: 'application/pdf' })]
  })
  await waitFor(() => expect(calls.previewAttachment).toHaveBeenCalledTimes(16))
  // Inline images aren't cards; a PDF the body doesn't name is.
  expect(screen.queryByRole('button', { name: 'Preview i0.png' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Preview named.jpg' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Preview kept.pdf' })).not.toBeNull()
  await waitFor(() =>
    expect(document.querySelector('iframe')?.getAttribute('srcdoc')?.match(/data:image\/png;base64,iVBORw0KGgo=/g)?.length).toBe(15)
  )
})

it('never binds a draft as a quote source, so it shows no quote error', async () => {
  const calls = mount({ ...message, labels: ['DRAFT'] })
  await act(async () => {})
  expect(calls.bindReader).not.toHaveBeenCalled()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('shows an invite above the body and opens it in the calendar app', async () => {
  const start = new Date(2026, 9, 30, 14, 0).getTime()
  const calls = mount({
    ...message,
    invite: {
      summary: 'Design review',
      start: { at: start },
      end: { at: start + 3600000 },
      location: 'Room 4',
      organizer: 'Deniz <deniz@example.invalid>',
      ics: 'BEGIN:VCALENDAR'
    }
  })
  expect(screen.getByText('Design review')).not.toBeNull()
  expect(screen.getByText('Room 4')).not.toBeNull()
  expect(screen.getByText('Deniz <deniz@example.invalid>')).not.toBeNull()
  expect(screen.getByText(/Oct 30/).textContent).toMatch(/2(:00)?\s*(PM)?\s*[–-]\s*3:00|14:00\s*[–-]\s*15:00/)
  fireEvent.click(screen.getByRole('button', { name: 'Open in Calendar' }))
  expect(calls.openInvite).toHaveBeenCalledWith({ accountId: 'account', threadId: 'thread', messageId: 'message' })
})

it('shows a forwarded message with its headers in its own frame, with its own images', async () => {
  mount({
    ...message,
    html: '<p>See below</p>',
    attachments: [
      file('2', { filename: 'Forwarded message.eml', mimeType: 'message/rfc822', size: 900 }),
      file('2.0.1', { contentId: 'image001' })
    ],
    forwarded: [
      {
        from: 'Ayşe <ayse@example.invalid>',
        to: 'owner@example.invalid',
        date: 'Mon, 19 Oct 2026 10:00:00 +0300',
        subject: 'Plan',
        text: '',
        html: '<p>Inner</p><img src="cid:image001">',
        attachments: ['2.0.1']
      }
    ]
  })
  const block = screen.getByRole('region', { name: 'Forwarded message' })
  expect(block.textContent).toContain('Ayşe <ayse@example.invalid>')
  expect(block.textContent).toContain('Plan')
  expect(document.querySelectorAll('iframe')).toHaveLength(2)
  await waitFor(() => expect(block.querySelector('iframe')?.getAttribute('srcdoc')).toContain('data:image/png;base64,iVBORw0KGgo='))
  // The .eml stays to download; the forward's inline image is no card.
  expect(screen.getByRole('button', { name: 'Preview Forwarded message.eml' })).not.toBeNull()
  expect(screen.queryByRole('button', { name: 'Preview 2.0.1.png' })).toBeNull()
})

it('shows a forwarded message’s invite in its block and opens that invite', async () => {
  const start = new Date(2026, 9, 30, 14, 0).getTime()
  const forward = (subject: string, invite?: Message['invite']) => ({
    from: 'Deniz <deniz@example.invalid>',
    to: 'owner@example.invalid',
    date: 'Mon, 19 Oct 2026 10:00:00 +0300',
    subject,
    text: 'Invite',
    html: '',
    attachments: [],
    ...(invite ? { invite } : {})
  })
  const calls = mount({
    ...message,
    forwarded: [forward('Plan'), forward('Review', { summary: 'Design review', start: { at: start }, ics: 'BEGIN:VCALENDAR' })]
  })
  const [plain, invited] = screen.getAllByRole('region', { name: 'Forwarded message' })
  expect(plain!.textContent).not.toContain('Open in Calendar')
  expect(invited!.textContent).toContain('Design review')
  // The message itself has no invite of its own.
  expect(screen.getAllByRole('button', { name: 'Open in Calendar' })).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: 'Open in Calendar' }))
  expect(calls.openInvite).toHaveBeenCalledWith({ accountId: 'account', threadId: 'thread', messageId: 'message', forwarded: 1 })
})

it('says when a message is encrypted or too large, and opens the large one in Gmail', () => {
  mount({ ...message, html: '', notice: 'encrypted', attachments: [file('smime', { filename: 'smime.p7m', mimeType: 'application/pkcs7-mime' })] })
  expect(screen.getByText("This message is encrypted and can't be read in Volplane.")).not.toBeNull()
  cleanup()
  const calls = mount({ ...message, notice: 'tooLarge' })
  fireEvent.click(screen.getByRole('button', { name: 'Open in Gmail' }))
  expect(calls.openLink).toHaveBeenCalledWith({
    url: 'https://mail.google.com/mail/?authuser=owner%40example.invalid#all/message'
  })
})

type Measured = { height: number; fit: number; wide: boolean; scroll: boolean; images: number[]; trackers: number[]; partial: boolean; paints: never[]; colors: null }
const sized = (height: number, fit = 1) => ({ height, fit, wide: false, scroll: false, images: [], trackers: [] as number[], partial: false, paints: [] as never[], colors: null })
// The reader's fit, as rules of its own layer at the start of the frame's sheet: the document's
// root carries no attribute for it.
const fitRules = (document: string) => /@layer vp[0-9a-f]+\{(html\{zoom:[^}]*\}(?:html(?: body)?\{[^}]*\})*)\}\/\*fit\*\//.exec(document)?.[1]
// A frame's document without the reader's marks (data-vp*), which both of its copies carry.
const unmarked = (document: string) => document.replace(/ data-vp(?:-quote|-image)?="[^"]*"/g, '')
it('measures at the frame’s own width, fits wide mail, and scrolls a body it cannot measure', async () => {
  let width = 552
  vi.spyOn(HTMLIFrameElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
  let answer: (value: Measured) => void = () => {}
  let fail: (error: Error) => void = () => {}
  const measureMessage = vi.fn(
    (_input: { html: string; width: number }) =>
      new Promise<Measured>((resolve, reject) => {
        answer = resolve
        fail = reject
      })
  )
  mount(message, { measureMessage })
  await waitFor(() => expect(measureMessage).toHaveBeenCalledTimes(1))
  expect(measureMessage.mock.calls[0]![0].width).toBe(552)
  const first = document.querySelector('iframe')!
  await act(async () => answer(sized(900, 0.75)))
  // A new document comes in a new frame: main blocks navigation within a loaded one.
  let frame = document.querySelector('iframe')!
  expect(frame).not.toBe(first)
  expect(frame.style.height).toBe('900px')
  expect(frame.getAttribute('srcdoc')).toContain('<html lang="en" data-vp="100000">')
  expect(fitRules(frame.getAttribute('srcdoc')!)).toBe('html{zoom:0.75!important}')
  // The frame narrows (a panel opened beside the reader): it is measured again at its new width.
  width = 400
  vi.useFakeTimers()
  act(() => observed.forEach((callback) => callback()))
  await act(async () => vi.advanceTimersByTime(200))
  vi.useRealTimers()
  expect(measureMessage.mock.calls[1]![0].width).toBe(400)
  await act(async () => fail(new Error('Measurement timed out')))
  frame = document.querySelector('iframe')!
  expect(frame.getAttribute('scrolling')).toBe('auto')
  expect(fitRules(frame.getAttribute('srcdoc')!)).toBe('html{zoom:1!important}html{overflow-x:auto!important;overflow-y:scroll!important}html body{overflow:visible!important}')
  // A frame of the height the measuring window lays such a body out in.
  expect(frame.style.height).toBe('640px')
})

it('scrolls a body taller than a frame may be, rather than cutting off its end', async () => {
  vi.spyOn(HTMLIFrameElement.prototype, 'clientWidth', 'get').mockImplementation(() => 552)
  // A ~10,000-line plain-text message: measured, but past the height cap.
  const measureMessage = vi.fn(async () => ({ ...sized(200000), scroll: true }))
  mount({ ...message, html: '', text: 'line\n'.repeat(10000) }, { measureMessage })
  await waitFor(() => expect(document.querySelector('iframe')!.getAttribute('scrolling')).toBe('auto'))
  const frame = document.querySelector('iframe')!
  expect(fitRules(frame.getAttribute('srcdoc')!)).toBe('html{zoom:1!important}html{overflow-x:auto!important;overflow-y:scroll!important}html body{overflow:visible!important}')
  expect(frame.style.height).toBe('640px')
})

it('measures a body that scrolls in its frame once, as laid out in it, and later passes start so (round 9, 2; round 10, 1)', async () => {
  let width = 552
  vi.spyOn(HTMLIFrameElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
  const measureMessage = vi.fn(async () => ({ ...sized(200000), scroll: true }))
  mount({ ...message, id: 'scrolling', html: '', text: 'line\n'.repeat(10000) }, { measureMessage })
  await waitFor(() => expect(measureMessage).toHaveBeenCalledTimes(1))
  await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 120))))
  // Main laid it out as it scrolls before reporting: no second pass.
  expect(measureMessage).toHaveBeenCalledTimes(1)
  width = 500
  vi.useFakeTimers()
  act(() => observed.forEach((callback) => callback()))
  await act(async () => vi.advanceTimersByTime(200))
  vi.useRealTimers()
  await waitFor(() => expect(measureMessage).toHaveBeenCalledTimes(2))
  expect((measureMessage.mock.calls as unknown as [{ width: number; scroll?: boolean }][]).map((call) => [call[0].width, !!call[0].scroll])).toEqual([
    [552, false],
    [500, true]
  ])
})

it('builds, measures and colours a body again when the screen’s density changes (round 10, 2)', async () => {
  const listeners: (() => void)[] = []
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: true, addEventListener: (_type: string, listener: () => void) => listeners.push(listener), removeEventListener: () => {} }))
  )
  vi.stubGlobal('devicePixelRatio', 1)
  const measureMessage = measuring()
  const html = '<div style="height:40px;background:image-set(url(https://cdn.example.invalid/one.png) 1x, url(https://cdn.example.invalid/two.png) 2x)">x</div>'
  mount({ ...message, id: 'density', html }, { measureMessage } as unknown as Partial<Bridge>)
  await waitFor(() => expect(measureMessage).toHaveBeenCalledTimes(1))

  // The window zoomed to 200% (or moved to a denser screen): the same width, a new density.
  vi.stubGlobal('devicePixelRatio', 2)
  await act(async () => listeners.forEach((listener) => listener()))
  await waitFor(() => expect(measureMessage).toHaveBeenCalledTimes(2))
  // (Which image-set candidate it then names is checked where the engine reads image-set().)
})

it('asks for and paints the image-set candidate of the screen’s density, both ways, as the density changes (round 15, 1)', async () => {
  const listeners: (() => void)[] = []
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: true, addEventListener: (_type: string, listener: () => void) => listeners.push(listener), removeEventListener: () => {} }))
  )
  vi.stubGlobal('devicePixelRatio', 1)
  const low = 'https://cdn.example.invalid/low.png'
  const high = 'https://cdn.example.invalid/high.png'
  const contents: Record<string, string> = { [low]: 'TE9XTE9X', [high]: 'SElHSEhJ' }
  const remoteImages = vi.fn(async (input: { urls: string[]; cached?: boolean }) => ({
    images: input.cached ? [] : input.urls.map((url) => ({ url, status: 'loaded', mimeType: 'image/png', content: contents[url], width: 600, height: 40 }))
  }))
  // The measuring window: the element whose style names a numbered image paints it.
  const measureMessage = vi.fn(async (input: { html: string }) => {
    const measured = new DOMParser().parseFromString(input.html, 'text/html')
    const element = [...measured.querySelectorAll('[data-vp][style]')].find((candidate) => /image\.volplane\.invalid\/\d+/.test(candidate.getAttribute('style') ?? ''))
    const number = Number(/image\.volplane\.invalid\/(\d+)/.exec(element?.getAttribute('style') ?? '')?.[1] ?? -1)
    return { ...sized(40), images: number < 0 ? [] : [number], paints: number < 0 ? [] : [{ id: Number(element!.getAttribute('data-vp')), layers: [number] }] }
  })
  const html = `<div style="--hero:image-set(url(${low}) 1x, url(${high}) 2x);height:40px;background-image:var(--hero)">x</div>`
  mount({ ...message, id: 'hero-density', html }, { remoteImages, measureMessage } as unknown as Partial<Bridge>)
  const frame = () => document.querySelector('iframe')!.getAttribute('srcdoc') ?? ''
  const asked = () => remoteImages.mock.calls.filter((call) => !call[0].cached).flatMap((call) => call[0].urls)
  await waitFor(() => expect(frame()).toContain(contents[low]))
  expect(asked()).toEqual([low])
  // Zoomed to 200% (or moved to a denser screen): the 2x candidate is asked for and painted.
  vi.stubGlobal('devicePixelRatio', 2)
  await act(async () => listeners.forEach((listener) => listener()))
  await waitFor(() => expect(frame()).toContain(contents[high]))
  expect(frame()).not.toContain(contents[low])
  expect(asked()).toEqual([low, high])
  // And back: the 1x candidate again, already loaded.
  vi.stubGlobal('devicePixelRatio', 1)
  await act(async () => listeners.forEach((listener) => listener()))
  await waitFor(() => expect(frame()).toContain(contents[low]))
  expect(frame()).not.toContain(contents[high])
})

it('keeps a card for every image the body names but cannot show', async () => {
  const sized = (id: string, size: number) => file(id, { contentId: id, size })
  // Too large to load into the body, past the body allowance, a failed preview, a preview that
  // isn't an image, and one that loads.
  const big = sized('big', 11000000)
  const budget = ['b1', 'b2', 'b3', 'b4', 'b5'].map((id) => sized(id, 9000000))
  const parts = [big, ...budget, sized('broken', 1000), sized('odd', 1000), sized('ok', 1000)]
  const calls = mount(
    { ...message, html: parts.map((part) => `<img src="cid:${part.id}" alt="${part.id}">`).join(''), attachments: parts },
    {
      previewAttachment: vi.fn(async ({ attachmentId }: { attachmentId: string }) => {
        if (attachmentId === 'broken') throw new Error('Gmail is unavailable')
        if (attachmentId === 'odd') return { kind: 'unavailable' as const, content: 'Preview unavailable.' }
        return { kind: 'image' as const, mimeType: 'image/png' as const, content: 'iVBORw0KGgo=', width: 20, height: 10 }
      })
    }
  )
  await waitFor(() => expect(calls.previewAttachment).toHaveBeenCalledTimes(7))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Preview broken.png' })).not.toBeNull())
  const cards = () => screen.queryAllByRole('button', { name: /^Preview / }).map((button) => button.getAttribute('aria-label'))
  await waitFor(() =>
    expect(cards()).toEqual(['Preview big.png', 'Preview b5.png', 'Preview broken.png', 'Preview odd.png'])
  )
  expect(screen.getByRole('button', { name: 'Download big.png' })).not.toBeNull()
  expect(calls.previewAttachment).not.toHaveBeenCalledWith(expect.objectContaining({ attachmentId: 'big' }))
})

it('loads a video’s poster the body names and shows it inline', async () => {
  const calls = mount({
    ...message,
    html: '<video src="https://cdn.example.invalid/clip.mp4" poster="cid:poster">Your mail app can’t play video.</video>',
    attachments: [file('poster', { contentId: 'poster', filename: 'poster.jpg', mimeType: 'image/jpeg' })]
  })
  await waitFor(() =>
    expect(calls.previewAttachment).toHaveBeenCalledWith(expect.objectContaining({ attachmentId: 'poster' }))
  )
  // The poster holds its size as a blank stand-in, painted from the frame's head.
  await waitFor(() =>
    expect(unmarked(document.querySelector('iframe')?.getAttribute('srcdoc') ?? '')).toMatch(
      /<a href="https:\/\/cdn\.example\.invalid\/clip\.mp4" target="_blank" rel="noopener noreferrer" title="[^"]+"><img src="data:image\/svg\+xml,[^"]+" alt="Video"><\/a>/
    )
  )
  expect(document.querySelector('iframe')?.getAttribute('srcdoc')).toContain('{content:url(data:image/png;base64,iVBORw0KGgo=)!important;}')
  expect(screen.queryByRole('button', { name: 'Preview poster.jpg' })).toBeNull()
})

it('keeps the card of a body image whose bytes only start like an image, and leaves it out of the body', async () => {
  // An 8-byte PNG signature: main calls it an image by its signature, but nothing decodes it.
  const signature = 'iVBORw0KGgo='
  const gif = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
  vi.spyOn(HTMLImageElement.prototype, 'decode').mockImplementation(function (this: HTMLImageElement) {
    return this.src.endsWith(signature) ? Promise.reject(new DOMException('Undecodable', 'EncodingError')) : Promise.resolve()
  })
  const parts = [file('broken', { contentId: 'broken' }), file('ok', { contentId: 'ok', filename: 'ok.gif', mimeType: 'image/gif' })]
  const calls = mount(
    { ...message, html: '<p>Chart below</p><img src="cid:broken" alt="Chart"><img src="cid:ok" alt="Logo">', attachments: parts },
    {
      previewAttachment: vi.fn(async ({ attachmentId }: { attachmentId: string }) =>
        attachmentId === 'broken'
          ? { kind: 'image' as const, mimeType: 'image/png' as const, content: signature, width: 20, height: 10 }
          : { kind: 'image' as const, mimeType: 'image/gif' as const, content: gif, width: 1, height: 1 }
      )
    }
  )
  await waitFor(() => expect(calls.previewAttachment).toHaveBeenCalledTimes(2))
  const cards = () => screen.queryAllByRole('button', { name: /^Preview / }).map((button) => button.getAttribute('aria-label'))
  await waitFor(() => expect(cards()).toEqual(['Preview broken.png']))
  expect(screen.getByRole('button', { name: 'Download broken.png' })).not.toBeNull()
  await waitFor(() => expect(document.querySelector('iframe')?.getAttribute('srcdoc')).toContain(`data:image/gif;base64,${gif}`))
  const srcdoc = document.querySelector('iframe')!.getAttribute('srcdoc')!
  expect(srcdoc).not.toContain(signature)
  expect(srcdoc).toContain('Chart')
})

it('shows a body that is only a video or audio, with no fallback text, beside its files', async () => {
  const poster = file('poster', { contentId: 'poster', filename: 'poster.jpg', mimeType: 'image/jpeg' })
  mount({ ...message, text: '', html: '<video src="https://example.invalid/a.mp4" poster="cid:poster"></video>', attachments: [poster] })
  await waitFor(() =>
    expect(unmarked(document.querySelector('iframe')?.getAttribute('srcdoc') ?? '')).toMatch(
      /<a href="https:\/\/example\.invalid\/a\.mp4" target="_blank" rel="noopener noreferrer" title="[^"]+"><img src="data:image\/svg\+xml,[^"]+" alt="Video"><\/a>/
    )
  )
  cleanup()
  const notes = file('notes', { filename: 'notes.pdf', mimeType: 'application/pdf' })
  mount({ ...message, text: '', html: '<audio src="https://example.invalid/a.mp3"></audio>', attachments: [notes] })
  await waitFor(() =>
    expect(unmarked(document.querySelector('iframe')?.getAttribute('srcdoc') ?? '')).toContain(
      '<a href="https://example.invalid/a.mp3" target="_blank" rel="noopener noreferrer" title="https://example.invalid/a.mp3">Open audio</a>'
    )
  )
  cleanup()
  // A body with nothing to show (a style sheet, spaces, a video with neither source nor poster)
  // gives way to its files.
  mount({ ...message, text: '', html: '<style>p{margin:0}</style>&nbsp;<video></video>', attachments: [notes] })
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Preview notes.pdf' })).not.toBeNull())
  expect(document.querySelector('iframe')).toBeNull()
})

it('shows a body image whose load failed once it loads on a retry, and resets with the message', async () => {
  const gif = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
  let offline = true
  const shown = { ...message, html: '<p>Chart</p><img src="cid:chart" alt="Chart">', attachments: [file('chart', { contentId: 'chart', filename: 'chart.gif', mimeType: 'image/gif' })] }
  const calls = mount(shown, {
    previewAttachment: vi.fn(async () => {
      if (offline) throw new Error('Offline')
      return { kind: 'image' as const, mimeType: 'image/gif' as const, content: gif, width: 1, height: 1 }
    })
  })
  const srcdoc = () => document.querySelector('iframe')?.getAttribute('srcdoc') ?? ''
  // The failed load leaves its card, and the body its alt text.
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Preview chart.gif' })).not.toBeNull())
  expect(srcdoc()).not.toContain(gif)
  // Offline, then back: the retry succeeds, the image is in the body and its card goes.
  offline = false
  calls.rerender(shown, false)
  calls.rerender(shown, true)
  await waitFor(() => expect(srcdoc()).toContain(`data:image/gif;base64,${gif}`))
  expect(calls.previewAttachment).toHaveBeenCalledTimes(2)
  expect(screen.queryByRole('button', { name: 'Preview chart.gif' })).toBeNull()
  // Another message with the same part id starts clean: no earlier failure or image carries over.
  offline = true
  calls.rerender({ ...shown, id: 'other' })
  await waitFor(() => expect(calls.previewAttachment).toHaveBeenCalledTimes(3))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Preview chart.gif' })).not.toBeNull())
  expect(srcdoc()).not.toContain(gif)
  offline = false
  calls.rerender({ ...shown, id: 'other' }, false)
  calls.rerender({ ...shown, id: 'other' }, true)
  await waitFor(() => expect(srcdoc()).toContain(`data:image/gif;base64,${gif}`))
  expect(screen.queryByRole('button', { name: 'Preview chart.gif' })).toBeNull()
})

it('shows a body image whose load failed once its explicit preview succeeds; one that doesn’t decode keeps its card', async () => {
  const gif = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
  // An 8-byte PNG signature: an image by its signature that nothing decodes.
  const signature = 'iVBORw0KGgo='
  vi.spyOn(HTMLImageElement.prototype, 'decode').mockImplementation(function (this: HTMLImageElement) {
    return this.src.endsWith(signature) ? Promise.reject(new DOMException('Undecodable', 'EncodingError')) : Promise.resolve()
  })
  let failing = true
  const chart = file('chart', { contentId: 'chart', filename: 'chart.gif', mimeType: 'image/gif' })
  // Too large to load into the body by itself: only an explicit preview reads it.
  const scan = file('scan', { contentId: 'scan', size: 11000000 })
  const calls = mount(
    { ...message, html: '<p>Chart</p><img src="cid:chart" alt="Chart"><img src="cid:scan" alt="Scan">', attachments: [chart, scan] },
    {
      previewAttachment: vi.fn(async ({ attachmentId }: { attachmentId: string }) => {
        if (attachmentId === 'scan') return { kind: 'image' as const, mimeType: 'image/png' as const, content: signature, width: 20, height: 10 }
        if (failing) {
          failing = false
          throw new Error('Gmail is unavailable')
        }
        return { kind: 'image' as const, mimeType: 'image/gif' as const, content: gif, width: 1, height: 1 }
      })
    }
  )
  const srcdoc = () => document.querySelector('iframe')?.getAttribute('srcdoc') ?? ''
  const cards = () => screen.queryAllByRole('button', { name: /^Preview / }).map((button) => button.getAttribute('aria-label'))
  // The automatic load fails: the chart keeps its card and the body its alt text.
  await waitFor(() => expect(cards()).toEqual(['Preview chart.gif', 'Preview scan.png']))
  expect(calls.previewAttachment).toHaveBeenCalledTimes(1)
  expect(srcdoc()).not.toContain(gif)
  // Previewing it succeeds: the body shows it and its card goes.
  fireEvent.click(screen.getByRole('button', { name: 'Preview chart.gif' }))
  await waitFor(() => expect(srcdoc()).toContain(`data:image/gif;base64,${gif}`))
  fireEvent.click(screen.getByRole('button', { name: 'Close preview' }))
  await waitFor(() => expect(cards()).toEqual(['Preview scan.png']))
  // Previewing bytes that don't decode keeps the card and leaves them out of the body.
  fireEvent.click(screen.getByRole('button', { name: 'Preview scan.png' }))
  await waitFor(() => expect(screen.getByRole('dialog', { name: 'scan.png' })).not.toBeNull())
  fireEvent.click(screen.getByRole('button', { name: 'Close preview' }))
  await waitFor(() => expect(cards()).toEqual(['Preview scan.png']))
  expect(srcdoc()).not.toContain(signature)
})

it('leaves another message’s failed image as it is when an earlier explicit preview finishes after the switch', async () => {
  const gif = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
  let release = () => {}
  const decoding = new Promise<void>((resolve) => (release = resolve))
  vi.spyOn(HTMLImageElement.prototype, 'decode').mockImplementation(() => decoding)
  let call = 0
  const shown = { ...message, html: '<img src="cid:chart" alt="Chart">', attachments: [file('chart', { contentId: 'chart', filename: 'chart.gif', mimeType: 'image/gif' })] }
  // Every automatic load fails; the explicit preview (the second call) succeeds.
  const calls = mount(shown, {
    previewAttachment: vi.fn(async () => {
      if (++call !== 2) throw new Error('Gmail is unavailable')
      return { kind: 'image' as const, mimeType: 'image/gif' as const, content: gif, width: 1, height: 1 }
    })
  })
  const srcdoc = () => document.querySelector('iframe')?.getAttribute('srcdoc') ?? ''
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Preview chart.gif' })).not.toBeNull())
  fireEvent.click(screen.getByRole('button', { name: 'Preview chart.gif' }))
  await waitFor(() => expect(calls.previewAttachment).toHaveBeenCalledTimes(2))
  // Another message with the same part id opens while the image is still decoding; its own load fails.
  calls.rerender({ ...shown, id: 'other' })
  await waitFor(() => expect(calls.previewAttachment).toHaveBeenCalledTimes(3))
  await act(async () => release())
  await act(async () => {})
  expect(screen.queryByRole('button', { name: 'Preview chart.gif' })).not.toBeNull()
  expect(srcdoc()).not.toContain(gif)
})

it('loads at most 100 images into a body; the rest keep their cards', async () => {
  const inline = Array.from({ length: 105 }, (_, index) => file(`i${index}`, { contentId: `img${index}` }))
  const calls = mount({ ...message, html: inline.map((_, index) => `<img src="cid:img${index}">`).join(''), attachments: inline })
  await waitFor(() => expect(calls.previewAttachment).toHaveBeenCalledTimes(100))
  await waitFor(() =>
    expect(screen.queryAllByRole('button', { name: /^Preview / }).map((button) => button.getAttribute('aria-label'))).toEqual(
      ['i100', 'i101', 'i102', 'i103', 'i104'].map((id) => `Preview ${id}.png`)
    )
  )
  await act(async () => {})
  expect(calls.previewAttachment).toHaveBeenCalledTimes(100)
})

it('asks main for the remote images it shows, places them once they load, and asks again online', async () => {
  const png = 'iVBORw0KGgo='
  // Main's cache holds nothing yet; the first fetch loads the hero and finds later.png offline.
  let fetches = 0
  const remoteImages = vi.fn(async (input: { urls: string[]; cached?: boolean }) => {
    if (input.cached) return { images: [] }
    const answers = {
      'https://cdn.example.invalid/hero.png': { url: 'https://cdn.example.invalid/hero.png', status: 'loaded', mimeType: 'image/png', content: png, width: 600, height: 200 },
      'https://cdn.example.invalid/later.png': fetches++
        ? { url: 'https://cdn.example.invalid/later.png', status: 'loaded', mimeType: 'image/png', content: png, width: 20, height: 20 }
        : { url: 'https://cdn.example.invalid/later.png', status: 'failed', retry: true }
    } as Record<string, unknown>
    return { images: input.urls.map((url) => answers[url] ?? { url, status: 'blocked' }) }
  })
  const html =
    '<p>Hi</p><img src="https://cdn.example.invalid/hero.png" width="600" height="200" alt="Hero"><img src="https://t.example.invalid/open.gif" width="1" height="1"><img src="https://cdn.example.invalid/later.png" alt="Later">' +
    '<div class="gmail_quote"><div class="gmail_attr">On Mon, Oct 19, 2026 at 10:00 Bo &lt;b@x.invalid&gt; wrote:</div><blockquote class="gmail_quote"><img src="https://cdn.example.invalid/quoted.png" alt="Q">old</blockquote></div>'
  const calls = mount({ ...message, html }, { remoteImages, measureMessage: measuring() } as unknown as Partial<Bridge>)
  const frame = () => unmarked(document.querySelector('iframe')?.getAttribute('srcdoc') ?? '')
  // Before main answers, the hero keeps its space (blank, of its shape) and no alt text flashes.
  expect(frame()).toMatch(/<img src="data:image\/svg\+xml,[^"]+" width="600" height="200" alt="Hero">/)
  expect(frame()).not.toContain('>Hero')
  // Loaded, it is painted from the frame's head over its stand-in.
  await waitFor(() => expect(frame()).toContain(`{content:url(data:image/png;base64,${png})!important;}`))
  // First what main's cache holds, with no request: everything the shown body names.
  expect(remoteImages.mock.calls[0]![0]).toEqual({
    accountId: 'account',
    threadId: 'thread',
    messageId: 'message',
    urls: ['https://cdn.example.invalid/hero.png', 'https://t.example.invalid/open.gif', 'https://cdn.example.invalid/later.png'],
    cached: true
  })
  // Then only what the measuring window found drawn: the folded quote's image isn't asked for.
  expect(remoteImages).toHaveBeenCalledWith({
    accountId: 'account',
    threadId: 'thread',
    messageId: 'message',
    // The 1×1 pixel is never fetched.
    urls: ['https://cdn.example.invalid/hero.png', 'https://cdn.example.invalid/later.png']
  })
  expect(frame()).not.toContain('open.gif')
  expect(frame()).toContain('Later')
  // The frame is bound once for the message, not again for each document images make.
  expect(calls.bindReader).toHaveBeenCalledTimes(1)
  // Back online, it asks again for what may still load, and what loaded now shows.
  await act(async () => void window.dispatchEvent(new Event('online')))
  await waitFor(() => expect(frame().match(new RegExp(`content:url\\(data:image/png;base64,${png}\\)`, 'g'))).toHaveLength(2))
  expect(remoteImages.mock.calls.at(-1)![0].urls).toEqual(['https://cdn.example.invalid/later.png'])
  // Showing the quote asks for its image too.
  fireEvent.click(screen.getByRole('button', { name: 'Show quoted text' }))
  await waitFor(() => expect(remoteImages.mock.calls.at(-1)![0].urls).toContain('https://cdn.example.invalid/quoted.png'))
})

it('paints the images main’s cache holds before measuring answers, and a reopened body at once', async () => {
  const png = 'iVBORw0KGgo='
  const url = 'https://cdn.example.invalid/again.png'
  const remoteImages = vi.fn(async (input: { urls: string[]; cached?: boolean }) => ({
    images: input.cached ? [{ url, status: 'loaded', mimeType: 'image/png', content: png, width: 600, height: 200 }] : []
  }))
  let answer: (value: unknown) => void = () => {}
  const measureMessage = vi.fn(() => new Promise((resolve) => (answer = resolve)))
  const reopened = { ...message, id: 'again', html: `<p>Again</p><img src="${url}" width="600" height="200" alt="Again">` }
  mount(reopened, { remoteImages, measureMessage } as Partial<Bridge>)
  const frame = () => document.querySelector('iframe')!
  const painted = `{content:url(data:image/png;base64,${png})!important;}`
  // Cached, it paints before measuring answers, and nothing is fetched.
  await waitFor(() => expect(frame().getAttribute('srcdoc')).toContain(painted))
  expect(measureMessage).toHaveBeenCalledTimes(1)
  expect(remoteImages).toHaveBeenCalledTimes(1)
  expect(remoteImages.mock.calls[0]![0]).toMatchObject({ urls: [url], cached: true })
  await act(async () => answer({ ...sized(240), images: [0] }))
  await waitFor(() => expect(frame().style.height).toBe('240px'))
  // The image measuring found drawn has its answer already: nothing more is asked; measuring is
  // told its natural size once.
  await waitFor(() => expect(measureMessage).toHaveBeenCalledTimes(2))
  expect((measureMessage.mock.calls[1] as unknown as [{ sizes: unknown }])[0].sizes).toEqual([[0, 600, 200]])
  await act(async () => answer({ ...sized(240), images: [0] }))
  await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 120))))
  expect(remoteImages).toHaveBeenCalledTimes(1)
  expect(measureMessage).toHaveBeenCalledTimes(2)
  // Reopened, it shows from what it was shown with on its first render: painted, laid out, with
  // nothing asked or measured again.
  cleanup()
  mount(reopened, { remoteImages, measureMessage } as Partial<Bridge>)
  expect(frame().getAttribute('srcdoc')).toContain(painted)
  expect(frame().style.height).toBe('240px')
  await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 120))))
  expect(remoteImages).toHaveBeenCalledTimes(1)
  expect(measureMessage).toHaveBeenCalledTimes(2)
})

it('stops showing, in that body alone, a background that paints 2×2 or less at its own size, and never asks for it again (round 6, 1)', async () => {
  const png = 'iVBORw0KGgo='
  const url = 'https://cdn.example.invalid/logo.png'
  type Asked = { urls: string[]; cached?: boolean }
  const remoteImages = vi.fn(async (input: Asked) => ({
    images: input.cached ? [] : input.urls.map((asked) => ({ url: asked, status: 'loaded', mimeType: 'image/png', content: png, width: 100, height: 100 }))
  }))
  // A sender's body that places the image off its box: before it loads its painting area is shown,
  // so it counts; told its size, it paints nothing there.
  const measureMessage = vi.fn(async (input: { sizes?: [number, number, number][]; html: string }) => {
    const off = /400px/.test(input.html)
    return { ...sized(100), images: off && input.sizes?.length ? [] : [0], trackers: off && input.sizes?.length ? [0] : [], paints: [{ id: 1, layers: [0] }] }
  })
  mount({ ...message, id: 'spacer', html: `<div style="height:300px;background:url(${url}) 400px 0 no-repeat">x</div>` }, { remoteImages, measureMessage } as unknown as Partial<Bridge>)
  const frame = () => document.querySelector('iframe')!.getAttribute('srcdoc') ?? ''
  await waitFor(() => expect(measureMessage.mock.calls.some((call) => JSON.stringify(call[0].sizes) === JSON.stringify([[0, 100, 100]]))).toBe(true))
  await waitFor(() => expect(frame()).not.toContain(`base64,${png}`))
  await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 150))))
  // Fetched once; asked for no more, and nothing is reported to main as a tracker for every message.
  expect(remoteImages.mock.calls.filter((call) => !call[0].cached)).toHaveLength(1)
  for (const call of remoteImages.mock.calls) expect(Object.keys(call[0]).sort()).toEqual(['accountId', 'messageId', 'threadId', 'urls', ...(call[0].cached ? ['cached'] : [])].sort())
  expect(frame()).not.toContain(`base64,${png}`)
  // Another message naming the same image shows it.
  cleanup()
  mount({ ...message, id: 'logo', html: `<div style="height:300px;background:url(${url}) no-repeat">y</div>` }, { remoteImages, measureMessage } as unknown as Partial<Bridge>)
  await waitFor(() => expect(frame()).toContain(`background-image:url(data:image/png;base64,${png})!important`))
})

it('asks for a style image only once measuring finds it drawn, so a folded quote’s waits', async () => {
  const remoteImages = vi.fn(async () => ({ images: [] }))
  const html =
    '<p>Hi</p><img src="https://cdn.example.invalid/hero.png" width="600" height="200" alt="Hero">' +
    '<div class="gmail_quote"><div class="gmail_attr">On Mon, Oct 19, 2026 at 10:00 Bo &lt;b@x.invalid&gt; wrote:</div><blockquote class="gmail_quote"><div class="banner" style="background-image:url(https://cdn.example.invalid/quoted-bg.png)">old</div></blockquote></div>'
  const measureMessage = measuring()
  mount({ ...message, html }, { remoteImages, measureMessage } as Partial<Bridge>)
  await waitFor(() => expect(remoteImages).toHaveBeenCalled())
  const fetched = () => (remoteImages.mock.calls as unknown as [{ urls: string[]; cached?: boolean }][]).filter((call) => !call[0].cached).map((call) => call[0].urls)
  await waitFor(() => expect(fetched()).toEqual([['https://cdn.example.invalid/hero.png']]))
  // What is measured is what shows: the folded quote isn't in it.
  expect(measureMessage.mock.calls[0]![0].html).not.toContain('>old<')
  fireEvent.click(screen.getByRole('button', { name: 'Show quoted text' }))
  // The quote's style image is asked for once drawn (with the hero, which main never answered).
  await waitFor(() => expect(fetched().at(-1)).toEqual(['https://cdn.example.invalid/hero.png', 'https://cdn.example.invalid/quoted-bg.png']))
})

it('frames mail in the dark theme on the card itself, in a dark scheme, with the colours measuring computed', async () => {
  mount({ ...message, html: '<table width="600" bgcolor="#ffffff"><tr><td>Receipt</td></tr></table>' })
  cleanup()
  observed = []
  vi.spyOn(HTMLIFrameElement.prototype, 'clientWidth', 'get').mockImplementation(() => 552)
  let answer: (value: unknown) => void = () => {}
  const measureMessage = vi.fn(() => new Promise((resolve) => (answer = resolve)))
  window.volplane = {
    bindReader: () => new Promise<never>(() => {}),
    measureMessage,
    releaseReader: async () => null
  } as unknown as Bridge
  render(
    <MessageCard
      message={{ ...message, html: '<table width="600" bgcolor="#ffffff"><tr><td>Receipt</td></tr></table>' }}
      accountId="account"
      accountEmail="owner@example.invalid"
      dark
      expanded
      active={false}
      onFocus={() => {}}
      onToggle={() => {}}
      connected
    />
  )
  let frame = document.querySelector('iframe')!
  expect(frame.className).toBe('mail-body')
  expect(frame.style.colorScheme).toBe('dark')
  // Until measuring returns, plain mail's colours, statically: no white page.
  expect(frame.dataset.mode).toBe('plain')
  expect(frame.getAttribute('srcdoc')).not.toContain('bgcolor="#ffffff"')
  // Measured once, in the dark theme, for its colours, its images and its height together, with
  // what its markup declares.
  await waitFor(() => expect(measureMessage).toHaveBeenCalled())
  expect((measureMessage.mock.calls[0] as unknown as [Record<string, unknown>])[0]).toMatchObject({ dark: true, colors: true, declared: { scheme: false, media: false, mediaBackground: false } })
  const measured = (measureMessage.mock.calls[0] as unknown as [{ html: string }])[0].html
  expect(measured).toContain('bgcolor="#ffffff"')
  await act(async () =>
    answer({ ...sized(80), colors: { mode: 'designed', groups: [{ ids: [1], background: '#20242b' }, { ids: [4], color: '#eceef4' }], darkened: [] } })
  )
  frame = document.querySelector('iframe')!
  expect(frame.dataset.mode).toBe('designed')
  expect(frame.style.height).toBe('80px')
  // The frame shows the measured body as it is, its colours rules of the head.
  const shown = frame.getAttribute('srcdoc')!
  expect(shown.slice(shown.indexOf('<body'))).toBe(measured.slice(measured.indexOf('<body')))
  expect(unmarked(shown)).toContain('<table width="600" bgcolor="#ffffff"><tbody><tr><td>Receipt</td></tr></tbody></table>')
  expect(shown).toContain('[data-vp="1"]:not(#vp-x):not(#vp-x):not(#vp-x){background-color:#20242b!important}')
  expect(shown).toContain('[data-vp="4"]:not(#vp-x):not(#vp-x):not(#vp-x){color:#eceef4!important;-webkit-text-fill-color:#eceef4!important}')
  // Applying the colours changes nothing measured: no second pass.
  await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 120))))
  expect(measureMessage).toHaveBeenCalledTimes(1)
})

it('keeps cards for body images past 150 megapixels in all, whatever their bytes', async () => {
  const parts = Array.from({ length: 8 }, (_, index) => file(`p${index}`, { contentId: `p${index}` }))
  const calls = mount(
    { ...message, html: parts.map((_, index) => `<img src="cid:p${index}">`).join(''), attachments: parts },
    {
      previewAttachment: vi.fn(async () => ({ kind: 'image' as const, mimeType: 'image/png' as const, content: 'iVBORw0KGgo=', width: 6000, height: 5000 }))
    } as Partial<Bridge>
  )
  await waitFor(() => expect(calls.previewAttachment).toHaveBeenCalledTimes(8))
  await waitFor(() => expect(screen.getAllByRole('button', { name: /^Preview p\d\.png$/ })).toHaveLength(3))
  expect(document.querySelector('iframe')?.getAttribute('srcdoc')?.match(/data:image\/png;base64,iVBORw0KGgo=/g)).toHaveLength(5)
})

it('never asks main for an image a part of the message carries, whatever URL names it', async () => {
  const logo = file('logo', { contentLocation: 'https://cdn.example.invalid/logo.png' })
  const remoteImages = vi.fn(async () => ({ images: [] }))
  // The part's preview never finishes: the frame keeps its space, and nothing remote is asked.
  mount(
    {
      ...message,
      html: '<img src="https://cdn.example.invalid/logo.png" alt="Logo" width="120" height="40"><img src="https://cdn.example.invalid/hero.png" alt="Hero">',
      attachments: [logo]
    },
    { remoteImages, measureMessage: measuring(), previewAttachment: vi.fn(() => new Promise<never>(() => {})) } as Partial<Bridge>
  )
  await waitFor(() => expect(remoteImages).toHaveBeenCalled())
  for (const call of remoteImages.mock.calls as unknown as [{ urls: string[] }][])
    expect(call[0].urls).toEqual(['https://cdn.example.invalid/hero.png'])
  const frame = document.querySelector('iframe')?.getAttribute('srcdoc') ?? ''
  expect(unmarked(frame)).toMatch(/<img src="data:image\/gif;base64,[^"]+" alt="Logo" width="120" height="40">/)
})

it('shows a line and the message’s plain text where its body fails to render, never blanking the window', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const Broken = (): never => {
    throw new RangeError('Maximum call stack size exceeded')
  }
  render(
    <MessageBoundary text={'Plain <b>text</b>'}>
      <Broken />
    </MessageBoundary>
  )
  expect(screen.getByText('This message couldn’t be displayed.')).not.toBeNull()
  expect(document.querySelector('.message-failed-text')?.textContent).toBe('Plain <b>text</b>')
  expect(document.querySelector('b')).toBeNull()
  cleanup()
  // A message card whose body can't be made at all (every parse fails) shows the same in its place.
  vi.spyOn(DOMParser.prototype, 'parseFromString').mockImplementation(() => {
    throw new RangeError('Maximum call stack size exceeded')
  })
  mount({ ...message, html: '<p>A body made for the first time</p>', text: 'The plain part' })
  await act(async () => {})
  expect(screen.getByText('This message couldn’t be displayed.')).not.toBeNull()
  expect(document.querySelector('.message-failed-text')?.textContent).toBe('The plain part')
})

it('lets a body far off screen give up its frame after a while, keeping its height, and draws it again near view', async () => {
  let report: (visible: boolean) => void = () => {}
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        report = (visible) => callback([{ isIntersecting: visible }])
      }
      observe() {}
      disconnect() {}
    }
  )
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    mount(message, { measureMessage: measuring() as unknown as Bridge['measureMessage'] })
    await waitFor(() => expect(document.querySelector('iframe.mail-body')).toBeTruthy())
    await waitFor(() => expect(document.querySelector<HTMLIFrameElement>('iframe.mail-body')!.style.height).toBe('100px'))
    act(() => report(false))
    // Scrolled away for a moment: the frame stays.
    await act(async () => vi.advanceTimersByTime(5000))
    expect(document.querySelector('iframe.mail-body')).toBeTruthy()
    act(() => report(true))
    act(() => report(false))
    await act(async () => vi.advanceTimersByTime(10000))
    expect(document.querySelector('iframe.mail-body')).toBeNull()
    expect(document.querySelector<HTMLElement>('.mail-body[data-released]')!.style.height).toBe('100px')
    act(() => report(true))
    expect(document.querySelector('iframe.mail-body')).toBeTruthy()
  } finally {
    vi.useRealTimers()
  }
})

it('keeps one empty frame sandboxed as mail is while message frames are drawn and a minute after, so they share one process (FrameAnchor)', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    // Whatever earlier checks in this file drew has long gone.
    await act(async () => vi.advanceTimersByTime(ANCHOR_KEEP))
    const { rerender } = render(<FrameAnchor />)
    // No message frame yet: no anchor, and no process kept for one.
    expect(document.querySelector('iframe.frame-anchor')).toBeNull()
    const card = (shown: boolean) => (
      <>
        <FrameAnchor />
        {shown && (
          <MessageCard
            message={{ ...message, id: 'anchored' }}
            accountId="account"
            accountEmail="owner@example.invalid"
            dark={false}
            expanded
            active={false}
            onFocus={() => {}}
            onToggle={() => {}}
            connected
          />
        )}
      </>
    )
    window.volplane = { bindReader: () => new Promise<never>(() => {}), measureMessage: () => new Promise<never>(() => {}), remoteImages: async () => ({ images: [] }), releaseReader: async () => null } as unknown as Bridge
    rerender(card(true))
    await waitFor(() => expect(document.querySelector('iframe.frame-anchor')).toBeTruthy())
    const anchor = document.querySelector('iframe.frame-anchor')!
    expect(anchor.getAttribute('sandbox')).toBe(READER_SANDBOX)
    expect(anchor.hasAttribute('hidden')).toBe(true)
    expect(anchor.getAttribute('tabindex')).toBe('-1')
    // No name: main's reader bindings and keys never take it for a message.
    expect(anchor.getAttribute('name')).toBeNull()
    // It loads nothing, under a deny-all policy.
    const document_ = anchor.getAttribute('srcdoc')!
    expect(document_).toContain(`content="default-src 'none'"`)
    expect(document_).not.toMatch(/<(img|script|link|style)|url\(/i)
    // The message goes (another view): the anchor, and its process, stay a minute, the same frame.
    rerender(card(false))
    await act(async () => vi.advanceTimersByTime(ANCHOR_KEEP - 1000))
    expect(document.querySelector('iframe.frame-anchor')).toBe(anchor)
    // A message within that minute keeps it on.
    rerender(card(true))
    rerender(card(false))
    await act(async () => vi.advanceTimersByTime(ANCHOR_KEEP - 1000))
    expect(document.querySelector('iframe.frame-anchor')).toBe(anchor)
    await act(async () => vi.advanceTimersByTime(2000))
    expect(document.querySelector('iframe.frame-anchor')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('measures a released body at the width it comes back at, and again once its frame is drawn again (review P2)', async () => {
  let report: (visible: boolean) => void = () => {}
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        report = (visible) => callback([{ isIntersecting: visible }])
      }
      observe() {}
      disconnect() {}
    }
  )
  let width = 552
  const measureMessage = vi.fn(async (input: { width: number }) => sized(input.width === 552 ? 100 : 300))
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    mount({ ...message, id: 'released-width' }, { measureMessage } as unknown as Partial<Bridge>)
    // The frame and the stand-in that keeps its place while released are the same box (after
    // mount, whose own width stands in for the frame's).
    for (const prototype of [HTMLElement.prototype, HTMLIFrameElement.prototype])
      vi.spyOn(prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
        return this.classList.contains('mail-body') ? width : 0
      })
    await waitFor(() => expect(document.querySelector<HTMLIFrameElement>('iframe.mail-body')!.style.height).toBe('100px'))
    act(() => report(false))
    await act(async () => vi.advanceTimersByTime(10000))
    expect(document.querySelector('iframe.mail-body')).toBeNull()
    // The reader narrows while the frame is released: measured at the new width meanwhile.
    width = 400
    act(() => observed.forEach((callback) => callback()))
    await act(async () => vi.advanceTimersByTime(200))
    await waitFor(() => expect(measureMessage.mock.calls.map(([input]) => input.width)).toContain(400))
    expect(document.querySelector<HTMLElement>('.mail-body[data-released]')!.style.height).toBe('300px')
    // Released again and narrowed with no resize seen: drawn again, it is measured again.
    act(() => report(true))
    act(() => report(false))
    await act(async () => vi.advanceTimersByTime(10000))
    width = 360
    measureMessage.mockClear()
    act(() => report(true))
    await act(async () => vi.advanceTimersByTime(200))
    await waitFor(() => expect(measureMessage.mock.calls.map(([input]) => input.width)).toEqual([360]))
    await waitFor(() => expect(document.querySelector<HTMLIFrameElement>('iframe.mail-body')!.style.height).toBe('300px'))
  } finally {
    vi.useRealTimers()
  }
})

it('names, with each measurement, the layer of the very document measured, also once its template was built again (review)', async () => {
  // A 1×1 PNG, stretched by the size it declares.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
  let answer: () => void = () => {}
  const remoteImages = vi.fn(async (input: { urls: string[]; cached?: boolean }) => {
    if (input.cached) return { images: [] }
    await new Promise<void>((resolve) => (answer = resolve))
    return { images: input.urls.map((url) => ({ url, status: 'loaded' as const, mimeType: 'image/png' as const, content: png, width: 300, height: 100 })) }
  })
  const measureMessage = measuring()
  mount(
    { ...message, id: 'layered', html: '<p>Many messages open</p><img src="https://cdn.example.invalid/layered.png" width="300" height="100">' },
    { measureMessage, remoteImages } as unknown as Partial<Bridge>
  )
  await waitFor(() => expect(remoteImages.mock.calls.some(([input]) => !input.cached)).toBe(true))
  // Other bodies built meanwhile (a conversation of many open messages) push this one's template
  // out of the reader's cache; the image's answer builds it again, under a new layer name.
  for (let index = 0; index < 30; index++) readerTemplate(`<p>Other body ${index}</p>`, '', false)
  const before = measureMessage.mock.calls.length
  await act(async () => answer())
  await waitFor(() => expect(measureMessage.mock.calls.length).toBeGreaterThan(before))
  const requests = measureMessage.mock.calls.map(([input]) => input as unknown as { html: string; layout: { layer: string } })
  expect(new Set(requests.map((request) => request.layout.layer)).size).toBeGreaterThan(1)
  for (const request of requests) expect(request.html).toContain(`@layer ${request.layout.layer}`)
})

it('shows a long body only once main says the window may prepare it, never its text first, and its text when main calls it heavy', async () => {
  const rows = '<p>Row <a href="https://example.invalid/x">link</a></p>'.repeat(120)
  let answer!: (verdict: 'ok' | 'heavy') => void
  const probeBody = vi.fn(() => new Promise<'ok' | 'heavy'>((resolve) => (answer = resolve)))
  const calls = mount({ ...message, html: `<p>Newsletter body</p>${rows}`, text: 'Newsletter as text' }, { probeBody } as Partial<Bridge>)
  await act(async () => {})
  expect(probeBody).toHaveBeenCalledTimes(1)
  // The header shows; no frame, no text part and no line saying anything is loading.
  expect(screen.getByText('Ada')).not.toBeNull()
  expect(document.querySelector('iframe')).toBeNull()
  expect(document.body.textContent).not.toContain('Newsletter as text')
  expect(document.body.textContent).not.toMatch(/loading/i)
  expect(calls.measureMessage).not.toHaveBeenCalled()
  await act(async () => answer('ok'))
  await waitFor(() => expect(document.querySelector('iframe')?.getAttribute('srcdoc')).toContain('Newsletter body'))
  expect(document.querySelector('iframe')?.getAttribute('srcdoc')).not.toContain('Newsletter as text')
  // One main calls heavy shows its text part.
  cleanup()
  const heavy = vi.fn(async () => 'heavy' as const)
  mount({ ...message, id: 'other', html: `<p>Hostile body</p>${rows}`, text: 'Hostile as text' }, { probeBody: heavy } as Partial<Bridge>)
  await waitFor(() => expect(document.querySelector('iframe')?.getAttribute('srcdoc')).toContain('Hostile as text'))
  expect(document.querySelector('iframe')?.getAttribute('srcdoc')).not.toContain('Hostile body')
})

it('shows no card for a part the body may show inline while the body waits for main', async () => {
  const rows = '<p>Row <a href="https://example.invalid/x">link</a></p>'.repeat(120)
  let answer!: (verdict: 'ok') => void
  const probeBody = vi.fn(() => new Promise<'ok'>((resolve) => (answer = resolve)))
  const calls = mount(
    { ...message, id: 'inline-wait', html: `<p>Logo <img src="cid:logo"></p>${rows}`, attachments: [file('logo', { contentId: 'logo' }), file('report', { filename: 'report.pdf', mimeType: 'application/pdf', contentDisposition: 'attachment' })] },
    { probeBody } as Partial<Bridge>
  )
  const loaded = () => (calls.previewAttachment as unknown as { mock: { calls: [{ attachmentId: string }][] } }).mock.calls.map((call) => call[0].attachmentId)
  await act(async () => {})
  // The attached file is a card; the inline part is neither a card nor loaded as one yet.
  expect(screen.queryByRole('button', { name: 'Preview logo.png' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Preview report.pdf' })).not.toBeNull()
  expect(loaded()).not.toContain('logo')
  await act(async () => answer('ok'))
  await waitFor(() => expect(loaded()).toContain('logo'))
  expect(screen.queryByRole('button', { name: 'Preview logo.png' })).toBeNull()
})

// Supplemental: synthetic bodies. The window's gate on main's verdicts (src/renderer/verdicts.ts):
// what it asks main, and what the reader's preparation gives while a body waits for its answer.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { boundedHtml, foldQuote, mailLinks, readerDocuments } from '../src/renderer/mail-document'
import { EditorHtml, openEditor, passed, subscribeVerdicts, verdictOf, whenProbed } from '../src/renderer/verdicts'

const asked: string[] = []
let answer: (html: string) => Promise<'ok' | 'heavy'> = async () => 'ok'
beforeEach(() => {
  asked.length = 0
  answer = async () => 'ok'
  ;(window as unknown as { volplane: unknown }).volplane = {
    probeBody: ({ html }: { html: string }) => {
      asked.push(html)
      return answer(html)
    }
  }
})
afterEach(() => {
  delete (window as unknown as { volplane?: unknown }).volplane
})

// Long enough to need main's answer: more than 200 tags.
const long = (marker: string) => `<p>${marker}</p>${'<p>Row <a href="https://example.com/x">link</a></p>'.repeat(120)}`

it('prepares short mail at once and asks main nothing about it', () => {
  const short = `<p>Hello</p>${'<b>x</b>'.repeat(50)}`
  expect(verdictOf(short)).toBe('ok')
  expect(boundedHtml(short)).toContain('Hello')
  expect(asked).toEqual([])
})

it('refuses what the synchronous count calls heavy without asking main', () => {
  const nested = '<div>'.repeat(200_000)
  expect(verdictOf(nested)).toBe('heavy')
  expect(boundedHtml(nested)).toBe('')
  expect(asked).toEqual([])
})

it('prepares nothing of a body until main answers, asks once, and tells whoever listens', async () => {
  const html = long('Waited for')
  let release!: (verdict: 'ok') => void
  answer = () => new Promise((resolve) => (release = resolve))
  const heard = vi.fn()
  const stop = subscribeVerdicts(heard)
  expect(verdictOf(html)).toBe('pending')
  // Every parse goes through the gate: nothing is built from the body, nor its links listed.
  expect(boundedHtml(html)).toBe('')
  expect(mailLinks(html, 'https://example.com/text')).toEqual([])
  expect(readerDocuments(html, 'Its text', false).shown).not.toContain('Waited for')
  expect(asked).toEqual([html])
  release('ok')
  expect(await whenProbed(html)).toBe('ok')
  expect(heard).toHaveBeenCalledTimes(1)
  stop()
  expect(asked).toEqual([html])
  expect(readerDocuments(html, 'Its text', false).shown).toContain('Waited for')
  expect(mailLinks(html)).toEqual([{ url: 'https://example.com/x', label: 'link' }])
})

it('shows a body main calls heavy as its text, and a failed request too', async () => {
  const heavy = long('Too slow')
  answer = async () => 'heavy'
  expect(await whenProbed(heavy)).toBe('heavy')
  const documents = readerDocuments(heavy, 'Its own text', false)
  expect(documents.shown).toContain('Its own text')
  expect(documents.shown).not.toContain('Too slow')
  const failed = long('Never answered')
  answer = async () => {
    throw new Error('Quitting')
  }
  expect(await whenProbed(failed)).toBe('heavy')
  expect(boundedHtml(failed)).toBe('')
})

it('takes what a body main answered for folds to as answered for too', async () => {
  const reply = `${long('My reply')}<blockquote type="cite"><p>Older message</p></blockquote>`
  expect(await whenProbed(reply)).toBe('ok')
  const fold = foldQuote(reply, '')
  expect(fold.folded).toBe(true)
  expect(verdictOf(fold.html)).toBe('ok')
  expect(readerDocuments(fold.html, '', false).shown).toContain('My reply')
  // Only the body was asked about.
  expect(asked).toEqual([reply])
})

it('keeps the verdict of a body read again and again while newer ones come and go', async () => {
  const body = (at: number) => `<p>${at}</p>${'<p>x</p>'.repeat(250)}`
  await whenProbed(body(0))
  for (let at = 1; at <= 300; at++) {
    await whenProbed(body(at))
    // The reader reads the body on screen at every render.
    expect(verdictOf(body(0))).toBe('ok')
  }
  expect(asked.filter((html) => html === body(0))).toHaveLength(1)
})

it('never keeps a failed request as the body’s verdict: once a few seconds have passed it says so, asks again, and goes from text straight to the answer', async () => {
  vi.useFakeTimers()
  try {
    const html = long('Failed once')
    answer = async () => {
      throw new Error('The probe window did not load')
    }
    const heard = vi.fn()
    const stop = subscribeVerdicts(heard)
    expect(await whenProbed(html)).toBe('heavy')
    // Not asked again at every render meanwhile.
    expect(verdictOf(html)).toBe('heavy')
    expect(asked.filter((value) => value === html)).toHaveLength(1)
    heard.mockClear()
    answer = async () => 'ok'
    await vi.advanceTimersByTimeAsync(5000)
    // Whoever shows it is told to read it again; while it is asked it stays text, never pending.
    expect(heard).toHaveBeenCalled()
    expect(verdictOf(html)).toBe('heavy')
    expect(asked.filter((value) => value === html)).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(0)
    expect(verdictOf(html)).toBe('ok')
    stop()
  } finally {
    vi.useRealTimers()
  }
})

it('lets nothing an editor writes push the reader’s verdicts out', async () => {
  const reader = `<div>${'<p>newsletter row <b>x</b></p>'.repeat(300)}</div>`
  expect(await whenProbed(reader)).toBe('ok')
  const editor = new EditorHtml()
  const close = openEditor(editor)
  const quote = `<blockquote>${'<p>Quoted line</p>'.repeat(250)}</blockquote>`
  let typed = ''
  for (let at = 0; at < 600; at++) {
    typed += 'a'
    const html = editor.wrote(`<p>${typed}</p>${quote}`)
    // The editor's latest document is its own to prepare, without asking.
    expect(verdictOf(html)).toBe('ok')
  }
  expect(verdictOf(reader)).toBe('ok')
  // Only its latest: an earlier one is no longer known.
  expect(passed(`<p>a</p>${quote}`)).toBe(false)
  close()
  expect(passed(`<p>${typed}</p>${quote}`)).toBe(false)
  expect(asked.filter((value) => value === reader)).toHaveLength(1)
})

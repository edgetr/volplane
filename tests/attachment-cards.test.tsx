import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MessageCard } from '../src/renderer/Reader'
import type { AttachmentPreview, Bridge, Message } from '../src/shared/contracts'

vi.mock('../src/renderer/PdfPreview', () => ({ PdfPreview: () => <div>PDF pages</div> }))

afterEach(cleanup)

const file = {
  id: 'part',
  filename: 'notes.pdf',
  mimeType: 'application/pdf',
  size: 1024,
  contentId: null,
  available: true
}
const message: Message = {
  id: 'message',
  threadId: 'thread',
  from: 'ada@example.invalid',
  to: '',
  subject: 'Notes',
  date: 1,
  labels: [],
  text: '',
  html: '',
  attachments: [file]
}
function mount(value: AttachmentPreview, connected = true, current = message) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  const previewAttachment = vi.fn(async () => value)
  const downloadAttachment = vi.fn(async () => ({ saved: false, filename: null }))
  window.volplane = {
    previewAttachment,
    downloadAttachment,
    bindReader: () => new Promise(() => {}),
    releaseReader: async () => null,
    measureMessage: () => new Promise(() => {})
  } as unknown as Bridge
  const props = {
    message: current,
    accountId: 'account',
    accountEmail: 'owner@example.invalid',
    dark: false,
    expanded: true,
    active: false,
    onFocus: () => {},
    onToggle: () => {},
    connected
  }
  return { ...render(<MessageCard {...props} />), previewAttachment, downloadAttachment, props }
}

it('loads a visible preview for a bodyless attachment without saving a user download', async () => {
  const { previewAttachment, downloadAttachment } = mount({
    kind: 'image',
    mimeType: 'image/png',
    content: 'iVBORw0KGgo='
  })
  await waitFor(() =>
    expect(previewAttachment).toHaveBeenCalledWith({
      accountId: 'account',
      threadId: 'thread',
      messageId: 'message',
      attachmentId: 'part'
    })
  )
  expect(
    screen.getByRole('button', { name: 'Preview notes.pdf' }).querySelector('img')
  ).not.toBeNull()
  expect(downloadAttachment).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Preview notes.pdf' }))
  await screen.findByRole('dialog')
  expect(
    screen.getByRole('dialog').querySelector('button[aria-label="Download notes.pdf"]')
  ).not.toBeNull()
})

it('does not fetch uncached attachments offline', async () => {
  const { previewAttachment } = mount({ kind: 'unavailable', content: '' }, false)
  expect(
    (screen.getByRole('button', { name: 'Preview notes.pdf' }) as HTMLButtonElement).disabled
  ).toBe(true)
  expect(previewAttachment).not.toHaveBeenCalled()
})

it('restores focus to the opening card after closing the enlarged preview', async () => {
  mount({ kind: 'image', mimeType: 'image/png', content: 'iVBORw0KGgo=' })
  const tile = screen.getByRole('button', { name: 'Preview notes.pdf' })
  tile.focus()
  fireEvent.click(tile)
  await screen.findByRole('dialog')
  fireEvent.click(screen.getByRole('button', { name: 'Close preview' }))
  await waitFor(() => expect(document.activeElement).toBe(tile))
})

it('lets the PDF page keys through and wraps focus within the preview', async () => {
  mount({ kind: 'pdf', content: 'iVBORw0KGgo=' })
  fireEvent.click(screen.getByRole('button', { name: 'Preview notes.pdf' }))
  await screen.findByText('PDF pages')
  const first = screen.getByRole('dialog').querySelector('button')!
  const last = screen.getByRole('button', { name: 'Close preview' })
  const key = vi.fn()
  window.addEventListener('keydown', key)
  try {
    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowRight' })
    fireEvent.keyDown(first, { key: 'ArrowLeft' })
    fireEvent.keyDown(first, { key: 'e' })
    expect(key.mock.calls.map(([event]) => event.key)).toEqual(['ArrowRight', 'ArrowLeft'])
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(document.activeElement).toBe(first)
  } finally {
    window.removeEventListener('keydown', key)
  }
})

it('loads inline body images even when ordinary cards exhaust their count and byte allowance', async () => {
  const inline = {
    ...file,
    id: 'inline',
    filename: 'photo.png',
    mimeType: 'image/png',
    contentId: 'photo'
  }
  const attachments = [
    ...Array.from({ length: 12 }, (_, i) => ({ ...file, id: `pdf-${i}`, size: 10000000 })),
    inline
  ]
  const { previewAttachment } = mount(
    { kind: 'image', mimeType: 'image/png', content: 'iVBORw0KGgo=' },
    true,
    { ...message, html: '<img src="cid:photo">', attachments }
  )
  await waitFor(() =>
    expect(previewAttachment).toHaveBeenCalledWith({
      accountId: 'account',
      threadId: 'thread',
      messageId: 'message',
      attachmentId: 'inline'
    })
  )
  await waitFor(() =>
    expect(document.querySelector('iframe')?.getAttribute('srcdoc')).toContain(
      'data:image/png;base64,iVBORw0KGgo='
    )
  )
})

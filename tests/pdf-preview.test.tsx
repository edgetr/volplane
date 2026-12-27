import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Bridge } from '../src/shared/contracts'
import { PdfPreview } from '../src/renderer/PdfPreview'

const pdf = vi.hoisted(() => ({ getDocument: vi.fn(), createWorker: vi.fn() }))
vi.mock('pdfjs-dist', () => ({
  getDocument: pdf.getDocument,
  PDFWorker: { create: pdf.createWorker }
}))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
const resource = {
  accountId: 'account',
  threadId: 'thread',
  messageId: 'message',
  attachmentId: 'part'
}
function setup() {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  const terminate = vi.fn(),
    destroy = vi.fn(async () => {}),
    workerDestroy = vi.fn()
  vi.stubGlobal(
    'Worker',
    class {
      terminate = terminate
    }
  )
  const rendered: number[] = []
  const cancel = vi.fn(),
    cleanups = new Map<number, ReturnType<typeof vi.fn>>()
  const getPage = vi.fn(async (page: number) => ({
    cleanup: cleanups.has(page) ? cleanups.get(page)! : cleanups.set(page, vi.fn()).get(page)!,
    getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
    render: () => {
      rendered.push(page)
      return { promise: Promise.resolve(), cancel }
    }
  }))
  const document = { numPages: 3, getPage }
  pdf.getDocument.mockReturnValue({ promise: Promise.resolve(document), destroy })
  pdf.createWorker.mockReturnValue({ destroy: workerDestroy })
  const previewAttachment = vi.fn(async () => ({ kind: 'pdf-document', content: btoa('%PDF-') }))
  window.volplane = { previewAttachment } as unknown as Bridge
  return { rendered, destroy, workerDestroy, terminate, previewAttachment, cancel, cleanups }
}

it('renders the selected PDF and navigates within its page bounds without downloading', async () => {
  const { rendered, previewAttachment, cleanups } = setup()
  render(<PdfPreview resource={resource} />)
  await waitFor(() => expect(rendered).toEqual([1]))
  expect(previewAttachment).toHaveBeenCalledWith({ ...resource, document: true })
  const previous = screen.getByRole('button', { name: 'Previous page' })
  const next = screen.getByRole('button', { name: 'Next page' })
  expect(previous.getAttribute('aria-disabled')).toBe('true')
  expect(previous.tabIndex).toBe(-1)
  next.focus()
  fireEvent.click(next)
  await waitFor(() => expect(rendered).toEqual([1, 2]))
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  await waitFor(() => expect(rendered).toEqual([1, 2, 3]))
  expect(cleanups.get(1)).toHaveBeenCalledOnce()
  expect(cleanups.get(2)).toHaveBeenCalledOnce()
  expect(document.activeElement).toBe(next)
  expect(next.getAttribute('aria-disabled')).toBe('true')
  expect(next.tabIndex).toBe(-1)
  expect(previous.tabIndex).toBe(0)
  fireEvent.click(next)
  expect(screen.getByText('Page 3 of 3')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Previous page' }))
  await waitFor(() => expect(rendered).toEqual([1, 2, 3, 2]))
})

it('turns pages with ← and →, within bounds, but leaves a field its own arrows', async () => {
  const { rendered } = setup()
  render(<PdfPreview resource={resource} />)
  await waitFor(() => expect(rendered).toEqual([1]))
  fireEvent.keyDown(window, { key: 'ArrowLeft' })
  fireEvent.keyDown(window, { key: 'ArrowRight' })
  await waitFor(() => expect(rendered).toEqual([1, 2]))
  fireEvent.keyDown(window, { key: 'ArrowRight' })
  await waitFor(() => expect(rendered).toEqual([1, 2, 3]))
  fireEvent.keyDown(window, { key: 'ArrowRight' })
  const field = document.createElement('input')
  document.body.append(field)
  fireEvent.keyDown(field, { key: 'ArrowLeft' })
  fireEvent.keyDown(window, { key: 'ArrowLeft', metaKey: true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(rendered).toEqual([1, 2, 3])
  fireEvent.keyDown(window, { key: 'ArrowLeft' })
  await waitFor(() => expect(rendered).toEqual([1, 2, 3, 2]))
  field.remove()
})

it('releases the document and worker on close and ignores a pending attachment after unmount', async () => {
  const { destroy, workerDestroy, terminate } = setup()
  const view = render(<PdfPreview resource={resource} />)
  await screen.findByText('Page 1 of 3')
  view.unmount()
  await waitFor(() => expect(terminate).toHaveBeenCalledOnce())
  expect(destroy).toHaveBeenCalledOnce()
  expect(workerDestroy).toHaveBeenCalledOnce()
  let finish!: (value: unknown) => void
  window.volplane.previewAttachment = vi.fn(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  ) as Bridge['previewAttachment']
  pdf.getDocument.mockClear()
  const pending = render(<PdfPreview resource={resource} />)
  pending.unmount()
  finish({ kind: 'pdf-document', content: btoa('%PDF-') })
  await Promise.resolve()
  expect(pdf.getDocument).not.toHaveBeenCalled()
})

import { useEffect, useRef, useState } from 'react'
import type {
  PDFDocumentProxy,
  PDFDocumentLoadingTask,
  PDFPageProxy,
  RenderTask,
  PDFWorker
} from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import type { Request } from '../shared/contracts'

// Only canvas output is shown: no PDF scripts, forms, embedded files or navigable annotations.
export function PdfPreview({ resource }: { resource: Request<'previewAttachment'> }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null)
  const [page, setPage] = useState(1)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [width, setWidth] = useState(720)
  const container = useRef<HTMLDivElement>(null)
  const key = JSON.stringify(resource)
  useEffect(() => {
    const element = container.current
    if (!element) return
    const measure = () => setWidth(Math.max(160, element.clientWidth || 720))
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    measure()
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    let active = true
    let loading: PDFDocumentLoadingTask | undefined
    let worker: PDFWorker | undefined
    let port: Worker | undefined
    setPdf(null)
    setPage(1)
    setError(null)
    setReady(false)
    void (async () => {
      try {
        const [value, engine] = await Promise.all([
          window.volplane.previewAttachment({ ...resource, document: true }),
          import('pdfjs-dist')
        ])
        if (!active) return
        if (value.kind !== 'pdf-document') throw new Error('unavailable')
        port = new Worker(workerUrl, { type: 'module' })
        worker = engine.PDFWorker.create({ port })
        const assets = new URL('./pdfjs/', document.baseURI).href
        loading = engine.getDocument({
          data: Uint8Array.from(atob(value.content), (byte) => byte.charCodeAt(0)),
          worker,
          cMapUrl: `${assets}cmaps/`,
          standardFontDataUrl: `${assets}standard_fonts/`,
          wasmUrl: `${assets}wasm/`,
          iccUrl: `${assets}iccs/`,
          useWasm: false,
          enableXfa: false,
          maxImageSize: 16000000,
          canvasMaxAreaInBytes: 16000000,
          verbosity: 0
        })
        const loaded = await loading.promise
        if (active) setPdf(loaded)
      } catch {
        if (active) setError('This PDF could not be previewed. Download to view it.')
      }
    })()
    return () => {
      active = false
      // Destroy the document before terminating its worker, including a load still in progress.
      void (async () => {
        await loading?.destroy().catch(() => {})
        worker?.destroy()
        port?.terminate()
      })()
    }
  }, [key])
  useEffect(() => {
    if (!pdf) return
    let active = true
    let render: RenderTask | undefined
    let source: PDFPageProxy | undefined
    let settled = false
    setReady(false)
    setError(null)
    void (async () => {
      try {
        source = await pdf.getPage(page)
        if (!active || !canvas.current) return
        const original = source.getViewport({ scale: 1 })
        const scale =
          Math.min(width / original.width, 2) * Math.min(window.devicePixelRatio || 1, 2)
        const bounded = Math.min(scale, Math.sqrt(4000000 / (original.width * original.height)))
        const viewport = source.getViewport({ scale: bounded })
        const target = canvas.current
        target.width = Math.ceil(viewport.width)
        target.height = Math.ceil(viewport.height)
        render = source.render({ canvas: target, viewport, annotationMode: 0 })
        await render.promise
        if (active) setReady(true)
      } catch {
        if (active) setError('This page could not be previewed. Download to view it.')
      } finally {
        settled = true
        if (!active) source?.cleanup()
      }
    })()
    return () => {
      active = false
      render?.cancel()
      if (settled) source?.cleanup()
    }
  }, [pdf, page, width])
  // ← and → turn the pages while the preview is open; typing in a field keeps its own arrows.
  useEffect(() => {
    if (!pdf) return
    const turn = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable="true"]')) return
      const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
      if (!step) return
      event.preventDefault()
      setPage((current) => Math.min(pdf.numPages, Math.max(1, current + step)))
    }
    window.addEventListener('keydown', turn)
    return () => window.removeEventListener('keydown', turn)
  }, [pdf])
  return (
    <div className="pdf-preview" ref={container}>
      {pdf && pdf.numPages > 1 && (
        <div className="pdf-pages" aria-label="PDF pages">
          <button
            className="text-button"
            aria-disabled={page === 1}
            tabIndex={page === 1 ? -1 : 0}
            aria-keyshortcuts="ArrowLeft"
            onClick={() => setPage((current) => Math.max(1, current - 1))}
          >
            Previous page
          </button>
          <span aria-live="polite">
            Page {page} of {pdf.numPages}
          </span>
          <button
            className="text-button"
            aria-disabled={page === pdf.numPages}
            tabIndex={page === pdf.numPages ? -1 : 0}
            aria-keyshortcuts="ArrowRight"
            onClick={() => setPage((current) => Math.min(pdf.numPages, current + 1))}
          >
            Next page
          </button>
        </div>
      )}
      {error ? (
        <p role="alert">{error}</p>
      ) : (
        <>
          {!ready && <p role="status">Loading page…</p>}
          <canvas
            ref={canvas}
            aria-label={`PDF page ${page}`}
            style={{ display: ready ? 'block' : 'none' }}
          />
        </>
      )}
    </div>
  )
}

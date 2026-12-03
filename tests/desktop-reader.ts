// The reader's own document pipeline (src/renderer/mail-document.ts), run inside the app's own
// Chromium page, so the desktop checks feed the real measuring window exactly what the reader
// would: the same engine reads and writes every style (its CSSOM), as in the reader. The screen
// density the pipeline sees (which image-set candidate it names) is set by the checks.
import { join } from 'node:path'
import { build } from 'vite'
import type { Page } from '@playwright/test'

type Reader = typeof import('../src/renderer/mail-document')
type Async<F> = F extends (...args: infer A) => infer R ? (...args: A) => Promise<R> : never
export type ReaderPipeline = {
  readerDocuments: Async<Reader['readerDocuments']>
  fittedDocument: Async<Reader['fittedDocument']>
  foldQuote: Async<Reader['foldQuote']>
  // The screen density the pipeline answers to (1 unless set).
  density(value: number): Promise<void>
}

// Bundled once per run by the project's own Vite, as a script that leaves the module's exports on
// a global; `devicePixelRatio` read from one the checks set.
let bundled: Promise<string> | null = null
function bundle() {
  bundled ??= build({
    configFile: false,
    logLevel: 'silent',
    root: join(__dirname, '..'),
    define: { devicePixelRatio: 'globalThis.__volplaneDensity' },
    build: {
      write: false,
      minify: false,
      lib: { entry: join(__dirname, '..', 'src', 'renderer', 'mail-document.ts'), formats: ['iife'], name: '__volplaneReader' }
    }
  }).then((result) => {
    const output = Array.isArray(result) ? result[0] : result
    if (!output || !('output' in output)) throw new Error('The reader bundle was not built.')
    return output.output[0].code
  })
  return bundled
}

export async function readerPipeline(page: Page): Promise<ReaderPipeline> {
  const code = await bundle()
  await page.evaluate(`${code};globalThis.__volplaneReader = __volplaneReader;globalThis.__volplaneDensity = 1`)
  // A body is prepared as the reader prepares it: once main has answered whether the window may
  // (the probe window, src/main/probe.ts), through the window's own bridge.
  const call =
    <K extends 'readerDocuments' | 'fittedDocument' | 'foldQuote'>(name: K) =>
    (...args: unknown[]) =>
      page.evaluate(
        async ([method, values]) => {
          const reader = (globalThis as unknown as { __volplaneReader: Record<string, (...args: unknown[]) => unknown> }).__volplaneReader
          if (method !== 'fittedDocument') await reader.whenProbed!(values[0])
          return reader[method]!(...values)
        },
        [name, args] as [string, unknown[]]
      )
  return {
    readerDocuments: call('readerDocuments') as ReaderPipeline['readerDocuments'],
    fittedDocument: call('fittedDocument') as ReaderPipeline['fittedDocument'],
    foldQuote: call('foldQuote') as ReaderPipeline['foldQuote'],
    density: (value) => page.evaluate((density) => void ((globalThis as unknown as { __volplaneDensity: number }).__volplaneDensity = density), value)
  }
}

// Live, owner at the Mac: builds tests/live/prompt-cache-check.ts and runs it under Node.
// node tests/live/prompt-cache-check.mjs [model]   (default claude-haiku-5-5)
// macOS asks once to let `security` read "Volplane Safe Storage": click Allow. Prints token counts
// and PASS/FAIL only; see the .ts file for what each request checks.
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { build } from 'vite'

await build({
  configFile: false,
  logLevel: 'error',
  build: {
    ssr: true,
    outDir: 'out-tests',
    emptyOutDir: false,
    lib: { entry: { 'prompt-cache-check': resolve('tests/live/prompt-cache-check.ts') }, formats: ['cjs'], fileName: (_format, name) => name + '.cjs' },
    rollupOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } }
  }
})
const result = spawnSync(process.execPath, ['out-tests/prompt-cache-check.cjs', ...process.argv.slice(2)], { stdio: 'inherit' })
process.exit(result.status ?? 1)

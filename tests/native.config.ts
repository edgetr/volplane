import { defineConfig } from 'vite'
import { resolve } from 'node:path'
export default defineConfig({
  // Match electron-vite's bundled ESM tokenizer. Its external CommonJS
  // entry wraps the rank table in a default export.
  ssr: { noExternal: ['gpt-tokenizer'] },
  build: {
    ssr: true,
    // Beside the app's out/, never in it: out/ is what packaging takes.
    outDir: 'out-tests',
    emptyOutDir: false,
    lib: {
      entry: {
        'schedule-native-check': resolve('tests/schedule-native-check.ts'),
        'ai-native-check': resolve('tests/ai-native-check.ts'),
        'offline-native-check': resolve('tests/offline-native-check.ts'),
        'native-check': resolve('tests/native-check.ts'),
        'workflow-native-check': resolve('tests/workflow-native-check.ts'),
        'send-native-check': resolve('tests/send-native-check.ts'),
        'draft-native-check': resolve('tests/draft-native-check.ts'),
        'sync-native-check': resolve('tests/sync-native-check.ts'),
        'gmail-fake-native-check': resolve('tests/gmail-fake-native-check.ts'),
        'clean-start-native-check': resolve('tests/clean-start-native-check.ts'),
        'sender-native-check': resolve('tests/sender-native-check.ts'),
        'storage-native-check': resolve('tests/storage-native-check.ts'),
        'layout-native-check': resolve('tests/layout-native-check.ts'),
        'prefetch-perf-check': resolve('tests/prefetch-perf-check.ts')
      },
      formats: ['cjs'],
      fileName: (_format, name) => name + '.cjs'
    },
    rollupOptions: {
      external: ['better-sqlite3'],
      output: { format: 'cjs', entryFileNames: '[name].cjs' }
    }
  }
})

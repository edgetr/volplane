// Runs the native checks: builds them with tests/native.config.ts, then runs each under Electron's
// own Node (ELECTRON_RUN_AS_NODE), so better-sqlite3 loads with Electron's ABI. A plain script
// rather than a shell chain, so it runs the same way on macOS and Windows.
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { build } from 'vite'

const checks = ['native', 'draft-native', 'send-native', 'workflow-native', 'offline-native', 'schedule-native', 'ai-native', 'sync-native', 'gmail-fake-native', 'clean-start-native', 'sender-native', 'storage-native', 'layout-native']
const electron = createRequire(import.meta.url)('electron')
await build({ configFile: 'tests/native.config.ts' })
for (const check of checks) {
  const result = spawnSync(electron, [`out-tests/${check}-check.cjs`], {
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
